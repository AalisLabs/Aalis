// ============================================================
// @aalis/util-node-sandbox-windows — 微软 MXC 组件的启动程序在哪
//
// 组件一百多兆，只有 Windows 用得上：用它的包把本包写进 optionalDependencies，本包写明只支持 Windows，别的系统上安装时整个跳过。
// ============================================================

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/** 启动程序的绝对路径；组件没装上时没有 */
export function launcherPath(): string | undefined {
  let manifest: string;
  try {
    manifest = createRequire(import.meta.url).resolve('@microsoft/mxc-sdk/package.json');
  } catch {
    return undefined;
  }
  return join(dirname(manifest), 'bin', process.arch, 'wxc-exec.exe');
}
