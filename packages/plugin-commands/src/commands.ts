import {
  type AuthorityService,
  type ExecutionGuard,
  hashedName,
  needsAuthority,
  type TurnPeople,
  thresholdRank,
  UNDECLARED_POLICY,
} from '@aalis/api-authority';
import type {
  CommandCaller as Caller,
  Command,
  CommandArgv,
  CommandBuilder,
  CommandContinuation,
  CommandHandler,
  CommandListing,
  CommandPolicy,
  CommandService,
  InternalCommandMeta,
  OptionRegisterOptions,
  OptionSpec,
  OptionValueType,
  PositionalArgSpec,
  PositionalArgType,
} from '@aalis/api-commands';
import { type I18nService, localizeFor } from '@aalis/api-i18n';
import type { Logger, ServiceSelection } from '@aalis/core';
import { isTextRef, type Localized, TextError, type TextRef, textOf, toSource } from '@aalis/schema-i18n';
import { brief, type Entry, type Localize, renderDetail, renderOverview } from './help.js';
import { t } from './texts.js';

// ============================================================================
// 指令注册表（链式 builder）
//
// 契约见 @aalis/api-commands
//
// - 点分全名 → 声明栈（Decl[]），全名即注册键
// - 注册 'memory.clear.all' 时自动创建 'memory' / 'memory.clear' 分组节点（无 handler）
// - 解析输入时按最长前缀匹配命中节点
// - 权限声明在点路径上取最严（见 strictestPolicy）；owner 的覆盖在权限配置（authorityOverrides），不在本注册表。
// ============================================================================

const NAME_SEGMENT_RE = /^[a-z][a-z0-9-]*$/;

/**
 * 一条指令声明。**节点持有的是一个声明栈**，不是单个格子：同名的各自一层，卸载只摘自己那一层。
 *
 * 栈的语义：栈顶用原名，卸载只摘自己那一层、下面的自动复位，而按原名执行时权限声明取全栈最严（理由见 `strictestPolicy`）。
 * 被压住的层以 alias 露出，按它执行只跑那一层、取那一层与祖先的声明。栈按登记方的位次叠放：
 * 位次靠前的在上（宿主的根是空串，最靠前；插件按实例 id 的码元序），同一位次后登记的在上。谁在栈顶不看登记发生的时刻，
 * 插件重启、装进应用的先后都不换人。
 */
interface Decl {
  description?: string | TextRef;
  /** 这一层写的权限声明；没写的不参与取最严 */
  policy?: CommandPolicy;
  positionalArgs: PositionalArgSpec[];
  options: OptionSpec[];
  usage?: string;
  examples: string[];
  handler?: CommandHandler;
  /** 不排队（见 CommandMeta.immediate） */
  immediate?: boolean;
  /** 声明者。卸载按它精确摘层。 */
  pluginName: string;
  /** 声明者的位次：栈里按它叠放 */
  seat: string;
  /** 只指这一层的写法：名字加按声明者算的 hash（见 Command.alias） */
  alias: string;
  /** 撤回登记时 abort：交给执行守卫的 signal，在等的确认随之作废，守卫放行了的也不再调这一层的处理函数 */
  withdrawn: AbortController;
}

/**
 * 写了的权限声明取最严：门槛取高、要确认的取要，两项各自取，多压一层只会收紧、不会放宽；一路都没写的按 UNDECLARED_POLICY。
 * 按原名执行时交来点路径上各节点同名的几层：栈顶决定「跑谁的实现」，不决定「谁能跑」——否则注册一个同名、写低门槛的指令本身
 * 就成了提权的办法，在加载那一刻静默发生。注册表只看得见声明、看不见实现，判断不了压上来的那一层是否同样危险，所以取保守的
 * 一边：最多是过严（无害的实现压住了高危指令，仍卡在高门槛），owner 在权限页改这个能力的门槛（authorityOverrides）即可。
 * 按 alias 执行时交来祖先各层与那一层：只跑它，它自己的声明不受压在上面的层影响，祖先照旧。不按「最近写了的祖先」
 * 逐级覆盖，否则在中间插一层就打穿。结果只取决于在场的声明，与登记发生的时刻无关
 */
function strictestPolicy(decls: readonly Decl[]): CommandPolicy {
  const declared = decls.flatMap(d => (d.policy ? [d.policy] : []));
  if (declared.length === 0) return UNDECLARED_POLICY;
  return declared.reduce((a, b) => ({
    level: thresholdRank(b.level) > thresholdRank(a.level) ? b.level : a.level,
    confirm: a.confirm || b.confirm,
  }));
}

/** 执行一条指令的输入：入站相位按指令所在的那条消息填 */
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
   * 跳过指令要的确认；硬禁、封禁与门槛照判（防提权）。
   *
   * 供没人可问的受信任来源使用：定时任务触发的指令（owner 建任务时已经授权，名单是建它那一轮的人）。
   * 只对这一轮的人都是 owner 的账号的执行生效：建它的不是 owner 的定时任务里，需要确认的指令照旧无从确认、直接拒。
   */
  skipConfirm?: boolean;
  /**
   * 向发出者本人核对意图：调用方能在同一会话里当面问到发出者（人亲手输入的消息）时提供，resolve true 为确认。
   * 原样交给执行守卫（ExecutionGuardContext.confirmIntent，守卫交来的 signal 断开时在等的确认作废）；需要确认的指令没有它就按拒绝处理
   */
  confirmIntent?: (signal?: AbortSignal) => Promise<boolean>;
}

