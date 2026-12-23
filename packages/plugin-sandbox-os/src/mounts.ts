// ============================================================
// mounts.ts — 一个路径在沙箱里的样子，与照它排出的 bubblewrap 的挂载（纯逻辑）
//
// 一个路径在沙箱里只有三种样子：盖住（读写都不行）、只读、可写，由策略直接算（viewer），Linux 与 Windows 共用。Linux 上挂载从上往下
// 排，样子与最近的上级挂载不同的才绑一次（mountArgs）；bubblewrap 只管启动那一刻已经在的路径：按名字写的规则要先找出中了的各项
// （scan.ts），新建的拦不住，命令结束后再查（located.ts）。
// ============================================================

import {
  foldPath,
  matching as matchingOn,
  type PathMatcher,
  type PathRule,
  type SandboxPolicy,
} from '@aalis/api-reach';
import type { SandboxCommand } from '@aalis/api-sandbox';

export type View = 'hidden' | 'read' | 'write';

/** 一个已经在的路径，与它在沙箱里的样子 */
export interface Item {
  readonly path: string;
  readonly dir: boolean;
  /** 它是哪一个，装着它的目录是哪一个：设备与 inode */
  readonly id: string;
  readonly holder: string;
  /** 什么时候建的：编号在它删掉之后会给新建的用上 */
  readonly born: bigint;
  /** 符号链接指向的写法；不是链接的没有 */
  readonly link?: string;
  /** 盖住它时换上的替身（stand-in.ts）；目录与链接没有 */
  readonly standIn?: string;
  readonly view: View;
  /** 它自己不能被改名、删除、换掉；在盖住的目录里的，是照样要看得出有它 */
  readonly fixed: boolean;
}

/**
 * 一个路径在沙箱里的样子。目录看里面能不能新建一项：只拒目录自己的规则管不到里面，里面照写。fixed 是在可写的根里、拒写它自己的
 */
export type Viewer = (path: string, dir: boolean) => Pick<Item, 'view' | 'fixed'>;

/** 盘上的哪一个，挪到哪里都是它。编号在它删掉之后会给新建的用上，加上什么时候建的才认得准 */
export const whichOf = ({ id, born }: Pick<Item, 'id' | 'born'>): string => `${id}@${born}`;

/** 绑上的一处；在盖住的里面的没有 holder：装着它的目录是 bubblewrap 现建的 */
export type Mounted = Pick<Item, 'path' | 'view' | 'id' | 'born'> & Partial<Pick<Item, 'holder'>>;

/** 盘上的一个目录；up 是经过的上一级，从哪里开始找的没有 */
export interface Dir extends Pick<Item, 'path' | 'id' | 'born'> {
  readonly up?: Dir;
}

/** 找与比的时候路径一律写成斜杠；别的系统上反斜杠是名字里的字符，照原样 */
export const slashed = (path: string): string => (process.platform === 'win32' ? path.replaceAll('\\', '/') : path);

/** 比两个路径是不是一处用的写法：Windows 不分大小写 */
export const folded = (path: string): string => (process.platform === 'win32' ? foldPath(path) : path);

/** 两个写法指的是不是一处 */
export const same = (a: string, b: string): boolean => a === b || folded(a) === folded(b);

/** 写给人看、交给系统的写法 */
export const native = (path: string): string => (process.platform === 'win32' ? path.replaceAll('/', '\\') : path);

