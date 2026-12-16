// ===== 指令服务接口与契约类型（v2 — 链式 builder） =====
//
// 本包提供斜杠指令系统的全部"非实现"契约。
//
// 核心理念：
// - 单一 Command 类型，命令层级用 name 的点路径表达（'memory.clear.all'）
// - Builder API：commands.command(name).option().action()（`commands` 为本包导出的服务描述符，经 uses 声明）
// - inline DSL 声明位置参数：'memory.set <key:string> [value:text]'
// - 位置参数作为 handler 形参传入：(argv, key, value) => ...

import type { ExecutionGuard, OperationPolicy, TurnPeople } from '@aalis/api-authority';
import { defineService } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';

// ===== handler 接口 =====

/** Handler 收到的会话/选项视图（不含原始 args，位置参数走形参） */
export interface CommandArgv {
  session: {
    sessionId: string;
    /** 会话的平台（指令所在的那条消息的平台），回话按它 */
    platform: string;
    /** 物理发言者（注入的指令没有） */
    userId?: string;
    /**
     * 这条指令那一轮的人：人亲手敲的是发言者，注入的是建立它那一轮的人；按人判的（是不是 owner、查谁的等级）读它，要一个具体的人
     * 的（查自己）经 schema-message 的 onePerson 取
     */
    people: TurnPeople;
    /** 平台类型名（透传自 IncomingMessage.sessionType） */
    sessionType?: string;
    /** 原始输入文本（含前缀） */
    raw: string;
    /**
     * 向发出者本人当面问一句：question 之后由指令服务接上怎么回与时限，回 y 为确认（true），回别的、时限内不回为取消。
     * 人亲手敲的指令才有，注入的与直接调 execute 的没有；处理函数执行到一半才知道要问的事（如判定要问的项）用它问
     */
    confirm?(question: string | TextRef): Promise<boolean>;
  };
  options: Record<string, unknown>;
}

/**
 * 处理函数交回它：这条指令所在的入站消息以 continueWith 为正文接着往下走（触发判定、流量控制、交给 agent），这一轮的人、发言者、
 * 来源与平台不变；指令那一截同别的指令一样不记进聊天记录，记下、交给她的是这段话。指令服务不回话。真人敲的（不带 source）预设
 * triggerType 为 immediate：这个人敲了指令、要她答，按点名她算（触发判定见 @aalis/api-trigger）；注入的保持注入方自带的触发类型。
 * 只对声明了 immediate 的指令生效：排队的指令执行前已在会话的先后里定了位置，交回它时不往下走，记一条错误。直接调 execute 的没有
 * 可接着走的消息，回复为空
 */
export interface CommandContinuation {
  continueWith: string;
}

/**
 * 命令执行函数。返回的回复可以是字符串，也可以是文字对象（按这条指令所在会话的语言显示）；要这条消息接着往下走的交回
 * {@link CommandContinuation}。
 * @param argv 会话上下文 + 解析后的选项
 * @param positionals 按 inline DSL 顺序解析出的位置参数
 */
export type CommandHandler = (
  argv: CommandArgv,
  ...positionals: unknown[]
) => Promise<string | TextRef | CommandContinuation | undefined> | string | TextRef | CommandContinuation | undefined;

// ===== 已解析的参数 / 选项 spec =====

/**
 * 位置参数的类型。`text` 收余下的各个词，以空格连起；`raw` 收余下的原文：从它的第一个词起到行尾，照
 * {@link ExecutionInput.raw} 里敲的原样（引号、反斜杠、换行与 `-` 开头的词都不拆、不认，引号没闭合也照收）。`raw` 只能写在最后，
 * 带它的指令不收选项；它前面的位置参数各取一个词，`-h`、`--help` 只在这几个词里算要帮助
 */
export type PositionalArgType = 'string' | 'number' | 'boolean' | 'text' | 'raw';

export interface PositionalArgSpec {
  name: string;
  type: PositionalArgType;
  required: boolean;
  /** 说明，帮助里列在参数后面；由 builder 的 argument 添加 */
  description?: string | TextRef;
}

export type OptionValueType = 'string' | 'number' | 'boolean' | 'string[]';

/** 选项的一个取值；说明在帮助里列在取值后面 */
export interface OptionChoice {
  value: string;
  description?: string | TextRef;
}

