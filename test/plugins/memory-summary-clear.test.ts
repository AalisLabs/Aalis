import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HookContextMap } from '../../packages/api-hooks/src/index.js';
import { LLMCapabilities, type LLMModel } from '../../packages/api-llm/src/index.js';
import { memory as memoryService } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { hanging } from '../fixtures/clearing.js';
import { use } from '../fixtures/hubs.js';
import { endTurn, fakeSummaryLLM, setupSummary } from '../fixtures/memory-summary.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { deferred } from '../helpers/deferred.js';
import { holdStep } from '../helpers/hold-step.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 摘要是归档消息的压缩：清消息历史（context）时一并清掉，否则每轮仍注入「之前对话的摘要」，
// 下次压缩还会把它并进新摘要，被清掉的对话要旨一直延续下去。summary 仍可单独选。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

const contextCleared = { source: 'memory', type: 'context', success: true, message: '历史已清空' };

async function world() {
  const env = await setupSummary();
  apps.push(env.app);
  for (const s of ['s1', 's2']) await env.memory.saveMetadata('summary', s, { summary: `${s} 的摘要` });
  async function clear(scope: 'session' | 'all', types?: string[]) {
    const data: HookContextMap['memory:clear'] = { scope, types, sessionId: 's1', results: [] };
    await env.host.hooks.use.run('memory:clear', data, async () => {
      if (!types || types.includes('context')) data.results.push(contextCleared);
    });
    return data.results.filter(row => row.type === 'summary');
  }
  const has = async (s: string) => (await env.memory.getMetadata('summary', s)) !== undefined;
  return { clear, has, memory: env.memory };
}

