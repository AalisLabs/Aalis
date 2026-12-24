import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Verdict } from '../../packages/api-authority/src/index.js';
import type { RegisteredTool, ToolCallRequest } from '../../packages/api-tools/src/index.js';
import type { BackgroundTasks } from '../../packages/plugin-tools/src/background.js';
import type { ToolRegistry } from '../../packages/plugin-tools/src/tools.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 同一回合里声明了 inOrder 的几次按交来的先后，前一次返回才放行后一次的处理函数。判定照旧当场交守卫：几张审批卡一起出，先批了的
// 等前面的做完。前一次没批、没交判定就结束、转到了后台，后面的照做；等着的随中止信号当场结束，再后面的仍等它前面的做完。守卫是替身：
// 问到谁记一笔，给了判决的才放行。
// ════════════════════════════════════════════════════════════

let registry: ToolRegistry;
/** 先后发生的事：「问 a」守卫问到，「做 a」放行之后开始做，「完 a」做完 */
let log: string[];
/** 各次调用的判决与做完的时刻，用例来定 */
let verdicts: Map<string, ReturnType<typeof deferred<Verdict>>>;
let work: Map<string, ReturnType<typeof deferred<void>>>;
const at = <T>(map: Map<string, ReturnType<typeof deferred<T>>>, name: string) => {
  const entry = map.get(name) ?? deferred<T>();
  map.set(name, entry);
  return entry;
};
const approve = (name: string) => at(verdicts, name).resolve({ ok: true });
const finish = (name: string) => at(work, name).resolve();

function register(name: string, spec: Partial<RegisteredTool> = {}) {
  return registry.register(
    {
      definition: {
        type: 'function',
        function: { name, description: name, parameters: { type: 'object', properties: {} } },
      },
      policy: { level: 0, confirm: false },
      touches: ['local:write'],
      inOrder: true,
      handler: async (_args, ctx) => {
        const verdict = await ctx.approveFor([]);
        if (!verdict.ok) return JSON.stringify({ error: toSource(verdict.reason) });
        log.push(`做 ${name}`);
        await at(work, name).promise;
        log.push(`完 ${name}`);
        return name;
      },
      ...spec,
    },
    `plugin-${name}`,
    '',
  );
}

const run = (name: string, request: Partial<ToolCallRequest> = {}, args = {}) =>
  registry
    .execute(name, args, toolRequest({ sessionId: 's', turnId: 't1', callId: name, inbound: {}, ...request }))
    .then(({ content }) => content);

beforeEach(() => {
  registry = makeToolRegistry(silentLogger());
  log = [];
  verdicts = new Map();
  work = new Map();
  registry.setExecutionGuard(async ({ name }) => {
    log.push(`问 ${name}`);
    return at(verdicts, name).promise;
  });
  register('a');
  register('b');
  register('c');
});
afterEach(() => {
  vi.useRealTimers();
});