export interface OptionSpec {
  /** 长选项名 (--name) */
  name: string;
  /** 短选项别名 (-x)，可多个 */
  aliases: string[];
  /** 值类型；boolean 表示纯 flag */
  type: OptionValueType;
  /** 占位符名（用于 help 输出），如 'page' */
  valueName?: string;
  /** 值可选时（[val:type] 语法），flag 存在但无值给 true */
  valueOptional: boolean;
  description?: string | TextRef;
  default?: unknown;
  required: boolean;
  /**
   * 可选的取值，每次用时现取：帮助逐项列出，`string` 选项只收其中之一；`string[]` 不按它校验，由指令自己核。
   * 登记时写的数组也包成函数
   */
  choices?: () => readonly OptionChoice[];
}

// ===== 命令元数据 =====

/** 指令的权限声明：门槛与要不要确认（指令没有范围内门槛） */
export type CommandPolicy = Omit<OperationPolicy, 'inScope'>;

/** 注册时的元数据 */
export interface CommandMeta {
  /**
   * 权限声明。按原名执行取点路径上各节点（含同名的几层）写了的里最严的：门槛取高、要确认的取要；按 alias 执行取那一层与
   * 祖先各节点各层写了的里最严的。没写的节点按路径上写了的，一路都没写的按 api-authority 的 UNDECLARED_POLICY（只有 owner、要确认）
   */
  policy?: CommandPolicy;
  /** 自定义 usage 文本：用户照着敲的写法，不翻译 */
  usage?: string;
  /** 示例：同 usage，不翻译 */
  examples?: string[];
  /**
   * 不排队：入站消息里的这条指令当场执行。不给即排队：等这个会话里排在它前面的消息与指令都处理完（在跑的一轮与排着的输入
   * 开的几轮都结束）才执行，它执行完之前后到的不交给 agent。同名的几层按栈顶（跑的那一份实现）的声明
   */
  immediate?: boolean;
}

/**
 * 已注册命令（运行期完整态）。同名的几层按位次叠放，栈顶那层用原名；每一层另有一个只指它的写法 alias：api-authority 的
 * `hashedName(完整点路径名, 这一层的登记方实例 id)`，点路径的 hash 落在末段（`/session set_3fa2`）。被压住的层以 alias 露出：
 * 能敲、帮助里另列一行；按 alias 敲的就是那一层，不再往下找子指令
 */
export interface Command {
  /** 完整点路径名（原名） */
  name: string;
  /** 只指这一层的写法；原名的节点是栈顶那层的，自动分组节点没有层，与 name 相同 */
  alias: string;
  /** 露出的写法：原名的节点与分组是 name，被压住的层是 alias */
  exposed: string;
  /** 注册插件名 */
  pluginName: string;
  /** 说明；自动分组节点为派生的「… 命令组」 */
  description: string | TextRef;
  /** 生效的权限声明（按露出的写法执行时的，见 {@link CommandMeta.policy}）；owner 在权限配置里改的不在这里 */
  policy: CommandPolicy;
  positionalArgs: PositionalArgSpec[];
  options: OptionSpec[];
  usage?: string;
  examples?: string[];
  /** 执行函数；分组节点为 undefined */
  handler?: CommandHandler;
  /** 是否为自动创建的分组节点 */
  isGroup: boolean;
}

/** 执行一条指令的输入：入站消息里的指令由命令服务在指令相位按那条消息填，直接调 execute 的一方自己填 */
export interface ExecutionInput {
  sessionId: string;
  /** 会话的平台（指令所在的那条消息的平台） */
  platform: string;
  /** 物理发言者（注入的没有） */
  userId?: string;
  /** 这一轮的人（api-authority 的 peopleOf）：守卫按它裁决，帮助按它过滤 */
  people: TurnPeople;
  /** 平台类型名（透传自 IncomingMessage.sessionType） */
  sessionType?: string;
  args: string[];
  /** 这一行的原文（含前缀，args 由它拆出）：引号没闭合按它判，`raw` 类型的位置参数从它里面取 */
  raw: string;
  /**
   * 跳过指令要的确认；authorize 仍然生效。
   *
   * 供没人可问的受信任来源使用：定时任务触发的指令（owner 建任务时已经授权，名单是建它那一轮的人）。
   * **不**绕过 authorize（防提权）。
   * 只对这一轮的人都是 owner 的账号的执行生效：建它的不是 owner 的定时任务里，需要确认的指令照旧无从确认、直接拒。
   */
  skipConfirm?: boolean;
  /**
   * 向发出者本人核对意图：调用方能在同一会话里当面问到发出者（人亲手输入的消息）时提供，resolve true 为确认。
   * 原样交给执行守卫（ExecutionGuardContext.confirmIntent）；需要确认的指令没有它就按拒绝处理
   */
  confirmIntent?: () => Promise<boolean>;
}

