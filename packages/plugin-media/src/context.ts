// ============================================================
// context.ts — 为 vision 识别构造上下文 hint
//
// 把"当前消息 +
// 引用回复 + 最近历史"压成一段文本，注入 vision LLM 提示词。
//
// 设计要点：
// - 任何读取失败/服务缺失都**静默跳过**，绝不阻断 vision 主流程。
// ============================================================

import { type MemoryService, recentBefore, visibleText } from '@aalis/api-memory';
import type { Logger, ServiceSelection } from '@aalis/core';
import {
  getSenderLabel,
  type IncomingMessage,
  isPersonSpeech,
  isVisibleReply,
  type Message,
} from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';

/** 构造上下文用到的能力：读历史的 memory（可缺席），以及记降级原因的 logger */
interface ContextCaps {
  memory: ServiceSelection<MemoryService>;
  logger: Logger;
}

function compactText(input: string, maxLength = 500): string {
  return truncateChars(input.replace(/\s+/g, ' ').trim(), maxLength, '...');
}

/** 进最近前文的：双方说的话，即人说的话与她看得见的回复；工具调用与结果、带来源的内部注入不算，不占名额 */
const isChat = (m: Message): m is Message => isPersonSpeech(m) || isVisibleReply(m);

/**
 * 从 IncomingMessage + memory 历史构造上下文文本。
 * 优先级：当前消息 > 引用消息 > 最近 N 条历史。最近前文是这一条之前双方说的最近 N 条：这一条一到就记进了聊天记录
 * 的（带 recordedAt），识别时它与之后到的话已在历史里，截到它之前
 */
export async function buildIncomingImageContext(
  caps: ContextCaps,
  msg: IncomingMessage,
  beforeLimit: number,
): Promise<string> {
  const lines: string[] = [];

  if (msg.content) {
    lines.push(`当前消息：${compactText(msg.content)}`);
  }

  if (msg.replyTo?.content) {
    const tag = getSenderLabel(msg.replyTo.nickname, msg.replyTo.userId) ?? 'reply';
    lines.push(`引用消息(${tag})：${compactText(msg.replyTo.content)}`);
  }

  if (beforeLimit > 0 && msg.sessionId) {
    try {
      const memory = caps.memory.present ? caps.memory.use : undefined;
      if (memory) {
        const history = await recentBefore(memory, msg.sessionId, {
          before: msg.recordedAt,
          limit: beforeLimit,
          keep: isChat,
        });
        if (history.length > 0) {
          lines.push(`最近前文：\n${history.map(m => `${m.role}: ${compactText(visibleText(m), 220)}`).join('\n')}`);
        }
      }
    } catch (err) {
      caps.logger.debug(`读取图片识别上下文失败: ${err instanceof Error ? err.message : err}`);
    }
  }

  return lines.join('\n');
}
