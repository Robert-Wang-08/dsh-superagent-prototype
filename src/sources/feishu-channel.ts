/** Feishu outbound channel: posts threaded bot replies and constructs chat deep links. */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { checkedImText } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { feishuTriggerId } from './feishu-trigger.ts'

/** Feishu or Lark AppLink that opens a chat; used when the message's own link was not delivered with the event. */
export const feishuChatLink = (brand: 'feishu' | 'lark', chatId: string): string =>
  `https://applink.${brand === 'lark' ? 'larksuite.com' : 'feishu.cn'}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
/**
 * True when Feishu permanently rejects a reply because the target message was recalled, withdrawn, or not found.
 * Only a Feishu response carrying one of these error codes means the target message is gone; timeouts or crashes do not.
 */
const gone = (error: unknown): boolean => error instanceof CliError && error.code !== undefined && (error.code === 230011
  || /withdrawn/i.test(error.message) || (Math.floor(error.code / 100) === 2300 && /not found/i.test(error.message)))
/**
 * A Markdown link whose destination is an absolute local path: a drive letter, a UNC share, a `file:` URI or a
 * POSIX absolute path. `lark-cli --markdown` hands Feishu a post Markdown node, which renders only a link's label;
 * Feishu cannot open a local destination, so the path would stay invisible exactly where it is needed.
 */
const LOCAL_FILE_LINK = /\[([^\]\n]+)\]\((?:<([^>\n]+)>|([^()\s]+))\)/g
/** A fenced code block or an inline code span, whose Markdown links are literal text and stay untouched. */
const CODE_SPAN = /(```[\s\S]*?```|`[^`\n]*`)/g
const isLocalFilePath = (target: string): boolean => /^(?:[a-z]:[\\/]|\\\\|file:\/\/|\/(?!\/))/i.test(target)
/**
 * Exposes the location of every local-file link: `[report](<C:/out/report.html>)` becomes
 * `report（C:/out/report.html）`, so a Feishu reply never hides a deliverable behind a link label. Web links and
 * code spans keep their Markdown; the result is stable under a second pass, and the rewrite changes only punctuation,
 * so the IM word count of the message stays as it was.
 */
export function visibleFileLocations(text: string): string {
  return text.split(CODE_SPAN).map((part, index) => index % 2 ? part
    : part.replace(LOCAL_FILE_LINK, (match: string, label: string, angle: string | undefined, bare: string | undefined) => {
      const target = angle ?? bare ?? ''
      if (!isLocalFilePath(target)) return match
      // Do not repeat a path already used as the label.
      return label === target || label.includes(target) ? label : `${label}（${target}）`
    })).join('')
}
/**
 * The `@name` a reply opens with and the text that follows it. Feishu mentions a member by the name the chat
 * shows, so the name is read up to the first whitespace, colon or comma.
 */
const LEADING_MENTION = /^@([^\s@]+?)(?=[\s:：,，]|$)/
/** A chat member this reply can address, in the open_id this bot's own app sees. */
export interface FeishuMention { id: string; name: string }
/** The members `im +chat-members-list` returns: users and bots in separate buckets, with paging signals. */
const ChatMembersSchema = z.looseObject({
  users: z.array(z.looseObject({ member_id: z.string(), name: z.string() })).default([]),
  bots: z.array(z.looseObject({ member_id: z.string(), name: z.string() })).default([]),
  has_more: z.boolean().optional(),
  truncations: z.array(z.unknown()).optional(),
})
/**
 * Resolves the member a reply opens by mentioning: `@name` becomes the matching bot (or, failing that, person) of
 * this chat, with the open_id valid for this bot's app. Without a chat, a name that matches nobody, or a failed
 * lookup, the mention stays unresolved and the reply is sent as before, so a lookup problem never blocks delivery.
 */
export async function feishuMention(host: Pick<SourceContext, 'commands'>, chatId: string | undefined, text: string): Promise<FeishuMention | undefined> {
  const name = LEADING_MENTION.exec(text)?.[1]
  if (!name || !chatId) return undefined
  try {
    const members = ChatMembersSchema.parse(await host.commands.lark(
      ['im', '+chat-members-list', '--chat-id', chatId, '--member-types', 'bot,user', '--page-all', '--page-limit', '0']))
    // A bot name is the identity the caller means by "@name"; a person with the same display name is the fallback.
    const found = [...members.bots, ...members.users].find(member => member.name === name)
    return found && { id: found.member_id, name: found.name }
  } catch { return undefined }
}
/**
 * A Feishu `post` whose first element is a structured `at` node. A plain-text `@name` is literal characters and
 * notifies nobody; only the `at` element reaches the mentioned bot or person.
 */
export function mentionPostContent(text: string, mention: FeishuMention): string {
  const rest = text.replace(LEADING_MENTION, '')
  return JSON.stringify({ zh_cn: { content: [[{ tag: 'at', user_id: mention.id, user_name: mention.name },
    ...(rest ? [{ tag: 'text', text: rest }] : [])]] } })
}
/**
 * Builds the `lark-cli` arguments for one reply.
 * - A direct conversation has no topic stream, and Feishu answers `reply_in_thread` there with its generic internal
 *   error (2200), so the flag is sent only to group chats (recorded as `direct: 'true'` on the address).
 * - A resolved mention is sent as a rich-text `post` with an `at` element, so the other bot or person is notified.
 * - Without a resolved mention, `lark-cli` reads a flag value that starts with `@` as a file reference, so such a
 *   reply goes through `--content` as a text message instead of `--markdown`.
 * - A local-file link keeps its destination in the visible text, because the post Markdown node shows only its label.
 */
export function feishuReplyArgs(messageId: string, text: string, direct: boolean, idempotencyKey: string,
  mention?: FeishuMention): string[] {
  const visible = visibleFileLocations(text)
  const body = mention ? ['--content', mentionPostContent(visible, mention), '--msg-type', 'post']
    : visible.startsWith('@') ? ['--content', JSON.stringify({ text: visible })] : ['--markdown', visible]
  const topic = direct ? [] : ['--reply-in-thread']
  return ['im', '+messages-reply', '--message-id', messageId, ...body, ...topic, '--idempotency-key', idempotencyKey]
}
/** Replies in the topic of the target message in a group chat, and as a plain reply in a direct one; Feishu keeps at most one reply per idempotency key (the outgoing message's `message.id`). */
export async function sendFeishu(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const messageId = message.channel.address.messageId
  if (!messageId) throw new Error('Missing Feishu reply target')
  const text = checkedImText(visibleFileLocations(message.text))
  const mention = await feishuMention(host, message.channel.address.chatId, text)
  const reply = feishuReplyArgs(messageId, text, message.channel.address.direct === 'true', message.id, mention)
  try { await host.commands.lark(reply) }
  catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
  return 'sent'
}
/** Fallback chat link on the bot's brand; the message's own deep link on its Trigger is preferred when available. */
export const feishuLink = (address: Record<string, string>, links: ChannelLinks): ChannelLink => ({
  url: feishuChatLink(links.feishu?.brand ?? 'feishu', address.chatId ?? ''), label: { zh: '飞书消息', en: 'Feishu message' },
  ...address.messageId ? { triggerId: feishuTriggerId(address.messageId) } : {},
})
