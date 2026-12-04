// ============================================================
// context.ts — 为 vision 识别构造上下文 hint
//
// 由 image-rec 的 buildIncomingImageContext 移植而来。把"当前消息 +
// 引用回复 + 最近历史"压成一段文本，注入 vision LLM 提示词。
//
// 设计要点：
// - 任何读取失败/服务缺失都**静默跳过**，绝不阻断 vision 主流程。
// ============================================================

import { type MemoryService, recentBefore } from '@aalis/api-memory';
import type { Logger, ServiceSelection } from '@aalis/core';
import type { IncomingMessage, Message } from '@aalis/schema-message';

/** 构造上下文用到的能力：读历史的 memory（可缺席），以及记降级原因的 logger */
export interface ContextCaps {
  memory: ServiceSelection<MemoryService>;
  logger: Logger;
}

const HISTORY_LIMIT_DEFAULT = 4;

function compactText(input: string | null | undefined, maxLength = 500): string {
  const value = (input ?? '').replace(/\s+/g, ' ').trim();
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

/** 进最近前文的：双方说的话 */
const isChat = (m: Message): m is Message & { role: 'user' | 'assistant' } =>
  m.role === 'user' || m.role === 'assistant';

/**
 * 从 IncomingMessage + memory 历史构造上下文文本。
 * 优先级：当前消息 > 引用消息 > 最近 N 条历史。最近前文是这一条之前双方说的最近 N 条：这一条一到就记进了聊天记录
 * 的（带 recordedAt），识别时它与之后到的话已在历史里，截到它之前
 */
export async function buildIncomingImageContext(
  caps: ContextCaps,
  msg: IncomingMessage,
  beforeLimit = HISTORY_LIMIT_DEFAULT,
): Promise<string> {
  const lines: string[] = [];

  if (msg.content) {
    lines.push(`当前消息: ${compactText(msg.content)}`);
  }

  if (msg.replyTo?.content) {
    const tag = msg.replyTo.nickname || msg.replyTo.userId || 'reply';
    lines.push(`引用消息(${tag}): ${compactText(msg.replyTo.content)}`);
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
          lines.push(`最近前文:\n${history.map(m => `${m.role}: ${compactText(m.content, 220)}`).join('\n')}`);
        }
      }
    } catch (err) {
      caps.logger.debug(`读取图片识别上下文失败: ${err instanceof Error ? err.message : err}`);
    }
  }

  return lines.join('\n');
}
