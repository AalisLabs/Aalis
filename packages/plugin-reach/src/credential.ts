// ============================================================
// 触及凭据：按一次工具调用签发，带品牌符号，冻结
//
// 签发时的触及定下场所的主目录；命令在哪执行、判定、存储兜底、沙箱策略与取不取得到子进程环境每次按当时的触及。签发时
// 没有本地效果的，这次调用里一直没有：主目录与本会话临时区是签发时备的。批过的一次性目标只在此刻要问时补上，不越过此刻的拒。
// 此刻的档位有命令的上限时，执行命令之前量上限里的目录。沙箱里的命令联网时环境里的代理变量指向沙箱策略放行的那个公网代理。
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 量上限里的目录要按 lstat 不跟随链接地合计大小，存储服务没有这个能力
import { lstat, readdir } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import {
  type CommandLimits,
  commandOnline,
  judgeReach,
  matchesRule,
  REACH_CREDENTIAL,
  type Reach,
  type ReachAskReason,
  type ReachCredential,
  type ReachDecision,
  type ReachRequest,
  sandboxPolicyOf,
} from '@aalis/api-reach';
import { type TextRef, toSource } from '@aalis/schema-i18n';
import { basicEnv, sandboxEnv } from './process-env.js';

interface CredentialDeps {
  /** 操作系统用户的主目录：沙箱里 npm 的用户配置从这里的 .npmrc 去掉 npm 的认证键 */
  userHome: string;
  /** 本实例环境变量名的前缀（api-host-paths 的 envPrefix）：这样开头的不交给沙箱里的命令 */
  instancePrefix: string;
  /** 子进程的基础环境：客户端报的环境快照，没有时在场所的主目录下取的 login shell 环境 */
  baseEnv(home: string): Promise<Readonly<Record<string, string>>>;
  /** 这一轮是 owner 自己的：子进程才带登录环境 */
  owner: boolean;
  /** 规整后的真实路径，不存在的按它之后会落在的地方取：要判的路径先经它 */
  canonical(path: string): Promise<string>;
  /** 会话记着的当前目录：凭据的 cwd 取它，没有时取主目录 */
  currentDir?: string;
  /** 此刻没有可用的沙箱的原因，能用时没有：要在沙箱外执行的命令按它写明为什么 */
  noSandbox(): TextRef | undefined;
}

