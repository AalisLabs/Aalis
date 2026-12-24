import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { checkpoint } from '../../packages/api-checkpoint/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { type EmbeddingService, embedding } from '../../packages/api-embedding/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type VectorStoreService, vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import checkpointPlugin from '../../packages/plugin-checkpoint/src/index.js';
import type { MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { registerMediaTools } from '../../packages/plugin-media/src/tools.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { type IncomingMessage, type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { makeCheckpointService } from '../fixtures/checkpoint-disk.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { writeArchive } from '../fixtures/vector-archive.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 改写已落库的消息（出站附件补上识图描述、update_image_description 写回描述）的一方在改写成功后发
// memory:messages-rewritten，带改写后的整条。向量记忆按会话与时间戳删掉旧条目，删到了才按改写后的正文重收录：
// assistant 按她的发言收，user 按存档消息的元数据收（与入站收录取同一份事实）；原来就没收录的不收。
// 把消息按原来的时间写进历史的一方（检查点撤销范围回滚、存档补记）写完后发 memory:messages-inserted，向量记忆照插入收录。
// ════════════════════════════════════════════════════════════

const T = Date.UTC(2026, 0, 1, 12, 0, 0);
const SESSION = 'onebot:10000:group:20001';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const embedder: EmbeddingService = {
  async embed(): Promise<number[]> {
    return [0.1, 0.2, 0.3];
  },
};

interface SetupOptions {
  /** 为假时向量存储没有 deleteByFilter */
  withDelete?: boolean;
  /** 装 message-archive */
  archive?: boolean;
  /** 识图：给了就登记一个媒体服务 */
  describe?: () => Promise<string>;
  /** 向量化：缺省立即回一个定值 */
  embedder?: EmbeddingService;
  /** 向量记忆的索引配置：缺省一次只收一条 */
  indexing?: Record<string, number>;
  /** 宿主根登记一个 assistant:message:archived 监听，等这么多毫秒才返回 */
  slowArchivedListener?: number;
}

/** 向量记忆连同内存记忆与只记条目的向量存储 */
async function setup(opts: SetupOptions = {}) {
  const hub = new LogHub();
  const warns: string[] = [];
  hub.onEntry(entry => {
    if (entry.level === 'warn') warns.push(entry.message);
  });
  const app = new App({ logger: new DefaultLogger('app', 'warn', hub) });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, contributions, memory });
  await app.plugins.register(memoryInMemoryPlugin);
  await host.memory.use.saveMetadata('memory-vector', 'progress-floor', { at: 1 });
  host.provide.use(embedding, opts.embedder ?? embedder);
  const entries: Array<Record<string, unknown>> = [];
  const matches = (entry: Record<string, unknown>, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([key, value]) => [value].flat().includes(entry[key]));
  const store: VectorStoreService = {
    async add(_vector, metadata) {
      entries.push(metadata);
    },
    async search() {
      return [];
    },
    async list(filter) {
      return entries.filter(entry => matches(entry, filter));
    },
    async size() {
      return entries.length;
    },
    async clear() {
      entries.length = 0;
    },
    async save() {},
  };
  /** 按条件删过的各次条件 */
  const deletes: Array<Record<string, unknown>> = [];
  const deleteByFilter = async (filter: Record<string, unknown>) => {
    deletes.push(filter);
    const before = entries.length;
    entries.splice(0, entries.length, ...entries.filter(entry => !matches(entry, filter)));
    return before - entries.length;
  };
  if (opts.withDelete !== false) store.deleteByFilter = deleteByFilter;
  host.provide.use(vectorstore, store);
  if (opts.describe) {
    const describe = opts.describe;
    host.provide.use(media, { describeImage: describe, describeVideo: describe } as never);
  }
  const slow = opts.slowArchivedListener;
  if (slow !== undefined)
    host.events.use.on('assistant:message:archived', () => new Promise(resolve => setTimeout(resolve, slow)));
  if (opts.archive) await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  // 会话设置是 memory-vector 的必需依赖：替身不给任何会话层，按会话读到的就是插件配置里的值
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(memoryVector, { indexing: opts.indexing ?? { concurrency: 1, maxQueueSize: 10 } });
  if (app.plugins.getPlugin(memoryVector.name)?.state !== 'active') throw new Error('向量记忆未激活');
  return { app, host, store, entries, deletes, warns };
}