it('清理没有在途任务的会话不会留下会话编号', async () => {
  const env = await setupSummary();
  apps.push(env.app);
  const spy = vi.spyOn(Map.prototype, 'set');
  for (let i = 0; i < 12; i++)
    await env.host.hooks.use.run('memory:clear', {
      scope: 'session',
      sessionId: `idle-${i}`,
      types: ['summary'],
      results: [],
    });
  const maps = new Set(spy.mock.contexts);
  spy.mockRestore();
  for (const map of maps) if (map instanceof Map) expect(map.has('idle-0')).toBe(false);
});
describe('plugin-memory-summary: 摘要随 context 清理', () => {
  it('会话级：context、summary 与不带类型都删本会话的摘要，其它会话不动', async () => {
    for (const types of [['context'], ['summary'], undefined]) {
      const { clear, has } = await world();
      const results = await clear('session', types);
      expect(toSource(results), JSON.stringify(types)).toEqual([
        { source: 'summary', type: 'summary', success: true, message: '当前会话摘要已清空' },
      ]);
      expect(await has('s1'), JSON.stringify(types)).toBe(false);
      expect(await has('s2'), JSON.stringify(types)).toBe(true);
    }
  });

  it.each([
    { types: ['context'], failed: true, explicit: false },
    { types: undefined, failed: false, explicit: false },
    { types: ['context', 'summary'], failed: true, explicit: true },
  ])('历史未清成时只清显式指定的摘要，类型 $types', async ({ types, failed, explicit }) => {
    const { app, host, memory } = await setupSummary();
    apps.push(app);
    await memory.saveMessage('s', { role: 'user', content: '尚未归档' });
    await memory.saveMetadata('summary', 's', { summary: '仍有效' });
    const results: HookContextMap['memory:clear']['results'] = [];
    await host.hooks.use.run('memory:clear', { scope: 'session', sessionId: 's', types, results }, async () => {
      if (failed) results.push({ source: 'memory', type: 'context', success: false, message: '清理失败' });
    });
    expect(await memory.countHistory('s')).toBe(1);
    expect(await memory.getMetadata('summary', 's')).toEqual(explicit ? undefined : { summary: '仍有效' });
    expect(results.filter(row => row.type === 'summary').map(row => row.success)).toEqual(explicit ? [true] : []);
  });

  it('删会话：消息历史清成了，它的摘要随之清掉，别的会话的留着；没清成时摘要留着', async () => {
    const { app, memory } = await setupSummary();
    apps.push(app);
    await use(app, sessionManagerPlugin);
    const sessions = app.bind({ sessionManager }).sessionManager.use;
    const create = async () => {
      const { id } = await sessions.createSession();
      await memory.saveMessage(id, { role: 'user', content: '说过的话' });
      await memory.saveMetadata('summary', id, { summary: `${id} 的摘要` });
      return id;
    };
    const [gone, kept, failed] = [await create(), await create(), await create()];
    await sessions.deleteSession(gone);
    expect(await memory.getFullHistory(gone)).toEqual([]);
    expect(await memory.getMetadata('summary', gone)).toBeUndefined();
    expect(await memory.getMetadata('summary', kept)).toEqual({ summary: `${kept} 的摘要` });

    vi.spyOn(memory, 'clearSession').mockRejectedValueOnce(new Error('存储不可写'));
    await expect(sessions.deleteSession(failed)).rejects.toThrow('存储不可写');
    expect(await memory.countHistory(failed)).toBe(1);
    expect(await memory.getMetadata('summary', failed)).toEqual({ summary: `${failed} 的摘要` });
  });

  it('删会话途中换了记忆后端：新后端里同名会话的摘要留着', async () => {
    const { app, host } = await setupSummary();
    apps.push(app);
    await use(app, sessionManagerPlugin);
    const sessions = app.bind({ sessionManager }).sessionManager.use;
    await sessions.ensureSession('s');
    const next = fakeMemory({ s: { id: 's', children: [], status: 'waiting', createdAt: 1, updatedAt: 1 } });
    const deleteMetadata = (namespace: string, key: string) => next.commitMetadata([{ op: 'del', namespace, key }]);
    await next.commitMetadata([{ op: 'put', namespace: 'summary', key: 's', data: { summary: '仍有效' } }]);
    const hold = hanging('session:deleted');
    await hold.install(app);
    const deleting = sessions.deleteSession('s');
    await hold.entered;
    host.provide.use(memoryService, { ...next, deleteMetadata } as never, { priority: 1000, entryId: 'next' });
    await pluginsSettled(app);
    hold.release();
    await deleting;
    expect(await next.listMetadata('summary')).toEqual([{ key: 's', data: { summary: '仍有效' } }]);
  });

  it('单独清理摘要时，活跃消息与归档消息都保留', async () => {
    const { clear, has, memory } = await world();
    await memory.saveMessage('s1', { role: 'user', content: '归档', timestamp: 1 });
    await memory.saveMessage('s1', { role: 'user', content: '活跃', timestamp: 2 });
    await memory.archiveSpan('s1', { count: 1, keep: [] });
    await clear('session', ['summary']);
    expect(await has('s1')).toBe(false);
    expect((await memory.getHistory('s1')).map(m => m.content)).toEqual(['活跃']);
    expect((await memory.getFullHistory('s1')).map(m => m.content)).toEqual(['归档', '活跃']);
  });

  it('全局：context 删全部摘要', async () => {
    const { clear, has } = await world();
    expect(toSource(await clear('all', ['context']))).toEqual([
      { source: 'summary', type: 'summary', success: true, message: '所有会话摘要已清空' },
    ]);
    expect(await has('s1')).toBe(false);
    expect(await has('s2')).toBe(false);
  });

  it('其它类型不动摘要', async () => {
    const { clear, has } = await world();
    expect(await clear('all', ['vector', 'image'])).toEqual([]);
    expect(await has('s1')).toBe(true);
    expect(await has('s2')).toBe(true);
  });
});

