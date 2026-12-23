// ============================================================
// 受保护的路径：插件配置 guardReadWrite（读写都要批）与 guardWrite（只有写要批）的条目换成路径规则。每项是一列勾选：
// - 内置类别：@ 打头的名字，规则按这次的部署现算，配置里只存名字（以后版本往某一类里加路径，所有人自动带上）。某类在这个
//   系统上没有条目时不列出；
// - 自己加的，四种写法按先后认：`~/` 开头的是用户主目录下的这一处与它下面的全部；绝对路径是这一处与它下面的全部；存储地址
//   （如 `self:/`）是存储的这个根下的这一处与它下面的全部；其余是正则，整条接在 `/` 后面对路径匹配（对路径里任一层起的那一截）。
//   数据目录自己所在的路径不算：数据目录里只看它下面的那一截，实例数据目录自己叫 .aalis 时，它里面的不因此都算。
// 按名字匹配写的（正则，内置类别里的同样）规则带 byName，其余写成具体位置：上面各级目录整个换掉也要批，由判定按规则的根认
// （api-reach 的 judgeReach），这里不另补。
// 两项的条目另写成给模型看的受保护路径说明（protectedNote）。
// ============================================================

import { join } from 'node:path';
import { DATA_DIR_NAME, type HostPaths } from '@aalis/api-host-paths';
import { foldPath, foldsCase, GIT_DIR_LANDING, type PathRule } from '@aalis/api-reach';
import { isHostAbsolutePath, isStorageUri, type StorageRoot, storageRootOf } from '@aalis/api-storage';
import type { TextRef } from '@aalis/schema-i18n';
import { t } from './texts.js';

/** 两项配置的键：读写都要批的、只有写要批的 */
export type GuardList = 'guardReadWrite' | 'guardWrite';

/** 触及用到的数据目录布局：宿主给的，加上存储定的几处位置 */
export type ReachPaths = HostPaths & {
  readonly state: string;
  readonly cache: string;
  readonly tmp: string;
  /** 默认工作区 */
  readonly workspace: string;
  /** 聊天窗口的文件夹各在它下面 */
  readonly places: string;
  /** 存下来就会自己生效的内容（人设、技能、她写的插件等） */
  readonly self: string;
  /** 会话收发与产生的附件 */
  readonly attachments: string;
};

/** 这次的部署：内置类别按它现算，自己加的存储地址按 rootPath 取根 */
export interface GuardContext {
  readonly paths: ReachPaths;
  /** 操作系统用户的主目录（真实路径） */
  readonly userHome: string;
  readonly platform: NodeJS.Platform;
  /** 安装集的形态：源码形态下有 packages/；npm 形态是 create-aalis 生成的项目 */
  readonly form: 'source' | 'npm';
  /** 安装集以外、守护进程加载了代码或会去找代码的目录，如经链接装进来的插件、按 Node 的规则往上找包的各级 node_modules */
  readonly codeDirs: readonly string[];
  /** 守护进程的入口文件（启动脚本的真实路径），取不到时不给；只在 npm 形态下算 */
  readonly entry?: string;
  /** 存储根的本机目录 */
  rootPath(root: StorageRoot): Promise<string>;
}

interface Category {
  readonly name: `@${string}`;
  readonly list: GuardList;
  readonly label: TextRef;
  readonly description: TextRef;
  /** 只在这几个系统上有条目；不写的各系统都有 */
  readonly platforms?: readonly NodeJS.Platform[];
  rules(ctx: GuardContext): PathRule[];
}

/** 用户主目录下的这几处；主目录是根目录（容器里常见）时拼出的是 /.ssh，不是 //.ssh */
const inHome = (ctx: GuardContext, ...rels: string[]): PathRule[] =>
  rels.map(rel => ({ path: `${ctx.userHome.replace(/\/+$/, '')}/${rel}` }));

/**
 * 按名字匹配的正则，整条接在斜杠后面（括起来：最外层有选择时也是整条）；数据目录自己所在的路径不算，数据目录里只看它下面
 * 的那一截
 */
function byName(regex: string, data: string): PathRule[] {
  const tail = `(${regex})`;
  return [
    { pattern: `/${tail}`, except: [{ path: data }], byName: true },
    { under: data, rest: `^/(.*/)?${tail}`, byName: true },
  ];
}

