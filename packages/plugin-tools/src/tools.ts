import {
  DEFAULT_AUTHORITY,
  type ExecutionGuard,
  type ExecutionGuardContext,
  type Judgment,
  type OperationPolicy,
  thresholdRank,
  UNDECLARED_POLICY,
  type Verdict,
} from '@aalis/api-authority';
import {
  type RegisteredTool,
  type SandboxEscape,
  type ToolCallContext,
  type ToolCallRequest,
  type ToolDefinition,
  type ToolDisplay,
  type ToolExecutionResult,
  type ToolGroupInfo,
  type ToolService,
  type ToolSummary,
  takenBackgroundParams,
  toolFailed,
} from '@aalis/api-tools';
import type { Notice, NoticeHandle } from '@aalis/api-webui';
import type { Logger } from '@aalis/core';
import { TextError, toSource } from '@aalis/schema-i18n';
import { type BackgroundTasks, DEFAULT_YIELD_SECONDS, errorIn, exitCodeOf, inTurn, type Plan } from './background.js';
import { backgroundTaskTools } from './background-tools.js';
import { t } from './texts.js';

/** 工具的权限声明：没写的按 2 级、要确认 */
function policyOf(tool: Pick<RegisteredTool, 'policy'>): OperationPolicy {
  return tool.policy ?? UNDECLARED_POLICY;
}

/** 按声明可能要人批：门槛高于默认等级，或声明了确认 */
function mayAsk(policy: OperationPolicy): boolean {
  return policy.confirm || thresholdRank(policy.level) > DEFAULT_AUTHORITY;
}