const herImage = (content: string): Message => ({
  role: 'assistant',
  kind: 'outbound-image',
  content,
  timestamp: T,
  metadata: { source: 'agent', ref: 'https://example.invalid/cat.png' },
});

const userIncoming = {
  content: '看图',
  sessionId: SESSION,
  platform: 'onebot',
  userId: '30001',
  nickname: '阿一',
  groupId: '20001',
  groupName: '测试群',
  sessionType: 'group',
};
const userArchived = (content: string): Message & { timestamp: number } => ({
  role: 'user',
  content,
  timestamp: T + 1,
  metadata: {
    userId: '30001',
    nickname: '阿一',
    platform: 'onebot',
    groupId: '20001',
    groupName: '测试群',
    sessionType: 'group',
  },
});

describe('memory-vector 按改写通知重收录', () => {
  async function rewrite(
    host: Awaited<ReturnType<typeof setup>>['host'],
    data: { sessionId: string; messages: Message[] },
  ) {
    for (const message of data.messages)
      expect(
        await host.memory.use.replaceMessageAt(
          data.sessionId,
          message.timestamp!,
          message.content!,
          message.metadata ?? {},
        ),
      ).toBe(1);
    await host.events.use.emit('memory:messages-rewritten', data);
  }

  it('她的发言与对方的发言：删掉旧条目、按改写后的正文重收录；user 条目的元数据与入站收录的相同', async () => {
    const { host, entries } = await setup();
    await writeArchive(host, {
      sessionId: SESSION,
      message: herImage('[图片 | ref:https://example.invalid/cat.png]'),
    });
    await writeArchive(host, {
      sessionId: SESSION,
      incoming: userIncoming,
      archivedMessage: userArchived('[阿一(30001)]: 看图 [图片 | ref:data:/images/x/onebot/0123456789abcdef.png]'),
    });
    await vi.waitFor(() => expect(entries).toHaveLength(2));
    const inbound = { ...entries[1] };

    await rewrite(host, {
      sessionId: SESSION,
      messages: [
        herImage('[图片: 一只橘猫 | ref:https://example.invalid/cat.png]'),
        userArchived('[阿一(30001)]: 看图 [图片: 一只狗 | ref:data:/images/x/onebot/0123456789abcdef.png]'),
      ],
    });
    await vi.waitFor(() =>
      expect(entries.map(entry => entry.content)).toEqual([
        '[图片: 一只橘猫 | ref:https://example.invalid/cat.png]',
        '[阿一(30001)]: 看图 [图片: 一只狗 | ref:data:/images/x/onebot/0123456789abcdef.png]',
      ]),
    );
    expect(entries.map(entry => [entry.role, entry.timestamp])).toEqual([
      ['assistant', T],
      ['user', T + 1],
    ]);
    const { content: _was, ...inboundFacts } = inbound;
    const { content: _now, ...rewrittenFacts } = entries[1];
    expect(rewrittenFacts).toEqual(inboundFacts);
  });

  it('同一条接连两次改写、前一次的向量化更慢：按到达的先后落定，向量里留后一次的', async () => {
    const slow = deferred<void>();
    const { host, entries } = await setup({
      indexing: {},
      embedder: {
        async embed(text) {
          if (text.includes('一只橘猫')) await slow.promise;
          return [0.1, 0.2, 0.3];
        },
      },
    });
    await writeArchive(host, {
      sessionId: SESSION,
      message: herImage('[图片 | ref:https://example.invalid/cat.png]'),
    });
    await vi.waitFor(() => expect(entries).toHaveLength(1));
    for (const desc of ['一只橘猫', '一只狸花猫'])
      await rewrite(host, {
        sessionId: SESSION,
        messages: [herImage(`[图片: ${desc} | ref:https://example.invalid/cat.png]`)],
      });
    await new Promise(resolve => setTimeout(resolve, 20));
    slow.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(entries.map(entry => entry.content)).toEqual(['[图片: 一只狸花猫 | ref:https://example.invalid/cat.png]']);
  });

  it('清空向量后再改写历史，不重建已删除的向量', async () => {
    const { host, entries } = await setup();
    await writeArchive(host, { sessionId: SESSION, message: herImage('图片') });
    await vi.waitFor(() => expect(entries).toHaveLength(1));
    await host.hooks.use.run('memory:clear', { scope: 'session', sessionId: SESSION, types: ['vector'], results: [] });
    await rewrite(host, { sessionId: SESSION, messages: [herImage('一只橘猫')] });
    await vi.waitFor(async () => expect(await host.memory.use.listMetadata('memory-vector-rewrites')).toEqual([]));
    expect(entries).toEqual([]);
  });

  it('重收录时向量化失败：旧条目留着，记一条 warn', async () => {
    let fail = false;
    const { host, entries, warns } = await setup({
      embedder: {
        async embed() {
          if (fail) throw new Error('向量化超时');
          return [0.1, 0.2, 0.3];
        },
      },
    });
    await writeArchive(host, {
      sessionId: SESSION,
      message: herImage('[图片 | ref:https://example.invalid/cat.png]'),
    });
    await vi.waitFor(() => expect(entries).toHaveLength(1));
    fail = true;
    await rewrite(host, {
      sessionId: SESSION,
      messages: [herImage('[图片: 一只橘猫 | ref:https://example.invalid/cat.png]')],
    });
    await vi.waitFor(() => expect(warns).toEqual([expect.stringContaining('向量化超时')]));
    expect(entries.map(entry => entry.content)).toEqual(['[图片 | ref:https://example.invalid/cat.png]']);
  });

  it('通知的正文改写后仍不进向量库', async () => {
    const { host, entries } = await setup();
    const notice: Message = { role: 'notice', content: '图片', timestamp: T };
    await writeArchive(host, { sessionId: SESSION, message: notice });
    await rewrite(host, { sessionId: SESSION, messages: [{ ...notice, content: '一张图表' }] });
    await new Promise(resolve => setImmediate(resolve));
    expect(entries).toEqual([]);
  });

  it.each(['已下线', '不支持按条件删除'])('重收录时向量存储%s，保留原条目并告警', async reason => {
    const { host, entries, store, warns } = await setup();
    await writeArchive(host, {
      sessionId: SESSION,
      message: herImage('[图片 | ref:https://example.invalid/cat.png]'),
    });
    await vi.waitFor(() => expect(entries).toHaveLength(1));
    if (reason === '已下线') {
      Object.defineProperty(store, 'deleteByFilter', {
        get() {
          throw new Error('向量存储已下线');
        },
      });
    } else delete store.deleteByFilter;
    await rewrite(host, {
      sessionId: SESSION,
      messages: [herImage('[图片: 一只橘猫 | ref:https://example.invalid/cat.png]')],
    });
    await vi.waitFor(() => expect(warns).toEqual([expect.stringContaining(reason)]));
    expect(entries.map(entry => entry.content)).toEqual(['[图片 | ref:https://example.invalid/cat.png]']);
  });

  it('向量存储没有 deleteByFilter 时分别报告无法补收和改写，条目不变', async () => {
    const embed = vi.fn(embedder.embed);
    const { host, entries, warns } = await setup({ withDelete: false, embedder: { embed } });
    await writeArchive(host, {
      sessionId: SESSION,
      message: herImage('[图片 | ref:https://example.invalid/cat.png]'),
    });
    await vi.waitFor(() => expect(entries).toHaveLength(1));
    await rewrite(host, {
      sessionId: SESSION,
      messages: [herImage('[图片: 一只橘猫 | ref:https://example.invalid/cat.png]')],
    });
    await vi.waitFor(() =>
      expect(warns).toEqual([expect.stringContaining('不补收'), expect.stringContaining('改写过的消息不重收录')]),
    );
    expect(embed).toHaveBeenCalledTimes(1);
    expect(entries.map(entry => entry.content)).toEqual(['[图片 | ref:https://example.invalid/cat.png]']);
  });
});

