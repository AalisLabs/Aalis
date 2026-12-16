import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostPaths } from '../../packages/api-host-paths/src/index.js';
import { DEFAULT_APP_NAMES, hostPaths } from '../../packages/api-host-paths/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import { derivePaths } from '../../packages/runtime/src/data-dir.js';

/**
 * 像 runtime 一样在根上提供 host-paths：数据目录与安装集都指到 `home`（测试的临时目录）。两个名字都不给时是 `DEFAULT_APP_NAMES`
 * 那一对（`aalis`、`Aalis`）；只给应用名时显示名就是它。要在登记依赖它的插件（storage-local、package-manager 等）之前调用。
 */
export function provideHostPaths(
  app: App,
  home: string,
  appDir = home,
  name = DEFAULT_APP_NAMES.name,
  displayName = name === DEFAULT_APP_NAMES.name ? DEFAULT_APP_NAMES.displayName : name,
): HostPaths {
  const paths = derivePaths(home, appDir, { name, displayName });
  app.bind({ provide }).provide.use(hostPaths, paths, { exclusive: true });
  return paths;
}

/** 像 runtime 一样在根上提供 host-paths，数据目录是新建的临时目录 */
export function provideHome(app: App, homes: string[]): string {
  const home = mkdtempSync(join(tmpdir(), 'aalis-session-server-'));
  homes.push(home);
  provideHostPaths(app, home);
  return home;
}
