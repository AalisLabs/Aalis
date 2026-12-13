// ============================================================
// 子进程环境：owner 的 login shell 环境，沙箱内另去掉两样并注入沙箱要的几项
//
// 环境用 owner 的 login shell 在一个目录下取一次，缓存在内存，不落盘；取不到时用守护进程的环境，1 分钟后再取（一次超时不能让
// 这个目录一直用守护进程的环境）。在哪个目录下取由调用方定：工作区在场所的主目录下取（项目的 .nvmrc、venv 这类按目录选的工具链
// 与 owner 自己的终端一致），聊天窗口在用户主目录下取（见插件入口的 forCall）。
// owner 自己的一轮拿到登录环境，不按名字或值猜凭据：密钥不靠出口过滤，靠只给 owner。别人的一轮与读限在围栏内的档位只留找命令
// 与用户名的几项（basicEnv）。沙箱里另去掉本实例自己的变量、ssh-agent 的 socket 与代理变量一族，临时目录指向本会话临时区，git 的
// 命令行配置接上沙箱要的几项，npm 的用户配置换成去掉认证键的副本，联网时代理变量指向公网代理。
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 读用户主目录的 .npmrc、在本会话临时区写去掉认证键的副本（不跟随链接）、按 PATH 找本机 Node 的头文件，这些路径不在存储根里
import { access, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
// biome-ignore lint/style/noRestrictedImports: 没有 SHELL 时取操作系统账户登记的 login shell
import { userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { type ProcessService, withoutProxyVariables } from '@aalis/api-process';
import type { Logger, ServiceSelection } from '@aalis/core';
import { isMissing, noFollow } from './host-dirs.js';

type Env = Record<string, string>;

/** 不带登录环境时留下的几项：找命令、主目录、用户名、shell、临时目录与语言（LC_ 开头的同样留） */
const BASIC = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG']);

/** 登录环境里只留 BASIC 的几项：owner 导出的别的变量（令牌、连接串这类）不给 */
export const basicEnv = (login: Readonly<Env>): Env =>
  Object.fromEntries(Object.entries(login).filter(([name]) => BASIC.has(name) || name.startsWith('LC_')));

/** 取环境的时限：rc 文件卡住（等输入、连网）时按取不到处理 */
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
/**
 * 网址里的账号密码（userinfo）：协议的 `//` 之后到主机之前最后一个 `@` 为止的一截，proxy、registry 这类值里可能写着。副本里去掉
 * 它，网址其余照留
 */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]*@/gi;
/**
 * 一行里 npm 读出的键，照它读用户配置的 ini 解析：第一个等号之前的那一截去掉首尾空白；两头是同一种引号的按 JSON 解开（单引号
 * 先去掉），不是的到第一个没转义的分号或井号为止，转义的分号、井号与反斜杠换成它本身；末尾的 [] 是数组的写法，不算在键里
 */
function npmrcKey(line: string): string {
  const at = line.indexOf('=');
  let key = (at < 0 ? line : line.slice(0, at)).trim();
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    if (key.startsWith("'")) key = key.slice(1, -1);
    try {
      key = String(JSON.parse(key));
    } catch {
      // 解不开的照原样，同 npm
    }
  } else {
    let plain = '';
    for (let i = 0; i < key.length && !';#'.includes(key[i]); i++) {
      if (key[i] === '\\' && i + 1 < key.length) plain += '\\;#'.includes(key[++i]) ? key[i] : `\\${key[i]}`;
      else plain += key[i];
    }
    key = plain.trim();
  }
  return key.endsWith('[]') ? key.slice(0, -2) : key;
}

/** SSH 地址的拉取改走 HTTPS（沙箱里没有 SSH 凭据），推送仍是 SSH（沙箱里推不了，要宿主执行） */
const HTTPS_HOSTS = ['github.com', 'gitlab.com'];

/**
 * 按 owner 的 login shell 取环境的入口：同一个主目录取到一次就一直用，同时来的调用共用一次取。共用的一次取不随哪一次调用
 * 停下，接 signal（本插件这次激活的）：停用、停机时 login shell 随之停下，以中止原因拒绝，不按取不到告警
 */