/**
 * 自己整个换掉要批、里面只有几处要批的目录：名字，与接在名字后面的那几处（都是正则，一处一条）。是链接时，指到的目录里同样只算这几处
 */
export interface Holder {
  readonly name: string;
  readonly rests: readonly string[];
}
/** git 目录：.git（子模块工作树里文件形式的也是），与裸仓库的两种约定名字 .bare、<名字>.git */
export const GIT_DIR: Holder = { name: '(\\.bare|[^/]*\\.git)', rests: [`($|/${GIT_DIR_LANDING})`] };
/** 编辑器与其他代理放配置的目录 */
const TOOL_DIRS: readonly Holder[] = [
  { name: '\\.vscode', rests: ['$', '/(tasks|settings)\\.json$'] },
  { name: '\\.claude', rests: ['$', '/settings(\\.local)?\\.json$'] },
  { name: '\\.cursor', rests: ['$', '/(hooks|mcp|permissions|sandbox|cli)\\.json$'] },
  { name: '\\.codex', rests: ['$', '/(config\\.toml|hooks\\.json)$', '/(rules|hooks)(/|$)'] },
];
export const HOLDERS: readonly Holder[] = [GIT_DIR, ...TOOL_DIRS];
const inHolder = ({ name, rests }: Holder): string[] => rests.map(rest => `${name}${rest}`);

const MAC_BROWSERS = [
  'Library/Application Support/Google',
  'Library/Application Support/Chromium',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/Microsoft Edge Beta',
  'Library/Application Support/Microsoft Edge Dev',
  'Library/Application Support/Microsoft Edge Canary',
  'Library/Application Support/Firefox',
  'Library/Application Support/Vivaldi',
  'Library/Application Support/Arc',
  'Library/Application Support/com.operasoftware.Opera',
  'Library/Application Support/com.operasoftware.OperaGX',
  'Library/Safari',
  'Library/Containers/com.apple.Safari',
  'Library/Cookies',
];

const LINUX_BROWSERS = [
  '.config/google-chrome',
  '.config/google-chrome-beta',
  '.config/google-chrome-unstable',
  '.config/chromium',
  '.config/BraveSoftware',
  '.config/microsoft-edge',
  '.config/microsoft-edge-beta',
  '.config/microsoft-edge-dev',
  '.config/vivaldi',
  '.config/opera',
  '.mozilla',
  'snap/firefox',
  'snap/chromium',
  'snap/brave',
  // Flatpak 装的浏览器
  '.var/app/org.mozilla.firefox',
  '.var/app/com.google.Chrome',
  '.var/app/org.chromium.Chromium',
  '.var/app/com.brave.Browser',
  '.var/app/com.microsoft.Edge',
];

const WINDOWS_BROWSERS = [
  'AppData/Local/Google/Chrome',
  'AppData/Local/Google/Chrome Beta',
  'AppData/Local/Google/Chrome Dev',
  'AppData/Local/Google/Chrome SxS',
  'AppData/Local/Chromium',
  'AppData/Local/BraveSoftware',
  'AppData/Local/Microsoft/Edge',
  'AppData/Local/Microsoft/Edge Beta',
  'AppData/Local/Microsoft/Edge Dev',
  'AppData/Local/Microsoft/Edge SxS',
  'AppData/Local/Vivaldi',
  'AppData/Roaming/Mozilla',
  'AppData/Roaming/Opera Software',
  // 应用商店装的，目录名是包名加发布者的标识，各台机器一样
  'AppData/Local/Packages/Mozilla.Firefox_n80bbvh6b1yt2',
  'AppData/Local/Packages/TheBrowserCompany.Arc_ttt1ap7aakyb4',
];

/** 三个系统各写各的：macOS、Windows，其余按 Linux 的 */
const bySystem = <T>(ctx: GuardContext, each: { mac: T; windows: T; linux: T }): T =>
  ctx.platform === 'darwin' ? each.mac : ctx.platform === 'win32' ? each.windows : each.linux;

