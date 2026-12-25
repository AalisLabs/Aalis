// ============================================================
// markup.ts — 别人写的正文写进给模型看的文字时怎么写
//
// 标记（@、转发占位、附件引用）与标签（谁说的、引用谁、系统写的）都是程序写下的字。别人写的正文里出现同样的字时换掉起始的
// 那一个，读标记的各方与模型由此分得出哪些是程序写的。名字怎么写见 identity.ts 的 labelName。
// ============================================================

/** 给模型时按消息的种类与角色加在正文前的标签，prepareLLMMessages 加 */
export const MESSAGE_TAGS = { notice: '[系统通知]', hostNotice: '[宿主通知]', delegation: '[跨会话委派]' };

/**
 * 正文里能拼成标记或标签的一段：怎么认、起始的是哪个字、换成哪个字。每条能从哪里认起、认到哪里为止都有字界定，同一段字不会从
 * 许多起点反复走，耗时随字数线性增长
 */
const STARTS: ReadonlyArray<readonly [RegExp | string, string, string]> = [
  // at 与转发标记的开头、结束标签（`</at>`、`</forward>`，读的一方按它们认标记到哪里为止）
  [/<(?=\/?(?:at|forward)[\s>])/g, '<', '＜'],
  // 附件引用的 `| ref:`，与 formatAttachmentRef 净化描述同一个换法
  [/\|(?= ref:)/g, '|', '丨'],
  // `[引用 甲(1) 的消息: …]` 与它里面的一层。不限空格：换行并成一行之后也成了空格
  [/\[(?=(?:该引用消息又)?引用\s)/g, '[', '［'],
  [MESSAGE_TAGS.notice, '[', '［'],
  [MESSAGE_TAGS.hostNotice, '[', '［'],
  // 标签里还能带说明（`[跨会话委派 — …]`），不看右方括号
  [MESSAGE_TAGS.delegation.slice(0, -1), '[', '［'],
  // laterSystemAsUser 与 agent 的系统提示、agent 的停下与打断、适配器的投递回报与平台通知
  [/\[(?=(?:系统提示(?:结束)?|已停下|被打断|投递回报)\]|notice\/)/g, '[', '［'],
  // 说话人的 `[甲(1)]: `：两个右方括号之间的一段以右圆括号结尾、后面是冒号。段里几个左方括号都可能是起始的。没有昵称的人只有账号，
  // 五位起的数字当账号，年份与序号不算
  [/(?<=^|\])[^(\]]*\([^\]]*\)\s*\](?=\s*[:：])/g, '[', '［'],
  [/\[(?=\s*\d{5,}\s*\]\s*[:：])/g, '[', '［'],
  // 合并转发里占一行的 `2. 甲(1): `，嵌套的一层带缩进；没有昵称的同上
  [/^[^\S\n\r\u2028\u2029]*\d+\.(?=[^(\n\r\u2028\u2029]*\(.*\)\s*[:：]|\s*\d{5,}\s*[:：])/gm, '.', '．'],
];

/**
 * 别人写的正文（消息与转发里的文字、验证信息、文件名）、模型写的图片描述与摘要进来时过一次：能拼成标记或标签的一段换掉起始的字，
 * 其余照原样，字数不变
 */
export function escapeMarkup(text: string): string {
  return STARTS.reduce(
    (out, [pattern, start, wide]) => out.replaceAll(pattern, matched => matched.replaceAll(start, wide)),
    text,
  );
}

/** 一条消息逐段写出的一段：程序写的照原样，用户写的字记成 { user }，由 {@link joinRendered} 转义 */
export type RenderedPart = string | { user: string };

/**
 * 逐段写出的拼成正文。用户的字跨过程序写的段连成整串，一起过 {@link escapeMarkup}，再放回各自的位置：逐段转义的话，拆在几个
 * 文字段里、拆在 @ 两边的标签每段都看不出来，拼起来却是完整的
 */
export function joinRendered(parts: readonly RenderedPart[]): string {
  const escaped = escapeMarkup(parts.map(part => (typeof part === 'string' ? '' : part.user)).join(''));
  let end = 0;
  return parts
    .map(part => {
      if (typeof part === 'string') return part;
      const start = end;
      end += part.user.length;
      return escaped.slice(start, end);
    })
    .join('');
}

/** 几个人的话排在一段文字里时，一条正文写成一行：四种行分隔符各换成一个空格，换行之后的半截成不了另一条。字数不变 */
export function oneLine(text: string): string {
  return text.replace(/[\n\r\u2028\u2029]/g, ' ');
}
