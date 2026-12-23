import {
  DEFAULT_AUTHORITY,
  type ExecutionGuard,
  hashedName,
  type Judgment,
  needsAuthority,
  type OperationPolicy,
  thresholdRank,
  UNDECLARED_POLICY,
  type Verdict,
  withinScope,
} from '@aalis/api-authority';
import {
  APPROVAL_PARAM,
  exitCodeOf,
  type RegisteredTool,
  type SandboxEscape,
  type ToolCallContext,
  type ToolCallRequest,
  type ToolDefinition,
  type ToolExecutionResult,
  type ToolGroupInfo,
  type ToolSelection,
  type ToolService,
  type ToolSummary,
  type ToolSwitches,
  takenBackgroundParams,
  toolFailed,
} from '@aalis/api-tools';
import type { Notice, NoticeHandle } from '@aalis/api-webui';
import type { Logger } from '@aalis/core';
import { TextError, toSource } from '@aalis/schema-i18n';
import { truncateChars } from '@aalis/util-text-normalize';
import {
  type BackgroundTasks,
  DEFAULT_YIELD_SECONDS,
  errorIn,
  inTurn,
  isRecord,
  type Plan,
  STOPPING,
  TURN_STOPPED,
  within,
} from './background.js';
import { backgroundTaskTools, OUTPUT_TOOL } from './background-tools.js';
import { t } from './texts.js';

/** 工具的权限声明：没写的只有 owner、要确认 */
function policyOf(tool: Pick<RegisteredTool, 'policy'>): OperationPolicy {
  return tool.policy ?? UNDECLARED_POLICY;
}

/** 「受限工具执行」的日志里参数至多写多少字：画图的标记、写文件的正文可以有几百 KB */
const LOGGED_ARGS_MAX = 2000;

/** 登记时没写分组的工具归进的分组 */
const OTHER_GROUP = 'other';

/**
 * 开关里管这条登记的那一项：有它的 alias 取 alias，否则有原名取原名，都没有为 undefined（按分组）。开关只认自有键：工具名可能与
 * 对象原型上的键同名（如 constructor）
 */
export function switchKey({ tool, alias }: Pick<Entry, 'tool' | 'alias'>, switches: ToolSwitches): string | undefined {
  if (Object.hasOwn(switches, alias)) return alias;
  const name = tool.definition.function.name;
  return Object.hasOwn(switches, name) ? name : undefined;
}

/** 按分组选上没有：没有分组的不按分组，算选上，给不给另看选上的里有没有别的工具（{@link ToolRegistry} 的 chosen） */
export function inGroups(tool: GroupedTool, groups: readonly string[]): boolean {
  return tool.groups.length === 0 || groups.includes('*') || tool.groups.some(group => groups.includes(group));
}

/**
 * 会话的工具分组与开关归成选择用的样子；分组没设时仍没有值，由调用方定。两项是严格字段，坏值原样交来，按最窄的算：分组不是名字的
 * 列表时一组不开；开关里不是 on 的都是 off，整份不是映射时看不出原来关着哪些，一个工具都不开
 */
export function readSelection(groups: unknown, switches: unknown): { groups?: string[]; switches: ToolSwitches } {
  if (!isRecord(switches)) return { groups: [], switches: {} };
  const named = Array.isArray(groups) && groups.every(group => typeof group === 'string');
  return {
    groups: groups === undefined ? undefined : named ? groups : [],
    switches: Object.fromEntries(Object.entries(switches).map(([key, value]) => [key, value === 'on' ? 'on' : 'off'])),
  };
}

/**
 * 一条登记在这份选择里选上没有（见 ToolSelection）：开关里有管它的一项（{@link switchKey}）按那一项，都没有按分组
 */
function isSelected(entry: Pick<Entry, 'tool' | 'alias'>, { groups, switches }: ToolSelection): boolean {
  const key = switchKey(entry, switches);
  return key === undefined ? inGroups(entry.tool, groups) : switches[key] === 'on';
}

/** 申请参数的写法：格式不对时原样报给模型 */
const APPROVAL_USAGE = `${APPROVAL_PARAM} 的写法："${APPROVAL_PARAM}": {"reason": "<为什么要这样做>"}`;
/** 起命令的工具的申请参数的写法 */
const SANDBOXED_USAGE = `${APPROVAL_USAGE}；命令要出沙箱时另写 "request": {"host": true} 或 {"read": ["<路径>"], "write": ["<路径>"], "network": true}（写要的几项）`;
/** 给按此刻的生效声明可能要人批的工具（{@link needsAuthority}）与声明了 touches 的工具（碰的有在范围外的就要人批）补上的申请参数 */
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
        '命令确实要读写沙箱外的路径、联网或在本机执行时写（沙箱里被拒会报 Operation not permitted、Permission denied、Read-only file system 等），只管这一条命令、要 owner 批：host 为在本机执行（连本机自己起的服务与内网也申请它：沙箱里的命令联网也只通公网）；read、write 为要读、要写的路径（绝对路径，或相对当前目录的路径）；network 为联网。只写要的几项，不用出沙箱的不写',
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

/** 调用里写的申请：原因与出沙箱的申请，连同模型写的整份参数（原样，见 ExecutionGuardContext.given） */
interface Approval {
  readonly given: Record<string, unknown>;
  readonly reason?: string;
  readonly request?: SandboxEscape;
}

