import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CheckpointState } from '../../packages/api-checkpoint/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { TransientError } from '../../packages/api-llm/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type App, definePlugin, provide } from '../../packages/core/src/index.js';
import memorySummary from '../../packages/plugin-memory-summary/src/index.js';
import { endTurn, fakeSummaryLLM, seed, setupSummary, startTurn } from '../fixtures/memory-summary.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 闲时压缩（compressWhenIdle 开关、idleSeconds 静置多久、idleCompressAt 到压缩线的多少）：没到压缩线的一轮结束后，过这么久没有新的
// 一轮、历史也没变过，就在后台压一次。夹具里窗口与裁剪预算都是 1000：压缩线 800，缺省用量到 400、其中可压的够 200 才压。
// ════════════════════════════════════════════════════════════

const MINUTE = 60_000;
const QUIET = { used: 400, compressible: 200 };

const apps: App[] = [];
beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(config: Record<string, unknown> = { compressWhenIdle: true }, reply?: () => string) {
  const llm = fakeSummaryLLM({ reply });
  const env = await setupSummary(config, llm.model);
  apps.push(env.app);
  await seed(env.memory, 6);
  const wait = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  };
  return { ...env, wait, compressions: () => llm.requests.length };
}

it('一轮结束后安静满设的时间压一次，之后不再压；说过话的从那一轮结束重新算', async () => {
  const { host, memory, wait, compressions } = await setup();
  await endTurn(host, 's', QUIET);
  await wait(3 * MINUTE);
  await endTurn(host, 's', QUIET);
  await wait(4 * MINUTE - 1);
  expect(compressions()).toBe(0);
  await wait(1);
  expect(compressions()).toBe(1);
  expect(await memory.getMetadata('summary', 's')).toMatchObject({ summary: 'SUMMARY-TEXT' });
  await wait(60 * MINUTE);
  expect(compressions()).toBe(1);
});

it('到点时下一轮还没答完：不压', async () => {
  const { host, wait, compressions } = await setup();
  await endTurn(host, 's', QUIET);
  const turn = startTurn(host, 's', { outcome: 'aborted' });
  await wait(10 * MINUTE);
  expect(compressions()).toBe(0);
  await turn.end();
});

it('到点时正在手动压：跳过，不算没压成一次，手动的没压成之后下一轮到线照常压', async () => {
  const gate = deferred();
  let first = true;
  const llm = fakeSummaryLLM({
    reply: async () => {
      if (!first) return '新的';
      first = false;
      await gate.promise;
      throw new TransientError({ i18n: 'test', key: 'k', source: '限速' });
    },
  });
  const { host, memory, compression, app } = await setupSummary({ compressWhenIdle: true }, llm.model);
  apps.push(app);
  await seed(memory, 6);
  await endTurn(host, 's', QUIET);
  const manual = compression.compress('s', { reason: 'manual' }).catch(() => 'failed');
  await vi.waitFor(() => expect(llm.requests).toHaveLength(1));
  await vi.advanceTimersByTimeAsync(4 * MINUTE);
  gate.resolve();
  expect(await manual).toBe('failed');
  await endTurn(host, 's', { used: 900, compressible: 500 });
  await vi.waitFor(async () => expect(await memory.getMetadata('summary', 's')).toMatchObject({ summary: '新的' }));
});

it('静置多久与到压缩线的多少照设的来', async () => {
  const { host, wait, compressions } = await setup({ compressWhenIdle: true, idleSeconds: 90, idleCompressAt: 0.75 });
  await endTurn(host, 's', { used: 599, compressible: 599 });
  await wait(10 * MINUTE);
  await endTurn(host, 's', { used: 700, compressible: 299 });
  await wait(10 * MINUTE);
  await endTurn(host, 's', { used: 600, compressible: 300 });
  await wait(90_000 - 1);
  expect(compressions()).toBe(0);
  await wait(1);
  expect(compressions()).toBe(1);
});

