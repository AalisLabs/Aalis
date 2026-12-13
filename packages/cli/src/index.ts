// ════════════════════════════════════════════════════════════
// @aalis/cli — 终端客户端：连上正在跑的实例，经会话协议在终端里聊天。aalis 命令先从项目清单定位部署目录，再调 runClient。
// 入口只静态加载参数与帮助：`--help` 与参数报错不读运行文件、不连实例，其余模块判完参数之后才加载
// ════════════════════════════════════════════════════════════

import { DEFAULT_APP_NAMES } from '@aalis/api-host-paths';
import { ClientArgsError, parseClientArgs } from './args.js';
import { helpText } from './help.js';

export interface ClientOptions {
  /** 部署目录（绝对路径）：没给 --data 与环境变量时，数据目录在它下面 */
  appDir: string;
  /** 应用名，缺省 aalis：定环境变量前缀与报错的前缀 */
  name?: string;
  /** 显示名，缺省 Aalis：她的回复的署名与提示里用 */
  displayName?: string;
  /** 缺省 process.argv.slice(2) */
  argv?: readonly string[];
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
    // 启动目录可能已被删除，这时 process.cwd() 会抛错；只有遇到相对路径才需要它
    let cwd: string | undefined;
    try {
      cwd = process.cwd();
    } catch {
      cwd = undefined;
    }
    const { startTerminal } = await import('./client.js');
    return await startTerminal({ name, displayName, appDir, args, cwd });
  } catch (err) {
    if (!(err instanceof ClientArgsError)) throw err;
    console.error(`[${name}] ${err.message}`);
    return 2;
  }
}