// 摘要在后台跑：模型返回前用户发了 /clear（或删除会话），在途结果不能写回，否则被清掉的对话又以摘要注入提示词。
describe('plugin-memory-summary: 清理与在途摘要', () => {
  /** 摘要模型挂在闸门上，放行前可以插入一次清理 */
  function gatedModel() {
    const { promise: gate, resolve: release } = deferred();
    const state = { calls: 0 };
    const model = {
      id: 'gated',
      providerId: 'gated',
      contextLength: 8192,
      capabilities: [LLMCapabilities.Chat],
      async chat() {
        state.calls++;
        await gate;
        return { content: 'STALE-SUMMARY' };
      },
    } as unknown as LLMModel;
    return { model, state, release };
  }

  /** holdWrite 给出时，summary 命名空间的写入先兑现 writing、再等 holdWrite 放行（模拟晚到的数据库往返） */
  async function inFlight(start: 'turn' | 'compress', holdWrite?: Promise<void>) {
    const { model, state, release } = gatedModel();
    const env = await setupSummary({}, model);
    apps.push(env.app);
    const { promise: writing, resolve: writeStarted } = deferred();
    if (holdWrite) {
      const save = env.memory.saveMetadata.bind(env.memory);
      env.memory.saveMetadata = async (namespace, key, data) => {
        if (namespace === 'summary') {
          writeStarted();
          await holdWrite;
        }
        return save(namespace, key, data);
      };
    }
    for (let i = 0; i < 35; i++)
      await env.memory.saveMessage('s1', { role: i % 2 === 0 ? 'user' : 'assistant', content: `第 ${i} 条` });
    const statuses: string[] = [];
    env.host.events.use.on('session:step', info => void statuses.push(info.status));
    // 压缩一直等到模型返回才落定，不能在放行前 await
    const started =
      start === 'turn'
        ? endTurn(env.host, 's1', { used: 900, compressible: 500 })
        : env.compression.compress('s1', { reason: 'manual' }).then(
            () => 'done',
            (err: Error) => err.message,
          );
    await expect.poll(() => state.calls).toBe(1);
    const clear = async (scope: 'session' | 'all', sessionId: string) => {
      const data: HookContextMap['memory:clear'] = { scope, sessionId, results: [] };
      await env.host.hooks.use.run('memory:clear', data, async () => {
        data.results.push(contextCleared);
      });
    };
    const finish = async () => {
      release();
      const outcome = await started;
      await new Promise<void>(r => setTimeout(r, 50));
      return {
        summary: await env.memory.getMetadata('summary', 's1'),
        remaining: (await env.memory.getHistory('s1', 1000)).length,
        statuses,
        outcome,
      };
    };
    return { clear, finish, release, writing, state, host: env.host };
  }

  it.each([
    ['会话级清理', 'session'],
    ['全局清理', 'all'],
  ] as const)('%s发生在模型返回前：丢弃在途摘要，不写摘要、不归档', async (_label, scope) => {
    const { clear, finish } = await inFlight('turn');
    await clear(scope, 's1');
    const { summary, remaining } = await finish();
    expect(summary).toBeUndefined();
    expect(remaining).toBe(35);
  });

  it('清的是别的会话：本会话的摘要照常写入，活跃历史只剩分隔标记', async () => {
    const { clear, finish } = await inFlight('turn');
    await clear('session', 's2');
    const { summary, remaining } = await finish();
    expect(summary).toMatchObject({ summary: 'STALE-SUMMARY' });
    expect(remaining).toBe(1);
  });

  it('后台压缩途中清理：作废不记失败，清理之后到线照常压缩', async () => {
    const { clear, finish, state, host } = await inFlight('turn');
    await clear('session', 's1');
    await finish();
    await endTurn(host, 's1', { used: 900, compressible: 500 });
    await expect.poll(() => state.calls).toBe(2);
  });

  it('手动压缩途中清理：同样丢弃，前端收到 error 而不是 done，压缩以会话被清空拒绝', async () => {
    const { clear, finish } = await inFlight('compress');
    await clear('session', 's1');
    const { summary, remaining, statuses, outcome } = await finish();
    expect(summary).toBeUndefined();
    expect(remaining).toBe(35);
    expect(statuses).toEqual(['start', 'error']);
    expect(outcome).toBe('压缩期间会话被清空或回滚');
  });

  // 写入正在往返、尚未核对时开始清理：mongodb 上写入与清理的删除走不同连接，先发出的写入可能晚于删除落地。
  // /clear all 可以从任意会话发起（带的是发起者所在的会话），全局清理从别的会话发起，要等全部会话的落库
  it.each([
    ['会话级清理', 'session', 's1'],
    ['从别的会话发起的全局清理', 'all', 's-other'],
  ] as const)('%s发生在摘要写入往返途中：清理等这次落库完成再删，摘要不留下', async (_label, scope, from) => {
    const write = deferred();
    const { clear, finish, release, writing } = await inFlight('turn', write.promise);
    release();
    await writing;
    const clearing = clear(scope, from);
    await new Promise<void>(r => setTimeout(r, 10));
    write.resolve();
    await clearing;
    const { summary } = await finish();
    expect(summary).toBeUndefined();
  });
});

