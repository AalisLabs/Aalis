import { processService } from '@aalis/api-process';
import { storage } from '@aalis/api-storage';
import { type ToolCallContext, tools } from '@aalis/api-tools';
import { App, provide, services } from '@aalis/core';
import { formatTimeLabel, type IncomingMessage, type OutgoingMessage, WellKnownKinds } from '@aalis/schema-message';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { type NetworkProvider, network } from '../../packages/api-network/src/index.js';
import { platform } from '../../packages/api-platform/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import onebot from '../../packages/plugin-adapter-onebot/src/index.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import archivePlugin from '../../packages/plugin-message-archive/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { drain, type Frame, ok, push, wire } from '../fixtures/onebot-wire.js';
import { roomsDouble, sessionInfoOf } from '../fixtures/rooms.js';
import { PNG_BYTES } from '../fixtures/service-ref.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { toolContext } from '../fixtures/tool-call.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

let reply: (action: string, params: Frame) => Frame | undefined;
let account: number;
const actions: { action: string; params: Frame; account: number }[] = [];
vi.mock('../../packages/plugin-adapter-onebot/node_modules/ws/wrapper.mjs', async () => {
  const { onebotWire } = await import('../fixtures/onebot-wire.js');
  return onebotWire(({ action, params }) => {
    actions.push({ action, params, account });
    return reply(action, params);
  });
});
const room = 'onebot:10000:group:20001';
const incoming = (id: number, extra: Frame = {}) => ({
  post_type: 'message',
  message_type: 'group',
  group_id: 20001,
  user_id: 30001,
  self_id: 10000,
  time: 1700000000 + id,
  message_id: id,
  message: `话${id}`,
  ...extra,
});
const beat = (online: boolean) =>
  push({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: account, status: { online, good: online } });
const sentAs = () => actions.filter(a => a.action === 'send_group_msg').map(a => a.account);
let app: App;
afterEach(async () => {
  await app.stop();
});
async function start(
  history?: Frame[],
  answer?: (action: string, params: Frame) => Frame | undefined,
  options: { maxBytes?: number; fetchMaxBytes?: number; protocol?: string; split?: boolean } = {},
) {
  account = 10000;
  actions.length = 0;
  reply = (action, params) =>
    answer?.(action, params) ??
    ok(
      action === 'get_login_info' || action === 'get_self_info'
        ? { user_id: account, nickname: '机器人' }
        : action === 'get_group_msg_history'
          ? { messages: history ?? [] }
          : action === 'get_msg'
            ? incoming(99, { self_id: account, message: `引文来自${account}` })
            : action === 'get_group_file_url'
              ? { url: 'data:text/plain;base64,YWJj' }
              : { message_id: actions.length },
    );
  const warnings: string[] = [];
  const debugs: string[] = [];
  const logger = {
    ...silentLogger(),
    warn: (...args: unknown[]) => void warnings.push(args.join(' ')),
    debug: (...args: unknown[]) => void debugs.push(args.join(' ')),
  };
  logger.child = () => logger;
  app = new App({ logger });
  await registerHubs(app);
  provideGateway(app);
  const host = app.bind({ provide, events, memory, messageArchive, platform });
  const files = new Map();
  const store = memoryStorage(files);
  host.provide.use(storage, store);
  const fetchUntrusted = vi.fn<NetworkProvider['fetchUntrusted']>(async () => new Response('abc'));
  host.provide.use(network, {
    fetchUntrusted,
    agentFor: () => ({
      addRequest() {
        throw new Error('禁止联网');
      },
    }),
  } as never);
  host.provide.use(processService, {
    makeTempDir: async () => ({ uri: 'tmp:/audio', path: '/audio', cleanup: () => store.delete('tmp:/audio') }),
    readExternalFile: async (path: string) => {
      if (path !== 'file:///audio/file.mp3') throw new Error('未知音频路径');
      return Buffer.from('abc');
    },
    execFile: async () => {
      if ((await store.readFile('tmp:/audio/in.bin', 'utf8')) !== 'abc') throw new Error('无法解码');
      await store.writeFile('tmp:/audio/out.wav', Buffer.alloc(300, 1));
    },
  } as never);
  host.provide.use(sessionManager, {
    ...roomsDouble(),
    listSessions: () => (history ? [sessionInfoOf(room)] : []),
  } as never);
  const attachments = sessionAttachmentsOver(store);
  host.provide.use(sessionAttachments, attachments);
  await app.plugins.register(memoryPlugin);
  await app.plugins.register(archivePlugin);
  if (history)
    await host.memory.use.saveMessage(room, {
      role: 'user',
      content: '锚点',
      timestamp: 1700000001000,
      metadata: { messageId: '1' },
    });
  const inbox: IncomingMessage[] = [];
  const delivered: OutgoingMessage[] = [];
  host.events.use.on('inbound:message', m => void inbox.push(m));
  host.events.use.on('outbound:delivered', m => void delivered.push(m));
  await app.plugins.register(onebot, {
    connections: [{ url: 'ws://example.invalid', protocol: options.protocol ?? 'v11', selfId: '10000' }],
    splitMessage: { enabled: options.split ?? false, patterns: ['。'], delayPerChar: 0 },
    attachmentCache: { maxBytes: options.maxBytes ?? 10 * 1024 * 1024, fetchMaxBytes: options.fetchMaxBytes },
    forward: { summarize: false },
  });
  expect(app.plugins.getPlugin(onebot.name)?.state, String(app.plugins.getPlugin(onebot.name)?.failure)).toBe('active');
  wire.emit('open');
  await drain();
  expect(actions.map(a => a.action)).toContain(options.protocol === 'v12' ? 'get_self_info' : 'get_login_info');
  const send = async (content: string, markup = false) => {
    const m: OutgoingMessage = { platform: 'onebot', sessionId: room, content, source: 'system', markup };
    await host.events.use.emit('outbound:message', m);
    return m.delivery;
  };
  const adapter = () => host.platform.list().find(p => p.use.platform === 'onebot')!.use;
  const rows = () => host.memory.use.getFullHistory(room, Infinity);
  const ids = async () => (await rows()).map(m => m.metadata?.messageId);
  return {
    inbox,
    delivered,
    send,
    files,
    store,
    host,
    rows,
    ids,
    adapter,
    warnings,
    debugs,
    attachments,
    fetchUntrusted,
  };
}
async function recorder(sessionId = room, context: Partial<ToolCallContext> = {}) {
  const { service, handlers } = recordTools();
  app.bind({ provide }).provide.use(tools, service);
  await app.plugins.register(toolOnebot);
  return (name: string, args: Frame = {}) =>
    handlers.get(name)!(args, { ...toolContext({ sessionId, platform: 'onebot' }), ...context });
}

describe('实现端回失败，原话里带着本机的目录与签名', () => {
  const said =
    "读不到 file:///srv/zz-secret/a.bin 与 '/srv/zz-secret/My Data/b.amr'，https://a.invalid/x?rkey=zz-secret";
  const shown = "读不到 a.bin 与 'b.amr'，a.invalid";

  it.each([
    ['群文件上传', 'upload_group_file', { kind: 'file', name: 'a.txt', data: 'data:/a' }, 1200],
    ['图片的消息段', 'send_group_msg', { kind: 'image', name: 'a.png', data: 'data:/a' }, 1200],
    ['说不准发没发出的', 'send_group_msg', { kind: 'image', name: 'a.png', data: 'data:/a' }, 1504],
  ] as const)('发附件（%s）：告警、投递结果与存档里都去掉', async (_what, action, att, retcode) => {
    const t = await start(undefined, a => (a === action ? { status: 'failed', retcode, message: said } : undefined));
    t.files.set('data:/a', PNG_BYTES);
    const m: OutgoingMessage = {
      platform: 'onebot',
      sessionId: room,
      content: '',
      source: 'agent',
      attachments: [att],
    };
    await t.host.events.use.emit('outbound:message', m);
    const result = await m.delivery;
    await drain();
    const record = (await t.rows()).find(row => row.kind === WellKnownKinds.OutboundDeliveryFailed);
    expect(result).toMatchObject({ ok: false });
    expect(record).toBeDefined();
    expect(t.warnings).toEqual([expect.stringContaining(shown)]);
    expect(JSON.stringify([result, record, t.warnings, t.debugs])).not.toContain('zz-secret');
  });

  it('按需取回语音时换地址：工具的报错里去掉', async () => {
    const record = { type: 'record', data: { file: 'v.amr' } };
    await start(undefined, a =>
      a === 'get_msg'
        ? ok(incoming(42, { message: [record], sender: { user_id: 30001 } }))
        : a === 'get_record'
          ? { status: 'failed', retcode: 1200, wording: said }
          : undefined,
    );
    const call = await recorder();
    await expect(call('onebot_download_attachment', { message_id: '42' })).rejects.toThrow(
      new Error(`OneBot action get_record 失败（retcode=1200）：${shown}`),
    );
  });
});

