import { describe, expect, it } from 'vitest';
import { App, definePlugin, LogHub, lifecycle, type PluginDefinition } from '../../packages/core/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';

// 管理动作返回值的统一口径（PluginManagerService 的 JSDoc）：
//   当场返回 false = 主体不在注册表、本次动作被状态 / 政策规则挡下，或入参校验不过；其余受理，返回做完时兑现 true 的 Promise，含幂等。
// 本文件测五个动作的返回值、register 被拒时的日志级别，与 App.plugin 的转发。

function silentApp(): App {
  return new App({ logLevel: 'error' });
}

const plugin = (name: string, extra: Partial<Pick<PluginDefinition, 'reusable'>> = {}): PluginDefinition =>
  definePlugin({ name, apply() {}, ...extra });

describe('返回值的形状（规则 15、16）', () => {
  it('受理了的返回 Promise，做完兑现 true；被拒的当场返回 false，不是 Promise', async () => {
    const app = silentApp();
    const acts = [
      () => app.plugin(plugin('p')),
      () => app.plugins.disable('p'),
      () => app.plugins.reload('p'),
      () => app.plugins.enable('p'),
      () => app.plugins.reload('p'),
      () => app.plugins.unload('p'),
      () => app.plugins.register(plugin('p')),
    ];
    for (const act of acts) {
      const accepted = act();
      expect(accepted).toBeInstanceOf(Promise);
      expect(await accepted).toBe(true);
    }
    await app.stop();
    for (const act of acts) expect(act()).toBe(false);
  });
});

describe('register 的返回值', () => {
  it('注册为 disabled 态也是登记（true）（规则 15、17）', async () => {
    const app = new App({ logLevel: 'error' });
    expect(await app.plugins.register(plugin('p'), undefined, undefined, { disabled: true })).toBe(true);
    expect(app.plugins.getPlugin('p')?.state).toBe('disabled');
    await app.stop();
  });

  it('App.plugin 透传 register 的结果（规则 15）', async () => {
    const app = silentApp();
    expect(await app.plugin(plugin('p'))).toBe(true);
    expect(app.plugin(plugin('p'))).toBe(false);
    await app.stop();
  });

  it('手写缺 name / 空串 / 危险键 / 带实例后缀 / 宿主根的 id：false + error 一次 + 不登记（规则 15）', async () => {
    const hub = new LogHub();
    const lines: string[] = [];
    hub.onEntry(e => lines.push(`${e.level}:${e.message}`));
    const app = new App({ logLevel: 'warn', logHub: hub });

    // 手写对象绕过 definePlugin：类型上缺 name，运行期必须拒登记
    expect(app.plugins.register({ apply() {} } as unknown as PluginDefinition)).toBe(false);
    expect(app.plugins.register({ name: '', apply() {} })).toBe(false);
    expect(app.plugins.register({ name: 'constructor', apply() {} })).toBe(false);
    expect(app.plugins.register({ name: 'a:b', apply() {} })).toBe(false);
    expect(app.plugins.register({ name: 'root', apply() {} })).toBe(false);

    expect(app.plugins.getStatus()).toEqual([]);
    expect(JSON.parse(JSON.stringify(app.plugins.getStatus()))).toEqual([]);

    await macrotask(); // 管理器的日志推迟一个微任务交给宿主
    const errors = lines.filter(l => l.startsWith('error:') && l.includes('拒绝注册'));
    expect(errors, '每个非法定义恰好 error 一次').toHaveLength(5);
    await app.stop();
  });

  it('App.plugin 对手写缺 name 同样返回 false、不登记（规则 15）', async () => {
    const app = silentApp();
    expect(app.plugin({ apply() {} } as unknown as PluginDefinition)).toBe(false);
    expect(app.plugins.getStatus()).toEqual([]);
    await app.stop();
  });

  it('非法 instanceId：false + error；合法多实例仍 true（规则 15）', async () => {
    const hub = new LogHub();
    const lines: string[] = [];
    hub.onEntry(e => lines.push(`${e.level}:${e.message}`));
    const app = new App({ logLevel: 'warn', logHub: hub });
    const reusable = plugin('q', { reusable: true });

    expect(app.plugins.register(reusable, {}, '')).toBe(false);
    expect(app.plugins.register(reusable, {}, 'constructor')).toBe(false);
    expect(await app.plugins.register(reusable, {}, 'q:second')).toBe(true);
    expect(app.plugins.getPlugin('q:second')?.state).toBe('active');
    expect(app.plugins.getPlugin('')).toBeUndefined();
    expect(app.plugins.getPlugin('constructor')).toBeUndefined();

    const errors = lines.filter(l => l.startsWith('error:') && l.includes('拒绝注册'));
    expect(errors, '空串与危险键各 error 一次').toHaveLength(2);
    expect(errors.some(l => l.includes('缺少合法 instanceId'))).toBe(true);
    expect(errors.some(l => l.includes('危险键') && l.includes('instanceId'))).toBe(true);
    await app.stop();
  });

  it('手写 uses 非描述符：false + error，不登记（规则 15；接口约定「描述符」）', async () => {
    const hub = new LogHub();
    const lines: string[] = [];
    hub.onEntry(e => lines.push(`${e.level}:${e.message}`));
    const app = new App({ logLevel: 'warn', logHub: hub });

    expect(
      app.plugins.register({
        name: 'bad-uses',
        uses: { x: 'not-a-descriptor' },
        apply() {},
      } as unknown as PluginDefinition),
    ).toBe(false);
    expect(app.plugins.getPlugin('bad-uses')).toBeUndefined();
    await macrotask(); // 管理器的日志推迟一个微任务交给宿主
    expect(
      lines.filter(l => l.startsWith('error:') && l.includes('拒绝注册') && l.includes('不是服务描述符')),
    ).toHaveLength(1);
    await app.stop();
  });
});