describe('同一回合里声明了 inOrder 的几次', () => {
  it('几张审批卡一起出；先批了的等前面的批下来、做完，一次一次按交来的先后做', async () => {
    const calls = ['a', 'b', 'c'].map(name => run(name));
    await macrotask();
    expect(log).toEqual(['问 a', '问 b', '问 c']);
    approve('c');
    approve('b');
    await macrotask();
    expect(log.slice(3), '前面的还没批').toEqual([]);
    approve('a');
    await macrotask();
    expect(log.slice(3), '前面的还没做完').toEqual(['做 a']);
    for (const name of ['c', 'b', 'a']) finish(name);
    expect(await Promise.all(calls)).toEqual(['a', 'b', 'c']);
    expect(log.slice(3)).toEqual(['做 a', '完 a', '做 b', '完 b', '做 c', '完 c']);
  });

  it('前一次没批：后一次照做', async () => {
    const calls = [run('a'), run('b')];
    approve('b');
    finish('b');
    await macrotask();
    expect(log).toEqual(['问 a', '问 b']);
    at(verdicts, 'a').resolve({ ok: false, reason: '没批' });
    expect(await Promise.all(calls)).toEqual([JSON.stringify({ error: '没批' }), 'b']);
  });

  it('前一次没交判定就结束：后一次照做', async () => {
    register('zz_early', { handler: () => Promise.reject(new Error('参数不对')) });
    approve('b');
    finish('b');
    expect(await Promise.all([run('zz_early'), run('b')])).toEqual([JSON.stringify({ error: '参数不对' }), 'b']);
  });

  it('前一次转到了后台：算返回了，后一次照做', async () => {
    register('zz_long', { background: {} });
    approve('zz_long');
    approve('b');
    finish('b');
    const calls = [run('zz_long', {}, { runInBackground: true }), run('b')];
    expect(JSON.parse(await calls[0])).toMatchObject({ status: 'running' });
    expect(await calls[1]).toBe('b');
    expect(log).not.toContain('完 zz_long');
  });

  it('第一次返回之后才交来的（执行前的钩子跑得久），仍等还在做的那次', async () => {
    for (const name of ['a', 'b', 'c']) approve(name);
    const calls = [run('a'), run('b')];
    finish('a');
    await calls[0];
    await macrotask();
    calls.push(run('c'));
    await macrotask();
    expect(log.filter(line => !line.startsWith('问'))).toEqual(['做 a', '完 a', '做 b']);
    finish('b');
    finish('c');
    await Promise.all(calls);
    expect(log.slice(-3)).toEqual(['完 b', '做 c', '完 c']);
  });

  it('没声明 touches 的在交给处理函数之前过守卫，一样排：卡一起出，没批的放行后面的', async () => {
    const handler: RegisteredTool['handler'] = async (_args, ctx) => {
      log.push(`做 ${ctx.callId}`);
      await at(work, ctx.callId as string).promise;
      log.push(`完 ${ctx.callId}`);
      return ctx.callId as string;
    };
    for (const name of ['zz_x', 'zz_y', 'zz_z']) register(name, { touches: undefined, handler });
    const calls = ['zz_x', 'a', 'zz_y', 'zz_z'].map(name => run(name));
    await macrotask();
    expect(log.splice(0)).toEqual(['问 zz_x', '问 a', '问 zz_y', '问 zz_z']);
    at(verdicts, 'zz_y').resolve({ ok: false, reason: '没批' });
    for (const name of ['zz_z', 'a', 'zz_x']) approve(name);
    for (const name of ['zz_z', 'a']) finish(name);
    await macrotask();
    expect(log).toEqual(['做 zz_x']);
    finish('zz_x');
    expect(await Promise.all(calls)).toEqual(['zz_x', 'a', JSON.stringify({ error: '没批' }), 'zz_z']);
    expect(log).toEqual(['做 zz_x', '完 zz_x', '做 a', '完 a', '做 zz_z', '完 zz_z']);
  });

  it.each([
    ['普通的', {}],
    ['可转后台的', { background: {} }],
  ])('%s：前面还有没返回的带 queued；没有前面的、前面的都返回了的，没声明 touches 的（轮到了才交给它）不带', async (_what, spec) => {
    const queued: unknown[] = [];
    const handler: RegisteredTool['handler'] = async (_args, ctx) => {
      queued.push([ctx.callId, ctx.queued]);
      return ctx.approveFor([]).then(() => '');
    };
    register('zz_first', { ...spec, handler });
    register('zz_second', { ...spec, handler });
    register('zz_plain', {
      ...spec,
      touches: undefined,
      handler: async (_args, ctx) => {
        queued.push([ctx.callId, ctx.queued]);
        return '';
      },
    });
    for (const name of ['zz_first', 'zz_second', 'zz_plain']) approve(name);
    await Promise.all(['zz_first', 'zz_second', 'zz_plain'].map(name => run(name)));
    await macrotask();
    await run('zz_first');
    expect(queued).toEqual([
      ['zz_first', undefined],
      ['zz_second', true],
      ['zz_plain', undefined],
      ['zz_first', undefined],
    ]);
  });

  it('没有守卫（没装权限插件）时一样排', async () => {
    registry.setExecutionGuard(undefined);
    const calls = [run('a'), run('b')];
    await macrotask();
    expect(log).toEqual(['做 a']);
    finish('b');
    finish('a');
    await Promise.all(calls);
    expect(log).toEqual(['做 a', '完 a', '做 b', '完 b']);
  });

  it('可转后台的后一次也等：等前一次的时间不算进它的让出时限', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    register('zz_long', { background: { yieldSeconds: 30 } });
    approve('a');
    approve('zz_long');
    const calls = [run('a'), run('zz_long')];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(log.slice(2)).toEqual(['做 a']);
    finish('a');
    await vi.advanceTimersByTimeAsync(29_000);
    finish('zz_long');
    expect(await Promise.all(calls)).toEqual(['a', 'zz_long']);
  });
});

