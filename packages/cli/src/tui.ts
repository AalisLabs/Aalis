// ════════════════════════════════════════════════════════════
// 终端界面：接管终端（备用屏、原始模式），画头部、正文、输入框或审批卡、底栏。两个视图：聊天与帮助。
// 聊天区画当前会话的时间线条目与本地行；说的话经会话协议发出：还没有会话时先建一个、订上，再发；/new、/resume 换会话（见
// commands.ts）。审批按连接推来，卡片是模态的，用方向键加回车或专用快捷键应答，打字与回车不算应答；有按键才算在场。
// 界面文字按实例全局层的语言渲染（由客户端取来），帧里的文字已由会话服务渲染
// ════════════════════════════════════════════════════════════

import * as readline from 'node:readline';
import { clipForCard, sanitizeForCard } from '@aalis/api-approval';
import type { SessionNotificationParams } from '@aalis/api-session-protocol';
import { type Localized, type TextRef, textOf } from '@aalis/schema-i18n';
import chalk from 'chalk';
import cliTruncate from 'cli-truncate';
import stringWidth from 'string-width';
import { ChatLog } from './chat-log.js';
import { type LocalCommand, parseLocal, sessionRow } from './commands.js';
import { type Entry, groupSummary, languageOf, type Row, type ToolCallItem, toolLine } from './fold.js';
import {
  type Approval,
  ConnectionLost,
  type RequestFailed,
  type SessionView,
  type SessionViewSink,
  type TimelineItem,
} from './session-view.js';
import { t } from './texts.js';

/** 终端的输入：标准输入，测试里是假 TTY */
export type TerminalInput = NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(mode: boolean): unknown };

/** 终端的输出：标准输出，测试里是假 TTY */
export interface TerminalOutput {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(chunk: string): unknown;
  on(event: 'resize', listener: () => void): unknown;
  off(event: 'resize', listener: () => void): unknown;
}

/** 按此刻的语言渲染给人看的值 */
export type Localize = <T>(value: T) => Localized<T>;

interface TuiDeps {
  input: TerminalInput;
  output: TerminalOutput;
  view: SessionView;
  /** 应用的显示名：头部、欢迎行与她的回复的署名 */
  displayName: string;
  localize: Localize;
  /** 帮助页上写的连接：地址、数据目录与协议版本 */
  connection(): { address: string; data: string; protocol: string };
  /** 连着实例 */
  online(): boolean;
  /** 有按键：在场 */
  active(): void;
  /** Ctrl+C：退出终端 */
  exit(): void;
}

type View = 'chat' | 'help';

/** 输入框的提示符，也是 owner 说的话的署名 */
const PROMPT = 'You';

type Decision = Approval['options'][number];

/** 卡片结算后在聊天区留的话 */
const SETTLED_LINES = {
  approved: 'settledApproved',
  denied: 'settledDenied',
  expired: 'settledExpired',
  cancelled: 'settledCancelled',
} as const satisfies Record<SessionNotificationParams<'approval/settled'>['state'], string>;

export class Tui implements Omit<SessionViewSink, 'configChanged'> {
  private view: View = 'chat';
  private previousView: View = 'chat';
  /** 不在聊天页期间进入聊天区的条数；头部的 CHAT 页签带计数，切回即清 */
  private unreadChat = 0;
  private running = false;
  private inputLine = '';
  private cursor = 0;
  private history: string[] = [];
  private historyIndex: number | null = null;
  /** Tab 列出的候选与列出时的输入、光标：输入与光标还是那样时才显示 */
  private candidates?: { line: string; cursor: number; names: string[] };
  /** 提交的行依次发出：还没有会话时要先建、订上，后一行不能越过前一行先发出 */
  private delivering: Promise<void> = Promise.resolve();
  private readonly log = new ChatLog();
  /** /resume 最近一次列出的会话，按编号 */
  private listed: string[] = [];
  /** 连续的工具调用全部展开（Ctrl+O）；重启回到收起 */
  private expanded = false;
  private helpScroll = 0;
  private renderQueued = false;
  private readonly restoreOnExit = () => this.restoreTerminal();
  /** 推到这里、还没结的审批，按推到的先后；卡上显示第一张 */
  private readonly cards: Approval[] = [];
  /** 卡上选中的应答。推出时不选：正在打字时按下的回车不会落到卡上 */
  private choice: Decision | undefined;

  constructor(private readonly deps: TuiDeps) {}

