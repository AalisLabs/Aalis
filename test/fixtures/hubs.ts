import type { PromptAnchor } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type App, definePlugin, type PluginDefinition, provide } from '../../packages/core/src/index.js';
import contributionsPlugin from '../../packages/plugin-contributions/src/index.js';
import eventsPlugin, { Bus } from '../../packages/plugin-events/src/index.js';
import hooksPlugin from '../../packages/plugin-hooks/src/index.js';

/**
 * 事件、钩子与贡献点的默认提供者。core 不内置它们：用到 events / hooks / contributions 的插件测试，
 * 与宿主一样先把这三个插件登记进去（嵌入式宿主与别的插件一起登记即可）。
 */
export const HUB_PLUGINS = [eventsPlugin, hooksPlugin, contributionsPlugin];

/** 登记三个默认提供者并等激活落定 */
export async function registerHubs(app: App): Promise<void> {
  await Promise.all(HUB_PLUGINS.map(definition => app.plugins.register(definition)));
}

/**
 * 只用到事件、不用钩子与贡献点的用例：宿主根直接提供一条总线。同步，登记在根上，不占插件列表；
 * 监听器抛错记在 App 的日志器上。与 {@link registerHubs} 二选一
 */
export function provideEvents(app: App): void {
  app.bind({ provide }).provide.use(events, new Bus(app.logger));
}

/** 缺少依赖的插件会停在 pending，登记后核实它确实参与测试。 */
export async function use(app: App, module: PluginDefinition, config?: Record<string, unknown>): Promise<void> {
  await app.plugins.register(module, config);
  const state = app.plugins.getPlugin(module.name)?.state;
  if (state !== 'active') throw new Error(`插件 ${module.name} 未激活（state=${state}）`);
}

/** 在指定的提示槽位登记固定文本，供组装顺序的断言定位。 */
export function anchorProbe(name: string, id: string, anchor: PromptAnchor, text: string) {
  return definePlugin({
    name,
    uses: { contributions },
    apply({ contributions }) {
      contributions.use.contribute('agent:prompt', { id, anchor, build: () => text });
    },
  });
}
