// ============================================================
// 工作流的定义与运行记录：工作流 = 触发器 + 节点（deps 连成的有向无环图）。节点按 deps 分层并行执行，任一节点失败整次运行失败；
// 节点写了 out 的，结果存进 outputs，供下游的 {{outputs.<out>}} 插值
// ============================================================

import type { TextRef } from '@aalis/schema-i18n';

export const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export type TriggerSpec =
  | { type: 'cron'; expr: string }
  | { type: 'interval'; seconds: number }
  | { type: 'once'; runAt: string }
  | { type: 'event'; event: string; filter?: Record<string, unknown> }
  | { type: 'manual' };

interface BaseNodeSpec {
  /** 节点 id（在这个工作流里唯一） */
  id: string;
  /** 上游节点的 id；不写即根节点 */
  deps?: string[];
  /** 结果存进 outputs 的键 */
  out?: string;
}

/** 在工作流的锚会话里调一个工具；参数里的字符串插值 */
export interface ToolNodeSpec extends BaseNodeSpec {
  type: 'tool';
  tool: string;
  args?: Record<string, unknown>;
}

/** 给一个已有会话传一句话，不等它的回复；会话 id 与正文插值 */
interface SendMessageNodeSpec extends BaseNodeSpec {
  type: 'send-message';
  sessionId: string;
  content: string;
}

export interface WaitNodeSpec extends BaseNodeSpec {
  type: 'wait';
  seconds: number;
}

/**
 * 把指令交给一个子代理或已有会话、等它那一轮的回复，回复是节点的结果。没写 sessionId 时在工作流的锚会话下建一个节点子代理；
 * 写了时送进那个会话（插值），指向发起这次运行的会话时立即失败
 */
export interface AgentNodeSpec extends BaseNodeSpec {
  type: 'agent';
  /** 指令（插值） */
  instruction: string;
  /** 节点子代理的类型，不写为 general（不插值）；写了 sessionId 时不用 */
  subagent?: string;
  sessionId?: string;
  /** 节点时限，含排队等名额、建会话与等待回复，默认 120 秒 */
  timeoutSeconds?: number;
}

export type NodeSpec = ToolNodeSpec | SendMessageNodeSpec | WaitNodeSpec | AgentNodeSpec;

export interface WorkflowDef {
  /** 工作流 id：新定义文件的文件名 */
  id: string;
  name?: string;
  description?: string;
  /** 默认变量，运行时传的浅合并进来 */
  vars?: Record<string, unknown>;
  trigger: TriggerSpec;
  nodes: NodeSpec[];
  enabled?: boolean;
}

export const NODE_STATUSES = ['pending', 'running', 'success', 'failed', 'skipped', 'interrupted'] as const;

export interface NodeRunInfo {
  id: string;
  type: NodeSpec['type'];
  status: (typeof NODE_STATUSES)[number];
  startedAt?: number;
  finishedAt?: number;
  /** agent 节点送达的会话：节点子代理或写明的会话 */
  sessionId?: string;
  /** 结果（截断后的） */
  output?: string;
  /** 失败或被打断的原因（读法同 {@link WorkflowRun.error}） */
  error?: string | TextRef;
}

/** cancelled 是人取消的（含删掉工作流）与用完预算停下的；interrupted 是应用停止、本插件停用或重载、进程退出打断的 */
export const RUN_STATUSES = ['running', 'success', 'failed', 'cancelled', 'interrupted'] as const;

export interface WorkflowRun {
  runId: string;
  workflowId: string;
  status: (typeof RUN_STATUSES)[number];
  /** 触发来源（cron、interval、event、manual 等） */
  triggerSource: string;
  startedAt: number;
  finishedAt?: number;
  /** 这次运行的变量 */
  vars: Record<string, unknown>;
  nodes: NodeRunInfo[];
  /** 整次运行的错误（首个失败的简要）：可以是文字对象，给人看的按读者语言渲染，交给模型与写日志的取原文；随运行历史落盘 */
  error?: string | TextRef;
}
