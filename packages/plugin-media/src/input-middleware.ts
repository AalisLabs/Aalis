// ============================================================
// input-middleware.ts — 挂在 agent:input:before 上的中间件
//
// 每条带附件的输入进一轮之前交给 MediaService.processMessage（一到就记下时开始的识别在这里命中），描述写进
// _attachmentDescriptions。只在下一步用得着识别结果时等它落定：带语音、视频的（转写与抽帧的结果要写进正文），看图方式设成
// 转文字的图（主模型能看图也只读描述）。别的图不在这里等：这一轮的主模型能看图时原图直通，不等描述；不能看图时由 agent 在
// 交给模型之前等（这里还不知道这条进哪一轮、那一轮的主模型是哪个）。
// 注意：不修改 message.content；content 拼接由 plugin-message-archive 在归档阶段统一负责，
// 避免双轨制导致的描述重复（这里与 archive 之前都会拼描述 → 出现两遍）。
// ============================================================

import type { HookContextMap, MiddlewareFn } from '@aalis/api-hooks';
import type { MediaServiceImpl } from './service.js';

export function buildInputMiddleware(svc: MediaServiceImpl): MiddlewareFn<HookContextMap['agent:input:before']> {
  return async function mediaInputMiddleware({ message }, next) {
    const attachments = message.attachments ?? [];
    if (attachments.length === 0) return next();
    // 处理出错由 processMessage 自己记一条告警，这里接住、照常往下
    const processing = svc.processMessage(message).catch(() => {});
    if (attachments.some(a => svc.turnWaits(a.kind))) await processing;
    return next();
  };
}