describe('中途断线与换号分开说', () => {
  /** 正在给的这一次应答收下之后，当即断开或换号 */
  const afterAnswer = (happen: () => unknown) => queueMicrotask(() => queueMicrotask(happen));
  const drop = () => wire.emit('close');
  const report = (self_id: number) => push(incoming(2, { self_id, message: ' ' }));
  const swap = () => report(20000);

  it.each([
    ['断线', drop, '这条连接断开过'],
    ['换号', swap, '这条连接已换成别的账号'],
  ])('分条发送途中%s：剩下的不再发，原因说准', async (_what, happen, why) => {
    const answer = (action: string) => {
      if (action === 'send_group_msg') afterAnswer(happen);
      return undefined;
    };
    const { send } = await start(undefined, answer, { split: true });
    // 早先换走又换回来过的，不算这一次的原因
    swap();
    report(10000);
    const delivery = await send('这是第一句，长一些。这是第二句，长一些。', true);
    expect(sentAs()).toHaveLength(1);
    expect(JSON.stringify(delivery)).toContain(`OneBot 连接不可用：selfId=10000 (${why})`);
  });

  it.each([
    ['断线', drop, '这条连接断开过'],
    ['换号', swap, '这条连接已换成别的账号'],
  ])('查待处理的申请之后%s：不发审批，原因说准', async (_what, happen, why) => {
    const { adapter } = await start(undefined, action => {
      if (action !== 'get_group_system_msg') return undefined;
      afterAnswer(happen);
      return ok({ join_requests: [{ group_id: 20001, requester_uin: 30001, flag: 'f' }], invited_requests: [] });
    });
    const { handleGroupRequest } = adapter() as unknown as Record<string, (...args: unknown[]) => Promise<string>>;
    await expect(handleGroupRequest('10000', 'add', '30001', '20001', true)).rejects.toThrow(why);
    expect(actions.map(a => a.action)).not.toContain('set_group_add_request');
  });

  it.each([
    ['断线', drop, '这条连接断开过'],
    ['换号', swap, '这条连接已换成别的账号'],
  ])('收到语音、还没去换地址就%s：不再去换，日志里的原因说准', async (_what, happen, why) => {
    const { inbox, debugs } = await start();
    push(incoming(3, { message: [{ type: 'record', data: { file: 'a.amr', url: 'https://example.invalid/a.amr' } }] }));
    happen();
    await vi.waitFor(() => expect(inbox).toHaveLength(1));
    expect(actions.map(a => a.action)).not.toContain('get_record');
    expect(debugs.find(line => line.includes('get_record'))).toContain(why);
  });
});

describe('账号归属：实现端报出账号的证据都经同一个入口认', () => {
  it('换号后的第一条消息正文为空，也按新号认：之后往原账号的群发的不经这条连接', async () => {
    const { send } = await start();
    account = 20000;
    push(incoming(2, { self_id: account, message: ' ' }));
    await send('发给原账号的群');
    expect(sentAs()).toEqual([]);
  });

  it('换号后的好友申请按新号认', async () => {
    const { send } = await start();
    account = 20000;
    push({ post_type: 'request', request_type: 'friend', self_id: account, user_id: 30001, flag: 'friend' });
    await drain();
    await send('给原账号的窗口');
    expect(sentAs()).toEqual([]);
  });

  it('换号后的通知按新号认', async () => {
    const { send } = await start();
    account = 20000;
    push({ post_type: 'notice', notice_type: 'group_increase', self_id: account, group_id: 20001, user_id: 30002 });
    await drain();
    await send('给原账号的窗口');
    expect(sentAs()).toEqual([]);
  });

  it('工具查到的登录信息是另一个账号：按换号认，之后往原账号的群发的不经这条连接', async () => {
    const { send } = await start();
    const call = await recorder();
    account = 20000;
    expect(JSON.parse(await call('onebot_get_login_info')).user_id).toBe(20000);
    await send('原账号的消息');
    expect(sentAs()).toEqual([]);
  });

  it('准备期间这条连接换了号：引用不再经它取，只留引用号；交出的仍是收件时的账号', async () => {
    const { inbox } = await start();
    push(incoming(2, { message: '[CQ:reply,id=99]回复' }));
    account = 20000;
    beat(true);
    await drain();
    expect(inbox[0]?.selfId).toBe('10000');
    expect(inbox[0].replyTo).toEqual({ messageId: '99' });
    expect(actions.filter(a => a.action === 'get_msg' && a.account === 20000)).toEqual([]);
  });

  it('self_id 为 0 的消息按没带 self_id 认：记在这条连接的账号下', async () => {
    const { inbox } = await start();
    push(incoming(2, { self_id: 0 }));
    await drain();
    expect(inbox.map(m => m.selfId)).toEqual(['10000']);
  });

  it('补存档不收解析出的收件账号是别的账号的同群记录', async () => {
    const { ids } = await start([incoming(1), incoming(2, { self_id: 20000 }), incoming(3, { self_id: 0 })]);
    expect(await ids()).toEqual(['1', '3']);
  });

  it('补存档认写成字符串的发送时间，不能换算成整数毫秒的不收', async () => {
    const { ids } = await start([
      incoming(1),
      incoming(2, { time: '1700000002' }),
      incoming(3, { time: 1700000003.00001 }),
      incoming(4, { time: 1e14 }),
    ]);
    expect(await ids()).toEqual(['1', '2']);
  });

  it.each(
    [0, '0', undefined, null, false, ' ', [], '未知'].map(timestamp => ({ timestamp })),
  )('换号回来后按到期时间 $timestamp 核实禁言，缺失或无效时保留本地禁言', async ({ timestamp }) => {
    const { adapter } = await start(undefined, a =>
      a === 'get_group_member_info' ? ok({ role: 'member', shut_up_timestamp: timestamp }) : undefined,
    );
    push({
      post_type: 'notice',
      notice_type: 'group_ban',
      sub_type: 'ban',
      group_id: 20001,
      self_id: 10000,
      user_id: 10000,
      duration: 600,
    });
    await drain();
    const mutes = adapter() as unknown as { getSelfMutes(): unknown[] };
    expect(mutes.getSelfMutes()).toHaveLength(1);
    account = 20000;
    beat(true);
    await drain();
    account = 10000;
    beat(true);
    await drain();
    push(incoming(3));
    await drain();
    expect(mutes.getSelfMutes()).toHaveLength(timestamp === 0 || timestamp === '0' ? 0 : 1);
  });
});

