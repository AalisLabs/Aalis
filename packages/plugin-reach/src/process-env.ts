// ============================================================
// 子进程环境：owner 的 login shell 环境，沙箱内另去掉两样并注入沙箱要的几项
//
// 环境用 owner 的 login shell 在用户主目录下取一次，缓存在内存，不落盘；取不到时用守护进程的环境，1 分钟后再取（一次超时不能让
// 之后一直用守护进程的环境）。Windows 没有 login shell，用守护进程的环境。工作区的会话在沙箱里跑的命令，另在沙箱里、场所的目录下取：认得到项目里按目录选工具链的设置。
// owner 自己的一轮拿到登录环境，不按名字或值猜凭据：密钥不靠出口过滤，靠只给 owner。别人的一轮与读限在围栏内的档位只留找命令
// 与用户名的几项（basicEnv）。沙箱里另去掉本实例自己的变量、ssh-agent 的 socket 与代理变量一族，临时目录指向本会话临时区，git 的
// 命令行配置接上沙箱要的几项，npm 的用户配置换成去掉认证键的副本，联网时代理变量指向公网代理。
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 读用户主目录的 .npmrc、在本会话临时区写去掉认证键的副本（不跟随链接）、按 PATH 找本机 Node 的头文件，这些路径不在存储根里
import { access, lstat, realpath, rename, rm, writeFile } from 'node:fs/promises';
// biome-ignore lint/style/noRestrictedImports: 没有 SHELL 时取操作系统账户登记的 login shell
import { userInfo } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { type ProcessService, proxyVariables, withoutProxyVariables } from '@aalis/api-process';
import type { ReachCredential } from '@aalis/api-reach';
import type { SandboxService } from '@aalis/api-sandbox';
import type { Logger, ServiceSelection } from '@aalis/core';
import { diskAnswers } from '@aalis/util-node-content-dirs';
import { inDir } from '@aalis/util-node-nofollow';
import { isMissing, readRegular } from './host-dirs.js';

export type Env = Record<string, string>;

const isWindows = () => process.platform === 'win32';

/** 不带登录环境时留下的几项：找命令、主目录、用户名、shell、临时目录与语言（LC_ 开头的同样留） */
const BASIC = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG']);

/** Windows 上留下的（那里变量名不分大小写）：再加上系统自己设的各目录，少了 SystemRoot 许多程序起不来 */
const BASIC_WINDOWS = new Set([
  ...BASIC,
  ...[
    'PATHEXT',
    'COMSPEC',
    'SYSTEMROOT',
    'SYSTEMDRIVE',
    'WINDIR',
    'OS',
    'PROCESSOR_ARCHITECTURE',
    'NUMBER_OF_PROCESSORS',
  ],
  ...['USERNAME', 'USERDOMAIN', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP'],
  ...['PROGRAMDATA', 'ALLUSERSPROFILE', 'PUBLIC', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432'],
  ...['COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432'],
]);

/** 登录环境里只留名单上的几项：owner 导出的别的变量（令牌、连接串这类）不给 */
export const basicEnv = (login: Readonly<Env>): Env => {
  const [names, fold] = isWindows()
    ? [BASIC_WINDOWS, (name: string) => name.toUpperCase()]
    : [BASIC, (name: string) => name];
  const kept = (name: string) => names.has(name) || name.startsWith('LC_');
  return Object.fromEntries(Object.entries(login).filter(([name]) => kept(fold(name))));
};

/** login shell 起来之后给出环境的时限：rc 文件卡住（等输入、连网）时按取不到处理 */
const CAPTURE_TIMEOUT_MS = 10_000;
/** 取不到时这么久之后再取 */
const RETRY_AFTER_MS = 60_000;

/** ssh-agent 的 socket：ssh-agent 不对沙箱开放，经 SSH 的推送要宿主执行 */
const SSH_AGENT_SOCK = 'SSH_AUTH_SOCK';
/**
 * npm 定义的认证键：令牌、用户名与密码、客户端证书与私钥（文件或内联），对 {@link npmrcKey} 读出的键比。~/.npmrc 读写都要批，
 * 沙箱里的 npm 读的是去掉这些键（与网址里的账号密码）的副本
 */
const NPMRC_SECRET = /(^|:)(_authToken|_auth|_password|username|password|(cert|key)(file)?)$/i;
/** 用户主目录的 .npmrc 至多读这么多字节：常见的只有几行到几十行，与项目指令文件取同一个上限，超过的报错不读 */
const NPMRC_BYTES = 1024 * 1024;
/**
 * 网址里的账号密码（userinfo）：协议的 `//` 之后到主机之前最后一个 `@` 为止的一截，proxy、registry 这类值里可能写着。副本里去掉
 * 它，网址其余照留
 */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]*@/gi;
/** npm 读用户配置的 ini 解析怎样分一行：`[…]` 后面只有空白的是节名，别的按第一个等号分成键与值（没有等号的值为真） */
const INI_LINE = /^\[([^\]]*)\]\s*$|^([^=]+)(=(.*))?$/;

