/** One deployment, several Feishu bots: every lark-cli call must name the bot it speaks as. */
import { expect, it } from 'vitest'
import { profileArgs } from '../src/infra/commands.ts'

it('appends the instance profile to a lark-cli argument list', () => {
  expect(profileArgs(['api', 'GET', '/open-apis/im/v1/messages'], 'cli_team')).toEqual(
    ['api', 'GET', '/open-apis/im/v1/messages', '--profile', 'cli_team'])
})

it('keeps an explicit profile instead of adding a second one', () => {
  const args = ['event', 'consume', 'im.message.receive_v1', '--profile', 'cli_team']
  expect(profileArgs(args, 'cli_other')).toEqual(args)
})

it('leaves the arguments alone when the instance names no app', () => {
  expect(profileArgs(['api', 'GET', '/x'], undefined)).toEqual(['api', 'GET', '/x'])
})
