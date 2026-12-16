/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, reasonText, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { Reviewer } from '../executor/review.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { sessionTrigger, setSessionDeliver } from '../sources/session.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { ARCHIVE_AFTER_DAYS, ARCHIVE_INTERVAL_MS, SessionArchiver, dshHome, type SessionArchiveReport } from './archive-sessions.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { SessionBus, type DshSessionControl } from '../sessions/bus.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import { reviewerTools } from './tools/reviewer.ts'
import { WorkerRegistry } from '../workers.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  /** Worker profiles plugins register; a Policy rule names one and those Tickets run its preset, tools and instructions. */
  readonly workers = new WorkerRegistry()
  readonly commands: Commands
  readonly sessions: Sessions
  /** Archives worker and reviewer Sessions idle past the retention window, through the Host's durable archive set. */
  readonly archive: SessionArchiver
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly reviewer: Reviewer
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private archiveTimer?: ReturnType<typeof setInterval>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  /**
   * The Session that judges and assigns work, and whether this Host can reach it. `available` is false when the Host
   * exposes no Session service, which is also when the management tools refuse.
   */
  /** Sessions this Host can name as the dispatcher, newest first, so a person picks one instead of typing an id. */
  async dispatcherSessions(): Promise<{ id: string; running: boolean; cwd: string }[]> {
    const bus = this.toolHost.bus
    if (!bus.dsh) return []
    const live = await bus.dsh.live(AbortSignal.timeout(5000)).catch(() => [])
    // Only Sessions already in masterDirectory: ensure() cannot move an existing Session into another workspace, and
    // choosing one it cannot move would leave the plugin unable to start.
    // Paths arrive with mixed separators (the config uses forward slashes, live Sessions report backslashes).
    const here = (path: string): string => path.replace(/\\\\/g, '/').toLowerCase().replace(/\/+$/, '')
    return live.filter(item => !item.cwd || here(item.cwd) === here(this.machine.masterDirectory))
      .map(item => ({ id: item.sessionId, running: item.running, cwd: item.cwd ?? '' }))
  }
  async dispatcher(): Promise<{ id: string; available: boolean; running: boolean; note?: string }> {
    const bus = this.toolHost.bus
    if (!bus.dsh) return { id: this.masterId, available: false, running: false }
    const live = await bus.dsh.live(AbortSignal.timeout(5000)).catch(() => [])
    return { id: this.masterId, available: true, running: live.find(item => item.sessionId === this.masterId)?.running ?? false, note: this.claimFallback }
  }
  /**
   * Delivers a message from another Session to the dispatcher. `request` asks it to judge and assign work; `delegate`
   * states that work is being handed over. The label is what the dispatcher reads, so it knows which to expect.
   */
  async inbound(from: string, text: string, intent: 'request' | 'delegate', signal: AbortSignal): Promise<{ delivered: string }> {
    const bus = this.toolHost.bus
    if (!bus.dsh) throw new Error('This Host exposes no Session service, so the dispatcher cannot be reached')
    if (from === this.masterId) throw new Error('This Session is the dispatcher; ask it in words instead')
    // Both intents enter the pipeline the same way: `request` is a candidate the dispatcher judges, `delegate` is work
    // it has already accepted. Only the label in meta differs, so one code path serves both and admission applies to
    // either. A Host without the session Source falls back to messaging the dispatcher directly.
    const context = this.context({ kind: 'session', health: [] })
    const trigger = sessionTrigger({ session: from, id: `${Date.now()}`, text, intent })
    try {
      await context.receive(trigger)
      return { delivered: trigger.id }
    } catch (error) {
      if (intent === 'delegate') throw error
      await bus.dsh.message(this.masterId, '[request from ' + from + ']\n\n' + text, signal)
      return { delivered: this.masterId }
    }
  }
  /**
   * Records the Session that should judge and assign work, or clears the record so the default one is used again. The
   * plugin restarts so the new main Session is resolved and decorated before the next Trigger arrives.
   */
  setDispatcher(id: string | null): { dispatcher: string } {
    // Clearing deletes the record rather than storing a placeholder: an empty string is not valid JSON for the store's
    // reader, and a stored default would be indistinguishable from a claim in the panel.
    if (id) this.store.set(KV.runtime.dispatcher, id)
    else this.store.delete(KV.runtime.dispatcher)
    // Restarting while this Session still has a turn in flight re-registers its tools into a conversation that already
    // declared them; DSH marks those re-registrations as deferred loading, and the provider then rejects a request whose
    // tools are all deferred. Let the turn finish first.
    setTimeout(() => this.restart(), 15_000)
    return { dispatcher: id ?? this.defaultMasterId }
  }
  /** The id derived from the directories: what the dispatcher is when nobody has claimed it. */
  private defaultMasterId = ''
  /** Why a claimed dispatcher was dropped at startup, so the panel can say it instead of failing silently. */
  claimFallback?: string

  /** Restarts the plugin shortly, so a Source instance added just now starts its loop. */
  restartSoon(delayMs = 2_000): void { setTimeout(() => this.restart(), delayMs) }
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, private readonly restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      this.archive = new SessionArchiver({ context: ctx, store: this.store, sessionsRoot: join(dshHome(), 'sessions') })
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings(), stateDir: machine.stateDir }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      // The main Session is identified by where it lives, so moving it into a person's workspace opens a Session there
      // rather than resolving to the one already stored under the previous workspace.
      const located = machine.masterDirectory === machine.stateDir ? machine.stateDir : `${machine.stateDir}|${machine.masterDirectory}`
      const derived = `orchestrator-${key(located)}`
      const stored = store.get(KV.runtime.masterId)
      // A claimed Session wins over the derived one, so a person can put the dispatcher where they can watch it. An id
      // that no longer resolves falls back to the default and is forgotten, rather than leaving the agent without one.
      const claimed = store.get(KV.runtime.dispatcher)
      this.defaultMasterId = derived
      const masterId = this.masterId = claimed || (stored === derived ? stored : derived)
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime, workers: this.workers,
        closing: () => this.closing(), environment,
        tools: (agent, ticket, role) => role === 'reviewer' && ticket ? reviewerTools(this.toolHost, ticket)
          : ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      const reviewer = this.reviewer = new Reviewer({ context: ctx, store, sessions, commands, pages: resources.pages, lifetime: this.lifetime,
        closing: () => this.closing() })
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, workers: this.workers, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, commands, resources,
        bus: new SessionBus({ stateDir: machine.stateDir, control: ctx.sessionController as unknown as DshSessionControl }),
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        dispatcher: async (text: string, signal: AbortSignal) => {
          if (!runtime.toolHost.bus.dsh) throw new Error('This Host exposes no Session service')
          await runtime.toolHost.bus.dsh.message(masterId, text, signal)
          return { delivered: true }
        },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        review: (ticket: Ticket, request, signal) => reviewer.review(ticket, request, signal),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }, instance?: string): SourceContext { return sourceContextOf(this.sourceDeps, kind, instance) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), stateDir: this.machine.stateDir, ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    // Replies to a delegated Thread go back into the Session that sent it.
    setSessionDeliver(async (session, text) => {
      if (!this.toolHost.bus.dsh) return 'gone'
      await this.toolHost.bus.dsh.message(session, text, AbortSignal.timeout(30_000))
      return 'sent'
    })
    this.sessions.install()
    this.executor.install()
    try {
      await this.sessions.ensure(this.masterId, this.machine.masterDirectory, 'dsh-superagent orchestrator', 'orchestrator')
    } catch (error) {
      // A claimed Session that cannot be adopted (it lives in another workspace, so ensure() cannot move it) must not
      // keep the whole Host down: forget the claim, fall back to the derived default, and record that it happened.
      if (!this.store.get(KV.runtime.dispatcher)) throw error
      this.store.set(KV.runtime.dispatcher, this.defaultMasterId)
      this.masterId = this.defaultMasterId
      this.claimFallback = error instanceof Error ? error.message : String(error)
      await this.sessions.ensure(this.defaultMasterId, this.machine.masterDirectory, 'dsh-superagent orchestrator', 'orchestrator')
    }
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.scheduleArchive()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  /** Runs an archive pass now and then periodically; a Host without the durable archive set is left alone. */
  private scheduleArchive(): void {
    this.sweepSessions()
    this.archiveTimer = setInterval(() => { if (!this.closing()) this.sweepSessions() }, ARCHIVE_INTERVAL_MS)
  }
  /** One archive pass over idle worker and reviewer Sessions; failures are logged and never interrupt the Host. */
  private sweepSessions(): void {
    void this.archive.run({ days: ARCHIVE_AFTER_DAYS, dryRun: false }, this.stopped.signal).then(report => {
      if (!report.available || report.archived.length === 0) return
      this.ctx.logger.info('dsh-superagent archived %d stale worker/reviewer Session(s)', report.archived.length)
    }, (error: unknown) => {
      if (this.closing() || this.stopped.signal.aborted) return
      this.ctx.logger.warn('dsh-superagent could not archive stale Sessions: %s', String(error))
    })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.modelController.catalog(), restartSoon: (delayMs?: number) => this.restartSoon(delayMs), dispatcher: () => this.dispatcher(), setDispatcher: (id: string | null) => this.setDispatcher(id), sessionsList: () => this.dispatcherSessions(),
      archiveSessions: (request: { days?: number; dryRun?: boolean }): Promise<SessionArchiveReport> => this.archive.run(request) }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    clearInterval(this.archiveTimer)
    try {
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