export class CommandRegistry implements CommandService {
  /**
   * 名字 → 声明栈。空栈 = 自动创建的分组节点。
   *
   * 不变式：每个节点的全部祖先都在表中（`ensureGroups` 先建祖先，注销只删无子节点的叶子），
   * 所以「存在以 `x.` 开头的节点」蕴含「`x` 在表中」，查询只需 `nodes.has`。
   */
  private readonly nodes = new Map<string, Decl[]>();
  private readonly logger: Logger;
  /** 权限服务：帮助按它的 authorize 判调用者能用哪些指令，与执行守卫的等级裁决同一份 */
  private readonly authority: Pick<ServiceSelection<AuthorityService>, 'present' | 'use'>;
  /** 回复与帮助按读者的语言渲染；缺席时按原文 */
  private readonly i18n: Pick<ServiceSelection<I18nService>, 'present' | 'use'>;
  /** i18n 渲染抛错时告警过了：之后再出错不再告警 */
  private renderWarned = false;
  private _guard?: ExecutionGuard;
  /** 一行输入照 Windows 终端的写法拆，否则照 macOS、Linux 的（见 {@link tokenize}） */
  private readonly windows: boolean;

  prefix = '/';

  /** 入站的两样由 index.ts 接上：问发出者、回话都经网关，登记表不管 */
  recognize!: CommandService['recognize'];
  execute!: CommandService['execute'];

  constructor(
    logger: Logger,
    authority: Pick<ServiceSelection<AuthorityService>, 'present' | 'use'>,
    i18n: Pick<ServiceSelection<I18nService>, 'present' | 'use'>,
    windows = process.platform === 'win32',
  ) {
    this.logger = logger.child('commands');
    this.authority = authority;
    this.i18n = i18n;
    this.windows = windows;
  }

  // ---- Guard ----

  setExecutionGuard(guard: ExecutionGuard | undefined): void {
    this._guard = guard;
  }

  // ---- Builder 入口 ----

  command(rawName: string, description?: string | TextRef, meta?: InternalCommandMeta): CommandBuilder {
    const parsed = parseCommandName(rawName);
    const { name, positionalArgs } = parsed;
    validateName(name);

    // 确保所有祖先分组节点存在
    this.ensureGroups(name);

    let stack = this.nodes.get(name);
    if (!stack) {
      stack = [];
      this.nodes.set(name, stack);
    }

    // 压栈而非就地改写：被压住的声明原样留着，栈顶卸载后它自动重新生效。
    //
    // 为什么不做「同名直接拒绝」：**本仓没有「内置指令」这个概念**
    // ——`/status` `/shutdown` `/restart` 是 plugin-commands 自己注册的，而它恰好也提供注册表，
    // 但注册表里没有 builtin 位、没有白名单、没有保护名单。所以同名注册是**平等插件之间的
    // 正常情况**，压栈让「谁的实现生效」有确定语义（位次靠前的生效）且可逆（卸载复位）；改成拒绝
    // 等于「先加载的永久赢」，赢家由加载顺序决定，反倒随意。
    //
    // 安全性由「按原名执行时权限声明取全栈最严」保证（理由见 strictestPolicy）。
    const decl: Decl = {
      description: description ?? '',
      policy: meta?.policy,
      positionalArgs,
      options: [],
      usage: meta?.usage,
      examples: meta?.examples ? [...meta.examples] : [],
      immediate: meta?.immediate,
      pluginName: meta?.pluginName ?? 'unknown',
      seat: meta?.seat ?? meta?.pluginName ?? 'unknown',
      alias: hashedName(name, meta?.pluginName ?? 'unknown'),
      withdrawn: new AbortController(),
    };
    const rival = stack[stack.length - 1];
    let at = stack.length;
    while (at > 0 && stack[at - 1].seat < decl.seat) at--;
    stack.splice(at, 0, decl);
    if (rival) {
      const top = stack[stack.length - 1];
      const shadowed = top === decl ? rival : decl;
      this.logger.warn(
        `指令 ${this.prefix}${name} 重名：${top.pluginName} 的声明生效，${shadowed.pluginName} 的声明被压住，以 ` +
          `${this.prefix}${shadowed.alias} 露出（生效的卸载后顶上；按原名执行时权限取各层里最严的）`,
      );
    }
    // 两个登记方的 hash 撞上：两层的 alias 相同，按它只找得到靠上的那层（见 find）
    const twin = stack.find(d => d.alias === decl.alias && d.pluginName !== decl.pluginName);
    if (twin) {
      this.logger.warn(
        `指令 ${this.prefix}${name} 的两层写法相同（${this.prefix}${decl.alias}）：${twin.pluginName} 与 ${decl.pluginName}，` +
          '按这个写法只找得到其中靠上的那层',
      );
    }

    this.logger.debug(`注册指令: ${this.prefix}${name} (来自 ${decl.pluginName})`);

    return this.makeBuilder(name, decl);
  }

