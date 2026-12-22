// ============================================================
// 子代理类型：内容目录 types/<名字>.md，YAML 前置块（description 必填，groups、model 可选）加正文（这个类型的提示词）
// ============================================================

import { type ModelRef, modelRefOf } from '@aalis/api-llm';
import { isStorageNotFound } from '@aalis/api-storage';
import type { NoticeHandle } from '@aalis/api-webui';
import type { Logger } from '@aalis/core';
import { TextError, type TextRef, textOf, toSource } from '@aalis/schema-i18n';
import { splitFrontmatter } from '@aalis/util-content-dirs';
import { parse as parseYaml } from 'yaml';
import type { Caps } from './index.js';
import { t } from './texts.js';

export interface SubagentType {
  name: string;
  /** 一句话说明：列在 subagent_create 的说明里，给她挑类型时看 */
  description: string;
  /** 工具分组的子集：建子代理时与父会话此刻生效的工具分组取交集；不写即与父会话相同 */
  groups?: readonly string[];
  /** 子代理的对话模型；不写时按父会话此刻生效的子代理模型 */
  model?: ModelRef;
  /** 这个类型的提示词：给这个类型的子代理会话 */
  prompt: string;
}

export const GENERAL = 'general';

/** 内置的通用类型：目录里有 general.md 时以文件为准 */
const BUILTIN_GENERAL: SubagentType = {
  name: GENERAL,
  description: '通用子代理：工具与派它的会话相同',
  prompt: [
    '你是派来做一件事的子代理：只做交给你的事，不越出交代的范围。',
    '你这一轮的回复就是结果，交回派你的会话，由她转述；写清做了什么、改了什么、结论是什么。',
  ].join('\n'),
};

/**
 * 名字（类型的文件名、工作流的 id）只收各种文字的字母（含泰文、天城文与 NFD 写法要用的组合符号）、数字、下划线与连字符，带 `/` 或
 * `..` 的会把读写引到目录之外；看不见的韩文填充字母（U+115F、U+1160、U+3164、U+FFA0）不收，页面上显示为空白
 */
export function validName(name: string): boolean {
  return /^[\p{L}\p{M}\p{N}_-]+$/u.test(name) && !/[ᅟᅠㅤﾠ]/u.test(name);
}

/** 一份类型文件 → 类型；写坏的（没有前置块、YAML 解析不了、没有 description、字段类型不对）抛出原因 */
function parseType(name: string, text: string): SubagentType {
  const split = splitFrontmatter(text);
  if (!split) throw new TextError(t('typeNoHead'));
  let head: unknown;
  try {
    head = parseYaml(split.head);
  } catch (err) {
    throw new TextError(t('typeBadYaml', { error: textOf(err) }));
  }
  if (!head || typeof head !== 'object' || Array.isArray(head)) throw new TextError(t('typeBadHead'));
  const { description, groups, model } = head as Record<string, unknown>;
  if (typeof description !== 'string' || !description.trim()) throw new TextError(t('typeNoDescription'));
  if (groups !== undefined && !(Array.isArray(groups) && groups.every(g => typeof g === 'string'))) {
    throw new TextError(t('typeBadGroups'));
  }
  const ref = typeof model === 'string' ? modelRefOf(model.trim()) : undefined;
  if (model !== undefined && !ref) throw new TextError(t('typeBadModel'));
  return {
    name,
    description: description.trim(),
    ...(groups === undefined ? {} : { groups }),
    ...(ref === undefined ? {} : { model: ref }),
    prompt: split.body.trim(),
  };
}

/** 类型所在的目录：内容目录下的 types/ */
const TYPES_DIR = 'types';

/** 读一遍类型目录的结果：invalid 是写坏的文件与原因，目录列不出时没有这一项 */
interface TypesRead {
  types: Map<string, SubagentType>;
  invalid?: Map<string, string | TextRef>;
}

