import { stdin as input, stdout as output } from 'node:process';
import * as readline from 'node:readline';
import {
  type Approval,
  type ApprovalAttendance,
  type ApprovalFacts,
  type ApprovalSurface,
  approvals,
  clipForCard,
  type SettledState,
  sanitizeForCard,
} from '@aalis/api-approval';
import { commands } from '@aalis/api-commands';
import { servicesBySeat, unmetDependencies } from '@aalis/api-doctor';
import { events } from '@aalis/api-events';
import { gateway } from '@aalis/api-gateway';
import { hostConfig } from '@aalis/api-host-config';
import { hostLogs } from '@aalis/api-host-logs';
import { DEFAULT_APP_NAMES, hostPaths } from '@aalis/api-host-paths';
import { i18n, localizeFor } from '@aalis/api-i18n';
import { persona } from '@aalis/api-persona';
import {
  getPlatformAdapters,
  type PlatformAdapter,
  type PlatformConnection,
  platform,
  resolvePlatformBySession,
} from '@aalis/api-platform';
import { pluginSource } from '@aalis/api-plugin-source';
import { isUnfiled, sessionManager } from '@aalis/api-session-manager';
import { sessionProtocol } from '@aalis/api-session-protocol';
import type {} from '@aalis/api-session-settings'; // declaration merging 激活点（session-settings:changed 事件）
import { storage } from '@aalis/api-storage';
import {
  type BoundOf,
  config,
  definePlugin,
  defineService,
  lifecycle,
  logger,
  optional,
  pluginsService,
  provide,
  services,
} from '@aalis/core';
import { type ConfigOf, defineConfig, parseConfig } from '@aalis/schema-config';
import { type Localized, type TextRef, textOf } from '@aalis/schema-i18n';
import type { LogEntry } from '@aalis/schema-log';
import type { MessageAttachment, OutgoingMessage } from '@aalis/schema-message';
import chalk from 'chalk';
import cliTruncate from 'cli-truncate';
import stringWidth from 'string-width';
import { ChatLog } from './chat-log.js';
import { groupSummary, languageOf, type Row, type ToolCallItem, toolLine } from './fold.js';
import { SessionView } from './session-view.js';
import { t } from './texts.js';
import type { CLIService } from './types.js';

export type { CLIService } from './types.js';

