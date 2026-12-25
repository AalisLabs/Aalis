// ============================================================
// 触及凭据：按一次工具调用签发，带品牌符号，冻结
//
// 签发时的触及定下场所的主目录；命令在哪执行、判定、存储兜底、沙箱策略与取不取得到子进程环境每次按当时的触及。签发时
// 没有本地效果的，这次调用里一直没有：主目录与本会话临时区是签发时备的。批过的一次性目标只在此刻要问时补上，不越过此刻的拒。
// 此刻的档位有命令的上限时，执行命令之前量上限里的目录。沙箱里的命令联网时环境里的代理变量指向沙箱策略放行的那个公网代理。
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 量上限里的目录要不跟随链接地合计大小与项数，存储服务没有这个能力
import { lstat, opendir, readdir } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import {
  type CommandLimits,
  commandOnline,
  judgeReach,
  REACH_CREDENTIAL,
  type Reach,
  type ReachAskReason,
  type ReachCredential,
  type ReachDecision,
  type ReachRequest,
  sandboxPolicyOf,
  withApproved,
} from '@aalis/api-reach';
import { type TextRef, toSource } from '@aalis/schema-i18n';
import { atEntry, entryName, inDir, nameOf, under, unopenable } from '@aalis/util-node-nofollow';
import { isMissing } from './host-dirs.js';
import { basicEnv, type Env, type ShellCredential, sandboxEnv } from './process-env.js';

interface CredentialDeps {
  /** 用户主目录的 .npmrc 的真实路径，激活时取：沙箱里 npm 的用户配置是它去掉认证键的副本 */
  npmrc: string;
  /** 本实例环境变量名的前缀（api-host-paths 的 envPrefix）：这样开头的不交给沙箱里的命令 */
  instancePrefix: string;
  /** 子进程的基础环境：客户端报的环境快照，没有时在用户主目录下取的 login shell 环境 */
  baseEnv(): Promise<Readonly<Env>>;
  /**
   * 工作区的会话才有：沙箱里跑的命令改用的基础环境，在沙箱里、场所的目录下取（见 workspaceEnvs）。客户端报过快照时不取，为
   * undefined
   */
  workspaceEnv?(login: Readonly<Env>, shellCredential: ShellCredential): Promise<Env> | undefined;
  /** 这一轮是 owner 自己的：子进程才带登录环境 */
  owner: boolean;
  /** 规整后的真实路径，不存在的按它之后会落在的地方取：要判的路径先经它（整个换掉的只取上级的） */
  canonical(path: string): Promise<string>;
  /** 会话记着的当前目录：凭据的 cwd 取它，没有时取主目录 */
  currentDir?: string;
  /** 此刻没有可用的沙箱的原因，能用时没有：要在沙箱外执行的命令按它写明为什么 */
  noSandbox(): TextRef | undefined;
  /** 这次调用碰了这个路径：判定放行、存储接着按它动手的（真实路径） */
  touched(path: string): void;
  /** 文件工具准了写这个路径，正要写（api-sandbox 的同名方法） */
  expectWrite(path: string): (from?: string) => void;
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
  /** 判定放行了的路径 */
  const passed = new Set<string>();
  /**
   * 要判的路径：规整后的真实路径。整个换掉的（whole：删除、移动的两端）动的是最后一段本身，最后一段是链接时不跟随：取上级的
   * 真实路径接上最后一段，判的、卡上写的与存储动的是同一个路径
   */
  const judgedPath = async (path: string, whole?: true) =>
    whole ? join(await deps.canonical(dirname(path)), entryName(path)) : deps.canonical(path);
  const canonicalOf = async (request: ReachRequest): Promise<ReachRequest> =>
    'path' in request ? { ...request, path: await judgedPath(request.path, request.whole) } : request;
  const credential: Omit<ReachCredential, typeof REACH_CREDENTIAL> = {
    platform: process.platform,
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
          inRange: decision.verdict === 'allow',
          ...(decision.verdict === 'ask' && { ask: `${subjectOf(request)}：${why(decision.reason, unsandboxed)}` }),
        })),
      );
      if (!verdict.ok) return { allowed: false, message: toSource(verdict.reason) };
      // 有拒的已经回了，剩下的都是要问的
      approved.push(...unmet.map(({ request }) => request));
      for (const target of targets) if ('path' in target) passed.add(target.path);
      return { allowed: true };
    },
    async permitted(effect, path, whole) {
      const real = await judgedPath(path, whole);
      const reach = withApproved(now(), approved, effect);
      if (judgeReach(reach, { effect, path: real, ...(whole && { whole }) }).verdict !== 'allow') return undefined;
      if (passed.has(real)) deps.touched(real);
      return { path: real, wrote: effect === 'write' ? deps.expectWrite(real) : () => {} };
    },
    sandboxPolicy: () => sandboxPolicyOf(now(), approved),
    async processEnv(mode) {
      // 取环境要等（login shell 可能要好几秒，沙箱里的那一份还要读写文件）：开头与每次等完各看一次此刻有没有本地效果，
      // 等的期间关掉的不交出环境
      const live = () => {
        const reach = now();
        if (reach.exec === 'none') throw new Error('这次调用没有本地效果，没有子进程环境');
        return reach;
      };
      live();
      const login = await deps.baseEnv();
      // 读限在围栏内的档位，沙箱里读不到用户主目录：不带登录环境，HOME 指到本会话临时区
      const fenced = (reach: ReturnType<typeof live>) => mode === 'sandbox' && reach.traits.read === 'fence';
      /** 沙箱里的那一份：代理变量指向这一刻沙箱策略（带上 granted 这些批过的目标）放行的公网代理 */
      const boxed = (env: Readonly<Env>, granted: readonly ReachRequest[]) => {
        const reach = live();
        // 命令此刻不在沙箱里跑的（换了档）没有沙箱策略，不写代理变量
        const network = reach.exec === 'sandbox' ? sandboxPolicyOf(reach, granted).network : 'off';
        const proxy = network === 'off' ? undefined : `http://127.0.0.1:${network.proxyPort}`;
        return sandboxEnv(env, reach.sessionTmp, deps.npmrc, deps.instancePrefix, fenced(reach), proxy);
      };
      // 批的只是这一条命令：在场所目录下起终端的凭据不带批过的目标，项目里的文件借不着
      const shellCredential: ShellCredential = async given => {
        const env = await boxed(given, []);
        return Object.create(credential, {
          processEnv: { value: async () => env },
          sandboxPolicy: { value: () => sandboxPolicyOf(now(), []) },
        });
      };
      const before = live();
      const own =
        mode === 'sandbox' && before.exec === 'sandbox' && deps.owner && !fenced(before)
          ? await deps.workspaceEnv?.(login, shellCredential)
          : undefined;
      const given = deps.owner && !fenced(live()) ? (own ?? login) : basicEnv(login);
      const env = mode === 'host' ? { ...given } : await boxed(given, approved);
      live();
      return env;
    },
  };
  // 品牌不可枚举：展开或 Object.assign 复制出来、改了方法再转交的对象不带它
  return Object.freeze(Object.defineProperty(credential, REACH_CREDENTIAL, { value: true })) as ReachCredential;
}