describe('补存档', () => {
  it('别的群的同号记录不截断本群的历史', async () => {
    const { ids } = await start([incoming(1), incoming(2), incoming(1, { group_id: 20002 }), incoming(3)]);
    expect(await ids()).toEqual(['1', '2', '3']);
  });

  it('补回的闪传同实时收到的一样列出里面的文件', async () => {
    const card = [{ type: 'flash_file', data: { fileset_id: 'set', name: '照片', file_size: '3', expire_time: '0' } }];
    const { rows } = await start([incoming(1), incoming(2, { message: card })], action =>
      action === 'get_flash_file_list'
        ? ok({ fileset_id: 'set', files: [{ file_id: 'f', file_name: 'a.txt', file_size: 3 }], next_cursor: '' })
        : undefined,
    );
    expect((await rows()).at(-1)?.content).toContain(
      '[闪传: 「照片」，共 3 B]\n[闪传里的文件（msg=2），数字是取回时的序号：1. 「a.txt」（3 B）]',
    );
  });

  it('发送时间晚于此刻的（两边的钟不一样）照补，记下的时刻不晚于此刻', async () => {
    const later = Math.ceil(Date.now() / 1000) + 3600;
    const { ids, rows } = await start([incoming(1), incoming(2), incoming(3, { time: later })]);
    expect(await ids()).toEqual(['1', '2', '3']);
    await vi.waitFor(async () => expect(Date.now()).toBeGreaterThanOrEqual((await rows()).at(-1)!.timestamp!));
  });

  it('已在线后取历史失败，实现端说账号不在线：下一次明确在线的心跳重新补', async () => {
    let n = 0;
    const { ids } = await start([incoming(1), incoming(2)], action => {
      if (action === 'get_group_msg_history' && ++n === 1) {
        beat(true);
        return { status: 'failed', retcode: 100, message: 'QQ 会话不在' };
      }
      if (action === 'get_status') return ok({ online: false, good: false });
    });
    beat(true);
    await drain();
    expect(await ids()).toEqual(['1', '2']);
  });

  /** 等时钟走过存档里最后一条的下一毫秒：连着写时存档的时间戳逐条加一，会跑在时钟前面 */
  const clockPast = async ({ rows }: Awaited<ReturnType<typeof start>>) => {
    const last = (await rows()).at(-1)?.timestamp ?? 0;
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(last + 1), { timeout: 5000 });
  };
  /** 她在这个群里写下 count 条回复（认停止点每次读 500 条），与前后的消息在时间上分开 */
  const replies = async (t: Awaited<ReturnType<typeof start>>, count: number) => {
    await clockPast(t);
    for (let i = 0; i < count; i++)
      await t.host.messageArchive.use.saveMessage(room, {
        role: 'assistant',
        content: `回复${i}`,
        timestamp: Date.now(),
      });
    await clockPast(t);
  };
  const inboundIds = async ({ ids }: Awaited<ReturnType<typeof start>>) => (await ids()).filter(id => id !== undefined);

  it.each([0, 500])('补存档没成功之后实时收到并存下的消息与她之后写下的 %i 条记录都不挡住之前的缺口', async count => {
    let n = 0;
    const t = await start([incoming(1), incoming(2), incoming(3), incoming(4)], action => {
      if (action === 'get_group_msg_history' && ++n === 1) return { status: 'failed', retcode: 123 };
    });
    // 缺口之后实时收到两条，后一条在前一条入档之后的下一毫秒起才收到：那一刻按第一条算，后一条不挪动它
    for (const id of [3, 4]) {
      push(incoming(id));
      await drain();
      await t.host.messageArchive.use.recordArrival(t.inbox.at(-1)!);
      const recorded = Date.now();
      await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(recorded));
    }
    await replies(t, count);
    beat(false);
    beat(true);
    await vi.waitFor(async () => expect(await inboundIds(t)).toEqual(['1', '2', '3', '4']));
    expect(n).toBe(2);
  });

  it('读存档期间才收到第一条实时消息：她之后写下的记录同样不挡住之前的缺口', async () => {
    let n = 0;
    const t = await start([incoming(1), incoming(2), incoming(3)], action => {
      if (action === 'get_group_msg_history' && ++n === 1) return { status: 'failed', retcode: 123 };
    });
    // 下一遍补存档读存档时卡住，期间收到第一条实时消息、她写下 500 条回复
    const gate = deferred();
    let reads = 0;
    const inner = app.bind({ services }).services.use.get(memory) as MemoryService;
    const getFullHistory = async (...args: Parameters<MemoryService['getFullHistory']>) => {
      if (++reads === 1) await gate.promise;
      return inner.getFullHistory(...args);
    };
    app.bind({ provide }).provide.use(memory, wrapMemory(inner, { getFullHistory }), { priority: 100 });
    beat(false);
    beat(true);
    await vi.waitFor(() => expect(reads).toBe(1));
    push(incoming(3));
    await drain();
    await t.host.messageArchive.use.recordArrival(t.inbox[0]);
    await replies(t, 500);
    gate.resolve();
    await vi.waitFor(async () => expect(await inboundIds(t)).toEqual(['1', '2', '3']));
    expect(n).toBe(2);
  });

  it('补存档没成功之后的缺口：她在那之前写下的记录超过一页，也照样往前找到停止点', async () => {
    let n = 0;
    const t = await start([incoming(1), incoming(2), incoming(3)], action => {
      if (action === 'get_group_msg_history' && ++n === 1) return { status: 'failed', retcode: 123 };
    });
    // 断线之前她写下 600 条，缺口之后实时收到 3、在收到的同一毫秒入档：最近 500 条里只有 3 这一条入站
    await replies(t, 600);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now());
    push(incoming(3));
    await drain();
    await t.host.messageArchive.use.recordArrival(t.inbox[0]);
    vi.useRealTimers();
    beat(false);
    beat(true);
    await vi.waitFor(async () => expect(await inboundIds(t)).toEqual(['1', '2', '3']));
    expect(n).toBe(2);
  });

  it('存档里这个会话一条入站都没有、她的记录有好几页：往前读到头就停，读的条数逐次加倍', async () => {
    let n = 0;
    const t = await start([incoming(1)], action => {
      if (action === 'get_group_msg_history' && ++n === 1) return { status: 'failed', retcode: 123 };
    });
    await t.host.memory.use.clearSession(room);
    await replies(t, 1600);
    const inner = app.bind({ services }).services.use.get(memory) as MemoryService;
    const reads: number[] = [];
    const getFullHistory = async (sessionId: string, limit?: number) => {
      if (sessionId === room && Number.isFinite(limit)) reads.push(limit!);
      return inner.getFullHistory(sessionId, limit);
    };
    app.bind({ provide }).provide.use(memory, wrapMemory(inner, { getFullHistory }), { priority: 100 });
    beat(false);
    beat(true);
    await vi.waitFor(() => expect(reads).toHaveLength(3));
    for (let i = 0; i < 10; i++) await drain();
    expect(reads).toEqual([500, 1000, 2000]);
  });

  it('落盘期间实时收到的两条之间隔着她几百条记录：补进的消息照样按实现端的先后排在它们之间', async () => {
    let n = 0;
    const image = { type: 'image', data: { url: 'https://example.invalid/6.png' } };
    const history = [1, 2, 3, 4, 5].map(id => incoming(id));
    const t = await start([...history, incoming(6, { message: [image] })], action => {
      if (action === 'get_group_msg_history' && ++n === 1) return { status: 'failed', retcode: 123 };
    });
    // 下一遍补存档落 6 的图时卡住，期间实时收到 3、她写下 600 条回复、再实时收到 5；2 与 4 是要补的
    const gate = deferred();
    t.fetchUntrusted.mockImplementationOnce(async () => {
      await gate.promise;
      return new Response('abc');
    });
    beat(false);
    beat(true);
    await vi.waitFor(() => expect(t.fetchUntrusted).toHaveBeenCalled());
    push(incoming(3));
    await drain();
    await t.host.messageArchive.use.recordArrival(t.inbox[0]);
    await replies(t, 600);
    push(incoming(5));
    await drain();
    await t.host.messageArchive.use.recordArrival(t.inbox[1]);
    gate.resolve();
    await vi.waitFor(async () => expect(await inboundIds(t)).toHaveLength(6));
    expect(await inboundIds(t)).toEqual(['1', '2', '3', '4', '5', '6']);
  });

  it('补完了的会话下次断开之后只取到补完时的点为止', async () => {
    // 实现端每页只给起点之前的一条：停在哪一条看翻了几页
    let pages = 0;
    const history = [incoming(1), incoming(2)];
    const { ids, host, inbox } = await start(history, (action, params) => {
      if (action !== 'get_group_msg_history') return;
      pages++;
      const end =
        params.message_id == null ? history.length : history.findIndex(m => m.message_id === params.message_id);
      return ok({ messages: history.slice(Math.max(0, end - 1), end) });
    });
    push(incoming(3));
    await drain();
    await host.messageArchive.use.recordArrival(inbox[0]);
    history.push(incoming(3), incoming(4));
    beat(false);
    beat(true);
    await drain();
    // 实时收到的 3 按此刻记，补进的 4 按发送时间记，先后不比
    expect((await ids()).sort()).toEqual(['1', '2', '3', '4']);
    // 第一遍取 2、1 两页，点挪到 2；第二遍取 4、3，取到 2 就停
    expect(pages).toBe(5);
  });
});

describe('收件内容', () => {
  it('同一窗口同一消息号的实时帧只交一次', async () => {
    const { inbox } = await start();
    push(incoming(2));
    push(incoming(2));
    await drain();
    expect(inbox.map(m => m.messageId)).toEqual(['2']);
  });

  it('发送者资料里不是字符串的名片不进昵称缓存、不作昵称，后面的提及照常', async () => {
    const { inbox } = await start();
    push(incoming(2, { sender: { card: 123, nickname: '乙' } }));
    push(incoming(3, { user_id: 30002, message: '[CQ:at,qq=30001]在吗' }));
    await drain();
    expect(inbox.map(m => [m.messageId, m.nickname])).toEqual([
      ['2', '乙'],
      ['3', undefined],
    ]);
    expect(inbox[1].content).toContain('<at id="30001">乙</at>');
  });

  it('只有文件名的图片段留下附件、data 为空', async () => {
    const { inbox } = await start();
    push(incoming(2, { message: '[CQ:image,file=a.png]' }));
    await drain();
    expect(inbox[0].attachments).toMatchObject([{ kind: 'image', data: '', name: 'a.png' }]);
  });

  it('引用查询交回别的群的消息：不拼进正文，只留引用号', async () => {
    const { inbox } = await start(undefined, a =>
      a === 'get_msg' ? ok(incoming(99, { group_id: 20002, message: '另一群的发言' })) : undefined,
    );
    push(incoming(2, { message: '[CQ:reply,id=99]回复' }));
    await drain();
    expect(inbox[0].replyTo).toEqual({ messageId: '99' });
  });

  it('私聊里引用查询交回第三个人发的私聊消息：同样不拼进正文；对方与自己发的照拼', async () => {
    const quoted = { 98: 30009, 99: 30001, 97: 10000 } as Record<number, number>;
    const { inbox } = await start(undefined, (a, p) =>
      a === 'get_msg'
        ? ok({ message_type: 'private', user_id: quoted[Number(p.message_id)], message: `引${p.message_id}` })
        : undefined,
    );
    const privateMessage = (id: number, quote: number) =>
      incoming(id, { message_type: 'private', group_id: undefined, message: `[CQ:reply,id=${quote}]回` });
    push(privateMessage(2, 98));
    push(privateMessage(3, 99));
    push(privateMessage(4, 97));
    await drain();
    expect(inbox.map(m => m.replyTo?.content)).toEqual([undefined, '引99', '引97']);
  });

  it('频道引用里的提及按频道成员号认自己', async () => {
    const channel = {
      message_type: 'guild',
      sub_type: 'channel',
      guild_id: '700',
      channel_id: '88',
      group_id: undefined,
    };
    const { inbox } = await start(undefined, a =>
      a === 'get_guild_service_profile'
        ? ok({ tiny_id: '800' })
        : a === 'get_msg'
          ? ok(incoming(99, { ...channel, message: '[CQ:at,qq=800]你好' }))
          : undefined,
    );
    push(incoming(2, { ...channel, message: '[CQ:reply,id=99][CQ:at,qq=800]回' }));
    await drain();
    expect(inbox[0].content).toContain('<at self');
    expect(inbox[0].replyTo?.content).toContain('<at self');
  });

  it('缺 message_type 的消息丢弃、记一条 warn，不改投私聊', async () => {
    const { inbox, warnings } = await start();
    push(incoming(2, { message_type: undefined }));
    push(incoming(3, { message_type: 7 }));
    await drain();
    expect(inbox).toEqual([]);
    expect(warnings.filter(w => w.includes('消息类型'))).toHaveLength(2);
  });

  it('v12 缺 detail_type 的消息同样丢弃、记一条 warn', async () => {
    const { inbox, warnings } = await start(undefined, undefined, { protocol: 'v12' });
    push({
      type: 'message',
      self: { platform: 'qq', user_id: '10000' },
      message_id: '2',
      user_id: '30001',
      message: [{ type: 'text', data: { text: '你好' } }],
    });
    await drain();
    expect(inbox).toEqual([]);
    expect(warnings.filter(w => w.includes('消息类型'))).toHaveLength(1);
  });
});