// terminal:claimed / terminal:released 是 CLI（独占终端 UI）与宿主
// console-sink 之间的协调契约：本插件发射，runtime/console-sink.ts 监听
// （同形声明在彼处亦有一份，接口合并要求两边类型一致）。
declare module '@aalis/api-events' {
  interface AalisEvents {
    'terminal:claimed': [owner: string];
    'terminal:released': [owner: string];
  }
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const cli = defineService<CLIService>('cli');

// ===== 插件元数据 =====

const name = '@aalis/plugin-cli';

const configSchema = defineConfig({
  sessionId: {
    type: 'string',
    label: t('sessionIdLabel'),
    default: 'cli-default',
    onInvalid: 'error',
    description: t('sessionIdDescription'),
  },
  lastView: {
    type: 'string',
    label: t('lastViewLabel'),
    default: 'chat',
    description: t('lastViewDescription'),
  },
  prompt: { type: 'string', label: t('promptLabel'), default: 'You', description: t('promptDescription') },
  maxLogEntries: {
    type: 'number',
    label: t('maxLogEntriesLabel'),
    default: 50000,
    description: t('maxLogEntriesDescription'),
  },
  startupView: {
    type: 'select',
    label: t('startupViewLabel'),
    default: 'last',
    description: t('startupViewDescription'),
    options: [
      { label: t('viewLast'), value: 'last' },
      { label: t('viewChat'), value: 'chat' },
      { label: t('viewLogs'), value: 'logs' },
      { label: t('viewStatus'), value: 'status' },
      { label: t('viewHelp'), value: 'help' },
    ],
  },
});

type CLIView = 'chat' | 'logs' | 'status' | 'help';

type CLIConfig = Omit<ConfigOf<typeof configSchema>, 'lastView'> & { lastView: CLIView };

/** 本地终端身份：物理访问即运维者本人。接审批面、接会话协议都以它 */
const CONSOLE = { platform: 'cli', userId: 'console' };

// ===== 插件入口 =====

// platform 既被本插件提供又被状态页枚举，只能是可选依赖：required 会让激活等一个由自己提供的服务。
const uses = {
  events,
  /**
   * 终端里敲的那行经 inbound:message 交给网关，由它交给 agent。必需：交出的消息只有网关收，它不在时这一行显示成发出、没人收，
   * 聊天记录里也没有；本插件随网关停下、网关回来再起
   */
  gateway,
  logger,
  lifecycle,
  config,
  provide,
  services,
  hostConfig: optional(hostConfig),
  /** 头部、欢迎行与没有人设名时的署名写应用的显示名；缺席时按缺省 */
  paths: optional(hostPaths),
  /** 日志页：订阅时补发最近的历史（启动期的也在里面），之后接实时 */
  logs: optional(hostLogs),
  platform: optional(platform),
  storage: optional(storage),
  persona: optional(persona),
  /** 登记 cli 审批面：终端界面在场时审批推到这里，应答记在这个登记身份名下 */
  approvals: optional(approvals),
  /** 欢迎行下面的指路：有没有插件无法启动，插件状态变了就重画 */
  plugins: pluginsService,
  /** 欢迎行下面的指路：/doctor 在不在 */
  commands: optional(commands),
  /** 欢迎行下面的指路：没在跑的插件会提供什么只有包清单认得出；宿主不提供插件来源时认不出 */
  source: optional(pluginSource),
  /** 发出入站之前给配置的会话建档，创建来源写 cli 审批面的登记名 */
  sessionManager: optional(sessionManager),
  /** 界面文字按全局层的语言显示；缺席时按原文 */
  i18n: optional(i18n),
  /** 聊天区她的输出取会话协议里本会话的条目；缺席时只写整条回复 */
  sessionProtocol: optional(sessionProtocol),
};
type Caps = BoundOf<typeof uses>;

/** TUI 实际用到的能力：界面层不碰配置解析、服务发布与存储 */
type TuiCaps = Pick<
  Caps,
  | 'events'
  | 'logger'
  | 'lifecycle'
  | 'services'
  | 'hostConfig'
  | 'paths'
  | 'platform'
  | 'persona'
  | 'plugins'
  | 'commands'
  | 'source'
  | 'sessionManager'
  | 'sessionProtocol'
>;

/** 按全局层的语言渲染给人看的值（i18n 缺席或渲染抛错时按原文） */
type Localize = <T>(value: T) => Localized<T>;

export default definePlugin({
  name,
  displayName: t('displayName'),
  subsystem: 'platform',
  configSchema,
  uses,
  apply: startCli,
});

function startCli(caps: Caps): void {
  const { config, events, logger } = caps;
  const cfg = parseConfig(configSchema, config.use, logger.use);
  const cliConfig: CLIConfig = {
    prompt: cfg.prompt,
    sessionId: cfg.sessionId,
    startupView: cfg.startupView,
    lastView: parseView(cfg.lastView, 'chat'),
    maxLogEntries: Math.max(1000, cfg.maxLogEntries || configSchema.maxLogEntries.default),
  };

  const sessionId = cliConfig.sessionId;
  const approvalSurface = caps.approvals.use.registerSurface('cli');
  let tui: CliTui | null = null;

  /** i18n 渲染界面文字抛错时告警过了：之后再出错不再告警 */
  let renderWarned = false;
  const onRenderError = (err: unknown) => {
    if (renderWarned) return;
    renderWarned = true;
    logger.use.warn('按全局层的语言渲染界面文字出错，按原文显示（之后再出错不再告警）:', err);
  };
  // 终端是 owner 自己看的：界面文字按全局层的语言，不看终端会话自己的语言设置（聊天输出已由网关按会话渲染）。终端不做
  // Markdown 转义
  const localize: Localize = value => localizeFor(caps.i18n, value, { host: true }, { onError: onRenderError });

  const adapter: PlatformAdapter = {
    adapterName: 'CLI',
    platform: 'cli',
    // 终端界面在跑才有连接；后台运行（非 TTY）或接管终端失败时没有连接，不是离线
    getConnections(): PlatformConnection[] {
      return tui?.isRunning() ? [{ id: sessionId, platform: 'cli', status: 'online' }] : [];
    },
    // sessionId 由配置直接给出，只接管这一个会话
    canHandle(sid: string): boolean {
      return sid === sessionId;
    },
    async sendMessage(_sessionId: string, content: string): Promise<void> {
      if (tui) tui.pushAssistant(content);
      else logger.use.info(`[cli] ${content}`);
    },
  };

  caps.provide.use(platform, adapter);

  const cliService: CLIService = {
    getSessionId: () => sessionId,
    isRunning: () => tui?.isRunning() ?? false,
  };
  caps.provide.use(cli, cliService);

  // 附件：终端就是这个会话的平台，显示不了图片本身，写一行说明（类型、名称、大小、本机路径），写出即算送达并照常归档。
  // 路径在支持超链接的终端里可以点开。类型的显示名取本插件字典（归档协议的类别占位符不当显示名）
  const attachmentStorage = caps.storage.use;
  async function attachmentLine(att: MessageAttachment): Promise<string> {
    const label = `[${localize(t('attachmentKind', { kind: att.kind }))}]`;
    if (/^https?:\/\//i.test(att.data)) return `${label} ${att.name ?? ''} ${att.data}`.replace(/\s+/g, ' ').trim();
    if (att.data.startsWith('data:') && att.data.includes(';base64,')) {
      const bytes = Math.floor(((att.data.length - att.data.indexOf(',') - 1) * 3) / 4);
      return `${label} ${att.name ?? localize(t('inlineData'))} · ${localize(t('size', { bytes }))}`;
    }
    let path = att.data;
    let size = '';
    try {
      path = await attachmentStorage.resolveLocalPath(att.data, 'read');
      size = localize(t('size', { bytes: (await attachmentStorage.stat(att.data)).size }));
    } catch {
      // 取不到本机路径时照写存储地址
    }
    return [`${label} ${att.name ?? path.split('/').pop() ?? ''}`, size, path].filter(Boolean).join(' · ');
  }
  /**
   * 写到终端：她回复的正文由会话协议的条目画，终端订着这个会话时不再写一遍（订阅在途时等它落定再定）；没订上（会话服务不在、
   * 会话还没建档）时整条写出。系统与指令消息照常写。附件消息的文字先写（非空时），再依次写各附件
   */
  async function write(msg: OutgoingMessage, attachments: MessageAttachment[]): Promise<void> {
    const drawn = msg.source === 'agent' && (await tui?.drawsReplies()) === true;
    if (!drawn && (attachments.length === 0 || msg.content.trim()))
      await adapter.sendMessage(msg.sessionId, msg.content);
    for (const att of attachments) await adapter.sendMessage(msg.sessionId, await attachmentLine(att));
  }

  events.use.on('outbound:message', msg => {
    if (msg.sessionId !== sessionId) return;
    const attachments = (msg.attachments ?? []).map(att => ({ ...att }));
    // 由条目画的正文不再写，其余照常显示。content 已由网关按会话的语言渲染（网关缺席时是原文）
    const written = write(msg, attachments);
    // 出站的平台另有在场的适配器（如 owner 从 WebUI 驱动这个会话）由那个平台认领并记进历史；回执已被别的入口认领的不覆盖。
    // 这两种照样写到终端，不认领、不发 outbound:delivered，免得再记一份。平台没有适配器的（如工作流注入的）由终端认领
    const handedOff =
      msg.platform !== adapter.platform && getPlatformAdapters(caps.platform).some(a => a.platform === msg.platform);
    if (handedOff || msg.delivery) {
      written.catch(err => logger.use.warn('[cli] 写到终端失败:', err));
      return;
    }
    // 写出即算送达，同步认领回执（等送达结果的发送方要等它）；写不出时回执交出原因。送达之后发 outbound:delivered，存档据此把
    // 不是她回复的文字与发出的附件记进历史
    msg.delivery = written.then(
      () => {
        void events.use.emit('outbound:delivered', { ...msg, attachments, delivery: undefined });
        return { ok: true as const };
      },
      err => ({ ok: false as const, error: textOf(err) }),
    );
  });

  // 非交互终端（日志重定向 / 容器 / systemd）：不接管终端、不画界面，控制台日志照常走 stdout；
  // 服务仍在线（平台枚举不受影响），出站消息退化为日志（见 sendMessage）。
  if (!output.isTTY || !input.isTTY) {
    logger.use.info('stdin/stdout 非 TTY，CLI 界面未启动');
    return;
  }
  // 自己起来就接管终端，不等别的插件：一个插件启动卡住时终端照样能用
  const started = new CliTui(caps, cliConfig, sessionId, approvalSurface, localize);
  // 先挂上再接管：接管时画的第一帧里平台连接已是在线
  tui = started;
  // 接管到一半出错（如切原始模式时终端已经不在）：经 stop 撤回已做的各步（宣告的接管归还、备用屏退出），之后与没有终端可接管时
  // 一样：不画界面、不订日志，发往 cli 会话的消息退化为一行日志。原因在归还之后记：控制台恢复输出才打得出来。插件照常在线
  try {
    started.start();
  } catch (err) {
    started.stop();
    tui = null;
    logger.use.error('接管终端失败:', err);
    return;
  }
  // 日志页的内容从接管起订阅：先补发最近 2000 条（激活之前的也在其中），之后实时接着送，seq 连续
  caps.logs.use.subscribe(entry => started.appendLog(entry), { history: 2000 });
}

function parseView(value: unknown, fallback: CLIView): CLIView {
  return value === 'chat' || value === 'logs' || value === 'status' || value === 'help' ? value : fallback;
}

class CliTui {
  private view: CLIView;
  private previousView: CLIView = 'chat';
  /** 非 chat 视图期间进入聊天区的条数（确认提示、回复）；header 的 CHAT 页签带计数，切回即清 */
  private unreadChat = 0;
  private running = false;
  private inputLine = '';
  private cursor = 0;
  private history: string[] = [];
  private historyIndex: number | null = null;
  /** 提交的行依次投递：会话缺档时要先等建档，后一行不能越过前一行先发出 */
  private delivering: Promise<void> = Promise.resolve();
  /** 已告警过配置的会话 id 由别的平台适配器认领 */
  private warnedForeign = false;
  private readonly log = new ChatLog();
  /** 连续的工具调用全部展开（Ctrl+O）；不存配置，重启回到收起 */
  private expanded = false;
  /** 经会话协议订阅终端的会话，条目进聊天区 */
  private readonly session: SessionView;
  private unfollow?: () => void;
  /** 插件状态变了就重画（欢迎行下面的指路随之现算）的订阅 */
  private unwatch?: () => void;
  /** 日志页的条目：插件入口的订阅经 appendLog 一条条接着（先补发最近的一批） */
  private logLines: LogEntry[] = [];
  private logScroll = 0;
  private logWrap = false;
  private statusScroll = 0;
  private helpScroll = 0;
  private renderQueued = false;
  private closing = false;
  private readonly restoreOnExit = () => restoreTerminalState();
  /** 推到终端、还没结的审批，按推到的先后；卡上显示第一张 */
  private readonly cards: Approval[] = [];
  /** 卡上选中的应答。推出时不选：正在打字时按下的回车不会落到卡上 */
  private choice: ApprovalDecision | undefined;
  private readonly attendance: ApprovalAttendance;

  constructor(
    private caps: TuiCaps,
    private config: CLIConfig,
    private sessionId: string,
    private readonly approvalSurface: ApprovalSurface,
    private readonly localize: Localize,
  ) {
    this.view = config.startupView === 'last' ? config.lastView : config.startupView;
    // 以本地终端身份接入审批面（与输入消息的 userId 相同）。有按键才上报在场。卡上的文字按全局层的语言渲染，事实原样
    this.attendance = this.approvalSurface.attend(CONSOLE, {
      requested: approval => {
        this.cards.push(approval);
        this.queueRender();
      },
      settled: (approvalId, { state }) => this.closeCard(approvalId, tool => t(SETTLED_LINES[state], { tool })),
    });
    this.session = new SessionView(
      sessionId,
      { identity: CONSOLE, surface: approvalSurface },
      {
        item: (item, insertBefore, replace) => this.timelineChanged(this.log.upsert(item, insertBefore, replace)),
        delta: (itemId, text) => this.timelineChanged(this.log.delta(itemId, text)),
        tasks: this.queueRender,
      },
      caps.logger.use,
    );
  }

  isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    // 宣告"我接管终端"——任何写 stdout 的订阅者（runtime/console-sink 等）
    // 自行响应该事件停止写入，CLI 不直接干预日志系统。
    this.caps.events.use.emit('terminal:claimed', 'cli').catch(() => {});
    // 1049h: 进入备用屏 / 25l: 隐藏光标 / 1007h: alternate scroll——支持它的终端会把
    // 滚轮翻译成方向键，落到我们的键盘滚动路径上。不开启 SGR 鼠标上报（1000h/1006h）：
    // 终端保持原生的文本选择/复制，程序不接管任何鼠标事件。
    output.write('\x1b[?1049h\x1b[?25l\x1b[?1007h');
    output.write('\x1b[2J\x1b[H');
    readline.emitKeypressEvents(input);
    if (input.isTTY) input.setRawMode(true);
    input.resume();
    process.once('exit', this.restoreOnExit);

    // 插件状态变了（含 i18n、指令服务与诊断插件起来）：重画，欢迎行与指路按此刻的语言与插件状态现算
    this.unwatch = this.caps.plugins.use.watch(this.queueRender);
    // 她的输出取会话协议里本会话的条目：会话服务在就接上，换提供者时断开旧的、接上新的
    this.unfollow = this.caps.sessionProtocol.follow(service => this.session.attach(service));

    input.on('keypress', this.handleKeypress);
    output.on('resize', this.queueRender);
    // 设置变了（全局层的语言、终端会话的人设，在宿主配置文档或会话设置里）：界面立即按新的设置重绘。聊天区的本地行写进时定住，
    // 欢迎行与指路、她的回复与工具行随当前设置重绘
    this.caps.events.use.on('session-settings:changed', this.queueRender);
    this.caps.events.use.on('host-config:changed', this.queueRender);

    this.caps.lifecycle.use.onDispose(() => this.stop());
    this.render();
  }

  /**
   * 聊天区最前面的欢迎行，与有插件无法启动时它下面指路的一行，画的时候按此刻的语言与插件状态现算。指路的数目是失败的（按失败
   * 说明认，回滚还没做完的也算）与缺服务的（按 api-doctor 的共享判据，只在等别的插件启动的不算）之和，与 /doctor 的「失败」
   * 「未就绪」两项一致；有 doctor 指令时指向它，没有时指向日志页；数目为 0 时没有这一行
   */
  private greeting(): string[] {
    const head = chalk.gray(this.formatCont());
    const welcome =
      head + chalk.gray(this.localize(t('welcome', { app: this.appDisplayName(), key: chalk.cyan('Ctrl+G') })));
    const status = this.caps.plugins.use.getStatus();
    const source = this.caps.source;
    const unmet = unmetDependencies(status, servicesBySeat(this.caps.services.use), name =>
      source.present ? source.use.declaredProvides(name) : [],
    );
    const lacking = [...unmet.values()].filter(u => u.lacking.length > 0);
    const count = status.filter(p => p.error !== undefined).length + lacking.length;
    if (count === 0) return [welcome];
    const hint = (this.caps.commands.present ? this.caps.commands.use.has('doctor') : undefined)
      ? t('unreadyDoctor', { count, command: chalk.cyan('/doctor') })
      : t('unreadyLogs', { count, key: chalk.cyan('Ctrl+L') });
    return [welcome, head + chalk.yellow(this.localize(hint))];
  }

  stop(): void {
    if (this.closing) return;
    this.closing = true;
    this.running = false;
    this.unfollow?.();
    this.unwatch?.();
    input.off('keypress', this.handleKeypress);
    output.off('resize', this.queueRender);
    process.off('exit', this.restoreOnExit);
    restoreTerminalState();
    // 归还终端——sink 等订阅者可自行恢复
    this.caps.events.use.emit('terminal:released', 'cli').catch(() => {});
  }

  appendLog(entry: LogEntry): void {
    // 启动期起累积，渲染只访问可见窗口
    this.logLines.push(entry);
    if (this.logLines.length > this.config.maxLogEntries) this.trimLogHead();
    // 用户已主动向上滚（logScroll > 0）时，新日志到来应保持视图锚定在原历史位置，
    // 而非随 raw.length 增长把旧内容挤出可见区。logScroll === 0 表示跟随底部。
    if (this.view === 'logs' && this.logScroll > 0) this.logScroll += 1;
    if (this.view === 'logs') this.queueRender();
  }

  /** 写一段她名下的本地行（整条回复、指令回复与系统消息、附件说明） */
  pushAssistant(content: string): void {
    if (!content.trim()) return;
    this.log.append(this.formatAssistantBlock(content));
    if (this.view !== 'chat') this.unreadChat++;
    this.queueRender();
  }

  /** 她回复的正文由条目画：订着终端的会话（订阅在途时等它落定） */
  drawsReplies(): Promise<boolean> {
    return this.session.drawsReplies();
  }

  /** 条目来了：有字的回复刚出现、又不在聊天页时计一条未读 */
  private timelineChanged(fresh: boolean): void {
    if (fresh && this.view !== 'chat') this.unreadChat++;
    this.queueRender();
  }

  /** 终端会话生效的人设的名字：人设服务按这个会话取卡，与回合同一口径；没有人设服务或卡没取名时为 undefined */
  private personaName(): string | undefined {
    return this.caps.persona.present
      ? this.caps.persona.use.getPersonaName({ sessionId: this.sessionId, platform: 'cli' }) || undefined
      : undefined;
  }

  /** 应用的显示名：宿主经 host-paths 给出，不提供时按缺省 */
  private appDisplayName(): string {
    return (this.caps.paths.present ? this.caps.paths.use : DEFAULT_APP_NAMES).displayName;
  }

  /** 她的回复前的标签：人设的名字，没有人设服务或卡没取名时写应用的显示名 */
  private assistantLabel(): string {
    return `✦ ${this.personaName() ?? this.appDisplayName()}`;
  }

  /** 所有标签对齐到同一列宽，确保 │ 竖线垂直对齐 */
  private labelCol(): number {
    return Math.max(
      visibleLen(this.assistantLabel()), // assistant
      visibleLen(`❯ ${this.config.prompt}`), // user
      visibleLen('◆ System'), // system
    );
  }

  /** 把 label 右侧补空格到 labelCol 宽，再加 ` │ ` */
  private formatHead(label: string): string {
    const col = this.labelCol();
    const pad = Math.max(0, col - visibleLen(label));
    return `${label + ' '.repeat(pad)} ${chalk.gray('│')} `;
  }

  private formatCont(): string {
    const col = this.labelCol();
    return `${' '.repeat(col)} ${chalk.gray('│')} `;
  }

  private formatAssistantBlock(content: string): string[] {
    const firstHead = this.formatHead(chalk.green(this.assistantLabel()));
    const contHead = this.formatCont();
    return content.split('\n').map((line, i) => (i === 0 ? firstHead : contHead) + line);
  }

  private handleKeypress = (chunk: string, key: readline.Key): void => {
    if (!this.running) return;
    // 卡片只接它推出之后的按键：这次按键让终端变为在场而补推来的卡，owner 还没看到，这次按键照常处理
    const carded = this.cards.length > 0;
    // 终端有输入即在场：最近一次按键在审批服务的时限内，审批就推到这里
    this.attendance.presence(true);

    if (key.ctrl && key.name === 'c') {
      this.stop();
      process.kill(process.pid, 'SIGINT');
      return;
    }

    if (key.ctrl && key.name === 'l') {
      this.switchView('logs');
      return;
    }
    if (key.ctrl && key.name === 't') {
      this.switchView('chat');
      return;
    }
    if (key.ctrl && key.name === 's') {
      this.switchView('status');
      return;
    }
    if (key.ctrl && key.name === 'g') {
      this.switchView('help');
      return;
    }
    if (key.ctrl && key.name === 'o') {
      this.expanded = !this.expanded;
      this.queueRender();
      return;
    }
    if (key.name === 'escape') {
      this.switchView(this.previousView);
      return;
    }

    // 审批卡是模态的：卡在时除了上面的切换视图与退出，按键只用来应答；打字与回车不算应答，也不进输入框
    if (carded) {
      this.handleCardKey(key);
      return;
    }

    if (this.view === 'logs') {
      this.handleLogsKey(key);
      return;
    }
    if (this.view === 'status') {
      this.handleScrollKey(key, 'statusScroll');
      return;
    }
    if (this.view === 'help') {
      this.handleScrollKey(key, 'helpScroll');
      return;
    }
    if (this.view !== 'chat') return;

    // 换行快捷：Ctrl+J / Shift+Enter / Alt+Enter / 原始 \n 输入
    const isNewline =
      (key.ctrl && key.name === 'j') ||
      (key.shift && key.name === 'return') ||
      (key.meta && (key.name === 'return' || key.name === 'enter')) ||
      (!key.ctrl && !key.meta && chunk === '\n' && key.name !== 'return');
    if (isNewline) {
      this.inputLine = `${this.inputLine.slice(0, this.cursor)}\n${this.inputLine.slice(this.cursor)}`;
      this.cursor++;
      this.queueRender();
      return;
    }

    if (key.name === 'return') {
      this.submitLine();
      return;
    }
    if (key.name === 'backspace') {
      if (this.cursor > 0) {
        this.inputLine = this.inputLine.slice(0, this.cursor - 1) + this.inputLine.slice(this.cursor);
        this.cursor--;
        this.queueRender();
      }
      return;
    }
    if (key.name === 'delete') {
      if (this.cursor < this.inputLine.length) {
        this.inputLine = this.inputLine.slice(0, this.cursor) + this.inputLine.slice(this.cursor + 1);
        this.queueRender();
      }
      return;
    }
    if (key.name === 'left') {
      this.cursor = Math.max(0, this.cursor - 1);
      this.queueRender();
      return;
    }
    if (key.name === 'right') {
      this.cursor = Math.min(this.inputLine.length, this.cursor + 1);
      this.queueRender();
      return;
    }
    if (key.name === 'home') {
      this.cursor = 0;
      this.queueRender();
      return;
    }
    if (key.name === 'end') {
      this.cursor = this.inputLine.length;
      this.queueRender();
      return;
    }
    if (key.name === 'up') {
      this.recallHistory(-1);
      return;
    }
    if (key.name === 'down') {
      this.recallHistory(1);
      return;
    }

    if (!key.ctrl && !key.meta && chunk && chunk >= ' ') {
      this.inputLine = this.inputLine.slice(0, this.cursor) + chunk + this.inputLine.slice(this.cursor);
      this.cursor += chunk.length;
      this.queueRender();
    }
  };

  /** ← 选批准、→ 选拒绝，回车确定选中的一项；Ctrl+Y 直接批准、Ctrl+N 直接拒绝 */
  private handleCardKey(key: readline.Key): void {
    if (key.ctrl && (key.name === 'y' || key.name === 'n')) {
      this.answer(key.name === 'y' ? 'approve' : 'deny');
      return;
    }
    if (key.name === 'left' || key.name === 'right') {
      this.choice = key.name === 'left' ? 'approve' : 'deny';
      this.queueRender();
      return;
    }
    if (key.name === 'return' && this.choice) this.answer(this.choice);
  }

  /** 应答卡上的第一张。成功时结算同步推回、卡片随之关掉；被拒的应答（已结算、审批服务不在等）同样关卡并写明原因 */
  private answer(decision: ApprovalDecision): void {
    const card = this.cards[0];
    const reply = this.attendance.respond({ approvalId: card.id, decision, contentHash: card.contentHash });
    if (!reply.ok) this.closeCard(card.id, tool => t('answerRefused', { tool, reason: reply.message }));
  }

  /** 审批结算了：卡片关掉，聊天区留一行（line 按工具名给出这一行） */
  private closeCard(approvalId: string, line: (tool: string) => TextRef): void {
    const index = this.cards.findIndex(card => card.id === approvalId);
    if (index < 0) return;
    const [card] = this.cards.splice(index, 1);
    if (index === 0) this.choice = undefined;
    this.systemLine(line(sanitizeForCard(card.tool)));
  }

  /** 聊天区留一行系统消息（审批结算、一行没有发出） */
  private systemLine(text: TextRef): void {
    this.log.append([`${this.formatHead(chalk.yellow('◆ System'))}${this.localize(text)}`]);
    if (this.view !== 'chat') this.unreadChat++;
    this.queueRender();
  }

  private handleLogsKey(key: readline.Key): void {
    if (key.ctrl && key.name === 'w') {
      this.logWrap = !this.logWrap;
      this.logScroll = 0;
      this.queueRender();
      return;
    }
    const maxScroll = Math.max(0, this.logLines.length - 1);
    if (key.name === 'up') this.logScroll = Math.min(maxScroll, this.logScroll + 1);
    else if (key.name === 'down') this.logScroll = Math.max(0, this.logScroll - 1);
    else if (key.name === 'pageup') this.logScroll = Math.min(maxScroll, this.logScroll + 10);
    else if (key.name === 'pagedown') this.logScroll = Math.max(0, this.logScroll - 10);
    else if (key.name === 'home') this.logScroll = maxScroll;
    else if (key.name === 'end') this.logScroll = 0;
    this.queueRender();
  }

  private handleScrollKey(key: readline.Key, field: 'statusScroll' | 'helpScroll'): void {
    if (key.name === 'up') this[field] = Math.max(0, this[field] - 1);
    else if (key.name === 'down') this[field] = this[field] + 1;
    else if (key.name === 'pageup') this[field] = Math.max(0, this[field] - 10);
    else if (key.name === 'pagedown') this[field] = this[field] + 10;
    else if (key.name === 'home') this[field] = 0;
    // End = 到底部：给个越界大值，由 renderBody 的写回钳制落到最后一屏
    else if (key.name === 'end') this[field] = Number.MAX_SAFE_INTEGER;
    this.queueRender();
  }

  private submitLine(): void {
    const text = this.inputLine.trim();
    this.inputLine = '';
    this.cursor = 0;
    this.historyIndex = null;
    this.queueRender();
    if (!text) return;

    this.history.push(text);
    if (this.history.length > 100) this.history.shift();
    const firstHead = this.formatHead(chalk.cyan(`❯ ${this.config.prompt}`));
    const contHead = this.formatCont();
    this.log.append(text.split('\n').map((line, i) => (i === 0 ? firstHead : contHead) + line));

    // 指令解析已统一到全局 inbound:command 相位（plugin-commands）。
    // 适配器不再内联解析：未注册命令被放行为普通消息进入 agent，命中命令
    // 由该相位执行并经 outbound:message 回送渲染到 TUI，与 onebot/webui 一致。
    // shutdown/restart 的 TUI 清理由 lifecycle.onDispose(() => this.stop()) 兜底。
    // 一行没发出去不挡后面的行
    this.delivering = this.delivering.then(() => this.deliver(text)).catch(err => this.notSent(err));
  }

  /**
   * 一行没发出去：记 warn，聊天区留一行写明原因。配置的会话删过、不会再回来的（会话管理不再按这个 id 建档），原因写成去改配置里的
   * sessionId
   */
  private notSent(err: unknown): void {
    this.caps.logger.use.warn('终端消息没有发出:', err);
    const sm = this.caps.sessionManager;
    const retired = sm.present && sm.use.isRetired(this.sessionId);
    this.systemLine(t('notSent', { reason: retired ? t('sessionRetired', { session: this.sessionId }) : textOf(err) }));
  }

  /**
   * 发出一行。会话在入站之前建档、写创建来源：入站时会话表里已有它、带着创建来源，网关判房间类别时认得出是 owner 自己的
   * 会话；按固定 id 建档的会话被删后下一条消息照样补建，配置的是 id 由会话管理给的会话（网页新建的）时，它删掉之后会话管理
   * 不再按这个 id 建档、抛错，这一行没有发出（见 notSent）。已有的记录只有按 id 兜底建档留下的空记录（没有创建来源与出生平台，如会话被删后
   * 定时任务在它里面派了子任务）补写创建来源，其余不动。配置的 id 由别的平台适配器认领（配错了）时不建档、不写创建来源：配错的 id 不能把
   * 别人的窗口变成 owner 自己的会话。userId 'console'：本地终端身份（物理访问 = 运维者本人），命中 authority 的
   * cli:console owner 快速通道；缺省 userId 会被当成匿名回退 defaultAuthority
   */
  private async deliver(text: string): Promise<void> {
    const sm = this.caps.sessionManager.present ? this.caps.sessionManager.use : undefined;
    const session = sm?.getSession(this.sessionId);
    const unfiled = !session || isUnfiled(session);
    if (sm && unfiled && !(await this.claimedElsewhere())) {
      await sm.ensureSession(this.sessionId, {}, { createdFrom: this.approvalSurface.name });
    }
    // 订上这个会话再发：这一轮的条目从头画进聊天区
    await this.session.ensureSubscribed();
    await this.caps.events.use.emit('inbound:message', {
      content: text,
      sessionId: this.sessionId,
      platform: 'cli',
      userId: 'console',
    });
  }

  /** 配置的会话 id 由终端以外的平台适配器认领；第一次发现时告警 */
  private async claimedElsewhere(): Promise<boolean> {
    const { platform, logger } = this.caps;
    const others = { list: () => platform.list().filter(({ use }) => use.platform !== 'cli') };
    const owner = await resolvePlatformBySession(others, this.sessionId, logger.use);
    if (owner && !this.warnedForeign) {
      this.warnedForeign = true;
      logger.use.warn(
        `终端配置的会话 ${this.sessionId} 由平台「${owner.use.platform}」（${owner.id}）认领：终端不给它建档、` +
          '不写创建来源。改配置里的 sessionId',
      );
    }
    return owner !== undefined;
  }

  private recallHistory(delta: -1 | 1): void {
    if (this.history.length === 0) return;
    if (this.historyIndex === null) {
      if (delta > 0) return;
      this.historyIndex = this.history.length - 1;
    } else {
      this.historyIndex += delta;
      if (this.historyIndex < 0) this.historyIndex = 0;
      if (this.historyIndex >= this.history.length) {
        this.historyIndex = null;
        this.inputLine = '';
        this.cursor = 0;
        this.queueRender();
        return;
      }
    }
    this.inputLine = this.history[this.historyIndex];
    this.cursor = this.inputLine.length;
    this.queueRender();
  }

  private switchView(view: CLIView): void {
    if (view === 'chat') this.unreadChat = 0;
    if (this.view !== view) {
      this.previousView = this.view;
      this.view = view;
      this.persistLastView(view);
    }
    this.queueRender();
  }

  private persistLastView(view: CLIView): void {
    if (view === 'help') return;
    // 宿主没提供配置文档时不记：下次启动回到默认视图
    if (!this.caps.hostConfig.present) return;
    const host = this.caps.hostConfig.use;
    const pluginConfig = host.getPluginConfig(name);
    host.setPluginConfig(name, { ...pluginConfig, lastView: view });
    // 尽力而为：最后视图丢了只是下次回到默认视图，不值得让渲染路径变 async
    host.save().catch(err => this.caps.logger.use.warn('记录最后视图失败:', err));
  }

  private queueRender = (): void => {
    if (this.renderQueued) return;
    this.renderQueued = true;
    setImmediate(() => {
      this.renderQueued = false;
      this.render();
    });
  };

  private render(): void {
    if (!this.running) return;
    const width = Math.max(40, output.columns || 100);
    const height = Math.max(14, output.rows || 30);
    // 正文下面的框：有审批卡时是卡片；chat 视图是输入框，可变高度（多行输入）：内容行数 + 上下边框，最多 8 行内容；
    // 别的视图是一行视图说明（框高 3 行），在正文之后算，滚动值取正文钳制过的
    const box =
      this.cards.length > 0
        ? this.renderCard(width, height)
        : this.view === 'chat'
          ? this.renderInputBox(width, this.computeInputDisplayLines(width))
          : undefined;
    // 布局：header(1) + sep(1) + body + box + footer(1)
    const bodyHeight = Math.max(3, height - 3 - (box?.length ?? 3));
    const body = this.renderBody(width, bodyHeight);

    const out: string[] = [];
    out.push(this.renderHeader(width));
    out.push(chalk.gray(LINE_H.repeat(width)));
    out.push(...body);
    out.push(...(box ?? this.renderInputBox(width, [this.viewLine(width)])));
    out.push(this.renderFooter(width));

    output.write('\x1b[?25l\x1b[H');
    output.write(out.map(line => clearLine(line, width)).join('\n'));
    if (this.view === 'chat' && this.cards.length === 0) {
      // 计算光标在多行输入中的 (row, col)
      const { row: cRow, col: cCol } = this.cursorPosInInput();
      // 行号布局（1-based）：1=header, 2=sep, 3..2+bodyHeight=body, 之后是 inputBox(顶/中.../底), 最后是 footer
      const inputMidStartRow = 2 + bodyHeight + 1 + 1; // header+sep+body+boxTop = 1+1+bodyHeight+1，再 +1 进入第一行内容
      const screenRow = inputMidStartRow + cRow;
      const promptLen = cRow === 0 ? visibleLen(this.makePrompt()) : visibleLen(this.makeContPrompt());
      const screenCol = 2 /* │ 之后 */ + promptLen + cCol;
      output.write(`\x1b[${screenRow};${screenCol}H\x1b[?25h`);
    }
  }

  private renderHeader(width: number): string {
    // 卡没取名时写 -，同状态页
    const persona = this.personaName() ?? '-';
    const left = ` ${chalk.bold.magenta('●')} ${chalk.bold(this.appDisplayName())} ${chalk.gray('·')} ${chalk.cyan(persona)} `;
    const tabs = (['chat', 'logs', 'status', 'help'] as CLIView[])
      .map(v => {
        const label = v.toUpperCase();
        if (v === this.view) return chalk.bold.cyan(`[${label}]`);
        // 非 chat 视图期间聊天区有新内容（确认提示等）：CHAT 页签带计数高亮，切回即清
        if (v === 'chat' && this.unreadChat > 0) return chalk.bold.yellow(` ${label}(${this.unreadChat}) `);
        return chalk.gray(` ${label} `);
      })
      .join(' ');
    const status = chalk.green('● online');
    const right = ` ${tabs}  ${status} `;
    const pad = Math.max(1, width - visibleLen(left) - visibleLen(right));
    return left + ' '.repeat(pad) + right;
  }

  private renderBody(width: number, height: number): string[] {
    const raw = this.getBodyLines(width);
    // 应用滚动 / 取末尾
    let visible: string[];
    if (this.view === 'chat') {
      visible = raw.slice(-height);
    } else if (this.view === 'logs') {
      // 限制 logScroll，使最顶端日志固定在窗口顶部后无法继续向上滚动
      // （否则会出现"内容从下往上消失"的视觉错觉）
      const maxLogScroll = Math.max(0, raw.length - height);
      if (this.logScroll > maxLogScroll) this.logScroll = maxLogScroll;
      const end = Math.max(0, raw.length - this.logScroll);
      visible = raw.slice(Math.max(0, end - height), end);
    } else {
      // 写回钳制(与 logs 视图一致):按 down 越过底部时不让存储值继续累加,
      // 否则 footer 的 scroll 数字无限增大,且回滚要先消化整段越界死区
      const field = this.view === 'status' ? 'statusScroll' : 'helpScroll';
      const maxScroll = Math.max(0, raw.length - height);
      if (this[field] > maxScroll) this[field] = maxScroll;
      visible = raw.slice(this[field], this[field] + height);
    }
    while (visible.length < height) visible.push('');
    return visible.slice(0, height).map(line => clipAnsi(line, width));
  }

  private getBodyLines(width: number): string[] {
    if (this.view === 'logs') return this.getLogViewLines(width);
    if (this.view === 'status') return this.getStatusViewLines();
    if (this.view === 'help') return this.getHelpViewLines(width);
    return this.getChatViewLines(width);
  }

  private getChatViewLines(width: number): string[] {
    const inner = width - 2; // 缩进 2 列
    // 欢迎行与指路在最前，聊天区的各项接在后面。宽度感知截断为单行；超长内容直接尾部省略。
    const items = this.log
      .layout(this.session.taskRunning)
      .flatMap(part => ('lines' in part ? part.lines : this.rowLines(part.row)));
    return [...this.greeting(), ...items].map(raw => `  ${clipAnsi(raw, inner)}`);
  }

  /**
   * 条目的一行画成的行：她的正文另起一块、第一行带人设名的标签；工具调用一行，收起的一组一行（展开时这一组的工具调用各一行），
   * 都用续行的空标签头。思考、提问、通知与回合条目不画：输入回显、指令回复与附件说明是本地行，思考不显示
   */
  private rowLines(row: Row): string[] {
    if ('group' in row) {
      const calls = row.group.filter((item): item is ToolCallItem => item.kind === 'tool-call');
      if (this.expanded) return calls.map(call => this.callLine(call));
      return [this.formatCont() + chalk.gray(this.localize(groupSummary(calls)))];
    }
    const { item } = row;
    if (item.kind === 'agent-message') return item.text.trim() ? this.formatAssistantBlock(item.text) : [];
    return item.kind === 'tool-call' ? [this.callLine(item)] : [];
  }

  /** 工具调用一行：做了什么与状态，等你批准写成黄色、失败写成红色 */
  private callLine(call: ToolCallItem): string {
    const { summary, status } = toolLine(call, this.session.taskRunning, languageOf(this.localize));
    const head = this.formatCont() + chalk.gray(this.localize(summary));
    if (!status) return head;
    const paint = status.tone === 'attention' ? chalk.yellow : status.tone === 'danger' ? chalk.red : chalk.gray;
    return `${head}${chalk.gray(' · ')}${paint(this.localize(status.text))}`;
  }

  /** 日志视图的增量格式化缓存。logLines 只追加、从不改写，因此已格式化的行
   * 可以按 (width, wrap) 为键永久复用——每帧只格式化"上次之后新增"的条目，
   * 把日志页渲染从 O(全部日志) 降到 O(新增)；宽度变化 / 换行模式切换时整体
   * 失效重建（罕见操作，一次性代价）。全量历史仍然完整可翻。 */
  private logViewCache = { width: -1, wrap: false, upto: 0, lines: [] as string[], lineCounts: [] as number[] };

  private getLogViewLines(width: number): string[] {
    const c = this.logViewCache;
    if (c.width !== width || c.wrap !== this.logWrap) {
      c.width = width;
      c.wrap = this.logWrap;
      c.upto = 0;
      c.lines = [];
      c.lineCounts = [];
    }
    for (; c.upto < this.logLines.length; c.upto++) {
      const before = c.lines.length;
      this.appendLogEntryLines(c.lines, this.logLines[c.upto], width);
      c.lineCounts.push(c.lines.length - before);
    }
    return c.lines;
  }

  /** 内存环形上限：超限时从最旧丢弃约 10% 一块（摊销 O(1)），格式化缓存按 lineCounts
   * 对齐裁剪而非整体失效——避免每次裁剪都 O(全量) 重建。完整日志始终在 logs/latest.log。 */
  private trimLogHead(): void {
    const drop = Math.max(1, Math.ceil(this.config.maxLogEntries / 10));
    this.logLines.splice(0, drop);
    const c = this.logViewCache;
    const cachedDrop = Math.min(drop, c.upto);
    if (cachedDrop > 0) {
      let dropLines = 0;
      for (let i = 0; i < cachedDrop; i++) dropLines += c.lineCounts[i];
      c.lines.splice(0, dropLines);
      c.lineCounts.splice(0, cachedDrop);
    }
    c.upto = Math.max(0, c.upto - drop);
  }

  /** 把单条日志按当前宽度/换行模式格式化后追加进 lines（与 console 输出格式一致：ts LEVEL scope message）。 */
  private appendLogEntryLines(lines: string[], entry: LogEntry, width: number): void {
    const inner = width - 2;
    // LogEntry.timestamp 是完整 ISO，CLI 只需 HH:mm:ss.sss
    const ts = chalk.gray(entry.timestamp.slice(11, 23));
    const level = LEVEL_TAG[entry.level];
    const scope = chalk.magenta(entry.scope);
    const head = `${ts} ${level} ${scope} `;
    const headW = visibleLen(head);
    const msgW = Math.max(1, inner - headW);

    if (!this.logWrap) {
      // 默认：压成单行展示（避免 alternate screen 中跨行覆盖）
      const flat = sanitizeForSingleLine(entry.message);
      const msg = stringWidth(flat) <= msgW ? flat : clipExact(flat, msgW);
      lines.push(`  ${head}${msg}`);
      return;
    }

    // 换行模式：保留真实换行 + 按宽度软折行；每个续行用 contHead 缩进对齐到消息列
    const contHead = ' '.repeat(headW);
    const rawLines = entry.message
      .replace(/\r\n|\r/g, '\n')
      .replace(/\t/g, '    ')
      .split('\n');
    let isFirst = true;
    for (const raw of rawLines) {
      // 按可见宽度软折行
      const wrapped = wrapByVisibleWidth(raw, msgW);
      const segs = wrapped.length > 0 ? wrapped : [''];
      for (const seg of segs) {
        const prefix = isFirst ? head : contHead;
        lines.push(`  ${prefix}${seg}`);
        isFirst = false;
      }
    }
  }

  private getStatusViewLines(): string[] {
    const serviceNames = this.caps.services.use.names();
    const adapter = getPlatformAdapters(this.caps.platform).find(a => a.platform === 'cli');
    const connections = adapter?.getConnections?.() ?? [];
    const persona = this.personaName() ?? '-';
    const text = this.localize({
      runtime: t('statusRuntime'),
      logs: t('logCount', { count: this.logLines.length }),
      services: t('statusServices', { count: serviceNames.length }),
      connections: t('statusConnections', { count: connections.length }),
      none: t('noConnections'),
    });
    const sec = (title: string) => chalk.bold.cyan(`▎ ${title}`);
    const kv = (k: string, v: string) => `    ${chalk.gray(k.padEnd(14))} ${v}`;
    const out: string[] = [];
    out.push(sec(text.runtime));
    out.push(kv('persona', persona));
    out.push(kv('cli session', this.sessionId));
    out.push(kv('log buffer', text.logs));
    out.push('');
    out.push(sec(text.services));
    for (const s of serviceNames) out.push(`    ${chalk.green('●')} ${s}`);
    out.push('');
    out.push(sec(text.connections));
    if (connections.length === 0) out.push(`    ${chalk.gray(text.none)}`);
    else
      for (const c of connections) {
        const dot =
          c.status === 'online' ? chalk.green('●') : c.status === 'connecting' ? chalk.yellow('●') : chalk.red('●');
        out.push(`    ${dot} ${chalk.cyan(c.platform)}:${c.id} ${chalk.gray(c.status)}`);
      }
    return out.map(l => (l.length === 0 ? '' : ` ${l}`));
  }

  private getHelpViewLines(width: number): string[] {
    const help = this.localize(HELP);
    /** text 按宽度折行：第一行接在 head 后面，续行缩进到同一列 */
    const wrap = (head: string, text: string, style: (s: string) => string) => {
      const indent = ' '.repeat(visibleLen(head));
      return wrapWords(text, width - indent.length).map((seg, i) => (i === 0 ? head : indent) + style(seg));
    };
    const sec = (title: string) => wrap(` ${chalk.bold.cyan('▎')} `, title, chalk.bold.cyan);
    const row = (k: string, v: string) => wrap(`     ${chalk.cyan(k.padEnd(10))} `, v, chalk.gray);
    const out: string[] = [];
    for (const { title, rows } of help.sections) out.push(...sec(title), ...rows.flatMap(([k, v]) => row(k, v)), '');
    out.push(...sec(help.tipsTitle), ...help.tips.flatMap(tip => wrap('     ', tip, chalk.gray)));
    return out;
  }

  /** chat 以外的视图在输入框位置的说明：视图名、总行数与滚动值（正文渲染之后取，是钳制过的） */
  private viewLine(width: number): string {
    const total =
      this.view === 'logs'
        ? this.logLines.length
        : this.view === 'status'
          ? this.getStatusViewLines().length
          : this.getHelpViewLines(width).length;
    const scroll = this.view === 'logs' ? this.logScroll : this.view === 'status' ? this.statusScroll : this.helpScroll;
    return chalk.gray(this.localize(t('viewLine', { view: this.view, total, scroll })));
  }

  /** 计算输入框的多行内容（不含边框、不含 padding） */
  private computeInputDisplayLines(width: number): string[] {
    const inner = width - 2;
    const inputLines = this.inputLine.split('\n');
    const display: string[] = [];
    const promptLen = visibleLen(this.makePrompt());
    const contLen = visibleLen(this.makeContPrompt());
    const maxBody = Math.max(1, inner - Math.max(promptLen, contLen));
    for (let i = 0; i < inputLines.length; i++) {
      const head = i === 0 ? this.makePrompt() : this.makeContPrompt();
      // 宽度感知截断（CJK / emoji 占 2 列），不加省略号以免误导
      const body = clipExact(inputLines[i], maxBody);
      display.push(head + body);
    }
    // 限制最多 8 行
    if (display.length > 8) return display.slice(-8);
    return display;
  }

  /** 根据 cursor 索引计算其在多行输入中的 (row, col)，col 为终端可见列宽 */
  private cursorPosInInput(): { row: number; col: number } {
    if (this.view !== 'chat') return { row: 0, col: 0 };
    const before = this.inputLine.slice(0, this.cursor);
    const lines = before.split('\n');
    return { row: lines.length - 1, col: stringWidth(lines[lines.length - 1]) };
  }

  private renderInputBox(width: number, contentLines: string[]): string[] {
    const inner = width - 2;
    const top = chalk.gray(`${BOX_TL}${LINE_H.repeat(inner)}${BOX_TR}`);
    const mid = contentLines.map(line => `${chalk.gray(BOX_V)}${padAnsi(line, inner)}${chalk.gray(BOX_V)}`);
    const bot = chalk.gray(`${BOX_BL}${LINE_H.repeat(inner)}${BOX_BR}`);
    return [top, ...mid, bot];
  }

  /**
   * 审批卡：标题行、事实、应答项，上下边框。子会话里的审批在事实之前多一行「子任务」，写根会话以下的各级标题。卡片最多高到
   * 正文只剩 3 行：事实放不下时保留首尾几行，写明省略了多少行。事实显示前经 clipForCard 清洗，太长的保留首尾、写明省略了多少字
   */
  private renderCard(width: number, height: number): string[] {
    const card = this.cards[0];
    const inner = width - 2;
    const tool = sanitizeForCard(card.tool);
    const session = sanitizeForCard(card.sessionId);
    const text = this.localize({
      heading: t('cardHeading'),
      subject:
        this.cards.length > 1
          ? t('cardSubjectWaiting', { tool, session, count: this.cards.length - 1 })
          : t('cardSubject', { tool, session }),
      labels: FACT_LABELS,
      chain: card.chain?.map(level => level.title),
      approve: t('approve'),
      deny: t('deny'),
      keys: t('cardKeys'),
    });
    const title = `${chalk.bold.yellow(text.heading)} ${text.subject}`;
    const rows = cardFacts(card.facts, text.chain, text.labels);
    const labelWidth = Math.max(0, ...rows.map(([label]) => visibleLen(label)));
    const clipped = (value: string) => {
      const { head, omitted, tail } = clipForCard(value, CARD_FACT_LIMIT);
      return omitted === 0 ? head : `${head}${this.localize(t('charsOmitted', { count: omitted }))}${tail}`;
    };
    const facts = rows.flatMap(([label, value]) => factLines(label, labelWidth, clipped(value), inner - 2));
    const option = (decision: ApprovalDecision, label: string) =>
      this.choice === decision ? chalk.inverse(`❯ ${label}`) : `  ${label}`;
    const choices = `${option('approve', text.approve)}   ${option('deny', text.deny)}`;
    // 应答行放不下按键提示时，提示另起一行（再放不下就折行）
    const answer =
      visibleLen(`${choices}   ${text.keys}`) < inner
        ? [`${choices}   ${chalk.gray(text.keys)}`]
        : [choices, ...wrapWords(text.keys, inner - 1).map(line => chalk.gray(line))];
    // 高度：header、sep、footer 各一行，正文至少 3 行，卡片的上下边框、标题行与应答行
    const room = height - 9 - answer.length;
    const shown =
      facts.length <= room
        ? facts
        : [
            ...facts.slice(0, Math.ceil((room - 1) / 2)),
            chalk.gray(this.localize(t('linesOmitted', { count: facts.length - room + 1 }))),
            ...facts.slice(facts.length - Math.floor((room - 1) / 2)),
          ];
    const edge = chalk.yellow(BOX_V);
    return [
      chalk.yellow(`${BOX_TL}${LINE_H.repeat(inner)}${BOX_TR}`),
      ...[title, ...shown, ...answer].map(line => `${edge}${padAnsi(` ${line}`, inner)}${edge}`),
      chalk.yellow(`${BOX_BL}${LINE_H.repeat(inner)}${BOX_BR}`),
    ];
  }

  private makePrompt(): string {
    return `${chalk.cyan('❯')} ${chalk.bold(this.config.prompt)} `;
  }

  private makeContPrompt(): string {
    return `${chalk.gray('…')} ${' '.repeat(this.config.prompt.length)} `;
  }

  /** 底栏：按键记号后面写它的作用（视图名同启动视图的选项，退出同帮助页），日志页另写换行的开关；按显示宽度截到一行 */
  private renderFooter(width: number): string {
    const keys: Array<[string, TextRef]> = [
      ['^T', t('viewChat')],
      ['^L', t('viewLogs')],
      ['^S', t('viewStatus')],
      ['^G', t('viewHelp')],
      ['Esc', t('footerBack')],
      ['^C', t('helpExit')],
    ];
    const items = keys.map(([key, text]) => `${chalk.cyan(key)} ${this.localize(text)}`);
    if (this.view === 'logs') {
      const state = this.logWrap ? chalk.green(this.localize(t('wrapOn'))) : chalk.gray(this.localize(t('wrapOff')));
      items.push(`${chalk.cyan('^W')} ${this.localize(t('footerWrap', { state }))}`);
    }
    return padAnsi(chalk.gray.dim(` ${items.join(chalk.gray('  ·  '))} `), width);
  }
}

// ===== 帮助页 =====

/** 帮助页：各节的标题与「按键、作用」行，末尾一节是提示 */
const HELP = {
  sections: [
    {
      title: t('helpViews'),
      rows: [
        ['Ctrl+T', t('helpChat')],
        ['Ctrl+O', t('helpExpand')],
        ['Ctrl+L', t('helpLogs')],
        ['Ctrl+S', t('helpStatus')],
        ['Ctrl+G', t('helpHelp')],
        ['Esc', t('helpBack')],
        ['Ctrl+C', t('helpExit')],
      ],
    },
    {
      title: t('helpScrolling'),
      rows: [
        ['↑ / ↓', t('helpLine')],
        ['PgUp/Dn', t('helpPage')],
        ['Home', t('helpTop')],
        ['End', t('helpBottom')],
        ['Ctrl+W', t('helpWrap')],
      ],
    },
    {
      title: t('helpEditing'),
      rows: [
        ['Enter', t('helpSubmit')],
        ['Ctrl+J', t('helpNewline')],
        ['Shift+Ent', t('helpShiftNewline')],
        ['↑ / ↓', t('helpHistory')],
      ],
    },
    {
      title: t('helpCard'),
      rows: [
        ['← / →', t('helpChoose')],
        ['Ctrl+Y', t('approve')],
        ['Ctrl+N', t('deny')],
      ],
    },
  ],
  tipsTitle: t('helpTips'),
  tips: [t('tipLogFile'), t('tipRestore'), t('tipCommands'), t('tipKeys')],
} as const;

// ===== 审批卡 =====

type ApprovalDecision = 'approve' | 'deny';

/** 卡片结算后在聊天区留的话 */
const SETTLED_LINES = {
  approved: 'settledApproved',
  denied: 'settledDenied',
  expired: 'settledExpired',
  cancelled: 'settledCancelled',
} as const satisfies Record<SettledState, string>;

/** 每项事实显示的字数上限，超出的保留首尾 */
const CARD_FACT_LIMIT = 1000;

/** 卡上事实的标签 */
const FACT_LABELS = {
  subtask: t('factSubtask'),
  command: t('factCommand'),
  cwd: t('factCwd'),
  file: t('factFile'),
  patch: t('factPatch'),
  params: t('factParams'),
};

/**
 * 卡上的事实：标签（已按读者渲染）与原文。子会话里的审批先写来源链的各级标题（已按读者渲染），以「 › 」相接；标题里的换行与
 * 别的多行事实一样成续行，缩进到值的那一列，冒充不了带标签的一行
 */
function cardFacts(
  facts: ApprovalFacts,
  chain: string[] | undefined,
  labels: Localized<typeof FACT_LABELS>,
): Array<[label: string, text: string]> {
  const rows: Array<[string, string]> = [];
  if (chain?.length) rows.push([labels.subtask, chain.join(' › ')]);
  if (facts.command !== undefined) rows.push([labels.command, facts.command]);
  if (facts.cwd !== undefined) rows.push([labels.cwd, facts.cwd]);
  if (facts.diff) rows.push([labels.file, facts.diff.path], [labels.patch, facts.diff.patch]);
  if (Object.keys(facts.params).length > 0) rows.push([labels.params, JSON.stringify(facts.params)]);
  return rows;
}

/** 一项清洗过的事实：按换行拆开、按宽度折行；标签只在第一行，补齐到 labelWidth，续行缩进到值的那一列 */
function factLines(label: string, labelWidth: number, text: string, width: number): string[] {
  const head = `${padAnsi(chalk.gray(label), labelWidth)}  `;
  const indent = ' '.repeat(labelWidth + 2);
  return text
    .replace(/\t/g, '    ')
    .split('\n')
    .flatMap(line => wrapByVisibleWidth(line, width - indent.length))
    .map((segment, i) => (i === 0 ? head : indent) + segment);
}

// ===== 视觉常量 / 工具 =====

const LINE_H = '─';
const BOX_TL = '╭';
const BOX_TR = '╮';
const BOX_BL = '╰';
const BOX_BR = '╯';
const BOX_V = '│';

const LEVEL_TAG: Record<LogEntry['level'], string> = {
  debug: chalk.gray('DEBUG'),
  info: chalk.cyan('INFO '),
  warn: chalk.yellow('WARN '),
  error: chalk.red('ERROR'),
};

/**
 * 兜底恢复终端状态：进程在 TUI 启动后异常退出时，清理链可能来不及执行。
 * 这里关闭鼠标上报、恢复光标、退出备用屏，并关闭 raw mode。
 */
function restoreTerminalState(): void {
  try {
    if (input.isTTY) input.setRawMode(false);
  } catch {
    /* ignore */
  }
  try {
    output.write('\x1b[?1007l\x1b[?25h\x1b[?1049l');
  } catch {
    /* ignore */
  }
}

/** 终端可见宽度（处理 ANSI / CJK / emoji / 零宽字符） */
function visibleLen(s: string): number {
  return stringWidth(s);
}

/** 按终端列宽截断（保留 ANSI 颜色），尾部加省略号 */
function clipAnsi(s: string, width: number): string {
  if (width <= 0) return '';
  if (stringWidth(s) <= width) return s;
  return cliTruncate(s, width, { position: 'end', preferTruncationOnSpace: false });
}

/** 按终端列宽截断（保留 ANSI 颜色），不加省略号 — 用于输入框等所见即所得场景 */
function clipExact(s: string, width: number): string {
  if (width <= 0) return '';
  if (stringWidth(s) <= width) return s;
  return cliTruncate(s, width, { position: 'end', preferTruncationOnSpace: false, truncationCharacter: '' });
}

/**
 * 把单行字符串按可见宽度软折行（CJK 算 2 列，emoji/ANSI 不破坏）。
 * 返回若干段，每段宽度 ≤ width。空字符串返回 [''] 以保留视觉空行。
 */
/** 按宽度折行，优先在空格处断开（断处的空白去掉）：一行放不下的词（含不带空格的中日韩长句）再按宽度切 */
function wrapWords(s: string, width: number): string[] {
  if (width <= 0 || stringWidth(s) <= width) return [s];
  const lines: string[] = [];
  let line = '';
  for (const token of s.split(/(\s+)/)) {
    if (stringWidth(line + token) <= width) {
      line += token;
      continue;
    }
    if (/^\s+$/.test(token)) {
      lines.push(line);
      line = '';
      continue;
    }
    if (line.trim()) lines.push(line.trimEnd());
    const pieces = wrapByVisibleWidth(token, width);
    line = pieces.pop() ?? '';
    lines.push(...pieces);
  }
  if (line) lines.push(line);
  return lines;
}

function wrapByVisibleWidth(s: string, width: number): string[] {
  if (width <= 0) return [s];
  if (stringWidth(s) <= width) return [s];
  const segs: string[] = [];
  let remaining = s;
  // 防御：极端长字符串避免无限循环
  while (remaining.length > 0 && segs.length < 1000) {
    if (stringWidth(remaining) <= width) {
      segs.push(remaining);
      break;
    }
    // cli-truncate 在 width 处截断，得到第一段
    const head = cliTruncate(remaining, width, {
      position: 'end',
      preferTruncationOnSpace: false,
      truncationCharacter: '',
    });
    if (!head) break;
    segs.push(head);
    // 计算消耗的字符数：以可见宽度对齐，逐字符切到与 head 同等宽度
    let consumed = 0;
    let acc = 0;
    for (const ch of remaining) {
      acc += stringWidth(ch);
      consumed += ch.length;
      if (acc >= stringWidth(head)) break;
    }
    remaining = remaining.slice(consumed);
  }
  return segs.length > 0 ? segs : [''];
}

/** 按终端列宽右侧补空格 */
function padAnsi(s: string, width: number): string {
  const w = stringWidth(s);
  if (w >= width) return clipAnsi(s, width);
  return s + ' '.repeat(width - w);
}

/** 行尾补宽 + \x1b[K 清残影 */
function clearLine(s: string, width: number): string {
  return `${padAnsi(s, width)}\x1b[K`;
}

/**
 * 清洗多行 / 含控制字符的日志消息，使之可安全渲染到 alternate screen 单行内。
 * - \r\n / \r / \n 一律折叠为 ' ↵ '（可见的回车标记）
 * - \t 换为 4 个空格
 * - 其它 C0 控制字符（\x00-\x1F 除 \x1b 颜色序列）剔除
 */
function sanitizeForSingleLine(s: string): string {
  return (
    s
      .replace(/\r\n|\r|\n/g, ' ↵ ')
      .replace(/\t/g, '    ')
      // 保留 ESC（颜色），剔除其它 C0 控制字符
      // biome-ignore lint/suspicious/noControlCharactersInRegex: 需要按字面匹配 C0 控制字符以清洗终端输入
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1A\x1C-\x1F]/g, '')
  );
}
