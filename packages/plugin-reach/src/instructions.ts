// ============================================================
// 项目指令文件：项目会话里从项目根往下到当前目录，每层目录取插件配置的文件名列表里第一个存在的文件
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 项目指令文件在项目目录里，不在存储根里
import { constants, open, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { readLocalFileWithin } from '@aalis/api-storage';
import type { Logger } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';
import { isMissing, noFollow } from './host-dirs.js';
import { t } from './texts.js';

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

/** 一个项目指令文件至多读这么多字节 */
const INSTRUCTION_BYTES = 1024 * 1024;

/**
 * 项目指令：layers 的各层目录按先后，每层取 names 里第一个存在的文件（链接按指向的算）。readable 给出这个会话读得到时要读的
 * 真实路径，读不到的那一层不带、也不改取列表里的下一个；读的就是那个路径，判过之后路径上哪一级被换成链接时报错（{@link noFollow}）。
 * 判过之后换成了不是普通文件的（命名管道等）那一层不带；超过 INSTRUCTION_BYTES 的不读，记一条 warn。按层次给出路径与正文
 */
export async function projectInstructions(
  layers: readonly string[],
  names: readonly string[],
  readable: (path: string) => Promise<string | undefined>,
  logger: Pick<Logger, 'warn'>,
): Promise<{ path: string; text: string }[]> {
  const found: { path: string; text: string }[] = [];
  for (const layer of layers) {
    const path = await firstFileIn(layer, names);
    const real = path && (await readable(path));
    if (!path || !real) continue;
    const bytes = await readRegular(real);
    if (typeof bytes === 'number') logger.warn(`项目指令文件 ${path} 超过上限 ${INSTRUCTION_BYTES} 字节，不读`);
    else if (bytes) found.push({ path, text: bytes.toString('utf8') });
  }
  return found;
}

/**
 * 按判过的真实路径读一个指令文件：以不阻塞的方式打开、按打开的句柄核是普通文件（判过之后换进来的命名管道打开不挂住，不读，为
 * undefined），至多读 INSTRUCTION_BYTES 字节，超过时交回读到的字节数（判过之后文件变大的同样）
 */
async function readRegular(real: string): Promise<Buffer | number | undefined> {
  const file = await open(noFollow(real), constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) return undefined;
    const files = { createReadStream: async () => file.createReadStream({ autoClose: false }) };
    return await readLocalFileWithin(files, real, INSTRUCTION_BYTES);
  } finally {
    await file.close();
  }
}

/** 目录里按 names 的先后第一个存在的文件；都不在时为 undefined */
async function firstFileIn(dir: string, names: readonly string[]): Promise<string | undefined> {
  for (const name of names) {
    const path = join(dir, name);
    const found = await stat(path).catch(err => {
      if (isMissing(err) || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
      throw err;
    });
    if (found?.isFile()) return path;
  }
  return undefined;
}
