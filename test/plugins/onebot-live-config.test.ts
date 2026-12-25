import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { type App, hostConfig, provide } from '../../packages/core/src/index.js';
import onebot from '../../packages/plugin-adapter-onebot/src/index.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import { defaultsFrom } from '../../packages/schema-config/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { drain, type Frame, ok, push, wire, wires } from '../fixtures/onebot-wire.js';
import { roomsDouble } from '../fixtures/rooms.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { toolContext } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// 附件大小上限、合并转发处理与引用消息处理改了当场生效：QQ 连接不断，之后收到的消息与之后的取回按新值；正在处理的那一次照开头
// 读到的做完。实现端、网络、存储与会话管理都是内存里的替身，不监听端口、不联网。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
/** 每个下载地址都交回这三个字节 */
const BODY = 'abc';

/** 实现端各动作的应答，没有的回登录信息 */
let answers: Record<string, (params: Frame) => unknown>;
/** 先不回的动作，由 release 补回 */
const held = new Set<string>();
const waiting: Array<() => void> = [];
vi.mock('../../packages/plugin-adapter-onebot/node_modules/ws/wrapper.mjs', async () => {
  const { onebotWire } = await import('../fixtures/onebot-wire.js');
  return onebotWire(({ action, params, echo }) => {
    const answer = ok(answers[action]?.(params) ?? { user_id: 10000, nickname: '机器人' });
    if (!held.delete(action)) return answer;
    waiting.push(() => push({ ...answer, echo }));
    return undefined;
  });
});
/** 接下来的一次 action 先不回 */
const hold = (action: string) => void held.add(action);
const release = async () => {
  await vi.waitFor(() => expect(waiting).toHaveLength(1));
  waiting.splice(0)[0]();
};

let app: App;
let nextId: number;
beforeEach(() => {
  wires.length = 0;
  waiting.length = 0;
  held.clear();
  answers = {};
  nextId = 100;
});
afterEach(() => app.stop());

const text = (value: string) => ({ type: 'text', data: { text: value } });
const frame = (id: number, message: Frame[]) => ({
  post_type: 'message',
  message_type: 'group',
  self_id: 10000,
  group_id: 20001,
  user_id: 30001,
  message_id: id,
  time: 1_700_000_000,
  message,
});

async function start(groups: Frame) {
  const section = (live: Frame) => ({
    ...defaultsFrom(onebot.configSchema),
    connections: [{ url: 'ws://example.invalid', protocol: 'v11', selfId: '10000' }],
    ...live,
  });
  const hosted = hostedApp({ plugins: { [onebot.name]: section(groups) } });
  app = hosted.app;
  await registerHubs(app);
  provideGateway(app);
  const host = app.bind({ provide, events, hostConfig });
  const files = new Map<string, string | Uint8Array>();
  const store = memoryStorage(files);
  host.provide.use(storage, store);
  host.provide.use(processService, {} as never);
  host.provide.use(sessionManager, { ...roomsDouble(), listSessions: () => [] } as never);
  host.provide.use(sessionAttachments, sessionAttachmentsOver(store));
  host.provide.use(network, {
    fetchUntrusted: async () => new Response(BODY),
    agentFor: () => undefined,
  } as never);
  host.provide.use(llm, {
    id: 'm',
    providerId: 'p',
    contextLength: 8000,
    capabilities: ['chat'],
    chat: async () => ({ content: '写好的摘要' }),
  } as unknown as LLMModel);
  await app.plugins.register(memoryPlugin);
  const inbox: IncomingMessage[] = [];
  host.events.use.on('inbound:message', m => void inbox.push(m));
  await registerFromDoc(app, hosted.store, onebot);
  wire.emit('open');
  await drain();
  const { service, handlers } = recordTools();
  host.provide.use(tools, service);
  await app.plugins.register(toolOnebot);
  return {
    inbox,
    /** 等于在界面上保存这几组；QQ 连接要还是原来那一条、没关过 */
    async set(live: Frame) {
      const result = await host.hostConfig.use.applyPluginConfig(onebot.name, section(live));
      expect(result).toMatchObject({ reloaded: false, changed: true });
      expect(wires).toHaveLength(1);
      expect(wire).toMatchObject({ readyState: 1 });
    },
    /** 收到一条消息，等它交给网关 */
    async receive(...message: Frame[]): Promise<IncomingMessage> {
      const before = inbox.length;
      push(frame(nextId++, message));
      await vi.waitFor(() => expect(inbox).toHaveLength(before + 1));
      return inbox[before];
    },
    /** 她调一个 QQ 工具 */
    call: async (tool: string, args: Frame) =>
      String(await handlers.get(tool)!(args, toolContext({ sessionId: ROOM, platform: 'onebot' }))),
    /** 她发一个文件，交回这时存下的附件有几份 */
    async send(name: string) {
      const data = `data:text/plain;base64,${Buffer.from(BODY).toString('base64')}`;
      const m: OutgoingMessage = {
        platform: 'onebot',
        sessionId: ROOM,
        content: '',
        attachments: [{ kind: 'file', name, data }],
      };
      await host.events.use.emit('outbound:message', m);
      expect(await m.delivery).toMatchObject({ ok: true });
      return [...files.values()].filter(file => Buffer.from(file as Uint8Array).toString() === BODY).length;
    },
  };
}

const FILE = { type: 'file', data: { file: 'a.txt', url: 'https://download.example.invalid/a' } };

