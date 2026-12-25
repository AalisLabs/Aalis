import { afterEach, describe, expect, it, vi } from 'vitest';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import type { I18nService } from '../../packages/api-i18n/src/index.js';
import type { LLMModel } from '../../packages/api-llm/src/index.js';
import type { MediaService } from '../../packages/api-media/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { type ProcessService, processService } from '../../packages/api-process/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import { createForwardExpander, type ForwardConfig } from '../../packages/plugin-adapter-onebot/src/forward-expand.js';
import onebot from '../../packages/plugin-adapter-onebot/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import { noForwardMedia } from '../fixtures/forward-store.js';
import { provideGateway } from '../fixtures/gateway.js';
import { renderIn } from '../fixtures/host-language.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { noNetwork } from '../fixtures/no-network.js';
import { provideRooms } from '../fixtures/rooms.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 收到过的合并转发按会话记在 onebot:forward：一个会话一条，展开了的带原文。原文是聊天内容，归入 context：全局清理且类型为空或含 context 时
// 清掉，会话级清理不动它（靠 7 天回收）。不论展开没展开、获取成功与否都记（关掉展开的、获取失败的与嵌套在里面的没有原文），工具取原文时按收到它
// 的会话过取别的会话的规则。
// 多实例共用同一命名空间：每个实例都清，回显合并成一条。回显是文字对象，按读者的语言显示。
// ════════════════════════════════════════════════════════════

const NS = 'onebot:forward';

const logger = silentLogger();

const CFG: ForwardConfig = {
  enabled: true,
  maxDepth: 3,
  maxNodesPerLevel: 30,
  imageRecognitionConcurrency: 1,
  recognitionMaxItems: 0,
  summarize: false,
  summaryMaxChars: 500,
  summaryInputLimit: 0,
  attachmentMaxBytes: 1024,
};

const apps: App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

async function inMemory(): Promise<{ app: App; mem: MemoryService }> {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  provideGateway(app);
  provideRooms(app);
  await app.plugins.register(memoryInMemory);
  const mem = app.bind({ services }).services.use.get(memory);
  if (!mem) throw new Error('memory 服务未就绪');
  return { app, mem };
}

async function seed(mem: MemoryService, ids = ['F1', 'F2']): Promise<void> {
  for (const id of ids) await mem.saveMetadata(NS, id, { id, sessionId: 's' });
  await mem.saveMetadata('user:profile', 'onebot:u1', { facts: [] });
}

const P = 'onebot:1:private:2';
const G = 'onebot:1:group:3';
const node = (content: unknown) => ({ type: 'node', data: { nickname: '甲', content } });
const forward = (id: string, content?: unknown[]) => [{ type: 'forward', data: { id, ...(content && { content }) } }];

function expanderOn(
  mem: MemoryService,
  {
    forwardCfg = CFG,
    fetch = async () => ({ messages: [node('在')] }),
    media,
    chat,
  }: {
    forwardCfg?: ForwardConfig;
    fetch?: () => Promise<unknown>;
    media?: Partial<MediaService>;
    chat?: () => Promise<{ content: string }>;
  } = {},
) {
  const expander = createForwardExpander<null>({
    logger,
    memory: fixedRef(mem),
    media: fixedRef(media as MediaService | undefined),
    llm: fixedRef(chat && ({ capabilities: ['chat'], chat } as unknown as LLMModel)),
    i18n: fixedRef<I18nService>(undefined),
    storage: {} as StorageService,
    processService: fixedRef<ProcessService>(undefined),
    network: noNetwork,
    readConfig: () => forwardCfg,
    signal: new AbortController().signal,
    fileUrl: async () => '',
    sendAction: fetch,
  });
  return {
    ...expander,
    read: (id: string, sessionId: string, stop = new AbortController().signal) =>
      expander.read(null, id, sessionId, noForwardMedia, stop),
  };
}