  /** builder 写入**自己那一层声明**（闭包持有，无需每次查表）。 */
  private makeBuilder(name: string, decl: Decl): CommandBuilder {
    const self: CommandBuilder = {
      option: (optName: string, syntax: string, opts?: OptionRegisterOptions) => {
        // 余下的原文从第几个词起只按位置参数数：前面有选项占词就数不准
        if (decl.positionalArgs.some(arg => arg.type === 'raw')) throw new Error(`带 raw 参数的指令不收选项：${name}`);
        decl.options.push(parseOptionSyntax(optName, syntax, opts));
        return self;
      },
      argument: (argName: string, description: string | TextRef) => {
        const arg = decl.positionalArgs.find(a => a.name === argName);
        if (!arg) throw new Error(`指令 ${name} 没有位置参数 ${argName}`);
        arg.description = description;
        return self;
      },
      action: (handler: CommandHandler) => {
        decl.handler = handler;
        return self;
      },
      usage: (text: string) => {
        decl.usage = text;
        return self;
      },
      example: (line: string) => {
        decl.examples.push(line);
        return self;
      },
    };
    return self;
  }

  /** 自动创建祖先分组节点（不替换已存在节点） */
  private ensureGroups(name: string): void {
    const parts = name.split('.');
    for (let i = 1; i < parts.length; i++) {
      const groupName = parts.slice(0, i).join('.');
      if (!this.nodes.has(groupName)) this.nodes.set(groupName, []);
    }
  }

  // ---- 注销 ----

  /** 摘掉 contextId（登记者的激活 id）在这个名字上的那一层声明，下面被它覆盖的声明自动重新生效 */
  unregister(name: string, contextId: string): void {
    const stack = this.nodes.get(name);
    if (!stack?.some(d => d.pluginName === contextId)) return;
    for (const decl of stack) if (decl.pluginName === contextId) decl.withdrawn.abort();
    this.nodes.set(
      name,
      stack.filter(d => d.pluginName !== contextId),
    );
    // 摘空又没有子节点的删掉，沿点路径往上随之变空的分组一并删：自动建的分组没有登记者、摘不到它，留着的话 `/a` 仍算命中指令、
    // 被指令相位吞掉。栈空但仍有子节点的留作分组（`/parent` 仍可列出子指令）。别处没有空的叶子：登记时先校验再建祖先与压栈
    for (let node = name; this.nodes.get(node)?.length === 0 && this.directChildren(node).length === 0; ) {
      this.nodes.delete(node);
      node = node.slice(0, Math.max(node.lastIndexOf('.'), 0));
    }
    this.logger.debug(`注销指令: ${this.prefix}${name} (来自 ${contextId})`);
  }

  // ---- 解析输入 ----

  parseCommand(input: string): { name: string; args: string[]; raw: string } | null {
    const trimmed = input.trim();
    if (!trimmed) return null;
    // 行尾的空白留给分词：被反斜杠转义的那一个是参数里的字符
    let body = input.trimStart();
    if (this.prefix) {
      if (!body.startsWith(this.prefix)) return null;
      body = body.slice(this.prefix.length);
    }
    const { tokens } = tokenize(body, this.windows);
    const head = tokens[0];
    if (!head) return null;
    // 无前缀模式下，只有命中已知指令首段才认为是指令
    if (!this.prefix && !this.find(head)) return null;
    return { name: head, args: tokens.slice(1), raw: trimmed };
  }

  /** 原名取节点（栈顶那层），alias 取那一层 */
  get(name: string): Command | undefined {
    return this.find(name) ? this.materialize(name) : undefined;
  }

  getAll(): Command[] {
    return [...this.nodes.keys()]
      .sort()
      .flatMap(n => this.layerNames(n))
      .map(n => this.materialize(n));
  }

  /**
   * 与 getAll 里这个节点的各项同序：栈顶那层在前，再从紧挨栈顶的往下；alias 相同的几层只出一个（按它找到的是靠上的那层，见
   * find）。分组节点是空栈
   */
  aliasesOf(name: string): string[] {
    return [...new Set((this.nodes.get(name) ?? []).map(decl => decl.alias).reverse())];
  }

  /**
   * 名字对的节点，或 alias 对的那一层。alias 是「完整点路径名_hash」，指令名里没有下划线，末个下划线之前就是节点名（名字里
   * 没有下划线时切出来的不是哪一层的 alias，比对不上）；alias 相同的几层（同一声明者同名压了两层，或两个声明者的 hash 撞上）
   * 取靠上的那层
   */
  private find(name: string): { node: string; layer?: Decl } | undefined {
    if (this.nodes.has(name)) return { node: name };
    const node = name.slice(0, name.lastIndexOf('_'));
    const layer = this.nodes
      .get(node)
      ?.filter(decl => decl.alias === name)
      .at(-1);
    return layer && { node, layer };
  }

  /**
   * 帮助与清单里一个节点占的几行：节点自己，再是它被压住的层的 alias（从紧挨栈顶的往下）；与上面的层 alias 相同的层按 alias
   * 找不到，不另列（见 aliasesOf）
   */
  private layerNames(node: string): string[] {
    return [node, ...this.aliasesOf(node).slice(1)];
  }

  // ---- 解析与执行 ----

  /**
   * 沿层级最长匹配。tokens 是 parseCommand 后的 args（即 head 之后的部分）；
   * head 是 parseCommand 返回的 name。每一段先认节点名，再认这一段写成 alias 的那一层；认到 alias 就停：它指的是那一层，
   * 后面的都是参数（alias 带下划线，接在它后面的点路径既不是节点名也不是哪一层的 alias，往下认不到）。
   *
   * 返回命中的完整点路径名（认到 alias 时是完整的 alias）与剩余 tokens。
   */
  private resolve(head: string, tokens: string[]): { name: string; remaining: string[] } | null {
    if (!this.find(head)) return null;

    let current = head;
    let consumed = 0;
    for (let i = 0; i < tokens.length; i++) {
      const candidate = `${current}.${tokens[i]}`;
      if (this.find(candidate)) {
        current = candidate;
        consumed = i + 1;
      } else {
        break;
      }
    }
    return { name: current, remaining: tokens.slice(consumed) };
  }

