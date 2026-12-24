import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import type { LLMUsageEvent } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type SessionInfo, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { defineTexts, type TextRef } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 会话记下每一轮的结局与用量：一轮结束时写 lastTurn（结局、结束时间，出错时带 agent:turn:after 给的原因，可以是文字对象），
// 子会话与根会话同一套收口；模型调用的 token 按会话累加进 tokens，只记已有的会话、不改 updatedAt，
// 随会话落盘与删除。两项都由 session-manager 写入，不收调用方传值。
// ════════════════════════════════════════════════════════════

type Outcome = HookContextMap['agent:turn:after']['outcome'];

const apps: App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
});

const t = defineTexts({
  ns: '@zz/session-turn-record',
  language: 'zh-CN',
  source: { quota: '额度用完了', failed: '调用失败：{error}' } as const,
});

/** stored 预置会话表（重启时交上一次落盘的） */
async function setup(stored?: Record<string, Record<string, unknown>>) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, sessionManager });
  const mem = fakeMemory(stored);
  host.provide.use(memory, mem as never);
  await app.plugins.register(sessionManagerPlugin);
  const state = app.plugins.getPlugin(sessionManagerPlugin.name)?.state;
  if (state !== 'active') throw new Error(`session-manager 未激活（state=${state}）`);
  const sm = host.sessionManager.use;

  let turns = 0;
  /**
   * 按 agent 的顺序跑一轮；不给结局时不发 agent:turn:after（消息被拦下的一轮）。原因可以是文字对象。inputs 是这一轮的各条输入，
   * 缺省为一条没有发言者的
   */
  const turn = (
    sessionId: string,
    outcome?: Outcome,
    error?: string | TextRef,
    inputs: IncomingMessage[] = [{ content: '<占位>', sessionId, platform: 'webui' }],
  ) => {
    const turnId = `t${++turns}`;
    const live = inputs.map(message => ({ message }));
    return host.hooks.use.run('agent:turn:before', { turnId, sessionId, inputs: live }, async () => {
      if (!outcome) return;
      await host.hooks.use.run('agent:turn:after', {
        inputs: live,
        reply: outcome === 'replied' ? '<回复>' : '',
        outcome,
        ...(error === undefined ? {} : { error }),
        sessionId,
        turnId,
      });
    });
  };

  const usage = (fields: Partial<LLMUsageEvent>) =>
    host.events.use.emit('llm:usage', {
      provider: '<服务商>',
      model: '<模型>',
      startedAt: 0,
      inputTokens: 0,
      outputTokens: 0,
      ...fields,
    });

  const updates: SessionInfo[] = [];
  host.events.use.on('session:updated', session => void updates.push(structuredClone(session)));

  /** 推进 1 秒的落盘去抖；假后端存的是会话对象的引用，推进后换成快照，才看得出下一次有没有落盘 */
  const flush = async () => {
    await vi.advanceTimersByTimeAsync(1_000);
    for (const [key, data] of mem.meta) mem.meta.set(key, structuredClone(data));
  };

  return { app, sm, mem, turn, usage, updates, flush };
}

