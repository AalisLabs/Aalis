import { afterEach, describe, expect, it } from 'vitest';
import { defineService, type Kernel } from '../../packages/kernel/src/index.js';
import { bindActivationFixture, closeActivations, spawnActivation } from '../helpers/activation.js';
import { HubRegistry, hub } from '../helpers/hub.js';
import { activationHost, createInspectableKernel, pluginActivations } from '../helpers/inspectable-kernel.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 两次激活可以用同一字符串 id：id 是逻辑身份（路由 / 显示 / 贡献键 / 偏好 / 前缀查询），
// 清理按每次激活新鲜的 owner（symbol）。关左侧不得清右侧；旧激活被定下要关、还没撤回登记时，同名新激活的
// 注册也不得被随后的撤回误删。公开入口不会造出同 id 的两次激活，本文件经 ActivationHost.create
// 直接测内部结构。
// ════════════════════════════════════════════════════════════

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) {
    // 手建的激活不归插件管理，停机不会把它们定下要关；根要等它们关完，先关掉
    const host = activationHost(app);
    await closeActivations(host, ...pluginActivations(app));
    await app.stop();
  }
});
const mkApp = () => {
  const app = createInspectableKernel({ report: reportTo(silentLogger()) });
  apps.push(app);
  return app;
};

describe('清理身份与逻辑身份分离', () => {
  it('同名的两次激活：拆掉左边那个，不清掉右边那个的服务（规则 1）', async () => {
    const app = mkApp();
    const host = activationHost(app);
    const root = bindActivationFixture(host, host.root);
    const left = bindActivationFixture(root.host, spawnActivation(root.host, 'dup'));
    const right = bindActivationFixture(root.host, spawnActivation(root.host, 'dup'));
    left.caps.provide.use(defineService('svc'), { who: 'L' });
    right.caps.provide.use(defineService('svc'), { who: 'R' });
    await closeActivations(host, left.activation);
    expect(root.caps.services.use.all('svc')).toHaveLength(1);
    expect(root.caps.services.use.get(defineService<{ who: string }>('svc'))?.who).toBe('R');
  });

  it('同名的两次激活：拆掉左边那个，不清掉右边那个的归属表登记（规则 1）', async () => {
    const app = mkApp();
    const host = activationHost(app);
    const root = bindActivationFixture(host, host.root);
    const registry = new HubRegistry();
    root.caps.provide.use(hub, registry);
    const left = bindActivationFixture(root.host, spawnActivation(root.host, 'dup'));
    const right = bindActivationFixture(root.host, spawnActivation(root.host, 'dup'));
    const leftHub = root.host.bind(left.activation, { hub }).hub;
    const rightHub = root.host.bind(right.activation, { hub }).hub;
    leftHub.use.add('x', 'L');
    rightHub.use.add('y', 'R');
    // 同键替换：同一个 id 的两次激活登记同一局部键（全局键同为 dup/shared），后登记的顶替先登记的；左侧迟到的撤回不得删掉右侧的新登记
    leftHub.use.add('shared', 'L');
    rightHub.use.add('shared', 'R');

    await closeActivations(host, left.activation);

    expect(registry.list()).toEqual(['dup/y=R', 'dup/shared=R']);
  });

  it('撤回不碰同名新激活：旧激活被定下要关、还没开始关时新激活登记的条目完好（规则 1）', async () => {
    const app = mkApp();
    const host = activationHost(app);
    const root = bindActivationFixture(host, host.root);
    const old = bindActivationFixture(root.host, spawnActivation(root.host, 'again'));
    old.caps.provide.use(defineService('svc'), { gen: 1 });
    // 定下要关之后最早下一个微任务才开始关、撤回登记，新激活赶在它之前登记
    const closing = closeActivations(host, old.activation);

    const fresh = bindActivationFixture(root.host, spawnActivation(root.host, 'again'));
    fresh.caps.provide.use(defineService('svc'), { gen: 2 });

    await closing;
    expect(
      root.caps.services.use.get(defineService<{ gen: number }>('svc'))?.gen,
      '旧激活迟到的撤回按 id 扫会把新激活的一并删掉',
    ).toBe(2);
  });

  it('经门面 provide 带 entryId 的 per-entry 子条目也带上 owner，随 dispose 一起清（规则 1、3）', async () => {
    const app = mkApp();
    const host = activationHost(app);
    const root = bindActivationFixture(host, host.root);
    const p = bindActivationFixture(root.host, spawnActivation(root.host, 'prov'));
    p.caps.provide.use(defineService('llm'), { m: 'a' } as never, { entryId: 'prov/a' });
    p.caps.provide.use(defineService('llm'), { m: 'b' } as never, { entryId: 'prov/b' });
    expect(root.caps.services.use.all('llm')).toHaveLength(2);
    await closeActivations(host, p.activation);
    expect(root.caps.services.use.all('llm')).toHaveLength(0);
  });

  it('关完的激活除名：它的身份不再被认作在册的激活', async () => {
    const app = mkApp();
    const host = activationHost(app);
    const gone = spawnActivation(host, 'gone');
    expect(host.caller(gone.owner, 'probe')).toBe(gone);
    await closeActivations(host, gone);
    expect(() => host.caller(gone.owner, 'probe')).toThrow('不属于任何在册的激活');
  });
});