  /**
   * 首段 head 是不是已登记的指令节点（原名或 alias）：后面的词只决定往下走几级，不影响命中。没有的当普通消息往下走，不回显「未知
   * 指令」：那多半是错字与打字的噪音
   */
  hasMatch(head: string): boolean {
    return this.find(head) !== undefined;
  }

  /** head + tokens 命中的指令不排队（跑的那一层的声明；只管先后，不管授权） */
  immediate(head: string, tokens: string[]): boolean {
    const resolved = this.resolve(head, tokens);
    return (resolved && this.layerOf(resolved.name))?.immediate === true;
  }

  /** 按这个写法跑的那一层：原名是栈顶那层，alias 是它指的那层；分组节点与没有的写法没有 */
  private layerOf(name: string): Decl | undefined {
    const found = this.find(name);
    return found?.layer ?? (found && this.nodes.get(found.node)?.at(-1));
  }

  /**
   * 执行一条指令，回复不渲染：文字对象原样交出，入站相位把它交给网关按会话的语言渲染；帮助（裸敲分组、-h）是按调用者所在
   * 会话的语言渲染好的字符串。confirm 交给处理函数（argv.session.confirm），能当面问到发出者的调用方才给；处理函数问时，注册表把跑的
   * 这一层的撤回登记作为 signal 一并交给它，约定同 confirmIntent 的 signal：断开时在等的那一问作废、按取消，交来时已断开的不问
   */
  async run(
    name: string,
    input: ExecutionInput,
    confirm?: (question: string | TextRef, signal: AbortSignal) => Promise<boolean>,
  ): Promise<string | TextRef | CommandContinuation | undefined> {
    const resolved = this.resolve(name, input.args);
    if (!resolved) return t('unknownCommand', { command: `${this.prefix}${name}`, prefix: this.prefix });

    const cmd = this.materialize(resolved.name);
    const layer = this.layerOf(resolved.name);
    // raw 参数（只能在最后）前面的位置参数各取一个词；余下的原文从 input.raw 里 raw 参数的第一个词起取：input.raw 去掉前缀后拆出的
    // 第一个词是指令名，之后与 args 一一对应
    const rawAt = cmd.positionalArgs.findIndex(arg => arg.type === 'raw');
    const words = rawAt < 0 ? resolved.remaining : resolved.remaining.slice(0, rawAt);
    const line = input.raw.slice(this.prefix.length);
    const { starts, unclosed } = tokenize(line, this.windows);
    const from = rawAt < 0 ? undefined : starts[1 + input.args.length - resolved.remaining.length + rawAt];
    // 引号开到行尾没闭合：参数拆到哪里说不准，这一行不执行；开在余下的原文里的不算，原文照收
    if (unclosed && (from === undefined || unclosed.at < from)) {
      return t(unclosed.quote === "'" ? 'unclosedSingle' : 'unclosedDouble');
    }
    // 裸敲分组与 -h、--help 回的都是 `/help <指令>` 那一段：调用者用不了的指令在帮助里当作不存在。
    // 直接执行用不了的指令由守卫拒绝，拒绝文案照旧点名指令
    // 分组后面还有词（写错或不存在的子指令名）：照多出来的词报，打头的 `--` 是「之后都是位置参数」的记号、不算词。
    // 调用者看不见的分组照旧当作不存在
    const [stray] = resolved.remaining[0] === '--' ? resolved.remaining.slice(1) : resolved.remaining;
    if (!layer?.handler && stray !== undefined && !asksHelp(resolved.remaining) && this.visible(cmd.exposed, input)) {
      return this.extraArgument(cmd, stray, input);
    }
    if (!layer?.handler || asksHelp(words)) return this.detail(resolved.name.split('.'), input);

    const parsed = this.parseArgs(cmd, words, from === undefined ? undefined : line.slice(from), input);
    if (typeof parsed === 'string' || isTextRef(parsed)) return parsed;

    // signal 是跑的这一层的撤回登记（登记它的插件停用、重载）：守卫收到它，等发出者确认期间撤回的，在等的确认随之作废；守卫放行之后
    // 才撤回的同样不调处理函数，它是已关闭那次激活的闭包，同名的新登记也不接手。处理函数执行到一半问发出者的那一问同样随它作废
    const { signal } = layer.withdrawn;
    if (this._guard) {
      const verdict = await this._guard({
        name: cmd.name,
        alias: cmd.alias,
        type: 'command',
        policy: cmd.policy,
        sessionId: input.sessionId,
        platform: input.platform,
        people: input.people,
        skipConfirm: input.skipConfirm,
        confirmIntent: input.confirmIntent,
        signal,
      });
      if (!verdict.ok) return verdict.reason;
      if (signal.aborted) return t('aborted', { command: `${this.prefix}${cmd.exposed}` });
    } else if (needsAuthority(cmd.policy)) {
      return t('needsAuthority', { command: `${this.prefix}${cmd.exposed}` });
    }

    try {
      const argv: CommandArgv = {
        session: {
          sessionId: input.sessionId,
          platform: input.platform,
          userId: input.userId,
          people: input.people,
          sessionType: input.sessionType,
          raw: input.raw,
          ...(confirm && { confirm: question => confirm(question, signal) }),
        },
        options: parsed.options,
      };
      return await layer.handler(argv, ...parsed.positionals);
    } catch (err) {
      // 处理函数抛的是中止原因（如所属插件停用、停机时随它这次激活的信号停下）：不是执行失败，回已中止，不记 error
      if (err instanceof Error && err.name === 'AbortError') {
        this.logger.debug(`指令 ${this.prefix}${cmd.exposed} 已中止`);
        return t('aborted', { command: `${this.prefix}${cmd.exposed}` });
      }
      const error = textOf(err);
      this.logger.error(`指令 ${this.prefix}${cmd.exposed} 执行失败: ${toSource(error)}`);
      return t('failed', { error });
    }
  }