/** 这条命令此刻的策略：不写盘的（{@link SandboxCommand.readOnly}）只留本会话临时区。路径写成斜杠；正则不动，它们本来就按斜杠写 */
export function policyOf({ credential, readOnly }: Pick<SandboxCommand, 'credential' | 'readOnly'>): SandboxPolicy {
  const given = credential.sandboxPolicy();
  const policy = readOnly
    ? { ...given, write: given.write.filter(root => root === credential.sessionTmp), approvedWrite: [] }
    : given;
  if (process.platform !== 'win32') return policy;
  const matcher = <T extends PathMatcher>(each: T): T => ({
    ...each,
    ...('path' in each && { path: slashed(each.path) }),
    ...('under' in each && { under: slashed(each.under) }),
  });
  const rules = (list: readonly PathRule[]) =>
    list.map(rule => ({ ...matcher(rule), ...(rule.except && { except: rule.except.map(matcher) }) }));
  return {
    ...policy,
    readDeny: rules(policy.readDeny),
    writeDeny: rules(policy.writeDeny),
    alwaysDeny: rules(policy.alwaysDeny),
    write: policy.write.map(slashed),
    approvedWrite: policy.approvedWrite.map(slashed),
    dirs: policy.dirs.map(slashed),
    ...(policy.readWithin && { readWithin: policy.readWithin.map(slashed) }),
  };
}

/** 目录加上分隔符；根目录（/、C:/）自己就带着 */
const prefixOf = (dir: string): string => (dir.endsWith('/') ? dir : `${dir}/`);

/** 照盘上的写法比：{@link within} 当成一处的，在 Windows 的盘上可以是两处（组合与分解两种写法、ß 与 ss） */
export const holds = (roots: readonly string[], path: string): boolean =>
  roots.some(root => path === root || path.startsWith(prefixOf(root)));

/** path 是 roots 里的一个，或在它下面。一个项目要比几十万次，写法一致的不用折叠就认得出 */
export const within = (roots: readonly string[], path: string): boolean =>
  holds(roots, path) || (process.platform === 'win32' && holds(roots.map(folded), folded(path)));

/** 目录里的一项 */
export const inside = (dir: string, name: string): string => `${prefixOf(dir)}${name}`;

/** 试目录里能不能新建用的名字：受保护的名字里没有控制字符，只有不挑名字的规则（各包的目录这类）中它 */
const ANY_NAME = '\u0001';

/** 中不中 rules 里的一条。Linux 沙箱在别的系统上也照 Linux 的写法比 */
export const matching = (rules: readonly PathRule[]): ((path: string) => boolean) =>
  matchingOn(rules, process.platform === 'win32' ? 'win32' : 'linux');

/** 管着 path 的规则里，有不管 from 的：批的是 from 时，path 照样要批 */
export function apartBy(rules: readonly PathRule[]): (path: string, from: string) => boolean {
  const each = rules.map(rule => matching([rule]));
  return (path, from) => each.some(governs => governs(path) && !governs(from));
}

/**
 * - readable：读限在根里时读得到的各根（含系统目录与工具链目录），没有时默认可读；
 * - hidden：策略之外另要盖住的；
 * - openings：批过写、现在还没有的路径从哪里建，装着它的已有目录与还没有的各级上级。这几处放写，里面别的各项照自己的样子；盖住的目录
 *   也放，永远不准的不放
 */
export function viewer(
  policy: Pick<SandboxPolicy, 'readDeny' | 'alwaysDeny' | 'write' | 'writeDeny'>,
  {
    readable,
    hidden = [],
    openings = [],
  }: {
    readonly readable?: readonly string[];
    readonly hidden?: readonly PathRule[];
    readonly openings?: readonly string[];
  } = {},
): Viewer {
  const covered = matching([...policy.readDeny, ...policy.alwaysDeny, ...hidden]);
  const never = matching(policy.alwaysDeny);
  const kept = matching(policy.writeDeny);
  const visible = readable && [...readable, ...policy.write];
  return (path, dir) => {
    const fixed = within(policy.write, path) && kept(path);
    if (dir && openings.some(each => same(each, path)) && !never(path)) return { view: 'write', fixed };
    if (covered(path)) return { view: 'hidden', fixed };
    const target = dir ? inside(path, ANY_NAME) : path;
    if (within(policy.write, target) && !(dir ? kept(target) : fixed)) return { view: 'write', fixed };
    return { view: visible && !within(visible, path) ? 'hidden' : 'read', fixed };
  };
}

/** Linux 的内存盘：/dev 下只有它放的是文件，别的都是设备 */
export const SHM = '/dev/shm';

