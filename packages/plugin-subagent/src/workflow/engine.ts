// ============================================================
// DAG 执行引擎：插值、定义校验与按 deps 分层调度。碰会话的三种节点（tool、send-message、agent）由调用方给的 NodeRunner 执行，
// wait 节点在这里
// ============================================================

import type { Logger } from '@aalis/core';
import { TextError, type TextRef, textOf, toSource, truncateParams } from '@aalis/schema-i18n';
import { MAX_INTERVAL_SECONDS } from '@aalis/util-cron';
import { t } from '../texts.js';
import {
  type AgentNodeSpec,
  isObject,
  type NodeRunInfo,
  type NodeSpec,
  type ToolNodeSpec,
  type WaitNodeSpec,
  type WorkflowDef,
} from './spec.js';

const MAX_OUTPUT_PREVIEW = 1000;
/** 原因最多多少字：文字对象的参数截到它（上游的整段报错可能在参数里），随运行历史落盘 */
const ERROR_MAX = 200;
const DEFAULT_AGENT_TIMEOUT_SEC = 120;

/** 执行碰会话的节点：参数都已插值 */
export interface NodeRunner {
  tool(node: ToolNodeSpec, args: Record<string, unknown>): Promise<string>;
  send(sessionId: string, content: string): Promise<string>;
  /** 回那一轮的回复；送达时调 delivered 交出送进的会话 */
  agent(
    node: AgentNodeSpec,
    request: {
      instruction: string;
      sessionId?: string;
      timeoutMs: number;
      delivered(sessionId: string): void;
    },
  ): Promise<string>;
}

// ─── 模板插值 ────────────────────────────────────────

const TPL_RE = /\{\{\s*(vars|outputs)\.([^{}]+?)\s*\}\}/g;

/** 解析 outputs.foo.bar / outputs.foo[0].x 这类访问路径 */
function getByPath(obj: unknown, path: string): unknown {
  const tokens = path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean);
  let cur: unknown = obj;
  for (const t of tokens) {
    if (cur == null || !Object.hasOwn(cur, t)) return undefined;
    cur = (cur as Record<string, unknown>)[t];
  }
  return cur;
}

/** 把字符串里的 {{vars.X}} / {{outputs.Y}} 替换为实际值（值为 object 时 JSON.stringify） */
function interpolateString(s: string, vars: Record<string, unknown>, outputs: Record<string, unknown>): string {
  return s.replace(TPL_RE, (_, scope, path) => {
    const root = scope === 'vars' ? vars : outputs;
    const v = Object.hasOwn(root, path) ? root[path] : getByPath(root, path);
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  });
}

/** 递归遍历对象，对所有字符串做插值 */
function interpolateValue(v: unknown, vars: Record<string, unknown>, outputs: Record<string, unknown>): unknown {
  if (typeof v === 'string') return interpolateString(v, vars, outputs);
  if (Array.isArray(v)) return v.map(x => interpolateValue(x, vars, outputs));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, vv] of Object.entries(v as Record<string, unknown>)) {
      out[k] = interpolateValue(vv, vars, outputs);
    }
    return out;
  }
  return v;
}

// ─── 拓扑校验 ────────────────────────────────────────

/**
 * 按节点类型校验必填字段（运行期 raw 可能缺字段）；返回原因或 null。wait 的 seconds 与 agent 的 timeoutSeconds 交给 setTimeout，
 * 与触发器的固定间隔同一个上限：超过 2^31-1 毫秒时 Node 按 1 毫秒处理，等待立刻结束、agent 节点立刻超时
 */