/** 内置类别，按配置界面列出的先后 */
const CATEGORIES: readonly Category[] = [
  {
    name: '@aalis-data',
    list: 'guardReadWrite',
    label: t('guardHostData'),
    description: t('guardHostDataNote'),
    // 数据目录下只放行默认工作区、聊天窗口的文件夹、self 三个目录整个、本实例的日志与主配置；本会话临时区由触及按会话放回，
    // 别的场所的文件夹由触及按会话补上（插件入口的 reachOf）。
    // secrets.yaml 与布局里的目录常链接到别处（dotfiles 仓库、别的磁盘），另以它们为根各列一条，才能按真实路径补上
    rules: ({ paths }) => [
      {
        path: paths.data,
        except: [paths.workspace, paths.places, paths.self, paths.logs, paths.config].map(path => ({ path })),
      },
      ...[paths.secrets, paths.state, paths.cache, paths.run, paths.tmp, paths.attachments].map(path => ({ path })),
      // 同一部署下其他实例的数据目录：部署目录下缺省的 data/ 与别的 profile 的 data-<名>/
      { under: paths.app, rest: `^/${DATA_DIR_NAME}(-[^/]*)?(/|$)`, except: [{ path: paths.data }] },
    ],
  },
  {
    name: '@credentials',
    list: 'guardReadWrite',
    label: t('guardCredentials'),
    description: t('guardCredentialsNote'),
    rules: ctx => [
      ...inHome(
        ctx,
        '.ssh',
        '.aws',
        '.config/gh',
        '.gnupg',
        '.npmrc',
        '.netrc',
        '.git-credentials',
        '.docker/config.json',
        '.kube/config',
        // 放在工具自己目录里的凭据：所在目录的 bin 在 PATH 里时整个目录是沙箱放读的工具链目录，这几份另拒。cargo 的发布令牌，
        // RubyGems 的发布令牌（~/.gem/bin），uv 的凭据库（~/.local/share 下），LM Studio 的凭据
        '.cargo/credentials.toml',
        '.cargo/credentials',
        '.gem/credentials',
        '.local/share/uv/credentials',
        '.lmstudio/credentials',
      ),
      // Windows 上这几样工具把凭据存在 AppData 里；沙箱不在 AppData 里按名字找，npm 的全局配置在这里写成具体位置
      ...(ctx.platform === 'win32'
        ? inHome(
            ctx,
            '_netrc',
            'AppData/Roaming/GitHub CLI',
            'AppData/Roaming/gnupg',
            'AppData/Roaming/uv/data/credentials',
            'AppData/Roaming/npm/etc/npmrc',
          )
        : []),
      // 同上，工具装在哪不一定：npm 的全局配置（可以存令牌，在 Node 安装目录的 etc 下）与 Anaconda 的上报令牌
      { pattern: '/etc/(npmrc|aau_token)$', byName: true },
    ],
  },
  {
    name: '@keychain',
    list: 'guardReadWrite',
    label: t('guardKeychain'),
    description: t('guardKeychainNote'),
    platforms: ['darwin', 'win32'],
    // Windows 上是凭据管理器与保险库的存处，和解开它们的密钥
    rules: ctx =>
      ctx.platform === 'darwin'
        ? inHome(ctx, 'Library/Keychains')
        : inHome(
            ctx,
            'AppData/Roaming/Microsoft/Credentials',
            'AppData/Roaming/Microsoft/Vault',
            'AppData/Roaming/Microsoft/Protect',
            'AppData/Roaming/Microsoft/Crypto',
            'AppData/Local/Microsoft/Credentials',
            'AppData/Local/Microsoft/Vault',
          ),
  },
  {
    name: '@env',
    list: 'guardReadWrite',
    label: t('guardEnv'),
    description: t('guardEnvNote'),
    rules: () => [
      { pattern: '/\\.env[^/]*(/|$)', except: [{ pattern: '/\\.env\\.(example|sample|template)$' }], byName: true },
    ],
  },
  {
    name: '@process-env',
    list: 'guardReadWrite',
    label: t('guardProcessEnv'),
    description: t('guardProcessEnvNote'),
    platforms: ['linux'],
    // 各进程与各线程的环境变量，与读环境变量同一个判法；/proc/self 与 /proc/thread-self 是链接，按真实路径落在这两种写法上
    rules: () => [{ under: '/proc', rest: '^/[0-9]+/(task/[0-9]+/)?environ$' }],
  },
  {
    name: '@browsers',
    list: 'guardReadWrite',
    label: t('guardBrowsers'),
    description: t('guardBrowsersNote'),
    rules: ctx =>
      inHome(ctx, ...bySystem(ctx, { mac: MAC_BROWSERS, windows: WINDOWS_BROWSERS, linux: LINUX_BROWSERS })),
  },
  {
    name: '@other-apps',
    list: 'guardReadWrite',
    label: t('guardOtherApps'),
    description: t('guardOtherAppsNote'),
    platforms: ['darwin'],
    rules: ctx => inHome(ctx, 'Library/Containers', 'Library/Group Containers'),
  },
  {
    name: '@aalis-config',
    list: 'guardWrite',
    label: t('guardHostConfig'),
    description: t('guardHostConfigNote'),
    rules: ({ paths }) => [{ path: paths.config }, { path: paths.logs }],
  },
  {
    name: '@aalis-program',
    list: 'guardWrite',
    label: t('guardHostProgram'),
    description: t('guardHostProgramNote'),
    // 守护进程加载的代码：安装集的依赖与构建产物（源码形态下另有各包的），以及安装集以外加载的；npm 形态下另有每次启动在宿主上
    // 执行的入口与插件发现读依赖的 package.json（源码形态下它们是在改的源码）
    rules: ({ paths, codeDirs, form, entry }) => [
      { path: `${paths.app}/node_modules` },
      { path: `${paths.app}/dist` },
      { under: paths.app, rest: '^/packages/[^/]+/(dist|node_modules)(/|$)' },
      ...codeDirs.map(path => ({ path })),
      ...(form === 'npm' ? [{ path: `${paths.app}/package.json` }, ...(entry ? [{ path: entry }] : [])] : []),
    ],
  },
  {
    name: '@self',
    list: 'guardWrite',
    label: t('guardSelf'),
    description: t('guardSelfNote'),
    rules: ({ paths }) => [{ path: paths.self }],
  },
  {
    name: '@git',
    list: 'guardWrite',
    label: t('guardGit'),
    description: t('guardGitNote'),
    // 别的名字的裸仓库认不出，会话自己仓库的 git 目录另由触及按仓库补上
    rules: ({ paths }) => inHolder(GIT_DIR).flatMap(regex => byName(regex, paths.data)),
  },
  {
    name: '@shell',
    list: 'guardWrite',
    label: t('guardShell'),
    description: t('guardShellNote'),
    rules: ctx => [
      ...inHome(
        ctx,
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
      ),
      // PowerShell 的 profile 在文档目录里，文档目录常被挪到同步盘下，按名字认
      ...(ctx.platform === 'win32' ? byName('(Windows)?PowerShell/([^/]*_)?profile\\.ps1$', ctx.paths.data) : []),
    ],
  },
  {
    name: '@autostart',
    list: 'guardWrite',
    label: t('guardAutostart'),
    description: t('guardAutostartNote'),
    rules: ctx =>
      inHome(
        ctx,
        ...bySystem(ctx, {
          mac: ['Library/LaunchAgents'],
          windows: ['AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup'],
          linux: ['.config/systemd/user', '.config/autostart'],
        }),
      ),
  },
  {
    name: '@project-config',
    list: 'guardWrite',
    label: t('guardProjectConfig'),
    description: t('guardProjectConfigNote'),
    // 项目里会被工具自动执行的配置，其他代理与编辑器的可执行配置
    rules: ({ paths }) =>
      [
        '\\.envrc$',
        '[^/]*\\.code-workspace$',
        '\\.husky(/|$)',
        '\\.pre-commit-config\\.yaml$',
        '\\.mcp\\.json$',
        ...TOOL_DIRS.flatMap(inHolder),
      ].flatMap(regex => byName(regex, paths.data)),
  },
  {
    name: '@instructions',
    list: 'guardWrite',
    label: t('guardInstructions'),
    description: t('guardInstructionsNote'),
    // 项目指令与项目级设置
    rules: ({ paths }) => [...byName('(AALIS|AGENTS)\\.md$', paths.data), ...byName('\\.aalis(/|$)', paths.data)],
  },
];