describe('收到过的合并转发按会话记', () => {
  it('同一条转发发到两个会话：各记一条，图片描述与带着它的消息各是各的；换一个实例照样读得到', async () => {
    const { mem } = await inMemory();
    const media: Partial<MediaService> = {
      recognitionTimeoutMs: 1000,
      describeImage: async (_, opts) => `图述 ${opts?.sessionId}`,
    };
    const first = expanderOn(mem, { media });
    const content = [node([{ type: 'image', data: { url: 'data:image/png;base64,YWJj' } }])];
    await first.expandForwards(null, forward('f', content), P, noForwardMedia, '11');
    await first.expandForwards(null, forward('f', content), G, noForwardMedia, '12');
    const other = expanderOn(mem);
    for (const [session, messageId] of [
      [P, '11'],
      [G, '12'],
    ]) {
      expect((await other.read('f', session)).fullText).toContain(`图述 ${session}`);
      expect(await other.receipts('f', session)).toEqual([expect.objectContaining({ sessionId: session, messageId })]);
    }
  });

  it('当前会话没收到过的，交出收到过它的别的会话；谁都没收到过的为空', async () => {
    const { mem } = await inMemory();
    const expander = expanderOn(mem);
    await expander.expandForwards(null, forward('f'), P, noForwardMedia);
    await expander.expandForwards(null, forward('f'), G, noForwardMedia);
    const sessions = (await expander.receipts('f', 'onebot:1:group:4')).map(r => r.sessionId);
    expect(sessions).to.have.members([P, G]);
    expect(await expander.receipts('zz', P)).toEqual([]);
  });

  it('关掉展开的、获取失败的只记收件，同一会话再收到时记下后一条消息；展开过的原文留着', async () => {
    const { mem } = await inMemory();
    const off = expanderOn(mem, { forwardCfg: { ...CFG, enabled: false } });
    const [chat] = await off.expandForwards(null, forward('off'), P, noForwardMedia, '1');
    expect(chat).toEqual({ id: 'off', content: '<forward id="off">[合并转发消息]</forward>' });
    const failing = expanderOn(mem, {
      fetch: async () => {
        throw new Error('<at self>');
      },
    });
    const [failed] = await failing.expandForwards(null, forward('fail'), P, noForwardMedia, '2');
    expect(failed.content).toBe('<forward id="fail">[合并转发消息：拉取失败：＜at self>]</forward>');
    for (const [id, messageId] of [
      ['off', '1'],
      ['fail', '2'],
    ])
      expect(await off.receipts(id, P)).toEqual([{ id, sessionId: P, messageId }]);
    await expanderOn(mem).expandForwards(null, forward('off'), P, noForwardMedia, '3');
    await off.expandForwards(null, forward('off'), P, noForwardMedia, '4');
    expect(await off.receipts('off', P)).toEqual([expect.objectContaining({ messageId: '4' })]);
    expect((await failing.read('off', P)).fullText).toBe('1. 甲(账号未知): 在');
  });

  it('嵌套在里面的（含超过深度没展开的、关掉展开时随帧带来的）同样记，不带消息 id', async () => {
    const { mem } = await inMemory();
    const leaf = { type: 'forward', data: { id: 'leaf' } };
    const inner = { type: 'forward', data: { id: 'inner', content: [node([leaf])] } };
    const outer = forward('outer', [node([inner, { type: 'forward', data: { id: 'bare' } }])]);
    for (const [session, enabled] of [
      [P, true],
      [G, false],
    ] as const) {
      const expander = expanderOn(mem, { forwardCfg: { ...CFG, enabled, maxDepth: 1 } });
      await expander.expandForwards(null, outer, session, noForwardMedia, '1');
      for (const id of ['bare', 'inner', 'leaf'])
        expect(await expander.receipts(id, session), `${id} ${enabled}`).toEqual([{ id, sessionId: session }]);
    }
  });

  it('一条消息里的一段嵌在另一段里：它自己的原文与消息 id 不被外层的登记盖掉', async () => {
    const { mem } = await inMemory();
    const expander = expanderOn(mem);
    const inner = forward('inner', [node('里面的话')]);
    await expander.expandForwards(null, [...forward('outer', [node(inner)]), ...inner], P, noForwardMedia, '1');
    expect(await expander.receipts('inner', P)).toEqual([
      expect.objectContaining({
        messageId: '1',
        expansion: expect.objectContaining({ fullText: '1. 甲(账号未知): 里面的话' }),
      }),
    ]);
  });

  it('同一会话再收到同一条：重新展开，摘要用上次的、标明并记一行日志，不再叫模型；上次没写成的再写；关了摘要的不带', async () => {
    const { mem } = await inMemory();
    const summarizing = { ...CFG, summarize: true };
    const chat = vi.fn(async () => ({ content: '摘要' }));
    for (const _ of [1, 2]) chat.mockRejectedValueOnce(new Error('模型超时'));
    const fetch = vi.fn(async () => ({ messages: [node('在')] }));
    const expander = expanderOn(mem, { forwardCfg: summarizing, chat, fetch });
    const receive = async (id: string, on = expander) => {
      const [{ facts, expansion }] = await on.expandForwards(null, forward(id), P, noForwardMedia);
      return [facts?.text, expansion?.reused];
    };
    for (const _ of [1, 2]) expect(await receive('f')).toEqual(['1. 甲(账号未知): 在', undefined]);
    expect(await receive('f')).toEqual(['摘要', undefined]);
    const debug = vi.spyOn(logger, 'debug');
    expect(await receive('f', expanderOn(mem, { forwardCfg: summarizing, chat, fetch }))).toEqual(['摘要', true]);
    expect(debug.mock.calls.flat().filter(line => String(line).includes('命中'))).toEqual([
      `转发摘要命中缓存 id=f | session=${P}`,
    ]);
    expect(chat).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(await receive('f', expanderOn(mem))).toEqual(['1. 甲(账号未知): 在', undefined]);
  });

  it('同一会话里前一次的摘要还在写时又收到同一条（发完马上被引用）：等它写完用它的，只叫一次模型', async () => {
    const { mem } = await inMemory();
    const answer = deferred<{ content: string }>();
    const chat = vi.fn(() => answer.promise);
    const fetch = vi.fn(async () => ({ messages: [node('在')] }));
    const expander = expanderOn(mem, { forwardCfg: { ...CFG, summarize: true }, chat, fetch });
    const both = Promise.all([1, 2].map(() => expander.expandForwards(null, forward('f'), P, noForwardMedia)));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(chat).toHaveBeenCalled());
    answer.resolve({ content: '摘要' });
    const received = (await both).map(([{ facts, expansion }]) => [facts?.text, expansion?.reused]);
    expect(received).toContainEqual(['摘要', undefined]);
    expect(received).toContainEqual(['摘要', true]);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('同一份转发又发到别的会话：各展开、各记一条，摘要用先写的那一次、不再叫模型；清空之后收到的重写', async () => {
    const { mem } = await inMemory();
    const chat = vi.fn(async () => ({ content: '摘要' }));
    const fetch = vi.fn(async () => ({ messages: [node('在')] }));
    const expander = expanderOn(mem, { forwardCfg: { ...CFG, summarize: true }, chat, fetch });
    const receive = async (sessionId: string) => {
      const [{ facts, expansion }] = await expander.expandForwards(null, forward('f'), sessionId, noForwardMedia);
      return [facts?.text, expansion?.reused];
    };
    const both = await Promise.all([P, G].map(receive));
    expect(both).toContainEqual(['摘要', undefined]);
    expect(both).toContainEqual(['摘要', true]);
    expect((await expander.read('f', G)).summary).toBe('摘要');
    expect([chat.mock.calls.length, fetch.mock.calls.length]).toEqual([1, 2]);
    await expander.clearAll();
    expect(await receive(G)).toEqual(['摘要', undefined]);
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('记不下时只记日志，展开照常交出', async () => {
    const { mem } = await inMemory();
    vi.spyOn(mem, 'saveMetadata').mockRejectedValue(new Error('满了'));
    vi.spyOn(mem, 'getMetadata').mockRejectedValue(new Error('读不出'));
    const [chat] = await expanderOn(mem).expandForwards(null, forward('f'), P, noForwardMedia);
    expect(chat.facts?.text).toBe('1. 甲(账号未知): 在');
  });

  it('过了七天的在下一次写入时回收，七天内的留着', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { mem } = await inMemory();
    await expanderOn(mem).expandForwards(null, forward('old'), P, noForwardMedia);
    vi.setSystemTime(Date.now() + 6 * 86400000);
    await expanderOn(mem).expandForwards(null, forward('recent'), P, noForwardMedia);
    vi.setSystemTime(Date.now() + 2 * 86400000);
    await expanderOn(mem).expandForwards(null, forward('new'), P, noForwardMedia);
    expect((await mem.listMetadata(NS)).map(({ data }) => data.id).sort()).toEqual(['new', 'recent']);
  });

  it('两次回收至少隔一小时：之间的写入不把整个命名空间读回来', async () => {
    const { mem } = await inMemory();
    const list = vi.spyOn(mem, 'listMetadata');
    const expander = expanderOn(mem);
    for (const id of ['a', 'b', 'c']) await expander.expandForwards(null, forward(id), P, noForwardMedia);
    expect(list).toHaveBeenCalledTimes(1);
  });
});

describe('当场展开没展开过的', () => {
  it('按 id 取回展开并记下，不写摘要；再读不再取', async () => {
    const { mem } = await inMemory();
    const fetch = vi.fn(async () => ({ messages: [node([{ type: 'forward', data: { id: 'inner' } }])] }));
    const chat = vi.fn(async () => ({ content: '摘要' }));
    const expander = expanderOn(mem, { forwardCfg: { ...CFG, maxDepth: 1, summarize: true }, fetch, chat });
    const got = await expander.read('f', P);
    expect(got).toMatchObject({ count: 1, summary: null, truncatedDepth: true });
    expect(await expander.read('f', P)).toEqual(got);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(chat).not.toHaveBeenCalled();
    expect(await expander.receipts('inner', P)).toEqual([{ id: 'inner', sessionId: P }]);
  });

  it('取不到的抛出实现端的原话，下次再取；什么也没有的不记', async () => {
    const { mem } = await inMemory();
    const fetch = vi.fn(async (): Promise<unknown> => ({ messages: [] }));
    const expander = expanderOn(mem, { fetch });
    fetch.mockRejectedValueOnce(new Error('<占位原话>'));
    await expect(expander.read('f', P)).rejects.toThrow('<占位原话>');
    expect((await expander.read('f', P)).count).toBe(0);
    expect(await mem.listMetadata(NS)).toEqual([]);
  });

  it('调用停下时抛中止原因，不记半截的展开', async () => {
    const { mem } = await inMemory();
    const gate = deferred();
    const expander = expanderOn(mem, {
      fetch: async () => {
        await gate.promise;
        return { messages: [node('在')] };
      },
    });
    const stop = new AbortController();
    const reading = expander.read('f', P, stop.signal);
    stop.abort(new Error('zz-停下'));
    gate.resolve();
    await expect(reading).rejects.toThrow('zz-停下');
    expect(await mem.listMetadata(NS)).toEqual([]);
  });
});

describe('清空收到过的转发', () => {
  it('返回删除的条数，之后读不到；其它命名空间不动', async () => {
    const { mem } = await inMemory();
    await seed(mem);
    const expander = expanderOn(mem);
    expect(await expander.clearAll()).toBe(2);
    expect(await mem.listMetadata(NS)).toEqual([]);
    expect(await mem.getMetadata('user:profile', 'onebot:u1')).toEqual({ facts: [] });
  });

  it('清空之前开始展开的，清空之后才取回：不写回来', async () => {
    const { mem } = await inMemory();
    const started = deferred();
    const gate = deferred();
    const expander = expanderOn(mem, {
      fetch: async () => {
        started.resolve();
        await gate.promise;
        return { messages: [node('清理前')] };
      },
    });
    const reading = expander.expandForwards(null, forward('f'), P, noForwardMedia);
    await started.promise;
    await expander.clearAll();
    gate.resolve();
    await reading;
    expect(await mem.listMetadata(NS)).toEqual([]);
  });
});

describe('plugin-adapter-onebot: 参与 memory:clear', () => {
  /** 两个实例共用一个 memory；不配连接，只验证清理中间件 */
  async function world() {
    const { app, mem } = await inMemory();
    const host = app.bind({ provide, hooks });
    host.provide.use(storage, {} as never);
    host.provide.use(processService, {} as never);
    await registerNetwork(app);
    await app.plugins.register(onebot, { connections: [] });
    await app.plugins.register(onebot, { connections: [] }, `${onebot.name}:b`);
    for (const id of [onebot.name, `${onebot.name}:b`]) expect(app.plugins.getPlugin(id)?.state, id).toBe('active');
    /** 先存入 ids 这几条转发原文再清；回显按 language 渲染 */
    async function clear(scope: 'session' | 'all', types?: string[], { ids = ['F1', 'F2'], language = 'zh-CN' } = {}) {
      await seed(mem, ids);
      const data: HookContextMap['memory:clear'] = { scope, types, sessionId: 'onebot:1:group:2', results: [] };
      await host.hooks.use.run('memory:clear', data, async () => {});
      return data.results
        .filter(r => r.source === 'onebot-forward')
        .map(r => ({ ...r, message: renderIn(r.message, language) }));
    }
    return { mem, clear };
  }

  it('全局且类型为空或含 context：两个实例都清，回显只有一条', async () => {
    for (const types of [undefined, ['context'], ['vector', 'context']]) {
      const { mem, clear } = await world();
      const list = vi.spyOn(mem, 'listMetadata');
      expect(await clear('all', types), JSON.stringify(types)).toEqual([
        { source: 'onebot-forward', success: true, message: '合并转发原文已清空（2 条）' },
      ]);
      expect(
        list.mock.calls.filter(([ns]) => ns === NS),
        '每个实例各清一次',
      ).toHaveLength(2);
      expect(await mem.listMetadata(NS)).toEqual([]);
      expect(await mem.getMetadata('user:profile', 'onebot:u1')).toEqual({ facts: [] });
    }
  });

  it('前一实例失败、后一实例成功：回显改写为成功', async () => {
    const { mem, clear } = await world();
    vi.spyOn(mem, 'commitMetadata').mockRejectedValueOnce(new Error('瞬时故障'));
    expect(await clear('all')).toEqual([
      { source: 'onebot-forward', success: true, message: '合并转发原文已清空（2 条）' },
    ]);
    expect(await mem.listMetadata(NS)).toEqual([]);
  });

  it('两个实例都失败：回显一条失败', async () => {
    const { mem, clear } = await world();
    vi.spyOn(mem, 'commitMetadata').mockRejectedValue(new Error('后端故障'));
    expect(await clear('all')).toEqual([
      { source: 'onebot-forward', success: false, message: '合并转发原文清空失败：后端故障' },
    ]);
  });

  it('回显按读者的语言：清空 1 条、2 条与清空失败', async () => {
    const { mem, clear } = await world();
    const lines: unknown[] = [];
    for (const ids of [['F1'], ['F1', 'F2']]) {
      lines.push(...(await clear('all', undefined, { ids, language: 'en' })).map(r => r.message));
    }
    vi.spyOn(mem, 'commitMetadata').mockRejectedValue(new Error('后端故障'));
    lines.push(...(await clear('all', undefined, { language: 'en' })).map(r => r.message));
    expect(lines).toEqual([
      'Cleared the original text of merged forwards (1 entry)',
      'Cleared the original text of merged forwards (2 entries)',
      'Failed to clear the original text of merged forwards: 后端故障',
    ]);
  });

  it('会话级或不含 context 的类型：不动转发原文', async () => {
    const cases: Array<{ scope: 'session' | 'all'; types?: string[] }> = [
      { scope: 'session' },
      { scope: 'session', types: ['context'] },
      { scope: 'all', types: ['image'] },
    ];
    for (const c of cases) {
      const { mem, clear } = await world();
      expect(await clear(c.scope, c.types), JSON.stringify(c)).toEqual([]);
      expect((await mem.listMetadata(NS)).map(e => e.key).sort(), JSON.stringify(c)).toEqual(['F1', 'F2']);
    }
  });
});