describe('lastTurn：每一轮结束时记下结局与结束时间', () => {
  it('error 带 agent:turn:after 给的原因，其余结局不带；随 session:updated 推出并落盘', async () => {
    const { sm, mem, turn, updates, flush } = await setup();
    // 落盘是 1 秒去抖：从建会话起就用假时钟推进
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const session = await sm.createSession({ name: '<会话>' });
    await flush();

    vi.setSystemTime(10_000);
    await turn(session.id, 'error', '<模型炸了>');
    const failed = { outcome: 'error', endedAt: 10_000, error: '<模型炸了>' };
    expect(sm.getSession(session.id)?.lastTurn).toEqual(failed);
    expect(updates.at(-1)?.lastTurn).toEqual(failed);
    await flush();
    expect(mem.meta.get(session.id)?.lastTurn).toEqual(failed);

    // 原因只跟着 error 与 interrupted：别的结局即使带了也不记
    for (const [at, outcome] of [
      [20_000, 'replied'],
      [30_000, 'silent'],
      [40_000, 'aborted'],
    ] as const) {
      vi.setSystemTime(at);
      await turn(session.id, outcome, '<不该留>');
      expect(sm.getSession(session.id)?.lastTurn, outcome).toEqual({ outcome, endedAt: at });
    }
  });

  it('出错原因最多留 200 字，不从代理对中间切开；空串当作没有', async () => {
    const { sm, turn } = await setup();
    const session = await sm.createSession({ name: '<会话>' });
    await turn(session.id, 'error', `${'x'.repeat(199)}😀${'y'.repeat(5_000)}`);
    expect(sm.getSession(session.id)?.lastTurn?.error).toBe(`${'x'.repeat(199)}…`);
    await turn(session.id, 'error', '');
    expect(sm.getSession(session.id)?.lastTurn).not.toHaveProperty('error');
  });

  it('原因是文字对象时原样记下：落盘，重启读回仍在', async () => {
    const { app, sm, mem, turn } = await setup();
    const session = await sm.createSession({ name: '<会话>' });
    await turn(session.id, 'error', t('quota'));
    await app.stop();
    // 经 JSON 往返：与落进存储再读回一样，读回的是另一份对象
    const restarted = await setup(JSON.parse(JSON.stringify(Object.fromEntries(mem.meta))));
    expect(restarted.sm.getSession(session.id)?.lastTurn?.error).toEqual(t('quota'));
  });

  it('原因是文字对象时参数截到 200 字（上游的整段报错常作参数）', async () => {
    const { sm, turn } = await setup();
    const session = await sm.createSession({ name: '<会话>' });
    await turn(session.id, 'error', t('failed', { error: 'x'.repeat(300) }));
    expect(sm.getSession(session.id)?.lastTurn?.error).toEqual(t('failed', { error: 'x'.repeat(200) }));
  });

  it('被拦下、没有结局的一轮按 silent 记，不沿用上一轮的出错原因', async () => {
    const { sm, turn } = await setup();
    const session = await sm.createSession({ name: '<会话>' });

    await turn(session.id, 'error', '<模型炸了>');
    await turn(session.id);

    expect(sm.getSession(session.id)?.lastTurn).toEqual({ outcome: 'silent', endedAt: expect.any(Number) });
  });

  it.each([
    ['aborted', undefined],
    ['interrupted', '<断网>'],
  ] as const)('上一轮以 %s 结束：之后被拦下的一轮不改它，会话照样收口；又跑过一轮才换掉', async (outcome, error) => {
    const { sm, turn } = await setup();
    const session = await sm.createSession({ name: '<会话>' });
    const last = () => sm.getSession(session.id)?.lastTurn;

    await turn(session.id, outcome, error);
    const halted = structuredClone(last());
    expect(halted).toMatchObject({ outcome });
    await sm.updateSession(session.id, { status: 'active' });
    await turn(session.id);
    expect(last()).toEqual(halted);
    expect(sm.getSession(session.id)?.status).toBe('completed');

    await turn(session.id, 'replied');
    expect(last()).toEqual({ outcome: 'replied', endedAt: expect.any(Number) });
  });

  it('不收调用方传值：建会话与建档时给的 lastTurn、tokens 都不采信', async () => {
    const { sm } = await setup();
    const lastTurn = { outcome: 'error', endedAt: 1, error: '<伪造>' } as const;
    const tokens = { input: 9, output: 9 };

    // @ts-expect-error 建会话的参数里没有 lastTurn
    const a = await sm.createSession({ lastTurn });
    // @ts-expect-error 建会话的参数里没有 tokens
    const b = await sm.createSession({ tokens });
    const c = await sm.ensureSession('<建档>', { lastTurn, tokens } as never);

    for (const { id } of [a, b, c]) {
      expect(sm.getSession(id)?.lastTurn, id).toBeUndefined();
      expect(sm.getSession(id)?.tokens, id).toBeUndefined();
    }
  });
});