/** 登记着的工具：分组已定（见 {@link RegisteredTool.groups}），空列表是随别的工具一起给的 */
type GroupedTool = RegisteredTool & { groups: string[] };

/**
 * 登记项：工具、发给模型的声明（原名；可转后台的补上两项参数）、让出时限（秒，可转后台的才有）与只指这一条的写法 alias（source 是
 * 登记方的实例 id，限场所的另接 `\0` 与场所键）
 */
interface Entry {
  tool: GroupedTool;
  definition: ToolDefinition;
  yieldSeconds?: number;
  alias: string;
  /** 撤回登记时 abort：还在过守卫的调用随之撤掉审批，批下来也不交给它的处理函数 */
  withdrawn: AbortController;
  /** 交给了处理函数、还没落定的调用：撤回登记等它们落定 */
  running: Set<Promise<ToolExecutionResult>>;
}

/** 同一回合里还没返回的一次调用：返回时兑现 returned，转到后台的到转的那一刻算返回 */
interface OpenCall {
  readonly parallel: boolean;
  readonly returned: Promise<void>;
}

/** 一条登记此刻露出的样子：露出的名字，与在它可见的范围里用着原名、排在它前面的同名登记（它露出 alias 时有） */
export interface Exposure {
  entry: Entry;
  exposed: string;
  winner?: Entry;
}

/** 表里的一行：名字、排序的三项（只在哪个场所可见、让不让位、登记方的位次）与登记的内容 */
interface Row<T> {
  name: string;
  place?: string;
  yields?: true;
  seat: string;
  value: T;
}

/** 两行的先后：处处可见的在前，再没声明让位的在前，再比登记方位次的码元序（宿主的根是空串，排最前；插件是它的实例 id） */
function rank(a: Omit<Row<unknown>, 'value'>, b: Omit<Row<unknown>, 'value'>): number {
  return (
    Number(a.place !== undefined) - Number(b.place !== undefined) ||
    Number(a.yields === true) - Number(b.yields === true) ||
    (a.seat < b.seat ? -1 : a.seat > b.seat ? 1 : 0)
  );
}

/** row 在按 rank 排好的 rows 里该插的位置：排在 rank 不大于它的各行之后 */
function seatOf<T>(rows: readonly Row<T>[], row: Row<T>): number {
  let at = rows.length;
  while (at > 0 && rank(rows[at - 1], row) > 0) at--;
  return at;
}

/**
 * 按 {@link rank} 排的登记表，三项都相同的按登记先后。不看登记发生的时刻：插件重启、换提供者整批重挂之后各条落回原来的位置。
 * 同名的几条都留着
 */
class SeatTable<T> {
  readonly #rows: Row<T>[] = [];
  /**
   * 名字 → 这个名字的各行，按表里的次序。表按 rank 排好、插入的位置只看 rank，同一条规则插进这个名字的各行里，落在同名的
   * 各行之间的位置与在表里的相同
   */
  readonly #named = new Map<string, Row<T>[]>();

  /** 登记一条；交回撤回（已撤过时返回 false） */
  add(row: Row<T>): () => boolean {
    const named = this.#named.get(row.name) ?? [];
    this.#named.set(row.name, named);
    this.#rows.splice(seatOf(this.#rows, row), 0, row);
    named.splice(seatOf(named, row), 0, row);
    return () => {
      const index = this.#rows.indexOf(row);
      if (index < 0) return false;
      this.#rows.splice(index, 1);
      named.splice(named.indexOf(row), 1);
      if (named.length === 0) this.#named.delete(row.name);
      return true;
    };
  }

  /** 全部的行，按表里的次序 */
  rows(): readonly Row<T>[] {
    return this.#rows;
  }

  /** 这个名字的各行，按表里的次序 */
  named(name: string): readonly Row<T>[] {
    return this.#named.get(name) ?? [];
  }

  /** 各个名字排在最前的那一条，按表里的次序 */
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
 * - 一张按场所、让位与登记方位次排的登记表（见 SeatTable），同名的都留着，每条露出一个名字（见 exposures），被压住的那条露出
 *   名字加 hash、发一条「需要处理」；另加四个自带的后台任务工具：它们的名字保留，同名登记被拒并告警
 * - register() 返回退订，退订按条目身份，由绑定门面在激活撤回时调用
 * - 通过 setExecutionGuard() 注入统一权限/安全检查钩子：处理函数之前过；声明了 touches 的在处理函数交取用判定（approveFor）时过
 *
 * 声明了 background 的工具由执行器转后台（见 background.ts）；四个后台任务工具只在选上的工具里有可转后台的时才可见，取全文的那个在
 * 记忆服务在时选上了别的工具就可见，它们自己也认开关。
 */
export class ToolRegistry implements ToolService {
  private readonly tools = new SeatTable<Entry>();
  private readonly taskTools: Map<string, Entry>;
  private readonly _groups = new SeatTable<ToolGroupInfo>();
  /** 露出 alias 的登记各自的「需要处理」，与发它时用着原名的那一条 */
  private readonly shadowed = new Map<Entry, { winner: Entry; notice: NoticeHandle }>();
  private logger: Logger;
  private readonly tasks: BackgroundTasks;
  /** 回合 id → 这一回合里还没返回的各次调用，按交来的先后；都返回了的不留 */
  private readonly unreturned = new Map<string, Set<OpenCall>>();
  /** 处理函数还没跑完的各次调用交给它的上下文，转到后台的也在：里面再调 execute 的据此认出是自己 */
  private readonly handling = new Set<ToolCallContext>();
  private _guard?: ExecutionGuard;

