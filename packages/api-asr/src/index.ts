// ============================================================
// @aalis/api-asr — 语音识别(ASR)服务契约
//
// 把"音频 → 文本"抽象为核心 `asr` 服务：whisper.cpp / 云 ASR 等后端都以
// `provide(asr, impl, { priority })` 注册为多 provider。
// media 服务的提供者枚举全部 asr 提供者，与音频 LLM 同池，按 media 的
// audio.prefer、再按 priority 选择（服务偏好只在优先级相同时决胜）；直接用
// asr.use 的第三方消费方按核心的挑选规则（本插件偏好 > 全局偏好 > 优先级 > 位次）打到选中的那一家。
//
// 依赖：仅 @aalis/core 与 @aalis/schema-message。
// ============================================================

import { defineService } from '@aalis/core';
import type { MessageAttachment } from '@aalis/schema-message';

export interface TranscribeInput {
  /** 单条音频，data 是内联数据（base64 的 data URL）：网址、存储地址与本机文件由调用方先读出来 */
  attachment: MessageAttachment;
  /** 期望语种（ISO 639-1，如 'zh' / 'en'）；不填由 backend 自检 */
  language?: string;
  /**
   * 调用方的中止信号：调用方不再要结果时（停用、停机、调用被中止），后端的转码与识别随之停下，以中止原因拒绝；
   * 后端自己的超时照旧，谁先到按谁停
   */
  signal?: AbortSignal;
}

export interface TranscribeResult {
  /** 完整文本 */
  text: string;
  /** 检测到的语种 */
  language?: string;
  meta?: { processor?: string; model?: string };
}

/**
 * ASR 服务：把单条音频转成文本。
 * 多个 provider 由核心 DI 仲裁（偏好 > 优先级 > 位次）；消费方无需感知具体后端。
 */
export interface ASRService {
  /** 此刻转写用的模型：模型名或模型文件。消费方按它存转写结果，换了它的同一段音频重新转写 */
  readonly model: string;
  transcribe(input: TranscribeInput): Promise<TranscribeResult>;
}

/** 这条音频的内容（base64）；不是内联数据的报错 */
export function inlineAudio(attachment: MessageAttachment): string {
  const data = /^data:[^,]*;base64,(.+)$/i.exec(attachment.data)?.[1];
  if (!data) throw new Error('语音识别只收内联的音频（base64 的 data URL）');
  return data;
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const asr = defineService<ASRService>('asr');
