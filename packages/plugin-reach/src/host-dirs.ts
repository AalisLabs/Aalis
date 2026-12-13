// ============================================================
// 按磁盘取的几样：安装集的形态与守护进程的入口、安装集以外守护进程加载了代码的目录、清单里各个根的真实路径、
// 主目录与附加目录所在仓库的 git 目录
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 安装集、入口、链接装进来的包与清单的根取真实路径、从主目录与附加目录往上读 .git，这些路径不在存储根里
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { matchesRule, type ProtectedLists } from '@aalis/api-reach';
import type { Logger } from '@aalis/core';

/** 文件或目录不存在 */
export function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/** 目录里的条目；目录不存在、不是目录（断掉的链接、同名的文件）时为空 */
const entriesOf = (dir: string) =>
  readdir(dir).catch(err => {
    if (isMissing(err) || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return [];
    throw err;
  });

/** 安装集的形态：下有 packages/ 目录的是源码形态，其余是 npm 形态（create-aalis 生成的项目） */
export async function formOf(app: string): Promise<'source' | 'npm'> {
  const packages = await stat(join(app, 'packages')).catch(err => {
    if (isMissing(err)) return undefined;
    throw err;
  });
  return packages?.isDirectory() ? 'source' : 'npm';
}

/** 守护进程的入口文件：启动脚本（process.argv[1]）的真实路径；没有或取不到时为 undefined */
export async function entryOf(): Promise<string | undefined> {
  const script = process.argv[1];
  return script ? realpath(script).catch(() => undefined) : undefined;
}

/**
 * macOS 数据卷的另一个写法：根目录下的 Users、private 等就是这个卷里的同名目录，同一个目录有带这段前缀与不带的两个写法，
 * 取真实路径不会把带的换成不带的
 */
export const DATA_VOLUME = '/System/Volumes/Data';

/**
 * macOS 内核认的前缀：`/.nofollow/<路径>` 是「解析 <路径> 时不跟随符号链接」，与 <路径> 是同一个目录，取真实路径原样留着它
 */
const NOFOLLOW = '/.nofollow';

/**
 * 判过的路径照这个写法交给系统调用：macOS 上带 {@link NOFOLLOW} 前缀，路径上任何一级是符号链接时调用报 ELOOP（作用在最后一项本身
 * 的调用对它照常），判过之后被沙箱里的命令换成的链接跟不过去。别的系统上没有沙箱，没有能在判过之后换链接的命令，原样交
 */
export const noFollow = (path: string) => (process.platform === 'darwin' ? `${NOFOLLOW}${path}` : path);

/**
 * 规整后的真实路径：符号链接解开。macOS 上同一个目录另有不经符号链接的写法，取真实路径不会换回来，这里换：
 * - `/.nofollow` 前缀去掉；
 * - 落在数据卷的写法里的，去掉那段前缀之后还是同一个目录、短的写法自己也是真实路径（根目录下指到数据卷里的链接不算，
 *   如 /home）时取短的。
 * 拿去互相比较的路径（人给的目录、用户主目录、安装集、数据目录各处、清单的根）都经它取，同一个目录只有一种写法。取不到时抛错
 */
export async function canonicalPath(written: string, platform: NodeJS.Platform): Promise<string> {
  let real = await realpath(written);
  if (platform !== 'darwin') return real;
  // 去掉之后取到的可能还带着它（/.nofollow 里面还有一个 /.nofollow）：去到不带为止
  while (real === NOFOLLOW || real.startsWith(`${NOFOLLOW}/`))
    real = await realpath(real.slice(NOFOLLOW.length) || '/');
  if (!real.startsWith(`${DATA_VOLUME}/`)) return real;
  const short = real.slice(DATA_VOLUME.length);
  const same = await Promise.all([realpath(short), stat(short, { bigint: true }), stat(real, { bigint: true })]).then(
    ([plain, a, b]) => plain === short && a.dev === b.dev && a.ino === b.ino,
    () => false,
  );
  return same ? short : real;
}

/**
 * 规整后的真实路径；路径不存在时按它之后会落在的地方取：它是断掉的链接就顺着指向处取（相对的指向接在上级的真实位置
 * 后面，里面的 .. 不在字面上消掉，随下一层按磁盘取），否则取上级的、再接上这一段。停得下来：只有系统报「不存在」或
 * 「上级不是目录」时才走到这里（链接成环报的是另一种错），系统解析它时跟过的链接有限，这里跟的是其中的几个；过了不存在的
 * 那一段之后读不到链接，不再跟
 */
export async function realOf(path: string, platform: NodeJS.Platform): Promise<string> {
  try {
    return await canonicalPath(path, platform);
  } catch (err) {
    const parent = dirname(path);
    if (parent === path || !(isMissing(err) || (err as NodeJS.ErrnoException).code === 'ENOTDIR')) throw err;
    const realParent = await realOf(parent, platform);
    const target = await readlink(path).catch(() => undefined);
    if (target === undefined) return join(realParent, basename(path));
    return realOf(isAbsolute(target) ? target : `${realParent}/${target}`, platform);
  }
}

/**
 * 清单里以具体路径给的各处（规则的根、只看某个目录下面的正则规则的那个目录，与按正则写的规则的例外）规整后的真实路径，
 * 交给 api-reach 的 withRealRoots。还不存在的照 realOf 取：它的上级是链接时，之后建出来的落在链接指向处，那里同样要认。
 * 取不了的（没有权限、链接成环）记 warn，这一条只按写法拦
 */
export async function realRootsOf(lists: ProtectedLists, logger: Pick<Logger, 'warn'>): Promise<Map<string, string>> {
  const roots = new Set(
    [...lists.guardReadWrite, ...lists.guardWrite].flatMap(rule =>
      'path' in rule
        ? [rule.path]
        : [
            ...('under' in rule ? [rule.under] : []),
            ...(rule.except ?? []).flatMap(matcher => ('path' in matcher ? [matcher.path] : [])),
          ],
    ),
  );
  const real = new Map<string, string>();
  for (const root of roots) {
    const resolved = await realOf(root, lists.platform).catch(err => {
      logger.warn(`取不到 ${root} 的真实路径，受保护清单里它只按写法拦:`, err);
      return undefined;
    });
    if (resolved) real.set(root, resolved);
  }
  return real;
}

/**
 * 安装集以外、守护进程加载了代码或会去找代码的目录，归「Aalis 的程序」（安装集里的已由这一类按安装集的目录覆盖）：
 * - 安装集 node_modules 顶层（含 `@scope/` 下）解析到安装集以外的包，整个目录；
 * - 源码形态下 packages/ 里链接到安装集以外的包，与安装集里的包一样只算构建产物与依赖；
 * - 安装集往上各级目录的 node_modules，此刻不在的也算：依赖没装进安装集时，加载插件与插件解析依赖都按 Node 的规则从安装集的
 *   真实路径往上找，在那里新建的包下次启动就会被加载。
 * 断掉的链接不是加载了的代码，跳过。app 是安装集的真实路径
 */
export async function codeDirsOf(app: string): Promise<string[]> {
  const outsideApp = async (entry: string) => {
    const real = await realpath(entry).catch(() => undefined);
    return real && !matchesRule({ path: app }, real, process.platform) ? real : undefined;
  };
  const top = join(app, 'node_modules');
  const modules: string[] = [];
  for (const name of await entriesOf(top)) {
    if (name.startsWith('.')) continue;
    if (name.startsWith('@')) modules.push(...(await entriesOf(join(top, name))).map(sub => join(top, name, sub)));
    else modules.push(join(top, name));
  }
  const outside = new Set<string>();
  for (const entry of modules) {
    const real = await outsideApp(entry);
    if (real) outside.add(real);
  }
  for (const name of await entriesOf(join(app, 'packages'))) {
    const real = await outsideApp(join(app, 'packages', name));
    if (real) for (const sub of ['dist', 'node_modules']) outside.add(join(real, sub));
  }
  for (let dir = dirname(app); ; dir = dirname(dir)) {
    outside.add(join(dir, 'node_modules'));
    if (dirname(dir) === dir) break;
  }
  return [...outside];
}

/**
 * 目录所在仓库的 git 目录（common dir，真实路径）：从目录往上找 `.git`。文件形式的 `.git`（worktree、子模块）按里面的
 * gitdir 与 commondir 找到共用的那个。找到的不像 git 目录（没有 HEAD 与 objects）的不算，免得一个 `.git` 把任意目录
 * 指成可写。走到 stops 里的目录就停，不看它与它上面的 `.git`。不在仓库里时为 undefined
 */
export async function gitDirOf(dir: string, stops: readonly string[]): Promise<string | undefined> {
  for (let at = dir; ; at = dirname(at)) {
    if (stops.includes(at)) return undefined;
    const dotGit = join(at, '.git');
    // 读不到（不存在或没有权限）按没有处理：少一个可写目录，不多一个。链接到目录的 .git 按它指向的目录算，不再往上找
    const entry = await lstat(dotGit).catch(() => undefined);
    if (entry?.isDirectory() || entry?.isSymbolicLink()) return asGitDir(dotGit);
    if (entry?.isFile()) {
      const content = await readFile(dotGit, 'utf8').catch(() => undefined);
      const gitdir = content && /^gitdir:\s*(.+?)\s*$/m.exec(content)?.[1];
      if (!gitdir) return undefined;
      const own = resolve(at, gitdir);
      return asGitDir(
        await readFile(join(own, 'commondir'), 'utf8').then(
          text => resolve(own, text.trim()),
          () => own,
        ),
      );
    }
    if (dirname(at) === at) return undefined;
  }
}

async function asGitDir(dir: string): Promise<string | undefined> {
  const real = await realpath(dir).catch(() => undefined);
  if (!real) return undefined;
  const [head, objects] = await Promise.all([
    stat(join(real, 'HEAD')).catch(() => undefined),
    stat(join(real, 'objects')).catch(() => undefined),
  ]);
  return head?.isFile() && objects?.isDirectory() ? real : undefined;
}
