import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { App, type Logger, provide, services } from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import { type IncomingMessage, type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { recordingLogger } from '../fixtures/session-settings.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { deferred } from '../helpers/deferred.js';

// 存档的两个入口：recordArrival 是话一到就记（记的是到的那一刻的样子，不等附件识别、不带回合，带 Arrived，记下的时间戳写在消息的
// recordedAt 上；带附件的记下之后交给媒体服务开始识别）；archiveIncoming 是把这条话记成最终的样子，到了就记过的（这条消息，或它的展开拷贝）按时间戳补成现在的样子、
// 不再带 Arrived，没记过的照常记。
// 入站已归档在 archiveIncoming 把它记成最终的样子时发，每条一次；一到就记下、没交给 archiveIncoming 的不发。archiveIncoming 不等
// 附件识别：先记下这时的样子，识别落定之后存档在后台按同一个时间戳补上描述，那时才发入站已归档

const ROOM = 'onebot:10000:group:20001';

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

interface SetupOptions {
  /** 记忆后端：缺省用内存记忆 */
  memory?: MemoryService;
  /** 识别附件：交回各附件的描述，缺省不登记媒体服务 */
  recognize?: (message: IncomingMessage) => Promise<string[]>;
  /** 收集告警：给了就用记下告警的日志 */
  warns?: string[];
  /** 收集调试行：给了就用记下调试行的日志 */
  debugs?: string[];
}

/** 只记调试行的日志 */
function debugLogger(debugs: string[]): Logger {
  return {
    debug: (...args: unknown[]) => void debugs.push(args.map(String).join(' ')),
    info() {},
    warn() {},
    error() {},
    child: () => debugLogger(debugs),
  };
}

async function setup(opts: SetupOptions = {}) {
  const logger = opts.warns ? recordingLogger(opts.warns) : opts.debugs ? debugLogger(opts.debugs) : undefined;
  const app = new App(logger ? { logger } : { logLevel: 'warn' });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services, events, hooks, memory, messageArchive });
  if (opts.memory) host.provide.use(memory, opts.memory);
  else await app.plugin(memoryInMemoryPlugin);
  const recognized: IncomingMessage[] = [];
  if (opts.recognize) {
    const recognize = opts.recognize;
    // 与媒体服务一样按消息对象只处理一次：同一个对象再调拿到同一次
    const processed = new WeakMap<IncomingMessage, Promise<unknown>>();
    const run = async (message: IncomingMessage) => {
      recognized.push(message);
      message._attachmentDescriptions = await recognize(message);
      return { total: message._attachmentDescriptions.length, successCount: message._attachmentDescriptions.length };
    };
    host.provide.use(media, {
      processMessage: (message: IncomingMessage) => {
        let pending = processed.get(message);
        if (!pending) {
          pending = run(message);
          processed.set(message, pending);
        }
        return pending;
      },
    } as never);
  }
  await app.plugin(messageArchivePlugin);
  const archived: Message[] = [];
  const rewritten: Message[][] = [];
  host.events.use.on('inbound:message:archived', ({ archivedMessage }) => void archived.push(archivedMessage));
  host.events.use.on('memory:messages-rewritten', ({ messages }) => void rewritten.push(messages));
  const history = () => host.memory.use.getFullHistory?.(ROOM, Infinity) ?? Promise.resolve([]);
  /** 记忆服务的提供者本身（不经活句柄）：给代理包一层用，经活句柄会打回代理自己 */
  const backend = () => host.services.use.get(memory) as MemoryService;
  /** 像 /clear 那样经清理链清这个会话的消息历史 */
  const clearHistory = async () => {
    const data: HookContextMap['memory:clear'] = { scope: 'session', sessionId: ROOM, results: [] };
    await host.hooks.use.run('memory:clear', data, async () => {
      await host.memory.use.clearSession(ROOM);
      data.results.push({ source: 'memory', type: 'context', success: true, message: '' });
    });
  };
  /** 等派发在后台的事件落下 */
  const settled = () => new Promise(resolve => setTimeout(resolve, 10));
  return {
    app,
    host,
    backend,
    archive: host.messageArchive.use,
    history,
    clearHistory,
    settled,
    archived,
    rewritten,
    recognized,
  };
}

const picture = (content: string, url: string): IncomingMessage => ({
  sessionId: ROOM,
  platform: 'onebot',
  userId: '1',
  nickname: '甲',
  content,
  attachments: [{ kind: 'image', data: url }],
});

