/**
 * 用户身份标识工具函数
 *
 * 统一 userId / nickname 的使用模式，避免各插件实现不一致。
 */

/**
 * 一个人的身份键 `<平台>:<账号>`：按人存的数据（画像、关系图的人物、绑定）以它为键。平台名按约定不含冒号，账号可以
 * 含冒号，拆键按第一个冒号拆（{@link parseIdentityKey}）。
 */
export function identityKey(platform: string, userId: string): string {
  return `${platform}:${userId}`;
}

/** 拆开 {@link identityKey} 拼的键：按第一个冒号分成平台与账号；不带冒号的不是身份键，返回 undefined */
export function parseIdentityKey(key: string): { platform: string; userId: string } | undefined {
  const sep = key.indexOf(':');
  if (sep < 0) return undefined;
  return { platform: key.slice(0, sep), userId: key.slice(sep + 1) };
}

/** 两个身份是不是同一个人：平台与账号都相同。一个人的几个账号按字面算几个人 */
export function sameIdentity(
  a: { platform: string; userId: string },
  b: { platform: string; userId: string },
): boolean {
  return a.platform === b.platform && a.userId === b.userId;
}

const FULLWIDTH: Record<string, string> = { '(': '（', ')': '）', '[': '［', ']': '］' };

/**
 * 别人起的名字（昵称、群名）写进给模型看的标签里：半角的圆括号与方括号换成全角、换行与连着的空白并成一个空格。标签外面用的是这两样，
 * 起什么名字都做不出别人的标签或另一行
 */
export function labelName(name: string): string {
  return name
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[()[\]]/g, mark => FULLWIDTH[mark]);
}

/**
 * 获取消息发送者的显示标签。
 * 同时展示 nickname 和 userId 帮助 LLM 关联身份；昵称按 {@link labelName} 写，半角括号里的总是账号。
 * - 两者都有时返回 `昵称(ID)`
 * - 只有 nickname 返回 nickname
 * - 只有 userId 返回 userId
 * - 都无返回 undefined
 */
export function getSenderLabel(nickname?: string, userId?: string): string | undefined {
  const nick = nickname && labelName(nickname);
  if (nick && userId) return `${nick}(${userId})`;
  return nick || userId || undefined;
}

/**
 * 将发送者标签格式化为消息前缀。
 * 有标签时返回 `[label]: content`，无标签时原样返回 content。
 */
export function prefixSender(content: string, nickname?: string, userId?: string): string {
  const label = getSenderLabel(nickname, userId);
  return label ? `[${label}]: ${content}` : content;
}

/**
 * 归档正文由 prefixSender 烘进了发送者前缀；重排给模型或界面看时身份另有标注，按归档时记下的同一个标签（元数据的
 * SenderLabel 键）去掉这一层，正文自己以 [..]: 开头的不动。content 以 `[label]: ` 开头时去掉这一段，没有标签时原样返回
 */
export function stripSenderPrefix(content: string, label: string | undefined): string {
  const prefix = `[${label}]: `;
  return label && content.startsWith(prefix) ? content.slice(prefix.length) : content;
}

/** 非空账号原样用作消息名称，没有账号时返回 undefined。 */
export function getMessageName(userId?: string): string | undefined {
  return userId || undefined;
}