function nodeFieldError(node: NodeSpec): TextRef | null {
  const r = node as unknown as Record<string, unknown>;
  const id = String(r.id ?? '?');
  const filled = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;
  const missing = (field: string) => t('missingField', { id, type: node.type, field });
  const tooLong = (field: string, value: unknown) =>
    typeof value === 'number' && value > MAX_INTERVAL_SECONDS
      ? t('secondsTooLong', { id, type: node.type, field, value: String(value), max: MAX_INTERVAL_SECONDS })
      : null;
  if (!filled(node.id)) return missing('id');
  if (node.deps !== undefined && !(Array.isArray(node.deps) && node.deps.every(filled))) return missing('deps');
  if (node.out !== undefined && !filled(node.out)) return missing('out');
  switch (node.type) {
    case 'tool':
      if (node.args !== undefined && !isObject(node.args)) return missing('args');
      return filled(r.tool) ? null : missing('tool');
    case 'send-message':
      if (!filled(r.content)) return missing('content');
      if (!filled(r.sessionId)) return missing('sessionId');
      return null;
    case 'wait':
      if (typeof r.seconds !== 'number' || !Number.isFinite(r.seconds)) return t('missingSeconds', { id });
      return tooLong('seconds', r.seconds);
    case 'agent':
      if (node.timeoutSeconds !== undefined && !Number.isFinite(node.timeoutSeconds)) return missing('timeoutSeconds');
      if (node.sessionId !== undefined && !filled(node.sessionId)) return missing('sessionId');
      if (node.subagent !== undefined && !filled(node.subagent)) return missing('subagent');
      return filled(r.instruction) ? tooLong('timeoutSeconds', r.timeoutSeconds) : missing('instruction');
    default:
      return t('unknownNodeType', { id, type: String(r.type ?? '?') });
  }
}

function graphOf(def: WorkflowDef) {
  const indeg = new Map<string, number>();
  const fan = new Map<string, string[]>();
  for (const n of def.nodes) {
    indeg.set(n.id, (n.deps ?? []).length);
    fan.set(n.id, []);
  }
  for (const n of def.nodes) {
    for (const d of n.deps ?? []) fan.get(d)!.push(n.id);
  }
  return { indeg, fan };
}

/**
 * 校验定义的节点字段与 deps 合法（必填字段齐全；不引用未知节点；不形成环）；返回原因或 null。原因给人看（工作流页），
 * 也经 workflow_define 交给模型（取原文）
 */
export function validateGraph(def: WorkflowDef): TextRef | null {
  const ids = new Set<string>();
  for (const node of def.nodes) {
    if (!node || typeof node !== 'object') return t('badDefinition');
    ids.add(node.id);
  }
  if (ids.size !== def.nodes.length) return t('duplicateNodeId');
  for (const n of def.nodes) {
    const fieldErr = nodeFieldError(n);
    if (fieldErr) return fieldErr;
    for (const d of n.deps ?? []) {
      if (!ids.has(d)) return t('unknownDep', { id: n.id, dep: d });
      if (d === n.id) return t('selfDep', { id: n.id });
    }
  }
  // Kahn 检测环
  const { indeg, fan } = graphOf(def);
  const q = [...indeg.entries()].filter(([, v]) => v === 0).map(([k]) => k);
  for (const id of q) {
    for (const c of fan.get(id)!) {
      indeg.set(c, indeg.get(c)! - 1);
      if (indeg.get(c) === 0) q.push(c);
    }
  }
  if (q.length < def.nodes.length) return t('dependencyCycle');
  return null;
}

// ─── 节点执行 ────────────────────────────────────────

function execWait(node: WaitNodeSpec, signal: AbortSignal): Promise<string> {
  const ms = Math.max(0, Math.floor(node.seconds * 1000));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve(`waited ${node.seconds}s`);
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(new TextError(t('cancelled')));
    };
    signal.addEventListener('abort', stop, { once: true });
  });
}

type ExecCtx = Required<Pick<RunOptions, 'runner' | 'vars' | 'signal' | 'onProgress'>> & {
  outputs: Record<string, unknown>;
};

function executeNode(node: NodeSpec, info: NodeRunInfo, ec: ExecCtx): Promise<string> {
  const text = (value: string) => interpolateString(value, ec.vars, ec.outputs);
  switch (node.type) {
    case 'tool':
      return ec.runner.tool(node, interpolateValue(node.args ?? {}, ec.vars, ec.outputs) as Record<string, unknown>);
    case 'send-message':
      return ec.runner.send(text(node.sessionId), text(node.content));
    case 'wait':
      return execWait(node, ec.signal);
    case 'agent': {
      const timeoutSec =
        node.timeoutSeconds && node.timeoutSeconds > 0 ? node.timeoutSeconds : DEFAULT_AGENT_TIMEOUT_SEC;
      return ec.runner.agent(node, {
        instruction: text(node.instruction),
        ...(node.sessionId ? { sessionId: text(node.sessionId) } : {}),
        timeoutMs: Math.floor(timeoutSec * 1000),
        delivered: sessionId => {
          info.sessionId = sessionId;
          ec.onProgress(info);
        },
      });
    }
  }
}

