// ============================================================
// 项目指令文件：给的各层目录里，每层取插件配置的文件名列表里第一个存在的文件，连同它用 @路径 引用的文件
// ============================================================

import { isUtf8 } from 'node:buffer';
import { once } from 'node:events';
// biome-ignore lint/style/noRestrictedImports: 项目指令文件在项目目录里，不在存储根里
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Logger } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';
import { diskAnswers, onceAtATime } from '@aalis/util-content-dirs';
import { isMissing, readRegular } from './host-dirs.js';
import { t } from './texts.js';
import { expandDir } from './work-dir.js';

/** 列表里的一条写得对不对：只收单段的文件名。对的为 undefined，不对的给原因 */
export function instructionFileProblem(entry: string): TextRef | undefined {
  return entry === '' || entry === '.' || entry === '..' || /[/\\]/.test(entry)
    ? t('instructionFileBadName', { entry })
    : undefined;
}

/** 项目根往下到当前目录、不含项目根的各层目录，按层次（cwd 不在 root 下时没有；两者都是真实路径） */
export function layersBelow(root: string, cwd: string): string[] {
  const rel = relative(root, cwd);
  const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  const layers: string[] = [];
  if (inside) for (const segment of rel.split(sep)) layers.push(join(layers[layers.length - 1] ?? root, segment));
  return layers;
}

/** 一个指令文件至多读这么多字节；一次加载里引用带进来的合计也是这么多 */
const INSTRUCTION_BYTES = 1024 * 1024;
/** 引用至多套这么多层 */
const REFERENCE_DEPTH = 4;
/**
 * 一次加载合计至多看这么多毫秒：指令文件可能是别人写的，每一轮都读，引用多少、指到哪里由它定。单份提示词贡献缺省至多等 10 秒，到了连已
 * 经读好的一起丢，要在它之前
 */
const LOAD_MS = 8000;

/**
 * 围栏代码块（列表项与引用块里的也算；反引号的开头那一行里不再有反引号，有的是行内代码；收尾那一行是同一种记号、不比开头的短、后面
 * 只有空白，没收尾的到文末）与写在一行里的行内代码（两头的反引号一样多，里面可以有不一样多的）。行内代码的反引号至多认九个：找不到收
 * 尾的要看到行末，每种个数一行里只会有一次
 */