  constructor(
    logger: Logger,
    tasks: BackgroundTasks,
    /** 这个会话选的工具：插件按会话读「工具分组」与「单个工具的开关」 */
    readonly selectionOf: (sessionId: string, platform?: string) => ToolSelection,
    /** 发一条「需要处理」的提示：参数表里有保留参数、登记没生效的工具，露出 alias 的同名工具 */
    private readonly notify: (notice: Notice) => NoticeHandle,
    /** 会话的场所键（子会话取根会话的）；取不到时为 undefined，限场所的登记在它里面一条都不出现 */
    private readonly placeOf: (sessionId: string) => string | undefined,
    /** 工具或分组的登记有增减：两个工具页重取 */
    private readonly changed: () => void,
    /**
     * 取一个按此刻的覆盖查生效声明的函数（权限服务的 policies：插件的声明叠上 owner 的覆盖，与守卫判门槛与确认的同一种叠法）；
     * 权限服务不在时查到的就是插件的声明。每次取声明取一个
     */
    private readonly policies: () => (capability: string, declared: OperationPolicy, alias: string) => OperationPolicy,
  ) {
    this.logger = logger.child('tools');
    this.tasks = tasks;
    const pluginName = '@aalis/plugin-tools';
    this.taskTools = new Map(
      backgroundTaskTools(this.tasks).map(tool => [
        tool.definition.function.name,
        {
          tool: { ...tool, pluginName, groups: [] },
          ...this.declare(tool),
          alias: hashedName(tool.definition.function.name, pluginName),
          withdrawn: new AbortController(),
          running: new Set(),
        },
      ]),
    );
    this._groups.add({
      name: OTHER_GROUP,
      seat: pluginName,
      value: {
        name: OTHER_GROUP,
        label: t('otherGroup'),
        summary: t('otherGroupSummary'),
        description: '没有归类的工具',
        byDefault: true,
        pluginName,
      },
    });
  }

  // ---- 注册 / 注销 ----

  register(tool: Omit<RegisteredTool, 'pluginName'>, contextId: string, seat: string): () => void | Promise<void> {
    const name = tool.definition.function.name;
    if (this.taskTools.has(name)) {
      this.logger.warn(`工具名「${name}」留给后台任务工具，${contextId} 的这个登记已忽略`);
      return () => {};
    }
    // 申请参数是执行器的：调用里的这一项一律取走，工具自己的同名参数永远收不到，登记不生效。提示随这个登记撤回而撤
    if (APPROVAL_PARAM in tool.definition.function.parameters.properties) {
      this.logger.warn(`工具「${name}」的参数表里有保留参数 ${APPROVAL_PARAM}，${contextId} 的这个登记没有生效`);
      const notice = this.notify({
        id: `reserved-param:${contextId}:${name}`,
        level: 'error',
        title: t('reservedParamTitle', { name }),
        detail: t('reservedParamDetail', { name, plugin: contextId, param: APPROVAL_PARAM }),
      });
      return () => notice.clear();
    }
    const { place, yields } = tool;
    const groups = tool.groups?.length ? tool.groups : tool.lookup ? [] : [OTHER_GROUP];
    const entry: Entry = {
      tool: { ...tool, groups, pluginName: contextId },
      ...this.declare(tool),
      alias: hashedName(name, place === undefined ? contextId : `${contextId}\u0000${place}`),
      withdrawn: new AbortController(),
      running: new Set(),
    };
    // 同名的两条 alias 相同（两个 source 的 hash 撞上）：按这个写法只找得到其中一条（执行先按露出的名字找，再按 alias）
    const twin = this.tools.named(name).find(row => row.value.alias === entry.alias);
    if (twin && (twin.value.tool.pluginName !== contextId || twin.place !== place)) {
      this.logger.warn(
        `工具「${name}」的两条登记写法相同（${entry.alias}）：${twin.value.tool.pluginName} 与 ${contextId}，按这个写法只找得到其中一条`,
      );
    }
    const off = this.tools.add({ name, place, yields, seat, value: entry });
    this.reviewShadows();
    this.changed();
    this.logger.debug(`注册工具: ${name} (来自 ${contextId})`);
    // 这个登记在跑的调用随撤回一并中止（所属插件停用），不论它此刻露出的是原名还是 alias；还在过守卫的（可转后台与否）不再执行。
    // 中止原因写明撤回登记：普通调用的处理函数按它抛出时，回执就是这句话。交回的 Promise 等交给了处理函数的调用落定：所属插件
    // 关闭时先等自己在途的处理函数收尾，再进清理
    return async () => {
      entry.withdrawn.abort(new TextError(t('withdrawn', { name })));
      this.tasks.withdraw(entry, name);
      if (off()) {
        this.reviewShadows();
        this.changed();
        this.logger.debug(`注销工具: ${name}`);
      }
      await Promise.all(entry.running);
    };
  }

