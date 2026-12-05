import {
  type AuthorityService,
  DEFAULT_AUTHORITY,
  type ExecutionGuard,
  hashedName,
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
  ExecutionInput,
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
// 命令注册表（v2 — 链式 builder）
//
// 契约见 @aalis/api-commands
//
// - Map<fullDotName, Command>，name 即注册键
// - 注册 'memory.clear.all' 时自动创建 'memory' / 'memory.clear' 分组节点（无 handler）
// - 解析输入时按最长前缀匹配命中节点
// - 权限声明在点路径上取最严（见 strictestPolicy）；owner 的覆盖在权限配置（authorityOverrides），不在本注册表。
// ============================================================================

const NAME_SEGMENT_RE = /^[a-z][a-z0-9-]*$/;

/**
 * 一条指令声明。**节点持有的是一个声明栈**，不是单个格子。
 *
 * 每个名字只留一层（同名再注册就把这层就地清空并改写 `pluginName`）有两个实测后果：
 * 1. **提权** —— 后注册者的声明顶掉先注册者的（不带声明、或写低门槛），任何插件重注册一个高门槛的
 *    指令名就能把权限闸降掉。
 * 2. **破坏** —— 所有权被改写后，覆盖者卸载时按 `pluginName` 匹配到整个节点并删除，
 *    先注册者的指令一并消失且不会回来。
 *
 * 栈的语义：栈顶用原名，卸载只摘自己那一层、下面的自动复位，而按原名执行时权限声明取全栈最严（见 `strictestPolicy`）——
 * 多压一层只能收紧、不能放宽。被压住的层以 alias 露出，按它执行只跑那一层、取那一层与祖先的声明。栈按登记方的位次叠放：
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
}

/**
 * 写了的权限声明取最严：门槛取高、要确认的取要，两项各自取，多压一层只会收紧、不会放宽；一路都没写的按 UNDECLARED_POLICY。
 * 按原名执行时交来点路径上各节点同名的几层：栈顶决定「跑谁的实现」，不决定「谁能跑」——否则位次靠前的插件只要压一层就能
 * 放宽权限。按 alias 执行时交来祖先各层与那一层：只跑它，它自己的声明不受压在上面的层影响，祖先照旧。不按「最近写了的祖先」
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
    // 安全性由「按原名执行时权限声明取全栈最严」保证——多压一层只能收紧不能放宽（见 strictestPolicy）。按 alias 执行跑的
    // 是那一层自己的实现、按它自己的声明，压在它上面的层不改它。
    //
    // **为什么安全轴不跟着「当前生效的实现」（栈顶）走**——这是个合理的疑问，答案在于两个
    // 方向的失败代价不对等：
    //   跟栈顶走 → 「注册一个同名指令」本身就成了提权原语。任何插件注册一个写 0 级的
    //     `shutdown`，闸从只有 owner 掉到 0 级，而这在加载那一刻**静默发生**、无人察觉。
    //   取全栈最严 → 最多是过度限制（B 用无害实现覆盖了 A 的高危指令，却仍卡在高门槛），
    //     而这条**有现成出口**：owner 在权限页改这个能力的门槛（authorityOverrides）即可。
    // 一边是静默提权、另一边是可一键恢复的过严，所以保守。根本原因是注册表**无从判断**
    // B 的实现是否与 A 同样危险——它只看得见声明，看不见代码。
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

  /**
   * 注销。
   *
   * @param contextId 只摘该激活的那一层声明——下面被它覆盖的声明会自动重新生效。
   *   缺省则摘掉全部层（管理面用；插件自己的 dispose 必须传名字，否则会连别人的一起删）。
   */
  unregister(name: string, contextId?: string): void {
    const stack = this.nodes.get(name);
    if (!stack) return;
    const dropped = contextId === undefined ? stack.splice(0) : removeWhere(stack, d => d.pluginName === contextId);
    if (dropped.length === 0) return;
    // 栈空但仍有子节点 → 退回自动分组节点（`/parent` 仍可列出子指令），不删。
    if (stack.length === 0 && this.directChildren(name).length === 0) this.nodes.delete(name);
    // 回收随之变空的祖先分组。放在早退之后，只有真摘到东西才扫。
    this.pruneEmptyGroups();
    this.logger.debug(`注销指令: ${this.prefix}${name} (来自 ${contextId ?? '全部'})`);
  }

  /**
   * 回收无主的空分组节点。
   *
   * 分组节点由 `ensureGroups` 自动创建（空栈、无 pluginName），因此**任何按插件名的摘除都
   * 匹配不到它们**——空栈上 `dropped.length === 0` 直接返回。
   *
   * 后果是用户可见的：一个插件只登记了 `a.b.c`，卸载后自动建的 `a` / `a.b` 留着，
   * `hasMatch('a')` 仍为真，于是指令相位**吞掉** `/a` 不放行给普通消息管道，回一段指向空节点的用法。
   *
   * 反复扫直到不动点：删掉 `a.b` 会让 `a` 也变成无子节点的空壳。
   */
  private pruneEmptyGroups(): void {
    let removed = true;
    while (removed) {
      removed = false;
      for (const [name, stack] of [...this.nodes]) {
        if (stack.length === 0 && this.directChildren(name).length === 0) {
          this.nodes.delete(name);
          removed = true;
        }
      }
    }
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
    // 无前缀模式下，只有命中已知命令首段才认为是命令
    if (!this.prefix && !this.find(head)) return null;
    return { name: head, args: tokens.slice(1), raw: trimmed };
  }

  has(name: string): boolean {
    return this.nodes.has(name);
  }

  get(name: string): Command | undefined {
    return this.find(name) ? this.materialize(name) : undefined;
  }

  getNode(path: string | string[]): Command | undefined {
    const name = Array.isArray(path) ? path.join('.') : path;
    return this.get(name);
  }

  getAll(): Command[] {
    return [...this.nodes.keys()]
      .sort()
      .flatMap(n => this.layerNames(n))
      .map(n => this.materialize(n));
  }

  /**
   * 名字对的节点，或 alias 对的那一层。alias 是「完整点路径名_hash」，指令名里没有下划线，末个下划线之前就是节点名（名字里
   * 没有下划线时切出来的不是哪一层的 alias，比对不上）；同一声明者同名压了两层时 alias 相同，取靠上的那层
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

  /** 帮助与清单里一个节点占的几行：节点自己，再是它被压住的层的 alias（从紧挨栈顶的往下） */
  private layerNames(node: string): string[] {
    const stack = this.nodes.get(node) ?? [];
    return [
      node,
      ...stack
        .slice(0, -1)
        .reverse()
        .map(decl => decl.alias),
    ];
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
   * 判断 head + tokens 是否能匹配到任何已注册的指令节点。
   * 用于 inbound middleware 区分"未匹配指令"和"已命中"。
   * 未匹配时调用方可决定走普通消息管道，而不是回显"未知指令"。
   */
  hasMatch(head: string, tokens: string[] = []): boolean {
    return this.resolve(head, tokens) !== null;
  }

  /** head + tokens 命中的指令不排队（跑的那一层的声明：原名是栈顶，alias 是它指的那层；只管先后，不管授权） */
  immediate(head: string, tokens: string[]): boolean {
    const resolved = this.resolve(head, tokens);
    const found = resolved && this.find(resolved.name);
    return (found?.layer ?? (found && this.nodes.get(found.node)?.at(-1)))?.immediate === true;
  }

  async execute(name: string, input: ExecutionInput): Promise<string | undefined> {
    const result = await this.run(name, input);
    return continues(result) ? undefined : this.localize(result, input);
  }

  /**
   * 同 {@link execute}，回复不渲染：文字对象原样交出。聊天回复用它，把文字对象交给网关按会话的语言渲染；
   * 帮助（裸敲分组、-h）照旧是按调用者所在会话的语言渲染好的字符串。confirm 交给处理函数（argv.session.confirm），
   * 能当面问到发出者的调用方才给
   */
  async run(
    name: string,
    input: ExecutionInput,
    confirm?: CommandArgv['session']['confirm'],
  ): Promise<string | TextRef | CommandContinuation | undefined> {
    const resolved = this.resolve(name, input.args);
    if (!resolved) return t('unknownCommand', { command: `${this.prefix}${name}`, prefix: this.prefix });

    const cmd = this.materialize(resolved.name);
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
    if (!cmd.handler && stray !== undefined && !asksHelp(resolved.remaining) && this.visible(cmd.exposed, input)) {
      return this.extraArgument(cmd, stray, input);
    }
    if (!cmd.handler || asksHelp(words)) return this.detail(resolved.name.split('.'), input);

    const parsed = this.parseArgs(cmd, words, from === undefined ? undefined : line.slice(from), input);
    if (typeof parsed === 'string' || isTextRef(parsed)) return parsed;

    if (this._guard) {
      const verdict = await this._guard({
        name: cmd.name,
        alias: cmd.alias,
        type: 'command',
        policy: cmd.policy,
        sessionId: input.sessionId,
        platform: input.platform,
        userId: input.userId,
        people: input.people,
        skipConfirm: input.skipConfirm,
        confirmIntent: input.confirmIntent,
      });
      if (!verdict.ok) return verdict.reason;
    } else if (needsAuthority(cmd)) {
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
          ...(confirm && { confirm }),
        },
        options: parsed.options,
      };
      const result = await cmd.handler(argv, ...parsed.positionals);
      return result ?? undefined;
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

  // ---- 内部：把 patches 合成有效 Command（权限声明沿点路径取最严） ----

  /** name 是节点名或 alias */
  private materialize(name: string): Command {
    const found = this.find(name);
    if (!found) throw new Error(`internal: node ${name} missing`);
    const { node, layer } = found;
    const stack = this.nodes.get(node) ?? [];
    // 原名跑栈顶，权限取整条点路径（含本节点）上全部的层里最严的；alias 跑它指的那层，权限取祖先各层与那一层里最严的
    // （见 strictestPolicy）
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
    const usable = [...this.nodes.keys()]
      .sort()
      .flatMap(name => this.layerNames(name))
      .map(name => this.materialize(name))
      .filter(cmd => cmd.handler !== undefined && this.permits(cmd, caller));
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
    const cmd = this.getNode(path);
    if (!cmd || !this.visible(cmd.exposed, caller)) {
      return this.localize(t('noCommand', { path: path.join(' '), prefix: this.prefix }), caller);
    }
    return this.usageOf(cmd, caller);
  }

  /** 用法（同帮助，按调用者所在会话的语言渲染好）；给了 error 时报错在前，同一次渲染 */
  private usageOf(cmd: Command, caller: Caller, error?: TextRef): string {
    const localize: Localize = value => this.localize(value, caller);
    if (cmd.usage !== undefined) return error ? `${localize(error)}\n\n${cmd.usage}` : cmd.usage;
    return renderDetail(cmd, this.entries(this.childNames(cmd.exposed), caller), this.prefix, localize, error);
  }

  /** 报错后附上用法；调用者看不见这条指令时只回报错 */
  private withUsage(error: TextRef, cmd: Command, caller: Caller): string | TextRef {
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
   * 调用者能不能用这条指令：有权限服务时按它的 authorize（执行守卫的等级裁决就是它，确认不算），
   * 没有时按执行时同样的 fail-closed
   */
  private permits(cmd: Command, caller: Caller): boolean {
    if (!this.authority.present) return !needsAuthority(cmd);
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
            if (rawValue === undefined) return t('missingValue', { option: `--${optName}` });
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
              return t('missingValue', { option: `-${alias}` });
            }
            options[def.name] = parseOptionValue(def, rawValue, options[def.name]);
          }
          continue;
        }
        positionalTokens.push(token);
      }

      for (const o of cmd.options) {
        if (o.required && options[o.name] === undefined) return t('missingOption', { option: `--${o.name}` });
      }

      const positionals: unknown[] = [];
      let cursor = 0;
      for (const def of cmd.positionalArgs) {
        if (def.type === 'raw') {
          if (rest === undefined && def.required) return t('missingArgument', { name: def.name });
          positionals.push(rest);
          continue;
        }
        const values =
          def.type === 'text' ? positionalTokens.slice(cursor) : positionalTokens.slice(cursor, cursor + 1);
        if (values.length === 0) {
          if (def.required) return t('missingArgument', { name: def.name });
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
      // 取值解析错误（数字非法 / choices 越界）→ 返回给人看的报错，而非抛出冒泡到命令管道。
      return textOf(err);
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

/**
 * 没有权限插件时执行不了的指令：要比默认等级高，或要人确认。没有守卫时 fail-closed，口径与 plugin-tools 相同：
 * 等同人人都是默认等级、没人能确认
 */
function needsAuthority(cmd: Command): boolean {
  return cmd.policy.confirm || thresholdRank(cmd.policy.level) > DEFAULT_AUTHORITY;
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
 * 解析命令名字符串：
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
    if (!m) throw new Error(`无法解析位置参数: "${part}"，期望 <name:type> 或 [name:type]`);
    const required = m[1] === '<';
    const argName = m[2];
    const type = (m[3] ?? 'string') as PositionalArgType;
    if (m[1] === '<' ? m[4] !== '>' : m[4] !== ']') {
      throw new Error(`位置参数括号不匹配: "${part}"`);
    }
    if (!isPositionalType(type)) throw new Error(`未知位置参数类型: "${type}"`);
    if (positionalArgs.at(-1)?.type === 'raw') throw new Error(`raw 参数只能写在最后: "${trimmed}"`);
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
    throw new Error(`非法命令名段: "${seg}"。期望小写字母开头，仅含 [a-z0-9-]`);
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
  const trimmed = (syntax ?? '').trim();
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
      if (p.startsWith('-') && p.length > 1 && !/^[<[]/.test(p)) {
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
          throw new Error(`未知选项值类型: "${declared}"`);
        }
        type = declared as OptionValueType;
        if (m[1] === '<' ? m[4] !== '>' : m[4] !== ']') {
          throw new Error(`选项值括号不匹配: "${p}"`);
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
    const n = Number(rawValue);
    if (Number.isNaN(n)) throw new TextError(t('optionNumber', { option: `--${def.name}`, value: rawValue }));
    return n;
  }
  if (def.type === 'boolean') return parseBoolean(rawValue);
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
    const n = Number(raw);
    if (Number.isNaN(n)) throw new TextError(t('argumentNumber', { name: def.name, value: raw }));
    return n;
  }
  if (def.type === 'boolean') return parseBoolean(raw);
  return raw;
}

/** 原地移除满足谓词的元素，返回被移除的那些。 */
function removeWhere<T>(arr: T[], pred: (item: T) => boolean): T[] {
  const removed: T[] = [];
  for (let i = arr.length - 1; i >= 0; i--) {
    if (pred(arr[i])) removed.unshift(...arr.splice(i, 1));
  }
  return removed;
}