const say = (content: string): IncomingMessage => ({ sessionId: ROOM, platform: 'onebot', userId: '1', content });

describe('到了就记（recordArrival）', () => {
  it('记的是到的那一刻的样子：不等附件识别、不带回合，正文加了发送者前缀时另记发言人写的原话；记下的时间戳写在消息上；不发入站已归档', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const message = { ...picture('看图', 'https://example.invalid/a.png'), triggerType: 'direct' as const };
    await s.archive.recordArrival(message);

    const [recorded] = await s.history();
    expect(message.recordedAt).toBe(recorded.timestamp);
    expect(recorded.content).not.toContain('一只猫');
    expect(recorded.metadata?.[WellKnownMetadataKeys.SpokenContent]).toBe('看图');
    expect(recorded.metadata?.[WellKnownMetadataKeys.TurnId]).toBeUndefined();
    expect(recorded.metadata?.[WellKnownMetadataKeys.Arrived]).toBe(true);
    await s.settled();
    expect(s.archived).toEqual([]);
  });

  it('带附件的记下之后开始识别这个消息对象（不等它）；没有附件的不识别', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const message = picture('看图', 'https://example.invalid/a.png');
    const plain = say('你好');
    await s.archive.recordArrival(message);
    await s.archive.recordArrival(plain);
    expect(s.recognized).toEqual([message]);
    description.resolve('一只猫');
  });

  it('记忆后端不支持按时间戳改：不记，照样开始识别', async () => {
    const s = await setup({ recognize: async () => ['一只猫'] });
    s.host.provide.use(memory, wrapMemory(s.backend(), { replaceMessageAt: undefined }), { priority: 1000 });
    const message = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(message);
    expect(await s.history()).toEqual([]);
    expect(s.recognized).toEqual([message]);
  });

  it('空闲开话题的提示不记、不识别', async () => {
    const s = await setup({ recognize: async () => ['一只猫'] });
    const message: IncomingMessage = {
      sessionId: ROOM,
      platform: 'onebot',
      content: '开个话题',
      triggerType: 'idle',
      attachments: [{ kind: 'image', data: 'https://example.invalid/a.png' }],
    };
    await s.archive.recordArrival(message);
    expect(message.recordedAt).toBeUndefined();
    expect(await s.history()).toEqual([]);
    expect(s.recognized).toEqual([]);
  });
});