describe('register 被拒时的日志级别', () => {
  it('实例因此不会运行的记 error；重名的重复注册只是被忽略，记 warn；停机中被拒记 debug', async () => {
    const hub = new LogHub();
    const lines: string[] = [];
    hub.onEntry(e => lines.push(`${e.level}:${e.message}`));
    const app = new App({ logLevel: 'debug', logHub: hub });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(await app.plugins.register(plugin('p'))).toBe(true);

    expect(app.plugins.register({ name: '', apply() {} }), '定义校验失败').toBe(false);
    expect(app.plugins.register(plugin('p'), {}, 'p:second'), '未声明 reusable').toBe(false);
    expect(app.plugins.register(plugin('c'), cyclic), '配置无法拷贝').toBe(false);
    expect(app.plugins.register(plugin('p')), '重名').toBe(false);
    const stopping = app.stop();
    expect(app.plugins.register(plugin('late')), '停机中').toBe(false);
    await stopping;

    const refusals = lines.filter(l => /拒绝注册|不允许多实例|已注册，跳过|停机态/.test(l)).map(l => l.split(':')[0]);
    expect(refusals).toEqual(['error', 'error', 'error', 'warn', 'debug']);
  });
});

describe('unload 的返回值（规则 15、17）', () => {
  it('不在注册表为 false；卸载完成为 true；join 在途卸载也是 true', async () => {
    const app = silentApp();
    expect(app.plugins.unload('nobody')).toBe(false);

    const gate = deferred();
    const cleaning = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => {
            cleaning.resolve();
            return gate.promise;
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('p')?.state).toBe('active');

    const first = app.plugins.unload('p');
    await cleaning.promise;
    // 卡在 onDispose 上：还在关，没离开注册表
    expect(app.plugins.getPlugin('p')?.state).toBe('deactivating');
    const second = app.plugins.unload('p'); // 撞上在途卸载：等那一次，不是拒绝
    gate.resolve();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(app.plugins.getPlugin('p')).toBeUndefined();
    await app.stop();
  });
});

