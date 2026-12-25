// ============================================================
// 按磁盘取的几样：安装集的形态与守护进程的入口、安装集以外守护进程加载了代码的目录、清单里各个根的真实路径、
// 主目录与附加目录所在仓库的 git 目录；另建围栏里宿主要建的目录。从围栏的根推出来的（git 目录、要建的目录）读写盘都不跟随链接
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 载入时探内核认不认 /.nofollow 前缀，要同步取
import { existsSync } from 'node:fs';
// biome-ignore lint/style/noRestrictedImports: 安装集、入口、链接装进来的包与清单的根取真实路径、从主目录与附加目录往上读 .git、建窗口的文件夹与本会话临时区，这些路径不在存储根里
import { constants, lstat, mkdir, open, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { matchesRule, type ProtectedLists } from '@aalis/api-reach';
import { readLocalFileWithin } from '@aalis/api-storage';
import type { Logger } from '@aalis/core';
import { diskAnswers } from '@aalis/util-content-dirs';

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
/** 内核认 {@link NOFOLLOW}，载入时探一次：15.1 及以前的 macOS 不认，带上它一律报不存在 */
const knowsNoFollow = process.platform === 'darwin' && existsSync(`${NOFOLLOW}/`);

/**
 * 判过的路径照这个写法交给系统调用：macOS 上带 {@link NOFOLLOW} 前缀，路径上任何一级是符号链接时调用报 ELOOP（作用在最后一项本身
 * 的调用对它照常），判过之后被沙箱里的命令换成的链接跟不过去。别的系统上没有沙箱，没有能在判过之后换链接的命令，原样交。内核不认
 * 这段前缀的 macOS 上同样原样交：判过之后路径上哪一级被换成链接时跟得过去
 */
export const noFollow = (path: string) => (knowsNoFollow ? `${NOFOLLOW}${path}` : path);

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
  return shortForm(real, platform);
}

/**
 * macOS 上落在数据卷的写法里的真实路径：去掉那段前缀之后还是同一个目录、短的写法自己也是真实路径（根目录下指到数据卷里的链接
 * 不算，如 /home）时取短的；别的原样
 */
async function shortForm(real: string, platform: NodeJS.Platform): Promise<string> {
  if (platform !== 'darwin' || !real.startsWith(`${DATA_VOLUME}/`)) return real;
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
 * 逐级解析走到的一级：符号链接的 target 是它指向的写法（读不出时没有），别的的 real 是它的真实路径（取短的，见 {@link shortForm}）；
 * 不存在、读不了的为 undefined
 */
async function levelAt(
  path: string,
  platform: NodeJS.Platform,
): Promise<{ target?: string; real?: string } | undefined> {
  const entry = await lstat(noFollow(path)).catch(() => undefined);
  if (!entry?.isSymbolicLink()) return entry && { real: await shortForm(path, platform) };
  return { target: await readlink(noFollow(path)).catch(() => undefined) };
}

/** 逐级解析至多跟这么多个链接：macOS 的 MAXSYMLINKS（Linux 跟 40 个，取小的；超过时只是按读不到，多问） */
const MAX_LINKS = 32;

/**
 * 逐级解析 path（绝对路径，里面的 . 与 .. 不必先消掉）：从根一段一段往下走，遇到符号链接记下它的位置，再接着解析它指向的路径
 * （相对的接在链接所在的目录后面）；.. 按磁盘走，退到走到这里的真实目录的上一级。交回最终的真实路径（落在数据卷的写法里的同
 * canonicalPath 取短的）与途经的各个链接，按先后。走到不存在或读不了的一段时剩下的按字面接上；跟过的链接超过 MAX_LINKS 时按
 * 读不到，真实路径交回 path 按字面消掉 .. 的写法。读盘经 {@link noFollow}：走过的几级在解析中途被换成链接时，那一段读不了，
 * 同样按字面接上。途经的盘没回话的抛错
 */
export async function linksOn(path: string, platform: NodeJS.Platform): Promise<{ real: string; links: string[] }> {
  await diskAnswers(path);
  const links: string[] = [];
  const rest = path.split('/').filter(Boolean).reverse();
  const onward = (from: string) => join([from, ...rest.reverse()].join('/'));
  let at = '/';
  while (rest.length > 0) {
    const next = join(at, rest.pop() as string);
    const level = await levelAt(next, platform);
    if (level?.real !== undefined) {
      at = level.real;
      continue;
    }
    if (level && links.push(next) > MAX_LINKS) return { real: resolve(path), links };
    if (level?.target === undefined) return { real: onward(next), links };
    if (isAbsolute(level.target)) at = '/';
    rest.push(...level.target.split('/').filter(Boolean).reverse());
  }
  return { real: at, links };
}

/**
 * 按判过的真实路径读一个文件：不跟随链接（{@link noFollow} 与 O_NOFOLLOW）、以不阻塞的方式打开，按打开的句柄核是普通文件（判过
 * 之后换进来的命名管道打开不挂住，不读，为 undefined），至多读 limit 字节，超过时交回读到的字节数（判过之后文件变大的同样）
 */
export async function readRegular(real: string, limit: number): Promise<Buffer | number | undefined> {
  const file = await open(noFollow(real), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile()) return undefined;
    const files = { createReadStream: async () => file.createReadStream({ autoClose: false }) };
    return await readLocalFileWithin(files, real, limit);
  } finally {
    await file.close();
  }
}

