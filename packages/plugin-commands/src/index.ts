import { agent } from '@aalis/api-agent';
import { answerWordOf } from '@aalis/api-approval';
import { authority, peopleOf } from '@aalis/api-authority';
import { type CommandArgv, commands as commandsService } from '@aalis/api-commands';
import { contributions } from '@aalis/api-contributions';
import { events } from '@aalis/api-events';
import { gateway, INBOUND_PHASE, type InboundPhaseData } from '@aalis/api-gateway';
import { type HookContextMap, hooks } from '@aalis/api-hooks';
import { i18n } from '@aalis/api-i18n';
import { type ClearTypeContribution, copyMemory, historyCleared, memory } from '@aalis/api-memory';
import { tools } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import {
  type BoundOf,
  config,
  definePlugin,
  hostRestart,
  hostShutdown,
  lifecycle,
  logger,
  optional,
  pluginsService,
  provide,
} from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { isTextRef, TextError, type TextRef, textLines, textOf, toSource } from '@aalis/schema-i18n';
import { AT_SELF_PATTERN, awaitDelivery, type OutgoingMessage } from '@aalis/schema-message';
import { CommandRegistry, continues } from './commands.js';
import { t } from './texts.js';

type IncomingMessage = InboundPhaseData['message'];

const configSchema = defineConfig({
  commandPrefix: {
    type: 'string',
    label: t('prefixLabel'),
    default: '/',
    onInvalid: 'error',
    description: t('prefixDescription'),
  },
});

/** 按登记表核对 -t 的取值：不给或含 all 时清全部类型（undefined），有不认识的抛给人看的错 */
function normalizeClearTypes(
  raw: unknown,
  known: readonly ClearTypeContribution[],
  prefix: string,
): string[] | undefined {
  const types = (raw ?? []) as string[];
  if (types.length === 0 || types.includes('all')) return undefined;
  const unknown = types.find(type => !known.some(k => k.id === type));
  if (unknown) {
    const ids = ['all', ...known.map(k => k.id)].join(', ');
    throw new TextError(t('unknownClearType', { type: unknown, types: ids, prefix }));
  }
  return [...new Set(types)];
}

// ===== 插件入口 =====

const uses = {
  /**
   * commands 由本插件自己提供，只能声明成 optional：写 required 会把激活闸架在自己的
   * 产出上，永远等不到。绑定接口给的是「指令声明自动归属本次激活」的注册门面，
   * 指向容器里的当前胜者（别的插件提供了更高优先级的注册表时就是那一个）。
   */
  commands: optional(commandsService),
  gateway,
  memory: optional(memory),
  /** /clear 清消息历史时经它先停下并按住这些会话；缺席时没有在跑的回合要停 */
  agent: optional(agent),
  authority: optional(authority),
  /** /status 写已登记的工具数 */
  tools: optional(tools),
  /** /status 写插件在跑与出错的个数；缺席时不写这一行 */
  plugins: optional(pluginsService),
  /** /clear 的类型按 memory:clear-type 的登记表取；缺席时只认 all */
  contributions: optional(contributions),
  /** 回复与帮助按这条指令所在会话的语言渲染；缺席时按原文 */
  i18n: optional(i18n),
  /** /restart 请宿主重启；宿主不提供重启时指令回报失败 */
  restart: optional(hostRestart),
  /** /shutdown 请宿主关机；宿主不提供关机时指令回报失败 */
  shutdown: optional(hostShutdown),
  events,
  hooks,
  /** 停用时结算等待中的意图确认 */
  lifecycle,
  logger,
  config,
  provide,
};
type Caps = BoundOf<typeof uses>;

/**
 * 去掉开头与末尾对她的 @（AT_SELF_PATTERN），连着的几个都算：在群里 @ 她或引用她的消息时，QQ 客户端会在开头插一个，人也会先打字再
 * @ 她，还会多 @ 几次。它们与两端、彼此之间只隔着空白；夹在中间的与 @ 别人的照旧是正文。整条只有这些时两头相遇，交出空串
 */
function withoutEdgeMentions(content: string): string {
  const ats = [...content.matchAll(new RegExp(AT_SELF_PATTERN.source, 'g'))];
  const blank = (from: number, to: number) => content.slice(from, to).trim() === '';
  let start = 0;
  for (const at of ats) {
    if (!blank(start, at.index)) break;
    start = at.index + at[0].length;
  }
  let end = content.length;
  for (const at of ats.reverse()) {
    if (!blank(at.index + at[0].length, end)) break;
    end = at.index;
  }
  return content.slice(start, end);
}

