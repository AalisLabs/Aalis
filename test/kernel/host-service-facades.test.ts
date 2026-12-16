import { afterEach, describe, expect, it } from 'vitest';
import { definePlugin, Kernel, pluginsService, services } from '../../packages/kernel/src/index.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 插件管理服务由提供方控制暴露面：只交出契约列出的方法，PluginManager 本体不进容器（提供者是「身份 → 门面」，
// 看它交出的门面）。
// 配置与配置文档（host-config）不在内核：由上面的 core 提供，见 test/core/。

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
function world() {
  const app = new Kernel({ report: reportTo(silentLogger()) });
  apps.push(app);
  return app;
}
const keysOf = (value: unknown) => Object.keys(value as object).sort();

describe('宿主服务只交出契约方法', () => {
  it('plugins：契约方法齐全、无停机开关', () => {
    const app = world();
    expect(typeof app.bind({ services }).services.use.get(pluginsService), '容器里是「身份 → 门面」').toBe('function');
    const raw = app.bind({ plugins: pluginsService }).plugins.use;
    expect(keysOf(raw)).toEqual([
      'disable',
      'enable',
      'getPlugin',
      'getStatus',
      'register',
      'reload',
      'unload',
      'watch',
    ]);
    expect((raw as unknown as Record<string, unknown>).stop).toBeUndefined();
  });

  it('宿主侧 kernel.plugins 是同一组契约方法：拿不到停机开关与注册表', () => {
    const app = world();
    expect(keysOf(app.plugins)).toEqual(keysOf(app.bind({ plugins: pluginsService }).plugins.use));
    expect((app.plugins as unknown as Record<string, unknown>).stop).toBeUndefined();
  });

  it('宿主侧 kernel.plugins.getPlugin 也是调用时刻的浅快照：写它进不了注册表；definition 是登记时那个对象，条目不带配置（接口约定「管理面」）', async () => {
    const app = world();
    const definition = definePlugin({ name: 'p', apply() {} });
    await app.plugins.register(definition);
    const snap = app.plugins.getPlugin('p')!;
    expect(keysOf(snap)).toEqual(['definition', 'failure', 'instanceId', 'state']);
    snap.state = 'disabled';
    const now = app.plugins.getPlugin('p')!;
    expect(now.state).toBe('active');
    expect(now).not.toBe(snap);
    expect(snap.definition).toBe(definition);
    expect(now.definition).toBe(definition);
  });

  it('内核不登记 config 与 host-config：没有 core 与宿主时服务表里没有配置、也没有配置文档', () => {
    const app = world();
    expect(app.bind({ services }).services.use.get('host-config')).toBeUndefined();
    expect(app.bind({ services }).services.use.get('config')).toBeUndefined();
  });
});
