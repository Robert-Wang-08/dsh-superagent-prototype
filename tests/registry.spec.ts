import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import type { SourceKind } from '../src/sources/kind.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { OutboundMessage } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { feishuChannel, feishuTrigger, feishuTriggerId } from '../src/sources/feishu-trigger.ts'
import { feishuReplyArgs, visibleFileLocations } from '../src/sources/feishu-channel.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'

const probe: SourceKind<{ interval: number }> = {
  kind: 'probe', title: { zh: '探针', en: 'Probe' }, description: { zh: '', en: '' }, health: [],
  schema: z.object({ interval: z.number().int().min(1).default(5) }).strict(),
  fields: [{ key: 'interval', type: 'number', min: 1, max: 60, label: { zh: '间隔', en: 'Interval' } }],
}

describe('Source registry', () => {
  it('lists every installed kind with defaults, in id order, followed by stored instances whose kind is not installed', () => {
    const settings = SettingsSchema.parse({ sources: { probe: { enabled: false, config: { interval: 9 } }, retired: { enabled: true, config: { x: 1 } } } })
    const sources = new SourceRegistry(() => settings)
    sources.register(probe); sources.register(githubKind)
    expect(sources.instances()).toEqual([
      { id: 'github', kind: 'github', enabled: true, config: { repository: '', cli: '', pollSeconds: 60, failuresBeforeError: 3,
        observeIssues: false, observePulls: false, observeComments: false, observeCi: false }, installed: true },
      { id: 'probe', kind: 'probe', enabled: false, config: { interval: 9 }, installed: true },
      { id: 'retired', kind: 'retired', enabled: true, config: { x: 1 }, installed: false },
    ])
  })
  it('validates submitted instances with the kind schema and refuses kinds that are not installed', () => {
    const sources = new SourceRegistry(() => SettingsSchema.parse({}))
    sources.register(probe)
    expect(sources.validate('probe', { enabled: true, config: {} })).toEqual({ enabled: true, config: { interval: 5 } })
    expect(() => sources.validate('probe', { enabled: true, config: { interval: 0 } })).toThrow()
    expect(() => sources.validate('missing', { enabled: true, config: {} })).toThrow('not installed')
  })
  it('sends, links and reads a kind\'s Threads through its own channel and context, and nothing for a kind without them', async () => {
    const sources = new SourceRegistry(() => SettingsSchema.parse({ sources: { probe: { enabled: true, config: { interval: 7 } } } }))
    const sent: OutboundMessage[] = []
    const read: unknown[] = []
    sources.register({ ...probe,
      channel: { send: async (_host, message) => { sent.push(message); return 'sent' },
        link: address => ({ url: `https://probe/${address.room}`, label: { zh: '探针', en: 'Probe' } }) },
      threadContext: { messageId: trigger => String(trigger.meta.id), read: async (_commands, trigger, part, cursor, config) => {
        read.push([trigger.id, part, cursor, config.interval])
        return { messages: [{ id: 'm1', from: 'u', at: '1', text: '' }],
          body: { page: cursor ?? 'first' } }
      } } })
    const commands = {} as Commands
    const message = (source: string): OutboundMessage => ({ id: 'r1', channel: { source, thread: 'probe:1', address: { room: 'r' } },
      text: 'hi', kind: 'reply' })
    expect(await sources.send(message('probe'), commands)).toBe('sent')
    expect(sent).toEqual([message('probe')])
    // A kind that is not installed keeps its replies waiting; links to it have no page.
    expect(await sources.send(message('retired'), commands)).toBe('waiting')
    expect(sources.link(message('probe').channel, {})).toEqual({ url: 'https://probe/r', label: { zh: '探针', en: 'Probe' } })
    expect(sources.link(message('retired').channel, {})).toEqual({ url: '', label: { zh: 'retired', en: 'retired' } })
    const trigger = { id: 't1', source: 'probe', threads: [{ source: 'probe', id: '1' }], actor: { source: 'probe', id: 'u' }, human: true,
      at: '', text: 'hi', meta: { id: 'm1' } }
    const context = sources.threadContext(trigger)!
    expect(context.messageId).toBe('m1')
    expect(await context.read(commands, 'thread', '2')).toMatchObject({ body: { page: '2' } })
    expect(read).toEqual([['t1', 'thread', '2', 7]])
    expect(context.images('img_x')).toEqual([])
    await expect(context.image({} as Agent, commands, { id: 'm1', text: '' }, 'img_x', '',
      new AbortController().signal)).rejects.toThrow('no images')
    // A kind without a channel or a context has neither.
    sources.register({ ...probe, kind: 'quiet' })
    expect(await sources.send(message('quiet'), commands)).toBe('gone')
    expect(sources.threadContext({ ...trigger, source: 'quiet' })).toBeUndefined()
  })
  it('refuses a kind that declares a health entry another kind or dsh-superagent itself reports, and gives up its entries at unregister', () => {
    const board = new HealthBoard()
    // Pre-claim built-in health entries; sync:* entries are reserved for settings sync.
    for (const name of ['runtime', 'reply']) board.claim(name)
    const sources = new SourceRegistry(() => SettingsSchema.parse({}), board)
    const unregister = sources.register(githubKind)
    expect(() => sources.register({ ...probe, health: ['github'] })).toThrow('declares the health entry github')
    for (const name of ['runtime', 'reply', 'sync:github']) expect(() => sources.register({ ...probe, health: ['probe', name] })).toThrow(name)
    expect(sources.kind('probe')).toBeUndefined()
    sources.register({ ...probe, health: ['probe'] })
    const context = (kind: { kind: string; health: readonly string[] }) => sourceContextOf({ sources } as unknown as SourceContextDeps, kind)
    const first = context(githubKind)
    first.report('github', { state: 'ready', detail: 'ok' })
    expect(board.all.github).toEqual({ state: 'ready', detail: 'ok' })
    expect(() => first.report('probe', { state: 'ready', detail: '' })).toThrow('has no health entry probe')
    // A report sent after its kind unregisters (such as from an exiting CLI listener) is ignored and does not affect a later registration.
    unregister()
    expect(() => first.report('github', { state: 'error', detail: 'WARN exiting' })).not.toThrow()
    expect(board.all.github).toBeUndefined()
    sources.register(githubKind)
    first.report('github', { state: 'error', detail: 'late' })
    expect(board.all.github).toEqual({ state: 'starting', detail: '' })
    context(githubKind).report('github', { state: 'ready', detail: 'again' })
    expect(board.all.github).toEqual({ state: 'ready', detail: 'again' })
  })
  it('names the Trigger whose message a Trigger\'s message answers, where its kind can', () => {
    const sources = new SourceRegistry(() => SettingsSchema.parse({}))
    sources.register(feishuKind); sources.register(githubKind)
    const reply = feishuTrigger({ message_id: 'om_2', chat_id: 'oc_1', chat_type: 'group', sender_id: 'ou_alice', sender_type: 'user',
      content: 'yes', create_time: '1757376000000', parent_id: 'om_1' }, 'ou_bot', 'cli_bot')!
    expect(sources.repliesTo(reply)).toBe(feishuTriggerId('om_1'))
    expect(sources.repliesTo({ ...reply, meta: { ...reply.meta, parentId: undefined } })).toBeUndefined()
    expect(sources.repliesTo({ ...reply, source: 'github' })).toBeUndefined()
  })
  it('finds what a search query names in each kind\'s terms', () => {
    const sources = new SourceRegistry(() => SettingsSchema.parse({}))
    sources.register(feishuKind); sources.register(githubKind)
    expect(sources.find('#12')).toEqual({ threads: ['github:12'], terms: [] })
    expect(sources.find('https://github.com/acme/widgets/pull/7#issuecomment-3')).toEqual({ threads: ['github:7'], terms: [] })
    expect(sources.find('see om_abc and om_abc, om_def')).toEqual({ threads: [], terms: ['om_abc', 'om_def'] })
    expect(sources.find('login fails')).toEqual({ threads: [], terms: [] })
    expect(feishuKind.policy!.unnamed).toEqual({ person: { zh: '飞书用户', en: 'Feishu user' }, bot: { zh: '飞书机器人', en: 'Feishu bot' } })
  })
  it('refuses a second registration of one kind and forgets a kind after its disposer runs', () => {
    const sources = new SourceRegistry(() => SettingsSchema.parse({}))
    const dispose = sources.register(probe)
    expect(() => sources.register(probe)).toThrow('already registered')
    dispose()
    expect(sources.instance('probe')).toBeUndefined()
  })
  it('validates each Source\'s part of the Policy with its kind, keeping parts of kinds that are not installed as stored', () => {
    const sources = new SourceRegistry(() => SettingsSchema.parse({ policy: { sources: { feishu: { allowed: [{ id: 'ou_alice' }] } } } }))
    sources.register(feishuKind); sources.register(githubKind)
    expect(sources.validatePolicy({ feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }] }, retired: { allowed: [], x: 1 } }))
      .toEqual({ feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }], syncChat: '', admission: {} }, retired: { allowed: [], x: 1 } })
    expect(() => sources.validatePolicy({ feishu: { allowed: [{ id: 'alice' }] } })).toThrow()
    expect(sources.policyPart('feishu')).toEqual({ allowed: [{ id: 'ou_alice' }], syncChat: '', admission: {} })
    expect(sources.policyPart('github')).toEqual({ allowed: [], admission: {} })
    sources.register(probe)
    expect(sources.policyPart('probe')).toBeUndefined()
  })
  it('allows a reply only on a Channel whose Source still listens to its chat', () => {
    const settings = SettingsSchema.parse({ sources: { feishu: { enabled: true, config: { chats: [{ chatId: 'oc_team', listen: 'mentions' }], directMessages: false } } } })
    const sources = new SourceRegistry(() => settings)
    expect(sources.channelAllowed({ source: 'feishu', address: { chatId: 'oc_team' } })).toBe(false)
    sources.register(feishuKind); sources.register(githubKind)
    expect(sources.channelAllowed({ source: 'feishu', address: { chatId: 'oc_team' } })).toBe(true)
    expect(sources.channelAllowed({ source: 'feishu', address: { chatId: 'oc_other' } })).toBe(false)
    // A direct chat's id starts with oc_ too; the address says it is direct, and with direct messages off it gets no reply.
    expect(sources.channelAllowed(feishuChannel('oc_dm', 'om_1', true))).toBe(false)
    expect(sources.channelAllowed({ source: 'github', address: { number: '7' } })).toBe(true)
  })
  it('delivers a reply to a direct message under the default settings', async () => {
    const sources = new SourceRegistry(() => SettingsSchema.parse({}))
    sources.register(feishuKind)
    const trigger = feishuTrigger({ message_id: 'om_dm', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_alice', sender_type: 'user',
      content: 'fix it', create_time: '1757376000000' }, 'ou_bot', 'cli_bot')!
    const channel = trigger.channel!
    expect(channel.address).toEqual({ chatId: 'oc_dm', messageId: 'om_dm', direct: 'true' })
    expect(sources.channelAllowed(channel)).toBe(true)
    const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
    const run = vi.spyOn(commands, 'run').mockResolvedValue('{"ok":true,"data":{}}')
    const reply: OutboundMessage = { id: 'reply-1', channel, text: 'Done', kind: 'reply' }
    expect(await sources.send(reply, commands)).toBe('sent')
    expect(run.mock.calls[0]![1]).toEqual(expect.arrayContaining(['+messages-reply', '--message-id', 'om_dm']))
    // A direct chat has no topic stream: Feishu answers reply_in_thread with 2200.
    expect(run.mock.calls[0]![1]).not.toContain('--reply-in-thread')
  })
  it('replies in the topic for a group and turns a resolved mention into a rich-text post', () => {
    // Group chats get the topic stream.
    expect(feishuReplyArgs('om_1', '收到', false, 'key')).toEqual(expect.arrayContaining(['--markdown', '收到', '--reply-in-thread']))
    // A resolved @name becomes a post whose first element is an at node; plain-text @ notifies nobody.
    const mention = feishuReplyArgs('om_1', '@hermes-97x 连接测试', true, 'key', { id: 'ou_hermes', name: 'hermes-97x' })
    expect(mention).toEqual(expect.arrayContaining(['--content', JSON.stringify({ zh_cn: { content: [[
      { tag: 'at', user_id: 'ou_hermes', user_name: 'hermes-97x' }, { tag: 'text', text: ' 连接测试' }]] } }), '--msg-type', 'post']))
    // Unresolved, lark-cli would read a flag value starting with @ as a file reference, so the text goes through --content instead.
    const unresolved = feishuReplyArgs('om_1', '@bot 收到', true, 'key')
    expect(unresolved).toEqual(expect.arrayContaining(['--content', JSON.stringify({ text: '@bot 收到' })]))
    expect(unresolved).not.toContain('--markdown')
    expect(unresolved).not.toContain('--reply-in-thread')
  })
  it('resolves a leading mention to the chat member open_id and still replies when the lookup fails', async () => {
    const sources = new SourceRegistry(() => SettingsSchema.parse({}))
    sources.register(feishuKind)
    const trigger = feishuTrigger({ message_id: 'om_group', chat_id: 'oc_group', chat_type: 'group', sender_id: 'ou_alice', sender_type: 'user',
      content: 'fix it', create_time: '1757376000000' }, 'ou_bot', 'cli_bot')!
    const channel = trigger.channel!
    const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
    const lark = vi.spyOn(commands, 'lark')
    lark.mockResolvedValueOnce({ bots: [{ member_id: 'ou_hermes', name: 'hermes-97x' }], users: [], has_more: false } as never)
    lark.mockResolvedValueOnce({} as never)
    const reply: OutboundMessage = { id: 'reply-2', channel, text: '@hermes-97x 连接测试，收到请回复 ok', kind: 'reply' }
    expect(await sources.send(reply, commands)).toBe('sent')
    expect(lark.mock.calls[0]![0]).toEqual(expect.arrayContaining(['+chat-members-list', '--chat-id', 'oc_group', '--member-types', 'bot,user']))
    expect(lark.mock.calls[1]![0]).toEqual(expect.arrayContaining(['+messages-reply', '--msg-type', 'post', '--content',
      JSON.stringify({ zh_cn: { content: [[{ tag: 'at', user_id: 'ou_hermes', user_name: 'hermes-97x' },
        { tag: 'text', text: ' 连接测试，收到请回复 ok' }]] } })]))
    // A failed member lookup never blocks the reply; it goes out as the text message it used to be.
    lark.mockRejectedValueOnce(new Error('rate limited'))
    lark.mockResolvedValueOnce({} as never)
    const ghost: OutboundMessage = { id: 'reply-3', channel, text: '@ghost 收到', kind: 'reply' }
    expect(await sources.send(ghost, commands)).toBe('sent')
    expect(lark.mock.calls[3]![0]).toEqual(expect.arrayContaining(['--content', JSON.stringify({ text: '@ghost 收到' })]))
  })
  it('keeps a local file location visible instead of hiding it behind a link label', () => {
    const text = '周报完成：[关系图谱 HTML](<C:/work/近一周.html>)、[Markdown](C:/work/周报.md)、[PR](<https://github.com/x/y/pull/1>)。'
    expect(feishuReplyArgs('om_1', text, true, 'key')).toEqual(expect.arrayContaining(['--markdown',
      '周报完成：关系图谱 HTML（C:/work/近一周.html）、Markdown（C:/work/周报.md）、[PR](<https://github.com/x/y/pull/1>)。']))
  })
  it('exposes UNC, file URI and POSIX paths, and leaves web links and code spans alone', () => {
    expect(visibleFileLocations('[a](<\\\\server\\share\\a.md>) [b](<file:///C:/b.md>) [c](/home/u/c.md) [d](<./d.md>)'))
      .toBe('a（\\\\server\\share\\a.md） b（file:///C:/b.md） c（/home/u/c.md） [d](<./d.md>)')
    // A link that appears as literal text inside a code span is not a link.
    expect(visibleFileLocations('`[a](<C:/a.md>)` 和 [a](<C:/a.md>)')).toBe('`[a](<C:/a.md>)` 和 a（C:/a.md）')
    // A link already labelled with its path does not repeat it.
    expect(visibleFileLocations('[C:/a.md](<C:/a.md>)')).toBe('C:/a.md')
    // The rewrite is stable, so a retried delivery sends the same text.
    expect(visibleFileLocations(visibleFileLocations('[a](<C:/a.md>)'))).toBe('a（C:/a.md）')
  })
})