it.each([
  ['没开', { idleSeconds: 60 }, QUIET, 'replied'],
  ['用量不到压缩线的一半', { compressWhenIdle: true }, { used: 399, compressible: 399 }, 'replied'],
  ['用量够了、大半压不掉', { compressWhenIdle: true }, { used: 700, compressible: 199 }, 'replied'],
  ['被停下的一轮', { compressWhenIdle: true }, QUIET, 'aborted'],
] as const)('%s：不压', async (_name, config, amounts, outcome) => {
  const { host, wait, compressions } = await setup(config);
  await endTurn(host, 's', amounts, { outcome });
  await wait(10 * MINUTE);
  expect(compressions()).toBe(0);
});

it('自动压缩线设成 0（不按用量压）的照样按闲时压，线取裁剪预算', async () => {
  const { host, wait, compressions } = await setup({ compressAt: 0, compressWhenIdle: true });
  await endTurn(host, 's', { used: 499, compressible: 499 });
  await wait(10 * MINUTE);
  expect(compressions()).toBe(0);
  await endTurn(host, 's', { used: 500, compressible: 250 });
  await wait(4 * MINUTE);
  expect(compressions()).toBe(1);
});

it.each([
  [
    '压过了',
    1,
    async ({ compression }: Awaited<ReturnType<typeof setup>>) => compression.compress('s', { reason: 'manual' }),
  ],
  [
    '清空了',
    0,
    async ({ host }: Awaited<ReturnType<typeof setup>>) =>
      host.hooks.use.run('memory:clear', { scope: 'session', sessionId: 's', results: [] }),
  ],
  [
    '回滚了',
    0,
    async ({ app }: Awaited<ReturnType<typeof setup>>) => {
      const states = app.bind({ contributions }).contributions.use.collect('checkpoint:state');
      const { spec } = states.find(({ key }) => key === `${memorySummary.name}/summary`) as { spec: CheckpointState };
      await spec.write('s', undefined);
    },
  ],
] as const)('到点之前%s：那一轮的用量不作数，不压', async (_name, already, change) => {
  const env = await setup();
  await endTurn(env.host, 's', QUIET);
  await change(env);
  await env.wait(10 * MINUTE);
  expect(env.compressions()).toBe(already);
});

it('没压成的按轮数退避：与到线的压缩同一套', async () => {
  const { host, wait, compressions } = await setup(undefined, () => '');
  const attempts: number[] = [];
  for (const amounts of [{ used: 900, compressible: 800 }, QUIET, QUIET, QUIET]) {
    await endTurn(host, 's', amounts);
    await wait(4 * MINUTE);
    attempts.push(compressions());
  }
  expect(attempts).toEqual([1, 1, 2, 2]);
});

it('子会话不压：做完多半不再来话', async () => {
  const { app, host, wait, compressions } = await setup();
  app
    .bind({ provide })
    .provide.use(sessionManager, { getSession: (id: string) => ({ id, parentId: '<父会话>' }) } as never);
  await endTurn(host, 's', QUIET);
  await wait(10 * MINUTE);
  expect(compressions()).toBe(0);
});

it('插件停用后不再等：之前等着的、停用途中才结束的一轮都一样', async () => {
  const { app, host } = await setup();
  await endTurn(host, 's', QUIET);
  const held = deferred();
  const reached = deferred();
  // 名字排在摘要插件之后：摘要插件等它走完才判
  await app.plugins.register(
    definePlugin({
      name: 'zz-hold',
      uses: { hooks },
      apply: caps => {
        caps.hooks.use.middleware('agent:turn:after', async (_data, next) => {
          reached.resolve();
          await held.promise;
          await next();
        });
      },
    }),
  );
  const ending = endTurn(host, 's', QUIET);
  await reached.promise;
  await app.plugins.disable(memorySummary.name);
  held.resolve();
  await ending;
  expect(vi.getTimerCount()).toBe(0);
});
