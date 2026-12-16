import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HookContextMap } from '../../packages/api-hooks/src/index.js';
import { LLMCapabilities, type LLMModel } from '../../packages/api-llm/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { endTurn, fakeSummaryLLM, setupSummary } from '../fixtures/memory-summary.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 摘要是归档消息的压缩：清消息历史（context）时一并清掉，否则每轮仍注入「之前对话的摘要」，
// 下次压缩还会把它并进新摘要，被清掉的对话要旨一直延续下去。summary 仍可单独选。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

async function world() {
  const env = await setupSummary();
  apps.push(env.app);
  for (const s of ['s1', 's2']) await env.memory.saveMetadata('summary', s, { summary: `${s} 的摘要` });
  async function clear(scope: 'session' | 'all', types?: string[]) {
    const data: HookContextMap['memory:clear'] = { scope, types, sessionId: 's1', results: [] };
    await env.host.hooks.use.run('memory:clear', data, async () => {});
    return data.results;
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
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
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
    let writeStarted!: () => void;
    const writing = new Promise<void>(r => (writeStarted = r));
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
      await env.host.hooks.use.run('memory:clear', data, async () => {});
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
    expect(outcome).toBe('压缩期间会话被清空');
  });

  // 已过比对、写入正在往返时开始清理：mongodb 上写入与清理的删除走不同连接，先发出的写入可能晚于删除落地。
  // /clear all 可以从任意会话发起（带的是发起者所在的会话），全局清理从别的会话发起，要等全部会话的落库
  it.each([
    ['会话级清理', 'session', 's1'],
    ['从别的会话发起的全局清理', 'all', 's-other'],
  ] as const)('%s发生在摘要写入往返途中：清理等这次落库完成再删，摘要不留下', async (_label, scope, from) => {
    let releaseWrite!: () => void;
    const { clear, finish, release, writing } = await inFlight('turn', new Promise<void>(r => (releaseWrite = r)));
    release();
    await writing;
    const clearing = clear(scope, from);
    await new Promise<void>(r => setTimeout(r, 10));
    releaseWrite();
    await clearing;
    const { summary } = await finish();
    expect(summary).toBeUndefined();
  });
});

describe('清理历史前后都收住在途压缩', () => {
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
        downstream,
      );
      expect(results).toContainEqual(expect.objectContaining({ type: 'summary', success: true }));
    };
    return { memory, compress, clear };
  }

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

  it('清理期间新启动并先完成的压缩，清理返回后不留下任何摘要或消息', async () => {
    const { memory, compress, clear } = await prepare();
    await memory.saveMessage('s', { role: 'user', content: '正文' });
    await clear(async () => {
      await compress();
      await memory.clearSession('s');
    });
    expect(await memory.getFullHistory('s')).toEqual([]);
    expect(await memory.getMetadata('summary', 's')).toBeUndefined();
  });

  it.each(['清理前', '清理中'])('%s启动的压缩在清理结束后返回，不能写入或回滚出上一份摘要', async when => {
    const gate = deferred();
    const fake = fakeSummaryLLM({
      reply: async () => {
        await gate.promise;
        return '新摘要';
      },
    });
    const { memory, compress, clear } = await prepare(fake.model);
    await memory.saveMessage('s', { role: 'user', content: '正文' });
    const save = vi.spyOn(memory, 'saveMetadata');
    let work: Promise<void> | undefined;
    const start = async () => {
      work = compress();
      await expect.poll(() => fake.requests.length).toBe(1);
    };
    if (when === '清理前') await start();
    try {
      await clear(async () => {
        if (when === '清理中') await start();
        await memory.clearSession('s');
      });
    } finally {
      gate.resolve();
    }
    await expect(work).rejects.toThrow('压缩期间会话被清空');
    expect(save).not.toHaveBeenCalled();
    expect(await memory.getMetadata('summary', 's')).toBeUndefined();
  });

  it.each([
    ['清理前', '读快照'],
    ['清理中', '读快照'],
    ['清理前', '写摘要'],
    ['清理中', '写摘要'],
  ])('%s开始%s，清理等本次读写收住，作废的快照不再提交', async (when, phase) => {
    const fake = fakeSummaryLLM();
    const { memory, compress, clear } = await prepare(fake.model);
    await memory.saveMessage('s', { role: 'user', content: '正文' });
    const gate = deferred(),
      entered = deferred();
    const pause = async () => {
      entered.resolve();
      await gate.promise;
    };
    const write = memory.saveMetadata.bind(memory);
    const saves = vi.spyOn(memory, 'saveMetadata');
    if (phase === '读快照') {
      const read = memory.getHistory.bind(memory);
      vi.spyOn(memory, 'getHistory').mockImplementationOnce(async (...args) => {
        const snapshot = await read(...args);
        await pause();
        return snapshot;
      });
    } else {
      saves.mockImplementationOnce(async (...args) => {
        await pause();
        return write(...args);
      });
    }
    let work: Promise<void> | undefined;
    let downstream = false,
      finished = false;
    if (when === '清理前') {
      work = compress();
      await entered.promise;
    }
    const clearing = clear(async () => {
      downstream = true;
      if (when === '清理中') work = compress();
      await entered.promise;
      await memory.clearSession('s');
    }).then(() => {
      finished = true;
    });
    await entered.promise;
    await new Promise(resolve => setImmediate(resolve));
    const beforeRelease = { downstream, finished };
    gate.resolve();
    await Promise.all([clearing, expect(work).rejects.toThrow('压缩期间会话被清空')]);
    expect(beforeRelease).toEqual({ downstream: when === '清理中', finished: false });
    expect(saves).toHaveBeenCalledTimes(phase === '读快照' ? 0 : 1);
    expect(fake.requests).toHaveLength(phase === '读快照' ? 0 : 1);
    expect(await memory.getFullHistory('s')).toEqual([]);
    expect(await memory.getMetadata('summary', 's')).toBeUndefined();
  });
});
