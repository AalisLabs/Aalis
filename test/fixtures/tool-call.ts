import { runInNewContext } from 'node:vm';
import type { RegisteredTool, ToolCallContext, ToolCallRequest } from '../../packages/api-tools/src/index.js';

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
 * 直接调工具的处理函数时交给它的上下文（授权身份同 {@link toolRequest}）：取用判定只看交来的判定里有没有拒的，有就回第一个拒的，
 * 不判门槛、不出卡。要经守卫判的用例走真的工具注册表
 */
export function toolContext(request: RequestDraft): ToolCallContext {
  return { ...toolRequest(request), approveFor: async take => take.find(judgment => !judgment.ok) ?? { ok: true } };
}

/**
 * 在时限内直接调工具的处理函数，回解析后的结果。处理函数里的同步循环占住事件循环，用例自己的超时打断不了；vm 的时限由另一个
 * 线程计时，能打断，到时抛 ERR_SCRIPT_EXECUTION_TIMEOUT。要带中止信号等的，经 request 给调用方的上下文
 */
export async function callWithin(
  ms: number,
  tool: Pick<RegisteredTool, 'handler'>,
  args: Record<string, unknown>,
  request: RequestDraft = { sessionId: 's' },
): Promise<Record<string, unknown>> {
  const pending = runInNewContext(
    'call()',
    { call: () => tool.handler(args, toolContext(request)) },
    { timeout: ms },
  ) as Promise<unknown>;
  return JSON.parse((await pending) as string);
}
