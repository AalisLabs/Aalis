import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  type Logger,
  lifecycle,
  provide,
  services,
} from '../../packages/kernel/src/index.js';
import { accepted } from '../helpers/accepted.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 激活开头：建激活记录、把条目写成 activating、挂上记录、记下它必需的服务在同一个同步段里做完，中间不执行外来代码。
// 之后头一处外来代码是装配函数（描述符的 bind）：里面发起的管理动作拿下的是本次激活，动作返回 true 时结果与返回值一致，
// 不留下注册表之外的活实例；调 apply 之前已被拿下的不再调 apply。宿主日志器的 child 在登记时派生：每次登记一次，激活时不调用。
//
// 装配函数只在打开开关之后第一次被调用时动手：先以禁用态登记，再打开开关、启用，动手的那一次就是这次激活的装配。

const svc = defineService<{ tag: string }>('aew:svc');

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

function makeApp(logger?: Logger): Kernel {
  const app = new Kernel({ logger: logger ?? silentLogger() });
  apps.push(app);
  return app;
}

/** 宿主根提供的一个服务，它的装配函数在打开开关后的第一次调用里执行 act */
function armedBind(app: Kernel, act: () => void) {
  let armed = false;
  const hooked = defineService<object, object>('aew:hooked', port => {
    if (armed) {
      armed = false;
      act();
    }
    return port.provider;
  });
  app.bind({ provide }).provide.use(hooked, {});
  return {
    hooked,
    arm: () => {
      armed = true;
    },
  };
}

/** 发布 svc 的插件 p：tag 写在定义里，applies 数它的 apply 被调用的次数 */
function provider(hooked: ReturnType<typeof armedBind>['hooked'], tag: string, applies: string[]) {
  return definePlugin({
    name: 'p',
    uses: { hooked, provide },
    apply({ provide }) {
      applies.push(tag);
      provide.use(svc, { tag });
    },
  });
}

const providersOf = (app: Kernel): string[] =>
  app
    .bind({ services })
    .services.use.inspect(svc)
    .map(item => item.contextId);

/** 记下每次 child 调用的作用域 */
function countingLogger(): { logger: Logger; scopes: string[] } {
  const scopes: string[] = [];
  const noop = (): void => {};
  const logger: Logger = {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child(scope) {
      scopes.push(scope);
      return logger;
    },
  };
  return { logger, scopes };
}

