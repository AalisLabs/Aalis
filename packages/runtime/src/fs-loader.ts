import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { PluginDescriptor, PluginLoader } from '@aalis/core';
import { assertAbsolute } from './data-dir.js';
import { HOST_CORE_DIR, importPluginDefinition, pluginPackage, readManifest } from './node-modules-loader.js';

// ============================================================
// FsPluginLoader —— 扫描目录 + dynamic import
// ============================================================

/**
 * 创建一个基于 packages 目录扫描的 PluginLoader。`rootDir` 是 packages 目录的绝对路径（源码形态的入口传 `<仓库>/packages`）。
 *
 * - `discover()`：扫描 `rootDir` 下的子目录（含符号链接），与 node_modules 加载器共用 {@link pluginPackage} 判定插件包，
 *   包清单没写 name 的拒掉；`rootDir` 读不了（不存在、不是目录、没有权限）时告警、带上系统给的原因，当作一个包也没有
 * - `load()` / `reload()`：见 {@link importPluginDefinition}，与 node_modules 加载器同一份
 */
export function createFsPluginLoader(rootDir: string): PluginLoader {
  assertAbsolute('Packages directory', rootDir);

  return {
    async discover(logger) {
      let entries: Dirent[];
      try {
        entries = await readdir(rootDir, { withFileTypes: true });
      } catch (err) {
        logger.warn(`插件目录 ${rootDir} 读不了，没有可加载的插件：${(err as Error).message}`);
        return [];
      }
      const discovered: PluginDescriptor[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const dir = resolve(rootDir, entry.name);
        const desc = pluginPackage(logger, dir, readManifest(dir));
        if (desc) discovered.push(desc);
      }
      return discovered;
    },
    load: (desc, logger) => importPluginDefinition(desc, HOST_CORE_DIR, logger, false),
    reload: (desc, logger) => importPluginDefinition(desc, HOST_CORE_DIR, logger, true),
  };
}
