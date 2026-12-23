// ============================================================
// flash.ts — QQ 闪传的接口：一条消息里有没有闪传、实现端的两个动作与它们的应答，都只在这里认；卡片段给模型看的写法是
// api-platform 的 flashCardText
//
// 闪传把一组文件用一张卡片（flash_file 段）或一行带分享链接的文字发进聊天。实现端的两个动作：
// - get_flash_file_list：按文件集号或分享链接一页一页列出文件
// - get_flash_file_url：按文件号换下载地址。地址里带下载密钥，不写进日志与报错
// 应答的形状不对就报认不出，不交出一半。文件名是发的人起的：路径分隔符与控制字符换成 _，过长的截短。
// ============================================================

import { isWebUrl } from '@aalis/api-storage';
import { TextError } from '@aalis/schema-i18n';
import { t } from './texts.js';
import type { OneBotMessageSegment } from './types.js';

const LIST = 'get_flash_file_list';
const URL_OF = 'get_flash_file_url';
/** 取回闪传里的文件要用的动作：实现端缺一个就取不成 */
export const FLASH_ACTIONS = [LIST, URL_OF];
const SHARE_LINK = /https:\/\/qfile\.qq\.com\/q\/[\w-]+/;
/** 一次至多翻几页：不重复的游标也有个头 */
const MAX_PAGES = 20;
/** 文件名至多几个字，与常见文件系统的上限相同；超过的留住开头与末尾的扩展名 */
const MAX_NAME = 255;
const NAME_TAIL = 20;

/** 一个闪传，照 get_flash_file_list 的参数写：有卡片的按文件集号，只有链接的按链接 */
type FlashRef = { fileset_id: string } | { share_link: string };

interface FlashFile {
  /** 换下载地址用的文件号；QQ 没给可下载的文件时是空串 */
  id: string;
  name: string;
  /** 字节数 */
  size: number;
}

/** 发一个闪传的动作，交回应答的数据；失败抛错 */
export type FlashCall = (action: string, params: Record<string, string>) => Promise<unknown>;

function cleanName(name: string): string {
  const chars = Array.from(name.replace(/[\p{Cc}\u2028\u2029/\\]/gu, '_'));
  if (chars.length <= MAX_NAME) return chars.join('');
  return [...chars.slice(0, MAX_NAME - NAME_TAIL - 1), '…', ...chars.slice(-NAME_TAIL)].join('');
}

/** 一条消息里的闪传，至多认一个：先认卡片里的文件集号，没有时认文字里的第一个分享链接 */
export function flashIn(segments: OneBotMessageSegment[]): FlashRef | undefined {
  let link: string | undefined;
  for (const { type, data } of segments) {
    if (type === 'flash_file') {
      const { fileset_id: id } = data;
      if (typeof id === 'string' && id) return { fileset_id: id };
    } else if (type === 'text') link ??= SHARE_LINK.exec(String(data.text))?.[0];
  }
  return link === undefined ? undefined : { share_link: link };
}

const unrecognized = () => new TextError(t('flashUnrecognized', { action: LIST }));

function flashFile(item: unknown): FlashFile {
  const { file_id: id, file_name: name, file_size: size } = (item ?? {}) as Record<string, unknown>;
  if (typeof id !== 'string' || typeof name !== 'string') throw unrecognized();
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw unrecognized();
  return { id, name: cleanName(name) || 'file', size };
}

/**
 * 列出闪传里的前 need 个文件，够了就不再翻页；more 是后面还有。翻页用应答里的文件集号与游标：游标空了是最后一页，重复的再翻
 * 也没有新的，都到此为止；至多翻 MAX_PAGES 页
 */
export async function listFlash(
  call: FlashCall,
  flash: FlashRef,
  need: number,
): Promise<{ files: FlashFile[]; more: boolean }> {
  const files: FlashFile[] = [];
  const cursors = new Set<string>();
  let params: Record<string, string> = flash;
  let more = true;
  for (let page = 0; more && files.length < need && page < MAX_PAGES; page++) {
    const data = ((await call(LIST, params)) ?? {}) as Record<string, unknown>;
    const { fileset_id, files: items, next_cursor: cursor } = data;
    if (typeof fileset_id !== 'string' || !Array.isArray(items) || typeof cursor !== 'string') throw unrecognized();
    const taken = items.slice(0, need - files.length);
    for (const item of taken) files.push(flashFile(item));
    more = taken.length < items.length || (cursor !== '' && !cursors.has(cursor));
    cursors.add(cursor);
    params = { fileset_id, cursor };
  }
  return { files, more };
}

/** 换一个文件的下载地址。解析不了的网址在这里拒：交给网络服务的话，它的报错会带上整条地址 */
export async function flashUrl(call: FlashCall, id: string): Promise<string> {
  const { url } = ((await call(URL_OF, { file_id: id })) ?? {}) as Record<string, unknown>;
  if (typeof url !== 'string' || !isWebUrl(url) || !URL.canParse(url)) {
    throw new TextError(t('noFileUrl', { action: URL_OF }));
  }
  return url;
}