/**
 * 清单里以具体路径给的各处（规则的根、只看某个目录下面的正则规则的那个目录，与按正则写的规则的例外）规整后的真实路径，
 * 交给 api-reach 的 withRealRoots。还不存在的照 realOf 取：它的上级是链接时，之后建出来的落在链接指向处，那里同样要认。
 * 取不了的（没有权限、链接成环、在的盘没回话）记 warn，这一条只按写法拦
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
    const resolved = await diskAnswers(root)
      .then(() => realOf(root, lists.platform))
      .catch(err => {
        logger.warn(`取不到 ${root} 的真实路径，受保护清单里它只按写法拦:`, err);
        return undefined;
      });
    if (resolved) real.set(root, resolved);
  }
  return real;
}

/**
 * 安装集以外、守护进程加载了代码或会去找代码的目录，归「本应用的程序」（安装集里的已由这一类按安装集的目录覆盖）：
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

/** 不跟随链接取一项（经 {@link noFollow}）：不存在时为 undefined，别的读不了（没有权限、路径上有链接等）时为 null */
const entryAt = (path: string) =>
  lstat(noFollow(path)).then(
    entry => entry,
    err => (isMissing(err) ? undefined : null),
  );

/**
 * 围栏里宿主要建的目录（窗口的文件夹、本会话临时区）不在时建出来，连同上级；原处已经有东西的不动：沙箱里的命令把它换成了指到
 * 别处的链接时不跟过去，凭据把经它的路径规整成真实路径，按范围外判。path 是激活时定下的真实路径，经 {@link noFollow}：上级在
 * 运行中被换成链接时报错，不在链接指向处建
 */
export async function ensureDir(path: string, mode?: number): Promise<void> {
  // 读不了的（上级是链接、没有权限、一段超过文件名的上限）照样去建：建的时候报同样的错
  if (!(await entryAt(path))) await mkdir(noFollow(path), { recursive: true, mode });
}

/**
 * 目录所在仓库要按它补上拦的各处与认不认得出（recognized）：从目录往上找 `.git`。认得出的可写，认不出的不算可写，免得一个
 * `.git` 把任意目录指成可写；拦不论认不认得出都补：git 目录里的 HEAD、objects 与回指沙箱里的命令改得动，认不认得出随它变。
 * - 目录形式的就是 git 目录，像 git 目录（见 {@link isGitDir}）的认得出；
 * - 文件形式的是这个 `.git` 文件本身（从工作树找 git 目录由它起头，它变了，按它找到的都跟着变）与它指到的各处（见
 *   {@link linkedGitDir}），只有核得上回指的 worktree 与子模块的 git 目录认得出；
 * - 符号链接形式的 git 跟过去用：它本身与逐级解析途经的链接（见 {@link linksOn}）、它最终指到的地方，指到的是文件的照文件形式
 *   往下找到的各处，都只拦、认不出。
 * 别的东西（命名管道等）的没有。不论认不认得出，找到 `.git` 就不再往上找外层仓库。走到 stop 就停，不看它与它上面的 `.git`。
 * 不在仓库里时为空。
 * dir 是激活时定下（或登记时记下）的真实路径，沙箱里可写，运行中可能被挪走、换成指到别处的链接或改成进不去：往上找读盘一律经
 * {@link noFollow}，dir 不再是原处的目录、或读不了（没有权限、路径上有链接）时不算在仓库里，不跟过去，也不改从上级找（上级里
 * 的仓库不是原来那一个）。交回的 `.git` 没有经过链接，与围栏的根是同一种写法，就是真实路径。途经的盘没回话的抛错
 */
export async function gitDirOf(
  dir: string,
  stop: string,
  platform: NodeJS.Platform,
): Promise<{ path: string; recognized: boolean }[]> {
  await diskAnswers(dir);
  if (!(await entryAt(dir))?.isDirectory()) return [];
  for (let at = dir; at !== stop; at = dirname(at)) {
    const dotGit = join(at, '.git');
    const entry = await entryAt(dotGit);
    if (entry !== undefined) {
      if (entry?.isDirectory()) return [{ path: dotGit, recognized: await isGitDir(dotGit) }];
      if (entry?.isFile())
        return [{ path: dotGit, recognized: false }, ...(await linkedGitDir(dotGit, dotGit, platform))];
      if (!entry?.isSymbolicLink()) return [];
      const { real, links } = await linksOn(dotGit, platform);
      const chain = (await entryAt(real))?.isFile() ? await linkedGitDir(dotGit, real, platform) : [];
      return [...links, real, ...chain.map(each => each.path)].map(path => ({ path, recognized: false }));
    }
    if (dirname(at) === at) break;
  }
  return [];
}

