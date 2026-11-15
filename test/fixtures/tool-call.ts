import type { ToolCallContext, ToolCallRequest } from '../../packages/api-tools/src/index.js';

/** 调用方的上下文，授权身份可以不写 */
export type RequestDraft = Omit<ToolCallRequest, 'actor'> & Partial<Pick<ToolCallRequest, 'actor'>>;

/**
 * 调用方交给执行器的上下文。没写授权身份的按一条消息的口径补上：授权身份就是物理发言者，没有发言者的是无主体（agent 由
 * api-authority 的 originTurnOf 算）
 */
export function toolRequest(request: RequestDraft): ToolCallRequest {
  return { ...request, actor: request.actor ?? { platform: request.platform ?? '', userId: request.userId ?? '' } };
}

/**
 * 直接调工具的处理函数时交给它的上下文（授权身份同 {@link toolRequest}）：取用判定照执行器在回合之外的做法，直接按 check 判这个
 * 授权身份。要经守卫判的用例走真的工具注册表
 */
export function toolContext(request: RequestDraft): ToolCallContext {
  const full = toolRequest(request);
  return { ...full, approveFor: async check => check(full.actor) };
}