describe('记成最终的样子（archiveIncoming）', () => {
  it('到了就记过的（中途换成展开拷贝的照样认得）：按时间戳补成现在的样子（正文与元数据，不加回合、不再带 Arrived），识别落定后补上描述，只有这一条；发一次入站已归档（补完的样子），不发改写通知', async () => {
    const s = await setup({ recognize: async () => ['一只猫'] });
    const arrived = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(arrived);
    const message = { ...arrived, triggerType: 'direct' as const };
    const final = await s.archive.archiveIncoming(message, { turnId: 't1', entry: 'opened' });

    expect(final?.message.timestamp).toBe(arrived.recordedAt);
    expect(final?.message.metadata?.[WellKnownMetadataKeys.TurnId]).toBeUndefined();
    expect(final?.message.metadata?.[WellKnownMetadataKeys.Arrived]).toBeUndefined();
    expect(final?.message.metadata?.[WellKnownMetadataKeys.SpokenContent]).toBe('看图');
    await s.settled();
    const [recorded] = await s.history();
    expect(await s.history()).toHaveLength(1);
    expect(recorded.timestamp).toBe(arrived.recordedAt);
    expect(recorded.content).toContain('一只猫');
    expect(s.archived).toEqual([recorded]);
    expect(s.rewritten).toEqual([]);
  });

  it('正文相同、图不同的两条：识别先后颠倒，各补各的', async () => {
    const order = { a: deferred<string>(), b: deferred<string>() };
    const s = await setup({
      recognize: async m => [await (m.attachments?.[0].data?.endsWith('a.png') ? order.a : order.b).promise],
    });
    const first = picture('看图', 'https://example.invalid/a.png');
    const second = picture('看图', 'https://example.invalid/b.png');
    await s.archive.recordArrival(first);
    await s.archive.recordArrival(second);
    await s.archive.archiveIncoming(first);
    await s.archive.archiveIncoming(second);
    order.b.resolve('一只狗');
    await s.settled();
    order.a.resolve('一只猫');
    await s.settled();

    const [a, b] = await s.history();
    expect(a.content).toContain('一只猫');
    expect(a.content).not.toContain('一只狗');
    expect(b.content).toContain('一只狗');
    expect(b.content).not.toContain('一只猫');
    expect(
      s.archived.map(m => m.timestamp),
      '各发一次，按落定的先后',
    ).toEqual([second.recordedAt, first.recordedAt]);
  });

  it('补完与到的时候一样：历史里那一条只去掉了 Arrived，入站已归档发一次', async () => {
    const s = await setup();
    const message = say('你好');
    await s.archive.recordArrival(message);
    const [recorded] = await s.history();
    const final = await s.archive.archiveIncoming(message);
    const { [WellKnownMetadataKeys.Arrived]: arrived, ...rest } = recorded.metadata ?? {};
    expect(arrived).toBe(true);
    expect(final?.message).toEqual({ ...recorded, metadata: rest });
    expect(await s.history()).toEqual([final?.message]);
    await s.settled();
    expect(s.archived).toEqual([final?.message]);
  });

  it('补完时多了触发类型（判定放行之后才有）：历史里那一条记下触发类型', async () => {
    const s = await setup();
    const message = say('你好');
    await s.archive.recordArrival(message);
    const final = await s.archive.archiveIncoming({ ...message, triggerType: 'direct' });
    expect(final?.message.metadata?.[WellKnownMetadataKeys.TriggerType]).toBe('direct');
    expect(await s.history()).toEqual([final?.message]);
    expect(final?.message.timestamp).toBe(message.recordedAt);
  });

  it('到的时候记的那一条之后被删掉了（不经清理链直接清了记忆）：补的时候在它到的位置另记一条，不带回合；入站已归档发一次', async () => {
    const s = await setup();
    const message = say('你好');
    await s.archive.recordArrival(message);
    await s.host.memory.use.clearSession(ROOM);
    const final = await s.archive.archiveIncoming(message, { turnId: 't1', entry: 'opened' });
    expect(final?.message.timestamp).toBe(message.recordedAt);
    expect(final?.message.metadata?.[WellKnownMetadataKeys.TurnId]).toBeUndefined();
    expect(await s.history()).toEqual([final?.message]);
    await vi.waitFor(() => expect(s.archived).toEqual([final?.message]));
    await s.settled();
    expect(s.archived, '每条记录一次').toEqual([final?.message]);
    expect(s.rewritten).toEqual([]);
  });

  it('清消息历史时还在判定里的一句：补的时候在它到的位置另记，排在清理之后才到的话前面', async () => {
    const s = await setup();
    const [first, later] = [say('<甲>'), say('<乙>')];
    await s.archive.recordArrival(first);
    await s.clearHistory();
    await s.archive.recordArrival(later);
    const final = await s.archive.archiveIncoming(first);
    await s.archive.archiveIncoming(later);
    expect(final?.message.timestamp).toBe(first.recordedAt);
    expect((await s.history()).map(m => m.content)).toEqual([
      expect.stringContaining('<甲>'),
      expect.stringContaining('<乙>'),
    ]);
    await s.settled();
    expect(s.archived.map(m => m.timestamp)).toEqual([first.recordedAt, later.recordedAt]);
  });

  it('记忆后端不支持按时间戳改：到了不记；archiveIncoming 照没记过的记一条补完的样子，入站已归档发一次', async () => {
    const s = await setup({ recognize: async () => ['一只猫'] });
    s.host.provide.use(memory, wrapMemory(s.backend(), { replaceMessageAt: undefined }), { priority: 1000 });
    const message = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(message);
    expect(message.recordedAt).toBeUndefined();
    expect(await s.history()).toEqual([]);
    const final = await s.archive.archiveIncoming(message);
    expect(final?.content).toContain('一只猫');
    expect(await s.history()).toEqual([final?.message]);
    await s.settled();
    expect(s.archived).toEqual([final?.message]);
    expect(s.rewritten).toEqual([]);
  });

  it('没到了就记过的：照常记，带回合', async () => {
    const s = await setup();
    const final = await s.archive.archiveIncoming(say('你好'), { turnId: 't1', entry: 'opened' });
    expect(final?.message.metadata?.[WellKnownMetadataKeys.TurnId]).toBe('t1');
    await s.settled();
    expect(s.archived).toEqual([final?.message]);
  });
});