/** 同时在量的项至多这么多：量的经 libuv 的线程池，守护进程里别的文件读写也要用它 */
const MEASURE_WIDTH = 8;

/** 一个目录里的项分成这么多一份量，每份只打开一次它们所在的目录 */
const MEASURE_SHARE = 32;

/**
 * 量上限里的目录：合计的大小或项数超过上限、或量不出来时回原因。大小量的是 folders 下普通文件实际占用的空间合计（分到的块与
 * 大小取大的：macOS 上资源派生里的字节只在块数里，稀疏文件的块比大小少），项数是 folders 下的文件、目录与别的项的个数，不跟
 * 符号链接：folders 是激活时定下的真实路径，读盘经 util-node-nofollow，文件夹本身被沙箱里的命令换成链接的同样不跟、不计（与围栏不跟过去是
 * 同一件事），量不到围栏外。合计的任一项超过上限就停下不再往下量；目录按句柄逐批读，读出的名字一超过项数上限就不再读：几十万个
 * 空文件不计大小，量的开销以项数上限为界。不存在的、量的期间被删掉或挪走的不计，Windows 上系统打不开的（unix socket 的文件这类）只计个数；别的读不了（没有权限、路径超过长度上限、量的
 * 期间被换成指得到地方的链接等）回量不出，写明用文件工具删掉它在文件夹下的第一层：读不了的目录不能当成空的放过。同时在量的至多
 * MEASURE_WIDTH 份，一份里一项一项来，一批都落定才看下一批：回原因时没有还在走的量
 */