describe('被打断的一轮：带原因与这一轮的事实（origin），供「继续」以同一轮的人续', () => {
  const owner = { platform: 'qq', userId: '10001' };
  const member = { platform: 'qq', userId: '20002' };
  const said = (sessionId: string, who: { platform: string; userId: string }): IncomingMessage => ({
    content: '<话>',
    sessionId,
    platform: who.platform,
    userId: who.userId,
  });

  it('interrupted 带原因与 origin（平台、发言者、这一轮的人、来源），会话收口为 completed', async () => {
    const { sm, turn } = await setup();
    const session = await sm.createSession({ name: '<会话>' });
    await turn(session.id, 'interrupted', '<断网>', [said(session.id, member)]);

    expect(sm.getSession(session.id)?.status).toBe('completed');
    expect(sm.getSession(session.id)?.lastTurn).toEqual({
      outcome: 'interrupted',
      endedAt: expect.any(Number),
      error: '<断网>',
      origin: { platform: 'qq', userId: '20002', people: [member] },
    });
  });

  it('名单是各条输入的人按先后去重（插进来的也算）；几个人说话时没有发言者；发起它的那一轮留着；没有的项不写键', async () => {
    const { sm, turn } = await setup();
    const session = await sm.createSession({ name: '<会话>' });
    const parent = { platform: 'qq', userId: '10001', people: [owner], source: undefined };
    await turn(session.id, 'interrupted', '<停机>', [
      said(session.id, member),
      said(session.id, owner),
      said(session.id, member),
    ]);
    // 没有的项不写键：存储可能把值为 undefined 的键存成 null，读回时对不上形状
    expect(sm.getSession(session.id)?.lastTurn?.origin).toStrictEqual({ platform: 'qq', people: [member, owner] });

    await turn(session.id, 'interrupted', '<停机>', [
      { content: '<续做>', sessionId: session.id, platform: 'qq', source: 'zz:notice', fromTurn: parent },
    ]);
    expect(sm.getSession(session.id)?.lastTurn?.origin).toStrictEqual({
      platform: 'qq',
      userId: '10001',
      people: [owner],
      source: 'zz:notice',
      fromTurn: { platform: 'qq', userId: '10001', people: [owner] },
    });
  });

  it('别的结局不带 origin；下一轮结束时换掉', async () => {
    const { sm, turn } = await setup();
    const session = await sm.createSession({ name: '<会话>' });
    for (const outcome of ['replied', 'silent', 'aborted', 'error'] as const) {
      await turn(session.id, outcome, '<原因>', [said(session.id, member)]);
      expect(sm.getSession(session.id)?.lastTurn, outcome).not.toHaveProperty('origin');
    }
    await turn(session.id, 'interrupted', '<断网>', [said(session.id, member)]);
    await turn(session.id, 'replied', undefined, [said(session.id, member)]);
    expect(sm.getSession(session.id)?.lastTurn).toEqual({ outcome: 'replied', endedAt: expect.any(Number) });
  });

  it('清掉消息历史之后去掉 origin，别的照留，推出 session:updated；别的会话、没清成的、只清别的类型的不动', async () => {
    const { app, sm, turn, updates } = await setup();
    const sessions = [await sm.createSession({ name: '<甲>' }), await sm.createSession({ name: '<乙>' })];
    const [a, b] = sessions.map(({ id }) => id);
    for (const id of [a, b]) await turn(id, 'interrupted', '<断网>', [said(id, member)]);
    const origins = () => [a, b].map(id => sm.getSession(id)?.lastTurn?.origin !== undefined);
    const { hooks: hook } = app.bind({ hooks });
    const clear = async (data: Omit<HookContextMap['memory:clear'], 'results'>, success = true) => {
      updates.length = 0;
      const run: HookContextMap['memory:clear'] = { ...data, results: [] };
      await hook.use.run('memory:clear', run, async () => {
        run.results.push({ source: 'memory', type: 'context', success, message: '<消息历史>' });
      });
      return updates.map(({ id }) => id);
    };
    expect(await clear({ scope: 'session', sessionId: a }, false)).toEqual([]);
    expect(await clear({ scope: 'session', sessionId: a, types: ['image'] })).toEqual([]);
    expect(origins()).toEqual([true, true]);

    expect(await clear({ scope: 'session', sessionId: a })).toEqual([a]);
    expect(origins()).toEqual([false, true]);
    expect(sm.getSession(a)?.lastTurn).toStrictEqual({
      outcome: 'interrupted',
      endedAt: expect.any(Number),
      error: '<断网>',
    });
    // 没有它可去的不推
    expect(await clear({ scope: 'all' })).toEqual([b]);
    expect(origins()).toEqual([false, false]);
  });

  it('落盘再读回原样在；origin 的形状不对时整个 lastTurn 丢掉', async () => {
    const { app, sm, mem, turn } = await setup();
    const session = await sm.createSession({ name: '<会话>' });
    await turn(session.id, 'interrupted', '<停机>', [said(session.id, member)]);
    const expected = sm.getSession(session.id)?.lastTurn;
    await app.stop();
    const stored = JSON.parse(JSON.stringify(Object.fromEntries(mem.meta))) as Record<string, Record<string, unknown>>;
    const restarted = await setup(stored);
    expect(restarted.sm.getSession(session.id)?.lastTurn).toEqual(expected);
    await restarted.app.stop();

    const broken = (origin: unknown) => ({
      ...stored,
      [session.id]: { ...stored[session.id], lastTurn: { outcome: 'interrupted', endedAt: 1, origin } },
    });
    for (const origin of [
      { people: [member] },
      { platform: 'qq', people: [{ platform: 'qq' }] },
      { platform: 'qq', people: [{ platform: 'qq', userId: '' }] },
      { platform: 'qq', people: [{ platform: '', userId: '20002' }] },
      { platform: 'qq', userId: 3, people: [] },
      { platform: 'qq', people: [], source: 3 },
      { platform: 'qq', people: [], fromTurn: { platform: 'qq' } },
      'qq',
    ]) {
      const loaded = await setup(broken(origin));
      expect(loaded.sm.getSession(session.id)?.lastTurn, JSON.stringify(origin)).toBeUndefined();
      await loaded.app.stop();
    }
  });
});