  // ---- 内部：把节点的声明栈合成生效的 Command（权限声明沿点路径取最严） ----

  /** name 是节点名或 alias */
  private materialize(name: string): Command {
    const found = this.find(name);
    if (!found) throw new Error(`internal: node ${name} missing`);
    const { node, layer } = found;
    const stack = this.nodes.get(node) ?? [];
    // 原名跑栈顶，权限取整条点路径（含本节点）上全部的层里最严的；alias 跑它指的那层，权限取祖先各层与那一层里最严的
    // （见 strictestPolicy）。aliasPolicy 是按 top 的 alias 执行时的
    const top = layer ?? stack[stack.length - 1];
    const parts = node.split('.');
    const ancestors = parts.slice(0, -1).flatMap((_, i) => this.nodes.get(parts.slice(0, i + 1).join('.')) ?? []);

    return {
      name: node,
      alias: top?.alias ?? node,
      exposed: layer ? name : node,
      pluginName: top?.pluginName ?? 'unknown',
      // 空栈 = 自动创建的分组节点，描述在此派生而非落字段（少存一份、不会陈旧）。
      description: top?.description ?? t('group', { name: node }),
      policy: strictestPolicy([...ancestors, ...(layer ? [layer] : stack)]),
      aliasPolicy: strictestPolicy([...ancestors, ...(top ? [top] : [])]),
      positionalArgs: [...(top?.positionalArgs ?? [])],
      options: [...(top?.options ?? [])],
      usage: top?.usage,
      examples: [...(top?.examples ?? [])],
      handler: top?.handler,
      isGroup: stack.length === 0,
    };
  }

  // ---- 帮助 ----

  /** `/help` 的概览：调用者看得见的顶层指令，被压住的层按 alias 另列一行（help 自己不列） */
  overview(caller: Caller): string {
    const tops = [...this.nodes.keys()]
      .filter(n => !n.includes('.') && n !== 'help')
      .sort()
      .flatMap(n => this.layerNames(n));
    return renderOverview(this.entries(tops, caller), this.prefix, value => this.localize(value, caller));
  }

  /** 输入框的指令菜单：与 /help 同一批（被压住的层按 alias 另列一项），name 写敲得出的写法 */
  listFor(caller: Caller): CommandListing[] {
    const usable = this.getAll().filter(cmd => cmd.handler !== undefined && this.permits(cmd, caller));
    const descriptions = this.localize(
      usable.map(cmd => cmd.description),
      caller,
    );
    return usable.map((cmd, i) => ({ name: cmd.exposed, summary: brief(descriptions[i]) }));
  }

  /**
   * `/help <指令>`、`<指令> -h` 与裸敲分组共用的回答。`/help` 问调用者看不见的指令，与问不存在的指令回同一句。
   * 指令登记了 usage 时整段用它。
   */
  detail(path: string[], caller: Caller): string {
    const cmd = this.get(path.join('.'));
    if (!cmd || !this.visible(cmd.exposed, caller)) {
      return this.localize(t('noCommand', { path: path.join(' '), prefix: this.prefix }), caller);
    }
    return this.usageOf(cmd, caller);
  }

  /** 用法（同帮助，按调用者所在会话的语言渲染好）；给了 error 时报错在前，同一次渲染 */
  private usageOf(cmd: Command, caller: Caller, error?: string | TextRef): string {
    const localize: Localize = value => this.localize(value, caller);
    if (cmd.usage !== undefined) return error ? `${localize(error)}\n\n${cmd.usage}` : cmd.usage;
    return renderDetail(cmd, this.entries(this.childNames(cmd.exposed), caller), this.prefix, localize, error);
  }

  /** 报错后附上用法；调用者看不见这条指令时只回报错 */
  private withUsage(error: string | TextRef, cmd: Command, caller: Caller): string | TextRef {
    return this.visible(cmd.exposed, caller) ? this.usageOf(cmd, caller, error) : error;
  }

  /** 多出来的词的报错：指向这条指令的帮助；调用者用不了的指令在帮助里当作不存在，不指过去 */
  private extraArgument(cmd: Command, token: string, caller: Caller): TextRef {
    return this.visible(cmd.exposed, caller)
      ? t('extraArgument', { token, prefix: this.prefix, command: cmd.exposed.replace(/\./g, ' ') })
      : t('extraArgumentUnlisted', { token });
  }