/** 按谁的等级过滤、按哪里的语言渲染：执行时守卫裁决的同一份名单（这一轮的人），与这条指令所在的会话 */
export interface CommandCaller {
  sessionId: string;
  platform: string;
  people: TurnPeople;
}

/** 列给调用者的一条指令：敲得出、能执行的写法与一句说明 */
export interface CommandListing {
  /** 完整点路径名；被压住的层写它的 alias（露出的写法，见 {@link Command.exposed}） */
  name: string;
  /** 说明的第一句（同 /help 的摘要），按调用者所在会话的语言渲染好 */
  summary: string;
}

// ===== Builder =====

export interface OptionRegisterOptions {
  description?: string | TextRef;
  default?: unknown;
  required?: boolean;
  /** 可选的取值：只写值，或带上说明；随运行时变化的（如按登记表列出的）写成返回它们的函数，每次用时现取 */
  choices?: readonly (string | OptionChoice)[] | (() => readonly (string | OptionChoice)[]);
}

export interface CommandBuilder {
  /** 声明选项。`-h` 与 `--help` 是保留选项（回这条指令的用法），声明它们时抛错 */
  option(name: string, syntax: string, options?: OptionRegisterOptions): CommandBuilder;
  /** 给 DSL 里声明的位置参数加说明；名字不在 DSL 里时抛错 */
  argument(name: string, description: string | TextRef): CommandBuilder;
  action(handler: CommandHandler): CommandBuilder;
  usage(text: string): CommandBuilder;
  example(line: string): CommandBuilder;
}

// ===== 服务接口 =====

/**
 * 经 `commands` 描述符按激活绑定的门面调用 `service.command` 时携带 pluginName（激活 id）与 seat（登记方的位次：
 * 宿主的根是空串，插件是它的实例 id）；插件侧不必传。同名的几层声明按 seat 叠放，位次靠前的那层生效，不看登记发生的
 * 时刻；没给 seat 时按 pluginName 排
 */
export interface InternalCommandMeta extends CommandMeta {
  pluginName?: string;
  seat?: string;
}

export interface CommandService {
  prefix: string;

  /**
   * 启动 builder 注册一个命令。
   * @param name 完整点路径名，可含 inline DSL：`'memory.set <key:string> [value:text]'`
   * @param description 说明：字符串，或本包字典的文字对象（按读者的语言显示）。第一句（按句子切分，分号与换行另算句末）
   *   是 /help 概览与子指令列表里的摘要，写成一句短话（显示宽度 48 列以内，中日韩文字记 2 列，过长会被截断），细节写在后面。
   *   第一句里不放「缩写后接大写词」（如 e.g. Main），也不放带 ? 的网址：Intl.Segmenter 会在那里断句
   */
  command(name: string, description?: string | TextRef, meta?: InternalCommandMeta): CommandBuilder;

  /**
   * 注销指令。
   * @param contextId 只摘该登记者的那一层声明，被它覆盖的声明会自动复位。
   *   **插件自己的清理必须传它**（`commands` 门面的退订已代传）；缺省会摘掉全部层（管理面用）。
   */
  unregister(name: string, contextId?: string): void;

  /**
   * 执行一条指令，回复按 ctx 的 { sessionId, platform }（会话设置 language）的语言渲染成字符串；处理函数交回接着走的回复为空
   */
  execute(name: string, ctx: ExecutionInput): Promise<string | undefined>;
  parseCommand(input: string): { name: string; args: string[]; raw: string } | null;

  /**
   * 判断给定 head + tokens 是否能解析到任何已注册指令节点。
   * inbound middleware 用它区分"已识别的指令"和"碰巧带前缀但无人注册"，
   * 后者应被放行到普通消息管道（归档 / 触发等），而不是回显"未知指令"。
   */
  hasMatch(head: string, tokens?: string[]): boolean;

  /** 顶层段是否存在（含分组节点） */
  has(name: string): boolean;
  /** 原名取节点（栈顶那层），alias 取那一层 */
  get(name: string): Command | undefined;
  getNode(name: string | string[]): Command | undefined;
  /** 按名字排的每个节点，各自之后跟着它被压住的层（从紧挨栈顶的往下） */
  getAll(): Command[];
  /**
   * 这个名字此刻声明着的各层的 alias，与 {@link CommandService.getAll} 里这个节点的各项同序（栈顶那层在前）；自动建的分组节点与
   * 没有的名字为空。只查这个名字名下的，开销不随全部登记的条数增长（权限服务判不带 alias 的请求时用）
   */
  aliasesOf(name: string): string[];