/** 上级排在下级前面：斜杠比别的字符都小 */
export const order = (path: string) => path.replaceAll('/', '\0');

/**
 * 排出挂载，mounted 是其中每一处（链接除外：绑不了），standIns 是要用到的替身。base 是根目录的样子，替身放在 standInDir 里。盖住的文件绑上
 * 它的替身；盖住的目录换成进不去的空目录，里面的都报没有权限：报不存在的话，git 当它们被删掉了。里面另绑了东西的走得进去、列不出，都
 * 绑好之后再改成只读。绑的都带 -try：找出来之后被删掉的跳过
 */
export function mountArgs(
  base: View,
  items: readonly Item[],
  standInDir: string,
): { args: string[]; mounted: Mounted[]; standIns: string[] } {
  const args: string[] = [];
  const mounted: Mounted[] = [];
  const standIns: string[] = [];
  const covered: string[] = [];
  /** perms 是盖住的目录的权限在 args 里的位置 */
  const above: Array<{ readonly path: string; readonly view: View; readonly perms?: number }> = [];
  const enter = () => {
    const perms = above.at(-1)?.perms;
    if (perms !== undefined) args[perms] = '0111';
  };
  for (const { path, dir, link, standIn, view, fixed, id, holder, born } of [...items].sort((a, b) =>
    order(a.path) < order(b.path) ? -1 : 1,
  )) {
    while (above.length > 0 && !within([above[above.length - 1].path], path)) above.pop();
    const outer = above.at(-1)?.view ?? base;
    if (link !== undefined) {
      if (outer === 'hidden' && (view !== 'hidden' || fixed)) {
        enter();
        args.push('--symlink', link, path);
      }
      continue;
    }
    if (view === outer && !(fixed && outer !== 'read')) continue;
    enter();
    above.push({ path, view, ...(view === 'hidden' && dir && { perms: args.length + 1 }) });
    mounted.push({ path, view, id, born, ...(outer !== 'hidden' && { holder }) });
    if (view !== 'hidden') args.push(view === 'write' ? '--bind-try' : '--ro-bind-try', path, path);
    else if (dir) {
      args.push('--perms', '0000', '--tmpfs', path);
      covered.push(path);
    } else {
      standIns.push(standIn!);
      args.push('--ro-bind', `${standInDir}/${standIn}`, path);
    }
  }
  return { args: [...args, ...covered.flatMap(path => ['--remount-ro', path])], mounted, standIns };
}

/**
 * 命令起来之后，一个目录里面是什么样子。mounted 里上级排在下级前面；不在哪一处里的是根目录的样子 base（同 {@link mountArgs}）。
 *
 * 挂载记在「哪一个挂载里的哪一个目录」上：别的程序在同一个挂载里给目录改名，挂载跟着走；挪进别的挂载里，原来那个就不在了；删掉、原名
 * 重建的是另一个目录。所以从找起的根（起的时候就在那里，按路径认）往下，一级一级看走进了哪一个
 */
export function viewedBy(base: View, mounted: readonly Mounted[]): (dir: Dir) => View {
  const inner = new Map<Mounted | undefined, Map<string, Mounted>>();
  const above: Mounted[] = [];
  for (const each of mounted) {
    while (above.length > 0 && !within([above[above.length - 1].path], each.path)) above.pop();
    const up = above.at(-1);
    inner.set(up, (inner.get(up) ?? new Map()).set(whichOf(each), each));
    above.push(each);
  }
  const found = new WeakMap<Dir, { readonly at: Mounted | undefined }>();
  const locate = (dir: Dir): Mounted | undefined => {
    const known = found.get(dir);
    if (known) return known.at;
    const up = dir.up && locate(dir.up);
    const at = dir.up
      ? (inner.get(up)?.get(whichOf(dir)) ?? up)
      : mounted.findLast(({ path }) => within([path], dir.path));
    found.set(dir, { at });
    return at;
  };
  return dir => locate(dir)?.view ?? base;
}