  /**
   * 按调用者所在会话的语言渲染（i18n 缺席时按原文）。帮助一次要渲染几十段，整份交给这里一次，语言链只算一次；
   * i18n 渲染抛错时按原文，告警一次
   */
  private localize<T>(value: T, caller: Caller): Localized<T> {
    return localizeFor(
      this.i18n,
      value,
      { sessionId: caller.sessionId, platform: caller.platform },
      {
        onError: err => {
          if (this.renderWarned) return;
          this.renderWarned = true;
          this.logger.warn('按会话的语言渲染指令的回复与帮助出错，按原文交出（之后再出错不再告警）:', err);
        },
      },
    );
  }

  private entries(names: string[], caller: Caller): Entry[] {
    return names
      .filter(n => this.visible(n, caller))
      .map(n => ({
        cmd: this.materialize(n),
        children: this.childNames(n).filter(c => this.visible(c, caller)).length,
      }));
  }

  /** 帮助里看得见：调用者能用的指令，或底下有看得见的指令的分组。name 是节点名或 alias */
  private visible(name: string, caller: Caller): boolean {
    const cmd = this.materialize(name);
    return cmd.handler ? this.permits(cmd, caller) : this.childNames(name).some(c => this.visible(c, caller));
  }

  /**
   * 调用者能不能用这条指令：有权限服务时按它的 authorize（与执行守卫的等级裁决同一份，确认不算），
   * 没有时按执行时同样的 fail-closed
   */
  private permits(cmd: Command, caller: Caller): boolean {
    if (!this.authority.present) return !needsAuthority(cmd.policy);
    return (
      this.authority.use.authorize(caller.people, {
        capability: `command:${cmd.name}`,
        alias: `command:${cmd.alias}`,
        level: cmd.policy.level,
      }) === null
    );
  }

  /** 帮助里一个节点底下的几行：直接子节点，各自之后跟着被压住的层；alias 底下没有 */
  private childNames(parent: string): string[] {
    return this.directChildren(parent).flatMap(c => this.layerNames(c));
  }

  private directChildren(parent: string): string[] {
    const prefix = `${parent}.`;
    const out: string[] = [];
    for (const k of this.nodes.keys()) {
      if (k.startsWith(prefix)) {
        const rest = k.slice(prefix.length);
        if (!rest.includes('.')) out.push(k);
      }
    }
    return out.sort();
  }

  // ---- 选项 + 位置参数 解析 ----

  /** rest 是交给 raw 参数的余下原文 */
  private parseArgs(
    cmd: Command,
    rawArgs: string[],
    rest: string | undefined,
    caller: Caller,
  ): { positionals: unknown[]; options: Record<string, unknown> } | string | TextRef {
    const options = this.defaultOptions(cmd.options);
    const positionalTokens: string[] = [];

    try {
      for (let i = 0; i < rawArgs.length; i++) {
        const token = rawArgs[i];
        if (token === '--') {
          positionalTokens.push(...rawArgs.slice(i + 1));
          break;
        }
        if (token.startsWith('--') && token.length > 2) {
          const eq = token.indexOf('=');
          const rawName = eq >= 0 ? token.slice(2, eq) : token.slice(2);
          // 先按全名找：选项名本身可以以 no- 开头（--no-llm）；找不到才当作反写（--no-cache 关掉 cache）
          const exact = findOption(cmd.options, rawName);
          const negated = !exact && rawName.startsWith('no-');
          const optName = negated ? rawName.slice(3) : rawName;
          const def = exact ?? (negated ? findOption(cmd.options, optName) : undefined);
          if (!def) return this.withUsage(t('unknownOption', { option: `--${rawName}` }), cmd, caller);
          let rawValue = eq >= 0 ? token.slice(eq + 1) : undefined;
          if (def.type === 'boolean') {
            options[def.name] = negated ? false : rawValue === undefined ? true : parseBoolean(rawValue);
          } else {
            if (rawValue === undefined) {
              if (def.valueOptional) {
                options[def.name] = true;
                continue;
              }
              i += 1;
              rawValue = rawArgs[i];
            }
            if (rawValue === undefined)
              return this.withUsage(t('missingValue', { option: `--${optName}` }), cmd, caller);
            options[def.name] = parseOptionValue(def, rawValue, options[def.name]);
          }
          continue;
        }
        if (token.startsWith('-') && token.length > 1) {
          const alias = token.slice(1);
          const def = findOption(cmd.options, alias);
          // 负数没有同名选项时是位置参数（/level <目标> -1 封禁）
          if (!def && /^\d/.test(alias)) {
            positionalTokens.push(token);
            continue;
          }
          if (!def) return this.withUsage(t('unknownOption', { option: `-${alias}` }), cmd, caller);
          if (def.type === 'boolean') {
            options[def.name] = true;
          } else {
            i += 1;
            const rawValue = rawArgs[i];
            if (rawValue === undefined) {
              if (def.valueOptional) {
                options[def.name] = true;
                continue;
              }
              return this.withUsage(t('missingValue', { option: `-${alias}` }), cmd, caller);
            }
            options[def.name] = parseOptionValue(def, rawValue, options[def.name]);
          }
          continue;
        }
        positionalTokens.push(token);
      }

      for (const o of cmd.options) {
        if (o.required && options[o.name] === undefined)
          return this.withUsage(t('missingOption', { option: `--${o.name}` }), cmd, caller);
      }

      const positionals: unknown[] = [];
      let cursor = 0;
      for (const def of cmd.positionalArgs) {
        if (def.type === 'raw') {
          if (rest === undefined && def.required)
            return this.withUsage(t('missingArgument', { name: def.name }), cmd, caller);
          positionals.push(rest);
          continue;
        }
        const values =
          def.type === 'text' ? positionalTokens.slice(cursor) : positionalTokens.slice(cursor, cursor + 1);
        if (values.length === 0) {
          if (def.required) return this.withUsage(t('missingArgument', { name: def.name }), cmd, caller);
          positionals.push(undefined);
          continue;
        }
        positionals.push(parsePositionalValue(def, values));
        cursor += values.length;
      }

      // 位置参数收完还多出来的词：写错或不存在的子指令名、写多了的选项值（`/clear -t context vector`）、带空格没加引号的
      // 一个参数。报错（调用者能用这条指令的指向 /help），不丢掉它们照常执行（否则 `/clear alll` 会在确认后清掉当前会话，
      // 带空格的路径只收到前半截）
      if (cursor < positionalTokens.length) return this.extraArgument(cmd, positionalTokens[cursor], caller);

      return { positionals, options };
    } catch (err) {
      // 取值解析错误（数字非法 / choices 越界）→ 返回给人看的报错，而非抛出冒泡到指令管道。
      return this.withUsage(textOf(err), cmd, caller);
    }
  }

