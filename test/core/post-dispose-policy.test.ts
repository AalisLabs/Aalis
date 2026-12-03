import { describe, expect, it, vi } from 'vitest';
import { DefaultLogger, defineService } from '../../packages/core/src/index.js';
import {
  bindActivationFixture,
  closeActivations,
  createActivationFixture,
  spawnActivation,
} from '../helpers/activation.js';
import { HubRegistry, hub } from '../helpers/hub.js';

// ════════════════════════════════════════════════════════════
// 关闭标记设上之后的登记：实际能力与窄激活记录的行为契约。
// - 订阅类（provide/选择层 follow 与 watch/资源口 registrar 归属表/plugins.watch）：拒收、不留副作用；同一次激活只记一条
//   warn，点名头一条被拒的
// - 清理类（onDispose、track）：照常执行，所在那一段已开始的告警后就地执行（握着资源，不执行即泄漏）
// 本文件测其中 5 个入口，含「关闭后不留副作用」的断言与未关闭时正常路径的回归；两个 watch 的拒收在 watch.test.ts。
// 归属表以测试枢纽 hub 为样本（events / hooks / contributions / tools 等契约包枢纽同一做法）。
// ════════════════════════════════════════════════════════════

function makeWorld() {
  const lines: string[] = [];
  const tag = (lv: string) => (m: unknown, e?: unknown) =>
    lines.push(`${lv}|${String(m)} ${e instanceof Error ? e.message : ''}`);
  const logger = {
    warn: tag('warn'),
    debug: tag('debug'),
    info: tag('info'),
    error: tag('error'),
    child: () => logger,
  } as never;
  const world = createActivationFixture({ logger });
  // 枢纽提供者挂在根上：登记方的激活关完后登记表仍在场可读，迟到登记若落进去看得见
  const registry = new HubRegistry();
  world.caps.provide.use(hub, registry);
  const make = (id: string) => {
    const activation = spawnActivation(world.host, id);
    return { ...bindActivationFixture(world.host, activation), hub: world.host.bind(activation, { hub }).hub };
  };
  return { make, lines, registry };
}

/** 关闭标记设上之后头一条被拒的登记记下的那一行（makeWorld 记成「级别|消息 错误文字」，没有错误时末尾留一个空格） */
const refusal = (id: string, what: string) => `warn|激活 "${id}" 正在关，不再收新的登记（头一条被拒的是 ${what}） `;

describe('订阅类：关完之后拒收、不留副作用', () => {
  it('归属表登记（registrar）：迟到的 add 不进登记表；warn 点名服务与键', async () => {
    const { make, lines, registry } = makeWorld();
    const observer = make('observer');
    const dead = make('dead');
    await closeActivations(dead.host, dead.activation);

    const regSpy = vi.spyOn(registry, 'register');
    const off = dead.hub.use.add('late', 'v');
    // 迟到登记不得到达登记表；warn 是「正在关就拒收」这项检查生效的直接证据
    expect(regSpy).not.toHaveBeenCalled();
    expect(observer.hub.use.list()).toEqual([]);
    expect(off).toBeTypeOf('function');
    expect(() => off()).not.toThrow();
    expect(lines.find(l => l.includes('"dead" 正在关'))).toBe(refusal('dead', '__t:hub 登记 "late"'));
    await closeActivations(observer.host, observer.activation);
  });

  it('provide：不留下不该有的服务，也不报服务变更', async () => {
    const { make, lines } = makeWorld();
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
    expect(lines.find(l => l.includes('"dead" 正在关'))).toBe(refusal('dead', 'provide("ghost-svc")'));
    await closeActivations(observer.host, observer.activation);
  });

  it('follow：服务已在场也不执行回调', async () => {
    const { make, lines } = makeWorld();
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
    expect(lines.find(l => l.includes('"dead" 正在关'))).toBe(refusal('dead', 'ready-svc 的跟随'));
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
    expect(fixture.activation.resources.disposables.labels()).toHaveLength(0);
  });
});

describe('未关闭时的正常路径回归：拒收检查对没被定下要关的激活没有影响', () => {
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

describe('关闭途中（激活还没关完）：迟到的 onDispose', () => {
  it('等初始化期间迟到的 onDispose 进链被等待，不报「就地执行」', async () => {
    const { make, lines } = makeWorld();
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

    // 设计内正确路径：被本次清理等到，且日志不得宣称相反事实
    expect(released).toBe(true);
    expect(lines.find(l => l.includes('就地执行'))).toBeUndefined();
  });
});

describe('清理类迟到登记一律告警并就地执行', () => {
  it('onDispose 与 track：链已取走后登记的就地执行，并各记一条告警点名', async () => {
    const { make, lines } = makeWorld();
    const holder = defineService<{ v: number }, { hold(off: () => void, label: string): () => void }>(
      '__t:pd-holder',
      port => ({ hold: (off, label) => port.track(off, label) }),
    );
    const owner = make('owner');
    owner.caps.provide.use(holder, { v: 1 });
    const fixture = make('p');
    const bound = fixture.host.bind(fixture.activation, { holder }).holder;
    await closeActivations(fixture.host, fixture.activation);
    const ran: string[] = [];
    fixture.caps.lifecycle.use.onDispose(() => void ran.push('dispose'), 'late-dispose');
    bound.use.hold(() => void ran.push('track'), 'late-track');
    fixture.caps.lifecycle.use.onDispose(() => {
      throw new Error('late boom');
    }, 'late-boom');
    expect(ran).toEqual(['dispose', 'track']);
    for (const label of ['late-dispose', 'late-track']) {
      expect(
        lines.filter(l => l.includes(label)),
        label,
      ).toEqual([expect.stringMatching(new RegExp(`^warn\\|.*\\[${label}\\].*就地执行`))]);
    }
    expect(lines.find(l => l.includes('迟到登记的清理 [late-boom] 执行失败'))).toMatch(/^warn\|/);
    await closeActivations(owner.host, owner.activation);
  });

  it('被定下要关之后被拒的登记，同一次激活只记一条告警，点名头一条被拒的；别的激活各记各的', async () => {
    const { make, lines, registry } = makeWorld();
    const dead = make('dead');
    const other = make('other');
    const { ref } = dead.host.bind(dead.activation, { ref: defineService('__t:pd-late-follow') });
    let followed = 0;
    // 定下要关的同一个同步段里：还没开始关，登记已一律拒收
    dead.host.order.decide([dead.activation], new DefaultLogger('test', 'error'));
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
    const refusals = lines.filter(l => l.includes('正在关，不再收新的登记'));
    expect(refusals).toEqual([
      refusal('dead', 'provide("__t:pd-late-svc")'),
      refusal('other', 'provide("__t:pd-other-svc")'),
    ]);
  });
});
