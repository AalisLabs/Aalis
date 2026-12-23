// ════════════════════════════════════════════════════════════
// 房间里她说的话给界面看的写法：正文里的 @ 与引用标记（文法见 schema-message 的 AT_MARKUP 与 REPLY_MARKUP，发到平台时适配器把它们
// 变成真的 @ 与引用）换成 Markdown。@ 写成「@名字」，没有名字的写账号，@全体写成「@all」；引用在它所在的位置另成一段，是一行块引用，
// 写引用了谁的哪句话。实时推送与历史都在她的话定了之后经 {@link drawSaid} 换，换的只是给界面的条目，存档与发往平台的是原文。
//
// 引用只带平台消息编号，按它在存档里找：存档给提问记了编号，她自己发出去的没记，引用她自己的话因此按找不到写。找到了的照存档写，
// 之后被撤回的也一样：撤回只记在通知上，写成找不到的话，同一条回复在撤回前后不一样。
//
// 昵称与引用的话是群友能控制的字，换行折掉，会起作用的记号转义，在界面里照字面显示（见 {@link literal}）。
// ════════════════════════════════════════════════════════════

import { type MemoryService, readSince } from '@aalis/api-memory';
import type { ServiceSelection } from '@aalis/core';
import { type TextRef, textLines } from '@aalis/schema-i18n';
import { AT_MARKUP, type Message, REPLY_MARKUP, WellKnownMetadataKeys } from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import { archivedItem, type Said, wellFormed } from './history.js';
import { t } from './texts.js';

/**
 * 被引的那条只在她这句话之前这么多条存档里找。从她这句话数起，之后再来多少条、从哪一页读到它，找到的都一样；设上限是因为编号写错的
 * 哪里都找不到，不设就要读完整份存档。她引用的通常是这一轮的输入，隔着的是这一轮期间的群聊与工具调用
 */
export const QUOTE_SPAN = 500;

/** 引用的话最多写这么多个字 */
const EXCERPT_MAX = 60;

const AT = new RegExp(AT_MARKUP, 'g');
const REPLY = new RegExp(REPLY_MARKUP);

/**
 * 在一段 Markdown 中间会起作用的写法：第一组是裸的网址与邮箱，其余是记号。`]` 转义了，链接、图片与脚注就都不成立；`[` 与圆括号
 * 不转义，转义了反而成 `\[…\]`、`\(…\)`，界面当公式画。单个 `~` 不是删除线，聊天里又常用，只转义连着的
 */
const ACTIVE = /((?:https?:\/\/|www\.)[!-_a-~]*|[-.\w+]+@[-\w.]+)|[\\`*_\]<&$]|~(?=~)/gi;

/**
 * 群友能控制的字放进 Markdown，照字面显示、占一行：空白折成一个空格，记号前加反斜杠。裸的网址与邮箱转义挡不住（界面按解析之后的字
 * 认出它们、做成链接），包成行内代码
 */
const literal = (text: string) =>
  oneLine(text).replace(ACTIVE, (mark, address?: string) => (address ? `\`${address}\`` : `\\${mark}`));
export const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

const mentions = (text: string) =>
  text.replace(AT, (_, id: string | undefined, name: string) => {
    const account = (id ?? name).trim();
    return `@${account === 'all' ? account : literal(name) || literal(account)}`;
  });

/** 引用了谁的哪句话：谁写昵称，没有时写账号；没有字的话写它带的是什么 */
function quote(message: Message | undefined): TextRef {
  const item = message && archivedItem(message, { isOwner: () => false, signFile: () => undefined });
  if (item?.kind !== 'user-message') return t('quoteMissing');
  const { nickname, userId, platform } = item.speaker;
  const said = truncateChars(oneLine(item.text), EXCERPT_MAX, '…');
  const kinds = new Set([...item.attachments.map(({ kind }) => kind), ...(item.forwards ? ['forward'] : [])]);
  return t('quote', {
    who: literal(nickname ?? userId ?? platform),
    said: said ? [literal(said)] : [...kinds].map(kind => t('quotedKind', { kind })),
  });
}

/** 一段话有没有引用标记 */
export const hasQuotes = (text: string) => REPLY.test(text);

/** 一段话的标记换成 Markdown；quoted 按平台消息编号给出被引的那条，找不到时没有 */
export function drawMarks(text: string, quoted: (messageId: string) => Message | undefined): string | TextRef {
  // 按带捕获组的正则切：奇数位是编号，偶数位是引用之间的话
  const parts = text.split(REPLY);
  if (parts.length === 1) return mentions(text);
  const blocks = parts.flatMap((part, i): (string | TextRef)[] => {
    if (i % 2) return [quote(quoted(part))];
    return part.trim() ? [mentions(part.trim())] : [];
  });
  return textLines(blocks.flatMap((block, i) => (i ? ['', block] : [block])));
}

/** 从 since 往前 {@link QUOTE_SPAN} 条起读出存档，交回按编号与引用它的那句话的时刻找被引那条的函数：同一编号有几条的取最近的 */
async function quotedSince(memory: MemoryService, sessionId: string, since: number) {
  const { lead, window } = await readSince(memory, sessionId, { since, lead: QUOTE_SPAN, keep: wellFormed });
  const stored = [...lead, ...window];
  return (messageId: string, at: number) =>
    stored
      .filter(({ timestamp }) => (timestamp ?? 0) < at)
      .slice(-QUOTE_SPAN)
      .findLast(({ metadata }) => metadata?.[WellKnownMetadataKeys.MessageId] === messageId);
}

/**
 * 她定了的几句话就地换成给界面看的写法，at 是各句写进存档的时刻，还没写进的是 Infinity。有引用的合起来读一次存档；都没有引用的不读，
 * 返回之前就换好了
 */
export async function drawSaid(
  memory: ServiceSelection<MemoryService>,
  sessionId: string,
  said: ReadonlyArray<{ item: Said; at: number }>,
): Promise<void> {
  const quoting = said.filter(({ item }) => hasQuotes(item.text)).map(({ at }) => at);
  const find = quoting.length > 0 ? await quotedSince(memory.use, sessionId, Math.min(...quoting)) : () => undefined;
  for (const { item, at } of said) {
    const drawn: { text: string | TextRef } = item;
    drawn.text = drawMarks(item.text, messageId => find(messageId, at));
  }
}
