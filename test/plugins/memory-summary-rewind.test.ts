import { afterEach, describe, expect, it } from 'vitest';
import type { CheckpointState } from '../../packages/api-checkpoint/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import { fakeSummaryLLM, setupSummary } from '../fixtures/memory-summary.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 摘要作为会话状态（checkpoint:state）交给检查点：读出的是此刻的摘要记录；写回较早的一份时，那一份之后归档的原文恢复成活跃，
// 活跃历史与当时的一样。此刻的摘要不比要写回的新时什么都不动。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const S = 's';
async function world(reply: (index: number) => string | Promise<string> = index => `摘要 ${index + 1}`) {
  const llm = fakeSummaryLLM({ reply: (_request, index) => reply(index) });
  // 预算按比例放大：几条短消息也留得下
  const env = await setupSummary({ summaryBudgetRatio: 0.5 }, llm.model);
  apps.push(env.app);
  const collected = env.app.bind({ contributions }).contributions.use.collect('checkpoint:state');
  const { spec } = collected.find(({ key }) => key === '@aalis/plugin-memory-summary/summary') as {
    spec: CheckpointState;
  };
  let at = 0;
  return {
    ...env,
    llm,
    spec,
    async say(...texts: string[]) {
      for (const content of texts) await env.memory.saveMessage(S, { role: 'user', content, timestamp: ++at * 1000 });
    },
    compress: () => env.compression.compress(S, { reason: 'manual' }),
    read: async () => {
      const value = await spec.read(S);
      return value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as Record<string, unknown>);
    },
    /** 活跃的对话消息 */
    active: async () => (await env.memory.getHistory(S, Infinity)).filter(m => m.role === 'user').map(m => m.content),
    record: () => env.memory.getMetadata('summary', S),
  };
}

describe('写回较早的摘要', () => {
  it('那一份之后归档的原文恢复成活跃，留着的原文与当时的一样；摘要换回那一份', async () => {
    const { say, compress, read, active, record, spec } = await world(index =>
      index === 0 ? '摘要 1\n【保留原文】#2' : `摘要 ${index + 1}`,
    );
    await say('a', 'b', 'c');
    await compress();
    const before = await read();
    expect(before).toMatchObject({ summary: '摘要 1' });
    expect(await active()).toEqual(['b']);

    await say('d', 'e');
    await compress();
    await say('f');
    await compress();
    expect(await active()).toEqual([]);

    await spec.write(S, before);
    expect(await active()).toEqual(['b', 'd', 'e', 'f']);
    expect(await record()).toEqual(before);
  });

  it('那时还没有摘要的：全部恢复成活跃，摘要删掉', async () => {
    const { say, compress, read, active, record, spec } = await world();
    await say('a', 'b');
    expect(await read()).toBeUndefined();
    await compress();

    await spec.write(S, undefined);
    expect(await active()).toEqual(['a', 'b']);
    expect(await record()).toBeUndefined();
  });

  it('压缩途中到的一条与压过的最后一条同一毫秒：压完仍活跃，回滚到那一份之后也在', async () => {
    const env = await world(async index => {
      if (index === 0) await env.memory.saveMessage(S, { role: 'user', content: '途中', timestamp: 2000 });
      return `摘要 ${index + 1}`;
    });
    const { say, compress, read, active, spec } = env;
    await say('a', 'b');
    await compress();
    const before = await read();
    expect(await active()).toEqual(['途中']);
    await compress();

    await spec.write(S, before);
    expect(await active()).toContain('途中');
  });

  it('留着的原文先压、后面的一次装不下：下一份摘要仍算压到上一份那里，回滚到它时不把更早归档的放回来', async () => {
    const { say, compress, read, active, spec } = await world(index =>
      index === 0 ? '摘要 1\n【保留原文】#1' : `摘要 ${index + 1}`,
    );
    await say('a', 'b', 'c');
    await compress();
    expect(await active()).toEqual(['a']);
    const long = 'x'.repeat(5000);
    await say(long);
    await compress();
    expect(await active()).toEqual([long]);
    const second = await read();
    await compress();

    await spec.write(S, second);
    expect(await active()).toEqual([long]);
  });

  it('此刻的摘要就是那一份，或比它还早（之前回滚过）：什么都不动', async () => {
    const { say, compress, read, active, record, spec } = await world();
    await say('a');
    await compress();
    const first = await read();
    await say('b');
    await compress();
    const second = await read();

    await spec.write(S, second);
    expect([await record(), await active()]).toEqual([second, []]);
    await spec.write(S, first);
    await spec.write(S, second);
    expect([await record(), await active()]).toEqual([first, ['b']]);
    await spec.write(S, undefined);
    await spec.write(S, second);
    expect([await record(), await active()]).toEqual([undefined, ['a', 'b']]);
  });

  it('之后单独清掉了摘要的：恢复那一份之后归档的原文，清掉的摘要不放回来', async () => {
    const { say, compress, read, active, record, spec, memory } = await world();
    await say('a');
    await compress();
    const first = await read();
    await say('b');
    await compress();
    await memory.deleteMetadata('summary', S);

    await spec.write(S, first);
    expect([await record(), await active()]).toEqual([undefined, ['b']]);
    await spec.write(S, undefined);
    expect([await record(), await active()]).toEqual([undefined, ['a', 'b']]);
  });

  it('那一份没记下压到哪里的（之前的版本存下的）：报错，什么都不动', async () => {
    const { say, compress, active, record, spec, memory } = await world();
    await memory.saveMetadata('summary', S, { summary: '旧', updatedAt: '2001-01-01T00:00:00.000Z' });
    const old = await spec.read(S);
    await spec.write(S, old);
    expect(await record()).toEqual(old);
    await say('a');
    await compress();
    const now = await record();

    await expect(spec.write(S, old)).rejects.toThrow();
    expect([await record(), await active()]).toEqual([now, []]);
  });
});