describe('子会话与根会话同一套收口', () => {
  it('子会话最后一轮结束：出错为 error 并带原因，其余为 completed，被停止从 lastTurn 看出', async () => {
    const { sm, turn } = await setup();
    const parent = await sm.createSession({ name: '<父会话>' });

    for (const [outcome, status] of [
      ['error', 'error'],
      ['interrupted', 'completed'],
      ['aborted', 'completed'],
      ['silent', 'completed'],
      ['replied', 'completed'],
    ] as const) {
      const child = await sm.createChildSession(parent.id, { name: `<子会话 ${outcome}>` });
      expect(child.status).toBe('active');
      await turn(child.id, outcome, outcome === 'error' || outcome === 'interrupted' ? '<原因>' : undefined);
      expect(sm.getSession(child.id)?.status, outcome).toBe(status);
      expect(sm.getSession(child.id)?.lastTurn?.outcome, outcome).toBe(outcome);
    }
  });
});

describe('tokens：按会话累加 llm:usage', () => {
  it('累加输入与输出，不改 updatedAt，记了就发 session:updated，随会话落盘', async () => {
    const { sm, mem, usage, updates, flush } = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(1_000);
    const session = await sm.createSession({ name: '<会话>' });
    await flush();
    updates.length = 0;

    vi.setSystemTime(5_000);
    await usage({ sessionId: session.id, inputTokens: 100, cachedTokens: 60, outputTokens: 20 });
    await usage({ sessionId: session.id, inputTokens: 50, outputTokens: 5, purpose: '摘要' });

    expect(sm.getSession(session.id)?.tokens).toEqual({ input: 150, output: 25 });
    expect(sm.getSession(session.id)?.updatedAt).toBe(1_000);
    expect(updates.map(s => [s.id, s.tokens])).toEqual([
      [session.id, { input: 100, output: 20 }],
      [session.id, { input: 150, output: 25 }],
    ]);
    await flush();
    expect(mem.meta.get(session.id)?.tokens).toEqual({ input: 150, output: 25 });
  });

  it('只记已有的会话：没有会话 id 的、会话不存在的不记，也不建会话', async () => {
    const { sm, usage, updates } = await setup();
    const before = sm.listSessions().length;

    await usage({ inputTokens: 10, outputTokens: 1 });
    await usage({ sessionId: '<不存在>', inputTokens: 10, outputTokens: 1 });

    expect(sm.getSession('<不存在>')).toBeUndefined();
    expect(sm.listSessions()).toHaveLength(before);
    expect(updates).toEqual([]);
  });

  it('删除会话时一并清掉：删除之后到的用量不再建出它，落盘里也没有', async () => {
    const { sm, mem, usage, flush } = await setup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const session = await sm.createSession({ name: '<会话>' });
    await usage({ sessionId: session.id, inputTokens: 10, outputTokens: 1 });
    await flush();
    expect(mem.meta.get(session.id)?.tokens).toEqual({ input: 10, output: 1 });

    await sm.deleteSession(session.id);
    await usage({ sessionId: session.id, inputTokens: 10, outputTokens: 1 });
    await flush();

    expect(sm.getSession(session.id)).toBeUndefined();
    expect(mem.meta.has(session.id)).toBe(false);
  });
});
