import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type NetworkProvider, network } from '../../packages/api-network/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { backgroundTasks, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import onebot from '../../packages/plugin-adapter-onebot/src/index.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { drain, type Frame, ok, push, wire } from '../fixtures/onebot-wire.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 按需取回消息附件与群文件（onebot_download_attachment、onebot_download_group_file）：下载不另设时限，两个工具可转后台，等多久由
// 执行器管；停只认这次调用的中止信号与适配器停用。收到消息时的自动保存仍限 30 秒：同一会话后到的消息在等它。撤回自己的消息
// 不把已经撤掉的算进最近的几条：同一步里先叫的撤完再数，收到撤回通知的不算。
// 执行器、会话管理、适配器与工具都是真的；实现端、网络与存储是内存里的替身，正文由用例决定何时来，不监听端口、不联网。
// ════════════════════════════════════════════════════════════

/** 群里带附件的那条消息：两个文件，段里就有下载地址 */
const MESSAGE = {
  post_type: 'message',
  message_type: 'group',
  self_id: 10000,
  group_id: 20001,
  user_id: 30001,
  message_id: 42,
  time: 1_700_000_000,
};
const fileAt = (n: number) => ({
  type: 'file',
  data: { file: `${n}.txt`, url: `https://download.example.invalid/${n}` },
});

/** 实现端各动作的应答 */
let answers: Record<string, Frame>;
/** 撤掉的各条的消息号 */
const deleted: unknown[] = [];
vi.mock('../../packages/plugin-adapter-onebot/node_modules/ws/wrapper.mjs', async () => {
  const { onebotWire } = await import('../fixtures/onebot-wire.js');
  return onebotWire(({ action, params, echo }) => {
    if (action !== 'delete_msg') return ok(answers[action] ?? { user_id: 10000, nickname: '机器人' });
    deleted.push(params.message_id);
    // 撤回的回执隔一阵才到
    void (async () => {
      for (let i = 0; i < 20; i++) await drain();
      push({ ...ok(null), echo });
    })();
    return undefined;
  });
});

/** AbortSignal.timeout 设下的各个时限：由用例宣布到时 */
const limits: Array<{ ms: number; expire(): void }> = [];
let app: App;
beforeEach(() => {
  limits.length = 0;
  deleted.length = 0;
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const limit = new AbortController();
    limits.push({ ms, expire: () => limit.abort(new DOMException('到时', 'TimeoutError')) });
    return limit.signal;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.stop();
});

async function start() {
  answers = {
    get_msg: { ...MESSAGE, message: [fileAt(1), fileAt(2)] },
    get_group_file_url: { url: 'https://download.example.invalid/group' },
    get_flash_file_list: {
      fileset_id: 'set',
      files: [{ file_id: 'f1', file_name: 'a.txt', file_size: 3 }],
      next_cursor: '',
    },
    get_flash_file_url: { url: 'https://download.example.invalid/flash' },
  };
  app = new App({ logger: silentLogger() });
  await registerHubs(app);
  provideGateway(app);
  const host = app.bind({ provide, events, tools, backgroundTasks, sessionManager });
  const stored = new Map<string, string | Uint8Array>();
  host.provide.use(storage, memoryStorage(stored));
  host.provide.use(processService, {} as never);
  /** 在途的下载：正文由用例给完 */
  const downloads: Array<{ url: string; finish(): void }> = [];
  const fetchUntrusted: NetworkProvider['fetchUntrusted'] = async (_caller, url, init) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('ab'));
        init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
        downloads.push({
          url,
          finish() {
            controller.enqueue(new TextEncoder().encode('c'));
            controller.close();
          },
        });
      },
    });
    return new Response(body);
  };
  host.provide.use(network, { fetchUntrusted, agentFor: () => undefined } as never);
  for (const plugin of [memoryPlugin, sessionManagerPlugin, sessionValuesPlugin({}), toolsPlugin]) {
    await app.plugins.register(plugin);
  }
  const inbox: IncomingMessage[] = [];
  host.events.use.on('inbound:message', message => void inbox.push(message));
  await app.plugins.register(onebot, {
    connections: [{ url: 'ws://example.invalid', protocol: 'v11', selfId: '10000' }],
    forward: { summarize: false },
  });
  wire.emit('open');
  await drain();
  await app.plugins.register(toolOnebot);
  host.tools.use.setExecutionGuard(async () => ({ ok: true }));
  const room = host.sessionManager.use.openRoom({
    platform: 'onebot',
    selfId: '10000',
    type: 'group',
    targetId: '20001',
  }).id;
  expect(await host.sessionManager.use.roomSettled(room)).toBe(true);

  let calls = 0;
  const turn = new AbortController();
  /** 她在这个群的一轮里调工具，交回执行器给模型的结果 */
  const run = async (name: string, args: Frame) => {
    const id = ++calls;
    const { content } = await host.tools.use.execute(
      name,
      args,
      toolRequest({
        sessionId: room,
        platform: 'onebot',
        userId: '30001',
        selection: { groups: ['onebot-daily', 'onebot-group'], switches: {} },
        inbound: { messageId: '43' },
        turnId: 'zz-turn',
        callId: `zz-call-${id}`,
        signal: turn.signal,
      }),
    );
    return content;
  };
  const call = async (name: string, args: Frame) => JSON.parse(await run(name, args)) as Record<string, string>;
  return {
    room,
    run,
    call,
    turn,
    host,
    inbox,
    downloads,
    /** 转后台取这条消息的第一个附件，等到下载开始 */
    async fetchInBackground() {
      const reply = await call('onebot_download_attachment', { message_id: '42', runInBackground: true });
      expect(reply.status).toBe('running');
      await vi.waitFor(() => expect(downloads).toHaveLength(1));
    },
    /** 唯一的那个后台任务，等它落定 */
    async ended() {
      const task = () => host.backgroundTasks.use.list()[0];
      await vi.waitFor(() => expect(task().status).not.toBe('running'));
      return task();
    },
    /** 会话附件里的文件，不含元信息与说明 */
    files: () =>
      [...stored.keys()].filter(uri => uri.startsWith('attachments:/') && !/\.json$|\/README\.txt$/.test(uri)),
  };
}

