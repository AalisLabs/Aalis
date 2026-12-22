import { describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  lifecycle,
  type PluginDefinition,
  provide,
} from '../../packages/kernel/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { faultsIn, recordSignals } from '../helpers/signals.js';

// 管理动作返回值的统一口径（PluginManagerService 的 JSDoc）：
//   当场返回 false = 主体不在注册表、本次动作被状态 / 政策规则挡下，或入参校验不过；其余受理，返回做完时兑现 true 的 Promise，含幂等。
// 本文件测五个动作的返回值与 register 被拒时的信号。

function silentApp(): Kernel {
  return new Kernel({ report() {} });
}

const plugin = (name: string): PluginDefinition => definePlugin({ name, apply() {} });

describe('返回值的形状（规则 15、16）', () => {
  it('受理了的返回 Promise，做完兑现 true；被拒的当场返回 false，不是 Promise', async () => {
    const app = silentApp();
    const acts = [
      () => app.plugins.register(plugin('p')),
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
    const app = new Kernel({ report() {} });
    expect(await app.plugins.register(plugin('p'), undefined, { disabled: true })).toBe(true);
    expect(app.plugins.getPlugin('p')?.state).toBe('disabled');
    await app.stop();
  });

  it('实例 id 与宿主根的 id（root）或位次（空串）相同：false + 报一次 + 不登记，与重名同一代号（规则 15）', async () => {
    const { report, signals } = recordSignals();
    const app = new Kernel({ report });

    expect(app.plugins.register(plugin('root'))).toBe(false);
    expect(app.plugins.register(plugin(''))).toBe(false);
    expect(app.plugins.register(plugin('p'), 'root')).toBe(false);
    expect(app.plugins.register(plugin('p'), '')).toBe(false);
    expect(app.plugins.getStatus()).toEqual([]);

    await macrotask(); // 管理器的信号推迟一个微任务交给宿主
    expect(faultsIn(signals)).toEqual([
      { code: 'instance-occupied', instance: 'root' },
      { code: 'instance-occupied', instance: '' },
      { code: 'instance-occupied', instance: 'root' },
      { code: 'instance-occupied', instance: '' },
    ]);
    await app.stop();
  });

  it('名字与实例 id 的写法不限：带冒号的、与对象原型成员同名的照收（规则 15）', async () => {
    const app = silentApp();
    expect(await app.plugins.register(plugin('a:b'))).toBe(true);
    expect(await app.plugins.register(plugin('constructor'))).toBe(true);
    expect(await app.plugins.register(plugin('p'), '__proto__')).toBe(true);
    expect(app.plugins.getStatus().map(s => [s.instanceId, s.name, s.state])).toEqual([
      ['a:b', 'a:b', 'active'],
      ['constructor', 'constructor', 'active'],
      ['__proto__', 'p', 'active'],
    ]);
    expect(app.plugins.getPlugin('toString')).toBeUndefined();
    await app.stop();
  });

  it('手写 uses 非描述符：false + 报定义无效，不登记（规则 15；接口约定「描述符」）', async () => {
    const { report, signals } = recordSignals();
    const app = new Kernel({ report });

    expect(
      app.plugins.register({
        name: 'bad-uses',
        uses: { x: 'not-a-descriptor' },
        apply() {},
      } as unknown as PluginDefinition),
    ).toBe(false);
    expect(app.plugins.getPlugin('bad-uses')).toBeUndefined();
    await macrotask(); // 管理器的信号推迟一个微任务交给宿主
    expect(signals.filter(signal => signal.code === 'plugin-register-invalid')).toEqual([
      {
        code: 'plugin-register-invalid',
        instance: '',
        error: expect.objectContaining({ code: 'plugin-uses-invalid-descriptor', plugin: 'bad-uses', key: 'x' }),
      },
    ]);
    await app.stop();
  });
});

describe('register 被拒时的信号', () => {
  it('定义无效、重名与停机中被拒各报对应的代号', async () => {
    const { report, signals } = recordSignals();
    const app = new Kernel({ report });
    expect(await app.plugins.register(plugin('p'))).toBe(true);

    expect(app.plugins.register({ name: 'no-apply' } as PluginDefinition), '定义校验失败').toBe(false);
    expect(app.plugins.register(plugin('p')), '重名').toBe(false);
    const stopping = app.stop();
    expect(app.plugins.register(plugin('late')), '停机中').toBe(false);
    await stopping;

    const refusals = signals.filter(
      ({ code }) => code === 'plugin-register-invalid' || code === 'instance-occupied' || code === 'action-refused',
    );
    expect(refusals).toEqual([
      {
        code: 'plugin-register-invalid',
        instance: '',
        error: expect.objectContaining({ code: 'plugin-apply-not-function', plugin: 'no-apply' }),
      },
      { code: 'instance-occupied', instance: 'p' },
      { code: 'action-refused', action: 'register', instance: 'late', reason: 'stopping' },
    ]);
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

describe('已经启用的登记上再调 enable（规则 15）', () => {
  it('还缺服务、没有排着的评估：当场看这条登记，没起激活就兑现；这次调用之后服务才来、起的那一次不归它等', async () => {
    const app = silentApp();
    const DEP = defineService<object>('t:plugin-manager-returns:dep');
    const gate = deferred();
    const root = app.bind({ provide });
    await app.plugins.register(definePlugin({ name: 'user', uses: { dep: DEP }, apply: () => gate.promise }));
    expect(app.plugins.getPlugin('user')?.state).toBe('pending');
    const enabling = app.plugins.enable('user');
    let answered = false;
    void Promise.resolve(enabling).then(() => {
      answered = true;
    });
    root.provide.use(DEP, {});
    await macrotask();
    expect({ state: app.plugins.getPlugin('user')?.state, answered }).toEqual({ state: 'activating', answered: true });
    expect(await enabling).toBe(true);
    gate.resolve();
    await app.stop();
  });

  it('还缺服务、有一遍评估排着：等那一遍做完再看；调用之后、那一遍做之前服务来了，那一遍起的这一次归它等', async () => {
    const app = silentApp();
    const DEP = defineService<object>('t:plugin-manager-returns:dep-queued');
    const gate = deferred();
    const root = app.bind({ provide });
    await app.plugins.register(definePlugin({ name: 'user', uses: { dep: DEP }, apply: () => gate.promise }));
    // 发布一个不相干的服务：排上一遍评估
    root.provide.use(defineService<object>('t:plugin-manager-returns:other'), {});
    const enabling = app.plugins.enable('user');
    let answered = false;
    void Promise.resolve(enabling).then(() => {
      answered = true;
    });
    root.provide.use(DEP, {});
    await macrotask();
    expect({ state: app.plugins.getPlugin('user')?.state, answered }).toEqual({ state: 'activating', answered: false });
    gate.resolve();
    expect(await enabling).toBe(true);
    await app.stop();
  });
});

describe('管理动作的 false 分支与停用着的登记', () => {
  it('主体不在注册表：四个动作都是 false，且各报一条（规则 15）', async () => {
    const { report, signals } = recordSignals();
    const app = new Kernel({ report });
    expect(app.plugins.enable('nobody')).toBe(false);
    expect(app.plugins.disable('nobody')).toBe(false);
    expect(app.plugins.reload('nobody')).toBe(false);
    expect(app.plugins.unload('nobody')).toBe(false);
    await macrotask(); // 管理器的信号推迟一个微任务交给宿主
    expect(signals.filter(signal => signal.code === 'action-refused')).toEqual([
      { code: 'action-refused', instance: 'nobody', action: 'enable', reason: 'absent' },
      { code: 'action-refused', instance: 'nobody', action: 'disable', reason: 'absent' },
      { code: 'action-refused', instance: 'nobody', action: 'reload', reason: 'absent' },
      { code: 'action-refused', instance: 'nobody', action: 'unload', reason: 'absent' },
    ]);
    await app.stop();
  });

  it('停机进行中：disabled 态的 reload 同样为 false，不换定义（规则 16、17）', async () => {
    const app = silentApp();
    const original = plugin('p');
    await app.plugins.register(original, undefined, { disabled: true });
    const stopping = app.stop();
    const reloaded = await app.plugins.reload('p', { definition: plugin('p') });
    await stopping;
    expect(reloaded).toBe(false);
    expect(app.plugins.getPlugin('p')).toMatchObject({ state: 'disabled', definition: original });
  });

  it('disable 清掉上一次激活失败的 failure（规则 17）', async () => {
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
    expect(app.plugins.getPlugin('p')).toMatchObject({ state: 'error', failure: new Error('boom') });
    expect(await app.plugins.disable('p')).toBe(true);
    expect(app.plugins.getPlugin('p')?.state).toBe('disabled');
    expect(app.plugins.getPlugin('p')?.failure).toBeUndefined();
    expect(app.plugins.getStatus()[0].failure).toBeUndefined();
    await app.stop();
  });

  it('卸载在途（正在关）：enable / disable 为 false、各报一条（被卸载的登记对管理路径单向）（规则 15、17）', async () => {
    const { report, signals } = recordSignals();
    const app = new Kernel({ report });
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
    expect(signals.filter(signal => signal.code === 'action-refused')).toEqual([
      { code: 'action-refused', instance: 'p', action: 'enable', reason: 'unloading' },
      { code: 'action-refused', instance: 'p', action: 'disable', reason: 'unloading' },
    ]);
    await app.stop();
  });
});

describe('拒收信号带的错误', () => {
  it('定义校验失败、新定义校验失败：信号带着抛出的原错误', async () => {
    const { report, signals } = recordSignals();
    const app = new Kernel({ report });
    const definitionError = new Error('uses 读取失败');
    const updateError = new Error('新定义的 uses 读取失败');
    const odd = (error: Error) =>
      ({
        name: 'odd',
        get uses(): never {
          throw error;
        },
        apply() {},
      }) as unknown as PluginDefinition;
    expect(app.plugins.register(odd(definitionError))).toBe(false);
    expect(await app.plugins.register(plugin('live'))).toBe(true);
    expect(app.plugins.reload('live', { definition: odd(updateError) })).toBe(false);
    await macrotask(); // 管理器的信号推迟一个微任务交给宿主
    expect(faultsIn(signals)).toEqual([
      { code: 'plugin-register-invalid', instance: '', error: definitionError },
      { code: 'plugin-reload-invalid', instance: 'live', error: updateError },
    ]);
    expect(signals.find(signal => signal.code === 'plugin-register-invalid')?.error).toBe(definitionError);
    expect(signals.find(signal => signal.code === 'plugin-reload-invalid')?.error).toBe(updateError);
    await app.stop();
  });
});