describe('通知入档', () => {
  it('禁言通知给模型的解禁时刻是本机时间，写法与消息的时间标注一样', async () => {
    const { rows } = await start();
    const said = () =>
      `[notice/group_ban] 30005 把 30009 禁言了 3600 秒（解禁于 ${formatTimeLabel(Date.now() + 3_600_000, Date.now())}）`;
    const before = said();
    push({
      post_type: 'notice',
      notice_type: 'group_ban',
      sub_type: 'ban',
      self_id: 10000,
      group_id: 20001,
      user_id: 30009,
      operator_id: 30005,
      duration: 3600,
    });
    await drain();
    const [notice] = await rows();
    expect([before, said()]).toContain(notice.content); // 前后各算一次：跑到一半跨过整分时与其中一个相同
  });
});

describe('发送与动作', () => {
  it('取群文件等地址期间中止：不写会话目录', async () => {
    const { adapter, files } = await start();
    const a = adapter() as unknown as {
      fetchGroupFile(self: string, session: string, file: Frame, signal: AbortSignal): Promise<string>;
    };
    const stop = new AbortController();
    const job = a.fetchGroupFile('10000', room, { groupId: '20001', fileId: 'f', name: 'f.txt' }, stop.signal);
    stop.abort();
    await expect(job).rejects.toThrow();
    expect([...files.keys()].filter(k => k.startsWith('attachments:/'))).toEqual([]);
  });

  it.each([
    ['网址附件被网络服务拒绝', 'https://img.invalid:99999/x.jpg?rkey=zz-secret', '… 不是网址。'],
    ['存储里的附件读不出', 'data:/images/a.png', "EACCES: permission denied, stat 'a.png'"],
  ])('%s：告警、投递结果与存档里都不写签名与本机的目录', async (_what, data, reason) => {
    const { host, rows, warnings, debugs, store, fetchUntrusted } = await start();
    fetchUntrusted.mockImplementation(async (_caller, address) => {
      throw new Error(`${address} 不是网址。`);
    });
    store.stat = async () => {
      throw new Error("EACCES: permission denied, stat '/srv/zz-secret/a.png'");
    };
    const m: OutgoingMessage = {
      platform: 'onebot',
      sessionId: room,
      content: '',
      source: 'agent',
      attachments: [{ kind: 'image', data }],
    };
    await host.events.use.emit('outbound:message', m);
    const result = await m.delivery;
    await drain();
    expect(result).toMatchObject({ ok: false });
    const failure = (await rows()).find(row => row.kind === WellKnownKinds.OutboundDeliveryFailed);
    for (const said of [result, failure?.metadata, warnings]) expect(JSON.stringify(said)).toContain(reason);
    expect(JSON.stringify([result, failure, warnings, debugs])).not.toContain('zz-secret');
  });

  it('送达快照与存档不记被去掉的媒体标记', async () => {
    const { send, delivered, rows } = await start();
    const result = await send('发出的文字<image url="data:image/png;base64,AA=="/>', true);
    expect(result?.ok).toBe(false);
    await drain();
    expect({ delivered: delivered.map(m => m.content), rows: (await rows()).map(m => m.content) }).toEqual({
      delivered: ['发出的文字'],
      rows: ['发出的文字'],
    });
  });

  it('分条发出第二条失败：送达快照与存档照记已发出的第一条', async () => {
    let n = 0;
    const { send, rows, delivered } = await start(
      undefined,
      a => (a === 'send_group_msg' && ++n === 2 ? { status: 'failed', retcode: 100, message: '失败' } : undefined),
      { split: true },
    );
    const answer = await send('这是第一条消息。这是第二条消息。', true);
    await drain();
    expect(n).toBe(2);
    expect(answer).toMatchObject({ ok: false, sentPieces: 1 });
    expect(delivered.map(m => m.content)).toEqual(['这是第一条消息']);
    expect((await rows()).map(m => m.content)).toEqual(['这是第一条消息']);
  });

  it('她发的消息平台没收下：投递失败记录写进存档之后才交回送达结果；写不进时照样交回', async () => {
    const { host, rows } = await start(undefined, a =>
      a === 'send_group_msg' ? { status: 'failed', retcode: 100, message: '群已解散' } : undefined,
    );
    // 改提供者交出的实例本身：投递失败记录写进存档要等 gate 放行
    const archive = app.bind({ services }).services.use.get(messageArchive)!;
    const save = archive.saveMessage.bind(archive);
    const gate = deferred();
    let saving = 0;
    archive.saveMessage = async (sessionId, message) => {
      if (message.kind === WellKnownKinds.OutboundDeliveryFailed) {
        saving++;
        await gate.promise;
      }
      return save(sessionId, message);
    };
    const reply = async (turnId: string) => {
      const m: OutgoingMessage = { platform: 'onebot', sessionId: room, content: '回复', source: 'agent', turnId };
      await host.events.use.emit('outbound:message', m);
      return m.delivery!;
    };
    let answered = false;
    const first = reply('turn-1').then(result => {
      answered = true;
      return result;
    });
    await vi.waitFor(() => expect(saving).toBe(1));
    await drain();
    expect(answered).toBe(false);
    gate.resolve();
    expect(await first).toMatchObject({ ok: false });
    const failures = (await rows()).filter(m => m.kind === WellKnownKinds.OutboundDeliveryFailed);
    expect(failures.map(m => m.metadata?.turnId)).toEqual(['turn-1']);

    archive.saveMessage = async () => {
      throw new Error('写不进');
    };
    expect(await reply('turn-2')).toMatchObject({ ok: false });
  });

  it('分条都发出时送达快照记各条发出的原文', async () => {
    const { send, delivered } = await start(undefined, undefined, { split: true });
    expect(await send('这是第一条消息。这是第二条消息。', true)).toMatchObject({ ok: true });
    expect(delivered.map(m => m.content)).toEqual(['这是第一条消息\n这是第二条消息']);
  });

  it('回执 ok 配非 0 的返回码按失败报，原因写明回执认不出', async () => {
    const { send } = await start(undefined, a =>
      a === 'send_group_msg' ? { status: 'ok', retcode: 100, message: '发送失败' } : undefined,
    );
    const result = await send('测试回执');
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain('回执认不出');
  });

  it('回执 async 配 1 算成功；缺 retcode、failed 配 0 都按回执认不出报失败', async () => {
    const receipts = [
      { status: 'async', retcode: 1, data: null },
      { status: 'ok', data: { message_id: 5 } },
      { status: 'failed', retcode: 0 },
    ];
    let i = 0;
    const { send } = await start(undefined, a => (a === 'send_group_msg' ? receipts[i++] : undefined));
    expect(await send('一')).toEqual({ ok: true });
    for (const content of ['二', '三']) {
      const result = await send(content);
      expect(result).toMatchObject({ ok: false });
      expect(JSON.stringify(result)).toContain('回执认不出');
    }
  });

  it('调大缓存上限之后，超过 10 MiB 的存储文件仍不整份读进内存；照样分块发出，不记告警', async () => {
    const { host, files, store, warnings } = await start(
      undefined,
      a => (a === 'upload_file_stream' ? ok({ file_path: '/virtual/ready' }) : undefined),
      { maxBytes: 12 * 1024 * 1024 },
    );
    const data = 'data:/large.bin';
    files.set(data, Buffer.alloc(10 * 1024 * 1024 + 1));
    store.readFileRange = async (uri, start, end) => Buffer.from(files.get(uri).subarray(start, end));
    const spy = vi.spyOn(store, 'readFile');
    const m: OutgoingMessage = {
      platform: 'onebot',
      sessionId: room,
      content: '',
      attachments: [{ kind: 'file', name: 'a.bin', data }],
    };
    await host.events.use.emit('outbound:message', m);
    expect(await m.delivery).toMatchObject({ ok: true });
    expect(actions.some(a => a.action === 'upload_file_stream')).toBe(true);
    expect(spy.mock.calls.map(c => c[0])).not.toContain(data);
    expect(warnings).toEqual([]);
  });

  it('发送回执没带消息号的照样按先后记着，撤回最近一条时报撤不了，不撤它之前的', async () => {
    const { send } = await start(undefined, (a, params) =>
      a === 'get_msg'
        ? ok({ message_type: 'group', group_id: 20001, sender: { user_id: 30001 } })
        : a === 'forward_group_single_msg' || (a === 'send_group_msg' && JSON.stringify(params).includes('没有消息号'))
          ? ok(null)
          : undefined,
    );
    const call = await recorder();
    await send('上一条');
    expect(await send('没有消息号')).toEqual({ ok: true });
    await expect(call('onebot_recall_self')).rejects.toThrow('「没有消息号」：没有它的消息编号');
    await call('onebot_forward_single_msg', { message_id: '7' });
    await expect(call('onebot_recall_self')).rejects.toThrow('「[转发的消息]」：没有它的消息编号');
    expect(actions.some(a => a.action === 'delete_msg')).toBe(false);
  });
});

