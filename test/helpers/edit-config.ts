import { type App, hostConfig } from '../../packages/core/src/index.js';
import { pluginsSettled } from './plugins-settled.js';

/**
 * 与配置页保存同一条路：在这个实例此刻的配置段上改 patch 里的几项，等插件都落定，交回有没有重载它。
 * 配置段还没补齐默认值的，第一次保存补上默认值、重载一次：先交一次空的 patch
 */
export async function editConfig(app: App, id: string, patch: Record<string, unknown>): Promise<boolean> {
  const host = app.bind({ hostConfig }).hostConfig.use;
  const result = await host.applyPluginConfig(id, { ...host.getPluginConfig(id), ...patch });
  await pluginsSettled(app);
  if (result.status !== 'applied') throw new Error(`配置没写成：${result.status}`);
  return result.reloaded;
}
