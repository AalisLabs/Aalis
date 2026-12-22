// ----- 人格服务接口 -----

import { defineService } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';

/**
 * 按会话取设置的选项：人设服务按这个会话（platform 是入口平台，只对没有出生平台的会话起作用）读自己的会话设置（人设、额外
 * 提示、结构化输出的两个开关）。不给 sessionId 时按人设插件的配置
 */
export interface PersonaSessionOptions {
  sessionId?: string;
  platform?: string;
}

/** 一版回复解开的结果，agent 并进 agent:reply:before 的数据，各字段的意思见那里 */
export type ReplyReading =
  | { content: string; visibleContent: string; archiveContent: string }
  | { rejection: string | TextRef; retryFeedback: string; maxRetries: number };

export interface PersonaService {
  /**
   * 静态人设：人设卡、行为准则、输出格式。**同一张卡下逐轮不变**。
   *
   * 与 {@link getVolatilePrompt} 的切分是为前缀缓存服务：LLM provider 的前缀缓存
   * 从第一个 token 起逐位比对，只要开头有一处变化，后面整条前缀全部作废。把每轮
   * 都变的内容（时间、会话环境、上轮状态）留在这里，会让人设卡 + 历史这几万 token
   * 一次都命中不了——实测 91% 的首轮调用命中率为 0。
   */
  getSystemPrompt(options?: PersonaSessionOptions): string;
  /**
   * 易变上下文：当前时间、会话环境、上一轮状态。**逐轮变化**。
   *
   * 调用方应把它放在历史消息**之后**、当前用户消息之前——这样前面的静态部分才进得了
   * 缓存。语义上也更顺：这些本就是「此刻的事实」，紧挨当前消息说比夹在人设卡里自然。
   * 无内容时返回空串，调用方据此跳过。
   */
  getVolatilePrompt?(options?: PersonaSessionOptions): string;
  /**
   * 角色卡的名字：按 options 这个会话的「人设」取卡（找不到该卡时与其它方法一样回落主卡）。触发插件按会话取它做点名识别，
   * 提取画像与关系的一方按会话取它称呼她。卡没取名时返回空串，不给兜底的名字：要显示名字的一方自己兜底，点名识别跳过空串。
   */
  getPersonaName(options?: PersonaSessionOptions): string;
  /** 列出可用的人设卡（用于前端下拉框） */
  listModels?(): Promise<string[]>;
  /** 获取角色卡定义的昵称列表（用于触发检测）；按 options 取卡，同 getPersonaName */
  getNickNames?(options?: PersonaSessionOptions): string[];
  /**
   * 回复经结构化输出（{@link getSystemPrompt} 要模型按某种格式写，交出的是整串信封）时，交出解开它的函数；不经时不给，不实现的按不经。
   * 按 options 取卡与设置，同 getPersonaName。agent 与系统提示在同一刻取，这一轮的每一版回复都交给它解：取到之后换了卡、改了设置，
   * 给它的插件重载、停用了，照样按取的那一刻的格式解开
   */
  getReplyReader?(options?: PersonaSessionOptions): ((content: string) => ReplyReading) | undefined;
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const persona = defineService<PersonaService>('persona');