describe('按需取回 QQ 附件', () => {
  const tool = 'onebot_download_attachment';
  const args = { message_id: '42' };
  const url = 'https://example.invalid/a';
  const groupFile = { file_id: 'g', name: 'g.txt' };
  const SILK = `data:audio/silk;base64,${Buffer.concat([Buffer.from('#!SILK_V3'), Buffer.alloc(16)]).toString('base64')}`;

  it('私聊按收件顺序只取指定附件，文件换地址，视频与图片直接用段里的网址', async () => {
    const message = [
      { type: 'text', data: { text: '说明' } },
      { type: 'file', data: { file: 'a.txt', file_id: 'p' } },
      { type: 'video', data: { file: 'b.mp4', url: `${url}/video` } },
      { type: 'image', data: { file: 'c.png', url: `${url}/image` } },
    ];
    const { attachments, store, fetchUntrusted } = await start(undefined, action => {
      if (action === 'get_msg') return ok({ message_type: 'private', sender: { user_id: 30001 }, message });
      if (action === 'get_private_file_url') return ok({ url });
    });
    const session = 'onebot:10000:private:30001';
    const call = await recorder(session);
    for (const [index, kind, name] of [
      [1, 'file', 'a.txt'],
      [2, 'video', 'b.mp4'],
      [3, 'image', 'c.png'],
    ]) {
      const result = JSON.parse(await call(tool, index === 1 ? args : { ...args, index }));
      expect(result).toEqual({ ref: expect.stringMatching(/^attachments:\/onebot_10000_private_30001\//), kind, name });
      expect(await store.readFile(result.ref, 'utf8')).toBe('abc');
      expect(await attachments.get(result.ref)).toMatchObject({ from: 'onebot', kind, name });
    }
    expect(fetchUntrusted.mock.calls.map(([, source]) => source)).toEqual([url, `${url}/video`, `${url}/image`]);
    expect(actions.filter(a => a.action === 'get_private_file_url').map(a => a.params)).toEqual([{ file_id: 'p' }]);
    expect(actions.filter(a => a.action === 'get_msg')).toHaveLength(3);
  });

  it.each([
    ['[CQ:file,file=清单.txt,file_id=f]', 'get_group_file_url'],
    ['[CQ:record,file=voice.amr]', 'get_record'],
  ])('按需换取附件时保留实现端的失败原因，实时收件仍交出无来源的附件 %s', async (message, action) => {
    const { inbox } = await start(undefined, a => {
      if (a === 'get_msg') return ok(incoming(42, { message }));
      if (a === action) return { status: 'failed', retcode: 100, wording: 'QQ 未登录' };
    });
    push(incoming(42, { message }));
    await drain();
    expect(inbox[0].attachments?.[0].data).toBe('');
    const call = await recorder();
    await expect(call(tool, args)).rejects.toThrow('QQ 未登录');
  });

  it('实现端拒绝换取文件地址时，群文件上传通知仍带文件名入站', async () => {
    const { inbox } = await start(undefined, action => {
      if (action === 'get_group_file_url') return { status: 'failed', retcode: 100, message: 'QQ 未登录' };
    });
    push({
      post_type: 'notice',
      notice_type: 'group_upload',
      self_id: 10000,
      group_id: 20001,
      user_id: 30001,
      file: { id: 'f', name: '清单.txt' },
    });
    await drain();
    expect(inbox[0].attachments).toEqual([{ kind: 'file', data: '', name: '清单.txt' }]);
  });

  it('群文件段无网址时用群号换地址，语音用 get_record 的结果转码', async () => {
    const message = '附件[CQ:file,file=g.txt,file_id=g][CQ:record,file=v.amr,url=https://example.invalid/old]';
    const { store, fetchUntrusted } = await start(undefined, action => {
      if (action === 'get_msg') return ok(incoming(42, { message }));
      if (action === 'get_record') return ok({ url });
    });
    const call = await recorder();
    const file = JSON.parse(await call(tool, args));
    expect(await store.readFile(file.ref, 'utf8')).toBe('abc');
    expect(actions.find(a => a.action === 'get_group_file_url')?.params).toEqual({ group_id: 20001, file_id: 'g' });
    const audio = JSON.parse(await call(tool, { ...args, index: 2 }));
    expect(actions.find(a => a.action === 'get_record')?.params).toEqual({ file: 'v.amr', out_format: 'mp3' });
    expect(fetchUntrusted.mock.calls.map(([, source]) => source)).toEqual([url]);
    expect(audio).toMatchObject({ kind: 'audio', name: 'v.amr' });
    expect(await store.readFile(audio.ref)).toEqual(Buffer.alloc(300, 1));
  });

  it.each([
    [{ base64: 'YWJj' }, []],
    [{ file: '/audio/file.mp3' }, []],
    [{}, [url]],
  ] as const)('按需取回语音按换取结果 %j 选来源，空结果使用段里的网址', async (data, downloads) => {
    const { fetchUntrusted, store } = await start(undefined, action => {
      if (action === 'get_msg') return ok(incoming(42, { message: `[CQ:record,file=a.amr,url=${url}]` }));
      if (action === 'get_record') return ok(data);
    });
    const call = await recorder();
    const audio = JSON.parse(await call(tool, args));
    expect(await store.readFile(audio.ref)).toEqual(Buffer.alloc(300, 1));
    expect(fetchUntrusted.mock.calls.map(([, source]) => source)).toEqual(downloads);
  });

  it.each([
    ['voice.amr', /不支持换取语音/],
    [undefined, /SILK/],
  ] as const)('按需取回的原音为 SILK，报告换取或格式失败（文件名 %s）', async (file, reason) => {
    const message = [{ type: 'record', data: { file, url: SILK } }];
    await start(undefined, action => {
      if (action === 'get_msg') return ok(incoming(42, { message }));
      if (action === 'get_record') return { status: 'failed', retcode: 1404, wording: '不支持换取语音' };
    });
    const call = await recorder();
    await expect(call(tool, args)).rejects.toThrow(reason);
  });

  it.each([
    ['文件', 'get_group_file_url', { type: 'file', data: { file: '清单.txt', file_id: 'f' } }],
    ['语音', 'get_record', { type: 'record', data: { file: 'a.amr' } }],
    ['原音为 SILK 的语音', 'get_record', { type: 'record', data: { file: 'a.amr', url: SILK } }],
  ])('按需取回%s，等换地址的回执时断线：报没拿到结果、可以再查', async (_what, action, segment) => {
    await start(undefined, a => (a === 'get_msg' ? ok(incoming(42, { message: [segment] })) : undefined));
    const answer = reply;
    reply = (a, params) => (a === action ? undefined : answer(a, params));
    const call = await recorder();
    const refused = expect(call(tool, args)).rejects.toThrow(`${action} 没拿到结果（连接已关闭）；这是查询，可以再查`);
    await vi.waitFor(() => expect(actions.map(a => a.action)).toContain(action));
    wire.emit('close');
    await refused;
  });

  it('按需取回语音时，原音转码失败与下载失败分开报告', async () => {
    const { fetchUntrusted } = await start(undefined, action => {
      if (action === 'get_msg') return ok(incoming(42, { message: `[CQ:record,url=${url}]` }));
    });
    fetchUntrusted.mockResolvedValueOnce(new Response('invalid'));
    const call = await recorder();
    await expect(call(tool, args)).rejects.toThrow('转码失败');
  });

  it('语音没有文件名时直接用段里的网址，换不出地址时也能用段里的网址', async () => {
    const message = `[CQ:record,url=${url}][CQ:record,file=a.amr,url=${url}/fallback]`;
    const { fetchUntrusted } = await start(undefined, a => {
      if (a === 'get_msg') return ok(incoming(42, { message }));
      if (a === 'get_record') return { status: 'failed', retcode: 100 };
    });
    const call = await recorder();
    expect(JSON.parse(await call(tool, args))).toMatchObject({ kind: 'audio', name: 'audio' });
    await call(tool, { ...args, index: 2 });
    expect(actions.filter(a => a.action === 'get_record').map(a => a.params.file)).toEqual(['a.amr']);
    expect(fetchUntrusted.mock.calls.map(([, source]) => source)).toEqual([url, `${url}/fallback`]);
  });

  it('收件后连接换号，不用新账号换语音和群文件地址', async () => {
    const { inbox } = await start();
    push(incoming(42, { message: '[CQ:record,file=a.amr][CQ:file,file_id=g]' }));
    account = 20000;
    beat(true);
    await drain();
    expect(inbox[0].attachments?.map(a => a.data)).toEqual(['', '']);
    expect(actions.filter(a => a.action === 'get_record' || a.action === 'get_group_file_url')).toEqual([]);
  });

  it('到达上限为 0 时按 10 MiB 自动保存，小文件存成附件，超限的只留网址', async () => {
    const { host, fetchUntrusted } = await start(undefined, undefined, { maxBytes: 0 });
    const received = deferred<IncomingMessage>();
    host.events.use.on('inbound:message', received.resolve);
    fetchUntrusted.mockImplementation(
      async (_, source) => new Response(source === url ? Buffer.alloc(10 * 1024 * 1024 + 1) : 'abc'),
    );
    push(incoming(42, { message: `[CQ:file,url=${url}][CQ:file,url=${url}/small]` }));
    const { attachments } = await received.promise;
    expect(attachments?.map(a => a.data)).toEqual([url, expect.stringMatching(/^attachments:\//)]);
  });

  it('超过到达上限只留网址，恰好等于按需上限的消息附件与群文件都能取回', async () => {
    const msg = incoming(42, { message: [{ type: 'file', data: { file: 'f.txt', file_id: 'f', url } }] });
    const { inbox, attachments, store } = await start(undefined, a => (a === 'get_msg' ? ok(msg) : undefined), {
      maxBytes: 2,
      fetchMaxBytes: 3,
    });
    push(msg);
    await drain();
    expect(inbox[0].attachments?.[0].data).toBe(url);
    expect(await attachments.list(room)).toEqual([]);
    const call = await recorder();
    for (const result of [await call(tool, args), await call('onebot_download_group_file', groupFile)]) {
      expect(await store.readFile(JSON.parse(result).ref, 'utf8')).toBe('abc');
    }
    expect(actions.filter(a => a.action === 'get_group_file_url')).toHaveLength(1);
  });

  it('超过按需上限的消息附件和群文件都写明上限，不落盘', async () => {
    const { attachments } = await start(
      undefined,
      a => (a === 'get_msg' ? ok(incoming(42, { message: '[CQ:file,file_id=f]' })) : undefined),
      { fetchMaxBytes: 2 },
    );
    const call = await recorder();
    await expect(call('onebot_download_group_file', groupFile)).rejects.toThrow(/^附件超过单文件上限 2 字节$/);
    await expect(call(tool, args)).rejects.toThrow(/^附件超过单文件上限 2 字节$/);
    expect(await attachments.list(room)).toEqual([]);
  });

  it.each([undefined, 0, -1])('按需上限为 %s 时使用 100 MiB，超过时写明生效值', async fetchMaxBytes => {
    const { fetchUntrusted } = await start(undefined, a => (a === 'get_group_file_url' ? ok({ url }) : undefined), {
      maxBytes: 1,
      fetchMaxBytes,
    });
    const call = await recorder();
    fetchUntrusted.mockResolvedValueOnce(new Response(null, { headers: { 'content-length': '104857601' } }));
    await expect(call('onebot_download_group_file', groupFile)).rejects.toThrow(
      /^附件超过单文件上限 104,?857,?600 字节$/,
    );
  });

  it('网络服务拒绝下载：按需取回的报错带出它的原话，不说超过上限；自动保存的各记一条 warn，写明种类与原因', async () => {
    const msg = incoming(42, { message: [{ type: 'image', data: { url } }] });
    const { fetchUntrusted, inbox, warnings } = await start(undefined, a =>
      a === 'get_msg' ? ok(msg) : a === 'get_group_file_url' ? ok({ url }) : undefined,
    );
    fetchUntrusted.mockRejectedValue(new Error('zz-出口策略写错'));
    push(msg);
    push({
      post_type: 'notice',
      notice_type: 'group_upload',
      self_id: 10000,
      group_id: 20001,
      user_id: 30001,
      file: { id: 'f', name: '清单.txt' },
    });
    await drain();
    expect(inbox.map(m => m.attachments?.[0].data)).toEqual([url, url]);
    expect(warnings).toEqual([
      'OneBot 收到的图片没有存下: 附件下载失败：zz-出口策略写错',
      'OneBot 收到的文件没有存下: 附件下载失败：zz-出口策略写错',
    ]);
    const call = await recorder();
    for (const result of [call(tool, args), call('onebot_download_group_file', groupFile)]) {
      await expect(result).rejects.toMatchObject({ message: '附件下载失败：zz-出口策略写错' });
    }
    expect(warnings, '按需取回的原因已经写进报错，不另记').toHaveLength(2);
  });

  it('附件写不进盘：自动保存的各记一条 warn、来源照留，按需取回报错，原因都不写在本机哪个目录', async () => {
    const msg = incoming(42, { message: [{ type: 'image', data: { url } }] });
    const { store, inbox, warnings, debugs } = await start(undefined, a =>
      a === 'get_msg' ? ok(msg) : a === 'get_group_file_url' ? ok({ url }) : undefined,
    );
    const write = store.writeFile.bind(store);
    store.writeFile = async (uri, bytes) => {
      if (uri.startsWith('attachments:/')) throw new Error("EACCES: permission denied, open '/srv/zz-someone/abc.tmp'");
      return write(uri, bytes);
    };
    push(msg);
    push({
      post_type: 'notice',
      notice_type: 'group_upload',
      self_id: 10000,
      group_id: 20001,
      user_id: 30001,
      file: { id: 'f', name: '清单.txt' },
    });
    await vi.waitFor(() => expect(inbox.map(m => m.attachments?.[0].data)).toEqual([url, url]));
    const reason = "附件保存失败：EACCES: permission denied, open 'abc.tmp'";
    // 图片与文件各下各的，告警的先后不定
    expect([...warnings].sort()).toEqual([
      `OneBot 收到的图片没有存下: ${reason}`,
      `OneBot 收到的文件没有存下: ${reason}`,
    ]);
    const call = await recorder();
    await expect(call(tool, args)).rejects.toThrow(new Error(reason));
    await expect(call('onebot_download_group_file', groupFile)).rejects.toThrow(new Error(reason));
    expect(debugs.join('\n')).not.toContain('zz-someone');
  });

  it('读响应体时断流，收件保留原网址，按需取回报下载失败和断流的报错', async () => {
    const msg = incoming(42, { message: [{ type: 'video', data: { url } }] });
    const { fetchUntrusted, inbox, attachments } = await start(
      undefined,
      a => (a === 'get_msg' ? ok(msg) : undefined),
      {
        fetchMaxBytes: 12,
      },
    );
    fetchUntrusted.mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error('断流'));
            },
          }),
        ),
    );
    push(msg);
    await drain();
    expect(inbox[0].attachments?.[0].data).toBe(url);
    const call = await recorder();
    await expect(call(tool, args)).rejects.toThrow(/^附件下载失败：断流$/);
    expect(await attachments.list(room)).toEqual([]);
  });

  it('空消息和纯文本都没有附件，序号越界与未给地址分别说明原因，不读段里的本机路径', async () => {
    const { fetchUntrusted, attachments } = await start(undefined, (a, params) => {
      if (a === 'get_msg') {
        if (params.message_id === 3) return ok(incoming(42, { message: [] }));
        const message = params.message_id === 1 ? '文字' : '[CQ:video,file=v][CQ:file,file_id=f,url=/tmp/placeholder]';
        return ok(incoming(42, { message }));
      }
      if (a === 'get_group_file_url') return ok({});
    });
    const call = await recorder();
    for (const message_id of ['1', '3']) await expect(call(tool, { message_id })).rejects.toThrow(/^这条消息没有附件$/);
    await expect(call(tool, { ...args, index: 3 })).rejects.toThrow('2 个附件');
    for (const index of [1, 2]) await expect(call(tool, { ...args, index })).rejects.toThrow(/地址.*过期/);
    expect(fetchUntrusted).not.toHaveBeenCalled();
    expect(await attachments.list(room)).toEqual([]);
  });

  it('换地址期间中止，拿到网址后也不下载', async () => {
    const stop = new AbortController();
    const { fetchUntrusted } = await start(undefined, a => {
      if (a === 'get_msg') return ok(incoming(42, { message: '[CQ:file,file_id=f]' }));
      if (a === 'get_group_file_url') {
        stop.abort(new Error('取消取回'));
        return ok({ url });
      }
    });
    const call = await recorder(room, { signal: stop.signal });
    await expect(call(tool, args)).rejects.toThrow('取消取回');
    expect(fetchUntrusted).not.toHaveBeenCalled();
  });

  it.each(['中止', '停用', '没有调用信号时停用'])('下载期间%s，网络服务迟交的内容不写进会话', async how => {
    const { fetchUntrusted, files } = await start(undefined, a =>
      a === 'get_msg' ? ok(incoming(42, { message: [{ type: 'image', data: { url } }] })) : undefined,
    );
    const stop = new AbortController();
    const call = await recorder(room, how === '没有调用信号时停用' ? {} : { signal: stop.signal });
    const response = deferred<Response>();
    fetchUntrusted.mockReturnValueOnce(response.promise);
    const stopped = expect(call(tool, args)).rejects.toThrow();
    await drain();
    if (how === '中止') stop.abort();
    else await app.plugins.disable(onebot.name);
    response.resolve(new Response('abc'));
    await stopped;
    expect(fetchUntrusted.mock.calls[0][2]?.signal?.aborted).toBe(true);
    expect([...files.keys()].filter(k => k.startsWith('attachments:/'))).toEqual([]);
  });
});

