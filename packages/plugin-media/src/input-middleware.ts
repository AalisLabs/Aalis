// ============================================================
// input-middleware.ts — 挂在 agent:input:before 上的中间件
//
// 每条带附件的输入进一轮之前开始处理（一到就记下时开始的处理在这里命中），描述写进 _attachmentDescriptions。只等语音、视频
// （转写与抽帧的结果要写进正文），agent 停下时不再等。图不在这里等：这一轮交原图时不等描述；要识图模型描述的由 agent 在交给
// 模型之前带上这一轮等（这里还不知道这条进哪一轮、那一轮的主模型是哪个）。
// 注意：不修改 message.content；content 拼接由 plugin-message-archive 在归档阶段统一负责，
// 避免双轨制导致的描述重复。
// ============================================================

import type { HookContextMap, MiddlewareFn } from '@aalis/api-hooks';
import { settleBy } from '@aalis/api-media';
import type { MediaServiceImpl } from './service.js';

export function buildInputMiddleware(svc: MediaServiceImpl): MiddlewareFn<HookContextMap['agent:input:before']> {
  return async function mediaInputMiddleware({ message, signal }, next) {
    const attachments = message.attachments ?? [];
    if (attachments.length === 0) return next();
    // 处理出错由媒体服务自己记一条告警，这里接住、照常往下。agent 停下时不再等、照常往下：这一次处理在本插件的信号下照样
    // 做完、写回这条消息，存档在它落定之后补进聊天记录
    const others = svc.othersOf(message).catch(() => {});
    if (attachments.some(a => a.kind === 'audio' || a.kind === 'video')) await settleBy(others, signal).catch(() => {});
    return next();
  };
}