  /**
   * 调用者能用的指令，按点路径排：与 /help 列同一批，过滤也相同（有处理函数、调用者的等级够得着；没有权限服务时按执行时的
   * fail-closed），被压住的层按它这一层的权限判、跟在它的节点之后，分组节点不列。供输入框的指令菜单用
   */
  listFor(caller: CommandCaller): CommandListing[];

  /** 注入执行守卫，用于能力裁决与确认；传 undefined 摘掉，需要更高等级或确认的指令退回 fail-closed */
  setExecutionGuard(guard: ExecutionGuard | undefined): void;
}

// ===== 指令 builder =====

type DeferredCall =
  | { kind: 'option'; name: string; syntax: string; opts?: OptionRegisterOptions }
  | { kind: 'argument'; name: string; description: string | TextRef }
  | { kind: 'action'; handler: CommandHandler }
  | { kind: 'usage'; text: string }
  | { kind: 'example'; line: string };

/** 一条指令登记：builder 调用按序记下，提供者在场时同步转发，换人时在新提供者上重建并重放 */
interface CommandEntry {
  /** 注册表按点路径建键（inline 位置参数 DSL 在注册时被切掉），注销与同名替换都用它 */
  key: string;
  name: string;
  description?: string | TextRef;
  meta: InternalCommandMeta;
  calls: DeferredCall[];
  /** 当前提供者上的真 builder；撤回后清空 */
  real?: CommandBuilder;
}

function registerEntry(svc: CommandService, entry: CommandEntry): () => void {
  const real = svc.command(entry.name, entry.description, entry.meta);
  const off = () => {
    entry.real = undefined;
    // 必须带上 contextId（meta.pluginName）：只摘自己那一层声明。不带的话会把同名指令的**全部**声明
    // 一起删掉——包括别的插件先注册的那份，且它不会重新出现。
    svc.unregister(entry.key, entry.meta.pluginName);
  };
  // 重放到一半抛错：已推上去的那一层不留（它不在归属表里，会一直压住同名指令），错误照常交给归属表
  try {
    for (const c of entry.calls) forward(real, c);
  } catch (err) {
    off();
    throw err;
  }
  entry.real = real;
  return off;
}

function forward(real: CommandBuilder, c: DeferredCall): void {
  if (c.kind === 'option') real.option(c.name, c.syntax, c.opts);
  else if (c.kind === 'argument') real.argument(c.name, c.description);
  else if (c.kind === 'action') real.action(c.handler);
  else if (c.kind === 'usage') real.usage(c.text);
  else real.example(c.line);
}

function makeBuilder(entry: CommandEntry): CommandBuilder {
  // 先转发再记：提供者拒收的调用抛给调用方，不进重放列表，换人时不会再失败一次
  const record = (c: DeferredCall): CommandBuilder => {
    if (entry.real) forward(entry.real, c);
    entry.calls.push(c);
    return self;
  };
  const self: CommandBuilder = {
    option: (name, syntax, opts) => record({ kind: 'option', name, syntax, opts }),
    argument: (name, description) => record({ kind: 'argument', name, description }),
    action: handler => record({ kind: 'action', handler }),
    usage: text => record({ kind: 'usage', text }),
    example: line => record({ kind: 'example', line }),
  };
  return self;
}

// ===== 服务描述符（按激活绑定）=====

/**
 * `commands` 的绑定接口：指令声明自动归属这次激活（每个激活一层声明，撤回时被覆盖的声明自动复位）。
 * 同一激活再登记同名指令替换先前那次；提供者换人时整体重挂，关闭时与原语同一拍撤回。
 */
export interface BoundCommands extends CommandService {
  /** 同 {@link CommandService.command}：描述的第一句是 /help 里的摘要 */
  command(name: string, description?: string | TextRef, meta?: CommandMeta): CommandBuilder;
}

export const commands = defineService<CommandService, BoundCommands>('commands', port => {
  const entries = port.registrar<CommandEntry>({ key: entry => entry.key, register: registerEntry });
  return Object.assign(Object.create(port.provider) as BoundCommands, {
    command: (name: string, description?: string | TextRef, meta?: CommandMeta) => {
      const entry: CommandEntry = {
        key: name.trim().split(/\s+/)[0],
        name,
        description,
        meta: { ...meta, pluginName: port.id, seat: port.seat },
        calls: [],
      };
      entries.add(entry);
      return makeBuilder(entry);
    },
  });
});