describe('QQ 工具经适配器', () => {
  it('合并转发发出后，撤回最近一条撤的是它', async () => {
    const { send } = await start();
    const call = await recorder();
    await send('上一条');
    const result = await call('onebot_send_forward_msg', { messages: [{ content: '新的合并转发' }] });
    const id = actions.length;
    expect(result).toContain(`message_id=${id}`);
    await call('onebot_recall_self');
    expect(String(actions.find(a => a.action === 'delete_msg')?.params.message_id)).toBe(String(id));
  });

  it('原样转发之后，撤回最近一条撤的是转发出的那条', async () => {
    const { send, adapter } = await start(undefined, a =>
      a === 'get_msg' ? ok({ message_type: 'group', group_id: 20001, sender: { user_id: 30001 } }) : undefined,
    );
    const call = await recorder();
    await send('上一条');
    const result = await call('onebot_forward_single_msg', { message_id: '7' });
    const id = actions.length;
    expect(actions.at(-1)).toMatchObject({ action: 'forward_group_single_msg', params: { message_id: 7 } });
    expect(result).toContain(`message_id=${id}`);
    expect(await call('onebot_recall_self')).toContain('[转发的消息]');
    expect(String(actions.find(a => a.action === 'delete_msg')?.params.message_id)).toBe(String(id));
    // 转到私聊的同样认得，在那个私聊里撤得到
    await call('onebot_forward_single_msg', { message_id: '7', user_id: '30001' });
    const sent = actions.length;
    expect(actions.at(-1)?.action).toBe('forward_friend_single_msg');
    const records = adapter() as unknown as { getSentMessages(session: string): unknown[] };
    expect(records.getSentMessages('onebot:10000:private:30001')).toMatchObject([{ messageId: String(sent) }]);
  });

  it('最近发的是一个文件（平台不给编号）：报撤不了，不去撤它之前的那句话；私聊里发的同样记着', async () => {
    const { host, files, adapter } = await start(undefined, a =>
      a.startsWith('upload_') ? ok({ file_id: 'f-1' }) : undefined,
    );
    const call = await recorder();
    files.set('data:/a.txt', Buffer.from('abc'));
    const records = adapter() as unknown as { getSentMessages(session: string): unknown[] };
    for (const [sessionId, upload] of [
      [room, 'upload_group_file'],
      ['onebot:10000:private:30001', 'upload_private_file'],
    ]) {
      for (const extra of [
        { content: '上一条' },
        { content: '', attachments: [{ kind: 'file', name: 'a.txt', data: 'data:/a.txt' }] },
      ] satisfies Partial<OutgoingMessage>[]) {
        const m: OutgoingMessage = { platform: 'onebot', sessionId, ...extra };
        await host.events.use.emit('outbound:message', m);
        expect(await m.delivery).toMatchObject({ ok: true });
      }
      expect(actions.at(-1)?.action).toBe(upload);
      expect(records.getSentMessages(sessionId)).toMatchObject([
        { messageId: '', preview: 'a.txt' },
        { messageId: expect.stringMatching(/./), preview: '上一条' },
      ]);
    }
    await expect(Promise.resolve(call('onebot_recall_self'))).rejects.toThrow('「a.txt」：没有它的消息编号，撤不了');
    expect(actions.filter(a => a.action === 'delete_msg')).toEqual([]);
  });

  it.each([
    ['一句话', 'send_group_msg'],
    ['一个文件', 'upload_group_file'],
    ['经工具转发的', 'forward_group_single_msg'],
  ])('最近发的还没等到平台确认（%s）：报撤不了，不去撤它之前的那句话；平台回了没发成的不算', async (_what, action) => {
    let answer: Frame | undefined = { status: 'failed', retcode: 1200, message: '发不出去' };
    let hold = false;
    const { host, files, send } = await start();
    const usual = reply;
    reply = (a, params) => {
      if (a === 'get_msg') return ok({ message_type: 'group', group_id: 20001, sender: { user_id: 30001 } });
      return hold && a === action ? answer : usual(a, params);
    };
    const call = await recorder();
    files.set('data:/a.txt', Buffer.from('abc'));
    const again = async () => {
      if (action === 'send_group_msg') return void (await send('没确认的一条'));
      if (action === 'upload_group_file') {
        const file: OutgoingMessage = {
          platform: 'onebot',
          sessionId: room,
          content: '',
          attachments: [{ kind: 'file', name: 'a.txt', data: 'data:/a.txt' }],
        };
        await host.events.use.emit('outbound:message', file);
        return void (await file.delivery);
      }
      await Promise.resolve(call('onebot_forward_single_msg', { message_id: '7' })).catch(() => {});
    };
    await send('更早的');
    await send('上一条');
    hold = true;
    await again();
    expect(await call('onebot_recall_self')).toContain('「上一条」');
    answer = undefined;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const earlier = actions.length;
      const pending = again();
      // 文件先存成会话附件，内容散列在线程池里算，机器忙时几轮事件循环等不到
      await vi.waitFor(() => expect(actions.slice(earlier).map(a => a.action)).toContain(action));
      const before = actions.filter(a => a.action === 'delete_msg').length;
      // 还在等应答的，与等满时限没等到的
      await expect(Promise.resolve(call('onebot_recall_self'))).rejects.toThrow('没有它的消息编号，撤不了');
      await vi.advanceTimersByTimeAsync(31_000);
      await pending;
      await expect(Promise.resolve(call('onebot_recall_self'))).rejects.toThrow('没有它的消息编号，撤不了');
      expect(actions.filter(a => a.action === 'delete_msg')).toHaveLength(before);
    } finally {
      vi.useRealTimers();
    }
  });

  /** 实现端说不准发没发出去：写出之后断线或等回执超时 */
  const uncertain = { status: 'failed', retcode: 1504, message: '<占位原话>', data: null };

  it.each([
    ['一句话', 'send_group_msg', { content: '说不准的' }, '消息（第 1 条）'],
    [
      '一个文件',
      'upload_group_file',
      { content: '', attachments: [{ kind: 'file', name: 'a.txt', data: 'data:/a.txt' }] },
      '文件 a.txt',
    ],
  ] satisfies Array<
    [string, string, Pick<OutgoingMessage, 'content' | 'attachments'>, string]
  >)('实现端回 1504（%s）：按结果未知记，请她先不要重发，不说没送达，不自动重发，撤回记录里占着位置', async (_what, action, message, item) => {
    const { host, files, rows, adapter } = await start(undefined, a => (a === action ? uncertain : undefined));
    files.set('data:/a.txt', Buffer.from('abc'));
    const sent: OutgoingMessage = { platform: 'onebot', sessionId: room, source: 'agent', ...message };
    await host.events.use.emit('outbound:message', sent);
    const reason = `已发出但没等到确认，结果未知，可能已经送达，先不要重发，对方说没收到再发：${item}`;
    const result = await sent.delivery;
    expect(result).toMatchObject({ ok: false, unconfirmed: true });
    expect(result?.ok === false && toSource(result.error)).toBe(reason);
    expect(actions.filter(a => a.action === action)).toHaveLength(1);
    const [note] = (await rows()).filter(m => m.kind === WellKnownKinds.OutboundDeliveryFailed);
    expect(note.metadata?.unconfirmed).toEqual([item]);
    expect(note.content).toContain('先不要重发，以免出现两份，对方说没收到再发');
    expect(note.content).not.toContain('未送达');
    const records = adapter() as unknown as { getSentMessages(session: string): unknown[] };
    expect(records.getSentMessages(room)).toMatchObject([{ messageId: '' }]);
  });

  it.each([
    ['send_group_forward_msg', 'onebot_send_forward_msg', { messages: [{ content: '占位' }] }, room],
    ['forward_group_single_msg', 'onebot_forward_single_msg', { message_id: '7' }, room],
    [
      'forward_friend_single_msg',
      'onebot_forward_single_msg',
      { message_id: '7', user_id: '30001' },
      'onebot:10000:private:30001',
    ],
  ])('工具转发时实现端回 1504（%s）：报结果未知、请她先不要重做，不说失败，撤回记录里占着位置', async (action, tool, args, target) => {
    const { adapter } = await start(undefined, a => {
      if (a === 'get_msg') return ok({ message_type: 'group', group_id: 20001, sender: { user_id: 30001 } });
      return a === action ? uncertain : undefined;
    });
    const call = await recorder();
    await expect(Promise.resolve(call(tool, args))).rejects.toThrow(
      `OneBot action ${action} 结果未知（实现端不确定做成没有：<占位原话>），可能已经执行；先不要重做，查实际情况或问过对方再定`,
    );
    expect(actions.filter(a => a.action === action)).toHaveLength(1);
    const records = adapter() as unknown as { getSentMessages(session: string): unknown[] };
    expect(records.getSentMessages(target)).toMatchObject([{ messageId: '' }]);
  });

  // 查询什么都没改，再查一次就是；禁言之前要查对方的身份，查不到时禁言没有发出
  it.each([
    ['查群成员', 'onebot_get_group_member_list', 'get_group_member_list', {}],
    ['查群公告', 'onebot_get_group_notice', '_get_group_notice', {}],
    ['禁言之前查对方的身份', 'onebot_group_ban', 'get_group_member_info', { user_id: '30002', duration: 60 }],
  ])('查询没等到回执：写明可以再查，不说可能已经执行（%s）', async (_what, tool, action, args) => {
    await start(undefined, (a, params) =>
      a === 'get_group_member_info' && String(params.user_id) === '10000' ? ok({ role: 'admin' }) : undefined,
    );
    const usual = reply;
    reply = (a, params) => (a === action && String(params.user_id) !== '10000' ? undefined : usual(a, params));
    const call = await recorder();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let said: string;
    try {
      const pending = Promise.resolve()
        .then(() => call(tool, args))
        .then(String, String);
      await vi.waitFor(() => expect(actions.at(-1)?.action).toBe(action));
      await vi.advanceTimersByTimeAsync(31_000);
      said = await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(said).toContain(`OneBot action ${action} 没拿到结果（30 秒没等到回执）；这是查询，可以再查`);
    expect(said).not.toMatch(/已经执行|不要重做/);
    expect(actions.map(a => a.action)).not.toContain('set_group_ban');
  });

  it('先发出的那条后有结果：仍按发出的先后，撤回最近一条撤的是后发出的', async () => {
    const { send } = await start(undefined, a =>
      a === 'get_msg' ? ok({ message_type: 'group', group_id: 20001, sender: { user_id: 30001 } }) : undefined,
    );
    const usual = reply;
    reply = (a, params) => (a === 'forward_group_single_msg' ? undefined : usual(a, params));
    const call = await recorder();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = Promise.resolve(call('onebot_forward_single_msg', { message_id: '7' })).catch(() => {});
      await vi.waitFor(() => expect(actions.at(-1)?.action).toBe('forward_group_single_msg'));
      await send('后发出的');
      await vi.advanceTimersByTimeAsync(31_000);
      await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(await call('onebot_recall_self')).toContain('「后发出的」');
  });

  /** 撤过的各条的消息编号，与发出时写着 text 的那一条的 */
  const deletedIds = () => actions.filter(a => a.action === 'delete_msg').map(a => a.params.message_id);
  const idOf = (text: string) => actions.findIndex(a => JSON.stringify(a.params).includes(text)) + 1;

  it.each([1, 2])('撤最近 %i 条，同一批里另发一份合并转发：撤的是这次调用之前发的', async count => {
    const { send } = await start();
    const call = await recorder();
    for (const text of ['更早的', '前一条', '写错的']) await send(text);
    await Promise.all([
      call('onebot_recall_self', { count }),
      call('onebot_send_forward_msg', { messages: [{ content: '重写的一份' }] }),
    ]);
    expect(actions.map(a => a.action)).toContain('send_group_forward_msg');
    expect(deletedIds()).toEqual(['写错的', '前一条'].slice(0, count).map(idOf));
  });

  it('撤别的窗口里的话等人批，期间她又在那里发了一条：撤的是要撤时的最近一条', async () => {
    const { send } = await start();
    const approved = deferred();
    const call = await recorder('onebot:10000:private:30001', {
      approveFor: async () => {
        await approved.promise;
        return { ok: true };
      },
    });
    await send('要撤的');
    const running = Promise.resolve(call('onebot_recall_self', { group_id: '20001' }));
    await drain();
    await send('期间回别人的');
    approved.resolve();
    expect(await running).toContain('「要撤的」');
    expect(deletedIds()).toEqual([idOf('要撤的')]);
  });

  it('最近的没有编号、撤不了：写明更早一条能撤的与它的编号', async () => {
    const { host, files, send } = await start(undefined, a => (a.startsWith('upload_') ? ok({}) : undefined));
    files.set('data:/a.txt', Buffer.from('abc'));
    const call = await recorder();
    await send('更早的');
    await send('上一条');
    for (const name of ['a.txt', 'b.txt']) {
      const attachments: OutgoingMessage['attachments'] = [{ kind: 'file', name, data: 'data:/a.txt' }];
      const file: OutgoingMessage = { platform: 'onebot', sessionId: room, content: '', attachments };
      await host.events.use.emit('outbound:message', file);
      await file.delivery;
    }
    const told = await Promise.resolve(call('onebot_recall_self')).catch(err => String(err.message));
    expect(told).toContain(`更早一条能撤的是「上一条」，要撤它用 onebot_delete_msg，message_id 填 ${idOf('上一条')}`);
    // 撤成了几条的不提
    expect(await call('onebot_recall_self', { count: 3 })).not.toContain('onebot_delete_msg');
    expect(deletedIds()).toEqual([idOf('上一条')]);
  });

  it('平铺的待处理列表里没写入群者的记录：审批加群申请报认不出，不发审批', async () => {
    await start(undefined, a =>
      a === 'get_group_system_msg'
        ? ok([{ group_id: 20001, invitor_uin: 30001, sub_type: 'invite', flag: 'invite-1' }])
        : undefined,
    );
    const call = await recorder();
    await expect(
      call('onebot_approve_join_request', { user_id: '30001', group_id: '20001', approve: true }),
    ).rejects.toThrow(/认不出/);
    expect(actions.filter(a => a.action === 'set_group_add_request')).toEqual([]);
  });

  it('平铺的待处理列表里写明了入群者的照常审批，同一人另有一条没写的不挡它', async () => {
    await start(undefined, a =>
      a === 'get_group_system_msg'
        ? ok([
            { group_id: 20001, requester_uin: 30001, flag: 'unknown' },
            { group_id: 20001, requester_uin: 30001, target_uin: 30001, flag: 'add-1' },
          ])
        : undefined,
    );
    const call = await recorder();
    await call('onebot_approve_join_request', { user_id: '30001', group_id: '20001', approve: true });
    expect(actions.filter(a => a.action === 'set_group_add_request').map(a => a.params.flag)).toEqual(['add-1']);
  });

  it('加群申请列表：平铺的数组里没写入群者的记录报返回格式认不出', async () => {
    await start(undefined, a =>
      a === 'get_group_system_msg' ? ok([{ group_id: 20001, invitor_uin: 30001, flag: 'x' }]) : undefined,
    );
    const call = await recorder();
    await expect(call('onebot_get_group_join_requests')).rejects.toThrow(/认不出/);
  });
});

