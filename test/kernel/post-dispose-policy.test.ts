import { describe, expect, it, vi } from 'vitest';
import { defineService } from '../../packages/kernel/src/index.js';
import {
  bindActivationFixture,
  closeActivations,
  createActivationFixture,
  spawnActivation,
} from '../helpers/activation.js';
import { HubRegistry, hub } from '../helpers/hub.js';
import { faultsIn, recordSignals } from '../helpers/signals.js';

// ════════════════════════════════════════════════════════════
// 关闭标记设上之后的登记：实际能力与窄激活记录的行为契约。
// - 订阅类（provide/选择层 follow 与 watch/资源口 registrar 归属表/plugins.watch）：拒收、不留副作用；同一次激活只报一条，点名头一条被拒的
// - 清理类（onDispose）：照常执行，所在那一段已开始的报一条后就地执行（握着资源，不执行即泄漏）
// 本文件测其中 4 个入口，含「关闭后不留副作用」的断言与未关闭时正常路径的回归；两个 watch 的拒收在 watch.test.ts。
// 归属表以测试枢纽 hub 为样本（events / hooks / contributions / tools 等契约包枢纽同一做法）。
// ════════════════════════════════════════════════════════════

function makeWorld() {
  const { report, signals } = recordSignals();
  const world = createActivationFixture({ report });
  // 枢纽提供者挂在根上：登记方的激活关完后登记表仍在场可读，迟到登记若落进去看得见
  const registry = new HubRegistry();
  world.caps.provide.use(hub, registry);
  const make = (id: string) => {
    const activation = spawnActivation(world.host, id);
    return { ...bindActivationFixture(world.host, activation), hub: world.host.bind(activation, { hub }).hub };
  };
  return { make, signals, registry };
}

describe('订阅类：关完之后拒收、不留副作用（规则 2）', () => {
  it('归属表登记（registrar）：迟到的 add 不进登记表；信号点名服务与键', async () => {
    const { make, signals, registry } = makeWorld();
    const observer = make('observer');
    const dead = make('dead');
    await closeActivations(dead.host, dead.activation);

    const regSpy = vi.spyOn(registry, 'register');
    const off = dead.hub.use.add('late', 'v');
    // 迟到登记不得到达登记表；拒收信号是「正在关就拒收」这项检查生效的直接证据
    expect(regSpy).not.toHaveBeenCalled();
    expect(observer.hub.use.list()).toEqual([]);
    expect(off).toBeTypeOf('function');
    expect(() => off()).not.toThrow();
    expect(faultsIn(signals)).toEqual([
      {
        code: 'registration-refused',
        instance: 'dead',
        kind: 'registrar',
        service: hub.name,
        key: 'late',
      },
    ]);
    await closeActivations(observer.host, observer.activation);
  });

  it('provide：不留下不该有的服务，也不报服务变更', async () => {
    const { make, signals } = makeWorld();
    const observer = make('observer');
    const dead = make('dead');
    await closeActivations(dead.host, dead.activation);

    const seen: string[] = [];
    observer.watchServices(name => void seen.push(name));

    const off = dead.caps.provide.use(defineService('ghost-svc'), { v: 1 });
    expect(seen).toEqual([]);
    expect(observer.caps.services.use.get('ghost-svc')).toBeUndefined();
    expect(() => off()).not.toThrow();
    expect(seen).toEqual([]);
    expect(faultsIn(signals)).toEqual([
      {
        code: 'registration-refused',
        instance: 'dead',
        kind: 'provide',
        service: 'ghost-svc',
      },
    ]);
    await closeActivations(observer.host, observer.activation);
  });

  it('follow：服务已在场也不执行回调', async () => {
    const { make, signals } = makeWorld();
    const provider = make('provider');
    provider.caps.provide.use(defineService('ready-svc'), { v: 1 });
    const dead = make('dead');
    const { ref } = dead.host.bind(dead.activation, { ref: defineService('ready-svc') });
    await closeActivations(dead.host, dead.activation);

    let called = 0;
    const off = ref.follow(() => {
      called++;
    });
    expect(called).toBe(0);
    expect(() => off()).not.toThrow();
    expect(faultsIn(signals)).toEqual([
      {
        code: 'registration-refused',
        instance: 'dead',
        kind: 'follow',
        service: 'ready-svc',
      },
    ]);
    await closeActivations(provider.host, provider.activation);
  });

  it('订阅类拒收不污染记录：资源清理链与枢纽登记表全零增长', async () => {
    const { make, registry } = makeWorld();
    const fixture = make('p');
    const { ref } = fixture.host.bind(fixture.activation, { ref: defineService('y') });
    await closeActivations(fixture.host, fixture.activation);
    fixture.hub.use.add('z', 'v');
    fixture.caps.provide.use(defineService('x'), {});
    ref.follow(() => {});
    expect(fixture.activation.resources.disposables.labels()).toEqual([]);
    expect(registry.list()).toEqual([]);
    expect(fixture.activation.resources.withdrawals.labels()).toEqual([]);
  });
});

