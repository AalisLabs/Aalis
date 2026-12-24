import { toSource } from '@aalis/schema-i18n';
import { escapeMarkup, formatTimeLabel, labelName, quoted } from '@aalis/schema-message';
import { t } from './texts.js';

/** 实现端接受数字消息号，不能无损转换的保留原串。 */
export function oneBotMessageId(id: string): number | string {
  const n = Number(id);
  return Number.isSafeInteger(n) && String(n) === id ? n : id;
}

/** 实现端给的发送时间（秒），换成毫秒；没给、不能换算成安全整数的没有 */
export function oneBotSentAt({ time }: { time?: unknown }): number | undefined {
  if (typeof time !== 'number' && !(typeof time === 'string' && time.trim())) return undefined;
  const at = Number(time) * 1000;
  return Number.isSafeInteger(at) ? at : undefined;
}

/** 网址，或 base64 的 data URL：`data:` 后面紧跟 MIME 类型（`data:/` 开头的是存储地址，带着「;base64,」也不算） */
const SEGMENT_SOURCE = /^(?:https?:\/\/|data:[\w.+-]+\/[\w.+-]+(?:;[^;,]*)*;base64,)/i;

/**
 * 消息段里能当来源读的地址：网址与 base64 的 data URL（{@link SEGMENT_SOURCE}），别的（本机路径、file://、存储地址）一律为空串。
 * file 字段是文件名或实现端的文件 id，只当名字、只交给 get_record 这类动作换地址：群友能给文件起名，按它读就是让她读本机的
 * 文件或 Aalis 的存储。没有可用来源的附件照留，由下游写取不到
 */
export function segmentSource(value: unknown): string {
  return typeof value === 'string' && SEGMENT_SOURCE.test(value) ? value : '';
}

/** 先按字面逗号分隔，再还原参数值。 */
export function parseCqParams(body: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const part of body.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    params[part.slice(0, eq)] = part
      .slice(eq + 1)
      .replace(/&amp;/g, '&')
      .replace(/&#91;/g, '[')
      .replace(/&#93;/g, ']')
      .replace(/&#44;/g, ',');
  }
  return params;
}

/**
 * 合并转发里一条的发送人账号：给的几处里第一个有的。QQ 不给聊天记录里别人的账号，实现端写 0：0 与空的当没有，不然几个人会并成
 * 一个
 */
export function forwardSenderId(...given: unknown[]): string | undefined {
  const id = given.find(value => value != null && Number(value) !== 0);
  return id === undefined ? undefined : String(id);
}

/**
 * 合并转发里一个发送人给模型看的写法：昵称(账号)，没给账号的写 昵称(账号未知)；没给昵称、拿账号当名字的只写一遍。昵称按 labelName
 * 写，半角括号里的总是账号
 */
export function forwardSender(name: string, userId: string | undefined): string {
  if (name === userId) return name;
  return `${labelName(name)}(${userId ?? '账号未知'})`;
}

/** 参与人给模型看的写法：前 8 个用「, 」连起来，有没列出的人时末尾接人数 */
export function participantsForModel({
  participants,
  unlisted,
}: {
  participants: readonly string[];
  unlisted?: number;
}): string {
  return [...participants, ...(unlisted ? [`...(+${unlisted} 人未列出)`] : [])].join(', ');
}

/** 字节数写成带单位的（如 35.2 MB） */
export const sizeText = (size: number): string => toSource(t('fileSize', { size }));

/** 写成字符串的非负整数；别的没有 */
function count(value: unknown): number | undefined {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : undefined;
  return Number.isSafeInteger(number) ? number : undefined;
}

/**
 * QQ 闪传的卡片段（flash_file）给模型看的写法：叫什么、整个文件集多大、哪天到期。实现端没给的、认不出的不写；到期时刻为 0 是不知道，
 * 大到成不了日期的也不写。名字是发的人起的，引在「」里
 */
export function flashCardText({ name, file_size, expire_time }: Record<string, unknown>): string {
  const size = count(file_size);
  const expiresAt = new Date((count(expire_time) ?? 0) * 1000).getTime();
  const facts = [
    typeof name === 'string' && name ? quoted(escapeMarkup(name)) : '',
    size === undefined ? '' : `共 ${sizeText(size)}`,
    expiresAt ? `${formatTimeLabel(expiresAt, Date.now())} 到期` : '',
  ].filter(Boolean);
  return facts.length > 0 ? `[闪传: ${facts.join('，')}]` : '[闪传]';
}