describe('下载不另设时限', () => {
  it.each([
    ['消息附件', 'onebot_download_attachment', { message_id: '42' }, undefined],
    [
      '闪传里的文件',
      'onebot_download_attachment',
      { message_id: '42' },
      [{ type: 'flash_file', data: { fileset_id: 'set' } }],
    ],
    ['群文件', 'onebot_download_group_file', { file_id: 'g1', name: 'g.txt' }, undefined],
  ])('取%s：过了多久都接着收，收完存下', async (_what, tool, args, message) => {
    const { call, downloads, files } = await start();
    if (message) answers.get_msg = { ...MESSAGE, message };
    const result = call(tool, args);
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
    for (const limit of limits) limit.expire();
    downloads[0].finish();
    const { ref } = await result;
    expect(files()).toEqual([ref]);
  });

  it.each([
    ['文件名写在 file_name 的', { file_id: 'f', file_name: '周报.txt' }],
    ['同上，没有 file_id', { file_name: '周报.txt' }],
    ['两样都写的，以 file 为准', { file_id: 'f', file: '周报.txt', file_name: '月报.txt' }],
  ])('文件按原名存下：%s', async (_, data) => {
    const { call, downloads } = await start();
    answers.get_msg = {
      ...MESSAGE,
      message: [{ type: 'file', data: { ...data, url: 'https://download.example.invalid/1' } }],
    };
    const result = call('onebot_download_attachment', { message_id: '42' });
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
    downloads[0].finish();
    expect(await result).toMatchObject({ kind: 'file', name: '周报.txt', ref: expect.stringContaining('/周报.') });
  });

  it('只写了 file_name、没有来源的文件：附件与名字照留，没有名字的不算附件', async () => {
    const { inbox, downloads } = await start();
    push({ ...MESSAGE, message: [{ type: 'file', data: { file_name: '周报.txt' } }] });
    push({ ...MESSAGE, message_id: 43, message: [{ type: 'file', data: { file_name: '' } }] });
    await vi.waitFor(() => expect(inbox).toHaveLength(2));
    expect(inbox.map(m => m.attachments)).toEqual([[{ kind: 'file', data: '', name: '周报.txt' }], undefined]);
    expect(downloads).toEqual([]);
  });

  it('收到消息时的自动保存仍限 30 秒：到时没收完的不存，消息照常交出', async () => {
    const { inbox, downloads, files } = await start();
    push({ ...MESSAGE, message: [fileAt(1)] });
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
    expect(limits.map(limit => limit.ms)).toEqual([30_000]);
    limits[0].expire();
    await vi.waitFor(() => expect(inbox).toHaveLength(1));
    expect(inbox[0].attachments?.[0].data).toBe('https://download.example.invalid/1');
    expect(files()).toEqual([]);
  });
});

