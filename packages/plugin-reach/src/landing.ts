// ============================================================
// 持久化与自动执行落点：插件配置 landing 的条目换成路径规则。一条四种写法，按先后认：
// - `~/` 开头：用户主目录下的这一处与它下面的全部；装着它的各级目录（到用户主目录为止，不含）本身也算，免得在别处摆好整棵
//   子树再改名到位；
// - 绝对路径：这一处与它下面的全部；
// - 存储地址（如 `self:/`）：存储的这个根下的这一处与它下面的全部；
// - 其余是正则，整条接在 `/` 后面对路径匹配（对路径里任一层起的那一截）。数据目录自己所在的路径不算：数据目录里只看它下面的
//   那一截，实例数据目录自己叫 .aalis 时，它里面的不因此都成了落点
// ============================================================

import { join } from 'node:path';
import { GIT_DIR_LANDING, type PathRule } from '@aalis/api-reach';
import { isHostAbsolutePath, isStorageUri, STORAGE_ROOTS, type StorageRoot } from '@aalis/api-storage';
import type { TextRef } from '@aalis/schema-i18n';
import { t } from './texts.js';

/** 落点的默认条目：现行的整张清单，只在一个系统上有的开机自启按平台取 */
export function defaultLanding(platform: NodeJS.Platform): string[] {
  return [
    // 存下来就会自己生效的内容（人设、技能，以及宿主当代码装载的她写的插件），整个目录都算
    'self:/',
    // git：.git 本身（子模块工作树里文件形式的也是）与它里面的钩子、配置
    `\\.git($|/${GIT_DIR_LANDING})`,
    // shell 与登录
    ...[
      '.profile',
      '.bashrc',
      '.bash_profile',
      '.bash_login',
      '.bash_logout',
      '.zshenv',
      '.zprofile',
      '.zshrc',
      '.zlogin',
      '.zlogout',
      '.kshrc',
      '.cshrc',
      '.tcshrc',
      '.login',
      '.logout',
      '.config/fish',
      '.ssh',
      '.gitconfig',
      '.config/git',
    ].map(rel => `~/${rel}`),
    // 开机与登录时自启
    ...(platform === 'darwin' ? ['~/Library/LaunchAgents'] : []),
    ...(platform === 'linux' ? ['~/.config/systemd/user', '~/.config/autostart'] : []),
    // 项目里会被工具自动执行的配置，其他代理与编辑器的可执行配置
    '\\.envrc$',
    '\\.(vscode|claude|cursor|codex)$',
    '\\.vscode/(tasks|settings)\\.json$',
    '[^/]*\\.code-workspace$',
    '\\.husky(/|$)',
    '\\.pre-commit-config\\.yaml$',
    '\\.claude/settings(\\.local)?\\.json$',
    '\\.mcp\\.json$',
    '\\.cursor/(hooks|mcp|permissions|sandbox|cli)\\.json$',
    '\\.codex/(config\\.toml|hooks\\.json)$',
    '\\.codex/(rules|hooks)(/|$)',
    // 项目指令与项目级设置
    '(AALIS|AGENTS)\\.md$',
    '\\.aalis(/|$)',
  ];
}

const isHomeEntry = (entry: string) => entry.startsWith('~/');
/** ~/ 后面的那一截，去掉末尾的斜杠 */
const homeRel = (entry: string) => entry.slice(2).replace(/\/+$/, '');

/** 存储地址里的根名；不是存储地址或根名不认得时为 undefined */
function storageRootOf(entry: string): StorageRoot | undefined {
  if (!isStorageUri(entry)) return undefined;
  const root = entry.slice(0, entry.indexOf(':'));
  return (STORAGE_ROOTS as readonly string[]).includes(root) ? (root as StorageRoot) : undefined;
}

/** 一条写得对不对：对的为 undefined，不对的给原因。按 landingRules 认的先后判 */
export function landingEntryProblem(entry: string): TextRef | undefined {
  if (entry.trim() === '') return t('landingEmpty');
  if (isHomeEntry(entry)) return homeRel(entry) ? undefined : t('landingNoPath', { entry });
  if (isHostAbsolutePath(entry)) return undefined;
  if (isStorageUri(entry)) return storageRootOf(entry) ? undefined : t('landingNoRoot', { entry });
  try {
    new RegExp(`/(${entry})`);
    return undefined;
  } catch {
    return t('landingBadPattern', { entry });
  }
}

interface LandingContext {
  /** 操作系统用户的主目录（真实路径） */
  readonly userHome: string;
  /** 实例的数据目录 */
  readonly data: string;
  /** 存储根的本机目录 */
  rootPath(root: StorageRoot): Promise<string>;
}

/** 配置的条目换成落点的路径规则（条目先经 landingEntryProblem 判过） */
export async function landingRules(entries: readonly string[], ctx: LandingContext): Promise<PathRule[]> {
  // 用户主目录是根目录（容器里常见）时拼出的是 /.ssh，不是 //.ssh
  const userHome = ctx.userHome.replace(/\/+$/, '');
  const rules: PathRule[] = [];
  const holders = new Set<string>();
  for (const entry of entries) {
    if (isHomeEntry(entry)) {
      const rel = homeRel(entry);
      rules.push({ path: `${userHome}/${rel}` });
      const segments = rel.split('/');
      for (let depth = 1; depth < segments.length; depth++)
        holders.add(`${userHome}/${segments.slice(0, depth).join('/')}`);
    } else if (isHostAbsolutePath(entry)) {
      rules.push({ path: entry });
    } else {
      const root = storageRootOf(entry);
      if (root) {
        rules.push({ path: join(await ctx.rootPath(root), entry.slice(entry.indexOf(':/') + 2)) });
      } else {
        // 括起来：条目最外层有选择（a|b）时整条接在斜杠后面
        const tail = `(${entry})`;
        rules.push({ pattern: `/${tail}`, except: [{ path: ctx.data }] }, { under: ctx.data, rest: `^/(.*/)?${tail}` });
      }
    }
  }
  // 装着上面这些的目录本身
  for (const holder of holders) rules.push({ under: holder, rest: '^$' });
  return rules;
}
