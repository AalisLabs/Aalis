import type { HostPaths } from '../../packages/api-host-paths/src/index.js';
import { hostPaths } from '../../packages/api-host-paths/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import { derivePaths } from '../../packages/runtime/src/data-dir.js';

/**
 * 像 runtime 一样在根上提供 host-paths：数据目录与安装集都指到 `home`（测试的临时目录）。应用名缺省 `aalis`，显示名不给时按
 * runtime 的缺省。要在登记依赖它的插件（storage-local、package-manager 等）之前调用。
 */
export function provideHostPaths(
  app: App,
  home: string,
  appDir = home,
  name = 'aalis',
  displayName?: string,
): HostPaths {
  const paths = derivePaths(home, appDir, { name, displayName });
  app.bind({ provide }).provide.use(hostPaths, paths, { exclusive: true });
  return paths;
}
