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
import { commandResult, prepareCommand, type SandboxService } from '@aalis/api-sandbox';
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
  const shellCmd = isWin ? 'cmd' : '/bin/sh';
  const shellFlag = isWin ? '/c' : '-c';

  const platformName = isWin ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  const shellName = isWin ? 'cmd.exe' : 'sh (POSIX shell)';
  const syntaxHint = isWin
    ? '使用 Windows cmd 语法（如 dir, type, copy, del）。若需 PowerShell，请以 powershell -Command "..." 调用。'
    : '使用 POSIX shell 语法（如 ls, cat, cp, rm）。bash 特性可通过 bash -c "..." 显式调用。';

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
          '命令按前台写法给出，不要再加 & 或 nohup：命令自己放到后台的子进程在 shell 退出后不受管理，无法停止，也没有结束通知。' +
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
          if (local.credential.cwd === undefined) throw new Error('这个会话没有本地效果，不能执行命令');
          const cwd = local.credential.at(typeof args.cwd === 'string' ? args.cwd : undefined);
          logger.debug(`exec: ${command} (cwd: ${cwd})`);
          // 中止（前台时随回合，转后台之后随停止、撤回与停用）经 signal 按进程组停掉命令；已中止时起进程抛出
          const start = await prepareCommand(
            { sandbox: config.sandbox, proc },
            { credential: local.credential, approve: callCtx.approveFor, escape: callCtx.escape },
          );
          return start({ cmd: shellCmd, args: [shellFlag, command], cwd, signal: callCtx.signal });
        },
        { signal: callCtx.signal, output: callCtx.output, maxOutputSize: config.maxOutputSize },
      );
    },
  });
}