/** current 每次调用都算出这次调用当时的触及；noLocal 是没有本地效果时回给模型的缘由 */
export function issueCredential(
  current: () => Reach,
  deps: CredentialDeps,
  noLocal = '这个会话关掉了本机的读写与执行',
): ReachCredential {
  const issued = current();
  const local = issued.exec === 'none' ? undefined : issued;
  const now = local ? current : () => issued;
  const cwd = local && (deps.currentDir ?? local.home);
  /** 这次调用批过的一次性目标 */
  const approved: ReachRequest[] = [];
  const canonicalOf = async (request: ReachRequest): Promise<ReachRequest> =>
    'path' in request ? { ...request, path: await deps.canonical(request.path) } : request;
  const credential: Omit<ReachCredential, typeof REACH_CREDENTIAL> = {
    get exec() {
      return now().exec;
    },
    get limits() {
      const reach = now();
      return reach.exec === 'none' ? undefined : reach.limits;
    },
    get networkUnavailable() {
      const reach = now();
      return reach.exec !== 'none' && 'unavailable' in reach.proxy && commandOnline(reach, approved)
        ? reach.proxy.unavailable
        : undefined;
    },
    ...(local && { home: local.home, cwd, sessionTmp: local.sessionTmp }),
    // 没有本地效果时接在根上：判定一律拒，路径只写进回话
    at: input => resolve(cwd ?? sep, input || '.'),
    async require(requests, approve) {
      const targets = await Promise.all(requests.map(canonicalOf));
      const reach = now();
      const unsandboxed = deps.noSandbox();
      const judged = targets.map(request => ({ request, decision: judgeReach(reach, request) }));
      const unmet = judged.flatMap(({ request, decision }) =>
        decision.verdict === 'allow' ? [] : [{ request, decision }],
      );
      const refused = unmet.find(({ decision }) => decision.verdict === 'deny') ?? (approve ? undefined : unmet[0]);
      if (refused) return { allowed: false, message: explain(refused.decision, refused.request, noLocal, unsandboxed) };
      // 有拒的已经回了，此刻有本地效果；超了上限的不问 owner
      const limits = reach.exec === 'none' ? undefined : reach.limits;
      if (limits && targets.some(request => request.effect === 'exec')) {
        const over = await overLimit(limits);
        if (over) return { allowed: false, message: `执行命令：${over}` };
      }
      if (!approve) return { allowed: true };
      const verdict = await approve(
        judged.map(({ request, decision }) => ({
          ok: true,
          inRange: inFence(reach, request),
          ...(decision.verdict === 'ask' && { ask: `${subjectOf(request)}：${why(decision.reason, unsandboxed)}` }),
        })),
      );
      if (!verdict.ok) return { allowed: false, message: toSource(verdict.reason) };
      // 有拒的已经回了，剩下的都是要问的
      approved.push(...unmet.map(({ request }) => request));
      return { allowed: true };
    },
    async allows(effect, path, whole) {
      const real = await deps.canonical(path);
      const reach = now();
      const decision = judgeReach(reach, { effect, path: real, ...(whole && { whole }) });
      if (decision.verdict !== 'ask' || reach.exec === 'none') return decision.verdict === 'allow';
      const { platform } = reach.lists;
      return approved.some(
        target =>
          'path' in target &&
          target.effect === effect &&
          (matchesRule({ under: target.path, rest: '^$' }, real, platform) ||
            (effect === 'read' &&
              decision.reason.kind === 'boundary' &&
              matchesRule({ path: target.path }, real, platform))),
      );
    },
    sandboxPolicy: () => sandboxPolicyOf(now(), approved),
    async processEnv(mode) {
      // 取环境要等（login shell 可能要好几秒，沙箱里的那一份还要读写文件）：开头与每次等完各看一次此刻有没有本地效果，
      // 等的期间关掉的不交出环境
      const live = () => {
        const reach = now();
        if (!local || reach.exec === 'none') throw new Error('这次调用没有本地效果，没有子进程环境');
        return reach;
      };
      const base = await deps.baseEnv(live().home);
      const reach = live();
      // 读限在围栏内的档位，沙箱里读不到用户主目录：不带登录环境，HOME 指到本会话临时区
      const fenced = mode === 'sandbox' && reach.traits.read === 'fence';
      const given = deps.owner && !fenced ? base : basicEnv(base);
      // 沙箱里的代理变量指向这一刻沙箱策略放行的公网代理；命令此刻不在沙箱里跑的（换了档）没有沙箱策略，不写
      const network = mode === 'sandbox' && reach.exec === 'sandbox' ? sandboxPolicyOf(reach, approved).network : 'off';
      const proxy = network === 'off' ? undefined : `http://127.0.0.1:${network.proxyPort}`;
      const env =
        mode === 'host'
          ? { ...given }
          : await sandboxEnv(given, reach.sessionTmp, deps.userHome, deps.instancePrefix, fenced, proxy);
      live();
      return env;
    },
  };
  // 品牌不可枚举：展开或 Object.assign 复制出来、改了方法再转交的对象不带它
  return Object.freeze(Object.defineProperty(credential, REACH_CREDENTIAL, { value: true })) as ReachCredential;
}

