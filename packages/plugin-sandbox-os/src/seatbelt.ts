// ============================================================
// seatbelt.ts — 把触及给的沙箱策略翻成 macOS 沙箱（Seatbelt）的规则（纯逻辑）
//
// 规则默认拒，后写的压过先写的；各段照 SandboxPolicy 写明的先后翻：
//   读：默认可读（有 readWithin 时默认拒，只放它列的根、系统目录与工具链目录）→ readDeny 拒 → readAllow 放回 → 读得到的
//   地方（读的根、拒读规则自带的例外、放回的）的各级上级只放查属性，读限在根里时另放根目录下的链接；
//   写：只放 write → writeDeny 拒 → writeExceptions 放回 → locatedDeny 拒 → writeAllow 放回；
//   联网：unix socket 只放给的目录里的，开关都一样；关时 IP 一律不通；开时出网只放本机公网代理的那个端口，命令起的服务照样
//   能监听、应答。
// 正则照原样交给 Seatbelt：不区分大小写的卷上它按不分大小写比（与触及在 macOS 上的判法一致）。
// ============================================================

import type { PathMatcher, PathRule, SandboxPolicy } from '@aalis/api-reach';

/**
 * 读限在根里时也放的系统目录：shell、系统自带的命令与库、证书与时区，以及 /private/var/select（/bin/sh 选用哪个 shell、
 * /usr/bin/git 等命令行工具的转发程序选用哪份开发者目录的链接，读不到时 sh 报错、转发程序起不来）
 */
const SYSTEM_READ = [
  '/usr',
  '/bin',
  '/sbin',
  '/System',
  '/Library/Apple',
  '/Library/Developer/CommandLineTools',
  '/private/etc',
  '/private/var/db/timezone',
  '/private/var/select',
  '/dev',
];

/**
 * 根目录下指到 /private 里的链接。经它们写的路径（/etc/hosts、/var/folders/…）要先读链接本身才解析得到真实路径，读限在根里
 * 时不放它们，经链接的读一律被拒，主机名也解析不出（解析要读 /etc 下的文件）。只放查属性：链接指到的地方照旧按读的根判
 */
const ROOT_LINKS = ['/etc', '/tmp', '/var'];

/**
 * 沙箱里找得到的系统服务：证书校验、用户与组的名字、系统日志与通知、网络配置与主机名解析。别的一律找不到：系统服务在沙箱外
 * 替调用方做事，做不做由服务自己判，不归这里的规则管（打开应用、剪贴板、给别的应用发事件都经系统服务）
 */
const MACH_SERVICES = [
  'com.apple.TrustEvaluationAgent',
  'com.apple.trustd',
  'com.apple.trustd.agent',
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.opendirectoryd.membership',
  'com.apple.system.notification_center',
  'com.apple.system.logger',
  'com.apple.SystemConfiguration.configd',
  'com.apple.dnssd.service',
];

/** 写得进的设备 */
const DEVICES = ['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/dtracehelper', '/dev/urandom'];

/** 规则里的字符串：反斜杠与引号转义 */
const quote = (text: string) => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function filter(matcher: PathMatcher): string {
  if ('path' in matcher) return `(subpath ${quote(matcher.path)})`;
  if ('pattern' in matcher) return `(regex ${quote(matcher.pattern)})`;
  if (!matcher.rest.startsWith('^')) throw new Error(`路径规则的 rest 要锚在开头（以 ^ 开头）：${matcher.rest}`);
  return `(regex ${quote(`^${escapeRegex(matcher.under)}${matcher.rest.slice(1)}`)})`;
}

function ruleFilter(rule: PathRule): string {
  const own = filter(rule);
  if (!rule.except?.length) return own;
  return `(require-all ${own} ${rule.except.map(each => `(require-not ${filter(each)})`).join(' ')})`;
}

const within = (root: string, path: string) => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);

/** path 的各级上级（不含 path 自己），由近到远 */
function ancestorsOf(path: string): string[] {
  const out: string[] = [];
  for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) out.push(path.slice(0, at));
  out.push('/');
  return out;
}

/** 余下一截开头那几段不含正则写法的目录：`^/packages/[^/]+/…` 是 /packages */
function fixedHead(rest: string): string {
  const segments = rest.slice(1).split('/').slice(1);
  let head = '';
  for (const segment of segments.slice(0, -1)) {
    if (segment === '' || /[.*+?^${}()|[\]\\]/.test(segment)) break;
    head += `/${segment}`;
  }
  return head;
}

/**
 * 拒写规则的根在可写的根里时不能改名、删除的目录：根的各级上级，目录加余下一截的规则另加余下一截开头的固定目录（规则本身不含
 * 它）。整个换掉其中一个就换掉了规则管的那一截，不用写它本身；在它们里面新建、改别的照常
 */
function pinned(rules: readonly PathRule[], write: readonly string[]): string[] {
  const out = new Set<string>();
  for (const rule of rules) {
    if ('pattern' in rule) continue;
    const base = 'path' in rule ? rule.path : `${rule.under}${fixedHead(rule.rest)}`;
    const dirs = 'path' in rule || base === rule.under ? ancestorsOf(base) : [base, ...ancestorsOf(base)];
    for (const dir of dirs) if (write.some(root => within(root, dir))) out.add(dir);
  }
  return [...out];
}

/** 一条放行或拒绝，filters 为空时不写 */
const clause = (action: 'allow' | 'deny', operation: string, filters: readonly string[]) =>
  filters.length > 0 ? [`(${action} ${operation} ${filters.join(' ')})`] : [];

const literals = (paths: readonly string[]) => paths.map(path => `(literal ${quote(path)})`);
const subpaths = (paths: readonly string[]) => paths.map(path => `(subpath ${quote(path)})`);