it.each(['status', 'retcode'])('回执的 %s 无法转成字符串时，投递仍按失败结清并带出异常字段', async field => {
  const { send } = await start(undefined, a =>
    a === 'send_group_msg' ? { status: 'ok', retcode: 0, [field]: { toString: 0 } } : undefined,
  );
  const outcome = await Promise.race([send('回执'), drain()]);
  expect(outcome).toMatchObject({ ok: false });
  const receipt = JSON.stringify(outcome);
  expect(receipt).toContain('回执认不出');
  expect(receipt).toContain('toString');
});

it('登录应答中对象类型的昵称算缺失，在线心跳补取昵称', async () => {
  let queries = 0;
  const { adapter } = await start(undefined, a =>
    a === 'get_login_info' ? ok({ user_id: account, nickname: ++queries === 1 ? {} : '甲' }) : undefined,
  );
  beat(true);
  await drain();
  expect(adapter().getConnections()[0].selfNickname).toBe('甲');
});

it('私聊对端和群号是对象或数组时不创建会话，非法编号也不写入昵称缓存', async () => {
  const { inbox } = await start();
  for (const id of [{ id: 30001 }, [30001]]) {
    push(incoming(2, { message_type: 'private', user_id: id, group_id: undefined }));
    push(incoming(3, { group_id: id }));
    push(incoming(4, { user_id: id, sender: { nickname: '甲' }, message: '' }));
  }
  push(incoming(5, { message: [{ type: 'at', data: { qq: 30001 } }] }));
  await drain();
  expect(inbox.map(m => m.content)).toEqual(['<at id="30001">30001</at>']);
});