describe('清理历史前等待在途读写，清理期间拒绝新压缩', () => {
  async function prepare(model?: LLMModel) {
    const { app, host, memory, compression } = await setupSummary({}, model);
    apps.push(app);
    await memory.saveMetadata('summary', 's', { summary: '上一份摘要' });
    const compress = () => compression.compress('s', { reason: 'manual' });
    const clear = async (downstream: () => Promise<void>) => {
      const results: HookContextMap['memory:clear']['results'] = [];
      await host.hooks.use.run(
        'memory:clear',
        { scope: 'session', types: ['context'], sessionId: 's', results },
        async () => {
          await downstream();
          results.push(contextCleared);
        },
      );
      expect(results).toContainEqual(expect.objectContaining({ type: 'summary', success: true }));
    };
    return { host, memory, compress, clear };
  }

  it.each(['下游清理', '枚举摘要键'])('全部清空在%s期间切换后端，只删除开始时选中的后端的摘要', async stage => {
    const first = await prepare();
    const second = await prepare();
    await first.memory.saveMetadata('summary', '甲', { summary: '甲' });
    await second.memory.saveMetadata('summary', '乙', { summary: '乙' });
    const switchMemory = () =>
      first.host.provide.use(memoryService, second.memory, { priority: 10, entryId: 'second' });
    if (stage === '枚举摘要键') {
      const list = first.memory.listMetadataKeys.bind(first.memory);
      vi.spyOn(first.memory, 'listMetadataKeys').mockImplementationOnce(async ns => {
        const keys = await list(ns);
        switchMemory();
        return keys;
      });
    }
    const results: HookContextMap['memory:clear']['results'] = [];
    await first.host.hooks.use.run('memory:clear', { scope: 'all', types: ['summary'], results }, async () => {
      if (stage === '下游清理') switchMemory();
    });
    expect(results).toMatchObject([{ type: 'summary', success: true }]);
    expect(await first.memory.listMetadataKeys('summary')).toEqual([]);
    expect((await second.memory.listMetadataKeys('summary')).toSorted()).toEqual(['s', '乙']);
  });

  it('模型交回答复后、压缩落定前清空会话，作废的任务不开始写摘要', async () => {
    const entered = deferred();
    const reply = deferred<{ content: string }>();
    const { memory, compress, clear } = await prepare({
      ...fakeSummaryLLM().model,
      chat() {
        entered.resolve();
        return reply.promise;
      },
    });
    await memory.saveMessage('s', { role: 'user', content: '正文' });
    const save = vi.spyOn(memory, 'saveMetadata');
    const work = expect(compress()).rejects.toThrow('压缩期间会话被清空或回滚');
    await entered.promise;
    reply.resolve({ content: '摘要' });
    await reply.promise;
    await clear(() => memory.clearSession('s'));
    await work;
    expect(save).not.toHaveBeenCalled();
    expect(await memory.getMetadata('summary', 's')).toBeUndefined();
  });

  it('写入期间切换记忆并清理摘要，原后端撤回本次写入，当前后端删掉摘要', async () => {
    const first = await prepare();
    const second = await prepare();
    await first.memory.saveMessage('s', { role: 'user', content: '原文' });
    const gate = holdStep();
    const save = first.memory.saveMetadata.bind(first.memory);
    vi.spyOn(first.memory, 'saveMetadata').mockImplementationOnce(async (...args) => {
      await save(...args);
      await gate.wait();
    });
    const work = expect(first.compress()).rejects.toThrow('清空');
    await gate.entered;
    first.host.provide.use(memoryService, second.memory, { priority: 10, entryId: 'second' });
    const clearing = first.host.hooks.use.run('memory:clear', {
      scope: 'session',
      sessionId: 's',
      types: ['summary'],
      results: [],
    });
    gate.release();
    await Promise.all([work, clearing]);
    expect(await first.memory.getMetadata('summary', 's')).toMatchObject({ summary: '上一份摘要' });
    expect(await second.memory.getMetadata('summary', 's')).toBeUndefined();
    expect((await first.memory.getHistory('s')).map(m => m.content)).toEqual(['原文']);
  });

  it('只有摘要没有消息时，下游清完历史后才删除已有摘要', async () => {
    const { memory, clear } = await prepare();
    const downstream = vi.fn(async () => {
      expect(await memory.countHistory('s')).toBe(0);
      expect(await memory.getMetadata('summary', 's')).toMatchObject({ summary: '上一份摘要' });
    });
    await clear(downstream);
    expect(downstream).toHaveBeenCalledOnce();
    expect(await memory.getMetadata('summary', 's')).toBeUndefined();
  });

  it('清历史期间拒绝新压缩，清理结束后照常压缩', async () => {
    const fake = fakeSummaryLLM();
    const { memory, compress, clear } = await prepare(fake.model);
    await memory.saveMessage('s', { role: 'user', content: '正文' });
    await clear(async () => {
      await expect(compress()).rejects.toThrow('清空');
      expect(fake.requests).toHaveLength(0);
      await memory.clearSession('s');
    });
    expect(await memory.getFullHistory('s')).toEqual([]);
    expect(await memory.getMetadata('summary', 's')).toBeUndefined();
    await memory.saveMessage('s', { role: 'user', content: '新消息' });
    await compress();
    expect(fake.text()).toContain('新消息');
  });

  it.each(['读快照', '写摘要'])('清理前开始%s，清理等本次读写收住，作废的快照不再提交', async phase => {
    const fake = fakeSummaryLLM();
    const { host, memory, compress, clear } = await prepare(fake.model);
    const statuses: string[] = [];
    host.events.use.on('session:step', step => void statuses.push(step.status));
    await memory.saveMessage('s', { role: 'user', content: '正文' });
    const gate = holdStep();
    if (phase === '读快照') {
      const read = memory.getHistory.bind(memory);
      vi.spyOn(memory, 'getHistory').mockImplementationOnce(async (...args) => {
        const snapshot = await read(...args);
        await gate.wait();
        return snapshot;
      });
    } else {
      const write = memory.saveMetadata.bind(memory);
      vi.spyOn(memory, 'saveMetadata').mockImplementationOnce(async (...args) => {
        await gate.wait();
        return write(...args);
      });
    }
    let downstream = false,
      finished = false;
    const work = compress();
    await gate.entered;
    const clearing = clear(async () => {
      downstream = true;
      expect(await memory.getMetadata('summary', 's')).toMatchObject({ summary: '上一份摘要' });
      await memory.clearSession('s');
    }).then(() => {
      finished = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    const beforeRelease = { downstream, finished };
    gate.release();
    await Promise.all([clearing, expect(work).rejects.toThrow('压缩期间会话被清空或回滚')]);
    expect(beforeRelease).toEqual({ downstream: false, finished: false });
    expect(statuses).toEqual(phase === '读快照' ? [] : ['start', 'error']);
    expect(fake.requests).toHaveLength(phase === '读快照' ? 0 : 1);
    expect(await memory.getFullHistory('s')).toEqual([]);
    expect(await memory.getMetadata('summary', 's')).toBeUndefined();
  });
});

it('报告压缩开始时清空历史，放行后不发摘要请求', async () => {
  const model = fakeSummaryLLM();
  const { app, host, memory, compression } = await setupSummary({}, model.model);
  apps.push(app);
  const gate = holdStep();
  host.events.use.on('session:step', async data => {
    if (data.status === 'start') await gate.wait();
  });
  await memory.saveMessage('s', { role: 'user', timestamp: 10, content: '已清空的正文' });
  const work = expect(compression.compress('s', { reason: 'manual' })).rejects.toThrow('清空');
  await gate.entered;
  await host.hooks.use.run(
    'memory:clear',
    { scope: 'session', types: ['context'], sessionId: 's', results: [] },
    async () => {
      await memory.clearSession('s');
    },
  );
  expect(await memory.countHistory('s')).toBe(0);
  gate.release();
  await work;
  expect(model.requests).toHaveLength(0);
});

it('全局清摘要枚举键期间拒绝新压缩，不写回摘要、不归档消息', async () => {
  const model = fakeSummaryLLM();
  const { app, host, memory, compression } = await setupSummary({}, model.model);
  apps.push(app);
  await memory.saveMetadata('summary', 's', { summary: '前文' });
  await memory.saveMessage('s', { role: 'user', timestamp: 10, content: '新消息' });
  const keys = memory.listMetadataKeys.bind(memory);
  const listing = holdStep();
  vi.spyOn(memory, 'listMetadataKeys').mockImplementationOnce(async ns => {
    const result = await keys(ns);
    await listing.wait();
    return result;
  });
  const clear = host.hooks.use.run('memory:clear', { scope: 'all', types: ['summary'], results: [] });
  await listing.entered;
  const due = { used: 900, compressible: 500 };
  try {
    await endTurn(host, 's', due);
    await expect(compression.compress('s', { reason: 'manual' })).rejects.toThrow('清空');
  } finally {
    listing.release();
    await clear;
  }
  expect(await memory.getMetadata('summary', 's')).toBeUndefined();
  expect(await memory.countHistory('s')).toBe(1);
  expect(model.requests).toHaveLength(0);
  await endTurn(host, 's', due);
  await new Promise(resolve => setImmediate(resolve));
  expect(await memory.countHistory('s')).toBe(0);
});

it('同一会话有重叠清理时只阻止该会话压缩，最后一次清理退出后解除', async () => {
  const { app, host, memory, compression } = await setupSummary();
  apps.push(app);
  for (const id of ['s', 'other']) await memory.saveMessage(id, { role: 'user', content: id });
  const clear = (next?: () => Promise<void>) =>
    host.hooks.use.run('memory:clear', { scope: 'session', sessionId: 's', results: [] }, next);
  const compress = (id: string) => compression.compress(id, { reason: 'manual' });
  await clear(async () => {
    await clear();
    await compress('other');
    await expect(compress('s')).rejects.toThrow('清空');
  });
  await compress('s');
  for (const id of ['s', 'other']) expect(await memory.countHistory(id)).toBe(0);
});

it('清理结束后不等作废的模型请求就能再压缩，迟到的任务不撤掉新任务', async () => {
  const old = deferred<string>();
  const fresh = deferred<string>();
  const model = fakeSummaryLLM({
    reply: (_, index) => (index === 0 ? old.promise : index === 1 ? fresh.promise : '第三次'),
  });
  const { app, host, memory, compression } = await setupSummary({}, model.model);
  apps.push(app);
  await memory.saveMessage('s', { role: 'user', content: '正文' });
  const compress = () => compression.compress('s', { reason: 'manual' });
  const stale = expect(compress()).rejects.toThrow('清空');
  await expect.poll(() => model.requests.length).toBe(1);
  await host.hooks.use.run('memory:clear', { scope: 'session', sessionId: 's', types: ['summary'], results: [] });
  const current = compress().catch((error: Error) => error.message);
  try {
    await new Promise(resolve => setImmediate(resolve));
    expect(model.requests).toHaveLength(2);
    old.resolve('');
    await stale;
    await expect(compress()).rejects.toThrow('正在压缩');
  } finally {
    old.resolve('作废');
    fresh.resolve('新摘要');
  }
  expect(await current).toBeUndefined();
  expect(await memory.getMetadata('summary', 's')).toMatchObject({ summary: '新摘要' });
});