describe('改写的两个发出方', () => {
  const url = 'https://example.invalid/cat.png';
  function sendImage(host: Awaited<ReturnType<typeof setup>>['host']) {
    return host.events.use.emit('outbound:delivered', {
      sessionId: SESSION,
      platform: 'onebot',
      content: '',
      source: 'agent',
      attachments: [{ kind: 'image', data: url }],
    });
  }

  it('她发的网址图片：描述补上之后向量记忆里这一条换成带描述的，同一时间戳只有一条', async () => {
    const description = deferred<string>();
    const { host, entries } = await setup({ archive: true, describe: () => description.promise });
    await sendImage(host);
    await vi.waitFor(() => expect(entries).toHaveLength(1));
    description.resolve('一只橘猫');
    await vi.waitFor(() => expect(entries.map(entry => entry.content)).toEqual([`[图片: 一只橘猫 | ref:${url}]`]));
    const [stored] = await host.memory.use.getHistory(SESSION, 10);
    expect(entries[0].timestamp).toBe(stored.timestamp);
  });

  it('识图立即返回时，默认并发下的历史和向量都只保留带描述的图片', async () => {
    const { host, entries } = await setup({ archive: true, describe: async () => '一只橘猫', indexing: {} });
    await sendImage(host);
    await vi.waitFor(async () =>
      expect((await host.memory.use.getHistory(SESSION, 10)).map(m => m.content)).toEqual([
        `[图片: 一只橘猫 | ref:${url}]`,
      ]),
    );
    await vi.waitFor(() => expect(entries.map(entry => entry.content)).toEqual([`[图片: 一只橘猫 | ref:${url}]`]));
  });

  it('识图立即返回且 assistant:message:archived 监听很慢时，向量里仍只保留带描述的图片', async () => {
    const { host, entries } = await setup({
      archive: true,
      describe: async () => '一只橘猫',
      slowArchivedListener: 100,
    });
    await sendImage(host);
    await vi.waitFor(() => expect(entries.map(entry => entry.content)).toEqual([`[图片: 一只橘猫 | ref:${url}]`]));
  });

  it('update_image_description 给发过的一张图写回描述：发改写通知带改写后的那条，向量记忆里这条换成带描述的', async () => {
    const { host, entries } = await setup();
    const image = 'data:/images/onebot_10000_group_20001/onebot/0123456789abcdef.png';
    const message = userArchived(`[阿一(30001)]: 看图 [图片 | ref:${image}]`);
    await writeArchive(host, {
      sessionId: SESSION,
      incoming: userIncoming,
      archivedMessage: message,
    });
    await vi.waitFor(() => expect(entries).toHaveLength(1));
    const rewritten: Message[][] = [];
    host.events.use.on('memory:messages-rewritten', ({ messages }) => {
      rewritten.push(messages);
    });

    const handlers: Record<string, (args: Record<string, unknown>, ctx: { sessionId: string }) => Promise<string>> = {};
    registerMediaTools(
      {
        tools: fixedRef(
          stubBoundTools({
            onRegister: tool => {
              handlers[tool.definition.function.name] = tool.handler as (typeof handlers)[string];
            },
          }),
        ),
        memory: host.memory,
        events: host.events,
        sessionManager: ref(),
        storage: ref(),
        reach: ref(),
      },
      {} as MediaServiceImpl,
    );
    expect(await handlers.update_image_description({ ref: image, description: '一只狗' }, { sessionId: SESSION })).toBe(
      '已更新 1 处图片描述',
    );
    const after = `[阿一(30001)]: 看图 [图片: 一只狗 | ref:${image}]`;
    expect(rewritten).toEqual([[{ ...message, content: after }]]);
    await vi.waitFor(() => expect(entries.map(entry => entry.content)).toEqual([after]));
  });
});

