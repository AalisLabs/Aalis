// ============================================================
// input-middleware.ts — 挂在 agent:input:before 上的中间件
//
// 每条带附件的输入进一轮之前开始处理（一到就记下时开始的处理在这里命中），描述写进 _attachmentDescriptions。只等语音、视频
// （转写与抽帧的结果要写进正文）。图不在这里等：这一轮交原图时不等描述；要识图模型描述的由 agent 在交给模型之前带上这一轮等
// （这里还不知道这条进哪一轮、那一轮的主模型是哪个）。
// 注意：不修改 message.content；content 拼接由 plugin-message-archive 在归档阶段统一负责，
// 避免双轨制导致的描述重复（这里与 archive 之前都会拼描述 → 出现两遍）。
// ============================================================

import type { HookContextMap, MiddlewareFn } from '@aalis/api-hooks';
import type { MediaServiceImpl } from './service.js';

export function buildInputMiddleware(svc: MediaServiceImpl): MiddlewareFn<HookContextMap['agent:input:before']> {
  return async function mediaInputMiddleware({ message }, next) {
    const attachments = message.attachments ?? [];
    if (attachments.length === 0) return next();
    // 处理出错由媒体服务自己记一条告警，这里接住、照常往下
    const others = svc.othersOf(message).catch(() => {});
    if (attachments.some(a => a.kind === 'audio' || a.kind === 'video')) await others;
    return next();
  };
}
