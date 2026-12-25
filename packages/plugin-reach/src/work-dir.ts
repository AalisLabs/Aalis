// ============================================================
// 判人给的一个目录能不能当项目工作区或附加目录：依次判写法、存在且是目录、太宽、受保护、包住受保护的，先命中的为准；当附加目录时
// 再判与这个场所已有的目录重叠。取到真实路径之后都按真实路径判，路径比较一律用 matchesRule
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 人给的目录不在存储根里，要看它是不是目录
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, sep } from 'node:path';
import { type DirCheck, matchesRule, type ProtectedLists } from '@aalis/api-reach';
import type { TextRef } from '@aalis/schema-i18n';
import { diskAnswers } from '@aalis/util-node-content-dirs';
import { canonicalPath, DATA_VOLUME } from './host-dirs.js';
import { t } from './texts.js';

interface WorkDirContext {
  /** 操作系统用户的主目录（真实路径） */
  readonly userHome: string;
  /** 数据目录与它布局里各目录的真实路径：在其中哪一个里面都算在数据目录里 */
  readonly dataRoots: readonly string[];
  /** 激活时算好、按真实路径补过根的两张清单 */
  readonly lists: ProtectedLists;
}

/** path 是 root 本身或在它里面 */
const within = (root: string, path: string, platform: NodeJS.Platform) => matchesRule({ path: root }, path, platform);

/** 是不是同一个目录 */
export const sameDir = (a: string, b: string, platform: NodeJS.Platform) =>
  within(a, b, platform) && within(b, a, platform);

/**
 * 写法：绝对路径，或 ~ 本身、~ 后接路径分隔符，~ 换成用户主目录；别的写法为 undefined。只换开头、不规整：后面的 .. 留给
 * 取真实路径时按磁盘解析（经链接之后再回上级，与字面上消掉不是一回事），两种写法走同一条路
 */
export function expandDir(given: string, userHome: string): string | undefined {
  const tilde = given === '~' || given.startsWith('~/') || given.startsWith(`~${sep}`);
  if (tilde) return userHome + given.slice(1);
  return isAbsolute(given) ? given : undefined;
}

/** 当项目工作区的各条：写法、存在且是目录、太宽、受保护、包住受保护的 */
export async function checkWorkDir(given: string, ctx: WorkDirContext): Promise<DirCheck> {
  const { userHome, dataRoots, lists } = ctx;
  const { platform } = lists;

  // 写法
  const written = expandDir(given, userHome);
  if (written === undefined) return { refusal: t('dirForm', { path: given }) };

  await diskAnswers(written);

  // 存在且是目录
  let path: string;
  let isDir: boolean;
  try {
    path = await canonicalPath(written, platform);
    isDir = (await stat(path)).isDirectory();
  } catch {
    return { refusal: t('dirMissing', { path: written }) };
  }
  if (!isDir) return { refusal: t('dirNotDir', { path }) };

  // 太宽：根目录、用户主目录本身
  if (dirname(path) === path || sameDir(path, userHome, platform)) return { refusal: t('dirTooBroad', { path }) };

  // 受保护：数据目录里（不看例外，也不看配置里勾没勾它那一类），或落在两张清单里
  const listed = [...lists.guardReadWrite, ...lists.guardWrite].some(rule => matchesRule(rule, path, platform));
  if (dataRoots.some(root => within(root, path, platform)) || listed) return { refusal: t('dirProtected', { path }) };

  // 包住受保护的：读写都要批的里以具体路径为根的规则与数据目录各处，根在这个目录里面；按正则写的不算。macOS 上根按数据卷
  // 的写法再比一次：那个写法里换不成短写法的几层（数据卷本身、它的上级等）装着整个数据卷
  const inner = [...lists.guardReadWrite.flatMap(rule => ('path' in rule ? [rule.path] : [])), ...dataRoots].find(
    root => within(path, root, platform) || (platform === 'darwin' && within(path, DATA_VOLUME + root, platform)),
  );
  if (inner !== undefined) return { refusal: t('dirHoldsProtected', { path, inner }) };
  return { path };
}

/** 当附加目录另加的一条：与这个场所已有的目录（taken）相同或互为上下级时的原因，不重叠时为 undefined */
export function overlapRefusal(path: string, taken: readonly string[], platform: NodeJS.Platform): TextRef | undefined {
  const other = taken.find(dir => within(dir, path, platform) || within(path, dir, platform));
  return other === undefined ? undefined : t('dirOverlaps', { path, other });
}