describe('按原来的时间写进历史的消息', () => {
  const said = (content: string, timestamp: number): Message => ({ role: 'assistant', content, timestamp });

  it('补记进中间的漏收消息照样收录；带图的先按占位收，描述补上之后换成带描述的，同一时间戳只有一条', async () => {
    const { app, host, entries } = await setup({ archive: true });
    const description = deferred<string>();
    onTestFinished(() => description.resolve(''));
    host.provide.use(media, {
      processMessage: async (message: IncomingMessage) => {
        message._attachmentDescriptions = [await description.promise];
        return { total: 1, successCount: 1 };
      },
    } as never);
    const archive = app.bind({ messageArchive }).messageArchive.use;
    await archive.saveMessage(SESSION, said('断线之前', T));
    await archive.saveMessage(SESSION, said('连上之后', T + 1000));
    const image: IncomingMessage['attachments'] = [{ kind: 'image', data: 'attachments:/room/a.png' }];
    await archive.backfillIncoming!(SESSION, [
      { message: { ...userIncoming, content: '漏掉的话' }, at: T + 300 },
      { message: { ...userIncoming, content: '漏掉的图', attachments: image }, at: T + 600 },
    ]);
    const at = (timestamp: number) => entries.filter(e => e.timestamp === timestamp).map(e => String(e.content));
    await vi.waitFor(() => expect(entries).toHaveLength(4));
    expect(at(T + 300)).toEqual([expect.stringContaining('漏掉的话')]);
    expect(at(T + 600)).toEqual([expect.stringContaining('ref:attachments:/room/a.png')]);
    description.resolve('[图片: 一只橘猫]');
    await vi.waitFor(() => expect(at(T + 600)).toEqual([expect.stringContaining('一只橘猫')]));
    expect(entries).toHaveLength(4);
  });

  it('撤销范围回滚放回的消息重新进向量库', async () => {
    const { app, host, entries } = await setup({ archive: true });
    host.provide.use(storage, {
      ...makeCheckpointService().storage,
      resolveLocalPath: async () => '/d/tmp',
    } as never);
    await app.plugins.register(checkpointPlugin, { coverage: 'all', rootDir: 'ws:/checkpoints' });
    const { messageArchive: archive, checkpoint: turns } = app.bind({ messageArchive, checkpoint });
    for (const [i, content] of ['第一轮', '第二轮'].entries()) {
      const turnId = `t${i + 1}`;
      const inputs = [{ message: { sessionId: SESSION, platform: 'webui', content } }];
      await host.hooks.use.run('agent:turn:before', { sessionId: SESSION, turnId, inputs } as never, async () => {
        await archive.use.saveMessage(SESSION, { role: 'assistant', content, metadata: { turnId } });
      });
    }
    const contents = () => entries.map(e => e.content);
    await vi.waitFor(() => expect(contents()).toEqual(['第一轮', '第二轮']));
    const { revision } = await turns.use.previewRange(SESSION, 't2', 'chat');
    const { rangeId } = await turns.use.rollbackRange(SESSION, 't2', 'chat', revision);
    await vi.waitFor(() => expect(contents()).toEqual(['第一轮']));
    expect((await turns.use.undoRange(SESSION, rangeId!)).errors).toEqual([]);
    await vi.waitFor(() => expect(contents()).toEqual(['第一轮', '第二轮']));
  });
});