describe('激活开头不夹外来代码', () => {
  it('装配函数里卸载本插件：返回 true，注册表里没有它，它的服务不在线，apply 没有被调用（规则 15）', async () => {
    const app = makeApp();
    const applies: string[] = [];
    let unloading: Promise<boolean> | undefined;
    const { hooked, arm } = armedBind(app, () => {
      unloading = accepted(app.plugins.unload('p'));
    });
    await app.plugins.register(provider(hooked, '1', applies), undefined, { disabled: true });
    arm();
    await app.plugins.enable('p');
    expect(await unloading).toBe(true);
    expect(app.plugins.getStatus().map(item => item.instanceId)).toEqual([]);
    expect(providersOf(app)).toEqual([]);
    expect(applies).toEqual([]);
  });

  it('装配函数里停用本插件：返回 true，状态是 disabled，它的服务不在线（规则 15、17）', async () => {
    const app = makeApp();
    const applies: string[] = [];
    let disabling: Promise<boolean> | undefined;
    const { hooked, arm } = armedBind(app, () => {
      disabling = accepted(app.plugins.disable('p'));
    });
    await app.plugins.register(provider(hooked, '1', applies), undefined, { disabled: true });
    arm();
    await app.plugins.enable('p');
    expect(await disabling).toBe(true);
    expect(app.plugins.getStatus().map(item => item.state)).toEqual(['disabled']);
    expect(providersOf(app)).toEqual([]);
    expect(applies).toEqual([]);
  });

  it('装配函数里给本插件换定义：返回 true，在线的那一个实例跑的是新定义（规则 15）', async () => {
    const app = makeApp();
    const applies: string[] = [];
    let reloading: Promise<boolean> | undefined;
    const { hooked, arm } = armedBind(app, () => {
      reloading = accepted(app.plugins.reload('p', { definition: provider(hooked, '2', applies) }));
    });
    await app.plugins.register(provider(hooked, '1', applies), undefined, { disabled: true });
    arm();
    await app.plugins.enable('p');
    expect(await reloading).toBe(true);
    expect(app.plugins.getStatus().map(item => item.state)).toEqual(['active']);
    expect(providersOf(app)).toEqual(['p']);
    expect(app.bind({ svc }).svc.use.tag).toBe('2');
    expect(applies).toEqual(['2']);
  });

  it('装配函数里停机：stop 落定，这条登记由停机拿下（disposed），不是激活失败（规则 16、17）', async () => {
    const app = makeApp();
    const applies: string[] = [];
    let stopping: Promise<void> | undefined;
    const { hooked, arm } = armedBind(app, () => {
      stopping = app.stop();
    });
    await app.plugins.register(provider(hooked, '1', applies), undefined, { disabled: true });
    arm();
    await app.plugins.enable('p');
    await stopping;
    expect(app.plugins.getStatus().map(item => [item.state, item.failure])).toEqual([['disposed', undefined]]);
    expect(applies).toEqual([]);
  });

  it('装配函数里卸载它 required 依赖的提供者：依赖方回到 pending，apply 没有被调用（规则 8、15）', async () => {
    const app = makeApp();
    const dep = defineService<{ ping(): string }>('aew:dep');
    await app.plugins.register(
      definePlugin({
        name: 'u',
        uses: { provide },
        apply({ provide }) {
          provide.use(dep, { ping: () => 'pong' });
        },
      }),
    );
    let unloading: Promise<boolean> | undefined;
    const { hooked, arm } = armedBind(app, () => {
      unloading = accepted(app.plugins.unload('u'));
    });
    let applied = 0;
    const consumer = definePlugin({
      name: 'c',
      uses: { hooked, dep },
      apply() {
        applied++;
      },
    });
    await app.plugins.register(consumer, undefined, { disabled: true });
    arm();
    await app.plugins.enable('c');
    expect(await unloading).toBe(true);
    await pluginsSettled(app);
    expect(app.plugins.getStatus().map(item => [item.instanceId, item.state])).toEqual([['c', 'pending']]);
    expect(applied).toBe(0);
  });

  it('子日志器在登记时派生一次：启用、重启、换定义都不调用宿主日志器的 child（接口约定「基础服务」）', async () => {
    const { logger, scopes } = countingLogger();
    const app = makeApp(logger);
    const { hooked } = armedBind(app, () => {});
    const derived = (): number => scopes.filter(scope => scope === 'p').length;
    await app.plugins.register(provider(hooked, '1', []), undefined, { disabled: true });
    expect(derived()).toBe(1);
    await app.plugins.enable('p');
    await app.plugins.reload('p');
    await app.plugins.reload('p', { definition: provider(hooked, '2', []) });
    expect(app.plugins.getStatus().map(item => item.state)).toEqual(['active']);
    expect(derived()).toBe(1);
  });
});

describe('装配途中被拿下的激活照样算它必需服务的使用方', () => {
  it('装配函数里停用它必需的那家提供者：提供者开始关的时候它已经关完（规则 13）', async () => {
    const app = makeApp();
    let seen: string | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'b',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(svc, { tag: 'b' });
          lifecycle.use.signal.addEventListener('abort', () => {
            seen = app.plugins.getPlugin('a')?.state;
          });
        },
      }),
    );
    const { hooked, arm } = armedBind(app, () => void app.plugins.disable('b'));
    await app.plugins.register(definePlugin({ name: 'a', uses: { hooked, s: svc }, apply() {} }), undefined, {
      disabled: true,
    });
    arm();
    await app.plugins.enable('a');
    await pluginsSettled(app);
    expect(seen).toBe('pending');
  });
});