/**
 * 正文从指令原文 raw 换成 rest 之后，发言人亲手写的字（IncomingMessage.said）剩下哪些：rest 是 raw 的末段时，said 里去掉同一截
 * 指令。别的情形认不出（rest 不是照原文截的、指令那一截里夹着适配器写的字），不给：rest 整段都算他写的
 */
function saidAfterCommand(said: string | undefined, raw: string, rest: string): string | undefined {
  if (!raw.endsWith(rest)) return undefined;
  const head = raw.slice(0, raw.length - rest.length);
  return said?.includes(head) ? said.slice(said.indexOf(head) + head.length) : undefined;
}

export default definePlugin({
  name: '@aalis/plugin-commands',
  displayName: t('displayName'),
  subsystem: 'core',
  configSchema,
  uses,
  apply: registerCommands,
});

function registerCommands({
  commands,
  gateway,
  memory,
  agent,
  authority,
  tools,
  plugins,
  contributions,
  i18n,
  restart,
  shutdown,
  events,
  hooks,
  lifecycle,
  logger,
  config,
  provide,
}: Caps): void {
  const cfg = parseConfig(configSchema, config.use, logger.use);
  // 创建指令注册表并注册为服务
  const registry = new CommandRegistry(logger.use, authority, i18n);

  // 配置指令系统
  registry.prefix = cfg.commandPrefix;

  // 注册服务
  provide.use(commandsService, registry);

  // ===== inbound:command 相位：指令命中则执行并中断后续相位 =====
  //
  // 指令拦截只在 inbound:command 命名相位做，适配器不内联拦截，
  // 所有平台共享同一套指令解析路径。
  // plugin-gateway 的 INBOUND_PHASE_ORDER 把本相位放在 trigger / flow 之前。
  //
  // 只有人亲手写的文字才执行指令。真人入站（平台适配器、WebUI、终端）不带 source，照常解析；带 source 的注入不论
  // source 叫什么，都不过指令解析、当普通消息往下走，只有声明了 ownerApproved 的照常解析：文字算作建立它的人亲手写的。
  // 带声明的注入：
  // - 这一轮的人取创建时固化的 message.people，守卫按名单里各人此刻的等级与权限组评估，与普通用户走同一闸门。**空名单即
  //   匿名**：创建者匿名时不得回填 owner（在触发路径把空名单补成 `webui:console` 之类，等于开了一条 owner 快速通道）；
  // - 没人可问，免确认（skipConfirm；硬禁、封禁与门槛照判）；
  //   免确认只对名单里都是 owner 的账号的注入生效（执行守卫按这一轮的人判），别人建的任务里需要确认的指令照旧直接拒；
  // - 通常指向没有适配器接收的 internal 虚拟会话，结果写日志而不回发，避免发到虚空。/shutdown 与 /restart 例外：它们在处理函数里先说一句再请宿主。

  /**
   * 发到消息所在的会话与它的平台。文字对象交给网关按这个会话的语言渲染，content 写原文。required 依赖丢失后、本插件被拿下之前可能短暂缺席，
   * 故保留事件兜底（发出原文）
   */
  async function reply(
    message: Pick<IncomingMessage, 'sessionId' | 'platform'>,
    result: string | TextRef,
  ): Promise<OutgoingMessage> {
    const out: OutgoingMessage = {
      ...(isTextRef(result) ? { content: toSource(result), text: result } : { content: result }),
      sessionId: message.sessionId,
      platform: message.platform,
      source: 'command',
    };
    const gatewayService = gateway.present ? gateway.use : undefined;
    if (gatewayService) await gatewayService.dispatchOutbound(out);
    else await events.use.emit('outbound:message', out);
    return out;
  }

  // ===== 意图确认：人亲手输入的指令，在同一会话里当面问发出者本人 =====
  //
  // 声明了 confirm 的指令执行前问（守卫的 confirmIntent），处理函数执行到一半也能问（argv.session.confirm），同一个入口。
  // 只认这个人在这个会话里的下一条消息（带 source 的注入不认）：y、yes 或审批卡的批准词（answerWordOf）为确认，其余取消，
  // 这条回复吞掉、不往下走；
  // 时限内不回也取消。问的是「确定要这么做吗」，不是 owner 审批：非 owner 的发出者本人确认即可。
  const INTENT_TIMEOUT_MS = 30_000;
  const YES = /^\s*(?:y|yes)\s*$/i;
  /** 等回复的意图确认：键是会话与发出者；settle 结算，done 在问它的那次调用把回复发出之后兑现 */
  const intents = new Map<string, { settle: (confirmed: boolean) => void; done: Promise<void> }>();
  /**
   * 问过的一问按取消结算了、还没把回复发完的调用（兑现 done 时移出）：关闭时等它们。取消可以先于本插件关闭，这时它已不在
   * intents 里：停机时先关的权限插件、撤回登记的那一层交来的信号断开，在等的这一问先一步作废
   */
  const cancelled = new Set<Promise<void>>();
  const intentKey = (m: IncomingMessage) => `${m.sessionId}\n${m.platform}\n${m.userId}`;

  /**
   * 向这条消息的发出者问 question，之后接上怎么回与时限；done 是问它的那次调用发完回复。同一个人在同一会话里前一问还在等（几条
   * 不排队的指令接连在问）时，前一问先按取消结算，与时限到了一样：他的下一条回复只算最后问的这一问，表里也只留它。给了 signal
   * 的（执行守卫交来的），它断开时同样按取消结算，交来时已断开的不问
   */
  function askIntent(
    message: IncomingMessage,
    done: Promise<void>,
  ): (question: string | TextRef, signal?: AbortSignal) => Promise<boolean> {
    return (question, signal) =>
      new Promise<boolean>(resolve => {
        if (signal?.aborted) {
          resolve(false);
          return;
        }
        const key = intentKey(message);
        intents.get(key)?.settle(false);
        const entry = {
          settle: (confirmed: boolean) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', cancel);
            if (intents.get(key) === entry) intents.delete(key);
            if (!confirmed) {
              cancelled.add(done);
              void done.then(() => cancelled.delete(done));
            }
            resolve(confirmed);
          },
          done,
        };
        const cancel = () => entry.settle(false);
        const timer = setTimeout(cancel, INTENT_TIMEOUT_MS);
        timer.unref?.();
        signal?.addEventListener('abort', cancel, { once: true });
        intents.set(key, entry);
        void reply(message, t('confirmIntent', { question, seconds: INTENT_TIMEOUT_MS / 1000 }));
      });
  }

  // 停用（含重载）、停机时等待中的确认按取消结算：新实例不认得它们，留到时限只会在关完之后才回「已取消」。结算时本插件登记的
  // 中间件已撤，正在等确认的那几次调用照常往下走；等它们与先前已按取消结算、还没发完回复的调用把回复发完才算关完，网关（必需，
  // 等本插件关完才关）这时还在，回复照样过出站链。只等这几次：别的在跑的指令（如触发这次停机的 /shutdown、确认过的）不等
  lifecycle.use.onDispose(async () => {
    for (const { settle } of [...intents.values()]) settle(false);
    await Promise.all(cancelled);
  }, '取消等待中的意图确认，等按取消结算的调用发完回复');

  hooks.use.middleware(INBOUND_PHASE.COMMAND, async (data, next) => {
    const { message } = data;
    const injected = message.source !== undefined;
    // 意图确认的回复与指令同用去掉两端对她的 @ 的这一份
    const { content } = message;
    const text = withoutEdgeMentions(content);
    const pending = injected ? undefined : intents.get(intentKey(message));
    if (pending) {
      pending.settle(YES.test(text) || answerWordOf(text) !== undefined);
      return;
    }
    // 带 source 又没声明 ownerApproved 的注入不是人亲手写的，与没有文字的消息一样不参与指令解析
    if (!content || (injected && !message.ownerApproved)) return next();

    const parsed = registry.parseCommand(text);
    if (!parsed) return next();

    // 排队的指令等这个会话里排在前面的都处理完再执行（执行完之前后到的不交给 agent）；等的期间会话删了的不执行、不回话
    const known = () => registry.hasMatch(parsed.name);
    const queued = known() && !registry.immediate(parsed.name, parsed.args);
    if (queued && !(await data.preceding())) return;
    // 解析到 "<prefix>foo" 但没有任何插件注册过该指令 → 当作普通消息处理
    // （归档、trigger、agent 等下游相位继续工作），避免对错字/打字噪音回显"未知指令"。
    // agent 登记的（如 /stop）随它停下撤回：写上认不出，它在重载的由网关等它回来再认一次
    if (!known()) {
      data.unknownCommand = true;
      return next();
    }
    // 人亲手输入的消息才问得到发出者；这次调用发完回复（或出错）时兑现 done
    let finish = () => {};
    const done = new Promise<void>(resolve => {
      finish = resolve;
    });
    const confirm = !injected && message.userId !== undefined ? askIntent(message, done) : undefined;

    let result: Awaited<ReturnType<CommandRegistry['run']>>;
    try {
      // 这一轮的人按 peopleOf（系统触发器注入的是建立者的名单，真人的话是发言者），与 agent 工具调用路径同语义；平台与发言者
      // 照消息原样给，回话按会话的平台
      result = await registry.run(
        parsed.name,
        {
          sessionId: message.sessionId,
          platform: message.platform,
          userId: message.userId,
          people: peopleOf(message),
          sessionType: message.sessionType,
          args: parsed.args,
          raw: parsed.raw,
          // 走到这里的注入都声明了 ownerApproved
          skipConfirm: injected,
          confirmIntent: confirm && (signal => confirm(t('confirmCommand', { command: parsed.raw }), signal)),
        },
        confirm,
      );
      if (result && !continues(result)) {
        if (injected) {
          const output = toSource(result);
          const preview = output.length > 500 ? `${output.slice(0, 500)}…` : output;
          logger.use.info(`[${message.source}] ${parsed.raw} → session=${message.sessionId} 结果:\n${preview}`);
        } else {
          await reply(message, result);
        }
      }
    } catch (err) {
      logger.use.warn(`指令执行失败: ${err}`);
      return;
    } finally {
      finish();
    }
    // 指令命中：不调用 next() —— 整个入站管道立即停止（不再进入 trigger/flow/dispatch）
    if (!continues(result)) return;
    // 排队的这一条已经经 preceding 在会话的先后里定了位置、不记进聊天记录：再往下走，它之后到的话会先于它记下
    if (queued) {
      logger.use.error(`指令 ${parsed.raw} 排队执行，交回的接着走不生效：要接着走的指令须声明 immediate`);
      return;
    }
    // 接着走：同一条消息换成交回的那段话往下走，人、发言者、来源与平台不变，之后记下、交给她的都是这段话。真人敲的预设为
    // 点名她：触发插件不再判要不要开口，流控不查冷却与限速；注入的保持注入方自带的触发类型
    message.said = saidAfterCommand(message.said, parsed.raw, result.continueWith);
    message.content = result.continueWith;
    if (!injected) message.triggerType = 'immediate';
    return next();
  });

  // ===== 内置指令 =====

  // 只列调用者能用的指令：用不了的在帮助里当作不存在
  commands.use
    .command('help [name:text]', t('helpDescription'), { policy: { level: 0, confirm: false } })
    .argument('name', t('helpName'))
    .action(async (argv, name) => {
      const path = String(name ?? '')
        .split(/[\s.]+/)
        .filter(Boolean);
      return path.length > 0 ? registry.detail(path, argv.session) : registry.overview(argv.session);
    });

  // 只给计数：逐项的检查（哪个插件为什么无法启动、缺什么服务）交给 /doctor，末尾指过去。出错的按 error 数：失败的那一刻就有值，
  // 回滚还没做完（状态仍是 deactivating）的也算
  commands.use.command('status', t('statusDescription'), { policy: { level: 0, confirm: false } }).action(async () => {
    const status = plugins.present ? plugins.use.getStatus() : undefined;
    const active = status?.filter(p => p.state === 'active').length ?? 0;
    const failed = status?.filter(p => p.failure !== undefined).length ?? 0;
    return textLines([
      t('statusTitle'),
      '',
      ...(status ? [t('statusPlugins', { active, error: failed })] : []),
      t('statusTools', { count: tools.present ? tools.use.getAll().length : 0 }),
      t('statusCommands', { count: registry.getAll().length }),
      '',
      t('statusDoctor', { prefix: registry.prefix }),
    ]);
  });

  /**
   * 请宿主关机或重启：停机一开始插件就陆续关闭，指令返回之后才发的回话发不出去。先把这一句发出去，认领它的适配器交回了投递
   * 回执的（实际发送在后台）等回执结算，最多等投递回执的上限；发没发成都照常请宿主，这条指令不另回。宿主入口由调用方先取出：
   * 宿主不提供时取它就回报失败，不先说这一句
   */
  async function sayThenRequest(
    session: Pick<IncomingMessage, 'sessionId' | 'platform'>,
    text: TextRef,
    request: () => void,
  ) {
    const out = await reply(session, text);
    if (out.delivery) await awaitDelivery(out.delivery);
    request();
    return undefined;
  }

  // 关机与重启作用到整个实例，所有会话一起下线：只有 owner
  commands.use
    .command('shutdown', t('shutdownDescription'), { policy: { level: 'owner', confirm: false } })
    .action(({ session }) => sayThenRequest(session, t('shuttingDown'), shutdown.use.shutdown));

  commands.use
    .command('restart', t('restartDescription'), { policy: { level: 'owner', confirm: false } })
    .action(({ session }) => sayThenRequest(session, t('restarting'), restart.use.restart));

  // ===== /clear —— 清空记忆 =====
  // 默认清当前会话；全局清理通过显式危险子指令 /clear all 进入，避免把高危语义藏在普通选项里。
  // 类型由处理它的插件登记（本插件登记它清的消息历史 context），-t 的可选项按登记表现取，同一类型只列一次。
  contributions.use.contribute('memory:clear-type', { id: 'context', label: t('typeContext') });

  /** 登记的清理类型，按收集次序去重：同一类型几家登记时取第一家的显示名 */
  function clearTypes(): ClearTypeContribution[] {
    if (!contributions.present) return [];
    const byId = new Map<string, ClearTypeContribution>();
    for (const { spec } of contributions.use.collect('memory:clear-type'))
      if (!byId.has(spec.id)) byId.set(spec.id, spec);
    return [...byId.values()];
  }

  type ClearScope = 'session' | 'all';
  async function runClear(
    cmdCtx: { sessionId: string },
    scope: ClearScope,
    types: string[] | undefined,
    known: readonly ClearTypeContribution[],
  ): Promise<TextRef> {
    const isGlobal = scope === 'all';
    // 预检：消息历史清不了就整条不执行。各插件的 memory:clear 中间件先于消息清理运行，放行就会清掉摘要、待办、
    // 附件等，留下「消息还在、其余已清」的半截状态。预检只决定执行与否，清理时另取当时的记忆后端
    const clearsMessages = !types || types.includes('context');
    if (clearsMessages && !memory.present) return t('noMemoryBackend', { prefix: registry.prefix });
    const clearData: HookContextMap['memory:clear'] = {
      scope,
      types,
      sessionId: cmdCtx.sessionId,
      results: [],
    };

    const run = () =>
      hooks.use.run('memory:clear', clearData, async () => {
        if (!clearsMessages) return;
        try {
          // 中间件链可能要等一阵（在途落库、向量清空与保存），期间 memory 胜者可能已更换：按此刻的胜者清理，
          // 不复用预检取到的实例，免得清到已下线的旧后端
          if (!memory.present) throw new TextError(t('memoryGone'));
          const memoryService = memory.use;
          await (isGlobal ? memoryService.clearAll() : memoryService.clearSession(cmdCtx.sessionId));
          clearData.results.push({
            source: 'memory',
            type: 'context',
            success: true,
            message: t(isGlobal ? 'historyClearedAll' : 'historyClearedSession'),
          });
        } catch (err) {
          clearData.results.push({
            source: 'memory',
            type: 'context',
            success: false,
            message: t('clearFailed', { error: textOf(err) }),
          });
        }

        // 附件、向量、人设、用户档案等子系统的清理由各自的 memory:clear 中间件处理（附件归写入它的插件）。
        // runClear 仅负责调度 hook 与处理 memory 主体。
      });
    // 清消息历史时先经网关留住这些会话里还没交给 agent 的、清成了放掉早到的，再经 agent 停下在跑的一轮、按住它们，里面跑整条清理链：这两样都在
    // 各家清理之外，不看它们在清理链上的位置
    if (clearsMessages) {
      const sessionId = isGlobal ? undefined : cmdCtx.sessionId;
      // 消息历史清成之后别家的清理才出错（如子会话没删成）的，早到的照样放掉，错误照样报
      let failure: { error: unknown } | undefined;
      await gateway.use.clearing(sessionId, async () => {
        await (agent.present
          ? agent.use.clearing(sessionId === undefined ? undefined : [sessionId], run)
          : run()
        ).catch(error => {
          failure = { error };
        });
        return historyCleared(clearData);
      });
      if (failure) throw failure.error;
    } else await run();

    // 每行就是各家的说明，成败已写在说明里
    const lines: (string | TextRef)[] = clearData.results.map(r => r.message);
    // 显式要求的类型逐个核对：没有任何一行标注该类型，就是没有已启用的插件处理它，照实说明
    for (const { id, label } of known) {
      if (!types?.includes(id) || clearData.results.some(r => r.type === id)) continue;
      lines.push(t('unhandledType', { type: label }));
    }
    return lines.length === 0 ? t('nothingCleared') : textLines(lines);
  }

  async function runClearFromOptions(argv: CommandArgv, scope: ClearScope): Promise<string | TextRef> {
    const known = clearTypes();
    let types: string[] | undefined;
    try {
      types = normalizeClearTypes(argv.options.type, known, registry.prefix);
    } catch (err) {
      return textOf(err);
    }
    return runClear({ sessionId: argv.session.sessionId }, scope, types, known);
  }

  const clearTypeOption = {
    description: t('clearTypeDescription'),
    choices: () => [
      { value: 'all', description: t('clearTypeAll') },
      ...clearTypes().map(({ id, label }) => ({ value: id, description: label })),
    ],
  };

  commands.use
    // 清空**当前会话**的记忆；确认挡住提示词注入触发的误清（需真人回一句）。例外：执行身份都是 owner 的账号的定时任务里的指令
    // 免确认（skipConfirm）。经指令解析的定时任务只有内容由人写下的（配置文件里的、定时任务页保存的）；模型经 scheduler_create_job
    // 建的不声明 ownerApproved，到点的 /clear 当普通消息交给她、不执行（安全模型「注入的文字不执行指令」）
    .command('clear', t('clearDescription'), { policy: { level: 1, confirm: true } })
    .option('type', '-t <type:string[]>', clearTypeOption)
    .example('/clear')
    .example('/clear --type context,vector')
    .example('/clear -t vector -t image')
    .example('/clear all --type all')
    .action(async argv => runClearFromOptions(argv, 'session'));

  commands.use
    // 清空全部会话，别人的会话也在内：只有 owner，要确认
    .command('clear.all', t('clearAllDescription'), { policy: { level: 'owner', confirm: true } })
    .option('type', '-t <type:string[]>', clearTypeOption)
    .action(async argv => runClearFromOptions(argv, 'all'));

  // ===== /memory copy —— 把一个记忆服务的全部内容拷到另一个 =====
  // 源与目标按 memory.list() 的标识取，各自钉在那一条登记上：拷贝途中选中的换了也不跟过去

  async function copyBetween(from: unknown, to: unknown): Promise<TextRef> {
    const providers = memory.list();
    if (providers.length === 0) return t('memoryCopyNoProviders');
    const ids = providers.map(each => each.id).join(', ');
    if (from === undefined || to === undefined || from === to) {
      return t('memoryCopyPick', { prefix: registry.prefix, providers: ids });
    }
    const [source, target] = [from, to].map(id => providers.find(each => each.id === id));
    if (!source) return t('memoryCopyUnknown', { id: String(from), providers: ids });
    if (!target) return t('memoryCopyUnknown', { id: String(to), providers: ids });
    try {
      const result = await copyMemory(source.use, target.use, { logger: logger.use });
      if (!result.copied) return t('memoryCopyTargetNotEmpty', { target: target.id, ...result.target });
      const { source: counts, unreadable, mismatch } = result;
      return textLines([
        t('memoryCopyCounts', { source: source.id, target: target.id, ...counts }),
        ...(unreadable > 0 ? [t('memoryCopyUnreadable', { count: unreadable })] : []),
        !mismatch
          ? t('memoryCopyMatched')
          : 'session' in mismatch
            ? t('memoryCopyMismatchSession', { id: mismatch.session })
            : t('memoryCopyMismatchNamespace', { id: mismatch.namespace }),
      ]);
    } catch (err) {
      return t('memoryCopyFailed', { error: textOf(err) });
    }
  }

  commands.use.command('memory', t('memoryDescription'));
  commands.use
    // 读遍一个记忆服务、写进另一个：只有 owner，要确认（同 /clear all）
    .command('memory.copy [from:string] [to:string]', t('memoryCopyDescription'), {
      policy: { level: 'owner', confirm: true },
    })
    .argument('from', t('memoryCopyFrom'))
    .argument('to', t('memoryCopyTo'))
    .action(async (_argv, from, to) => copyBetween(from, to));
}