it('记录里压到哪里或留着的各条损坏：读与写回都报错，不动原文', async () => {
  const { spec, memory } = await world();
  for (const broken of [{ through: 1 }, { through: '1', kept: [] }]) {
    await memory.saveMetadata('summary', S, { summary: '坏', updatedAt: '2001-01-01T00:00:00.000Z', ...broken });
    await expect(spec.read(S)).rejects.toThrow('会话摘要或判定记录损坏');
    await expect(spec.write(S, undefined)).rejects.toThrow('会话摘要或判定记录损坏');
  }
});

describe('与在途的压缩', () => {
  it('写回时中止在途的压缩：它的摘要不落定', async () => {
    const { promise: gate, resolve: release } = deferred();
    const { say, compress, active, record, spec, llm } = await world(async () => {
      await gate;
      return '晚到的摘要';
    });
    await say('a', 'b');
    const compressing = compress().then(
      () => 'done',
      () => 'failed',
    );
    await expect.poll(() => llm.requests.length).toBe(1);

    await spec.write(S, undefined);
    release();
    expect(await compressing).toBe('failed');
    expect([await record(), await active()]).toEqual([undefined, ['a', 'b']]);
  });

  it('读的时候压缩正在落定：等它落定，读到落定之后的摘要；没落成的读到原来的', async () => {
    const { say, compress, read, spec, memory } = await world();
    await say('a');
    const { promise: held, resolve: release } = deferred();
    const { promise: archiving, resolve: started } = deferred();
    const archive = memory.archiveSpan.bind(memory);
    memory.archiveSpan = async (...args) => {
      started();
      await held;
      if (args[1].count === 1) throw new Error('归档失败');
      return archive(...args);
    };
    const first = compress().catch(() => {});
    await archiving;
    const reading = read();
    release();
    expect(await reading).toBeUndefined();
    await first;

    await say('b');
    await compress();
    expect(await spec.read(S)).toMatchObject({ summary: '摘要 2' });
  });
});
