/** 实现端接受数字消息号，不能无损转换的保留原串。 */
export function oneBotMessageId(id: string): number | string {
  const n = Number(id);
  return Number.isSafeInteger(n) && String(n) === id ? n : id;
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
 * 合并转发里一个发送人给模型看的写法：昵称(账号)，没给账号的写 昵称(账号未知)；没给昵称、拿账号当名字的只写一遍。昵称是本人随意起
 * 的，冒充不了别人：它里面的半角括号换成全角（一行里头一对半角括号写的总是账号），换行与连着的空白并成一个空格（做不出另一行）
 */
export function forwardSender(name: string, userId: string | undefined): string {
  if (name === userId) return name;
  const plain = name.replace(/\s+/g, ' ').replaceAll('(', '（').replaceAll(')', '）');
  return `${plain}(${userId ?? '账号未知'})`;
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
