import { describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  lifecycle,
  provide,
  type Report,
} from '../../packages/kernel/src/index.js';
import { Reporter } from '../../packages/kernel/src/infrastructure/report.js';
import { deferred } from '../helpers/deferred.js';

// 内核不认识日志器：它吞掉的错误与经过叙述都从宿主给的一个出口出去，记在谁名下由 scope 给出。

type Line = [level: string, scope: string, message: string, ...args: unknown[]];
const recording =
  (lines: Line[]): Report =>
  (...line) =>
    void lines.push(line);

describe('KernelOptions.report：内核往外报的唯一出口', () => {
  it('scope 是记在谁名下：内核自己起停的是空串，插件管理器的是 plugins，插件激活名下的是它的实例 id', async () => {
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
    expect(lines).toContainEqual(['info', 'plugins', '插件已注册: p1']);
    // 插件的清理抛错由内核吞掉，记在这个插件名下；抛出的值原样跟在内容后面
    expect(lines.filter(([, scope]) => scope === 'p1')).toEqual([
      ['warn', 'p1', 'DisposableChain: dispose 抛出，已忽略 [tidy]:', boom],
    ]);
    expect(new Set(lines.map(([, scope]) => scope))).toEqual(new Set(['', 'plugins', 'p1']));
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

  it('登记的同步段里不调出口：插件管理器的报告推迟一个微任务，插件名下的当场报', async () => {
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
    expect(atNextMicrotask).toContainEqual(['info', 'plugins', '插件已注册: p1']);
    expect(atProvide).toEqual([['debug', 'p1', '服务已注册: s']]);
    await kernel.stop();
  });

  it('初始化途中被定下要关、之后 apply 拒绝：报一条 debug，拒绝的原值跟在后面，不报成激活失败', async () => {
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
    expect(lines).toContainEqual(['debug', 'plugins', '插件 "p1" 激活中止，此前已被定下要关:', boom]);
    expect(lines.filter(([level]) => level === 'error')).toEqual([]);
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