/** 量上限里的目录：合计超过上限、或量不出来时回原因 */
async function overLimit({ bytes, folders }: CommandLimits): Promise<string | undefined> {
  let used = 0;
  try {
    for (const folder of folders) used += await bytesUnder(folder);
  } catch (err) {
    const { path, code } = err as NodeJS.ErrnoException;
    return `量不出 ${path} 的大小（${code}），请 owner 处理之后再执行`;
  }
  if (used <= bytes) return undefined;
  const size = (n: number) => (n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
  return `上限量的文件夹（${folders.join('、')}）合计已用 ${size(used)}，超过上限 ${size(bytes)}；先删掉里面用不着的文件再执行`;
}

/**
 * 目录下普通文件的大小合计，不跟符号链接。目录本身不在、量的期间被删掉的条目不计；别的读不了（没有权限等）抛出：读不了的目录
 * 量不出，不能当成空的放过
 */
async function bytesUnder(dir: string): Promise<number> {
  const gone = (err: unknown) => {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return 0;
  };
  const entries = await readdir(dir, { withFileTypes: true }).catch((err: unknown) => {
    gone(err);
    return [];
  });
  const sizes = await Promise.all(
    entries.map(entry => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return bytesUnder(path);
      return entry.isFile() ? lstat(path).then(stat => stat.size, gone) : 0;
    }),
  );
  return sizes.reduce((sum, size) => sum + size, 0);
}

/**
 * 在范围内：档位写限在围栏内（隔离、工作区），读的路径在范围内可读的根里、写的在不问就能写的根里。命令事先判不出会读写什么，
 * 只在读也限在围栏内的档位（隔离）里、在沙箱里跑时算：工作区档的沙箱读得到全机。联网与环境变量不算
 */
function inFence(reach: Reach, request: ReachRequest): boolean {
  if (reach.exec !== 'sandbox' || reach.traits.write !== 'fence') return false;
  const within = (roots: readonly string[], path: string) =>
    roots.some(root => matchesRule({ path: root }, path, reach.lists.platform));
  switch (request.effect) {
    case 'read':
      return 'path' in request && within(reach.readRoots ?? [], request.path);
    case 'write':
      return within(reach.writable, request.path);
    case 'exec':
      return !request.host && reach.traits.read === 'fence';
    case 'network':
      return false;
  }
}

/** 回给模型的话：要做什么、为什么不行 */
function explain(
  decision: Exclude<ReachDecision, { verdict: 'allow' }>,
  request: ReachRequest,
  noLocal: string,
  unsandboxed: TextRef | undefined,
): string {
  const subject = subjectOf(request);
  if (decision.verdict === 'ask')
    return `${subject}：${why(decision.reason, unsandboxed)}，要 owner 批准，这里没有可用的审批`;
  switch (decision.rule) {
    case 'no-local-effect':
      return `${subject}：${noLocal}，没有本地效果`;
    case 'by-id-path':
      return `${subject}：这种写法按编号够到文件，判不出是哪个路径，换成真实路径`;
    case 'boundary-policy':
      return `${subject}：${why(decision.reason, unsandboxed)}，这个会话要人批时直接拒绝`;
  }
}

function subjectOf(request: ReachRequest): string {
  switch (request.effect) {
    case 'read':
      return 'path' in request ? `读 ${request.path}` : '读环境变量';
    case 'write':
      return `写 ${request.path}`;
    case 'exec':
      return request.host ? '在沙箱外执行命令' : '执行命令';
    case 'network':
      return '执行要联网的命令';
  }
}

/** unsandboxed 是此刻没有可用的沙箱的原因：有它时，要在沙箱外执行写成没有可用的沙箱、要在本机直接执行 */
function why(reason: ReachAskReason, unsandboxed: TextRef | undefined): string {
  switch (reason.kind) {
    case 'boundary':
      if (reason.target === 'host-exec' && unsandboxed)
        return `没有可用的沙箱（${toSource(unsandboxed)}），要在本机直接执行`;
      return {
        'read-path': '不在这个会话可读的范围里',
        'write-path': '超出了可写范围',
        'host-exec': '要在沙箱外执行',
        network: '这个会话默认不联网',
      }[reason.target];
    case 'guard-read-write':
      return '读写都要批的位置（密钥、凭据、私人数据，或你列进来的）';
    case 'guard-write':
      return '改要批的位置（会被自动执行或生效的，或你列进来的）';
  }
}