/** 申请写在调用里的保留参数：要人批的调用在这里写原因，起命令的工具另写出沙箱的申请。工具自己的参数表里不能有它 */
const APPROVAL_PARAM = '_approval';
/** 申请参数的写法：格式不对时原样报给模型 */
const APPROVAL_USAGE = `${APPROVAL_PARAM} 的写法："${APPROVAL_PARAM}": {"reason": "<为什么要这样做>"}`;
/** 起命令的工具的申请参数的写法 */
const SANDBOXED_USAGE = `${APPROVAL_USAGE}；命令要出沙箱时另写 "request": {"host": true} 或 {"read": ["<路径>"], "write": ["<路径>"], "network": true}（写要的几项）`;
/** 给按声明可能要人批的工具（{@link mayAsk}）补上的申请参数 */
const APPROVAL_SCHEMA = {
  type: 'object',
  description: '这次调用要人批准时写：reason 写为什么要这样做，会写在审批卡上。不用批准的调用不写',
  properties: { reason: { type: 'string' } },
  required: ['reason'],
  additionalProperties: false,
};
/** 起命令的工具（声明了 sandboxed）的申请参数：另有出沙箱的申请 request */
const SANDBOXED_APPROVAL_SCHEMA = {
  ...APPROVAL_SCHEMA,
  properties: {
    ...APPROVAL_SCHEMA.properties,
    request: {
      type: 'object',
      description:
        '命令确实要读写沙箱外的路径、联网或在本机执行时写（沙箱里被拒会报 Operation not permitted 等），只管这一条命令、要 owner 批：host 为在本机执行；read、write 为要读、要写的路径（绝对路径，或相对当前目录的路径）；network 为联网。只写要的几项，不用出沙箱的不写',
      properties: {
        host: { type: 'boolean' },
        read: { type: 'array', items: { type: 'string' } },
        write: { type: 'array', items: { type: 'string' } },
        network: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
};

/** 调用里写的申请：原因与出沙箱的申请 */
interface Approval {
  readonly reason?: string;
  readonly request?: SandboxEscape;
}

/** 登记项：工具、发给模型的声明（可转后台的补上两项参数）与让出时限（秒，可转后台的才有） */
interface Entry {
  tool: RegisteredTool;
  definition: ToolDefinition;
  yieldSeconds?: number;
  /** 撤回登记时 abort：还在过守卫的调用随之撤掉审批，批下来也不交给它的处理函数 */
  withdrawn: AbortController;
}

/** 表里的一行：名字、登记方的位次与登记的内容 */
interface Row<T> {
  name: string;
  seat: string;
  value: T;
}

/**
 * 按登记方的位次排的登记表：先比位次的码元序（宿主的根是空串，排最前；插件是它的实例 id），同一位次按登记先后。
 * 不看登记发生的时刻：插件重启、换提供者整批重挂之后各条落回原来的位置。同名的几条都留着，排在前面的那条生效，
 * 它撤回后下一条顶上；同一位次里旧的那条还在时又登记同名的，新的一条排到它前面（生效的换成新的）。经绑定接口再登记
 * 同名的走不到这里：旧的那条先撤回，新的一条按登记先后排在这个登记方那一段的末尾
 */
class SeatTable<T> {
  readonly #rows: Row<T>[] = [];

  /** 登记一条；交回登记之前这个名字生效的那一条（有的话即重名，供调用方告警）与撤回（已撤过时返回 false） */
  add(name: string, seat: string, value: T): { rival?: T; off: () => boolean } {
    const rival = this.get(name);
    const row: Row<T> = { name, seat, value };
    let at = this.#rows.findIndex(other => other.name === name && other.seat === seat);
    if (at < 0) for (at = this.#rows.length; at > 0 && this.#rows[at - 1].seat > seat; ) at--;
    this.#rows.splice(at, 0, row);
    return {
      rival,
      off: () => {
        const index = this.#rows.indexOf(row);
        if (index >= 0) this.#rows.splice(index, 1);
        return index >= 0;
      },
    };
  }

  /** 这个名字生效的那一条 */
  get(name: string): T | undefined {
    return this.#rows.find(row => row.name === name)?.value;
  }

  /** 各个名字生效的那一条，按表里的次序 */
  values(): T[] {
    const first = new Map<string, T>();
    for (const row of this.#rows) if (!first.has(row.name)) first.set(row.name, row.value);
    return [...first.values()];
  }
}

/**
 * 工具注册表 —— 管理 AI 可调用工具的注册、查询、执行
 *
 * 由 @aalis/plugin-tools 创建并发布为服务 'tools'，
 * 消费方声明 @aalis/api-tools 的 `tools` 描述符，经绑定接口注册与查询。
 *
 * 与 plugin-commands/CommandRegistry 同属"中心 Registry 模式"：
 * - 一张按登记方位次排的登记表（见 SeatTable），重名时位次靠前的那条生效并告警；另加四个自带的后台任务工具：
 *   它们的名字保留，同名登记被拒并告警
 * - register() 返回退订，退订按条目身份，由绑定门面在激活撤回时调用
 * - 通过 setExecutionGuard() 注入统一权限/安全检查钩子：处理函数之前过；声明了 scoped 的在处理函数交取用判定（approveFor）时过
 *
 * 声明了 background 的工具由执行器转后台（见 background.ts）；四个后台任务工具只在可见的工具里有可转后台的时才可见。
 */
export class ToolRegistry implements ToolService {
  private readonly tools = new SeatTable<Entry>();
  private readonly taskTools: Map<string, Entry>;
  private readonly _groups = new SeatTable<ToolGroupInfo>();
  private logger: Logger;
  private readonly tasks: BackgroundTasks;
  private _guard?: ExecutionGuard;

  constructor(
    logger: Logger,
    tasks: BackgroundTasks,
    /** 这个会话启用的工具分组：插件按会话读「工具分组」 */
    readonly sessionGroups: (sessionId: string, platform?: string) => string[],
    /** 发一条「需要处理」的提示：参数表里有保留参数、登记没生效的工具 */
    private readonly notify: (notice: Notice) => NoticeHandle,
  ) {
    this.logger = logger.child('tools');
    this.tasks = tasks;
    this.taskTools = new Map(
      backgroundTaskTools(this.tasks).map(tool => [
        tool.definition.function.name,
        {
          tool: { ...tool, pluginName: '@aalis/plugin-tools' },
          ...this.declare(tool),
          withdrawn: new AbortController(),
        },
      ]),
    );
  }

  // ---- 注册 / 注销 ----

  register(tool: Omit<RegisteredTool, 'pluginName'>, contextId: string, seat: string): () => void {
    const name = tool.definition.function.name;
    if (this.taskTools.has(name)) {
      this.logger.warn(`工具名 "${name}" 留给后台任务工具，${contextId} 的这个登记已忽略`);
      return () => {};
    }
    // 申请参数是执行器的：调用里的这一项一律取走，工具自己的同名参数永远收不到，登记不生效。提示随这个登记撤回而撤
    if (APPROVAL_PARAM in tool.definition.function.parameters.properties) {
      this.logger.warn(`工具 "${name}" 的参数表里有保留参数 ${APPROVAL_PARAM}，${contextId} 的这个登记没有生效`);
      const notice = this.notify({
        id: `reserved-param:${contextId}:${name}`,
        level: 'error',
        title: t('reservedParamTitle', { name }),
        detail: t('reservedParamDetail', { name, plugin: contextId, param: APPROVAL_PARAM }),
      });
      return () => notice.clear();
    }
    const entry: Entry = {
      tool: { ...tool, pluginName: contextId },
      ...this.declare(tool),
      withdrawn: new AbortController(),
    };
    const { rival, off } = this.tools.add(name, seat, entry);
    if (rival) {
      const winner = this.tools.get(name) as Entry;
      const loser = winner === entry ? rival : entry;
      this.logger.warn(
        `工具 "${name}" 重名：${winner.tool.pluginName} 的那条生效，${loser.tool.pluginName} 的那条被压住，生效的撤回后顶上`,
      );
    }
    this.logger.debug(`注册工具: ${name} (来自 ${contextId})`);
    // 这个登记在跑的调用随撤回一并中止（所属插件停用），不论它此刻是不是生效的那条；还在过守卫的（可转后台与否）不再执行。
    // 中止原因写明撤回登记：普通调用的处理函数按它抛出时，回执就是这句话
    return () => {
      entry.withdrawn.abort(new TextError(t('withdrawn', { name })));
      this.tasks.withdraw(entry, name);
      if (off()) this.logger.debug(`注销工具: ${name}`);
    };
  }

  /**
   * 发给模型的声明与让出时限：按声明可能要人批的补上申请参数；声明了 background、参数表里没有
   * 同名项的补上两项参数，有同名项的当作没声明
   */
  private declare(
    tool: Pick<RegisteredTool, 'definition' | 'policy' | 'background' | 'sandboxed'>,
  ): Omit<Entry, 'tool' | 'withdrawn'> {
    const fn = tool.definition.function;
    const added: Record<string, unknown> = tool.sandboxed
      ? { [APPROVAL_PARAM]: SANDBOXED_APPROVAL_SCHEMA }
      : mayAsk(policyOf(tool))
        ? { [APPROVAL_PARAM]: APPROVAL_SCHEMA }
        : {};
    let yieldSeconds: number | undefined;
    const taken = tool.background ? takenBackgroundParams(fn.parameters) : [];
    if (taken.length > 0) this.logger.warn(`工具 "${fn.name}" 的参数表里已有 ${taken.join('、')}，当作不可转后台`);
    else if (tool.background) {
      yieldSeconds = tool.background.yieldSeconds ?? DEFAULT_YIELD_SECONDS;
      const max = this.tasks.limits.maxWaitSeconds;
      added.runInBackground = {
        type: 'boolean',
        description:
          '立即转到后台：先回给你任务 id，不等结果，结束时会通知你。明知要很久的（构建、下载、长驻进程）用它',
      };
      added.waitSeconds = {
        type: 'number',
        description: `前台最多等多少秒，到时还没结束就转到后台（默认 ${Math.min(yieldSeconds, max)}，最多 ${max}）`,
      };
    }
    if (Object.keys(added).length === 0) return { definition: tool.definition };
    const properties = { ...fn.parameters.properties, ...added };
    return {
      ...(yieldSeconds !== undefined && { yieldSeconds }),
      definition: { ...tool.definition, function: { ...fn, parameters: { ...fn.parameters, properties } } },
    };
  }

  // ---- 查询 ----

  getDefinitions(filter?: { groups?: string[] }): ToolDefinition[] {
    return this.filtered(filter).map(e => e.definition);
  }

  getSummaries(filter?: { groups?: string[] }): ToolSummary[] {
    return this.filtered(filter).map(({ tool: t }) => ({
      name: t.definition.function.name,
      description: t.definition.function.description,
      groups: t.groups,
      direct: t.direct,
    }));
  }

  /**
   * 某工具是否对「这组已启用分组」可见。列举面与执行面共用同一判据。
   *
   * 无分组的通用工具恒可见；`'*'` 放开全部分组。
   */
  private groupAllowed(tool: { groups?: readonly string[] }, groups: readonly string[]): boolean {
    if (!tool.groups?.length) return true;
    if (groups.includes('*')) return true;
    return tool.groups.some(g => groups.includes(g));
  }

  /**
   * 分组过滤：无分组的通用工具恒可见；带分组的只在命中 `groups` 时可见，`'*'` 表示全部分组。
   * 未指定（或为空）即只给通用工具——多人平台上 public 工具的可达性靠这道闸
   * （docs/concepts/security-model.md）；哪一层都没设时给什么见插件入口的 unsetGroups。
   * 可见的工具里有可转后台的，才连同四个后台任务工具
   */
  private filtered(filter?: { groups?: string[] }): Entry[] {
    const visible = this.tools.values().filter(e => this.groupAllowed(e.tool, filter?.groups ?? []));
    return visible.some(e => e.yieldSeconds !== undefined) ? [...visible, ...this.taskTools.values()] : visible;
  }

  /** 后台任务工具：执行面与列举面同一判据；调用方没给 enabledGroups 时不过分组闸，有可转后台的工具即可用 */
  private taskTool(name: string, groups: readonly string[] | undefined): Entry | undefined {
    const entry = this.taskTools.get(name);
    if (!entry) return undefined;
    const available = this.tools
      .values()
      .some(e => e.yieldSeconds !== undefined && (!groups || this.groupAllowed(e.tool, groups)));
    return available ? entry : undefined;
  }

  getAll(): Array<{
    name: string;
    description: string;
    pluginName: string;
    policy: OperationPolicy;
    groups?: string[];
    display?: ToolDisplay;
    lookup?: true;
  }> {
    return this.filtered({ groups: ['*'] }).map(({ tool: t }) => ({
      name: t.definition.function.name,
      description: t.definition.function.description,
      pluginName: t.pluginName,
      policy: policyOf(t),
      groups: t.groups,
      display: t.display,
      lookup: t.lookup,
    }));
  }

  registerGroup(group: Omit<ToolGroupInfo, 'pluginName'>, contextId: string, seat: string): () => void {
    const { off } = this._groups.add(group.name, seat, { ...group, pluginName: contextId });
    this.logger.debug(`注册工具分组: ${group.name} (来自 ${contextId})`);
    return () => {
      if (off()) this.logger.debug(`注销工具分组: ${group.name}`);
    };
  }

  getGroups(): ToolGroupInfo[] {
    return this._groups.values();
  }

  // ---- 执行 ----

  setExecutionGuard(guard: ExecutionGuard | undefined): void {
    this._guard = guard;
  }

  /** 工具名未命中时，按下划线分词的 token 交集 + 子串关系给出近似建议（最多 3 个）。 */
  private suggestToolNames(query: string, enabledGroups?: readonly string[]): string[] {
    const q = query.toLowerCase();
    const qTokens = new Set(q.split(/[_\s-]+/).filter(Boolean));
    const scored: Array<{ name: string; score: number }> = [];
    for (const { tool } of this.tools.values()) {
      const name = tool.definition.function.name;
      // 不把本会话未暴露分组的工具名建议回模型：那等于替它把闸外的名字念一遍
      if (enabledGroups && !this.groupAllowed(tool, enabledGroups)) continue;
      const n = name.toLowerCase();
      let score = 0;
      if (n.includes(q) || q.includes(n)) score += 2;
      for (const t of n.split(/[_\s-]+/)) if (t && qTokens.has(t)) score += 1;
      if (score > 0) scored.push({ name, score });
    }
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(s => s.name);
  }

  async execute(
    toolName: string,
    args: Record<string, unknown>,
    callCtx: ToolCallRequest,
  ): Promise<ToolExecutionResult> {
    const entry = this.tools.get(toolName) ?? this.taskTool(toolName, callCtx.enabledGroups);
    if (!entry) {
      // LLM 常臆造工具名（如把 send_attachment 叫成 send_image）。给出近似名建议，
      // 让模型本轮直接纠正调用，而不是再花一轮 search_tools 找正确名字。
      const suggestions = this.suggestToolNames(toolName, callCtx.enabledGroups);
      const hint = suggestions.length > 0 ? `，你是否想用：${suggestions.join(' / ')}` : '';
      return failure(`工具 "${toolName}" 未找到${hint}`);
    }
    const { tool } = entry;

    // 分组闸：此前只在列举面（filtered）生效，execute 按名直调完全不校验。被提示注入的
    // 模型可以叫出一个本回合没下发给它的名字（安全模型把 LLM 输出列为不可信），于是
    // onebot 群会话里未暴露分组的工具照样被执行——而「不在 enabledGroups 里故不可达」
    // 正是 http_request 等 public 破坏性工具在多人平台上的前提判据。
    // 只在调用方显式给出 enabledGroups 时生效：mcp-server 与编排的 tool 节点不传该字段，
    // 各自另有暴露面控制，行为不变。
    if (callCtx.enabledGroups && !this.groupAllowed(tool, callCtx.enabledGroups)) {
      // 与「未找到」同形：不向闸外的调用者确认该工具存在
      return failure(`工具 "${toolName}" 未找到`);
    }

    // 申请参数先取出：任何工具都取（owner 调高了门槛的工具，模型照拒绝里的写法写了也收得到）；原因交给守卫，不交给处理函数，
    // 不进审批卡的事实
    const taken = takeApproval(args, tool.sandboxed === true);
    if (typeof taken === 'string') return failure(taken);
    const { args: callArgs, approval } = taken;
    // 出沙箱的申请交给处理函数
    const escaping = approval.request && { escape: approval.request };

    // 可转后台的工具：执行器的两项参数先取出，再做参数校验、过守卫、交给工具（审批事实里没有它们）
    let toolArgs = callArgs;
    let plan: Plan | undefined;
    if (entry.yieldSeconds !== undefined) {
      const taken = takeFlags(callArgs);
      if (typeof taken === 'string') return failure(taken);
      if (taken.runInBackground && !inTurn(callCtx)) {
        return failure('不在对话回合里的调用不能转后台：没有可以通知的对话');
      }
      toolArgs = taken.args;
      plan = {
        waitSeconds: Math.min(taken.waitSeconds ?? entry.yieldSeconds, this.tasks.limits.maxWaitSeconds),
        immediate: taken.runInBackground,
      };
    }

    // 参数 schema 校验：检测缺失必填项 / 多余未知键（LLM 写错参数名时给出明确提示）
    const schemaError = validateToolArgs(toolName, tool.definition, toolArgs);
    if (schemaError) {
      this.logger.warn(`工具 ${toolName} 参数校验失败: ${schemaError}`);
      return failure(schemaError);
    }

    // 同一会话里在跑的可转后台调用满了时，在过守卫之前就拒绝（不为执行不了的调用发审批）
    const call = plan && this.tasks.admit(callCtx, entry, plan);
    if (typeof call === 'string') return { content: call };
    // 占到的位置没交给 run 的（守卫拒绝或抛错、已中止）一律让出
    let handedOver = false;
    try {
      // 守卫收到的信号连着这条登记与这次调用：等审批期间工具撤回登记（所属插件停用、重启），或可转后台的调用被中止（会话删除、
      // plugin-tools 停用）时，未决的审批随之撤销
      const withdrawn = entry.withdrawn.signal;
      const signal = callCtx.signal ? AbortSignal.any([callCtx.signal, withdrawn]) : withdrawn;
      const guarded = call ? AbortSignal.any([signal, call.controller.signal]) : signal;
      // 声明了 scoped 的在处理函数交判定时过守卫（approveFor）
      if (!tool.scoped) {
        const verdict = await this.guard(tool, toolArgs, { ...callCtx, signal: guarded }, approval);
        // 撤回与中止先认，守卫因此撤掉审批的拒绝不算这次调用的结局：撤回的登记的处理函数是旧实例的闭包，可转后台与否都不再交给
        // 它；同名的新登记也不接手，审批按的是这个登记的声明
        if (withdrawn.aborted || call?.controller.signal.aborted) return failure('调用已中止，未执行');
        if (!verdict.ok) return failure(toSource(verdict.reason));
      }

      if (thresholdRank(policyOf(tool).level) > DEFAULT_AUTHORITY) {
        this.logger.info(
          `受限工具执行: ${toolName} session=${callCtx.sessionId} platform=${callCtx.platform ?? 'unknown'} args=${JSON.stringify(toolArgs)}`,
        );
      }
      if (!call) {
        // 处理函数与取用判定收到的信号与守卫的同一份：这条登记撤回时在跑的普通调用随之中止
        const running: ToolCallRequest = { ...callCtx, signal };
        return this.invoke(tool, toolArgs, {
          ...running,
          output: this.tasks.outputFor(callCtx),
          approveFor: judgments => this.guard(tool, toolArgs, running, approval, judgments),
          ...escaping,
        });
      }
      handedOver = true;
      return this.tasks.run(call, {
        tool: toolName,
        args: callArgs,
        ctx: callCtx,
        display: tool.display,
        scoped: tool.scoped === true,
        approve: (ctx, judgments) => this.guard(tool, toolArgs, ctx, approval, judgments),
        invoke: ctx => this.invoke(tool, toolArgs, { ...ctx, ...escaping }),
      });
    } finally {
      if (call && !handedOver) this.tasks.release(call);
    }
  }

  /** 这次调用交给执行守卫的上下文；approval 是调用里写的申请，judgments 是处理函数交的判定 */
  private guardContext(
    tool: RegisteredTool,
    args: Record<string, unknown>,
    callCtx: ToolCallRequest,
    approval: Approval,
    judgments: readonly Judgment[] | undefined,
  ): ExecutionGuardContext {
    return {
      name: tool.definition.function.name,
      type: 'tool',
      policy: policyOf(tool),
      sessionId: callCtx.sessionId,
      platform: callCtx.platform ?? 'unknown',
      userId: callCtx.userId,
      people: callCtx.people,
      toolGroups: tool.groups,
      args,
      turnId: callCtx.turnId,
      callId: callCtx.callId,
      inbound: callCtx.inbound,
      signal: callCtx.signal,
      ...(approval.reason !== undefined && { reason: approval.reason }),
      ...(approval.request && { request: approval.request }),
      ...(judgments && { judgments }),
    };
  }

  /**
   * 过执行守卫：处理函数之前，或声明了 scoped 的处理函数交判定时（带 judgments）；拒绝时回原因（交给模型，取原文）。守卫可能等过一轮
   * 审批：期间回合若已被停下（停止键、禁言、停机等），不替停下的回合执行
   */
  private async guard(
    tool: RegisteredTool,
    args: Record<string, unknown>,
    callCtx: ToolCallRequest,
    approval: Approval,
    judgments?: readonly Judgment[],
  ): Promise<Verdict> {
    const toolName = tool.definition.function.name;
    const aborted: Verdict = { ok: false, reason: '回合已中止，未执行' };
    if (!this._guard) {
      // 判不出来历的拒与权限无关，没有守卫照样拒
      const refused = judgments?.find(judgment => !judgment.ok);
      if (refused) return refused;
      if (mayAsk(policyOf(tool))) {
        // 没有守卫（未装权限插件）时 fail-closed：等同人人都是默认等级、没人能确认。
        // 需要更高等级或需要确认的工具一律拒绝，默认等级可用且无需确认的照常执行。
        const refusal = `工具 "${toolName}" 需要权限校验或确认，但未安装权限插件 @aalis/plugin-authority，已拒绝执行`;
        this.logger.warn(refusal);
        return { ok: false, reason: refusal };
      }
      return callCtx.signal?.aborted ? aborted : { ok: true };
    }
    const verdict = await this._guard(this.guardContext(tool, args, callCtx, approval, judgments));
    if (!verdict.ok) {
      this.logger.warn(`工具 ${toolName} 被执行守卫拦截: ${toSource(verdict.reason)}`);
      return verdict;
    }
    return callCtx.signal?.aborted ? aborted : verdict;
  }

  /**
   * 跑工具：字符串结果归一为统一形态，带图结果只保留非空 images（空数组等于没图）；抛错转成 { error }，不冒泡。结局按 toolFailed
   * 记日志（命令类的退出码按展示种类取），与后台任务的结局、会话服务的工具卡同一个判据：返回带 error 的结果与抛错一样记失败。
   * 调用的信号已中止的（停掉的后台命令、回合中止、会话删除）记中止，与后台任务把停掉的落成 stopped 同一口径：被杀的命令退出码
   * 不为 0，不是执行失败
   */
  private async invoke(
    tool: RegisteredTool,
    args: Record<string, unknown>,
    ctx: ToolCallContext,
  ): Promise<ToolExecutionResult> {
    const toolName = tool.definition.function.name;
    let result: ToolExecutionResult;
    try {
      const returned = await tool.handler(args, ctx);
      if (typeof returned === 'string') result = { content: returned };
      else result = returned.images && returned.images.length > 0 ? returned : { content: returned.content };
    } catch (err) {
      result = failure(err instanceof Error ? err.message : String(err));
    }
    const exitCode = exitCodeOf(tool.display, result.content);
    if (ctx.signal?.aborted) {
      this.logger.debug(`工具 ${toolName} 执行中止`);
    } else if (toolFailed(result.content, exitCode)) {
      this.logger.error(`工具 ${toolName} 执行失败: ${errorIn(result.content) ?? `退出码 ${exitCode}`}`);
    } else {
      this.logger.debug(`工具 ${toolName} 执行成功`);
    }
    return result;
  }
}

const failure = (message: string): ToolExecutionResult => ({ content: JSON.stringify({ error: message }) });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 取出申请参数并核对写法：回剩下的参数与写了的申请（原因去掉首尾空白，空的算没写；出沙箱的申请只有起命令的工具收），写法不对
 * 时回正确写法
 */
function takeApproval(
  args: Record<string, unknown>,
  sandboxed: boolean,
): { args: Record<string, unknown>; approval: Approval } | string {
  const { [APPROVAL_PARAM]: approval, ...rest } = args;
  const usage = sandboxed ? SANDBOXED_USAGE : APPROVAL_USAGE;
  if (approval === undefined) return { args: rest, approval: {} };
  if (!isRecord(approval)) return usage;
  const { reason, request, ...extra } = approval;
  if (Object.keys(extra).length > 0 || (reason !== undefined && typeof reason !== 'string')) return usage;
  if (request !== undefined && !(sandboxed && isEscape(request))) return usage;
  const written = reason?.trim();
  return { args: rest, approval: { ...(written && { reason: written }), ...(request !== undefined && { request }) } };
}

/** 出沙箱的申请写得对：至少一项；host、network 只能是 true；read、write 是不空的路径列表 */
function isEscape(value: unknown): value is SandboxEscape {
  if (!isRecord(value)) return false;
  const { host, read, write, network, ...extra } = value;
  const paths = (list: unknown) =>
    list === undefined ||
    (Array.isArray(list) && list.length > 0 && list.every(path => typeof path === 'string' && path.trim() !== ''));
  return (
    Object.keys(extra).length === 0 &&
    Object.keys(value).length > 0 &&
    (host === undefined || host === true) &&
    (network === undefined || network === true) &&
    paths(read) &&
    paths(write)
  );
}

/** 取出执行器的两项参数并核对类型：回剩下交给工具的参数，类型不对时回错误 */
function takeFlags(
  args: Record<string, unknown>,
): { args: Record<string, unknown>; runInBackground: boolean; waitSeconds?: number } | string {
  const { runInBackground, waitSeconds, ...rest } = args;
  if (runInBackground !== undefined && typeof runInBackground !== 'boolean') return 'runInBackground 要是布尔值';
  if (
    waitSeconds !== undefined &&
    !(typeof waitSeconds === 'number' && Number.isFinite(waitSeconds) && waitSeconds >= 0)
  ) {
    return 'waitSeconds 要是不小于 0 的秒数';
  }
  return {
    args: rest,
    runInBackground: runInBackground === true,
    ...(waitSeconds !== undefined ? { waitSeconds } : {}),
  };
}

/**
 * 轻量工具参数校验：
 * - 检测 required 字段是否缺失
 * - 当 additionalProperties === false 时，检测不在 properties 里的多余键
 *
 * 返回错误字符串（有问题时），或 null（通过）。
 */
function validateToolArgs(toolName: string, definition: ToolDefinition, args: Record<string, unknown>): string | null {
  const params = definition.function.parameters;
  if (!params || typeof params !== 'object') return null;

  const properties = params.properties as Record<string, unknown> | undefined;
  const required = params.required as string[] | undefined;
  const noExtra = params.additionalProperties === false;

  const errors: string[] = [];

  // 必填项缺失
  if (required && properties) {
    for (const key of required) {
      if (!(key in args)) {
        errors.push(`缺少必填参数 "${key}"`);
      }
    }
  }

  // 多余/未知参数（仅在 additionalProperties: false 时）
  if (noExtra && properties) {
    const knownKeys = Object.keys(properties);
    const extraKeys = Object.keys(args).filter(k => !knownKeys.includes(k));
    if (extraKeys.length > 0) {
      errors.push(
        `包含未知参数 ${extraKeys.map(k => `"${k}"`).join(', ')}。` +
          `工具 ${toolName} 支持的参数: ${knownKeys.map(k => `"${k}"`).join(', ')}`,
      );
    }
  }

  return errors.length > 0 ? errors.join('；') : null;
}