/**
 * 文件形式的 `.git`（dotGit；内容从 file 读，`.git` 是指到文件的链接时是那个文件）指到的各处：里面的 gitdir 指到一处（下称
 * admin）；gitdir 读不到、写法不对时为空。签发时读的 git 文件一律经 {@link readGitFile}：命名管道等挂不住，过大的不读。
 * - 只拦的：admin、它里面的 commondir 文件、commondir 指到的那一处，各按逐级解析（{@link linksOn}）的真实路径，连同途经的每个
 *   链接：git 跟着链接走，途经的哪一个改了指向，git 用的就换了地方；跟过的链接太多时按写法。gitdir、commondir 手写成经过链接的
 *   路径、commondir 本身是链接时，拦得住实际的 git 目录与 commondir 文件，链接改不了指向。从 `.git` 起整条链都拦着：admin 里的
 *   commondir 在 GIT_DIR_LANDING 里，改不了。
 * - 可写的：git 用的 git 目录（有 commondir 的是它指到的那一处，没有的是 admin 本身），只有记着这个工作树的认得出，即那里记下的
 *   回指就是这个 `.git`：
 *   - worktree：admin 是管理目录，在它的 commondir 指到的共用 git 目录的 worktrees/ 下，回指是它的 gitdir 文件；
 *   - 子模块：admin 是它自己的 git 目录，在上层仓库 git 目录的 modules/ 下（名字可以带斜杠，可以嵌套），回指是它配置里的
 *     core.worktree。
 *   认的时候按写法，读盘经 {@link noFollow}，路径上有链接的认不出。核不上的认不出：分开放的 git 目录、项目根里
 *   `gitdir: ./.bare` 这类裸仓库，写一个指到别的仓库的 `.git`、借别的工作树的或在别处摆一个带回指的，都拿不到可写的 git 目录。
 * 相对的写法照 git 接在各自所在的目录后面
 */
async function linkedGitDir(
  dotGit: string,
  file: string,
  platform: NodeJS.Platform,
): Promise<{ path: string; recognized: boolean }[]> {
  const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec((await readGitFile(file)) ?? '')?.[1];
  if (!gitdir) return [];
  // 交给逐级解析的：相对的接在所在目录后面，不按字面消 ..，由 linksOn 按磁盘走（git 也是接上之后取真实路径）。认的时候照旧按写法
  const joined = (dir: string, written: string) => (isAbsolute(written) ? written : `${dir}/${written}`);
  const admin = resolve(dirname(dotGit), gitdir);
  const adminAt = await linksOn(joined(dirname(dotGit), gitdir), platform);
  const pointer = await linksOn(join(adminAt.real, 'commondir'), platform);
  const pointed = await readGitFile(pointer.real);
  const shared = pointed ? [await linksOn(joined(adminAt.real, pointed), platform)] : [];
  const guarded = [adminAt, pointer, ...shared]
    .flatMap(({ real, links }) => [...links, real])
    .map(path => ({ path, recognized: false }));
  const [common, back] = await Promise.all([readGitFile(join(admin, 'commondir')), readGitFile(join(admin, 'gitdir'))]);
  if (!common) {
    // 照 git 写 core.worktree 的样子读（不加引号）；别的写法读出的对不上，不认
    const worktree = /^\s*worktree = (.+)$/m.exec((await readGitFile(join(admin, 'config'))) ?? '')?.[1];
    let inModules = false;
    if (worktree && resolve(admin, worktree) === dirname(dotGit))
      for (let at = dirname(admin); !inModules && dirname(at) !== at; at = dirname(at))
        inModules = basename(at) === 'modules' && (await isGitDir(dirname(at)));
    return inModules && (await isGitDir(admin)) ? [...guarded, { path: admin, recognized: true }] : guarded;
  }
  const commonDir = resolve(admin, common);
  const pointsBack =
    back !== undefined && admin === join(commonDir, 'worktrees', basename(admin)) && resolve(admin, back) === dotGit;
  return pointsBack && (await isGitDir(commonDir)) ? [...guarded, { path: commonDir, recognized: true }] : guarded;
}

/** git 的几个小文件（.git、commondir、回指 gitdir、config）至多读这么多字节，超过的按读不到 */
const GIT_FILE_BYTES = 64 * 1024;

/** 读 git 的一个小文件、去掉首尾空白（见 {@link readRegular}）；不是普通文件、读不到、超过 GIT_FILE_BYTES 时为 undefined */
const readGitFile = (path: string) =>
  readRegular(path, GIT_FILE_BYTES).then(
    bytes => (Buffer.isBuffer(bytes) ? bytes.toString('utf8').trim() : undefined),
    () => undefined,
  );

/** dir 像 git 目录：HEAD 是普通文件、objects 是目录（不跟随链接） */
async function isGitDir(dir: string): Promise<boolean> {
  const [head, objects] = await Promise.all([entryAt(join(dir, 'HEAD')), entryAt(join(dir, 'objects'))]);
  return !!head?.isFile() && !!objects?.isDirectory();
}