/** 规则能算出的那个目录（同 pinned）：目录写法是它本身，目录加余下一截是目录接上余下一截开头的固定目录；整条正则算不出 */
function baseOf(matcher: PathMatcher): string | undefined {
  if ('pattern' in matcher) return undefined;
  return 'path' in matcher ? matcher.path : `${matcher.under}${fixedHead(matcher.rest)}`;
}

/**
 * 读的各段。读得到的地方（读的根、拒读规则自带的例外、放回的）连同各级上级只放查属性：解析路径、取当前目录要逐级查上级（sh 的
 * cd 查不了就报不是目录），上级在拒读的目录里时也要查得了；只查属性，列不出、读不到。读限在根里时根目录下的链接也只放查属性；
 * 根目录本身例外，进程启动时的动态链接要读它
 */
function readClauses(policy: SandboxPolicy, toolchain: readonly string[]): string[] {
  const roots = policy.readWithin && [...policy.readWithin, ...SYSTEM_READ, ...toolchain];
  const readable = [
    ...(roots ?? []).map(path => ({ path })),
    ...policy.readDeny.flatMap(rule => rule.except ?? []),
    ...policy.readAllow,
  ];
  const dirs = new Set(roots ? ROOT_LINKS : []);
  for (const matcher of readable) {
    const base = baseOf(matcher);
    if (base !== undefined) for (const dir of [base, ...ancestorsOf(base)]) dirs.add(dir);
  }
  return [
    roots ? `(allow file-read* ${subpaths(roots).join(' ')} (literal "/"))` : '(allow file-read*)',
    ...clause('deny', 'file-read*', policy.readDeny.map(ruleFilter)),
    ...clause('allow', 'file-read*', policy.readAllow.map(ruleFilter)),
    ...clause('allow', 'file-read-metadata', literals([...dirs])),
  ];
}

function writeClauses(policy: SandboxPolicy): string[] {
  return [
    ...clause('allow', 'file-write*', subpaths(policy.write)),
    ...clause('allow', 'file-write-data', literals(DEVICES)),
    ...clause('deny', 'file-write*', [
      ...policy.writeDeny.map(ruleFilter),
      ...literals(pinned(policy.writeDeny, policy.write)),
    ]),
    ...clause('allow', 'file-write*', policy.writeExceptions.map(ruleFilter)),
    ...clause('deny', 'file-write*', [
      ...policy.locatedDeny.map(ruleFilter),
      ...literals(pinned(policy.locatedDeny, policy.write)),
    ]),
    ...clause('allow', 'file-write*', policy.writeAllow.map(ruleFilter)),
  ];
}

function networkClauses(policy: SandboxPolicy): string[] {
  // unix socket 的 local、remote 两种写法都按 socket 的路径比，建与连都管，写一种就够
  const unix = clause(
    'allow',
    'network*',
    subpaths(policy.unixSockets).map(dir => `(remote unix-socket ${dir})`),
  );
  if (policy.network === 'off') return unix;
  return [
    ...unix,
    // 命令起的服务照样能监听、应答（只管 IP，unix socket 照上面那条）
    '(allow network-bind network-inbound (local ip "*:*"))',
    // 出网只连本机公网代理的端口：主机只能写 * 或 localhost，localhost 含本机的局域网地址，代理只听 127.0.0.1；IPv4 映射的
    // IPv6 写法（::ffff:127.0.0.1）走 IPv6，连不上。不放解析主机名的 socket：主机名交给代理解析，命令自己不解析
    `(allow network-outbound (remote ip4 ${quote(`localhost:${policy.network.proxyPort}`)}))`,
  ];
}

/**
 * 沙箱规则。toolchain 是读限在根里时另放的工具链目录（按命令的 PATH 推出，见 index.ts）。信号只能发给同一沙箱里的进程
 * （自己与自己启动的子孙），沙箱外同一用户的进程（包括宿主）杀不到。POSIX 信号量按建它的进程放行：同一沙箱里建的可用（Python
 * 的 multiprocessing 建锁靠它），沙箱外仍在运行的进程建的按名字也打不开；建它的进程已退出、名字没被删的不在此限。POSIX
 * 共享内存不放行：Seatbelt 对它只有按名字的过滤、没有按建它的进程的，放行就能按名字读写、删掉沙箱外同一用户进程建的；代价是
 * Python 的 multiprocessing.shared_memory 在沙箱里不能用（Queue、Pool、Value 不靠它，照常）。sysctl 都能读，只有读进程命令参数
 * 与环境的 kern.procargs、kern.procargs2 不放：这两项没放行时 Seatbelt 改按目标进程判 process-info-pidinfo，它不写规则时是放行的
 * （默认拒管不到），所以另拒同一沙箱以外的目标。沙箱外同一用户的进程（终端、编辑器、宿主）与别的沙箱里的进程，命令参数、环境
 * 与可执行文件的路径、资源用量都查不到；进程列表（pid、短名、属主）照样看得到
 */
export function seatbeltProfile(policy: SandboxPolicy, toolchain: readonly string[]): string {
  return `${[
    '(version 1)',
    '(deny default)',
    '(allow process-fork)',
    '(allow process-exec)',
    '(allow signal (target same-sandbox))',
    '(allow ipc-posix-sem (semaphore-owner same-sandbox))',
    '(allow sysctl-read (require-not (sysctl-name-prefix "kern.procargs")))',
    '(deny process-info-pidinfo (require-not (target same-sandbox)))',
    `(allow mach-lookup (global-name ${MACH_SERVICES.map(quote).join(' ')}))`,
    ...readClauses(policy, toolchain),
    ...writeClauses(policy),
    ...networkClauses(policy),
  ].join('\n')}\n`;
}