async function overLimit({ bytes, entries, folders }: CommandLimits): Promise<string | undefined> {
  let used = 0;
  let count = 0;
  let failed: { readonly path: string; readonly code: string } | undefined;
  const note = (path: string | Buffer, err: NodeJS.ErrnoException) => {
    if (!isMissing(err) && !unopenable(err)) failed ??= { path: String(path), code: err.code ?? '' };
  };
  const pending: Array<{ dir: string | Buffer; names: Array<string | Buffer> }> = [];
  /** 量 path 这一项，at 是它交给系统调用的写法；是目录的把里面的各项排进 pending */
  const measure = async (path: string | Buffer, at: string | Buffer): Promise<void> => {
    const entry = await lstat(at);
    if (entry.isFile()) used += Math.max(entry.size, entry.blocks * 512);
    if (!entry.isDirectory()) return;
    let names: Array<string | Buffer> = [];
    await inDir(path, async inside => {
      try {
        // 名字按字节读（见 nameOf）；Node 的类型没写 opendir 的 encoding 收 buffer
        for await (const child of await opendir(inside, { encoding: 'buffer' as BufferEncoding })) {
          names.push(nameOf(child.name as unknown as Buffer));
          if (++count > entries) return;
        }
      } catch (err) {
        if (!isMissing(err)) throw err;
        // 文件系统不给各项的类型时，Node 照 inside 逐项补查，刚被删掉的一项就让整个目录报不存在。改成只读名字的，不补查；目录自己
        // 没了的照样报
        const read = names.length;
        names = (await readdir(inside, { encoding: 'buffer' })).map(nameOf);
        // 数过的不减：同时在读的别的目录可能已经因为超过上限停下
        count += Math.max(0, names.length - read);
      }
    });
    if (count > entries) return;
    while (names.length > 0) pending.push({ dir: path, names: names.splice(-MEASURE_SHARE) });
  };
  await Promise.all(folders.map(folder => atEntry(folder, at => measure(folder, at)).catch(err => note(folder, err))));
  while (pending.length > 0 && used <= bytes && count <= entries && !failed)
    await Promise.all(
      pending.splice(-MEASURE_WIDTH).map(({ dir, names }) =>
        inDir(dir, async at => {
          for (const name of names) {
            if (used > bytes || count > entries) return;
            try {
              await measure(under(dir, name), under(at, name));
            } catch (err) {
              note(under(dir, name), err as NodeJS.ErrnoException);
            }
          }
        }).catch(err => note(dir, err)),
      ),
    );
  if (failed)
    return `量不出 ${failed.path} 的大小（${failed.code}）：用文件工具删掉 ${topEntry(folders, failed.path)} 之后再执行，删不掉的请 owner 处理`;
  const measured = `上限量的文件夹（${folders.join('、')}）合计超过`;
  if (count > entries) return `${measured}个数上限 ${entries} 项；先删掉里面用不着的文件与目录再执行`;
  if (used <= bytes) return undefined;
  const size = (n: number) => (n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
  return `${measured}大小上限 ${size(bytes)}；先删掉里面用不着的文件再执行`;
}

/** path 所在的那个上限文件夹下的第一层（path 就是文件夹本身时是它）：量不出的路径常长得没法交给工具，删这一层就删掉了它 */
function topEntry(folders: readonly string[], path: string): string {
  const folder = folders.find(each => path.startsWith(`${each}${sep}`)) ?? path;
  return join(folder, path.slice(folder.length + 1).split(sep)[0]);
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
  const refusal = refusalOf(decision, unsandboxed);
  return `${subject}：${decision.rule === 'no-local-effect' ? `${noLocal}，${refusal}` : refusal}`;
}

/** 判定直接拒的原因，不带要做什么；unsandboxed 同 {@link why} */
export function refusalOf(
  decision: Extract<ReachDecision, { verdict: 'deny' }>,
  unsandboxed: TextRef | undefined,
): string {
  switch (decision.rule) {
    case 'no-local-effect':
      return '没有本地效果';
    case 'by-id-path':
      return '这种写法按编号够到文件，判不出是哪个路径，换成真实路径';
    case 'terminal-device':
      return '终端设备，命令在沙箱里跑的档位读写不了';
    case 'boundary-policy':
      return `${why(decision.reason, unsandboxed)}，这个会话要人批时直接拒绝`;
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
      return '联网';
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