describe('附件识别没落定时归档不等它', () => {
  it('描述还没写好的图先写成它的引用；正文里已有它的引用的、地址不明的不写', async () => {
    const s = await setup();
    await s.archive.archiveIncoming(picture('看图', 'https://example.invalid/p.png'));
    await s.archive.archiveIncoming(
      picture('也看图 [图片 | ref:https://example.invalid/q.png]', 'https://example.invalid/q.png'),
    );
    await s.archive.archiveIncoming(picture('内联的图', 'data:image/png;base64,AAAA'));
    const [plain, referenced, inline] = (await s.history()).map(m => m.content ?? '');
    expect(plain).toContain('[图片 | ref:https://example.invalid/p.png]');
    expect(referenced.split('[图片 | ref:https://example.invalid/q.png]')).toHaveLength(2);
    expect(inline).not.toContain('ref:');
  });

  it('判完先补：不等识别就兑现，交回这时的样子（不带描述、不再带 Arrived）；识别落定后按同一个时间戳补上描述，这时才发一次入站已归档，不发改写通知', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const message = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(message);
    const judged = await s.archive.archiveIncoming({ ...message, triggerType: 'interval' });

    expect(judged?.message.timestamp).toBe(message.recordedAt);
    expect(judged?.content).not.toContain('一只猫');
    expect(judged?.message.metadata?.[WellKnownMetadataKeys.Arrived]).toBeUndefined();
    expect(await s.history()).toEqual([judged?.message]);
    await s.settled();
    expect(s.archived, '识别没落定不发').toEqual([]);

    description.resolve('一只猫');
    await s.settled();
    const [recorded] = await s.history();
    expect(await s.history()).toHaveLength(1);
    expect(recorded.timestamp).toBe(message.recordedAt);
    expect(recorded.content).toContain('一只猫');
    expect(recorded.metadata?.[WellKnownMetadataKeys.TriggerType]).toBe('interval');
    expect(recorded.metadata?.[WellKnownMetadataKeys.Arrived]).toBeUndefined();
    expect(s.archived).toEqual([recorded]);
    expect(s.rewritten).toEqual([]);
  });

  it('描述晚补不改位置：图之后到的话记在它后面，图补上描述之后仍在前面、时间戳不变', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const picture1 = picture('看图', 'https://example.invalid/a.png');
    const later = say('之后的一句');
    await s.archive.recordArrival(picture1);
    await s.archive.recordArrival(later);
    await s.archive.archiveIncoming(picture1);
    await s.archive.archiveIncoming(later);
    description.resolve('一只猫');
    await s.settled();

    const [first, second] = await s.history();
    expect(first.timestamp).toBe(picture1.recordedAt);
    expect(first.content).toContain('一只猫');
    expect(second.timestamp).toBe(later.recordedAt);
    expect(second.content).toContain('之后的一句');
    expect(
      s.archived.map(m => m.timestamp),
      '各发一次',
    ).toEqual([later.recordedAt, picture1.recordedAt]);
  });

  it('识别在判完之前落定：判完那一次已带描述，之后不再改那一条；入站已归档发一次', async () => {
    const s = await setup({ recognize: async () => ['一只猫'] });
    let replaced = 0;
    const backend = s.backend();
    const replaceMessageAt: MemoryService['replaceMessageAt'] = (...args) => {
      replaced++;
      return backend.replaceMessageAt?.(...args) ?? Promise.resolve(0);
    };
    s.host.provide.use(memory, wrapMemory(backend, { replaceMessageAt }), { priority: 1000 });
    const message = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(message);
    await s.settled();
    expect(message._attachmentDescriptions).toEqual(['一只猫']);
    const judged = await s.archive.archiveIncoming(message);
    expect(judged?.content).toContain('一只猫');
    await s.settled();
    expect(replaced).toBe(1);
    expect(await s.history()).toEqual([judged?.message]);
    expect(s.archived).toEqual([judged?.message]);
  });

  it('没一到就记过的：先记一条新的（带回合），识别落定后按它的时间戳补上描述，入站已归档发一次', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const first = await s.archive.archiveIncoming(picture('看图', 'https://example.invalid/a.png'), {
      turnId: 't1',
      entry: 'opened',
    });
    expect(first?.content).not.toContain('一只猫');
    expect(await s.history()).toEqual([first?.message]);

    description.resolve('一只猫');
    await s.settled();
    const [recorded] = await s.history();
    expect(await s.history()).toHaveLength(1);
    expect(recorded.timestamp).toBe(first?.message.timestamp);
    expect(recorded.content).toContain('一只猫');
    expect(recorded.metadata?.[WellKnownMetadataKeys.TurnId]).toBe('t1');
    expect(s.archived).toEqual([recorded]);
  });

  it('识别出错：那一条照这时的样子留着，入站已归档发一次；告警由媒体服务记，存档不另记', async () => {
    const warns: string[] = [];
    const failure = deferred<string>();
    const s = await setup({ recognize: async () => [await failure.promise], warns });
    const message = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(message);
    const judged = await s.archive.archiveIncoming(message);
    failure.reject(new Error('识别服务出错'));
    await s.settled();
    expect(await s.history()).toEqual([judged?.message]);
    expect(s.archived).toEqual([judged?.message]);
    expect(warns.filter(w => w.includes('识别服务出错'))).toEqual([]);
  });

  it('归档调试日志开着（默认）：识别落定时记一行附件识别完成', async () => {
    const debugs: string[] = [];
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise], debugs });
    await s.archive.archiveIncoming(picture('看图', 'https://example.invalid/a.png'));
    expect(debugs.filter(line => line.includes('附件识别完成'))).toEqual([]);
    description.resolve('一只猫');
    await s.settled();
    expect(debugs.filter(line => line.includes('附件识别完成'))).toEqual([expect.stringContaining('1/1 个成功')]);
  });

  it('那一条在识别落定之前被清掉了：补不到就不补、不另记，不发入站已归档', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const message = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(message);
    await s.archive.archiveIncoming(message);
    await s.clearHistory();
    description.resolve('一只猫');
    await s.settled();
    expect(await s.history()).toEqual([]);
    expect(s.archived).toEqual([]);
  });

  it('停用存档时等在途的补写：识别落定之前停用，补完才关完', async () => {
    const description = deferred<string>();
    const s = await setup({ recognize: async () => [await description.promise] });
    const message = picture('看图', 'https://example.invalid/a.png');
    await s.archive.recordArrival(message);
    await s.archive.archiveIncoming(message);

    let closed = false;
    const closing = s.app.plugins.disable(messageArchivePlugin.name).then(() => {
      closed = true;
    });
    await s.settled();
    expect(closed, '识别没落定，停用等它').toBe(false);
    description.resolve('一只猫');
    await closing;
    const [recorded] = await s.history();
    expect(recorded.content).toContain('一只猫');
    expect(s.archived).toEqual([recorded]);
  });
});