  private defaultOptions(opts: OptionSpec[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const o of opts) if (o.default !== undefined) out[o.name] = o.default;
    return out;
  }
}

// ============================================================================
// 工具函数
// ============================================================================

/** 处理函数交回的是接着走（见 CommandContinuation） */
export function continues(result: unknown): result is CommandContinuation {
  return typeof result === 'object' && result !== null && 'continueWith' in result;
}

/** 写了 -h 或 --help（`--` 之后的是位置参数，不算）：要看用法，别的参数一概不管 */
function asksHelp(tokens: string[]): boolean {
  const end = tokens.indexOf('--');
  return (end < 0 ? tokens : tokens.slice(0, end)).some(t => t === '-h' || t === '--help');
}

type Quote = '"' | "'";

/**
 * 按空白拆参数：引号里的整段是一个参数（空的引号是一个空参数），紧挨着的几段连成一个。引号与反斜杠照主机系统终端的写法
 * （参数里的路径是那台机器上的路径，写法跟着它走）：
 * - macOS、Linux：引号外的反斜杠转义下一个字符；单引号里全部原样；双引号里反斜杠只转义双引号与反斜杠。
 * - Windows（windows 为真）：只有双引号成段，单引号是普通字符；反斜杠是普通字符，只有紧挨在双引号前面的一串例外：
 *   两个算一个，剩单的一个把那个双引号变成普通字符。
 * 行尾单独的反斜杠原样。只认引号与反斜杠，变量、通配符都是普通字符。starts 是每个参数在 input 里开头的下标；引号开到行尾没闭合时
 * unclosed 是那种引号与它开在哪个下标
 */
function tokenize(
  input: string,
  windows: boolean,
): { tokens: string[]; starts: number[]; unclosed?: { quote: Quote; at: number } } {
  const tokens: string[] = [];
  const starts: number[] = [];
  let current = '';
  /** 这个参数写过引号：空的也算一个 */
  let quoted = false;
  let quote: Quote | undefined;
  /** 开着的引号开在哪 */
  let opened = 0;
  /** 正在拆的参数开在哪；还没开始为 -1 */
  let begin = -1;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    // 开着引号时这个参数已由开引号的那个字符开了头，只有引号外的空白不开头
    if (begin < 0 && !/\s/.test(ch)) begin = i;
    if (ch === '\\' && windows) {
      let run = 1;
      while (input[i + run] === '\\') run++;
      const beforeQuote = input[i + run] === '"';
      current += '\\'.repeat(beforeQuote ? Math.floor(run / 2) : run);
      i += run - 1;
      if (beforeQuote && run % 2 === 1) {
        current += '"';
        i++;
      }
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      const next = input[i + 1];
      if (next !== undefined && (!quote || next === '"' || next === '\\')) {
        current += next;
        i++;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === '"' || (ch === "'" && !windows)) {
      quote = ch;
      opened = i;
      quoted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current || quoted) {
        tokens.push(current);
        starts.push(begin);
        current = '';
        quoted = false;
      }
      begin = -1;
      continue;
    }
    current += ch;
  }
  if (current || quoted) {
    tokens.push(current);
    starts.push(begin);
  }
  return { tokens, starts, ...(quote && { unclosed: { quote, at: opened } }) };
}

/**
 * 解析指令名字符串：
 *   'memory.clear.all <key:string> [value:text]'
 *   →  name = 'memory.clear.all'
 *      positionalArgs = [{name:'key', type:'string', required:true}, {name:'value', type:'text', required:false}]
 */