/** 接住的报错作原因：文字对象的参数截短，字符串照旧 */
export function errorReason(err: unknown): string | TextRef {
  const error = textOf(err);
  return typeof error === 'string' ? error : truncateParams(error, ERROR_MAX);
}

// ─── DAG 主调度 ────────────────────────────────────────

interface RunOptions {
  def: WorkflowDef;
  runId: string;
  vars: Record<string, unknown>;
  runner: NodeRunner;
  logger: Logger;
  /** 取消信号：中止后不再调度新节点，阻塞中的 wait、agent 节点立即失败；tool 节点收到它，是否提前返回由工具决定 */
  signal: AbortSignal;
  /** 节点开始、送达、跳过与完成回调（持久化进度） */
  onProgress?: (info: NodeRunInfo) => void;
}

/**
 * 按 deps 拓扑分批执行；每一批可并行；失败立即终止后续批次。
 * 返回最终的 WorkflowRun（不含 runId/workflowId/startedAt 等元数据，由 caller 填充）。
 */
export async function runDag(opts: RunOptions): Promise<{
  status: 'success' | 'failed' | 'cancelled';
  nodes: NodeRunInfo[];
  error?: string | TextRef;
}> {
  const { def, vars, runner, logger, runId, signal, onProgress = () => {} } = opts;
  const outputs: Record<string, unknown> = Object.create(null);
  const ec: ExecCtx = { runner, vars, outputs, signal, onProgress };

  const nodeMap = new Map(def.nodes.map(n => [n.id, n]));
  const { indeg, fan } = graphOf(def);

  const nodeRuns = new Map<string, NodeRunInfo>();
  for (const n of def.nodes) nodeRuns.set(n.id, { id: n.id, type: n.type, status: 'pending' });

  let firstError: string | TextRef | null = null;

  async function runOne(id: string): Promise<void> {
    const node = nodeMap.get(id)!;
    const info = nodeRuns.get(id)!;
    if (signal.aborted) {
      info.status = 'skipped';
      onProgress(info);
      return;
    }
    info.status = 'running';
    info.startedAt = Date.now();
    onProgress(info);
    try {
      const result = await executeNode(node, info, ec);
      info.status = 'success';
      info.finishedAt = Date.now();
      info.output = result.length > MAX_OUTPUT_PREVIEW ? `${result.slice(0, MAX_OUTPUT_PREVIEW)}…` : result;
      if (node.out) outputs[node.out] = result;
      logger.debug(`run=${runId} node=${id} ok (${info.finishedAt - info.startedAt}ms)`);
    } catch (err) {
      info.status = 'failed';
      info.finishedAt = Date.now();
      info.error = errorReason(err);
      firstError ??= truncateParams(t('nodeFailed', { id, error: info.error }), ERROR_MAX);
      logger.warn(`run=${runId} node=${id} failed: ${toSource(info.error)}`);
    } finally {
      onProgress(info);
    }
  }

  // 按层调度
  while (true) {
    if (signal.aborted || firstError) break;
    const ready = [...indeg.entries()].filter(([id, d]) => d === 0 && nodeRuns.get(id)!.status === 'pending');
    if (ready.length === 0) break;
    await Promise.all(ready.map(([id]) => runOne(id)));
    if (firstError || signal.aborted) break;
    // 把成功节点的下游 indeg 减一
    for (const [id] of ready) {
      for (const c of fan.get(id)!) indeg.set(c, indeg.get(c)! - 1);
    }
  }

  // 标记未运行的为 skipped
  for (const info of nodeRuns.values()) {
    if (info.status === 'pending') info.status = 'skipped';
  }

  const allNodes = [...nodeRuns.values()];
  if (signal.aborted) return { status: 'cancelled', nodes: allNodes, error: firstError ?? undefined };
  if (firstError) return { status: 'failed', nodes: allNodes, error: firstError };
  return { status: 'success', nodes: allNodes };
}