describe('enable / disable / reload 的 false 分支与停用着的登记', () => {
  it('主体不在注册表：三个动作都是 false，且各记一条 debug 而非静默（规则 15）', async () => {
    const hub = new LogHub();
    const lines: string[] = [];
    hub.onEntry(e => lines.push(`${e.level}:${e.message}`));
    const app = new App({ logLevel: 'debug', logHub: hub });
    expect(app.plugins.enable('nobody')).toBe(false);
    expect(app.plugins.disable('nobody')).toBe(false);
    expect(app.plugins.reload('nobody')).toBe(false);
    await macrotask(); // 管理器的日志推迟一个微任务交给宿主
    expect(lines.filter(l => l.startsWith('debug:') && l.includes('"nobody" 不在注册表'))).toHaveLength(3);
    await app.stop();
  });

  it('停机进行中：disabled 态的 reload 同样为 false，不换配置（规则 16、17）', async () => {
    const app = silentApp();
    await app.plugins.register(plugin('p'), { v: 1 }, undefined, { disabled: true });
    const stopping = app.stop();
    const reloaded = await app.plugins.reload('p', { config: { v: 2 } });
    await stopping;
    expect(reloaded).toBe(false);
    expect(app.plugins.getPlugin('p')).toMatchObject({ state: 'disabled', config: { v: 1 } });
  });

  it('disable 清掉上一次激活失败的 error（规则 17）', async () => {
    const app = silentApp();
    await app.plugins.register(
      definePlugin({
        name: 'p',
        apply() {
          throw new Error('boom');
        },
      }),
    );
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('p')).toMatchObject({ state: 'error', error: 'boom' });
    expect(await app.plugins.disable('p')).toBe(true);
    expect(app.plugins.getPlugin('p')?.state).toBe('disabled');
    expect(app.plugins.getPlugin('p')?.error).toBeUndefined();
    expect(app.plugins.getStatus()[0].error).toBeUndefined();
    await app.stop();
  });

  it('卸载在途（正在关）：enable / disable 为 false（被卸载的登记对管理路径单向）（规则 15、17）', async () => {
    const app = silentApp();
    const gate = deferred();
    const cleaning = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => {
            cleaning.resolve();
            return gate.promise;
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    const unloading = app.plugins.unload('p');
    await cleaning.promise;
    expect(app.plugins.getPlugin('p')?.state).toBe('deactivating');
    expect(app.plugins.enable('p')).toBe(false);
    expect(app.plugins.disable('p')).toBe(false);
    gate.resolve();
    await unloading;
    await app.stop();
  });
});

describe('拒收日志的错误', () => {
  it('定义校验失败、配置无法拷贝、新配置无法拷贝：抛出的错误作日志的附加参数，不拼进消息', async () => {
    const calls: Array<{ message: string; args: unknown[] }> = [];
    const record = (message: string, ...args: unknown[]) => void calls.push({ message, args });
    const logger = { debug: record, info: record, warn: record, error: record, child: () => logger };
    const app = new App({ logger });
    const definitionError = new Error('uses 读取失败');
    const configError = new Error('配置读取失败');
    const throwing = (error: Error) => ({
      get bad(): never {
        throw error;
      },
    });
    const odd = {
      name: 'odd',
      get uses(): never {
        throw definitionError;
      },
      apply() {},
    } as unknown as PluginDefinition;
    expect(app.plugins.register(odd)).toBe(false);
    expect(app.plugins.register(plugin('cfg'), throwing(configError))).toBe(false);
    expect(await app.plugins.register(plugin('live'))).toBe(true);
    const updateError = new Error('新配置读取失败');
    expect(app.plugins.reload('live', { config: throwing(updateError) })).toBe(false);
    await macrotask(); // 管理器的日志推迟一个微任务交给宿主
    for (const error of [definitionError, configError, updateError]) {
      const call = calls.find(c => c.args.includes(error));
      expect(call, error.message).toBeDefined();
      expect(call?.message).not.toContain(error.message);
    }
    await app.stop();
  });
});
