import { describe, expect, it } from 'vitest';
import { defineService } from '../../packages/kernel/src/index.js';
import { bindActivationFixture, closeActivations, createActivationFixture } from '../helpers/activation.js';
import { HubRegistry, hub } from '../helpers/hub.js';

// ════════════════════════════════════════════════════════════
// 清理项点名：进清理链的条目带标签（跟随为 `watch:服务名`，onDispose 用作者标签）。
// 把「卸载后还剩几个」升级为「剩的是谁」；不做嵌套树（无 effect 原语）。
// 服务登记与归属表登记（资源口 registrar，样本是测试枢纽 hub）按身份归属、激活关闭时整体切断，不进清理链。
// ════════════════════════════════════════════════════════════

function makeFixture(id = 'root') {
  return createActivationFixture({ id });
}

describe('清理链点名', () => {
  it('服务与归属表登记不进清理链、激活关闭时一并撤回（含显式 entryId 的服务登记）；跟随按 watch:服务名 点名', async () => {
    const fixture = makeFixture('p');
    const registry = new HubRegistry();
    bindActivationFixture(fixture.host, fixture.host.root).caps.provide.use(hub, registry);
    // 归属表创建即跟随提供者（那条跟随按 watch:__t:hub 进撤回链），基线取在绑定之后：之后的逐条登记不再加链
    const { hub: ledger } = fixture.host.bind(fixture.activation, { hub });
    const baseline = fixture.activation.resources.withdrawals.labels();
    expect(baseline).toEqual(['watch:__t:hub']);
    ledger.use.add('me', 'v');
    fixture.caps.provide.use(defineService('svc'), {});
    fixture.caps.provide.use(defineService('llm'), {} as never, { entryId: 'p/model-a' });
    fixture.host.bind(fixture.activation, { ref: defineService('later') }).ref.follow(() => {});

    expect(fixture.activation.resources.withdrawals.labels()).toEqual([...baseline, 'watch:later']);
    expect(fixture.activation.resources.disposables.labels()).toEqual([]);
    expect(registry.list()).toEqual(['p/me=v']);
    expect(fixture.services.get('svc')).toEqual({});
    expect(fixture.services.inspect('llm')).toEqual([expect.objectContaining({ contextId: 'p/model-a' })]);

    await closeActivations(fixture.host, fixture.activation);
    expect(registry.list()).toEqual([]);
    expect(fixture.services.get('svc')).toBeUndefined();
    expect(fixture.services.inspect('llm')).toEqual([]);
  });

  it('onDispose 作者标签保留，未命名项以 undefined 占位', async () => {
    const fixture = makeFixture('p');
    const baseline = fixture.activation.resources.disposables.labels();
    fixture.caps.lifecycle.use.onDispose(() => {}, 'mongo-client');
    fixture.caps.lifecycle.use.onDispose(() => {});
    expect(fixture.activation.resources.disposables.labels()).toEqual([...baseline, 'mongo-client', undefined]);
    await closeActivations(fixture.host, fixture.activation);
  });

  it('手动退订：两条清理链都不留条目，退订即同步撤回登记', async () => {
    const fixture = makeFixture('p');
    const registry = new HubRegistry();
    bindActivationFixture(fixture.host, fixture.host.root).caps.provide.use(hub, registry);
    const { hub: ledger } = fixture.host.bind(fixture.activation, { hub });
    const withdrawals = fixture.activation.resources.withdrawals.labels();
    const disposables = fixture.activation.resources.disposables.labels();
    const off = ledger.use.add('me', 'v');
    expect(registry.list()).toEqual(['p/me=v']);
    off();
    expect(registry.list()).toEqual([]);
    expect(fixture.activation.resources.withdrawals.labels()).toEqual(withdrawals);
    expect(fixture.activation.resources.disposables.labels()).toEqual(disposables);
    await closeActivations(fixture.host, fixture.activation);
  });

  it('onDispose 同一函数登记两次：撤销精确到本次登记，余下条目的逆序不翻转（规则 12）', async () => {
    const fixture = makeFixture('dup');
    const baseline = fixture.activation.resources.disposables.labels();
    const log: string[] = [];
    const fn = () => {
      log.push('fn');
    };
    fixture.caps.lifecycle.use.onDispose(fn, 'first');
    fixture.caps.lifecycle.use.onDispose(() => {
      log.push('mid');
    }, 'mid');
    const off = fixture.caps.lifecycle.use.onDispose(fn, 'second');
    off();
    off(); // 幂等
    expect(fixture.activation.resources.disposables.labels()).toEqual([...baseline, 'first', 'mid']);
    await closeActivations(fixture.host, fixture.activation);
    // 链按引用首匹配移除：若撤销错项（删掉 first），余下 [mid, second] 逆序执行就成了 fn→mid
    expect(log).toEqual(['mid', 'fn']);
  });
});
