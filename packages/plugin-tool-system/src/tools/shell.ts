/**
 * Shell 工具 —— exec：按会话的档位在沙箱里或本机的 shell 里执行命令并返回结果（在哪跑、要不要问由 api-sandbox 的
 * prepareCommand 按凭据与这次调用的出沙箱申请判）
 *
 * exec 声明可转后台（RegisteredTool.background）：在前台等满让出时限还没结束，执行器把它登记成后台任务、先回给模型，
 * 结束时通知发起它的会话；查看输出、等待与停止都经执行器的后台任务工具。命令的输出边跑边写进执行器给的输出口
 * （ToolCallContext.output），停只认执行器给这次调用的中止信号（ToolCallContext.signal），自己不设超时：隔离档的时长上限由
 * prepareCommand 按凭据加。结果由 api-sandbox 的 commandResult 收。
 */

import type { ProcessService } from '@aalis/api-process';
import { commandResult, prepareCommand, type SandboxService, shellCommand } from '@aalis/api-sandbox';
import { localCall } from '@aalis/api-storage';
import type { BoundTools } from '@aalis/api-tools';
import type { Logger, ServiceSelection } from '@aalis/core';
import type { LocalDeps } from './local.js';

interface ShellConfig extends LocalDeps {
  logger: Logger;
  proc: ProcessService;
  /** 沙箱；不在时命令要在沙箱外执行，按档位要问 */
  sandbox: Pick<ServiceSelection<SandboxService>, 'present' | 'use'>;
  maxOutputSize: number;
}

export function registerShellTools(tools: BoundTools, config: ShellConfig): void {
  const logger = config.logger;
  const proc = config.proc;
  const isWin = process.platform === 'win32';

  const platformName = isWin ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  const shellName = isWin ? 'cmd.exe' : 'sh (POSIX shell)';
  const syntaxHint = isWin
    ? '使用 Windows cmd 语法（如 dir, type, copy, del）。若需 PowerShell，请以 powershell -Command "..." 调用。' +
      '代码页是 UTF-8：批处理文件按 UTF-8 存，已有的按系统编码存、里面有中文的，先执行 chcp 换回系统的代码页再调它（如 chcp 936>nul & .\\build.bat），这时它输出的中文是乱码；当前目录里的程序与批处理要写 .\\ 才找得到；findstr、sort、more 认不出中文，find 偶尔漏，要找、要排含中文的用 PowerShell（sls、sort）。'
    : '使用 POSIX shell 语法（如 ls, cat, cp, rm）。bash 特性可通过 bash -c "..." 显式调用。';
  // Linux 的沙箱自成一个网络，批过写的文件单独绑进去；Windows 的不许外面连进来，批过写的文件不许换掉；macOS 的都不是
  const sandboxHint = {
    Linux:
      '沙箱里起的服务只有这条命令自己连得上，要给人打开的申请在本机执行；批准写的已有文件要原地改写，不能改名换掉或删掉。' +
      'git mv 报 Invalid cross-device link 时，先 mv 再 git add。',
    Windows:
      '沙箱里起的服务本机的浏览器打不开，要给人打开的、联网时命令自己也要连的，申请在本机执行；批准写的已有文件要原地改写，不能写好新的再改名换上。' +
      '沙箱里建不了目录联接与硬链接：pnpm install 这类要建的，申请在本机执行。目录改不了名、删不掉时先停掉转到后台的命令，再申请在本机执行。沙箱里没有 Git Bash；断网时头一次起 PowerShell 要十秒上下。',
    macOS: '',
  }[platformName];

  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'exec',
        description:
          `在 ${platformName} 系统的 ${shellName} 中执行命令并返回结果。${syntaxHint} ` +
          '适用于运行脚本、安装依赖、编译项目、git 操作、系统管理等。' +
          '多行的脚本（Python、JavaScript 等）先用文件工具写成文件，再用它执行。' +
          '命令按会话的档位在沙箱里或本机执行：沙箱里只写得进可写的范围、按会话的设置联网。' +
          '要跑很久的命令（构建、测试、开发服务器、文件监视）同样用它：到时没结束会转到后台。' +
          '同一步里叫的几条一条一条跑，要同时跑就给 runInBackground。' +
          sandboxHint +
          '输出很长时结果只给开头与末尾，写明全文怎么取。' +
          '命令没有标准输入，读到头就退出的监视命令要加它自己一直跑的选项。' +
          '命令按前台写法给出，不要再加 & 或 nohup：命令自己放到后台的子进程在 shell 退出后要么随即被停掉，要么不受管理、无法停止，也没有结束通知。' +
          '长驻进程正常运行时不会结束，也就没有结束通知，是否就绪看它的输出。',
        parameters: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
              description: '要执行的 shell 命令',
            },
            cwd: {
              type: 'string',
              description: '命令执行目录（可选）：绝对路径，或相对当前目录的路径；不给时在当前目录执行（cd 切换）。',
            },
          },
          required: ['command'],
          additionalProperties: false,
        },
      },
    },
    // 命令在哪跑、要不要问由判定定：沙箱档里在沙箱里跑不问，出沙箱要问；没有沙箱时每条都按在沙箱外执行问
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['local:exec', 'local:read', 'local:write', 'local:network'],
    sandboxed: true,
    display: { kind: 'command', fields: { command: 'command', cwd: 'cwd' }, result: { exitCode: 'exitCode' } },
    background: {},
    handler: async (args, callCtx) => {
      const command = args.command as string;
      // 取不到当前目录、判定不准、起进程失败与已中止时起进程都在 launch 里抛出，由 commandResult 整理
      return commandResult(
        async () => {
          const local = await localCall(config, callCtx);
          const cwd = local.credential.at(args.cwd as string | undefined);
          const shell = shellCommand(command, cwd, local.credential.platform);
          logger.debug(`exec: ${command} (cwd: ${cwd})`);
          // 中止（前台时随回合，转后台之后随停止、撤回与停用）经 signal 按进程组停掉命令；已中止时起进程抛出
          const start = await prepareCommand(
            { sandbox: config.sandbox, proc },
            { credential: local.credential, approve: callCtx.approveFor, escape: callCtx.escape },
          );
          return start({ ...shell, signal: callCtx.signal });
        },
        { ...callCtx, maxOutputSize: config.maxOutputSize },
      );
    },
  });
}