function parseCommandName(raw: string): { name: string; positionalArgs: PositionalArgSpec[] } {
  const trimmed = raw.trim();
  const parts = trimmed.split(/\s+/);
  const name = parts[0];
  const positionalArgs: PositionalArgSpec[] = [];
  for (const part of parts.slice(1)) {
    const m = part.match(/^([<[])([a-z][a-z0-9-]*)(?::([a-z]+))?([>\]])$/i);
    if (!m) throw new Error(`无法解析位置参数：「${part}」，期望 <name:type> 或 [name:type]`);
    const required = m[1] === '<';
    const argName = m[2];
    const type = (m[3] ?? 'string') as PositionalArgType;
    if (m[1] === '<' ? m[4] !== '>' : m[4] !== ']') {
      throw new Error(`位置参数括号不匹配：「${part}」`);
    }
    if (!isPositionalType(type)) throw new Error(`未知位置参数类型：「${type}」`);
    if (positionalArgs.at(-1)?.type === 'raw') throw new Error(`raw 参数只能写在最后：「${trimmed}」`);
    positionalArgs.push({ name: argName, type, required });
  }
  return { name, positionalArgs };
}

function isPositionalType(t: string): t is PositionalArgType {
  return t === 'string' || t === 'number' || t === 'boolean' || t === 'text' || t === 'raw';
}

function validateName(name: string): void {
  const parts = name.split('.');
  for (const p of parts) validateNameSegment(p);
}

function validateNameSegment(seg: string): void {
  if (!NAME_SEGMENT_RE.test(seg)) {
    throw new Error(`非法指令名段：「${seg}」。期望小写字母开头，仅含 [a-z0-9-]`);
  }
}

/**
 * 解析选项 syntax：
 *   '-v'                    → boolean flag, alias='v'
 *   '-p <page:number>'      → number 选项, alias='p', 必带值, valueName='page'
 *   '-p [page:number]'      → number 选项, alias='p', 值可选
 *   '<page:number>'         → 仅长名，必带值
 *   ''                      → boolean flag, 仅长名
 */
function parseOptionSyntax(name: string, syntax: string, opts?: OptionRegisterOptions): OptionSpec {
  validateNameSegment(name);
  const trimmed = syntax.trim();
  const aliases: string[] = [];
  let type: OptionValueType = 'boolean';
  let valueName: string | undefined;
  let valueOptional = false;

  if (trimmed) {
    const parts = trimmed.split(/\s+/);
    for (const p of parts) {
      // 别名：-x 或 --foo
      if (p.startsWith('--') && p.length > 2) {
        aliases.push(p.slice(2));
        continue;
      }
      if (p.startsWith('-') && p.length > 1) {
        aliases.push(p.slice(1));
        continue;
      }
      // 值占位符
      const m = p.match(/^([<[])([a-z][a-z0-9-]*)(?::([a-z]+(?:\[\])?))?([>\]])$/i);
      if (m) {
        valueOptional = m[1] === '[';
        valueName = m[2];
        const declared = (m[3] ?? 'string').toLowerCase();
        if (declared !== 'string' && declared !== 'number' && declared !== 'boolean' && declared !== 'string[]') {
          throw new Error(`未知选项值类型：「${declared}」`);
        }
        type = declared as OptionValueType;
        if (m[1] === '<' ? m[4] !== '>' : m[4] !== ']') {
          throw new Error(`选项值括号不匹配：「${p}」`);
        }
      }
    }
  }

  if (name === 'help' || name === 'h' || aliases.includes('h') || aliases.includes('help')) {
    throw new Error(`-h 与 --help 是保留选项（回这条指令的用法），选项 ${name} 不能占用`);
  }

  return {
    name,
    aliases,
    type,
    valueName,
    valueOptional,
    description: opts?.description,
    default: opts?.default,
    required: opts?.required === true,
    choices: choicesOf(opts?.choices),
  };
}

/** 登记写的取值收成每次现取的函数，只写值的一项补成 { value } */
function choicesOf(choices: OptionRegisterOptions['choices']): OptionSpec['choices'] {
  if (!choices) return undefined;
  const list = typeof choices === 'function' ? choices : () => choices;
  return () => list().map(c => (typeof c === 'string' ? { value: c } : c));
}

function findOption(defs: OptionSpec[], nameOrAlias: string): OptionSpec | undefined {
  return defs.find(o => o.name === nameOrAlias || o.aliases.includes(nameOrAlias));
}

function parseBoolean(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function parseOptionValue(def: OptionSpec, rawValue: string, previous: unknown): unknown {
  if (def.type === 'number') {
    // Number 把空串与只有空白的转成 0：它们与别的不是数字的一样报错
    const n = Number(rawValue);
    if (!rawValue.trim() || Number.isNaN(n)) {
      throw new TextError(t('optionNumber', { option: `--${def.name}`, value: rawValue }));
    }
    return n;
  }
  if (def.type === 'string[]') {
    const current = Array.isArray(previous) ? (previous as string[]) : [];
    return [
      ...current,
      ...rawValue
        .split(',')
        .map(s => s.trim())
        .filter(Boolean),
    ];
  }
  // string
  const choices = def.choices?.();
  if (choices && !choices.some(c => c.value === rawValue)) {
    throw new TextError(t('optionChoices', { option: `--${def.name}`, choices: choices.map(c => c.value).join(', ') }));
  }
  return rawValue;
}

function parsePositionalValue(def: PositionalArgSpec, values: string[]): unknown {
  const raw = def.type === 'text' ? values.join(' ') : values[0];
  if (def.type === 'number') {
    // 空的与只有空白的不是数字（同 parseOptionValue）
    const n = Number(raw);
    if (!raw.trim() || Number.isNaN(n)) throw new TextError(t('argumentNumber', { name: def.name, value: raw }));
    return n;
  }
  if (def.type === 'boolean') return parseBoolean(raw);
  return raw;
}