  start(): void {
    const { input, output } = this.deps;
    this.running = true;
    // 1049h: 进入备用屏 / 25l: 隐藏光标 / 1007h: alternate scroll——支持它的终端会把滚轮翻译成方向键，落到键盘滚动路径上。
    // 不开启鼠标上报：终端保持原生的文本选择与复制
    output.write('\x1b[?1049h\x1b[?25l\x1b[?1007h');
    output.write('\x1b[2J\x1b[H');
    readline.emitKeypressEvents(input);
    input.setRawMode?.(true);
    input.resume();
    process.once('exit', this.restoreOnExit);
    input.on('keypress', this.handleKeypress);
    output.on('resize', this.queueRender);
    this.render();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    const { input, output } = this.deps;
    input.off('keypress', this.handleKeypress);
    output.off('resize', this.queueRender);
    process.off('exit', this.restoreOnExit);
    this.restoreTerminal();
    input.pause();
  }

  /** 语言或连接变了：重画 */
  readonly refresh = (): void => this.queueRender();

  /** 连接断开：推来的卡作废（连接上的审批随之撤走），重连之后还没结的会再推来 */
  disconnected(): void {
    this.cards.length = 0;
    this.choice = undefined;
    this.queueRender();
  }

  load(items: TimelineItem[]): void {
    this.log.load(items);
    this.queueRender();
  }

  item(item: TimelineItem, insertBefore?: string, replace?: boolean): void {
    this.timelineChanged(this.log.upsert(item, insertBefore, replace));
  }

  delta(itemId: string, text: string): void {
    this.timelineChanged(this.log.delta(itemId, text));
  }

  readonly tasks = (): void => this.queueRender();

  /** 推来一张审批：同一张再推来（重连之后补推）换掉旧的 */
  requested(approval: Approval): void {
    const at = this.cards.findIndex(card => card.id === approval.id);
    if (at < 0) this.cards.push(approval);
    else this.cards[at] = approval;
    this.queueRender();
  }

  settled({
    approvalId,
    state,
    forTurn,
  }: Pick<SessionNotificationParams<'approval/settled'>, 'approvalId' | 'state' | 'forTurn'>): void {
    this.closeCard(approvalId, tool => t(SETTLED_LINES[state], { tool, turn: forTurn ? 'yes' : 'no' }));
  }

  lost(sessionId: string, error: RequestFailed): void {
    this.systemLine(t('subscribeFailed', { session: sessionId, reason: error.message }));
  }

  /** 条目来了：要计未读的一项刚出现、又不在聊天页时计一条 */
  private timelineChanged(fresh: boolean): void {
    if (fresh && this.view !== 'chat') this.unreadChat++;
    this.queueRender();
  }

  /** 她的回复前的标签：应用的显示名 */
  private assistantLabel(): string {
    return `✦ ${this.deps.displayName}`;
  }

  /** 所有标签对齐到同一列宽，确保 │ 竖线垂直对齐（别人的名字更长时那一行不补） */
  private labelCol(): number {
    return Math.max(stringWidth(this.assistantLabel()), stringWidth(`❯ ${PROMPT}`), stringWidth('◆ System'));
  }

  /** 把 label 右侧补空格到 labelCol 宽，再加 ` │ ` */
  private formatHead(label: string): string {
    const pad = Math.max(0, this.labelCol() - stringWidth(label));
    return `${label + ' '.repeat(pad)} ${chalk.gray('│')} `;
  }

  private formatCont(): string {
    return `${' '.repeat(this.labelCol())} ${chalk.gray('│')} `;
  }

  /** 一块：第一行带标签，其余用续行的空标签头；没有行时不画 */
  private block(label: string, lines: string[]): string[] {
    const contHead = this.formatCont();
    return lines.map((line, i) => (i === 0 ? this.formatHead(label) : contHead) + line);
  }