export function loginEnvs(deps: {
  process: ServiceSelection<ProcessService>;
  userHome: string;
  logger: Logger;
  signal: AbortSignal;
}) {
  const cache = new Map<string, { env: Promise<Env>; retryAt: number }>();

  /** 取不到时为 undefined */
  async function capture(home: string): Promise<Env | undefined> {
    try {
      if (!deps.process.present) throw new Error('没有进程服务');
      const proc = deps.process.use;
      const shell = process.env.SHELL || userInfo().shell;
      if (!shell) throw new Error('不知道 owner 的 login shell（没有 SHELL，账户也没登记）');
      // 默认工作区目录由 runtime 初始化时建；主目录不在（窗口的文件夹还没建、或被删掉）时在用户主目录下取，与新开一个终端相同
      const cwd = await stat(home).then(
        s => (s.isDirectory() ? home : deps.userHome),
        () => deps.userHome,
      );
      const mark = `__AALIS_ENV_${crypto.randomUUID()}__`;
      const { stdout } = await proc.execFile(shell, ['-i', '-l', '-c', `printf '%s' '${mark}'; /usr/bin/env -0`], {
        cwd,
        timeout: CAPTURE_TIMEOUT_MS,
        input: '',
        signal: deps.signal,
      });
      const at = stdout.indexOf(mark);
      if (at < 0) throw new Error(`${shell} 的输出里没有环境`);
      return Object.fromEntries(
        stdout
          .slice(at + mark.length)
          .split('\0')
          .filter(line => line.includes('='))
          .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
      );
    } catch (err) {
      deps.signal.throwIfAborted();
      deps.logger.warn(
        `没取到 owner 的 login shell 环境（主目录 ${home}），子进程用守护进程的环境，1 分钟后再取:`,
        err,
      );
      return undefined;
    }
  }

  return (home: string): Promise<Env> => {
    const cached = cache.get(home);
    if (cached && Date.now() < cached.retryAt) return cached.env;
    const entry = {
      retryAt: Number.POSITIVE_INFINITY,
      env: capture(home).then(env => {
        if (env) return env;
        entry.retryAt = Date.now() + RETRY_AFTER_MS;
        return { ...process.env } as Env;
      }),
    };
    cache.set(home, entry);
    return entry.env;
  };
}

/**
 * 沙箱里的命令拿到的环境：给的环境（登录环境或 basicEnv）去掉本实例的变量（instancePrefix 开头的，即 api-host-paths 的
 * envPrefix：数据目录这类本实例的配置）、ssh-agent 的 socket 与代理变量一族（沙箱里联网只连得上公网代理，登录环境里的代理连
 * 不上），注入临时目录（本会话临时区）、npm 的用户配置（去掉认证键与网址里账号密码的副本，写在本会话临时区）、本机 Node 的头
 * 文件、浏览器的缓存目录，关掉 pnpm 的构建产物缓存（沙箱里构建出的产物不能被沙箱外的安装直接复用），SSH 地址的拉取走 HTTPS。
 * homeInTmp 时 HOME 也指向本会话临时区（随 HOME 走的配置与缓存一起过去）。给了 proxy（公网代理的地址）时写上指向它的代理
 * 变量，大小写两种与 npm 的，加上让 Node 自带的 fetch 与 http 认代理变量的 NODE_USE_ENV_PROXY，同网络服务给子进程写的；不写
 * NO_PROXY：本机别的端口沙箱里本来就连不上
 */
export async function sandboxEnv(
  given: Readonly<Env>,
  sessionTmp: string,
  userHome: string,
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
  const npmrc = join(sessionTmp, 'npmrc');
  const owned = await readFile(join(userHome, '.npmrc'), 'utf8').catch(err => {
    if (isMissing(err)) return '';
    throw err;
  });
  // 临时区在沙箱里可写，沙箱里的命令随时能把 npmrc、临时区本身换成符号链接，骗守护进程去改写别处：副本先以随机名独占创建，
  // 再改名盖过去，两步都不跟随路径上的链接（noFollow）：npmrc 是链接时换掉的是链接本身。npm 按回车或换行分行
  const staging = join(sessionTmp, `.npmrc-${crypto.randomUUID()}`);
  const kept = owned
    .split(/[\r\n]+/)
    .filter(line => !NPMRC_SECRET.test(npmrcKey(line)))
    .map(line => line.replace(URL_USERINFO, '$1'));
  await writeFile(noFollow(staging), kept.join('\n'), { mode: 0o600, flag: 'wx' });
  await rename(noFollow(staging), noFollow(npmrc));
  const nodeDir = await nodeDirOf(env.PATH);
  const injected: Env = {
    TMPDIR: sessionTmp,
    ...(homeInTmp && { HOME: sessionTmp }),
    npm_config_userconfig: npmrc,
    npm_config_side_effects_cache: 'false',
    PUPPETEER_CACHE_DIR: join(sessionTmp, 'puppeteer'),
    ...(nodeDir ? { npm_config_nodedir: nodeDir } : {}),
    ...(proxy && {
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
      npm_config_proxy: proxy,
      npm_config_https_proxy: proxy,
      NODE_USE_ENV_PROXY: '1',
    }),
  };
  // npm 的环境变量不分大小写：同名的旧值去掉，免得两份打架
  for (const name of Object.keys(env)) {
    if (Object.keys(injected).some(key => key.toLowerCase() === name.toLowerCase())) delete env[name];
  }
  const git = HTTPS_HOSTS.flatMap(
    (host): Array<[string, string]> => [
      [`url.https://${host}/.insteadOf`, `git@${host}:`],
      [`url.https://${host}/.insteadOf`, `ssh://git@${host}/`],
      [`url.git@${host}:.pushInsteadOf`, `git@${host}:`],
      [`url.ssh://git@${host}/.pushInsteadOf`, `ssh://git@${host}/`],
    ],
  );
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
    const bin = await realpath(join(dir, 'node')).catch(() => undefined);
    if (!bin) continue;
    const prefix = dirname(dirname(bin));
    return access(join(prefix, 'include', 'node', 'node.h')).then(
      () => prefix,
      () => undefined,
    );
  }
  return undefined;
}
