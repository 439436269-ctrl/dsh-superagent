/** A conversation the bot was removed from must be forgotten, not retried every minute. */
import { expect, it } from 'vitest'
import { forgotten } from '../src/sources/feishu-loops.ts'
import { CliError } from '../src/infra/commands.ts'

it('treats Feishu’s "bot is not in the chat" as permanent', () => {
  expect(forgotten(new CliError('Bot/User can NOT be out of the chat. (230002)', 230002))).toBe(true)
  expect(forgotten(new CliError('Bot is not in the chat', 232011))).toBe(true)
})

it('keeps retrying a failure that a retry can fix', () => {
  expect(forgotten(new CliError('rate limited', 99991400))).toBe(false)
  expect(forgotten(new Error('socket hang up'))).toBe(false)
})