  /**
   * 每条登记露出的名字，按工具表的次序：处处可见的在全部处处可见的登记里算，限场所的在处处可见的加同一场所的登记里算（处处可见的
   * 都排在限场所的前面），同名第一条露出原名，其余露出 alias。与会话开了哪些分组无关
   */
  private exposures(): Exposure[] {
    const global = new Map<string, Entry>();
    const byPlace = new Map<string, Map<string, Entry>>();
    return this.tools.rows().map(({ name, place, value: entry }) => {
      let scope = global;
      if (place !== undefined) {
        scope = byPlace.get(place) ?? new Map<string, Entry>();
        byPlace.set(place, scope);
      }
      const winner = global.get(name) ?? scope.get(name);
      if (!winner) scope.set(name, entry);
      return { entry, exposed: winner ? entry.alias : name, ...(winner && { winner }) };
    });
  }

  /**
   * 这个会话看得见的登记：处处可见的与这个会话的场所的；不给会话只有处处可见的。有限场所的登记时才取会话的场所：别的时候用不着
   */
  private visible(sessionId: string | undefined): Exposure[] {
    const all = this.exposures();
    if (!all.some(({ entry }) => entry.tool.place !== undefined)) return all;
    const place = sessionId === undefined ? undefined : this.placeOf(sessionId);
    return all.filter(({ entry }) => entry.tool.place === undefined || entry.tool.place === place);
  }

  /**
   * 「需要处理」跟着露出的名字走：露出 alias 的登记发一条，点名两方的插件与露出的写法，用着原名的那条换了人时重发；回原名或撤回
   * 时清掉。日志在新压住一条时记
   */
  private reviewShadows(): void {
    const now = new Map(this.exposures().flatMap(({ entry, winner }) => (winner ? [[entry, winner] as const] : [])));
    for (const [entry, { notice }] of this.shadowed) {
      if (!now.has(entry)) {
        notice.clear();
        this.shadowed.delete(entry);
      }
    }
    for (const [entry, winner] of now) {
      if (this.shadowed.get(entry)?.winner === winner) continue;
      const { pluginName, place } = entry.tool;
      const name = entry.definition.function.name;
      this.logger.warn(
        `工具「${name}」重名：${winner.tool.pluginName} 的那条用原名，${pluginName} 的那条${place === undefined ? '' : `（只在 ${place}）`}以 ${entry.alias} 露出`,
      );
      const notice = this.notify({
        id: `shadowed:${pluginName}:${name}:${place ?? ''}`,
        level: 'action',
        title: t('shadowedTitle', { name }),
        detail: t('shadowedDetail', {
          name,
          plugin: pluginName,
          winner: winner.tool.pluginName,
          place: place ?? 'none',
          exposed: entry.alias,
        }),
      });
      this.shadowed.set(entry, { winner, notice });
    }
  }

