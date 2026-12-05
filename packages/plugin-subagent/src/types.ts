// ============================================================
// 子代理类型：内容目录 types/<名字>.md，YAML 前置块（description 必填，groups、model 可选）加正文（这个类型的提示词）
// ============================================================

import { type ModelRef, modelRefOf } from '@aalis/api-llm';
import { isStorageNotFound } from '@aalis/api-storage';
import type { Logger } from '@aalis/core';
import { parse as parseYaml } from 'yaml';
import type { Caps } from './index.js';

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
 * 名字（类型的文件名、编排的 id）只收各种文字的字母（含泰文、天城文与 NFD 写法要用的组合符号）、数字、下划线与连字符，带 `/` 或
 * `..` 的会把读写引到目录之外；看不见的韩文填充字母（U+115F、U+1160、U+3164、U+FFA0）不收，页面上显示为空白
 */
export function validName(name: string): boolean {
  return /^[\p{L}\p{M}\p{N}_-]+$/u.test(name) && !/[ᅟᅠㅤﾠ]/u.test(name);
}

/** 一份类型文件 → 类型；写坏的（没有前置块、YAML 解析不了、没有 description、字段类型不对）回原因 */
function parseType(name: string, text: string): SubagentType | string {
  const lines = text.split(/\r?\n/);
  const end = lines[0]?.trim() === '---' ? lines.findIndex((line, i) => i > 0 && line.trim() === '---') : -1;
  if (end < 0) return '没有 --- 包起来的前置块';
  let head: unknown;
  try {
    head = parseYaml(lines.slice(1, end).join('\n'));
  } catch (err) {
    return `前置块不是 YAML：${err instanceof Error ? err.message : String(err)}`;
  }
  if (!head || typeof head !== 'object' || Array.isArray(head)) return '前置块不是映射';
  const { description, groups, model } = head as Record<string, unknown>;
  if (typeof description !== 'string' || !description.trim()) return '缺少 description';
  if (groups !== undefined && !(Array.isArray(groups) && groups.every(g => typeof g === 'string'))) {
    return 'groups 要是分组名的列表';
  }
  const ref = model === undefined ? undefined : typeof model === 'string' ? modelRefOf(model.trim()) : undefined;
  if (model !== undefined && !ref) return 'model 要写成「<提供者实例 id>/<模型 id>」';
  return {
    name,
    description: description.trim(),
    ...(groups === undefined ? {} : { groups }),
    ...(ref === undefined ? {} : { model: ref }),
    prompt: lines
      .slice(end + 1)
      .join('\n')
      .trim(),
  };
}

/** 类型所在的目录：内容目录下的 types/ */
const TYPES_DIR = 'types';

/** 读一遍类型目录：写坏的跳过并告警；目录不存在时只有内置的 general，general.md 覆盖它 */
async function loadTypes(storage: Caps['storage']['use'], logger: Logger): Promise<Map<string, SubagentType>> {
  const types = new Map([[GENERAL, BUILTIN_GENERAL]]);
  let entries: Array<{ name: string; isDirectory: boolean }>;
  try {
    entries = (await storage.content.list(TYPES_DIR)).entries;
  } catch (err) {
    if (!isStorageNotFound(err)) logger.warn(`子代理类型目录读不出，只有内置的 ${GENERAL}：${err}`);
    return types;
  }
  for (const entry of entries) {
    const name = /^(.+)\.md$/i.exec(entry.name)?.[1];
    if (entry.isDirectory || name === undefined) continue;
    if (!validName(name)) {
      logger.warn(`子代理类型 ${entry.name} 的名字只能用字母、数字、下划线与连字符，已跳过`);
      continue;
    }
    let parsed: SubagentType | string;
    try {
      parsed = parseType(name, String(await storage.content.readFile(`${TYPES_DIR}/${entry.name}`, 'utf-8')));
    } catch (err) {
      parsed = `读不出：${err}`;
    }
    if (typeof parsed === 'string') logger.warn(`子代理类型 ${entry.name} 写坏了，已跳过：${parsed}`);
    else types.set(name, parsed);
  }
  return types;
}

/**
 * 跟随 storage 读类型目录：挂上即补建目录、挂监听、读一遍；目录变了重读，读完交给 onTypes。选中的存储换成另一家时先撤掉旧的一家
 * 上的监听再重挂。等最近挂上的那一遍读完才返回。重读串行：读着时又变了的，读完再读一遍
 */
export async function watchTypes(
  selection: Caps['storage'],
  logger: Logger,
  onTypes: (types: ReadonlyMap<string, SubagentType>) => void,
): Promise<void> {
  const storage = selection.use;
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
        onTypes(await loadTypes(storage, logger));
      } while (again);
    })().finally(() => {
      reading = undefined;
    });
    return reading;
  };
  let latest: Promise<void> | undefined;
  selection.follow(() => {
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
