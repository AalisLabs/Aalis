import { describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  lifecycle,
  provide,
  type Report,
} from '../../packages/kernel/src/index.js';
import { Reporter } from '../../packages/kernel/src/resources/report.js';
import { deferred } from '../helpers/deferred.js';

// 内核不认识日志器：它吞掉的错误与经过叙述都从宿主给的一个出口出去，说的是哪个实例由 scope 给出。

type Line = [level: string, scope: string, message: string, ...args: unknown[]];
const recording =
  (lines: Line[]): Report =>
  (...line) =>
    void lines.push(line);

describe('KernelOptions.report：内核往外报的唯一出口', () => {
  it('scope 是这条报告说的是谁：内核自己起停的是空串，说某个实例的是它的实例 id，没有别的名字', async () => {
    const lines: Line[] = [];
    const boom = new Error('boom');
    const kernel = new Kernel({ report: recording(lines) });
    await kernel.plugins.register(
      definePlugin({
        name: 'p1',
        uses: { lifecycle },
        apply: ({ lifecycle }) =>
          void lifecycle.use.onDispose(() => {
            throw boom;
          }, 'tidy'),
      }),
    );
    await kernel.stop();

    expect(lines).toContainEqual(['info', '', '正在停止...']);
    expect(lines).toContainEqual(['info', '', '已停止']);
    // 管理器说它的经过、内核吞掉的它的清理抛错（抛出的值原样跟在内容后面）都在这个实例名下
    expect(lines.filter(([, scope]) => scope === 'p1')).toEqual([
      ['info', 'p1', '插件已注册: p1'],
      ['info', 'p1', '插件已激活: p1'],
      ['warn', 'p1', 'DisposableChain: dispose 抛出，已忽略 [tidy]:', boom],
    ]);
    expect(new Set(lines.map(([, scope]) => scope))).toEqual(new Set(['', 'p1']));
  });

  it('插件管理器说哪个实例就记在哪个实例 id 名下：登记、启停、卸载、被拒、回到等待、激活失败', async () => {
    const lines: Line[] = [];
    const boom = new Error('boom');
    const T = defineService<object>('t');
    const kernel = new Kernel({ report: recording(lines) });
    const withdraw = kernel.bind({ provide }).provide.use(T, {});
    const plain = (name: string) => definePlugin({ name, apply() {} });
    const { plugins } = kernel;

    await plugins.register(plain('a'));
    expect(plugins.register(plain('a'))).toBe(false);
    await plugins.register(plain('b'), 'b:off', { disabled: true });
    await plugins.enable('b:off');
    await plugins.disable('b:off');
    expect(plugins.reload('b:off', { definition: { name: 'b', apply: 1 } as never })).toBe(false);
    await plugins.unload('b:off');
    expect(plugins.enable('nobody')).toBe(false);
    await plugins.register(definePlugin({ name: 'needs', uses: { t: T }, apply() {} }));
    withdraw();
    await plugins.register(
      definePlugin({
        name: 'broken',
        apply() {
          throw boom;
        },
      }),
    );

    const about = (scope: string) =>
      lines.filter(line => line[1] === scope).map(([level, , ...rest]) => [level, ...rest]);
    expect(about('a')).toEqual([
      ['info', '插件已注册: a'],
      ['info', '插件已激活: a'],
      ['warn', '实例 id "a" 已被占用，跳过'],
    ]);
    expect(about('b:off')).toEqual([
      ['info', '插件已注册(禁用): b:off'],
      ['info', '插件已启用: b:off'],
      ['info', '插件已激活: b:off'],
      ['info', '插件已禁用: b:off'],
      ['warn', 'reload: 插件 "b:off" 的新定义无效，不重载:', expect.any(Error)],
      ['info', '插件已卸载: b:off'],
    ]);
    expect(about('nobody')).toEqual([['debug', 'enable: 插件 "nobody" 不在注册表']]);
    expect(about('needs')).toEqual([
      ['info', '插件已注册: needs'],
      ['info', '插件已激活: needs'],
      ['info', '依赖 "t" 不可用，插件回到等待: needs'],
    ]);
    expect(about('broken')).toEqual([
      ['info', '插件已注册: broken'],
      ['error', '插件 "broken" 激活失败:', boom],
    ]);
    expect(new Set(lines.map(([, scope]) => scope))).toEqual(new Set(['', 'a', 'b:off', 'nobody', 'needs', 'broken']));
    await kernel.stop();
  });

  it('定义或登记选项无效被拒的登记：给了实例 id 的记在它名下，没给的记在空串名下', async () => {
    const lines: Line[] = [];
    const kernel = new Kernel({ report: recording(lines) });
    const invalid = { name: 'bad', apply: 1 } as never;
    expect(kernel.plugins.register(invalid)).toBe(false);
    expect(kernel.plugins.register(invalid, 'bad:second')).toBe(false);
    await kernel.stop();
    expect(lines.filter(([level]) => level === 'error')).toEqual([
      ['error', '', '插件的定义或登记选项无效，拒绝注册:', expect.any(Error)],
      ['error', 'bad:second', '插件的定义或登记选项无效，拒绝注册:', expect.any(Error)],
    ]);
  });

  it('required 依赖互相等的一组不是某一个实例的事：记在空串名下', async () => {
    const lines: Line[] = [];
    const ping = defineService<object>('ping');
    const pong = defineService<object>('pong');
    const kernel = new Kernel({ report: recording(lines) });
    await kernel.plugins.register(
      definePlugin({ name: 'seed', uses: { provide }, apply: ({ provide }) => void provide.use(ping, {}) }),
    );
    await kernel.plugins.register(
      definePlugin({ name: 'a', uses: { ping, provide }, apply: ({ provide }) => void provide.use(pong, {}) }),
    );
    // b 要 a 的 pong，自己也提供 a 所依赖的 ping：a 与 b 两边都是 required
    await kernel.plugins.register(
      definePlugin({ name: 'b', uses: { pong, provide }, apply: ({ provide }) => void provide.use(ping, {}) }),
    );
    await kernel.stop();
    expect(lines.filter(([, , message]) => message.includes('互相等')).map(([level, scope]) => [level, scope])).toEqual(
      [['warn', '']],
    );
  });

  it('以另一个实例 id 登记的，记在那个实例 id 名下', async () => {
    const lines: Line[] = [];
    const S = defineService<object>('s');
    const kernel = new Kernel({ report: recording(lines) });
    await kernel.plugins.register(
      definePlugin({ name: 'p1', uses: { provide }, apply: ({ provide }) => void provide.use(S, {}) }),
      'p1:second',
    );
    expect(lines).toContainEqual(['debug', 'p1:second', '服务已注册: s']);
    await kernel.stop();
  });

  it('登记的同步段里不调出口：插件管理器发出的推迟一个微任务，一次激活里内核当场报的不推迟，同一个实例名下两种都有', async () => {
    const lines: Line[] = [];
    const S = defineService<object>('s');
    const kernel = new Kernel({ report: recording(lines) });
    let atProvide: Line[] = [];
    const before = lines.length;
    const landing = kernel.plugins.register(
      definePlugin({
        name: 'p1',
        uses: { provide },
        apply: ({ provide }) => {
          const sofar = lines.length;
          provide.use(S, {});
          atProvide = lines.slice(sofar);
        },
      }),
    );
    expect(lines.slice(before)).toEqual([]);
    // 恰好晚一个微任务：登记返回后紧跟着排的微任务执行时，「插件已注册」已经交出
    let atNextMicrotask: Line[] = [];
    queueMicrotask(() => {
      atNextMicrotask = lines.slice(before);
    });
    expect(await landing).toBe(true);
    expect(atNextMicrotask).toContainEqual(['info', 'p1', '插件已注册: p1']);
    expect(atProvide).toEqual([['debug', 'p1', '服务已注册: s']]);
    await kernel.stop();
  });

  it('初始化途中被定下要关、之后 apply 拒绝：在这个实例名下报一条 debug，拒绝的原值跟在后面，不报成激活失败', async () => {
    const lines: Line[] = [];
    const boom = new Error('boom');
    const kernel = new Kernel({ report: recording(lines) });
    const entered = deferred();
    const gate = deferred();
    const registering = kernel.plugins.register(
      definePlugin({
        name: 'p1',
        apply() {
          entered.resolve();
          return gate.promise;
        },
      }),
    );
    await entered.promise;
    const disabling = kernel.plugins.disable('p1');
    gate.reject(boom);
    await Promise.all([registering, disabling]);
    await kernel.stop();
    expect(lines).toContainEqual(['debug', 'p1', '插件 "p1" 激活中止，此前已被定下要关:', boom]);
    expect(lines.filter(([level]) => level === 'error')).toEqual([]);
  });

  it('初始化途中被定下要关、之后 apply 照常返回，或 apply 里必需的服务不可用：各在这个实例名下报一条 debug', async () => {
    const lines: Line[] = [];
    const S = defineService<{ call(): void }>('s');
    const kernel = new Kernel({ report: recording(lines) });
    const off = kernel.bind({ provide }).provide.use(S, { call() {} });
    const entered = deferred();
    const gate = deferred();
    const registering = kernel.plugins.register(
      definePlugin({
        name: 'slow',
        apply() {
          entered.resolve();
          return gate.promise;
        },
      }),
    );
    await entered.promise;
    const disabling = kernel.plugins.disable('slow');
    gate.resolve();
    await Promise.all([registering, disabling]);
    await kernel.plugins.register(
      definePlugin({
        name: 'retry',
        uses: { s: S },
        apply({ s }) {
          off();
          s.use.call();
        },
      }),
    );
    await kernel.stop();
    expect(lines.filter(([level, scope]) => level === 'debug' && (scope === 'slow' || scope === 'retry'))).toEqual([
      ['debug', 'slow', '插件 "slow" 激活期间已被定下要关，本次激活不再写结局'],
      ['debug', 'retry', '插件 "retry" 初始化期间 required 服务不可用（缺 "s"），清理后等待依赖恢复'],
    ]);
  });
});

describe('Reporter：内核内部带着出处往出口报的那一面', () => {
  it('四个级别各自原样交出级别、出处、内容与附带的值，不把出口的返回值交回', () => {
    const lines: Line[] = [];
    // 出口返回一个数：内核的各处把报告写成箭头函数的返回值、交回要等的地方，这个值不能漏出去
    const reporter = new Reporter((...line) => lines.push(line), 'seat');
    const extra = new Error('x');
    const levels = ['debug', 'info', 'warn', 'error'] as const;
    expect(levels.map(level => reporter[level]('m', extra, 1))).toEqual([undefined, undefined, undefined, undefined]);
    expect(lines).toEqual(levels.map(level => [level, 'seat', 'm', extra, 1]));
  });
});