describe('转到后台之后', () => {
  it.each([
    ['onebot_download_attachment', { message_id: '42' }],
    ['onebot_download_group_file', { file_id: 'g1', name: 'g.txt' }],
  ])('%s：这一轮停下也照样取完，结束时通知这个会话，结果里有附件地址', async (tool, args) => {
    const { call, turn, inbox, downloads, files, ended } = await start();
    expect((await call(tool, { ...args, runInBackground: true })).status).toBe('running');
    turn.abort();
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
    downloads[0].finish();
    const task = await ended();
    expect(task.status).toBe('completed');
    expect(files()).toEqual([JSON.parse(task.result!.content).ref]);
    expect(inbox.map(m => [m.sessionId, m.source])).toEqual([[task.sessionId, `bg:${task.id}`]]);
  });

  it.each([
    ['断开', () => wire.emit('close')],
    ['换了号', () => push({ ...MESSAGE, self_id: 10009, message: ' ' })],
  ])('下载途中连接%s：已经换到地址，照样取完', async (_what, happen) => {
    const { fetchInBackground, downloads, files, ended } = await start();
    await fetchInBackground();
    happen();
    downloads[0].finish();
    expect((await ended()).status).toBe('completed');
    expect(files()).toHaveLength(1);
  });

  it('下载途中会话被删：当即停下，什么都不留，也不通知', async () => {
    const { fetchInBackground, host, inbox, downloads, files } = await start();
    await fetchInBackground();
    const [{ sessionId }] = host.backgroundTasks.use.list();
    await host.sessionManager.use.deleteSession(sessionId);
    expect(() => downloads[0].finish()).toThrow();
    await drain();
    expect(files()).toEqual([]);
    expect(host.backgroundTasks.use.list()).toEqual([]);
    expect(inbox).toEqual([]);
  });

  it('下载途中适配器停用：当即停下，按失败报给这个会话，不留半截', async () => {
    const { fetchInBackground, inbox, files, ended } = await start();
    await fetchInBackground();
    await app.plugins.disable(onebot.name);
    expect((await ended()).status).toBe('failed');
    expect(files()).toEqual([]);
    expect(inbox).toHaveLength(1);
  });
});

it('同一步取几个，各带 runInBackground：同时下载，不等前一个下完', async () => {
  const { call, downloads, files } = await start();
  const now = { runInBackground: true };
  await Promise.all([
    call('onebot_download_attachment', { message_id: '42', index: 1, ...now }),
    call('onebot_download_attachment', { message_id: '42', index: 2, ...now }),
    call('onebot_download_group_file', { file_id: 'g1', name: 'g1.txt', ...now }),
    call('onebot_download_group_file', { file_id: 'g2', name: 'g2.txt', ...now }),
  ]);
  await vi.waitFor(() => expect(downloads).toHaveLength(4));
  for (const download of downloads) download.finish();
  await vi.waitFor(() => expect(files()).toHaveLength(4));
});

describe('撤回自己的消息：最近的几条按发出的记录数', () => {
  /** 她在群里（或另写的窗口里）说过三句，消息号是 1、2、3 */
  async function said(target?: { type: string; targetId: string }) {
    const started = await start();
    const { host } = started;
    const sessionId = target
      ? host.sessionManager.use.openRoom({ platform: 'onebot', selfId: '10000', ...target }).id
      : started.room;
    await host.sessionManager.use.roomSettled(sessionId);
    for (const [at, content] of ['更早的', '第一句', '第二句'].entries()) {
      answers.send_group_msg = answers.send_private_msg = { message_id: at + 1 };
      const message: OutgoingMessage = { platform: 'onebot', sessionId, content, source: 'agent' };
      await host.events.use.emit('outbound:message', message);
      await message.delivery;
    }
    return started;
  }

  it('同一步里叫两次：撤掉最近的两条，不是两次都撤最近那条', async () => {
    const { run } = await said();
    const told = await Promise.all([run('onebot_recall_self', {}), run('onebot_recall_self', {})]);
    expect(deleted).toEqual([3, 2]);
    expect(told).toEqual(['已撤回机器人发送的 1 条消息：「第二句」', '已撤回机器人发送的 1 条消息：「第一句」']);
  });

  it('同一步里先按编号撤最近那条：接着撤的是再往前的一条', async () => {
    const { run } = await said();
    const told = await Promise.all([run('onebot_delete_msg', { message_id: '3' }), run('onebot_recall_self', {})]);
    expect(deleted).toEqual([3, 2]);
    expect(told).toEqual(['已撤回消息 3', '已撤回机器人发送的 1 条消息：「第一句」']);
  });

  it.each([
    ['群里', undefined, { notice_type: 'group_recall', group_id: 20001, user_id: 10000, operator_id: 30001 }, {}],
    [
      '私聊',
      { type: 'private', targetId: '30001' },
      { notice_type: 'friend_recall', user_id: 30001 },
      { user_id: '30001' },
    ],
  ])('%s最近那条已经被撤掉（收到了撤回通知）：撤的是再往前的一条', async (_where, target, notice, args) => {
    const { run } = await said(target);
    push({ post_type: 'notice', self_id: 10000, message_id: 3, time: MESSAGE.time, ...notice });
    await drain();
    expect(await run('onebot_recall_self', args)).toBe('已撤回机器人发送的 1 条消息：「第一句」');
    expect(deleted).toEqual([2]);
  });
});
