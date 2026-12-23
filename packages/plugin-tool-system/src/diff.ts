/**
 * /diff：看会话当前目录的 git 工作树。碰本机，先经判定（同 exec，经 api-sandbox 的 prepareCommand）：在凭据的当前目录依次跑
 * 状态、暂存区与工作区的差异，合成一份纯文本回复。判定要问的（如没有可用的沙箱、要在本机执行）当面问发指令的 owner 本人，
 * 问不到、不是 owner 的不问，由判定直接拒
 */

import type { TurnPeople } from '@aalis/api-authority';
import type { BoundCommands } from '@aalis/api-commands';
import type { ProcessService } from '@aalis/api-process';
import type { ReachService } from '@aalis/api-reach';
import { prepareCommand, type SandboxService } from '@aalis/api-sandbox';
import type { ServiceSelection } from '@aalis/core';
import { textClauses, textLines, textOf } from '@aalis/schema-i18n';
import { t } from './texts.js';

/** 依次跑的几条：回复里的写法与实际的参数（不着色，用户配置里写了总是着色的也不着色；输出是管道，git 不分页） */
const STEPS = [
  ['git status --short', ['-c', 'color.status=never', 'status', '--short']],
  ['git diff --cached', ['diff', '--no-color', '--cached']],
  ['git diff', ['diff', '--no-color']],
] as const;

/** git 的输出最多列这么多行 */
const MAX_LINES = 400;

/** 一段输出的各行，末尾的换行不算一行 */
const linesIn = (output: string) => (output === '' ? [] : output.replace(/\n$/, '').split('\n'));

export function registerDiffCommand(
  commands: BoundCommands,
  deps: {
    reach: ReachService;
    proc: ProcessService;
    sandbox: Pick<ServiceSelection<SandboxService>, 'present' | 'use'>;
    /** 这一轮是不是 owner：名单里每个人都是 owner 的账号 */
    isOwner(people: TurnPeople): boolean;
  },
): void {
  commands
    .command('diff', t('diffDescription'), { policy: { level: 'owner', confirm: false } })
    .action(async ({ session }) => {
      const { sessionId, platform, people, raw, confirm } = session;
      const credential = await deps.reach.forCall({ sessionId, platform, people });
      const ask = confirm && deps.isOwner(people) ? confirm : undefined;
      let start: Awaited<ReturnType<typeof prepareCommand>>;
      try {
        start = await prepareCommand(deps, {
          credential,
          ...(ask && {
            approve: async judgments => {
              const asks = judgments.flatMap(judgment =>
                judgment.ok && judgment.ask !== undefined ? [judgment.ask] : [],
              );
              if (asks.length === 0 || (await ask(t('diffAsk', { asks: textClauses(asks), command: raw })))) {
                return { ok: true };
              }
              return { ok: false, reason: t('diffDeclined') };
            },
          }),
        });
      } catch (err) {
        // 判定拒的原因（关闭档、要人批时直接拒绝、要问又问不到、没答应）
        return textOf(err);
      }
      const dir = credential.at(undefined);
      const transcript: string[] = [];
      try {
        for (const [label, args] of STEPS) {
          const result = await (await start({ cmd: 'git', args, cwd: dir, readOnly: true })).wait();
          transcript.push(`$ ${label}`, ...linesIn(result.stdout), ...linesIn(result.stderr));
          // 失败的照它的输出回（如不是 git 仓库），后面的不再跑
          if (result.code !== 0) break;
        }
      } catch (err) {
        // 本机起进程时找不到可执行文件或工作目录都是 ENOENT
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return t('diffNoGit', { dir });
        throw err;
      }
      const rest = transcript.length - MAX_LINES;
      return textLines([
        t('diffHeading', { dir }),
        transcript.slice(0, MAX_LINES).join('\n'),
        ...(rest > 0 ? [t('diffMore', { count: rest })] : []),
      ]);
    });
}
