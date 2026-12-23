// 安装目录锁竞争用例的参赛进程（test/integration/package-manager-lock-race.test.ts 启动多份，@aalis/* 按 tsconfig.test.json
// 指到各包 src）：启动后在 stdout 报 READY，等发令文件出现再一起装包。拿到目录锁的才会起 npm，这时报 IN 并一直持锁，直到收场文件
// 出现；没拿到的报 OUT。文件都等不到时 30 秒后自己退出，不留孤儿进程。
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { createPackageManager, type PackageManagerDeps } from '../../packages/plugin-package-manager/src/index.js';

const [root, goFile, doneFile] = process.argv.slice(2) as [string, string, string];
const deadline = Date.now() + 30_000;
async function waitFor(file: string): Promise<void> {
  while (!existsSync(file)) {
    if (Date.now() > deadline) process.exit(3);
    await new Promise(r => setTimeout(r, 2));
  }
}

const run = promisify(execFile);
const manager = createPackageManager({
  fs,
  platform: process.platform,
  execPath: process.execPath,
  proc: {
    execFile: async (cmd: string, args: readonly string[]) => {
      // 读开机标识照常读
      if (cmd.endsWith('sysctl')) return { ...(await run(cmd, [...args])), code: 0, signal: null };
      process.stdout.write('IN\n');
      await waitFor(doneFile);
      throw new Error('收场');
    },
  },
  log: { info() {}, warn() {}, error() {} },
  signal: new AbortController().signal,
  npmEnv: () => process.env,
  projectRoot: () => root,
  pluginStatus: () => [],
} as unknown as PackageManagerDeps);

process.stdout.write('READY\n');
await waitFor(goFile);
await manager.install('zz-contended');
process.stdout.write('OUT\n');