  /**
   * 登记时定下的发给模型的声明与让出时限：起命令的与声明了 touches 的补上申请参数（别的按此刻的生效声明在取声明时补，见
   * definitionOf）；声明了 background、参数表里没有同名项的补上两项参数，有同名项的当作没声明
   */
  private declare(
    tool: Pick<RegisteredTool, 'definition' | 'background' | 'sandboxed' | 'touches'>,
  ): Pick<Entry, 'definition' | 'yieldSeconds'> {
    const fn = tool.definition.function;
    const added: Record<string, unknown> = tool.sandboxed
      ? { [APPROVAL_PARAM]: SANDBOXED_APPROVAL_SCHEMA }
      : tool.touches !== undefined
        ? { [APPROVAL_PARAM]: APPROVAL_SCHEMA }
        : {};
    let yieldSeconds: number | undefined;
    const taken = tool.background ? takenBackgroundParams(fn.parameters) : [];
    if (taken.length > 0) this.logger.warn(`工具「${fn.name}」的参数表里已有 ${taken.join('、')}，当作不可转后台`);
    else if (tool.background) {
      yieldSeconds = tool.background.yieldSeconds ?? DEFAULT_YIELD_SECONDS;
      added.runInBackground = {
        type: 'boolean',
        description:
          '立即转到后台：先回给你任务 id，不等结果，结束时会通知你。明知要很久的（构建、下载、长驻进程）用它',
      };
      added.waitSeconds = {
        type: 'number',
        description: `前台最多等多少秒，到时还没结束就转到后台（默认 ${yieldSeconds}，超过配置的上限按上限算）`,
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

  getDefinitions(filter?: { selection?: ToolSelection; sessionId?: string }): ToolDefinition[] {
    const effective = this.policies();
    return this.filtered(filter).map(exposure => this.definitionOf(exposure, effective));
  }

  /**
   * 发给模型的这一条的声明，名字写露出的。起命令的与声明了 touches 的登记时已补上申请参数；别的按这一条此刻的生效声明（含 owner 的
   * 门槛覆盖与要不要确认）可能要人批（{@link needsAuthority}）时补上，与守卫判要不要人批同一个口径：owner 调高了门槛或改成要确认
   * 的工具，严格模式下（服务商按参数表约束输出）模型也写得出它。每次取声明时现算，不一律补：多出的声明随工具数增长
   */
  private definitionOf(
    { entry: { tool, definition, alias }, exposed }: Exposure,
    effective: ReturnType<typeof this.policies>,
  ): ToolDefinition {
    const fn = definition.function;
    const asks =
      !tool.sandboxed &&
      tool.touches === undefined &&
      needsAuthority(effective(`tool:${fn.name}`, policyOf(tool), `tool:${alias}`));
    if (!asks) return exposed === fn.name ? definition : { ...definition, function: { ...fn, name: exposed } };
    const properties = { ...fn.parameters.properties, [APPROVAL_PARAM]: APPROVAL_SCHEMA };
    return { ...definition, function: { ...fn, name: exposed, parameters: { ...fn.parameters, properties } } };
  }

  getSummaries(filter?: { selection?: ToolSelection; sessionId?: string }): ToolSummary[] {
    return this.filtered(filter).map(({ entry: { tool: t }, exposed }) => ({
      name: exposed,
      description: t.definition.function.description,
      groups: t.groups,
      direct: t.direct,
    }));
  }

  /**
   * 列举面：这个会话看得见的登记里选上的。没给 selection 即只给默认开的分组里的——多人平台上门槛低的工具够不够得着靠这道闸
   * （docs/concepts/security-model.md）；分组哪一层都没设时给什么见插件入口的 unsetGroups
   */
  private filtered(filter?: { selection?: ToolSelection; sessionId?: string }): Exposure[] {
    const selection = filter?.selection ?? { groups: this.defaultGroups().map(group => group.name), switches: {} };
    return this.chosen(this.visible(filter?.sessionId), selection);
  }

  /**
   * 看得见的登记里选上的（{@link isSelected}），按工具表的次序；不给 selection 即全部。选上的里除了只为找工具的没有别的时一条都
   * 不给；有的话末尾另有后台任务工具（见 {@link taskExposures}）里选上的。列举面与执行面共用这一个判据
   */
  private chosen(visible: Exposure[], selection: ToolSelection | undefined): Exposure[] {
    const picked = (list: Exposure[]) => (selection ? list.filter(e => isSelected(e.entry, selection)) : list);
    const own = picked(visible);
    if (own.every(e => e.entry.tool.lookup)) return [];
    return [...own, ...picked(this.taskExposures(own.some(e => e.entry.yieldSeconds !== undefined)))];
  }

  /** 此刻给的后台任务工具，露出原名：有可转后台的工具时四个都给；没有时，全文留得下的话给取全文的那一个 */
  private taskExposures(background: boolean): Exposure[] {
    return [...this.taskTools]
      .filter(([name]) => background || (name === OUTPUT_TOOL && this.tasks.keepsTexts))
      .map(([exposed, entry]) => ({ entry, exposed }));
  }

  /** 全部登记带的后台任务工具，listed 与 aliasesOf 共用这一个判据 */
  private offeredTasks(): Exposure[] {
    return this.taskExposures(this.tools.rows().some(row => row.value.yieldSeconds !== undefined));
  }

  /** 全部登记此刻露出的样子，按工具表的次序，末尾另带后台任务工具（见 {@link taskExposures}）。getAll 与工具页按它列 */
  listed(): Exposure[] {
    return [...this.exposures(), ...this.offeredTasks()];
  }

  /** 与 getAll 同一份：同名的各行按工具表的次序；后台任务工具此刻给的才有 */
  aliasesOf(name: string): string[] {
    if (this.taskTools.has(name)) return this.offeredTasks().flatMap(e => (e.exposed === name ? [e.entry.alias] : []));
    return this.tools.named(name).map(row => row.value.alias);
  }

  getAll(): ReturnType<ToolService['getAll']> {
    return this.listed().map(({ entry: { tool: t, alias, yieldSeconds }, exposed }) => ({
      name: t.definition.function.name,
      alias,
      exposed,
      ...(t.place !== undefined && { place: t.place }),
      description: t.definition.function.description,
      pluginName: t.pluginName,
      policy: policyOf(t),
      groups: t.groups,
      display: t.display,
      lookup: t.lookup,
      touches: t.touches,
      ...(yieldSeconds !== undefined && { background: true as const }),
    }));
  }

  registerGroup(group: Omit<ToolGroupInfo, 'pluginName'>, contextId: string, seat: string): () => void {
    const off = this._groups.add({ name: group.name, seat, value: { ...group, pluginName: contextId } });
    this.changed();
    this.logger.debug(`注册工具分组: ${group.name} (来自 ${contextId})`);
    return () => {
      if (!off()) return;
      this.changed();
      this.logger.debug(`注销工具分组: ${group.name}`);
    };
  }

  getGroups(): ToolGroupInfo[] {
    return this._groups.values();
  }

  /** 默认开的分组（{@link ToolGroupInfo.byDefault}） */
  defaultGroups(): ToolGroupInfo[] {
    return this.getGroups().filter(group => group.byDefault);
  }

  // ---- 执行 ----

  setExecutionGuard(guard: ExecutionGuard | undefined): void {
    this._guard = guard;
  }

  /**
   * 工具名未命中时，按下划线分词的 token 交集 + 子串关系给出近似建议（最多 3 个），只在这次调用够得着的里找：把没选上的名字建议
   * 回去等于替模型把闸外的名字念一遍
   */
  private suggestToolNames(query: string, reachable: Exposure[]): string[] {
    const q = query.toLowerCase();
    const qTokens = new Set(q.split(/[_\s-]+/).filter(Boolean));
    const scored: Array<{ name: string; score: number }> = [];
    for (const { exposed: name } of reachable) {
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
    { onStart, ...callCtx }: ToolCallRequest,
  ): Promise<ToolExecutionResult> {
    // 从进来到记下它没有等待，记下的先后就是交来的先后。这时还找不到的（前面的可能正要建它）按没声明 parallel 的排
    const handed = this.find(toolName, callCtx).entry;
    const parallel = handed?.tool.parallel;
    const { ready, leave } = this.enter(callCtx, typeof parallel === 'function' ? parallel(args) : parallel === true);
    try {
      if (ready) {
        const stopping = this.tasks.signal;
        await within(ready, undefined, callCtx.signal ? AbortSignal.any([callCtx.signal, stopping]) : stopping);
        if (callCtx.signal?.aborted) return failure(TURN_STOPPED);
        if (stopping.aborted) return failure(STOPPING);
      }
      await onStart?.();
      return await this.perform(toolName, args, callCtx, handed);
    } finally {
      leave();
    }
  }

  /**
   * 这次调用够得着的登记，与其中叫这个名字的那一条：按露出的名字找，再按 alias 找（alias 永远指那一条，用着原名的那条也认）。
   *
   * 执行闸：只认选上的，与列举面同一判据。被提示注入的模型可以叫出一个本回合没下发给它的名字（安全模型把 LLM 输出列为不可信）；
   * 门槛低的工具在多人平台上不被够得着，靠的就是「没选上故不可达」，单独关掉的工具也靠它。调用方没给 selection 的不过这道闸：
   * mcp-server 与工作流的 tool 节点各自另有暴露面控制
   */
  private find(toolName: string, callCtx: ToolCallRequest): { reachable: Exposure[]; entry?: Entry } {
    const reachable = this.chosen(this.visible(callCtx.sessionId), callCtx.selection);
    const found = reachable.find(e => e.exposed === toolName) ?? reachable.find(e => e.entry.alias === toolName);
    return { reachable, entry: found?.entry };
  }

  /**
   * 把这次调用排进它的回合（见 {@link RegisteredTool.parallel}），返回时调 leave。ready 是轮到它的时刻：先交来的全部（parallel 的只看
   * 没声明的）都返回了；没有要等的没有。不在回合里的不排；这次调用的处理函数还在跑的，是它在里面再调，等它就是等自己，也不排
   */
  private enter({ turnId, callId }: ToolCallRequest, parallel: boolean): { ready?: Promise<unknown>; leave(): void } {
    const nested = callId !== undefined && [...this.handling].some(ctx => ctx.callId === callId);
    if (turnId === undefined || nested) return { leave() {} };
    const calls = this.unreturned.get(turnId) ?? new Set();
    const ahead = [...calls];
    this.unreturned.set(turnId, calls);
    let markReturned = () => {};
    const returned = new Promise<void>(resolve => {
      markReturned = resolve;
    });
    const call: OpenCall = { parallel, returned };
    calls.add(call);
    const waited = parallel ? ahead.filter(each => !each.parallel) : ahead;
    return {
      ready: waited.length > 0 ? Promise.all(waited.map(each => each.returned)) : undefined,
      leave: () => {
        markReturned();
        calls.delete(call);
        if (calls.size === 0) this.unreturned.delete(turnId);
      },
    };
  }

  /** 轮到的一次调用从找登记做到返回；handed 是交来时找到的登记 */
  private async perform(
    toolName: string,
    args: Record<string, unknown>,
    callCtx: ToolCallRequest,
    handed: Entry | undefined,
  ): Promise<ToolExecutionResult> {
    const { reachable, entry } = this.find(toolName, callCtx);
    if (!entry) {
      // 等着时撤下的写明是撤下的：说未找到，模型会以为没有这个工具
      if (handed?.withdrawn.signal.aborted) return failure(notRun(handed.withdrawn.signal));
      // 没选上的与不存在的同一句「未找到」，不向闸外的调用者确认该工具存在。
      // LLM 常臆造工具名（如把 send_attachment 叫成 send_image）。给出近似名建议，
      // 让模型本轮直接纠正调用，而不是再花一轮 search_tools 找正确名字。
      const suggestions = this.suggestToolNames(toolName, reachable);
      const hint = suggestions.length > 0 ? `，你是否想用：${suggestions.join(' / ')}` : '';
      return failure(`工具「${toolName}」未找到${hint}`);
    }
    const { tool } = entry;

    // 申请参数先取出：任何工具都取（owner 调高了门槛的工具，模型照拒绝里的写法写了也收得到）；原因交给守卫，不交给处理函数，
    // 不进审批卡的事实
    const taken = takeApproval(args, tool.sandboxed === true);
    if (typeof taken === 'string') return failure(taken);
    const { args: callArgs, approval } = taken;
    // 出沙箱的申请交给处理函数；取全文的工具够不着的，不给留全文的口子
    const given = {
      ...(approval.request && { escape: approval.request }),
      ...(!givesOutput(reachable) && { keep: undefined }),
    };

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
        waitSeconds: Math.min(taken.waitSeconds ?? entry.yieldSeconds, this.tasks.limits().maxWaitSeconds),
        immediate: taken.runInBackground,
      };
    }

    // 对着参数表核：缺的、多的、类型不对的当场拒绝，错误文字说清是哪一处，模型照着改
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
      // 声明了 touches 的在处理函数交判定时过守卫（approveFor）
      if (!tool.touches) {
        const verdict = await this.guard(entry, toolArgs, { ...callCtx, signal: guarded }, approval);
        // 撤回与中止先认，守卫因此撤掉审批的拒绝不算这次调用的结局：撤回的登记的处理函数是旧实例的闭包，可转后台与否都不再交给
        // 它；同名的新登记也不接手，审批按的是这个登记的声明
        if (withdrawn.aborted) return failure(notRun(withdrawn));
        if (call?.controller.signal.aborted) return failure('调用已中止，未执行');
        if (!verdict.ok) return failure(toSource(verdict.reason));
      }

      // 受限按此刻的生效声明判（插件的声明叠上 owner 的门槛覆盖），与守卫判门槛同一份
      const name = tool.definition.function.name;
      const effective = this.policies()(`tool:${name}`, policyOf(tool), `tool:${entry.alias}`);
      if (thresholdRank(effective.level) > DEFAULT_AUTHORITY) {
        const written = JSON.stringify(toolArgs);
        const logged = truncateChars(written, LOGGED_ARGS_MAX, `…（共 ${written.length} 字）`);
        this.logger.info(
          `受限工具执行: ${toolName} session=${callCtx.sessionId} platform=${callCtx.platform ?? 'unknown'} args=${logged}`,
        );
      }
      if (!call) {
        // 处理函数与取用判定收到的信号与守卫的同一份：这条登记撤回时在跑的普通调用随之中止
        const running: ToolCallRequest = { ...callCtx, signal };
        return this.invoke(entry, toolArgs, {
          ...running,
          output: this.tasks.outputFor(callCtx),
          approveFor: (judgments, reason) => this.guard(entry, toolArgs, running, approval, judgments, reason),
          ...given,
        });
      }
      handedOver = true;
      return this.tasks.run(call, {
        tool: toolName,
        args: callArgs,
        ctx: callCtx,
        display: tool.display,
        awaitsJudgment: tool.touches !== undefined,
        approve: (ctx, judgments, reason) => this.guard(entry, toolArgs, ctx, approval, judgments, reason),
        invoke: ctx => this.invoke(entry, toolArgs, { ...ctx, ...given }),
      });
    } finally {
      if (call && !handedOver) this.tasks.release(call);
    }
  }

  async keepResult(callCtx: ToolCallRequest, result: string): Promise<string | undefined> {
    const reachable = this.chosen(this.visible(callCtx.sessionId), callCtx.selection);
    return givesOutput(reachable) ? this.tasks.keepResult(callCtx, result) : undefined;
  }

  /**
   * 过执行守卫：处理函数之前，或声明了 touches 的处理函数交判定时（带 judgments）；approval 是调用里写的申请，没写原因的用 fallback
   *（见 ToolCallContext.approveFor）。拒绝时回原因（交给模型，
   * 取原文）。守卫可能等过一轮审批：期间这条登记已撤回，或回合已被停下（停止键、禁言、停机等）的，不再执行
   */
  private async guard(
    entry: Entry,
    args: Record<string, unknown>,
    callCtx: ToolCallRequest,
    { given, reason }: Approval,
    judgments?: readonly Judgment[],
    fallback?: string,
  ): Promise<Verdict> {
    const { tool } = entry;
    const toolName = tool.definition.function.name;
    const withdrawn = entry.withdrawn.signal;
    const aborted = (): Verdict => ({ ok: false, reason: withdrawn.aborted ? notRun(withdrawn) : TURN_STOPPED });
    if (!this._guard) {
      // 判不出来历的拒与权限无关，没有守卫照样拒
      const refused = judgments?.find(judgment => !judgment.ok);
      if (refused) return refused;
      // 没有守卫（未装权限插件）时 fail-closed：等同人人都是默认等级、没人能确认。需要更高等级或需要确认的工具一律拒绝；判定里有
      // 对这一轮的人在范围外的或要问的（越界、碰受保护的路径）也拒，它们一律要人批。默认等级可用、无需确认、碰的都在范围内的照常执行
      const unapproved = judgments?.some(
        judgment => judgment.ok && (!withinScope(callCtx.people, judgment) || judgment.ask !== undefined),
      );
      if (needsAuthority(policyOf(tool)) || unapproved) {
        const refusal = `工具「${toolName}」需要权限校验或确认，但未安装权限插件 @aalis/plugin-authority，已拒绝执行`;
        this.logger.warn(refusal);
        return { ok: false, reason: refusal };
      }
      return callCtx.signal?.aborted ? aborted() : { ok: true };
    }
    const verdict = await this._guard({
      name: toolName,
      alias: entry.alias,
      type: 'tool',
      policy: policyOf(tool),
      sessionId: callCtx.sessionId,
      platform: callCtx.platform ?? 'unknown',
      people: callCtx.people,
      toolGroups: tool.groups,
      args,
      turnId: callCtx.turnId,
      callId: callCtx.callId,
      inbound: callCtx.inbound,
      signal: callCtx.signal,
      reason: reason ?? fallback,
      given,
      ...(judgments && { judgments }),
    });
    // 撤回先认：守卫因此撤掉审批的拒绝不算这次调用的结局
    if (withdrawn.aborted) return aborted();
    if (!verdict.ok) {
      this.logger.warn(`工具 ${toolName} 被执行守卫拦截: ${toSource(verdict.reason)}`);
      return verdict;
    }
    return callCtx.signal?.aborted ? aborted() : verdict;
  }

  /** 交给这条登记的处理函数跑（见 handle），记进它在跑的调用与在跑的上下文、落定时移出：撤回登记等它们落定 */
  private invoke(entry: Entry, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolExecutionResult> {
    this.handling.add(ctx);
    const call = this.handle(entry.tool, args, ctx);
    entry.running.add(call);
    void call.then(() => {
      entry.running.delete(call);
      this.handling.delete(ctx);
    });
    return call;
  }

  /**
   * 跑工具：字符串结果归一为统一形态，带图结果只保留非空 images（空数组等于没图）；抛错转成 { error }，不冒泡。结局按 toolFailed
   * 记日志（命令类的退出码按展示种类取），与后台任务的结局、会话服务的工具卡同一个判据：返回带 error 的结果与抛错一样记失败。
   * 失败记 warn：失败的结果交回模型处理，被拒的审批、退出码不为 0 的命令、写错的参数都走这里。
   * 调用的信号已中止的（停掉的后台命令、回合中止、会话删除）记中止，与后台任务把停掉的落成 stopped 同一口径：被杀的命令退出码
   * 不为 0，不是执行失败
   */
  private async handle(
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
      this.logger.warn(`工具 ${toolName} 执行失败: ${errorIn(result.content) ?? `退出码 ${exitCode}`}`);
    } else {
      this.logger.debug(`工具 ${toolName} 执行成功`);
    }
    return result;
  }
}

/** 取全文的工具够得着：单独关掉了它的会话，不留全文、不说怎么取 */
const givesOutput = (reachable: Exposure[]) => reachable.some(({ exposed }) => exposed === OUTPUT_TOOL);

const failure = (message: string): ToolExecutionResult => ({ content: JSON.stringify({ error: message }) });

/** 还没交给处理函数、登记就撤回了的调用回给模型的话；中止原因写着是哪个工具 */
const notRun = (withdrawn: AbortSignal): string =>
  `${(withdrawn.reason as Error).message}（所属插件停用或重载），未执行`;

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
  if (approval === undefined) return { args: rest, approval: { given: args } };
  if (!isRecord(approval)) return usage;
  const { reason, request, ...extra } = approval;
  if (Object.keys(extra).length > 0 || (reason !== undefined && typeof reason !== 'string')) return usage;
  if (request !== undefined && !(sandboxed && isEscape(request))) return usage;
  const written = reason?.trim();
  return {
    args: rest,
    approval: { given: args, ...(written && { reason: written }), ...(request !== undefined && { request }) },
  };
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

/** JSON Schema 的类型词各收什么值 */
const TYPES: ReadonlyMap<unknown, (value: unknown) => boolean> = new Map([
  ['string', value => typeof value === 'string'],
  ['number', value => typeof value === 'number'],
  ['integer', Number.isInteger],
  ['boolean', value => typeof value === 'boolean'],
  ['object', isRecord],
  ['array', Array.isArray],
  ['null', value => value === null],
]);

/**
 * 一个值与它的写法的出入。只认 type、enum、items、properties 与 required：properties 与 required 只管对象，items 只管数组，
 * 数组只报第一个合不上的元素。写法认不出的（不认识的类型词、按位次写的 items、有对象的 enum）不核
 */
function mismatches(schema: unknown, value: unknown, at: string): string[] {
  if (!isRecord(schema)) return [];
  const hint = value === null ? '；不用的可选参数不要写' : '';
  const words = [schema.type].flat();
  if (!words.some(word => TYPES.get(word)?.(value) ?? true)) return [`参数「${at}」要是 ${words.join(' 或 ')}${hint}`];
  const options: unknown = schema.enum;
  if (Array.isArray(options) && !options.some(option => option === value || (option && typeof option === 'object'))) {
    return [`参数「${at}」只能是 ${options.map(option => JSON.stringify(option)).join('、')}${hint}`];
  }
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const found = mismatches(schema.items, item, `${at}[${i}]`);
      if (found.length > 0) return found;
    }
  }
  if (!isRecord(value)) return [];
  const { properties, required } = schema;
  const nameOf = (key: string) => (at ? `${at}.${key}` : key);
  // 值是 undefined 的当没写
  const given = new Map(Object.entries(value).filter(([, item]) => item !== undefined));
  const missing = Array.isArray(required) ? required.filter(key => !given.has(key)) : [];
  return [
    ...missing.map(key => `缺少必填参数「${nameOf(key)}」`),
    ...(isRecord(properties) ? Object.entries(properties) : []).flatMap(([key, item]) =>
      given.has(key) ? mismatches(item, given.get(key), nameOf(key)) : [],
    ),
  ];
}

/** 参数合不合参数表（见 {@link mismatches}），另在 additionalProperties 是 false 时查多出来的键；合得上时是 null */
function validateToolArgs(toolName: string, definition: ToolDefinition, args: Record<string, unknown>): string | null {
  const { parameters } = definition.function;
  const errors = mismatches(parameters, args, '');

  if (parameters.additionalProperties === false) {
    // 登记时已确认参数表带 properties（见 register 里保留参数的检查）
    const knownKeys = Object.keys(parameters.properties);
    const extraKeys = Object.keys(args).filter(k => !knownKeys.includes(k));
    if (extraKeys.length > 0) {
      errors.push(
        `包含未知参数${extraKeys.map(k => `「${k}」`).join('、')}。` +
          `工具 ${toolName} 支持的参数：${knownKeys.map(k => `「${k}」`).join('、')}`,
      );
    }
  }

  return errors.length > 0 ? errors.join('；') : null;
}
