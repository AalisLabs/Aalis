import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HookContextMap } from '../../packages/api-hooks/src/index.js';
import { compression, type MemoryService } from '../../packages/api-memory/src/index.js';
import type { App, Logger } from '../../packages/core/src/index.js';
import { endTurn, fakeSummaryLLM, setupSummary } from '../fixtures/memory-summary.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 会话摘要停用时，开始关的那一刻在途的压缩不再落定：清空对话的钩子这时已撤回，之后的清空它看不见，压成的摘要可能是已清空
// 的对话。还没写摘要的不写；已写了、还没归档的走「没压成」那条路回滚。清理等这些压缩落定之后才记卸载，停用落定之后不再有
// 写入。
// ════════════════════════════════════════════════════════════

const ID = '@aalis/plugin-memory-summary';

const apps: App[] = [];
/** 用例里卡着压缩的闸：断言没过时也先放开，停机才等得到压缩落定 */
const gates: Array<() => void> = [];
afterEach(async () => {
  for (const release of gates.splice(0)) release();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

async function seed(memory: MemoryService): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await memory.saveMessage('s', { role: i % 2 === 0 ? 'user' : 'assistant', content: `第 ${i} 条消息` });
  }
}

describe('会话摘要停用时在途的压缩不再落定', () => {
  it('后台压缩的摘要模型调用途中停用，模型在信号断开时照常回来：不写摘要、不归档，停用落定之后不再有写入', async () => {
    const llm = fakeSummaryLLM({
      reply: request =>
        new Promise<string>(resolve =>
          request.signal?.addEventListener('abort', () => resolve('SUMMARY-TEXT'), { once: true }),
        ),
    });
    const { app, host, memory } = await setupSummary({}, llm.model);
    apps.push(app);
    await seed(memory);
    const statuses: string[] = [];
    host.events.use.on('session:compressing', info => void statuses.push(info.status));
    const writes: string[] = [];
    const save = memory.saveMetadata.bind(memory);
    vi.spyOn(memory as MemoryService, 'saveMetadata').mockImplementation(async (namespace, key, doc) => {
      if (namespace === 'summary') writes.push(key);
      await save(namespace, key, doc);
    });
    await endTurn(host, 's', { used: 990, compressible: 900 });
    await vi.waitFor(() => expect(llm.requests).toHaveLength(1));

    await app.plugins.disable(ID);
    await new Promise(resolve => setImmediate(resolve));

    expect(llm.requests[0].signal?.aborted).toBe(true);
    expect(statuses).toEqual(['start', 'error']);
    expect(writes).toEqual([]);
    expect(await memory.getMetadata('summary', 's')).toBeUndefined();
    expect((await memory.getHistory('s', Infinity)).map(m => m.content)).toEqual(
      [0, 1, 2, 3, 4, 5].map(i => `第 ${i} 条消息`),
    );
  });

  it('摘要已写、重读了历史、还没归档时停用，这时对话被清空：回滚已写的摘要，清理等压缩落定之后才记卸载', async () => {
    const infos: string[] = [];
    const logger = {
      debug() {},
      info: (...args: unknown[]) => void infos.push(args.map(String).join(' ')),
      warn() {},
      error() {},
      child: () => logger,
    } as unknown as Logger;
    const { app, host, memory } = await setupSummary({}, fakeSummaryLLM().model, logger);
    apps.push(app);
    await seed(memory);
    // 第二次读历史是落定时的重读：读完卡在闸上，之后的清空它看不见
    const reread = deferred<void>();
    const gate = deferred<void>();
    gates.push(() => gate.resolve());
    let reads = 0;
    const read = memory.getHistory.bind(memory);
    vi.spyOn(memory as MemoryService, 'getHistory').mockImplementation(async (sessionId, limit) => {
      const history = await read(sessionId, limit);
      if (++reads === 2) {
        reread.resolve();
        await gate.promise;
      }
      return history;
    });
    await endTurn(host, 's', { used: 990, compressible: 900 });
    await reread.promise;
    expect(await memory.getMetadata('summary', 's')).toEqual(expect.objectContaining({ summary: 'SUMMARY-TEXT' }));

    const disabled = app.plugins.disable(ID);
    // 压缩服务撤回即已开始关：清空对话的钩子也已撤回
    await vi.waitFor(() => expect(host.services.use.get(compression)).toBeUndefined());
    const clear: HookContextMap['memory:clear'] = { scope: 'session', sessionId: 's', results: [] };
    await host.hooks.use.run('memory:clear', clear, () => memory.clearSession('s'));
    await new Promise(resolve => setImmediate(resolve));
    expect(infos).not.toContain('会话摘要插件已卸载');

    gate.resolve();
    await disabled;
    expect(await memory.getMetadata('summary', 's')).toBeUndefined();
    expect(await memory.getHistory('s', Infinity)).toEqual([]);
    expect(infos).toContain('会话摘要插件已卸载');
  });
});