const CODE =
  /^(?:[ \t>]|(?:[-*+]|\d{1,9}[.)])[ \t])*((`)\2{2,}(?=[^`\n]*$)|(~)\3{2,})[^\n]*(?:\n(?![ \t>]*\1\2*\3*[^\S\n]*$)[^\n]*)*(?:\n[^\n]*)?|(?<!`)(`{1,9})(?!`)[^\n]*?(?<!`)\4(?!`)/gm;
/**
 * @ 后面到空白或中文标点（含全角符号）为止，末尾的英文标点不算；@ 前面紧挨着字母数字的是邮箱这类，不认。两道斜杠开头的不认：Windows 上
 * 是网络路径，看一眼就会连过去、拿本机的账号登录
 */
const REFERENCE =
  /(?<![\w.%+-])@(?![\\/]{2})([^\s·・\u2010-\u205e\u3001-\u3003\u3008-\u3020！-／：-＠［-｀｛-･]+(?<![.,;:!?)\]}"'*>]))/g;

export interface InstructionFile {
  readonly path: string;
  readonly text: string;
}

interface Taken {
  readonly file: InstructionFile;
  depth: number;
}

/**
 * 各层目录的指令文件，按先后：每层取 names 里第一个存在的文件（链接按指向的算），后面紧跟它引用的（@路径，见 REFERENCE；代码里
 * 的不认，相对路径按写着它的那个文件所在的目录算，~/ 是 home），至多套 REFERENCE_DEPTH 层，同一份只给一次。global 是已经读好的全局
 * 的那一份（path 是真实路径），排在最前，它引用的同样跟在它后面。
 *
 * readable 给出这个会话读得到时要读的真实路径，读不到的不带、也不改取列表里的下一个；读的就是那个路径，判过之后路径上哪一级被换成
 * 链接时读不了（{@link readRegular}），换成了不是普通文件的（命名管道等）不带。
 *
 * 先读齐各层自己的，再按同一个先后看引用：引用再多、再慢，各层自己的都在。一层的指令文件超过 INSTRUCTION_BYTES 的不读，记一条 warn；
 * 读不了的、没回话的只少那一层，记一条 warn。引用指向的不是存在的普通文件、读不了、没回话、不是合法的 UTF-8 的当没引用；引用带进来的合
 * 计超过 INSTRUCTION_BYTES 时放不下的那几个不带，记一条 warn。LOAD_MS 到了还没看完引用的，正看着的那个指令文件与排在它后面的，引用一个
 * 都不带（带一部分的话，两轮之间带的会不一样），记一条 warn。signal 中止时不再往下看，随即以它的原因抛出
 */
export async function projectInstructions(
  layers: readonly string[],
  names: readonly string[],
  readable: (path: string) => Promise<string | undefined>,
  home: string,
  logger: Pick<Logger, 'warn'>,
  { global, signal }: { global?: InstructionFile; signal?: AbortSignal } = {},
): Promise<InstructionFile[]> {
  /** 各层自己的，全局的在最前 */
  const own = global ? [global] : [];
  /** 带上的，按真实路径。depth 是已经从第几层看过它的引用，各层自己的是 0 */
  const taken = new Map<string, Taken>(own.map(file => [file.path, { file, depth: 0 }]));
  /** path 是存在的普通文件时，这个会话读得到的真实路径与内容（还没带上的才读，超过 INSTRUCTION_BYTES 的为 number） */
  const see = async (path: string) => {
    await diskAnswers(path);
    if (!(await stat(path)).isFile()) return undefined;
    const real = await readable(path);
    if (!real || taken.has(real)) return { path, real };
    // 看得到、打开时不回来的（没下载到本机的云端文件），几个会话、前后几轮合起来只占一个线程
    return { path, real, bytes: await onceAtATime(`读 ${real}`, () => readRegular(real, INSTRUCTION_BYTES)) };
  };
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(LOAD_MS);
  const stopped = once(signal ? AbortSignal.any([signal, timeout]) : timeout, 'abort');
  /** 等 looking 回来；LOAD_MS 到了抛错，signal 中止时随即以它的原因抛出 */
  const inTime = async <T>(looking: Promise<T>): Promise<T> => {
    await Promise.race([looking, stopped]);
    signal?.throwIfAborted();
    if (timeout.aborted) throw new Error(`${LOAD_MS} 毫秒到了，还没看完`);
    return looking;
  };

  /** 目录里按 names 的先后第一个存在的文件；都不在时为 undefined */
  const firstIn = async (layer: string) => {
    for (const name of names) {
      const path = join(layer, name);
      const looking = see(path).catch(err => {
        if (isMissing(err) || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
        throw err;
      });
      const found = await inTime(looking);
      if (found) return found;
    }
    return undefined;
  };
  // 各层同时看：有一层没回话的，别的不等它
  const seen = await Promise.allSettled(layers.map(firstIn));
  signal?.throwIfAborted();
  for (const [i, each] of seen.entries()) {
    if (each.status === 'rejected') {
      logger.warn(`读不了 ${layers[i]} 的项目指令文件，这一层不带:`, each.reason);
      continue;
    }
    const { path, real, bytes } = each.value ?? {};
    if (typeof bytes === 'number') logger.warn(`项目指令文件 ${path} 超过上限 ${INSTRUCTION_BYTES} 字节，不读`);
    else if (path && real && bytes && !taken.has(real)) {
      const file = { path, text: bytes.toString('utf8') };
      own.push(file);
      taken.set(real, { file, depth: 0 });
    }
  }

  /** 看过的引用指向的路径，带上了的记着是哪一份 */
  const looked = new Map<string, Taken | undefined>();
  let bytesLeft = INSTRUCTION_BYTES;
  let isFull = false;
  /** from 引用的 path：没带过的带上，加进 into。指向的带不了时为 undefined */
  const take = async (path: string, from: InstructionFile, into: InstructionFile[]) => {
    const { real, bytes } = (await inTime(see(path).catch(() => undefined))) ?? {};
    if (typeof bytes === 'number' || (bytes && bytes.length > bytesLeft)) {
      if (!isFull) logger.warn(`${from.path} 的引用放不下，不带：引用带进来的合计至多 ${INSTRUCTION_BYTES} 字节`);
      isFull = true;
    } else if (real && bytes && isUtf8(bytes)) {
      bytesLeft -= bytes.length;
      const file = { path, text: bytes.toString('utf8') };
      into.push(file);
      taken.set(real, { file, depth: Number.POSITIVE_INFINITY });
    }
    return real ? taken.get(real) : undefined;
  };
  /** file 引用的（第 depth 层），连同它们再引用的，按先后加进 into */
  const follow = async (file: InstructionFile, depth: number, into: InstructionFile[]): Promise<void> => {
    if (depth > REFERENCE_DEPTH) return;
    const references = file.text.replace(CODE, ' ').matchAll(REFERENCE);
    // 同一个写法只算一遍路径：几十万遍的算下来占住进程几秒
    for (const written of new Set(Array.from(references, ([, path]) => path))) {
      const path = expandDir(written, home) ?? resolve(dirname(file.path), written);
      if (!looked.has(path)) looked.set(path, await take(path, file, into));
      const target = looked.get(path);
      // 先在别的一串里排到更深一层的，那里没看全它的引用，从这里接着看
      if (!target || target.depth <= depth) continue;
      target.depth = depth;
      await follow(target.file, depth + 1, into);
    }
  };
  const found: InstructionFile[] = [];
  let gaveUp = false;
  for (const file of own) {
    found.push(file);
    if (gaveUp) continue;
    const referenced: InstructionFile[] = [];
    try {
      await follow(file, 1, referenced);
      found.push(...referenced);
    } catch (err) {
      signal?.throwIfAborted();
      logger.warn(`${file.path} 的引用没看完，它与排在后面的引用都不带:`, err);
      gaveUp = true;
    }
  }
  return found;
}
