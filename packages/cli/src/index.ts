// ════════════════════════════════════════════════════════════
// @aalis/cli — 终端客户端：连上正在跑的实例，经会话协议在终端里聊天。aalis 命令先从项目清单定位部署目录，再调 runClient。
// 入口只静态加载参数、帮助与宿主路径契约。`--help` 与参数报错不读运行文件、不连实例，客户端本体在判完参数后才动态加载。
// ════════════════════════════════════════════════════════════

import { DEFAULT_APP_NAMES, envPrefix } from '@aalis/api-host-paths';
import { ClientArgsError, parseClientArgs } from './args.js';
import { helpText } from './help.js';

export interface ClientOptions {
  /**
   * 部署目录（绝对路径）：没给 --data 与环境变量时，数据目录在它下面。取不到时不给（`aalis` 命令在已删除的目录里启动），这时
   * 数据目录要用 --data 或环境变量另给
   */
  appDir?: string;
  /** 应用名，缺省 aalis：定环境变量前缀与报错的前缀 */
  name?: string;
  /** 显示名，缺省 Aalis：她的回复的署名与提示里用 */
  displayName?: string;
  /** 缺省 process.argv.slice(2) */
  argv?: readonly string[];
}

/** 当前目录。启动目录可能已被删除，这时取不到，为 undefined：只有遇到相对路径、要从当前目录找部署目录时才需要它 */
export function currentDir(): string | undefined {
  try {
    return process.cwd();
  } catch {
    return undefined;
  }
}

/** 跑终端客户端，交回退出码：Ctrl+C 退出为 0，没连上或握手被拒为 1，参数有误为 2 */
export async function runClient(options: ClientOptions): Promise<number> {
  const { appDir, name = DEFAULT_APP_NAMES.name, displayName = DEFAULT_APP_NAMES.displayName } = options;
  try {
    const args = parseClientArgs(options.argv ?? process.argv.slice(2));
    if (args.help) {
      process.stdout.write(helpText({ name, displayName }));
      return 0;
    }
    const dataEnv = `${envPrefix(name)}DATA`;
    if (appDir === undefined && args.data === undefined && !process.env[dataEnv]) {
      throw new ClientArgsError(
        `The current directory no longer exists; give the data directory as an absolute path with --data or ${dataEnv}`,
      );
    }
    const { startTerminal } = await import('./client.js');
    // 另给了数据目录时宿主的解析用不上部署目录：取不到时给根目录，只为过它「部署目录是绝对路径」的校验
    return await startTerminal({ name, displayName, appDir: appDir ?? '/', args, cwd: currentDir() });
  } catch (err) {
    if (!(err instanceof ClientArgsError)) throw err;
    console.error(`[${name}] ${err.message}`);
    return 2;
  }
}