describe('一到就记的边角', () => {
  it('写失败时 recordArrival 以原因拒绝，消息上不写 recordedAt', async () => {
    const s = await setup();
    const saveMessage = async () => {
      throw new Error('写不进');
    };
    s.host.provide.use(memory, wrapMemory(s.backend(), { saveMessage }), { priority: 1000 });
    const message = say('<甲>');
    await expect(s.archive.recordArrival(message)).rejects.toThrow('写不进');
    expect(message.recordedAt).toBeUndefined();
  });

  it('删会话前后两代：删了会话时钟不归零，新一代的时间戳排在旧一代之后；旧一代之后补记不碰新一代那一条', async () => {
    const s = await setup();
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));
    const old = say('<旧>');
    await s.archive.recordArrival(old);
    // 像会话管理那样删：先发 session:deleted，再经清理链清它的数据（结果行不带 type）
    await s.host.events.use.emit('session:deleted', ROOM);
    await s.host.hooks.use.run('memory:clear', { scope: 'session', sessionId: ROOM, results: [] }, async () => {
      await s.host.memory.use.clearSession(ROOM);
    });
    const fresh = say('<新>');
    await s.archive.recordArrival(fresh);
    expect(fresh.recordedAt).toBeGreaterThan(old.recordedAt ?? Number.POSITIVE_INFINITY);
    // 旧一代被判定吞掉归档：那一条已随会话删掉，在它到的位置另记
    await s.archive.archiveIncoming(old);
    const stored = await s.history();
    expect(stored.find(m => m.timestamp === fresh.recordedAt)?.content).toContain('<新>');
    expect(stored.map(m => m.timestamp)).toEqual([old.recordedAt, fresh.recordedAt]);
  });

  it('存档重载之后：之前一到就记下的照常按 recordedAt 补完那一条，不另记', async () => {
    const s = await setup();
    const [a, b] = [say('<甲>'), say('<乙>')];
    await s.archive.recordArrival(a);
    await s.archive.recordArrival(b);
    await s.app.plugins.reload(messageArchivePlugin.name);
    const final = await s.archive.archiveIncoming({ ...a, triggerType: 'direct' });
    expect(final?.message.timestamp).toBe(a.recordedAt);
    expect((await s.history()).map(m => m.timestamp)).toEqual([a.recordedAt, b.recordedAt]);
    expect((await s.history())[0].metadata?.[WellKnownMetadataKeys.TriggerType]).toBe('direct');
  });
});