/** ini 的一段（节名、键或值）去掉首尾空白后两头是同一种引号：整段按 JSON 解开，不找注释 */
function quoted(part: string): boolean {
  const text = part.trim();
  return (text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"));
}

/** ini 的一段里注释从哪起：引号括起的没有注释；不是的从第一个没被反斜杠转义的分号或井号起，交回它的位置；没有注释时为 -1 */
function commentAt(part: string): number {
  if (quoted(part)) return -1;
  for (let i = 0; i < part.length; i++) {
    if (part[i] === '\\') i++;
    else if (part[i] === ';' || part[i] === '#') return i;
  }
  return -1;
}

/** 一段去掉注释：注释的那个符号留着，之后的不要 */
function uncommented(part: string): string {
  const at = commentAt(part);
  return at < 0 ? part : part.slice(0, at + 1);
}

/**
 * 一行的键，认证键的判定用，照 npm 读用户配置的 ini 解析：第一个等号之前的那一截去掉首尾空白；引号括起的按 JSON 解开（单引号先
 * 去掉），不是的到注释为止（转义不展开：认证键的名字是字母与下划线、前面是冒号或开头，展不展开判定一样）；末尾的 [] 是数组的
 * 写法，不算在键里
 */
function npmrcKey(line: string): string {
  const at = line.indexOf('=');
  const part = at < 0 ? line : line.slice(0, at);
  let key = part.trim();
  if (quoted(part)) {
    if (key.startsWith("'")) key = key.slice(1, -1);
    try {
      key = String(JSON.parse(key));
    } catch {
      // 解不开的照原样，同 npm
    }
  } else {
    const comment = commentAt(part);
    key = (comment < 0 ? part : part.slice(0, comment)).trim();
  }
  return key.endsWith('[]') ? key.slice(0, -2) : key;
}

/**
 * 这一行在副本里写成什么，只留 npm 读得到的，照 ini 的解析：空行、整行注释（开头空白之后是井号或分号）与认不出的行（开头就是等号
 * 这类）不写，交回 undefined；节名去掉括号里的注释；键里有注释的，从注释起到行尾都不写（等号之后 npm 会读成这个键的值，但它写在
 * 注释后面，注释掉的认证行就会这样接在键后面）；别的去掉值里的注释。注释的那个符号留着：连它一起去掉，剩下的可能两头是引号、或
 * 成了节名的写法，npm 就读成别的
 */
function npmReads(line: string): string | undefined {
  if (/^\s*([#;]|$)/.test(line)) return undefined;
  const [, section, key, assigned, value] = INI_LINE.exec(line) ?? [];
  if (section !== undefined) return `[${uncommented(section)}]`;
  if (key === undefined) return undefined;
  if (commentAt(key) >= 0) return uncommented(key);
  return assigned === undefined ? key : `${key}=${uncommented(value)}`;
}

/** SSH 地址的拉取改走 HTTPS（沙箱里没有 SSH 凭据），推送仍是 SSH（沙箱里推不了，要宿主执行） */
const HTTPS_HOSTS = ['github.com', 'gitlab.com'];

/** 本机的回环地址，不经代理 */
const LOOPBACK = 'localhost,127.0.0.1,::1';

/** 用 owner 的 login shell 取一次环境：run 按给的命令与参数起它，交回标准输出 */
async function loginShellEnv(run: (shell: string, args: string[]) => Promise<string>): Promise<Env> {
  const shell = process.env.SHELL || userInfo().shell;
  if (!shell) throw new Error('不知道 owner 的 login shell（没有 SHELL，账户也没登记）');
  const mark = `__AALIS_ENV_${crypto.randomUUID()}__`;
  const stdout = await run(shell, ['-i', '-l', '-c', `printf '%s' '${mark}'; /usr/bin/env -0`]);
  const at = stdout.indexOf(mark);
  if (at < 0) throw new Error(`${shell} 的输出里没有环境`);
  return Object.fromEntries(
    stdout
      .slice(at + mark.length)
      .split('\0')
      .filter(line => line.includes('='))
      .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

interface Captured {
  env: Promise<Env>;
  retryAt: number;
}

/**
 * 取到一次就一直用，同时来的共用一次取；取不到时记 warn、这一次起交 fallback，1 分钟后再取。共用的一次取不随哪一次调用停下，
 * 接 signal（本插件这次激活的）：停用、停机时 login shell 随之停下，以中止原因拒绝，不按取不到告警
 */
function reuse(
  last: Captured | undefined,
  { capture, fallback, failure }: { capture(): Promise<Env>; fallback(): Env; failure: string },
  { logger, signal }: { logger: Logger; signal: AbortSignal },
): Captured {
  if (last && Date.now() < last.retryAt) return last;
  const entry: Captured = {
    retryAt: Number.POSITIVE_INFINITY,
    env: capture().catch(err => {
      signal.throwIfAborted();
      logger.warn(`${failure}，1 分钟后再取:`, err);
      entry.retryAt = Date.now() + RETRY_AFTER_MS;
      return fallback();
    }),
  };
  return entry;
}

/** 一个进程自己的环境。Windows 上系统写作 Path，展开成普通对象后按 PATH 取不到，换成这个写法 */
export const envOf = (given: Readonly<Env>): Env =>
  Object.fromEntries(
    Object.entries(given).map(([name, value]) => [isWindows() && name.toUpperCase() === 'PATH' ? 'PATH' : name, value]),
  );

/** 守护进程自己的环境：起 login shell 的环境，取不到时也用它 */
const daemonEnv = (): Env => envOf(process.env as Env);

/**
 * owner 的登录环境：login shell 在用户主目录下、沙箱外跑。不在场所的目录（窗口的文件夹、工作区与项目的目录）下跑：那里沙箱里
 * 可写，交互式 shell 的提示符与钩子会读、执行当前目录里的文件
 */
export function loginEnvs(deps: {
  process: ServiceSelection<ProcessService>;
  userHome: string;
  logger: Logger;
  signal: AbortSignal;
}) {
  if (isWindows()) return async (): Promise<Env> => daemonEnv();
  let cached: Captured | undefined;
  const capture = () =>
    loginShellEnv(async (shell, args) => {
      if (!deps.process.present) throw new Error('没有进程服务');
      const { stdout } = await deps.process.use.execFile(shell, args, {
        cwd: deps.userHome,
        timeout: CAPTURE_TIMEOUT_MS,
        input: '',
        signal: deps.signal,
      });
      return stdout;
    });
  return (): Promise<Env> => {
    cached = reuse(
      cached,
      { capture, fallback: daemonEnv, failure: '没取到 owner 的 login shell 环境，子进程用守护进程的环境' },
      deps,
    );
    return cached.env;
  };
}

/** 交出在沙箱里起 login shell 用的凭据：它给的环境是 env 换成沙箱里的那一份 */
export type ShellCredential = (env: Env) => Promise<ReachCredential>;

/**
 * 工作区会话的登录环境：认得到项目里按目录选工具链的设置。login shell 在沙箱里跑，在用户主目录下与场所的目录（dir）下各一次，
 * 后一次比前一次改了什么，照样改到 login（沙箱外取的登录环境）上：启动脚本在沙箱里取不到的东西两次都没有，不算改动。场所的
 * 目录里的文件沙箱里的命令改得了，被 login shell 执行的只在沙箱里跑，也写不了场所的目录。每个会话取一次：新开的会话认得到改过的项目设置，取到的值里
 * 带着的本会话临时区也不会串到别的会话
 */
export function workspaceEnvs(deps: {
  sandbox: ServiceSelection<SandboxService>;
  userHome: string;
  logger: Logger;
  signal: AbortSignal;
}) {
  const sessions = new Map<string, Captured>();
  return {
    async get(sessionId: string, dir: string, login: Readonly<Env>, shellCredential: ShellCredential): Promise<Env> {
      if (isWindows()) return login;
      const capture = async () => {
        // 在断开的网络盘上的目录里起进程，主线程停在那里
        await diskAnswers(dir);
        const credential = await shellCredential(daemonEnv());
        const [home, here] = await Promise.all(
          [deps.userHome, dir].map(cwd =>
            loginShellEnv(async (cmd, args) => {
              // 只取环境：它执行的启动脚本里可以有项目的文件，不让它们往项目里写
              const late = new AbortController();
              const signal = AbortSignal.any([deps.signal, late.signal]);
              const command = { cmd, args, cwd, credential, signal, readOnly: true } as const;
              const shell = await deps.sandbox.use.spawn(command);
              // 起来之后才计时：沙箱起它之前要先找路径，主目录大时头一次要十几秒
              const timer = setTimeout(() => late.abort(), CAPTURE_TIMEOUT_MS);
              const { code, stdout, stderr } = await shell.wait().finally(() => clearTimeout(timer));
              if (code !== 0) throw new Error(`${cmd} 没有正常退出（${code ?? '被停下'}）：${stderr.trim()}`);
              return stdout;
            }),
          ),
        );
        const env = { ...login };
        for (const name of Object.keys({ ...home, ...here })) {
          if (here[name] === home[name]) continue;
          if (here[name] === undefined) delete env[name];
          else env[name] = here[name];
        }
        return env;
      };
      const captured = reuse(
        sessions.get(sessionId),
        { capture, fallback: () => login, failure: `没取到 ${dir} 里的终端环境，用在用户主目录下取的` },
        deps,
      );
      sessions.set(sessionId, captured);
      return captured.env;
    },
    drop: (sessionId: string) => void sessions.delete(sessionId),
  };
}

/**
 * 沙箱里的命令拿到的环境：给的环境（登录环境或 basicEnv）去掉本实例的变量（instancePrefix 开头的，即 api-host-paths 的
 * envPrefix：数据目录这类本实例的配置）、ssh-agent 的 socket 与代理变量一族（沙箱里联网只连得上公网代理，登录环境里的代理连
 * 不上），注入临时目录（本会话临时区）、npm 的用户配置（userNpmrc 去掉认证键、注释与网址里账号密码的副本，写在本会话临时区）、本机
 * Node 的头文件、浏览器的缓存目录，关掉 pnpm 的构建产物缓存（沙箱里构建出的产物不能被沙箱外的安装直接复用），SSH 地址的拉取走
 * HTTPS。homeInTmp 时 HOME 也指向本会话临时区（随 HOME 走的配置与缓存一起过去）。给了 proxy（公网代理的地址）时写上指向它的
 * 代理变量（api-process 的 proxyVariables，网络服务给子进程写的也是这一份）。
 * Linux 上另有几处不同：命令有自己的回环地址，写 NO_PROXY，自己起的服务自己连得上（别的系统上本机别的端口本来就连不上，不写）；盖住的
 * 文件换上的替身只有大小、改动时间与执行位同原来的一样，git 只按这几样认文件变没变；XDG_RUNTIME_DIR 也指向本会话临时区，git 自己起的
 * 整理放在前台做完
 */
export async function sandboxEnv(
  given: Readonly<Env>,
  sessionTmp: string,
  userNpmrc: string,
  instancePrefix: string,
  homeInTmp: boolean,
  proxy: string | undefined,
): Promise<Env> {
  // 给的值都是字符串，去掉代理变量交回的也都是
  const env = withoutProxyVariables(
    Object.fromEntries(
      Object.entries(given).filter(([name]) => !name.startsWith(instancePrefix) && name !== SSH_AGENT_SOCK),
    ),
  ) as Env;
  let npmrc = join(sessionTmp, 'npmrc');
  // 不跟随链接、不阻塞地读：激活之后路径上哪一级被换成链接，跟过去读到的可以是任何文件。换成了链接的、不是普通文件的（命名管道等：
  // 主目录在可写范围里、又不拦它时，沙箱里的命令换得动）与过大的报错，不当作空的放过
  const bytes = await readRegular(userNpmrc, NPMRC_BYTES).catch(err => {
    if (isMissing(err)) return Buffer.alloc(0);
    if (err.code !== 'ELOOP') throw err;
    throw new Error(`${userNpmrc} 不读：它或上级目录在启动之后换成了链接，或者链接绕成了圈。重启后按新的读`);
  });
  if (bytes === undefined) throw new Error(`${userNpmrc} 不是普通文件（命名管道、设备等），不读`);
  if (typeof bytes === 'number') throw new Error(`${userNpmrc} 超过上限 ${NPMRC_BYTES} 字节，不读`);
  const owned = bytes.toString('utf8');
  // 临时区在沙箱里可写，沙箱里的命令随时能把 npmrc、临时区本身换成符号链接，骗守护进程去改写别处：副本先以随机名独占创建，
  // 再改名盖过去，都在按住的临时区里做（util-node-nofollow）。原处不是普通文件的（链接、目录等，目录改名盖不掉）先把它本身原样改名挪到
  // 临时区里的随机名下，随临时区一起清扫：不当场删，沙箱里的命令在里面建出超过路径长度上限的树、权限为 0 的目录也挡不住。
  // 副本放不上去时删掉，不留在临时区里。npm 按回车或换行分行；副本只写 npm 读得到的（见 npmReads），注释对 npm 不起作用，注释
  // 掉的认证行照样是凭据
  const kept = owned.split(/[\r\n]+/).flatMap(line => {
    const read = npmReads(line);
    return read === undefined || NPMRC_SECRET.test(npmrcKey(read)) ? [] : [read.replace(URL_USERINFO, '$1')];
  });
  await inDir(sessionTmp, async at => {
    const target = join(at, 'npmrc');
    const aside = () => join(at, `.npmrc-${crypto.randomUUID()}`);
    const staging = aside();
    try {
      await writeFile(staging, kept.join('\n'), { mode: 0o600, flag: 'wx' });
      const existing = await lstat(target).catch(err => {
        if (isMissing(err)) return undefined;
        throw err;
      });
      // 同时起的几条命令里先到的已经挪开了的，不用再挪
      if (existing && !existing.isFile())
        await rename(target, aside()).catch(err => {
          if (!isMissing(err)) throw err;
        });
      await rename(staging, target).catch(err => {
        // Windows 上正被别的命令的 npm 读着、或同时起的另一条正在换的换不掉：这条命令用自己写的这一份，随临时区一起清扫
        if (!isWindows() || err.code !== 'EPERM') throw err;
        npmrc = join(sessionTmp, basename(staging));
      });
    } catch (err) {
      await rm(staging, { force: true }).catch(() => {});
      throw err;
    }
  });
  const nodeDir = await nodeDirOf(env.PATH);
  const linux = process.platform === 'linux';
  const injected: Env = {
    TMPDIR: sessionTmp,
    ...(homeInTmp && { HOME: sessionTmp }),
    // 登录环境里的在 /run 下，沙箱里盖住了
    ...(linux && { XDG_RUNTIME_DIR: sessionTmp }),
    ...(isWindows() && { TEMP: sessionTmp, TMP: sessionTmp }),
    ...(isWindows() && homeInTmp && { USERPROFILE: sessionTmp, APPDATA: sessionTmp, LOCALAPPDATA: sessionTmp }),
    npm_config_userconfig: npmrc,
    npm_config_side_effects_cache: 'false',
    PUPPETEER_CACHE_DIR: join(sessionTmp, 'puppeteer'),
    ...(nodeDir ? { npm_config_nodedir: nodeDir } : {}),
    ...(proxy && proxyVariables(proxy)),
    ...(proxy && linux && { NO_PROXY: LOOPBACK, no_proxy: LOOPBACK }),
  };
  // npm 的环境变量、Windows 上的所有变量不分大小写：同名的旧值去掉，免得两份打架
  for (const name of Object.keys(env)) {
    if (Object.keys(injected).some(key => key.toLowerCase() === name.toLowerCase())) delete env[name];
  }
  const git = [
    ...HTTPS_HOSTS.flatMap(host => [
      [`url.https://${host}/.insteadOf`, `git@${host}:`],
      [`url.https://${host}/.insteadOf`, `ssh://git@${host}/`],
      [`url.git@${host}:.pushInsteadOf`, `git@${host}:`],
      [`url.ssh://git@${host}/.pushInsteadOf`, `ssh://git@${host}/`],
    ]),
    ...(linux
      ? [
          ['core.checkStat', 'minimal'],
          ['core.trustctime', 'false'],
          // 放到后台的整理随命令结束被停掉，每次都从头来，还留下 gc.pid，让沙箱外的 git gc 以为有一个在跑
          ['gc.autoDetach', 'false'],
        ]
      : []),
  ];
  // git 的命令行配置只有一组连续编号：沙箱要的几项接在登录环境原有的那组后面重新编号，原有的照留（计数不是数字时 git 本就
  // 读不了那组，从 0 编号）
  const base = /^\d+$/.test(env.GIT_CONFIG_COUNT ?? '') ? Number(env.GIT_CONFIG_COUNT) : 0;
  git.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${base + i}`] = key;
    env[`GIT_CONFIG_VALUE_${base + i}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(base + git.length);
  return { ...env, ...injected };
}

/** 这份 PATH 上的 node 所在的安装（带头文件的才算）：源码编译原生模块时 node-gyp 用它，不必去下载头文件 */
async function nodeDirOf(path: string | undefined): Promise<string | undefined> {
  for (const dir of (path ?? '').split(delimiter)) {
    if (!dir) continue;
    const node = join(dir, 'node');
    const bin = await diskAnswers(node)
      .then(() => realpath(node))
      .catch(() => undefined);
    if (!bin) continue;
    const prefix = dirname(dirname(bin));
    return access(join(prefix, 'include', 'node', 'node.h')).then(
      () => prefix,
      () => undefined,
    );
  }
  return undefined;
}
