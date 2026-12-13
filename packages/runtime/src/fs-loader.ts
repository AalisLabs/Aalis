import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Logger, PluginDescriptor, PluginLoader } from '@aalis/core';
import { assertAbsolute } from './data-dir.js';
import { HOST_CORE_DIR, importPluginDefinition, pluginPackage, readManifest } from './node-modules-loader.js';

// ============================================================
// FsPluginLoader —— 扫描目录 + dynamic import
// ============================================================

/**
 * `rootDir` 下的插件包：每个子目录（符号链接的也收）是插件包的收（{@link pluginPackage}，与 node_modules 加载器同一份认法），
 * 包清单没写 name 的拒掉
 */
async function discoverPluginPackages(rootDir: string, logger: Logger): Promise<PluginDescriptor[]> {
  let entries: string[];
  try {
    const dirents = await readdir(rootDir, { withFileTypes: true });
    entries = dirents.filter(d => d.isDirectory() || d.isSymbolicLink()).map(d => d.name);
  } catch {
    return [];
  }

  const discovered: PluginDescriptor[] = [];
  for (const entry of entries) {
    const dir = resolve(rootDir, entry);
    const desc = pluginPackage(logger, entry, dir, readManifest(dir));
    if (desc) discovered.push(desc);
  }
  return discovered;
}

/**
 * 创建一个基于 packages 目录扫描的 PluginLoader。`rootDir` 是 packages 目录的绝对路径（源码形态的入口传 `<仓库>/packages`）。
 *
 * - `discover()`：`rootDir` 下的插件包（{@link discoverPluginPackages}）
 * - `load()` / `reload()`：见 {@link importPluginDefinition}，与 node_modules 加载器同一份
 */
export function createFsPluginLoader(rootDir: string): PluginLoader {
  assertAbsolute('Packages directory', rootDir);

  return {
    discover: logger => discoverPluginPackages(rootDir, logger),
    load: (desc, logger) => importPluginDefinition(desc, HOST_CORE_DIR, logger, false),
    reload: (desc, logger) => importPluginDefinition(desc, HOST_CORE_DIR, logger, true),
  };
}