describe('群里一到就记的话补成最终的样子', () => {
  /**
   * 带存档的向量记忆；embedded 记下每次向量化的文本，archived 记下入站已归档的那一条，rewritten 记下改写通知。recognize 给了时登记
   * 识别附件的媒体服务，交回它作各附件的描述；clearHistory 像 /clear 那样经清理链清这个会话的消息历史
   */
  async function arrivalSetup(opts: { recognize?: string | Promise<string> } = {}) {
    const embedded: string[] = [];
    const s = await setup({
      archive: true,
      embedder: {
        async embed(text) {
          embedded.push(text);
          return [0.1, 0.2, 0.3];
        },
      },
    });
    const { recognize } = opts;
    if (recognize)
      s.host.provide.use(media, {
        processMessage: async (message: IncomingMessage) => {
          const description = await recognize;
          message._attachmentDescriptions = (message.attachments ?? []).map(() => description);
          return { total: 1, successCount: 1 };
        },
      } as never);
    const rewritten: Message[][] = [];
    const archived: Message[] = [];
    s.host.events.use.on('memory:messages-rewritten', ({ messages }) => void rewritten.push(messages));
    s.host.events.use.on('inbound:message:archived', ({ archivedMessage }) => void archived.push(archivedMessage));
    const clearHistory = async () => {
      const data: HookContextMap['memory:clear'] = { scope: 'session', sessionId: SESSION, results: [] };
      await s.host.hooks.use.run('memory:clear', data, async () => {
        await s.host.memory.use.clearSession(SESSION);
        data.results.push({ source: 'memory', type: 'context', success: true, message: '' });
      });
    };
    /** 等收录排完 */
    const idle = () => new Promise(resolve => setTimeout(resolve, 20));
    return {
      ...s,
      embedded,
      rewritten,
      archived,
      clearHistory,
      idle,
      archive: s.app.bind({ messageArchive }).messageArchive.use,
    };
  }

  it('一到就记下的不收录：收录等它经 archiveIncoming 记成最终的样子（没交给它的一直不收录）', async () => {
    const { entries, embedded, archive, idle } = await arrivalSetup();
    const message: IncomingMessage = { ...userIncoming, content: '<一句>' };
    await archive.recordArrival(message);
    await idle();
    expect(entries).toEqual([]);
    expect(embedded).toEqual([]);
  });

  it('带图的群话：补完时按补完的样子收录一次，只向量化一次，按位置先删再写、不发改写通知', async () => {
    const { entries, embedded, deletes, rewritten, archive, idle } = await arrivalSetup({ recognize: '一只猫' });
    const message: IncomingMessage = {
      ...userIncoming,
      content: '<看图>',
      attachments: [{ kind: 'image', data: 'https://example.invalid/a.png' }],
    };
    await archive.recordArrival(message);
    await archive.archiveIncoming({ ...message, triggerType: 'direct' });
    await vi.waitFor(() => expect(entries).toHaveLength(1));
    await idle();
    expect(entries.map(entry => entry.content)).toEqual([expect.stringContaining('一只猫')]);
    expect(embedded).toEqual([expect.stringContaining('一只猫')]);
    expect(deletes).toEqual([{ sessionId: SESSION, timestamp: message.recordedAt }]);
    expect(rewritten).toEqual([]);
  });

  it('识图期间下一轮截断点越过入站，迟到的定稿仍把完整正文写进向量库', async () => {
    const release = deferred<string>();
    const { host, entries, archive, idle } = await arrivalSetup({ recognize: release.promise });
    const image: IncomingMessage = { ...userIncoming, attachments: [{ kind: 'image', data: 'data:/example.png' }] };
    const next: IncomingMessage = { ...userIncoming, content: '下一个问题' };
    try {
      await archive.recordArrival(image);
      await idle();
      await archive.archiveIncoming(image);
      await archive.recordArrival(next);
      await archive.archiveIncoming(next);
      await archive.saveMessage(SESSION, {
        role: 'system',
        content: '',
        metadata: { turnRecord: { from: next.recordedAt, outcome: 'silent' } },
      });
      await idle();
    } finally {
      release.resolve('描述已补齐');
    }
    await idle();
    const history = await host.memory.use.getFullHistory(SESSION);
    expect(history[0].content).toContain('描述已补齐');
    expect(entries.map(e => e.content)).toContain(history[0].content);
    expect(await host.memory.use.getMetadata('memory-vector-progress', SESSION)).toEqual({
      upTo: history.at(-1)?.timestamp,
    });
  });

  it('判定放行之后补完时只多了触发类型：这一句只向量化一次；历史里那一条照样记下触发类型', async () => {
    const { host, entries, embedded, archive, idle } = await arrivalSetup();
    const message: IncomingMessage = { ...userIncoming, content: '<一句>' };
    await archive.recordArrival(message);
    await archive.archiveIncoming({ ...message, triggerType: 'direct' });
    await vi.waitFor(() => expect(entries).toHaveLength(1));
    await idle();
    expect(embedded).toHaveLength(1);
    const [stored] = await host.memory.use.getHistory(SESSION, 10);
    expect(stored.metadata?.[WellKnownMetadataKeys.TriggerType]).toBe('direct');
  });

  it('进一轮的时候那一条已被清掉（清消息历史期间还在判定）：在它到的位置另记，入站已归档发一次，向量记忆只收录一次', async () => {
    const { entries, embedded, archived, archive, clearHistory, idle } = await arrivalSetup();
    const message: IncomingMessage = { ...userIncoming, content: '<一句>' };
    await archive.recordArrival(message);
    await clearHistory();
    const final = await archive.archiveIncoming(
      { ...message, triggerType: 'direct' },
      { turnId: 't1', entry: 'opened' },
    );
    expect(final?.timestamp).toBe(message.recordedAt);
    await vi.waitFor(() => expect(entries.map(entry => entry.timestamp)).toEqual([message.recordedAt]));
    await idle();
    expect(archived).toEqual([final]);
    expect(embedded).toHaveLength(1);
  });
});
