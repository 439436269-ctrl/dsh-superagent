/** A reply must go out through the app that can reach the chat, not the one the ticket happened to be opened with. */
import { expect, it } from 'vitest'
import { profiledChannel } from '../src/core/replies.ts'
import type { ChannelRef } from '../src/core/index.ts'

const chat = 'oc_99cc093a812ef5593b11c9fd06c24b50'
const older: ChannelRef = { source: 'feishu', thread: `feishu:${chat}`, address: { chatId: chat, messageId: 'om_first' } }
const newer: ChannelRef = { source: 'feishu', thread: `feishu:${chat}`, address: { chatId: chat, messageId: 'om_second', larkProfile: 'cli_aa6f18c5e8799c0c' } }
const elsewhere: ChannelRef = { source: 'feishu', thread: 'feishu:oc_other', address: { chatId: 'oc_other', messageId: 'om_x', larkProfile: 'cli_other' } }

it('takes the profile of the newer message on the same chat', () => {
  const channel = profiledChannel(older, [newer, older])
  expect(channel.address.larkProfile).toBe('cli_aa6f18c5e8799c0c')
  expect(channel.address.messageId).toBe('om_first')
})

it('leaves a channel that already names its app alone', () => {
  expect(profiledChannel(newer, [older]).address.larkProfile).toBe('cli_aa6f18c5e8799c0c')
})

it('ignores a profile that belongs to another chat', () => {
  expect(profiledChannel(older, [elsewhere]).address.larkProfile).toBeUndefined()
})

it('keeps a channel with nothing newer', () => {
  expect(profiledChannel(older, []).address.larkProfile).toBeUndefined()
})