  private handleKeypress = (chunk: string, key: readline.Key): void => {
    // 卡片只接它推出之后的按键：这次按键让终端变为在场而补推来的卡，owner 还没看到，这次按键照常处理
    const carded = this.cards.length > 0;
    this.deps.active();

    if (key.ctrl && key.name === 'c') {
      this.deps.exit();
      return;
    }
    if (key.ctrl && key.name === 't') {
      this.switchView('chat');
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
    if (this.view === 'help') {
      this.handleScrollKey(key);
      return;
    }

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
    if (key.name === 'tab') {
      this.complete();
      return;
    }

    if (!key.ctrl && !key.meta && chunk && chunk >= ' ') {
      this.inputLine = this.inputLine.slice(0, this.cursor) + chunk + this.inputLine.slice(this.cursor);
      this.cursor += chunk.length;
      this.queueRender();
    }
  };

  /**
   * ←、→ 在卡上的几项（批准、这一轮都批、拒绝）之间移，到头不再动，没选时 ← 选第一项、→ 选最后一项；回车确定选中的一项；
   * Ctrl+Y 直接批准、Ctrl+N 直接拒绝
   */
  private handleCardKey(key: readline.Key): void {
    if (key.ctrl && (key.name === 'y' || key.name === 'n')) {
      this.answer(key.name === 'y' ? 'approve' : 'deny');
      return;
    }
    if (key.name === 'left' || key.name === 'right') {
      const { options } = this.cards[0];
      const left = key.name === 'left';
      const at = this.choice === undefined ? -1 : options.indexOf(this.choice);
      const next = at < 0 ? (left ? 0 : options.length - 1) : at + (left ? -1 : 1);
      this.choice = options[Math.min(options.length - 1, Math.max(0, next))];
      this.queueRender();
      return;
    }
    if (key.name === 'return' && this.choice) this.answer(this.choice);
  }

  /** 应答卡上的第一张。成功时结算随之推来、卡片关掉；被拒的应答（已结算、不能批这一张、断了连接等）同样关卡并写明原因 */
  private answer(decision: Decision): void {
    const card = this.cards[0];
    this.deps.view
      .request('approval/respond', { approvalId: card.id, decision, contentHash: card.contentHash })
      .catch(err => this.closeCard(card.id, tool => t('answerRefused', { tool, reason: this.reasonOf(err) })));
  }

  /** 审批结算了：卡片关掉，聊天区留一行（line 按工具名给出这一行） */
  private closeCard(approvalId: string, line: (tool: string) => TextRef): void {
    const index = this.cards.findIndex(card => card.id === approvalId);
    if (index < 0) return;
    const [card] = this.cards.splice(index, 1);
    if (index === 0) this.choice = undefined;
    this.systemLine(line(sanitizeForCard(card.tool)));
  }

  /** 聊天区留一段系统消息（审批结算、一行没有发出、列出的会话）：一项一行，第一行带标签 */
  private systemLine(...texts: Array<TextRef | string>): void {
    this.log.append(
      this.block(
        chalk.yellow('◆ System'),
        texts.map(text => this.deps.localize(text)),
      ),
    );
    if (this.view !== 'chat') this.unreadChat++;
    this.queueRender();
  }

  private handleScrollKey(key: readline.Key): void {
    if (key.name === 'up') this.helpScroll = Math.max(0, this.helpScroll - 1);
    else if (key.name === 'down') this.helpScroll++;
    else if (key.name === 'pageup') this.helpScroll = Math.max(0, this.helpScroll - 10);
    else if (key.name === 'pagedown') this.helpScroll += 10;
    else if (key.name === 'home') this.helpScroll = 0;
    // End = 到底部：给个越界大值，由 renderBody 的写回钳制落到最后一屏
    else if (key.name === 'end') this.helpScroll = Number.MAX_SAFE_INTEGER;
    this.queueRender();
  }

  private submitLine(): void {
    const text = this.inputLine.trim();
    this.inputLine = '';
    this.cursor = 0;
    this.historyIndex = null;
    this.candidates = undefined;
    this.queueRender();
    if (!text) return;
    this.history.push(text);
    if (this.history.length > 100) this.history.shift();
    // /new、/resume、/continue 由客户端处理，别的斜杠指令同样原样发出，由实例的指令服务处理；与发出的行排在同一队里，换了会话之后
    // 的话发到新会话。一行没发出去不挡后面的行
    const command = parseLocal(text);
    this.delivering = this.delivering
      .then(() => (command ? this.local(command) : this.deliver(text)))
      .catch(err => this.notSent(err));
  }

  /**
   * Tab：光标前有字、且是某条指令写法的开头时补全指令名（分组指令的写法各级空格隔开，整段都是名字；参数不补）。候选是这条连接在
   * 当前会话里能用的指令（commands/list，同 WebUI 的指令菜单）加终端自己处理的那几条。指令随插件上下线增减、没有变更通知，所以
   * 每次按 Tab 现取；没有会话、取不到时只有终端自己的。只有一个对得上补成它加一个空格；几个对得上补到它们共同的开头，已经是时在
   * 输入行下面列出它们；对不上不变。取回之前输入或光标变了，这一次作罢
   */
  private complete(): void {
    const { inputLine: line, cursor } = this;
    const typed = line.slice(0, cursor);
    if (!typed) return;
    const { view } = this.deps;
    const sessionId = view.current();
    const fetched =
      sessionId === undefined
        ? Promise.resolve(undefined)
        : view.request('commands/list', { sessionId }).catch(() => undefined);
    void fetched.then(listing => {
      if (this.inputLine !== line || this.cursor !== cursor) return;
      const remote = listing?.commands.map(({ name }) => listing.prefix + name) ?? [];
      // 同一个写法只算一个：实例登记了与终端同名的指令时，用到的是终端自己的那条
      const names = [...new Set([...LOCAL_COMMANDS.map(([name]) => name), ...remote])]
        .filter(name => name.startsWith(typed))
        .sort();
      if (names.length === 0) return;
      let common = names[0];
      for (const name of names) while (!name.startsWith(common)) common = common.slice(0, -1);
      if (names.length === 1) common += ' ';
      if (common === typed) this.candidates = { line, cursor, names };
      else {
        this.inputLine = common + line.slice(cursor);
        this.cursor = common.length;
      }
      this.queueRender();
    });
  }

  /**
   * 客户端自己处理的指令：换会话先清空聊天区，订上之后画它快照里的条目；接着做发给当前会话，还没有会话时写用法；没成时聊天区写一行
   * 原因
   */
  private async local(command: LocalCommand): Promise<void> {
    const { view } = this.deps;
    if (command.name === 'usage') return this.usage();
    if (command.name === 'continue') {
      const sessionId = view.current();
      if (sessionId === undefined) return this.usage();
      await view
        .request('turn/resume', { sessionId })
        .catch(err => this.systemLine(t('continueFailed', { reason: this.reasonOf(err) })));
      return;
    }
    if (command.name === 'new') {
      this.log.clear();
      return view.open(undefined);
    }
    if (command.target === undefined) return this.listSessions();
    // 纯数字是最近一次列出的编号，别的是会话 id
    let sessionId = command.target;
    if (/^\d+$/.test(sessionId)) {
      const index = Number(sessionId);
      const listed = this.listed[index - 1];
      if (listed === undefined) return this.systemLine(t('resumeMissing', { index }));
      sessionId = listed;
    }
    this.log.clear();
    await view
      .open(sessionId)
      .catch(err => this.systemLine(t('subscribeFailed', { session: sessionId, reason: this.reasonOf(err) })));
  }

  /** 用法：开头一行，之后终端自己处理的指令各一行 */
  private usage(): void {
    this.systemLine(
      t('localUsage'),
      ...LOCAL_COMMANDS.map(([command, text]) => `${command}  ${this.deps.localize(text)}`),
    );
  }

  /** 列出「我的」区的前 20 个会话（排法同会话列表），记下编号 */
  private async listSessions(): Promise<void> {
    const { view } = this.deps;
    try {
      const { sessions } = await view.request('sessions/list', { section: 'owner', limit: 20 });
      this.listed = sessions.map(session => session.id);
      const current = view.current();
      this.systemLine(
        sessions.length > 0 ? t('resumeHeading') : t('resumeEmpty'),
        ...sessions.map((session, i) => sessionRow(session, i + 1, session.id === current, this.deps.localize)),
      );
    } catch (err) {
      this.systemLine(t('listFailed', { reason: this.reasonOf(err) }));
    }
  }

  /** 发出一行：还没有会话时先建一个（默认工作区）、订上，这一轮的条目从头画进聊天区 */
  private async deliver(text: string): Promise<void> {
    const { view } = this.deps;
    let sessionId = view.current();
    if (sessionId === undefined) {
      const { session } = await view.request('session/create', {});
      sessionId = session.id;
      await view.open(sessionId);
    }
    await view.request('turn/send', { sessionId, content: text });
  }

  /** 一行没发出去：聊天区留一行写明原因 */
  private notSent(err: unknown): void {
    this.systemLine(t('notSent', { reason: this.reasonOf(err) }));
  }

  /** 请求没成的原因：没连上时写明，会话服务回的错误取它的说明 */
  private reasonOf(err: unknown): string | TextRef {
    return err instanceof ConnectionLost ? t('notConnected', { app: this.deps.displayName }) : textOf(err);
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

  private switchView(view: View): void {
    if (view === 'chat') this.unreadChat = 0;
    if (this.view !== view) {
      this.previousView = this.view;
      this.view = view;
    }
    this.queueRender();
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
    const { output } = this.deps;
    const width = Math.max(40, output.columns || 100);
    const height = Math.max(14, output.rows || 30);
    // 正文下面的框：有审批卡时是卡片；聊天页是输入框，可变高度（多行输入）：内容行数 + 上下边框，最多 8 行内容；
    // 帮助页是一行视图说明（框高 3 行），在正文之后算，滚动值取正文钳制过的
    const box =
      this.cards.length > 0
        ? this.renderCard(width, height)
        : this.view === 'chat'
          ? this.renderInputBox(width, this.computeInputDisplayLines(width, height))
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
      // 光标在多行输入中的 (row, col)；行号（1 起）：1=header, 2=sep, 3..2+bodyHeight=body，之后是输入框（顶、内容、底），最后是 footer
      const { row, col } = this.cursorPosInInput();
      const screenRow = 2 + bodyHeight + 1 + 1 + row;
      const promptLen = stringWidth(row === 0 ? this.makePrompt() : this.makeContPrompt());
      const screenCol = 2 /* │ 之后 */ + promptLen + col;
      output.write(`\x1b[${screenRow};${screenCol}H\x1b[?25h`);
    }
  }

  private renderHeader(width: number): string {
    const left = ` ${chalk.bold.magenta('●')} ${chalk.bold(this.deps.displayName)} `;
    const tabs = (['chat', 'help'] as View[])
      .map(v => {
        const label = v.toUpperCase();
        if (v === this.view) return chalk.bold.cyan(`[${label}]`);
        // 不在聊天页期间聊天区有新内容：CHAT 页签带计数高亮，切回即清
        if (v === 'chat' && this.unreadChat > 0) return chalk.bold.yellow(` ${label}(${this.unreadChat}) `);
        return chalk.gray(` ${label} `);
      })
      .join(' ');
    const status = this.deps.online()
      ? chalk.green(`● ${this.deps.localize(t('online'))}`)
      : chalk.yellow(`● ${this.deps.localize(t('offline'))}`);
    const right = ` ${tabs}  ${status} `;
    const pad = Math.max(1, width - stringWidth(left) - stringWidth(right));
    return left + ' '.repeat(pad) + right;
  }

  private renderBody(width: number, height: number): string[] {
    let visible: string[];
    if (this.view === 'chat') visible = this.getChatViewLines(width).slice(-height);
    else {
      // 写回钳制：按 down 越过底部时不让存储值继续累加，否则视图说明里的 scroll 无限增大，回滚要先消化整段越界死区
      const raw = this.getHelpViewLines(width);
      this.helpScroll = Math.min(this.helpScroll, Math.max(0, raw.length - height));
      visible = raw.slice(this.helpScroll, this.helpScroll + height);
    }
    while (visible.length < height) visible.push('');
    return visible.slice(0, height).map(line => clipAnsi(line, width));
  }

  private getChatViewLines(width: number): string[] {
    const inner = width - 2; // 缩进 2 列
    const welcome = this.deps.localize(t('welcome', { app: this.deps.displayName, key: chalk.cyan('Ctrl+G') }));
    // 欢迎行在最前，聊天区的各项接在后面。宽度感知截断为单行；超长内容直接尾部省略
    const items = this.log
      .layout(this.deps.view.taskRunning)
      .flatMap(part =>
        'lines' in part
          ? part.lines
          : 'row' in part
            ? this.rowLines(part.row)
            : this.block(chalk.yellow('◆ System'), [
                this.deps.localize(t(part.interrupted ? 'turnInterruptedHint' : 'turnInterrupted')),
              ]),
      );
    return [chalk.gray(this.formatCont()) + chalk.gray(welcome), ...items].map(raw => `  ${clipAnsi(raw, inner)}`);
  }

  /**
   * 一行画成的行：说的话（她的、owner 的、别人的）与画出来的通知各成一块，第一行带标签，正文之后每个附件一行；工具调用一行，
   * 收起的一组一行（展开时这一组的工具调用各一行），都用续行的空标签头。她还没定的话（带 pending，正文是结构化输出的信封原样）
   * 只写「正在生成」。思考与会话里的一步不画
   */
  private rowLines(row: Row): string[] {
    if ('group' in row) {
      if (this.expanded) return row.group.map(call => this.callLine(call));
      return [this.formatCont() + chalk.gray(this.deps.localize(groupSummary(row.group)))];
    }
    const { item } = row;
    switch (item.kind) {
      case 'agent-message':
        return this.block(
          chalk.green(this.assistantLabel()),
          item.pending ? [chalk.gray(this.deps.localize(t('generating')))] : this.contentLines(item),
        );
      case 'user-message':
        return this.block(chalk.cyan(`❯ ${speakerName(item.speaker)}`), this.contentLines(item));
      case 'notice':
        return item.step === undefined ? this.block(chalk.yellow('◆ System'), this.contentLines(item)) : [];
      case 'tool-call':
        return [this.callLine(item)];
      default:
        return [];
    }
  }

  /** 正文的各行（只有空白的不算），之后每个附件一行：类别与名字 */
  private contentLines(item: Extract<Entry, { attachments: unknown }>): string[] {
    const text = item.text.trim() ? item.text.split('\n') : [];
    const attachments = item.attachments.map(att =>
      `[${this.deps.localize(t('attachmentKind', { kind: att.kind }))}] ${att.name ?? ''}`.trimEnd(),
    );
    return [...text, ...attachments];
  }

  /** 工具调用一行：做了什么与状态，等你批准写成黄色、失败写成红色 */
  private callLine(call: ToolCallItem): string {
    const { localize, view } = this.deps;
    const { summary, status } = toolLine(call, view.taskRunning, languageOf(localize));
    const head = this.formatCont() + chalk.gray(localize(summary));
    if (!status) return head;
    const paint = status.tone === 'attention' ? chalk.yellow : status.tone === 'danger' ? chalk.red : chalk.gray;
    return `${head}${chalk.gray(' · ')}${paint(localize(status.text))}`;
  }

  private getHelpViewLines(width: number): string[] {
    const app = this.deps.displayName;
    const help = this.deps.localize({ ...helpPage(app), connection: connectionLabels });
    /** text 按宽度折行：第一行接在 head 后面，续行缩进到同一列 */
    const wrap = (head: string, text: string, style: (s: string) => string) => {
      const indent = ' '.repeat(stringWidth(head));
      return wrapWords(text, width - indent.length).map((seg, i) => (i === 0 ? head : indent) + style(seg));
    };
    const sec = (title: string) => wrap(` ${chalk.bold.cyan('▎')} `, title, chalk.bold.cyan);
    const row = (k: string, v: string) =>
      wrap(`     ${chalk.cyan(k + ' '.repeat(Math.max(0, 10 - stringWidth(k))))} `, v, chalk.gray);
    const { address, data, protocol } = this.deps.connection();
    const out: string[] = [];
    for (const { title, rows } of help.sections) out.push(...sec(title), ...rows.flatMap(([k, v]) => row(k, v)), '');
    out.push(
      ...sec(help.connection.title),
      ...row(help.connection.address, address),
      ...row(help.connection.data, data),
      ...row(help.connection.protocol, protocol),
      '',
    );
    out.push(...sec(help.tipsTitle), ...help.tips.flatMap(tip => wrap('     ', tip, chalk.gray)));
    return out;
  }

  /** 帮助页在输入框位置的说明：视图名、总行数与滚动值（正文渲染之后取，是钳制过的） */
  private viewLine(width: number): string {
    const total = this.getHelpViewLines(width).length;
    return chalk.gray(this.deps.localize(t('viewLine', { view: this.view, total, scroll: this.helpScroll })));
  }

  /** 输入框的多行内容（不含边框、不含 padding）：输入的各行，下面是 Tab 列出的候选 */
  private computeInputDisplayLines(width: number, height: number): string[] {
    const inner = width - 2;
    const promptLen = stringWidth(this.makePrompt());
    const contLen = stringWidth(this.makeContPrompt());
    const maxBody = Math.max(1, inner - Math.max(promptLen, contLen));
    // 宽度感知截断（CJK / emoji 占 2 列），不加省略号以免误导；最多 8 行
    const display = this.inputLine
      .split('\n')
      .map((line, i) => (i === 0 ? this.makePrompt() : this.makeContPrompt()) + clipExact(line, maxBody));
    const lines = display.length > 8 ? display.slice(-8) : display;
    // 候选最多占到正文只剩 3 行：header、sep、footer、正文 3 行与输入框的上下边框共 8 行
    return [...lines, ...this.candidateLines(maxBody, height - 8 - lines.length)];
  }

  /**
   * Tab 列出的候选：输入与光标还是列出时的样子才显示。缩进到输入的那一列，两个空格隔开，一个候选不拆到两行（分组指令的写法里有
   * 空格）；最多 rows 行，放不下时末行写明省略了多少行，一行的地方也没有时不列
   */
  private candidateLines(width: number, rows: number): string[] {
    const listed = this.candidates;
    if (rows < 1 || listed?.line !== this.inputLine || listed.cursor !== this.cursor) return [];
    const packed: string[] = [];
    for (const name of listed.names) {
      const last = packed.length - 1;
      if (last >= 0 && stringWidth(`${packed[last]}  ${name}`) <= width) packed[last] += `  ${name}`;
      else packed.push(name);
    }
    const shown =
      packed.length <= rows
        ? packed
        : [...packed.slice(0, rows - 1), this.deps.localize(t('linesOmitted', { count: packed.length - rows + 1 }))];
    const indent = ' '.repeat(stringWidth(this.makePrompt()));
    return shown.map(row => indent + chalk.gray(row));
  }

  /** cursor 在多行输入中的 (row, col)，col 为终端可见列宽 */
  private cursorPosInInput(): { row: number; col: number } {
    const lines = this.inputLine.slice(0, this.cursor).split('\n');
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
   * 审批卡：标题行、谁要的、要什么人批、原因、事实、应答项，上下边框。子会话里的审批在事实之前多一行「子任务」，写根会话以下的各级标题。卡片最多高到
   * 正文只剩 3 行：事实放不下时保留首尾几行，写明省略了多少行。事实显示前经 clipForCard 清洗，太长的保留首尾、写明省略了多少字
   */
  private renderCard(width: number, height: number): string[] {
    const card = this.cards[0];
    const inner = width - 2;
    const tool = sanitizeForCard(card.tool);
    const session = sanitizeForCard(card.sessionId);
    const text = this.deps.localize({
      heading: t('cardHeading'),
      subject:
        this.cards.length > 1
          ? t('cardSubjectWaiting', { tool, session, count: this.cards.length - 1 })
          : t('cardSubject', { tool, session }),
      labels: FACT_LABELS,
      several: t('askerSeveral'),
      approver: whoCanApprove(card),
      options: { approve: t('approve'), 'approve-turn': t('approveTurn'), deny: t('deny') },
      keys: t('cardKeys'),
    });
    const title = `${chalk.bold.yellow(text.heading)} ${text.subject}`;
    const { platform, userId } = card.origin.actor;
    const rows: Array<[string, string]> = [
      [text.labels.asker, userId === '' ? text.several : `${platform}:${userId}`],
      [text.labels.approver, text.approver],
      [text.labels.reason, card.reason],
      ...(card.asks ? [[text.labels.asks, card.asks.join('；')] satisfies [string, string]] : []),
      ...cardFacts(
        card.facts,
        card.chain?.map(level => level.title),
        text.labels,
      ),
    ];
    const labelWidth = Math.max(0, ...rows.map(([label]) => stringWidth(label)));
    const clipped = (value: string) => {
      const { head, omitted, tail } = clipForCard(value, CARD_FACT_LIMIT);
      return omitted === 0 ? head : `${head}${this.deps.localize(t('charsOmitted', { count: omitted }))}${tail}`;
    };
    const facts = rows.flatMap(([label, value]) => factLines(label, labelWidth, clipped(value), inner - 2));
    const option = (decision: Decision, label: string) =>
      this.choice === decision ? chalk.inverse(`❯ ${label}`) : `  ${label}`;
    const choices = card.options.map(decision => option(decision, text.options[decision])).join('   ');
    // 应答行放不下按键提示时，提示另起一行（再放不下就折行）
    const answer =
      stringWidth(`${choices}   ${text.keys}`) < inner
        ? [`${choices}   ${chalk.gray(text.keys)}`]
        : [choices, ...wrapWords(text.keys, inner - 1).map(line => chalk.gray(line))];
    // 高度：header、sep、footer 各一行，正文至少 3 行，卡片的上下边框、标题行与应答行
    const room = height - 9 - answer.length;
    const shown =
      facts.length <= room
        ? facts
        : [
            ...facts.slice(0, Math.ceil((room - 1) / 2)),
            chalk.gray(this.deps.localize(t('linesOmitted', { count: facts.length - room + 1 }))),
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
    return `${chalk.cyan('❯')} ${chalk.bold(PROMPT)} `;
  }

  private makeContPrompt(): string {
    return `${chalk.gray('…')} ${' '.repeat(PROMPT.length)} `;
  }

  /** 底栏：按键记号后面写它的作用；按显示宽度截到一行 */
  private renderFooter(width: number): string {
    const keys: Array<[string, TextRef]> = [
      ['^T', t('viewChat')],
      ['^G', t('viewHelp')],
      ['Esc', t('footerBack')],
      ['^C', t('footerExit')],
    ];
    const items = keys.map(([key, text]) => `${chalk.cyan(key)} ${this.deps.localize(text)}`);
    return padAnsi(chalk.gray.dim(` ${items.join(chalk.gray('  ·  '))} `), width);
  }

  /** 复原终端：退出原始模式与备用屏、显示光标。进程异常退出时同样调 */
  private restoreTerminal(): void {
    const { input, output } = this.deps;
    try {
      input.setRawMode?.(false);
    } catch {
      // 终端已经不在
    }
    try {
      output.write('\x1b[?1007l\x1b[?25h\x1b[?1049l');
    } catch {
      // 终端已经不在
    }
  }
}

/** 说话人的署名：owner 写提示符，别人写昵称，没有昵称时写 id 或平台 */
const speakerName = (speaker: Extract<Entry, { kind: 'user-message' }>['speaker']): string =>
  speaker.owner ? PROMPT : (speaker.nickname ?? speaker.userId ?? speaker.platform);

// ===== 帮助页 =====

/** 终端自己处理的指令与说明：帮助页的「会话」一节与用法同一份 */
const LOCAL_COMMANDS: Array<[string, TextRef]> = [
  ['/new', t('helpNew')],
  ['/resume', t('helpResume')],
  ['/continue', t('helpContinue')],
];

/** 帮助页：各节的标题与「按键、作用」行，末尾一节是提示 */
const helpPage = (app: string) => ({
  sections: [
    {
      title: t('helpViews'),
      rows: [
        ['Ctrl+T', t('helpChat')],
        ['Ctrl+O', t('helpExpand')],
        ['Ctrl+G', t('helpHelp')],
        ['Esc', t('helpBack')],
        ['Ctrl+C', t('helpExit', { app })],
      ],
    },
    {
      title: t('helpScrolling'),
      rows: [
        ['↑ / ↓', t('helpLine')],
        ['PgUp/Dn', t('helpPage')],
        ['Home', t('helpTop')],
        ['End', t('helpBottom')],
      ],
    },
    {
      title: t('helpEditing'),
      rows: [
        ['Enter', t('helpSubmit')],
        ['Ctrl+J', t('helpNewline')],
        ['Shift+Ent', t('helpShiftNewline')],
        ['↑ / ↓', t('helpHistory')],
        ['Tab', t('helpComplete')],
      ],
    },
    {
      title: t('helpSessions'),
      rows: LOCAL_COMMANDS,
    },
    {
      title: t('helpCard'),
      rows: [
        ['← / →', t('helpChoose')],
        ['Ctrl+Y', t('approve')],
        ['Ctrl+N', t('deny')],
      ],
    },
  ] as Array<{ title: TextRef; rows: Array<[string, TextRef]> }>,
  tipsTitle: t('helpTips'),
  tips: [t('tipCommands', { app }), t('tipKeys'), t('tipRestore')],
});

/** 帮助页里连接一节的标题与各项的名字 */
const connectionLabels = {
  title: t('helpConnection'),
  address: t('connectionAddress'),
  data: t('connectionData'),
  protocol: t('connectionProtocol'),
};

// ===== 审批卡 =====

/** 每项事实显示的字数上限，超出的保留首尾 */
const CARD_FACT_LIMIT = 1000;

/** 卡上事实的标签 */
const FACT_LABELS = {
  asker: t('factAsker'),
  approver: t('factApprover'),
  reason: t('factReason'),
  asks: t('factAsks'),
  subtask: t('factSubtask'),
  command: t('factCommand'),
  cwd: t('factCwd'),
  file: t('factFile'),
  patch: t('factPatch'),
  params: t('factParams'),
};

/** 卡上「要什么人批」：几级以上或只有 owner；带着来源私聊的对方的，写他也能批 */
function whoCanApprove({ approver, holder }: Approval): TextRef {
  const who = holder && `${holder.platform}:${holder.userId}`;
  if (approver === 'owner') return who ? t('approverOwnerOrHolder', { holder: who }) : t('approverOwner');
  return who ? t('approverLevelOrHolder', { level: approver, holder: who }) : t('approverLevel', { level: approver });
}

/**
 * 卡上的事实：标签（已按读者渲染）与原文。子会话里的审批先写来源链的各级标题（已渲染），以「 › 」相接；标题里的换行与
 * 别的多行事实一样成续行，缩进到值的那一列，冒充不了带标签的一行
 */
function cardFacts(
  facts: Approval['facts'],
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

/** 把单行字符串按可见宽度软折行（CJK 算 2 列，emoji/ANSI 不破坏），每段宽度 ≤ width；空字符串返回 [''] 以保留视觉空行 */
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