/** 读一遍类型目录：写坏的跳过；目录不存在时只有内置的 general，general.md 覆盖它 */
async function loadTypes(storage: Caps['storage']['use'], logger: Logger): Promise<TypesRead> {
  const types = new Map([[GENERAL, BUILTIN_GENERAL]]);
  const invalid = new Map<string, string | TextRef>();
  let entries: Array<{ name: string; isDirectory: boolean }>;
  try {
    entries = (await storage.content.list(TYPES_DIR)).entries;
  } catch (err) {
    if (isStorageNotFound(err)) return { types, invalid };
    logger.warn(`子代理类型目录读不出，只有内置的 ${GENERAL}：${err}`);
    return { types };
  }
  for (const entry of entries) {
    const name = /^(.+)\.md$/i.exec(entry.name)?.[1];
    if (entry.isDirectory || name === undefined) continue;
    try {
      if (!validName(name)) throw new TextError(t('typeBadName'));
      types.set(name, parseType(name, String(await storage.content.readFile(`${TYPES_DIR}/${entry.name}`, 'utf-8'))));
    } catch (err) {
      invalid.set(entry.name, textOf(err));
    }
  }
  return { types, invalid };
}

/**
 * 跟随 storage 读类型目录：挂上即补建目录、挂监听、读一遍；目录变了重读，读完交给 onTypes。选中的存储换成另一家时先撤掉旧的一家
 * 上的监听再重挂。等最近挂上的那一遍读完才返回。重读串行：读着时又变了的，读完再读一遍。写坏的文件一份一条「需要处理」
 */
export async function watchTypes(
  caps: Pick<Caps, 'storage' | 'logger' | 'webui'>,
  onTypes: (types: ReadonlyMap<string, SubagentType>) => void,
): Promise<void> {
  const storage = caps.storage.use;
  const logger = caps.logger.use;
  /** 写坏的文件各有的提示，与它的原因原文 */
  const notices = new Map<string, { text: string; handle: NoticeHandle }>();
  /** 原因变了的换掉，改好、改了名与删掉的撤回，没变的不动 */
  const report = (invalid: ReadonlyMap<string, string | TextRef>): void => {
    for (const [file, { handle }] of notices) {
      if (invalid.has(file)) continue;
      handle.clear();
      notices.delete(file);
    }
    for (const [file, reason] of invalid) {
      const text = toSource(reason);
      if (notices.get(file)?.text === text) continue;
      logger.warn(`子代理类型 ${file} 没有载入：${text}`);
      const handle = caps.webui.use.notify({
        id: `invalid-type:${file}`,
        level: 'action',
        title: t('typeInvalidTitle', { file: storage.content.uri(`${TYPES_DIR}/${file}`) }),
        detail: t('typeInvalidDetail', { reason }),
      });
      notices.set(file, { text, handle });
    }
  };
  let reading: Promise<void> | undefined;
  let again = false;
  const reread = (): Promise<void> => {
    if (reading) {
      again = true;
      return reading;
    }
    reading = (async () => {
      do {
        again = false;
        const { types, invalid } = await loadTypes(storage, logger);
        onTypes(types);
        if (invalid) report(invalid);
      } while (again);
    })().finally(() => {
      reading = undefined;
    });
    return reading;
  };
  let latest: Promise<void> | undefined;
  caps.storage.follow(() => {
    let off: (() => void) | undefined;
    let cancelled = false;
    latest = (async () => {
      // 首启目录还不存在时监听会失败：先补建
      try {
        await storage.content.mkdir(TYPES_DIR);
      } catch {
        /* 建不了照旧：下面的监听给出原因 */
      }
      if (cancelled) return;
      try {
        off = storage.content.watch(TYPES_DIR, () => void reread());
      } catch (err) {
        logger.warn(`子代理类型目录监听不了，改了类型要重启本插件才生效：${err}`);
      }
      await reread();
    })();
    return () => {
      cancelled = true;
      off?.();
    };
  });
  let read: Promise<void> | undefined;
  do {
    read = latest;
    await read;
  } while (read !== latest);
}