/** 这一项在这个系统上的内置类别 */
const categoriesOf = (list: GuardList, platform: NodeJS.Platform) =>
  CATEGORIES.filter(category => category.list === list && (category.platforms?.includes(platform) ?? true));

/** 条目是这一项在这个系统上的哪个内置类别；不是类别名的没有 */
const categoryOf = (list: GuardList, entry: string, platform: NodeJS.Platform) =>
  categoriesOf(list, platform).find(category => category.name === entry);

const LABELS: Record<GuardList, TextRef> = {
  guardReadWrite: t('guardReadWriteLabel'),
  guardWrite: t('guardWriteLabel'),
};

const isHomeEntry = (entry: string) => entry.startsWith('~/');
/** ~/ 后面的那一截，去掉末尾的斜杠 */
const homeRel = (entry: string) => entry.slice(2).replace(/\/+$/, '');

/** 反斜杠后面接它就是它本身的 ASCII 符号 */
const ESCAPABLE = /^[!-/:-@[-`{-~]$/;
/** 不是元字符、原样就是它本身的 ASCII 可见字符 */
const LITERAL = /^[ -~]$/;
const META = '\\[]{}()|.*+?^$';

/** 方括号里的一项范围两头在同一类里：都是数字、都是小写字母或都是大写字母 */
const sameClass = (from: string, to: string) =>
  [/[0-9]/, /[a-z]/, /[A-Z]/].some(kind => kind.test(from) && kind.test(to)) && from <= to;

/**
 * 正则里判定（JS 正则，macOS 上不分大小写，点号也中换行）与沙箱（macOS 的 Seatbelt 原样拿去比）意思不同的写法：有的回第一处
 * （原样的那一截），没有的为 undefined。只收两边意思相同的，逐种用 sandbox-exec 核过：
 * - 不是元字符的 ASCII 可见字符；非 ASCII 的字，后面不接量词（沙箱按字节比，量词只管它最后一个字节）；
 * - 反斜杠接一个 ASCII 符号（`\.`、`\/`、`\-`、`\(` 这类）就是那个符号；接字母或数字的（`\d`、`\w`、`\s`、`\b`、`\1`、`\x41`、
 *   `\t`）沙箱当成别的意思或不中；
 * - 方括号里只有 ASCII 可见字符与两头在同一类（数字、小写字母、大写字母）里的范围，`-` 只放在开头（`^` 之后也算），不带反斜杠
 *   与 `[`（`[[:digit:]]` 沙箱当字符类名）；方括号里的非 ASCII 字沙箱按字节算；
 * - 点号与取反的方括号后面接 `*` 或 `+`：单独一个时沙箱只中一个字节，碰到多字节的字中的长度不同；
 * - 圆括号分组（`(` 后面不接 `?`）、`|`、`$`，接在一个字、方括号或分组后面的 `*`、`+`、`?`。
 * 不收的另有：`^`（插件接在斜杠后面，中间的 `^` 沙箱当成空）、`{`、`}`（计数量词沙箱不中）、单独的 `]`、量词后面再接量词
 * （懒惰量词）
 */
export function sandboxUnsupported(source: string): string | undefined {
  const chars = [...source];
  /** 上一个记号能不能接量词：atom 接 * + ?，wide（点号、取反的方括号）只接 * +（且一定要接），none 都不接 */
  type Token = 'atom' | 'wide' | 'none';
  let prev: Token = 'none';
  let prevText = '';
  for (let at = 0; at < chars.length; ) {
    const char = chars[at];
    let end = at + 1;
    let kind: Token;
    if ('*+?'.includes(char)) {
      if (prev === 'none' || (prev === 'wide' && char === '?')) return prevText + char;
      kind = 'none';
    } else {
      if (prev === 'wide') return prevText;
      if (char === '\\') {
        if (!ESCAPABLE.test(chars[at + 1] ?? '')) return chars.slice(at, at + 2).join('');
        end = at + 2;
        kind = 'atom';
      } else if (char === '[') {
        const close = chars.indexOf(']', at + 1);
        const body = chars.slice(at + 1, close);
        const negated = body[0] === '^';
        let i = negated ? 1 : 0;
        if (body[i] === '-') i++;
        const bad = () => chars.slice(at, close + 1).join('');
        if (i === body.length) return bad();
        while (i < body.length) {
          const item = body[i];
          if (!LITERAL.test(item) || item === '\\' || item === '[' || item === '-') return bad();
          if (body[i + 1] === '-') {
            if (i + 2 >= body.length || !sameClass(item, body[i + 2])) return bad();
            i += 3;
          } else i++;
        }
        end = close + 1;
        kind = negated ? 'wide' : 'atom';
      } else if (char === '.') kind = 'wide';
      else if (char === ')') kind = 'atom';
      // ( 后面接 ? 的分组与非 ASCII 的字接量词，都落在上面「量词前面不能接」那一条
      else if ('(|$'.includes(char)) kind = 'none';
      else if (META.includes(char)) return char;
      else if (LITERAL.test(char)) kind = 'atom';
      else if (char.codePointAt(0)! >= 0x80) kind = 'none';
      else return char;
    }
    prev = kind;
    prevText = chars.slice(at, end).join('');
    at = end;
  }
  return prev === 'wide' ? prevText : undefined;
}

/** 一条写得对不对：对的为 undefined，不对的给原因。按 guardRules 认的先后判 */
function entryProblem(list: GuardList, entry: string, platform: NodeJS.Platform): TextRef | undefined {
  const label = LABELS[list];
  if (entry.trim() === '') return t('guardEmpty', { label });
  if (entry.startsWith('@'))
    return categoryOf(list, entry, platform) ? undefined : t('guardUnknownCategory', { label, entry });
  if (isHomeEntry(entry)) return homeRel(entry) ? undefined : t('guardNoPath', { label, entry });
  if (isHostAbsolutePath(entry)) return undefined;
  if (isStorageUri(entry)) return storageRootOf(entry) ? undefined : t('guardNoRoot', { label, entry });
  try {
    new RegExp(`/(${entry})`);
  } catch {
    return t('guardBadPattern', { label, entry });
  }
  const form = sandboxUnsupported(entry);
  if (form !== undefined) return t('guardSandboxPattern', { label, form, entry });
  // 判定先把路径折叠，再用不分大小写的正则（带 i、不带 u）比：项要与折叠后的写法按同一种比法逐字对得上，不然连写法相同的
  // 路径也对不上（如 ß、ſ、ﬁ、开尔文符号、码位 0xFFFF 以上的大写字母）
  if (!foldsCase(platform)) return undefined;
  const folded = foldPath(entry);
  const same = new RegExp(`^${folded.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  return same.test(entry) ? undefined : t('guardFoldPattern', { label, folded, entry });
}

/**
 * 一项配置的字段：勾选列表，选项是这个系统上的内置类别（各带一行说明），默认全勾；自己加的接在末尾。写错的整份不用：拒绝
 * 激活，不悄悄回落到默认
 */
export function guardField(list: GuardList, platform: NodeJS.Platform) {
  const categories = categoriesOf(list, platform);
  return {
    type: 'multiselect' as const,
    label: LABELS[list],
    description: list === 'guardReadWrite' ? t('guardReadWriteDescription') : t('guardWriteDescription'),
    options: categories.map(({ name, label, description }) => ({ label, value: name, description })),
    default: categories.map(category => category.name as string),
    allowCustom: true as const,
    onInvalid: 'error' as const,
    validate: (value: unknown) =>
      (value as string[]).map(entry => entryProblem(list, entry, platform)).find(problem => problem !== undefined),
  };
}

/** 一项配置的条目换成路径规则（条目先经 guardField 的 validate 判过） */
export async function guardRules(list: GuardList, entries: readonly string[], ctx: GuardContext): Promise<PathRule[]> {
  const rules: PathRule[] = [];
  for (const entry of entries) {
    const category = categoryOf(list, entry, ctx.platform);
    if (category) rules.push(...category.rules(ctx));
    else if (isHomeEntry(entry)) rules.push(...inHome(ctx, homeRel(entry)));
    else if (isHostAbsolutePath(entry)) rules.push({ path: entry });
    else {
      const root = storageRootOf(entry);
      if (root) rules.push({ path: join(await ctx.rootPath(root), entry.slice(entry.indexOf(':/') + 2)) });
      else rules.push(...byName(entry, ctx.paths.data));
    }
  }
  return rules;
}

/** 给模型的受保护路径说明：两项配置的条目按先后写，内置类别写名字与说明，自己加的照写，某项没有条目时写无 */
export function protectedNote(entries: Readonly<Record<GuardList, readonly string[]>>, platform: NodeJS.Platform) {
  const items = (list: GuardList) => {
    const written = entries[list].map(entry => {
      const category = categoryOf(list, entry, platform);
      return category ? t('protectedCategory', { label: category.label, note: category.description }) : entry;
    });
    return written.length > 0 ? written : [t('protectedNone')];
  };
  return t('protectedPaths', { readWrite: items('guardReadWrite'), write: items('guardWrite') });
}