describe('等着前一次时中止', () => {
  it('这一轮停下：等着的当场回「回合已中止」，不等在做的那次', async () => {
    const turn = new AbortController();
    for (const name of ['a', 'b']) approve(name);
    const a = run('a', { signal: turn.signal });
    const b = run('b', { signal: turn.signal });
    await macrotask();
    turn.abort();
    expect(JSON.parse(await b)).toEqual({ error: '回合已中止，未执行' });
    expect(log.slice(2)).toEqual(['做 a']);
    finish('a');
    await a;
  });

  it('等着的那次撤回了登记（所属插件停用）：当场结束，撤回等得到；再后一次仍等第一次做完', async () => {
    const withdraw = register('zz_gone');
    for (const name of ['a', 'zz_gone', 'c']) approve(name);
    const calls = ['a', 'zz_gone', 'c'].map(name => run(name));
    await macrotask();
    await withdraw();
    expect(JSON.parse(await calls[1])).toEqual({
      error: '工具 zz_gone 已撤回登记（所属插件停用或重载），未执行',
    });
    await macrotask();
    expect(log.slice(3)).toEqual(['做 a']);
    finish('a');
    finish('c');
    expect([await calls[0], await calls[2]]).toEqual(['a', 'c']);
  });
});

describe('声明了 barrier 的', () => {
  /** 'zz_free' 与 'zz_free2' 没声明先后，'cd' 与 'cd2' 声明 barrier */
  beforeEach(() => {
    for (const name of ['zz_free', 'zz_free2']) register(name, { inOrder: undefined });
    for (const name of ['cd', 'cd2']) register(name, { inOrder: 'barrier' });
  });

  it('先交来的不论哪种都返回了才开始，后交来的不论哪种都等它返回才开始，连守卫都不先问；之后照旧并行或排队', async () => {
    const names = ['a', 'zz_free', 'cd', 'b', 'c', 'zz_free2'];
    for (const name of names) approve(name);
    const calls = names.map(name => run(name));
    await macrotask();
    expect(log.splice(0)).toEqual(['问 a', '问 zz_free', '做 a', '做 zz_free']);
    finish('a');
    await macrotask();
    expect(log.splice(0), '前面还有一次没返回').toEqual(['完 a']);
    finish('zz_free');
    await macrotask();
    expect(log.splice(0)).toEqual(['完 zz_free', '问 cd', '做 cd']);
    finish('cd');
    await macrotask();
    expect(log.splice(0)).toEqual(['完 cd', '问 b', '问 c', '问 zz_free2', '做 b', '做 zz_free2']);
    for (const name of ['c', 'zz_free2', 'b']) finish(name);
    expect(await Promise.all(calls)).toEqual(names);
    expect(log.slice(-2)).toEqual(['做 c', '完 c']);
  });

  it('它没批、抛错：后面的照做', async () => {
    register('zz_bad', { inOrder: 'barrier', handler: () => Promise.reject(new Error('没有这个目录')) });
    for (const name of ['zz_free', 'zz_free2']) finish(name);
    const calls = ['cd', 'zz_free', 'zz_bad', 'zz_free2'].map(name => run(name));
    at(verdicts, 'cd').resolve({ ok: false, reason: '没批' });
    for (const name of ['zz_free', 'zz_free2']) approve(name);
    expect(await Promise.all(calls)).toEqual([
      JSON.stringify({ error: '没批' }),
      'zz_free',
      JSON.stringify({ error: '没有这个目录' }),
      'zz_free2',
    ]);
  });

  it('连着两次：后一次等前一次做完才问守卫，再后面的等两次都做完', async () => {
    for (const name of ['cd', 'cd2', 'zz_free']) approve(name);
    const calls = ['cd', 'cd2', 'zz_free'].map(name => run(name));
    for (const name of ['zz_free', 'cd2']) finish(name);
    await macrotask();
    expect(log).toEqual(['问 cd', '做 cd']);
    finish('cd');
    await Promise.all(calls);
    expect(log.slice(2)).toEqual(['完 cd', '问 cd2', '做 cd2', '完 cd2', '问 zz_free', '做 zz_free', '完 zz_free']);
  });

  it('没声明 touches 的一样：前后的都不同时做', async () => {
    const handler: RegisteredTool['handler'] = async (_args, ctx) => {
      log.push(`做 ${ctx.callId}`);
      await at(work, ctx.callId as string).promise;
      log.push(`完 ${ctx.callId}`);
      return '';
    };
    const names = ['zz_x', 'zz_wall', 'zz_y'];
    for (const name of names) {
      register(name, { touches: undefined, inOrder: name === 'zz_wall' ? 'barrier' : undefined, handler });
      approve(name);
    }
    const calls = names.map(name => run(name));
    for (const name of [...names].reverse()) finish(name);
    await Promise.all(calls);
    expect(log).toEqual(names.flatMap(name => [`问 ${name}`, `做 ${name}`, `完 ${name}`]));
  });

  it('queued 只看它之后的：它自己与它后面第一次排队的不带，再后面排队的带', async () => {
    const queued: unknown[] = [];
    const handler: RegisteredTool['handler'] = async (_args, ctx) => {
      queued.push([ctx.callId, ctx.queued]);
      return ctx.approveFor([]).then(() => '');
    };
    const names = ['zz_1', 'zz_2', 'zz_wall', 'zz_3', 'zz_4'];
    for (const name of names) {
      register(name, { inOrder: name === 'zz_wall' ? 'barrier' : true, handler });
      approve(name);
    }
    await Promise.all(names.map(name => run(name)));
    expect(queued).toEqual([
      ['zz_1', undefined],
      ['zz_2', true],
      ['zz_wall', undefined],
      ['zz_3', undefined],
      ['zz_4', true],
    ]);
  });

  it('前面转到了后台的算返回了；后面可转后台的，等的时间不算进让出时限，要立即转的等到它返回才转', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const names = ['zz_before', 'cd', 'zz_long', 'zz_now'];
    for (const name of ['zz_before', 'zz_long', 'zz_now'])
      register(name, { inOrder: undefined, background: { yieldSeconds: 30 } });
    for (const name of names) approve(name);
    const returned: string[] = [];
    const calls = names.map(name =>
      run(name, {}, name === 'zz_now' ? { runInBackground: true } : {}).then(content => {
        returned.push(name);
        return content;
      }),
    );
    await vi.advanceTimersByTimeAsync(29_000);
    expect(log.splice(0)).toEqual(['问 zz_before', '做 zz_before']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(returned).toEqual(['zz_before']);
    expect(log.splice(0)).toEqual(['问 cd', '做 cd']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(returned).toEqual(['zz_before']);
    finish('cd');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(returned).toEqual(['zz_before', 'cd', 'zz_now']);
    finish('zz_long');
    expect(await calls[2]).toBe('zz_long');
  });

  it('等着时这一轮停下：都当场回「回合已中止」，不问守卫', async () => {
    const turn = new AbortController();
    approve('a');
    const calls = ['a', 'cd', 'zz_free'].map(name => run(name, { signal: turn.signal }));
    await macrotask();
    turn.abort();
    for (const call of calls.slice(1)) expect(JSON.parse(await call)).toEqual({ error: '回合已中止，未执行' });
    expect(log).toEqual(['问 a', '做 a']);
    finish('a');
    await calls[0];
  });

  it('等着时它自己撤回了登记：当场结束、不问守卫；后面的仍等它前面的做完', async () => {
    const withdraw = register('zz_gone', { inOrder: 'barrier' });
    for (const name of ['a', 'b', 'zz_free']) approve(name);
    const calls = ['a', 'zz_gone', 'b', 'zz_free'].map(name => run(name));
    await macrotask();
    await withdraw();
    expect(JSON.parse(await calls[1])).toEqual({
      error: '工具 zz_gone 已撤回登记（所属插件停用或重载），未执行',
    });
    await macrotask();
    expect(log.splice(0)).toEqual(['问 a', '做 a']);
    for (const name of ['a', 'b', 'zz_free']) finish(name);
    await Promise.all(calls);
    expect(log[0]).toBe('完 a');
  });

  it('等着的可转后台的调用随会话删除中止：当场结束，不问守卫', async () => {
    register('zz_long', { inOrder: undefined, background: {} });
    approve('cd');
    const calls = ['cd', 'zz_long'].map(name => run(name));
    await macrotask();
    await (Reflect.get(registry, 'tasks') as BackgroundTasks).stopSessions(['s']);
    expect(JSON.parse(await calls[1])).toEqual({ error: '调用已中止，未执行' });
    expect(log).toEqual(['问 cd', '做 cd']);
    finish('cd');
    await calls[0];
  });
});

describe('不排的', () => {
  it.each<[string, Partial<RegisteredTool>, Partial<ToolCallRequest>]>([
    ['没声明的', { inOrder: undefined }, {}],
    ['别的回合的', {}, { turnId: 't2' }],
    ['不在回合里的', {}, { turnId: undefined, inbound: undefined }],
    ['声明了 barrier、别的回合的', { inOrder: 'barrier' }, { turnId: 't2' }],
    ['声明了 barrier、不在回合里的', { inOrder: 'barrier' }, { turnId: undefined, inbound: undefined }],
  ])('%s：不等前面的，也不挡后面的', async (_what, spec, request) => {
    register('zz_other', spec);
    for (const name of ['a', 'zz_other', 'b']) approve(name);
    finish('b');
    const a = run('a');
    const other = run('zz_other', request);
    await macrotask();
    expect(log).toContain('做 zz_other');
    finish('a');
    await a;
    expect(await run('b')).toBe('b');
    finish('zz_other');
    await other;
  });

  it('都不在回合里的几次（如工作流的各个工具节点）互不等', async () => {
    register('zz_wall', { inOrder: 'barrier' });
    const names = ['a', 'zz_wall', 'b'];
    for (const name of names) approve(name);
    const calls = names.map(name => run(name, { turnId: undefined, inbound: undefined }));
    await macrotask();
    expect(log.slice(3)).toEqual(['做 a', '做 zz_wall', '做 b']);
    for (const name of names) finish(name);
    await Promise.all(calls);
  });

  it('一个回合的都返回之后不留记录', async () => {
    for (const name of ['a', 'b']) approve(name);
    for (const name of ['a', 'b']) finish(name);
    await Promise.all([run('a'), run('b')]);
    await macrotask();
    expect(Reflect.get(registry, 'unreturned')).toEqual(new Map());
  });
});