it('attachmentCache.maxBytes：调大之后收发的附件都存下来', async () => {
  const w = await start({ attachmentCache: { maxBytes: 1 } });
  expect((await w.receive(FILE)).attachments?.[0].data).toBe(FILE.data.url);
  expect(await w.send('b.txt')).toBe(0);
  await w.set({ attachmentCache: { maxBytes: 10 } });
  expect((await w.receive(FILE)).attachments?.[0].data).toMatch(/^attachments:\//);
  expect(await w.send('b.txt')).toBe(2);
});

it('attachmentCache.maxBytes：群文件上传的通知与转发里的附件同样按新值', async () => {
  const w = await start({ attachmentCache: { maxBytes: 1 }, forward: { summarize: false } });
  answers.get_group_file_url = () => ({ url: FILE.data.url });
  answers.get_forward_msg = () => ({ messages: [{ content: [FILE] }] });
  const forward = { type: 'forward', data: { id: 'f' } };
  const uploaded = async () => {
    const seen = w.inbox.length;
    push({
      post_type: 'notice',
      notice_type: 'group_upload',
      self_id: 10000,
      group_id: 20001,
      user_id: 30001,
      file: { id: 'x', name: 'a.txt', size: 3, busid: 1 },
    });
    await vi.waitFor(() => expect(w.inbox).toHaveLength(seen + 1));
    return w.inbox[seen].attachments?.[0].data;
  };
  expect(await uploaded()).toBe(FILE.data.url);
  expect((await w.receive(forward)).forwards?.[0].content).not.toContain('attachments:/');
  await w.set({ attachmentCache: { maxBytes: 10 }, forward: { summarize: false } });
  expect(await uploaded()).toMatch(/^attachments:\//);
  expect((await w.receive(forward)).forwards?.[0].content).toContain('attachments:/');
});

it('attachmentCache.fetchMaxBytes：下一次取回按新值；换地址的途中改小了，这一次照旧取完', async () => {
  const w = await start({ attachmentCache: { fetchMaxBytes: 1 } });
  const fetch = () => w.call('onebot_download_attachment', { message_id: '42', index: 1 });
  answers.get_msg = () => frame(42, [FILE]);
  await expect(fetch()).rejects.toThrow('附件超过单文件上限 1 字节');
  await w.set({ attachmentCache: { fetchMaxBytes: 3 } });
  expect(await fetch()).toContain('attachments:/');

  answers.get_msg = () => frame(42, [{ type: 'flash_file', data: { fileset_id: 'set', name: '照片' } }]);
  answers.get_flash_file_list = () => ({
    fileset_id: 'set',
    files: [{ file_id: 'f1', file_name: 'a.txt', file_size: 3 }],
    next_cursor: '',
  });
  answers.get_flash_file_url = () => ({ url: FILE.data.url });
  hold('get_flash_file_url');
  const fetching = fetch();
  await vi.waitFor(() => expect(waiting).toHaveLength(1));
  await w.set({ attachmentCache: { fetchMaxBytes: 1 } });
  await release();
  expect(await fetching).toContain('attachments:/');
});

it('reply.maxDepth：下一条引用按新层数查；查到一半改小了，这一条照旧查完', async () => {
  // 不足一层的按一层，小数舍去
  const w = await start({ reply: { maxDepth: 0 } });
  const quoting = (id: number, said: string) => [{ type: 'reply', data: { id: String(id) } }, text(said)];
  const kept: Record<string, Frame[]> = { 3: quoting(2, '第三句'), 2: quoting(1, '第二句'), 1: [text('第一句')] };
  answers.get_msg = ({ message_id }) => frame(Number(message_id), kept[String(message_id)]);
  const quoted = async () => (await w.receive(...quoting(3, '看这个'))).replyTo?.content;

  expect(await quoted()).toBe('第三句');
  await w.set({ reply: { maxDepth: 2.5 } });
  expect(await quoted()).not.toContain('第一句');
  await w.set({ reply: { maxDepth: 3 } });
  expect(await quoted()).toMatch(/第三句.*第二句.*第一句/s);

  hold('get_msg');
  const pending = quoted();
  await vi.waitFor(() => expect(waiting).toHaveLength(1));
  await w.set({ reply: { maxDepth: 1 } });
  await release();
  expect(await pending).toMatch(/第三句.*第二句.*第一句/s);
});

it('forward：下一条转发按新配置展开；展开到一半改了，这一条照旧', async () => {
  const w = await start({ forward: { summarize: false, maxNodesPerLevel: 1 } });
  answers.get_forward_msg = () => ({ messages: [{ content: [text('甲说')] }, { content: [text('乙说')] }] });
  const expanded = async () =>
    (await w.receive({ type: 'forward', data: { id: `f${nextId}` } })).forwards?.[0].content ?? '';

  const first = await expanded();
  expect(first).toContain('甲说');
  expect(first).not.toContain('乙说');
  await w.set({ forward: { summarize: true } });
  expect(await expanded()).toContain('写好的摘要');

  hold('get_forward_msg');
  const pending = expanded();
  await vi.waitFor(() => expect(waiting).toHaveLength(1));
  await w.set({ forward: { enabled: false, summarize: false } });
  await release();
  expect(await pending).toContain('写好的摘要');

  // 关了自动展开，她要看时照样取回全部：单层条数上限只管自动展开
  await w.set({ forward: { enabled: false, maxNodesPerLevel: 1 } });
  const id = `f${nextId}`;
  expect(await expanded()).not.toContain('甲说');
  expect(await w.call('onebot_get_forward_msg', { id })).toContain('乙说');
});