describe('未关闭时的正常路径回归：拒收检查对没被定下要关的激活没有影响（规则 2、3）', () => {
  it('三个订阅入口 + onDispose 正常注册、正常触发、关闭时正常清理', async () => {
    const { make } = makeWorld();
    const fixture = make('alive');
    const peer = make('peer');
    const calls: string[] = [];

    fixture.hub.use.add('a', 'v');
    fixture.caps.provide.use(defineService('alive-svc'), { v: 1 });
    fixture.host.bind(fixture.activation, { ref: defineService('alive-svc') }).ref.follow(() => {
      calls.push('when');
    });
    fixture.caps.lifecycle.use.onDispose(() => {
      calls.push('cleanup');
    });

    expect(calls).toContain('when');
    expect(peer.caps.services.use.get('alive-svc')).toEqual({ v: 1 });
    expect(peer.hub.use.list()).toEqual(['alive/a=v']);

    await closeActivations(fixture.host, fixture.activation);
    expect(calls).toContain('cleanup');
    expect(peer.caps.services.use.get('alive-svc')).toBeUndefined();
    expect(peer.hub.use.list()).toEqual([]);
    await closeActivations(peer.host, peer.activation);
  });
});

describe('关闭途中（激活还没关完）：迟到的 onDispose（规则 2、3）', () => {
  it('等初始化期间迟到的 onDispose 进链被等待，不报「就地执行」', async () => {
    const { make, signals } = makeWorld();
    const fixture = make('p');
    let release!: () => void;
    const gate = new Promise<void>(r => {
      release = r;
    });
    let released = false;
    const applying = (async () => {
      await gate;
      fixture.caps.lifecycle.use.onDispose(() => {
        released = true;
      }, 'late-conn');
    })();
    fixture.activation.resources.trackInitialization(applying);

    const closing = closeActivations(fixture.host, fixture.activation);
    release();
    await closing;

    // 设计内正确路径：被本次清理等到，且信号不得宣称相反事实
    expect(released).toBe(true);
    expect(signals.find(signal => signal.code === 'cleanup-late')).toBeUndefined();
  });
});

describe('清理类迟到登记一律往外报并就地执行', () => {
  it('onDispose：链已取走后登记的就地执行，并报一条点名（规则 2、4）', async () => {
    const { make, signals } = makeWorld();
    const fixture = make('p');
    await closeActivations(fixture.host, fixture.activation);
    const ran: string[] = [];
    fixture.caps.lifecycle.use.onDispose(() => void ran.push('dispose'), 'late-dispose');
    fixture.caps.lifecycle.use.onDispose(() => {
      throw new Error('late boom');
    }, 'late-boom');
    expect(ran).toEqual(['dispose']);
    expect(signals.filter(signal => 'label' in signal && signal.label === 'late-dispose')).toEqual([
      { code: 'cleanup-late', instance: 'p', label: 'late-dispose' },
    ]);
    expect(signals).toContainEqual({
      code: 'withdraw-threw',
      instance: 'p',
      label: 'late-boom',
      error: new Error('late boom'),
    });
  });

  it('被定下要关之后被拒的登记，同一次激活只报一条，点名头一条被拒的；别的激活各报各的（规则 2）', async () => {
    const { make, signals, registry } = makeWorld();
    const dead = make('dead');
    const other = make('other');
    const { ref } = dead.host.bind(dead.activation, { ref: defineService('__t:pd-late-follow') });
    let followed = 0;
    // 定下要关的同一个同步段里：还没开始关，登记已一律拒收
    dead.host.order.decide([dead.activation], () => {});
    dead.caps.provide.use(defineService('__t:pd-late-svc'), { v: 1 });
    dead.hub.use.add('late', 'v');
    ref.follow(() => void followed++);
    expect(dead.caps.services.use.get('__t:pd-late-svc')).toBeUndefined();
    expect(registry.list()).toEqual([]);
    expect(followed).toBe(0);
    await dead.activation.closed;
    dead.hub.use.add('later', 'v');
    await closeActivations(other.host, other.activation);
    other.caps.provide.use(defineService('__t:pd-other-svc'), { v: 1 });
    other.hub.use.add('late', 'v');
    expect(registry.list()).toEqual([]);
    const refusals = signals.filter(signal => signal.code === 'registration-refused');
    expect(refusals).toEqual([
      { code: 'registration-refused', instance: 'dead', kind: 'provide', service: '__t:pd-late-svc' },
      { code: 'registration-refused', instance: 'other', kind: 'provide', service: '__t:pd-other-svc' },
    ]);
  });
});