it('补记跳过非标量消息号，不能把数组当成已存消息的停止点', async () => {
  const s = await start([incoming(1), incoming(2), incoming(3, { message_id: [1] })]);
  expect(await s.ids()).toEqual(['1', '2']);
});

it('待处理申请的账号、群号和申请标识须为字符串或数字，不能把数组当成同一个编号', async () => {
  const row = { group_id: 20001, requester_uin: 30001, target_uin: 30001, request_id: 42 };
  const invalid = [
    ...Object.entries(row).map(([key, value]) => ({ ...row, [key]: [value] })),
    { ...row, requester_uin: undefined, invitor_uin: [30001] },
  ];
  let current: unknown;
  await start(undefined, a => (a === 'get_group_system_msg' ? ok([current]) : undefined));
  const call = await recorder();
  for (current of invalid) {
    await expect(
      call('onebot_approve_join_request', { user_id: '30001', group_id: '20001', approve: true }),
    ).rejects.toThrow();
  }
  expect(actions.filter(a => a.action === 'set_group_add_request')).toEqual([]);
});

it('频道本人编号是数组时不标记为提及自己，在线后补取有效编号', async () => {
  let tiny: unknown = [700];
  const { inbox } = await start(undefined, a =>
    a === 'get_guild_service_profile' ? ok({ tiny_id: tiny }) : undefined,
  );
  const message = {
    message_type: 'guild',
    sub_type: 'channel',
    guild_id: '1',
    channel_id: '2',
    message: [{ type: 'at', data: { qq: 700 } }],
  };
  push(incoming(2, message));
  await drain();
  tiny = 700;
  beat(true);
  await drain();
  push(incoming(3, message));
  await drain();
  expect(inbox.map(m => m.content)).toEqual(['<at id="700">700</at>', '<at self id="700">700</at>']);
});

it('无法识别的字符串回执保留原文，明确失败的回执忽略非字符串说明', async () => {
  const replies = [
    { status: 'other', retcode: 'error' },
    { status: 'failed', retcode: 100, message: { toString: 0 } },
    { status: 'failed', retcode: 1, message: '动作失败' },
  ];
  const { send } = await start(undefined, a => (a === 'send_group_msg' ? replies.shift() : undefined));
  for (const detail of ['status=other，retcode=error', 'retcode=100', '动作失败']) {
    const result = await send('消息');
    expect(result).toMatchObject({ ok: false });
    const receipt = JSON.stringify(result);
    expect(receipt).toContain(detail);
    expect(receipt).not.toContain('toString');
  }
});
