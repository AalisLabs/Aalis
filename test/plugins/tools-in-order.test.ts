import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Verdict } from '../../packages/api-authority/src/index.js';
import type { RegisteredTool, ToolCallContext, ToolCallRequest } from '../../packages/api-tools/src/index.js';
import { BackgroundTasks, DEFAULT_LIMITS } from '../../packages/plugin-tools/src/background.js';
import type { ToolRegistry } from '../../packages/plugin-tools/src/tools.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry, NO_MEMORY } from '../fixtures/tool-registry.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 同一回合里的几次调用按交来的先后做，前面的都返回了后一次才开始：找登记、核参数、占后台名额、过守卫都在轮到之后；声明了 parallel 的
// 之间不等。没批、出错、转到后台都算返回；等着时回合停下、工具服务停用的当场收掉。守卫是替身：问到谁记一笔，给了判决的才放行。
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
const approve = (...names: string[]) => {
  for (const name of names) at(verdicts, name).resolve({ ok: true });
};
const finish = (...names: string[]) => {
  for (const name of names) at(work, name).resolve();
};
const refused = (error: string) => JSON.stringify({ error });

function register(name: string, spec: Partial<RegisteredTool> = {}, parameters: Record<string, unknown> = {}) {
  return registry.register(
    {
      definition: {
        type: 'function',
        function: { name, description: name, parameters: { type: 'object', properties: parameters } },
      },
      policy: { level: 0, confirm: false },
      handler: async () => {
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
  for (const name of ['a', 'b', 'c']) register(name);
  for (const name of ['r1', 'r2', 'r3']) register(name, { parallel: true });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('没声明 parallel 的', () => {
  it('等前面的都返回了才问守卫、才做', async () => {
    approve('a', 'b', 'c');
    const calls = ['a', 'b', 'c'].map(name => run(name));
    await macrotask();
    expect(log).toEqual(['问 a', '做 a']);
    finish('c', 'b', 'a');
    expect(await Promise.all(calls)).toEqual(['a', 'b', 'c']);
    expect(log).toEqual(['a', 'b', 'c'].flatMap(name => [`问 ${name}`, `做 ${name}`, `完 ${name}`]));
  });

  it('没带 callId 的一样等前面在做的', async () => {
    approve('a', 'b');
    const a = run('a', { callId: undefined });
    await macrotask();
    const b = run('b', { callId: undefined });
    await macrotask();
    expect(log).toEqual(['问 a', '做 a']);
    finish('a', 'b');
    await Promise.all([a, b]);
  });

  it('声明了 touches 的一样：前面的都返回之前不调它的处理函数', async () => {
    register('zz_judged', {
      touches: ['local:write'],
      handler: async (_args, ctx) => {
        log.push('查 zz_judged');
        const verdict = await ctx.approveFor([]);
        return verdict.ok ? 'zz_judged' : toSource(verdict.reason);
      },
    });
    approve('a', 'zz_judged', 'b');
    finish('b');
    const calls = ['a', 'zz_judged', 'b'].map(name => run(name));
    await macrotask();
    expect(log).toEqual(['问 a', '做 a']);
    finish('a');
    expect(await Promise.all(calls)).toEqual(['a', 'zz_judged', 'b']);
    expect(log.slice(2)).toEqual(['完 a', '查 zz_judged', '问 zz_judged', '问 b', '做 b', '完 b']);
  });

  it('前面的没批、抛错、参数写错、没有这个工具：后面的照做', async () => {
    register('zz_bad', { handler: () => Promise.reject(new Error('没有这个目录')) });
    register('zz_typed', {}, { n: { type: 'number' } });
    at(verdicts, 'a').resolve({ ok: false, reason: '没批' });
    approve('zz_bad', 'b');
    finish('b');
    const calls = [run('a'), run('zz_bad'), run('zz_typed', {}, { n: '1' }), run('没有的'), run('b')];
    expect(await Promise.all(calls)).toEqual([
      refused('没批'),
      refused('没有这个目录'),
      expect.stringContaining('参数「n」'),
      refused('工具「没有的」未找到'),
      'b',
    ]);
  });

  it('前面的转到了后台：算返回了，后面的照做', async () => {
    register('zz_long', { background: {} });
    approve('zz_long', 'b');
    finish('b');
    const calls = [run('zz_long', {}, { runInBackground: true }), run('b')];
    expect(JSON.parse(await calls[0])).toMatchObject({ status: 'running' });
    expect(await calls[1]).toBe('b');
    expect(log).not.toContain('完 zz_long');
  });

  it('第一次返回之后才交来的（执行前的钩子跑得久），仍等还在做的那次', async () => {
    approve('a', 'b', 'c');
    const calls = [run('a'), run('b')];
    finish('a');
    await calls[0];
    await macrotask();
    calls.push(run('c'));
    await macrotask();
    expect(log.filter(line => !line.startsWith('问'))).toEqual(['做 a', '完 a', '做 b']);
    finish('b', 'c');
    await Promise.all(calls);
    expect(log.slice(-4)).toEqual(['完 b', '问 c', '做 c', '完 c']);
  });

  it('没有守卫（没装权限插件）时一样排', async () => {
    registry.setExecutionGuard(undefined);
    const calls = [run('a'), run('b')];
    await macrotask();
    expect(log).toEqual(['做 a']);
    finish('b', 'a');
    await Promise.all(calls);
    expect(log).toEqual(['做 a', '完 a', '做 b', '完 b']);
  });
});

describe('声明了 parallel 的', () => {
  it('等前面没声明的都返回了就开始，彼此不等；没声明的等前面的全部', async () => {
    const names = ['r1', 'a', 'r2', 'r3', 'b'];
    approve(...names);
    const calls = names.map(name => run(name));
    await macrotask();
    expect(log.splice(0)).toEqual(['问 r1', '做 r1']);
    finish('r1');
    await macrotask();
    expect(log.splice(0)).toEqual(['完 r1', '问 a', '做 a']);
    finish('a');
    await macrotask();
    expect(log.splice(0)).toEqual(['完 a', '问 r2', '问 r3', '做 r2', '做 r3']);
    finish('r3');
    await macrotask();
    expect(log.splice(0), '前面还有一次没返回').toEqual(['完 r3']);
    finish('r2', 'b');
    expect(await Promise.all(calls)).toEqual(names);
    expect(log).toEqual(['完 r2', '问 b', '做 b', '完 b']);
  });

  it('给函数的按这次的参数定：在轮到之前问，收到的是没有核过的原样参数', async () => {
    const asked: unknown[] = [];
    const parallel = (args: Record<string, unknown>) => {
      asked.push(args);
      return args.read === true;
    };
    register('zz_some', { parallel }, { read: { type: 'boolean' } });
    approve('r1', 'zz_some');
    finish('zz_some');
    const first = run('r1');
    const calls = [{ read: true }, { read: 'yes', _approval: {} }].map(args => run('zz_some', {}, args));
    expect(asked).toEqual([{ read: true }, { read: 'yes', _approval: {} }]);
    expect(await calls[0]).toBe('zz_some');
    await macrotask();
    expect(log).toContain('完 zz_some');
    expect(log).not.toContain('完 r1');
    finish('r1');
    await first;
    expect(await calls[1]).toContain('参数「read」');
  });
});

describe('轮到之后才做的', () => {
  it('按名字现找登记：等着时换成了新的，用新的；等着时才登记上的也找得到', async () => {
    const withdraw = register('zz_tool', { handler: async () => '旧的' });
    approve('a', 'zz_tool', 'zz_new');
    const calls = ['a', 'zz_tool', 'zz_new'].map(name => run(name));
    await macrotask();
    await withdraw();
    register('zz_tool', { handler: async () => '新的' });
    register('zz_new', { handler: async () => '刚建的' });
    finish('a');
    expect(await Promise.all(calls)).toEqual(['a', '新的', '刚建的']);
  });

  it('等着时撤下、轮到时也没有了的，写明是撤下的，不说没有这个工具；再后面的照做', async () => {
    const withdraw = register('zz_gone');
    approve('a', 'b');
    const calls = ['a', 'zz_gone', 'b'].map(name => run(name));
    await macrotask();
    await withdraw();
    finish('a', 'b');
    expect(await Promise.all(calls)).toEqual([
      'a',
      refused('工具 zz_gone 已撤回登记（所属插件停用或重载），未执行'),
      'b',
    ]);
  });

  it('等着时不占后台名额：一步里叫得比名额多的，一个一个都做得完', async () => {
    const names = Array.from({ length: DEFAULT_LIMITS.maxPerSession + 1 }, (_, i) => `zz_long${i}`);
    for (const name of names) register(name, { background: {} });
    approve(...names);
    finish(...names);
    expect(await Promise.all(names.map(name => run(name)))).toEqual(names);
  });

  it('等着的时间不算进让出时限，要求立即转后台的轮到了才转', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (const name of ['zz_long', 'zz_now']) register(name, { background: { yieldSeconds: 30 } });
    approve('a', 'zz_long', 'zz_now');
    const returned: string[] = [];
    const calls = [run('a'), run('zz_now', {}, { runInBackground: true }), run('zz_long')].map((call, i) =>
      call.then(content => {
        returned.push(['a', 'zz_now', 'zz_long'][i]);
        return content;
      }),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(log).toEqual(['问 a', '做 a']);
    finish('a');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(returned).toEqual(['a', 'zz_now']);
    finish('zz_long');
    expect(await calls[2]).toBe('zz_long');
  });

  it('手动转后台只管轮到了的：在跑的转走，排在后面的随后在前台开始', async () => {
    for (const name of ['zz_first', 'zz_second']) register(name, { background: {} });
    approve('zz_first', 'zz_second');
    const calls = ['zz_first', 'zz_second'].map(name => run(name));
    await macrotask();
    const tasks = Reflect.get(registry, 'tasks') as BackgroundTasks;
    expect(tasks.moveToBackground('s', 'zz_second')).toBe(0);
    expect(tasks.moveToBackground('s')).toBe(1);
    expect(JSON.parse(await calls[0])).toMatchObject({ status: 'running' });
    await macrotask();
    expect(log.slice(-2)).toEqual(['问 zz_second', '做 zz_second']);
    finish('zz_first', 'zz_second');
    expect(await calls[1]).toBe('zz_second');
  });
});

describe('轮到时告诉交来的一方（onStart）', () => {
  /** 轮到 name 时记一笔「轮 name」，等 told 才返回 */
  const watched = (name: string, told: Promise<void> = Promise.resolve()) =>
    run(name, {
      onStart: () => {
        log.push(`轮 ${name}`);
        return told;
      },
    });

  it('不用等的在 execute 被调的同一拍里就轮到，排着的到前面的都返回了才轮到；它返回了才往下做', async () => {
    const told = deferred<void>();
    approve('a', 'b');
    const calls = [watched('a', told.promise), watched('b')];
    expect(log).toEqual(['轮 a']);
    await macrotask();
    expect(log, '还没返回').toEqual(['轮 a']);
    told.resolve();
    await macrotask();
    expect(log.splice(0)).toEqual(['轮 a', '问 a', '做 a']);
    finish('a', 'b');
    await Promise.all(calls);
    expect(log).toEqual(['完 a', '轮 b', '问 b', '做 b', '完 b']);
  });

  it('只管交来的那一次：处理函数收到的上下文里没有它，带着上下文再调的不再触发', async () => {
    let given: ToolCallContext | undefined;
    register('zz_outer', {
      handler: async (_args, ctx) => {
        given = ctx;
        return (await registry.execute('a', {}, ctx)).content;
      },
    });
    approve('zz_outer', 'a');
    finish('a');
    expect(await watched('zz_outer')).toBe('a');
    expect(given).not.toHaveProperty('onStart');
    expect(log.filter(line => line.startsWith('轮'))).toEqual(['轮 zz_outer']);
  });

  it('没轮到就停下的不调', async () => {
    const turn = new AbortController();
    approve('a');
    const onStart = vi.fn(async () => {});
    const calls = [run('a', { signal: turn.signal }), run('b', { signal: turn.signal, onStart })];
    turn.abort();
    expect(await calls[1]).toBe(refused('回合已中止，未执行'));
    expect(onStart).not.toHaveBeenCalled();
    finish('a');
    await calls[0];
  });
});

describe('等着时当场收掉', () => {
  it('这一轮停下：回「回合已中止」，不等在做的那次、不问守卫', async () => {
    const turn = new AbortController();
    approve('a');
    const calls = ['a', 'b', 'r1'].map(name => run(name, { signal: turn.signal }));
    await macrotask();
    turn.abort();
    for (const call of calls.slice(1)) expect(await call).toBe(refused('回合已中止，未执行'));
    expect(log).toEqual(['问 a', '做 a']);
    finish('a');
    await calls[0];
  });

  it('工具服务停用：回它正在停用，不等在做的那次、不问守卫', async () => {
    const life = new AbortController();
    Reflect.set(
      registry,
      'tasks',
      new BackgroundTasks({
        logger: silentLogger(),
        events: { emit: async () => {} },
        limits: () => DEFAULT_LIMITS,
        signal: life.signal,
        gateway: { present: true },
        memory: NO_MEMORY,
      }),
    );
    approve('a');
    const calls = ['a', 'b'].map(name => run(name, { signal: new AbortController().signal }));
    await macrotask();
    life.abort();
    expect(await calls[1]).toBe(refused('工具注册表正在停用，未执行'));
    expect(log).toEqual(['问 a', '做 a']);
    finish('a');
    await calls[0];
  });
});

describe('不排的', () => {
  it.each<[string, Partial<ToolCallRequest>]>([
    ['别的回合的', { turnId: 't2' }],
    ['不在回合里的', { turnId: undefined, inbound: undefined }],
  ])('%s：不等前面的，也不挡后面的', async (_what, request) => {
    register('zz_other');
    approve('a', 'zz_other', 'b');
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
    const names = ['a', 'b', 'c'];
    approve(...names);
    const calls = names.map(name => run(name, { turnId: undefined, inbound: undefined }));
    await macrotask();
    expect(log.slice(3)).toEqual(['做 a', '做 b', '做 c']);
    finish(...names);
    await Promise.all(calls);
  });

  it.each([
    ['普通的', {}],
    ['可转后台的', { background: {} }],
  ])('%s处理函数里带着收到的上下文再调的：不等自己，也不挡后面的；后面的照旧等外面那次', async (_what, spec) => {
    register('zz_outer', {
      ...spec,
      handler: async (_args, ctx) => {
        log.push('做 zz_outer');
        const { content } = await registry.execute('a', {}, ctx);
        await at(work, 'zz_outer').promise;
        return `外 ${content}`;
      },
    });
    approve('zz_outer', 'a', 'b');
    finish('a', 'b');
    const calls = ['zz_outer', 'b'].map(name => run(name));
    await macrotask();
    expect(log).toEqual(['问 zz_outer', '做 zz_outer', '问 a', '做 a', '完 a']);
    finish('zz_outer');
    expect(await Promise.all(calls)).toEqual(['外 a', 'b']);
  });

  it('转到后台之后，它的处理函数里再调的：不等后面还在做的，也不挡再后面的', async () => {
    const go = deferred<void>();
    register('zz_outer', {
      background: {},
      handler: async (_args, ctx) => {
        await go.promise;
        return (await registry.execute('a', {}, ctx)).content;
      },
    });
    approve('zz_outer', 'a', 'b', 'c');
    await run('zz_outer', {}, { runInBackground: true });
    const calls = [run('b')];
    await macrotask();
    go.resolve();
    await macrotask();
    expect(log.slice(-2)).toEqual(['问 a', '做 a']);
    calls.push(run('c'));
    finish('b');
    await macrotask();
    expect(log.slice(-3)).toEqual(['完 b', '问 c', '做 c']);
    finish('a', 'c');
    await Promise.all(calls);
  });

  it('套了几层的：里层做完之后，外层再调仍认得出是它自己', async () => {
    const through = (...names: string[]) => ({
      handler: async (_args: Record<string, unknown>, ctx: ToolCallContext) => {
        for (const name of names) await registry.execute(name, {}, ctx);
        return 'ok';
      },
    });
    register('zz_mid', through('a'));
    register('zz_outer', through('zz_mid', 'b'));
    approve('zz_outer', 'zz_mid', 'a', 'b');
    finish('a', 'b');
    void run('zz_outer');
    await macrotask();
    expect(log.slice(-2)).toEqual(['做 b', '完 b']);
  });

  it('没有 callId 的几次照样排：没有不等于相同', async () => {
    approve('a', 'b');
    const calls = ['a', 'b'].map(name => run(name, { callId: undefined }));
    await macrotask();
    expect(log).toEqual(['问 a', '做 a']);
    finish('a', 'b');
    await Promise.all(calls);
  });

  it('一个回合的都返回之后不留记录', async () => {
    approve('a', 'b');
    finish('a', 'b');
    await Promise.all([run('a'), run('b')]);
    await macrotask();
    expect(Reflect.get(registry, 'unreturned')).toEqual(new Map());
    expect(Reflect.get(registry, 'handling')).toEqual(new Set());
  });
});
