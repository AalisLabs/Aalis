// ════════════════════════════════════════════════════════════
// 终端界面：接管终端（备用屏、原始模式），画头部、正文、输入框或审批卡、底栏。两个视图：聊天与帮助。
// 聊天区画当前会话的时间线条目与本地行；说的话经会话协议发出：还没有会话时先建一个、订上，再发；/new、/resume 换会话（见
// commands.ts）。审批按连接推来，卡片是模态的，用方向键加回车或专用快捷键应答，打字和未选中时按回车不算应答；有按键才算在场。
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
import { type Entry, groupSummary, languageOf, type Row, sanitizeInline, type ToolCallItem, toolLine } from './fold.js';
import {
  type Approval,
  ConnectionLost,
  ResultUnknown,
  type SessionView,
  type SessionViewSink,
  type TimelineItem,
} from './session-view.js';
import { t } from './texts.js';

/** 终端的输入：标准输入，测试里是假 TTY */
export type TerminalInput = NodeJS.ReadableStream & { setRawMode?(mode: boolean): unknown };

/** 终端的输出：标准输出，测试里是假 TTY */
export interface TerminalOutput {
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
  /** Ctrl+C 或输入结束时退出终端 */
  exit(): void;
}

type View = 'chat' | 'help';
type SystemRow = [string, TextRef] | ReturnType<typeof sessionRow>;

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

export class Tui implements Omit<SessionViewSink, 'configChanged' | 'tasks'> {
  private view: View = 'chat';
  private previousView: View = 'chat';
  /** 不在聊天页期间进入聊天区的条数；头部的 CHAT 页签带计数，切回即清 */
  private unreadChat = 0;
  private running = false;
  private inputLine = '';
  private cursor = 0;
  private inputGeneration = 0;
  private history: string[] = [];
  private recall?: { index: number; draft: string; cursor: number };
  /** Tab 列出的候选与列出时的输入、光标：输入与光标还是那样时才显示 */
  private candidates?: { line: string; cursor: number; names: string[] };
  /** 提交的行依次发出：还没有会话时要先建、订上，后一行不能越过前一行先发出 */
  private delivering: Promise<void> = Promise.resolve();
  /** 订阅失败时，队里还没发出的消息属于失去的会话，直到下一次主动切换。 */
  private refusal?: Error;
  private readonly log = new ChatLog();
  /** /resume 最近一次列出的会话，按编号 */
  private listed: string[] = [];
  /** 连续的工具调用全部展开（Ctrl+O）；重启回到收起 */
  private expanded = false;
  private chatScroll = 0;
  private chatPage = 0;
  private helpScroll = 0;
  private renderQueued = false;
  /** undefined 表示没有粘贴，null 表示整段丢弃。 */
  private paste?: string | null;
  private shiftEnter?: string;
  /** 推到这里、还没结的审批，按推到的先后；卡上显示第一张 */
  private readonly cards: Approval[] = [];
  private cardGeneration = 0;
  private drawnGeneration = 0;
  /** 卡上选中的应答。推出时不选：正在打字时按下的回车不会落到卡上 */
  private choice: Decision | undefined;

  private readonly labelWidth: number;
  private labelCol = 0;
  private readonly assistantLabel: string;

  constructor(private readonly deps: TuiDeps) {
    this.assistantLabel = `✦ ${deps.displayName}`;
    this.labelWidth = Math.max(stringWidth(this.assistantLabel), stringWidth('◆ System'));
  }

  start(): void {
    const { input, output } = this.deps;
    this.running = true;
    // 1049h: 进入备用屏 / 25l: 隐藏光标 / 1007h: alternate scroll——支持它的终端会把滚轮翻译成方向键，落到键盘滚动路径上。
    // 2004h: 括号粘贴——终端用起止标记包住粘贴的整段，按一段文字收，其中的回车不当成发送。
    // 不开启鼠标上报：终端保持原生的文本选择与复制
    output.write('\x1b[?1049h\x1b[?25l\x1b[?1007h\x1b[?2004h');
    output.write('\x1b[2J\x1b[H');
    readline.emitKeypressEvents(input);
    input.setRawMode?.(true);
    input.once('end', this.deps.exit);
    input.resume();
    process.once('exit', this.restoreTerminal);
    process.once('SIGTERM', exitOnSigterm);
    input.on('keypress', this.handleKeypress);
    output.on('resize', this.refresh);
    this.render();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    const { input, output } = this.deps;
    input.off('end', this.deps.exit);
    input.off('keypress', this.handleKeypress);
    output.off('resize', this.refresh);
    process.off('exit', this.restoreTerminal);
    process.off('SIGTERM', exitOnSigterm);
    this.restoreTerminal();
    input.pause();
  }

  /** 连接断开：推来的卡作废（连接上的审批随之撤走），重连之后还没结的会再推来 */
  disconnected(): void {
    if (this.cards.length) {
      this.cards.length = 0;
      this.cardChanged();
    }
    this.refresh();
  }

  load(items: TimelineItem[]): void {
    this.chatScroll = 0;
    this.log.load(items);
    this.refresh();
  }

  item(item: TimelineItem, insertBefore?: string, replace?: boolean): void {
    this.timelineChanged(this.log.upsert(item, insertBefore, replace));
  }

  delta(itemId: string, text: string): void {
    this.timelineChanged(this.log.delta(itemId, text));
  }

  /** 推来一张审批：同一张再推来（重连之后补推）换掉旧的 */
  requested(approval: Approval): void {
    const at = this.cards.findIndex(card => card.id === approval.id);
    if (at < 0) this.cards.push(approval);
    else this.cards[at] = approval;
    if (this.cards[0] === approval) this.cardChanged();
    this.refresh();
  }

  settled({
    approvalId,
    state,
    forTurn,
  }: Pick<SessionNotificationParams<'approval/settled'>, 'approvalId' | 'state' | 'forTurn'>): void {
    this.closeCard(approvalId, tool => t(SETTLED_LINES[state], { tool, turn: forTurn ? 'yes' : 'no' }));
  }

  lost(sessionId: string, error: Error): void {
    this.resetInputNavigation();
    this.refusal = error;
    this.systemLine(t('subscribeFailed', { session: sessionId, reason: this.reasonOf(error) }));
  }

  /** 条目来了：要计未读的一项刚出现、又不在聊天页时计一条 */
  private timelineChanged(fresh: boolean): void {
    if (fresh && this.view !== 'chat') this.unreadChat++;
    this.refresh();
  }

  /** 把 label 右侧补空格到 labelCol 宽，再加 ` │ ` */
  private formatHead(label: string): string {
    const pad = Math.max(0, this.labelCol - stringWidth(label));
    return `${label + ' '.repeat(pad)} ${chalk.gray('│')} `;
  }

  /** 一块：第一行带标签，其余用续行的空标签头；没有行时不画 */
  private block(label: string, lines: string[], width?: number): string[] {
    const head = this.formatHead(label);
    const contHead = this.formatHead('');
    if (width !== undefined) {
      // 长昵称只占首行，续行按空标签折行。聊天区左侧还有两列缩进。
      const first = width - stringWidth(head);
      const body = width - stringWidth(contHead);
      lines = lines.flatMap((line, i) => {
        const available = i === 0 ? first : body;
        return wrapByVisibleWidth(expandTabs(line, 2 + width - available), body, available);
      });
    }
    return lines.map((line, i) => (i === 0 ? head : contHead) + line);
  }

  private handleKeypress = (chunk: string, key: readline.Key): void => {
    // 卡片只接它推出之后的按键：这次按键让终端变为在场而补推来的卡，owner 还没看到，这次按键照常处理
    const carded = this.cards.length > 0 || this.drawnGeneration !== this.cardGeneration;
    const { tooSmall } = this.size;
    this.deps.active();

    if (key.sequence?.includes('\x03')) {
      this.deps.exit();
      return;
    }
    const typing = !carded && !tooSmall && this.view === 'chat';
    // 按键解码器把 Shift+Enter 拆成前缀和 1、3、~，后缀不匹配时还原暂存的数字。
    const pending = this.shiftEnter;
    const tail = pending === undefined ? '' : pending + chunk;
    this.shiftEnter = typing && this.paste === undefined && key.sequence === '\x1b[27;2;' ? '' : undefined;
    if (tail === '1' || tail === '13') this.shiftEnter = tail;
    else if (tail === '13~') chunk = '\n';
    else if (pending && typing) this.insert(pending);
    if (this.shiftEnter !== undefined) return;
    if (key.name === 'paste-start') {
      this.paste = carded ? null : '';
      return;
    }
    if (this.paste !== undefined) {
      if (key.name === 'paste-end') {
        const text = this.paste;
        this.paste = undefined;
        if (text && typing) this.insert(text.replace(/\r\n?/g, '\n'));
      } else if (this.paste !== null && (chunk >= ' ' || chunk === '\r' || chunk === '\n' || chunk === '\t'))
        this.paste += chunk;
      return;
    }
    if (tooSmall) return;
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
      this.refresh();
      return;
    }
    if (key.name === 'escape') {
      this.switchView(this.previousView);
      return;
    }

    // 审批卡是模态的：卡在时除了上面的切换视图与退出，按键只用来应答；打字和未选中时按回车不算应答，也不进输入框
    if (carded) {
      if (this.drawnGeneration === this.cardGeneration) this.handleCardKey(key);
      return;
    }
    if (this.view === 'help') {
      this.handleScrollKey(key);
      return;
    }

    if (key.name === 'pageup' || key.name === 'pagedown') {
      this.chatScroll = Math.max(0, this.chatScroll + (key.name === 'pageup' ? this.chatPage : -this.chatPage));
      this.refresh();
      return;
    }

    // 换行快捷：Shift+Enter（CSI u 写法的 \x1b[13;2u 解码器认不出，按原序列认；\x1b[27;2;13~ 已在上面还原成 \n）、Alt+Enter，
    // 以及 Ctrl+J 与原始 \n 输入（解码器把 \n 认成 enter，chunk 就是 \n）
    const isNewline =
      key.sequence === '\x1b[13;2u' || (key.meta && (key.name === 'return' || key.name === 'enter')) || chunk === '\n';
    if (isNewline) {
      this.insert('\n');
      return;
    }

    if (key.name === 'return') {
      this.submitLine();
      return;
    }
    if (key.name === 'backspace' || key.name === 'left') {
      if (!this.cursor) return;
      const end = this.cursor;
      const start = end - (/[\uDC00-\uDFFF]/.test(this.inputLine[end - 1]) ? 2 : 1);
      this.edit(
        key.name === 'backspace' ? this.inputLine.slice(0, start) + this.inputLine.slice(end) : this.inputLine,
        start,
      );
      return;
    }
    if (key.name === 'delete' || key.name === 'right') {
      if (this.cursor === this.inputLine.length) return;
      const next = this.cursor + (this.inputLine.codePointAt(this.cursor)! > 0xffff ? 2 : 1);
      if (key.name === 'delete')
        this.edit(this.inputLine.slice(0, this.cursor) + this.inputLine.slice(next), this.cursor);
      else this.edit(this.inputLine, next);
      return;
    }
    if (key.name === 'home' || key.name === 'end') {
      this.edit(this.inputLine, key.name === 'home' ? 0 : this.inputLine.length);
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

    // 带 Ctrl 的按键 chunk 是控制字符，带 Alt 的没有 chunk
    if (chunk >= ' ') this.insert(chunk);
  };

  private insert(text: string): void {
    this.edit(
      this.inputLine.slice(0, this.cursor) + text + this.inputLine.slice(this.cursor),
      this.cursor + text.length,
    );
  }

  private edit(line: string, cursor = line.length): void {
    if (line !== this.inputLine || cursor !== this.cursor) this.inputGeneration++;
    this.inputLine = line;
    this.cursor = cursor;
    this.refresh();
  }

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
      this.refresh();
      return;
    }
    if (key.name === 'return' && this.choice) this.answer(this.choice);
  }

  /** 应答卡上的第一张。成功时结算随之推来、卡片关掉；被拒的应答（已结算、不能批这一张、断了连接等）同样关卡并写明原因 */
  private answer(decision: Decision): void {
    const card = this.cards[0];
    const generation = this.cardGeneration;
    this.deps.view
      .request('approval/respond', { approvalId: card.id, decision, contentHash: card.contentHash })
      .catch(err => {
        if (generation === this.cardGeneration)
          this.closeCard(card.id, tool => t('answerRefused', { tool, reason: this.reasonOf(err) }));
      });
  }

  private cardChanged(): void {
    this.cardGeneration++;
    this.choice = undefined;
  }

  /** 审批结算时关掉卡片，聊天区留下按工具名生成的提示。 */
  private closeCard(approvalId: string, line: (tool: string) => TextRef): void {
    const index = this.cards.findIndex(card => card.id === approvalId);
    if (index < 0) return;
    const [card] = this.cards.splice(index, 1);
    if (index === 0) this.cardChanged();
    this.systemLine(line(sanitizeForCard(card.tool)));
  }

  /** 系统提示优先在空格处折行，让指令名完整地排到下一行。 */
  private systemBlock(text: TextRef, width: number, rows: SystemRow[] = []): string[] {
    const { localize } = this.deps;
    const head = this.formatHead('');
    const indent = stringWidth(head);
    const available = width - indent;
    const body = sanitizeForCard(localize(text)).split('\n');
    const wrapped = body.flatMap(line => wrapWords(expandTabs(line, 2 + indent), available));
    const lines = this.block(chalk.yellow('◆ System'), wrapped);
    for (const row of rows) {
      if (Array.isArray(row)) {
        for (const line of wrapWords(`${row[0]}  ${localize(row[1])}`, available)) lines.push(head + line);
      } else {
        const line = row(available, localize);
        // 仅编号和状态也放不下时用上左侧空栏，过长的译文折行。
        if (stringWidth(line) > available) lines.push(...wrapWords(line, width));
        else lines.push(head + line);
      }
    }
    return lines;
  }

  /** 聊天区留一段系统消息，首行带标签。取到新语言时连同续行一起重画。 */
  private systemLine(text: TextRef, rows?: SystemRow[]): void {
    let cached: { width: number; localize: Localize; lines: string[] } | undefined;
    this.log.append(width => {
      const { localize } = this.deps;
      if (cached?.width === width && cached.localize === localize) return cached.lines;
      cached = { width, localize, lines: this.systemBlock(text, width, rows) };
      return cached.lines;
    });
    this.timelineChanged(true);
  }

  private handleScrollKey(key: readline.Key): void {
    if (key.name === 'up') this.helpScroll = Math.max(0, this.helpScroll - 1);
    else if (key.name === 'down') this.helpScroll++;
    else if (key.name === 'pageup') this.helpScroll = Math.max(0, this.helpScroll - 10);
    else if (key.name === 'pagedown') this.helpScroll += 10;
    else if (key.name === 'home') this.helpScroll = 0;
    // End = 到底部：给个越界大值，由 renderBody 的写回钳制落到最后一屏
    else if (key.name === 'end') this.helpScroll = Number.MAX_SAFE_INTEGER;
    this.refresh();
  }

  private resetInputNavigation(): void {
    this.recall = undefined;
    this.candidates = undefined;
  }

  private submitLine(): void {
    this.chatScroll = 0;
    const text = this.inputLine;
    this.edit('');
    this.resetInputNavigation();
    if (!text.trim()) return;
    this.history.push(text);
    if (this.history.length > 100) this.history.shift();
    // /new、/resume、/continue 由客户端处理，别的斜杠指令同样原样发出，由实例的指令服务处理；与发出的行排在同一队里，换了会话之后
    // 的话发到新会话。一行没发出去不挡后面的行
    const command = parseLocal(text);
    const previous = this.refusal;
    const refused = () => (this.refusal === previous ? undefined : this.refusal);
    this.delivering = this.delivering
      .then(() => {
        if (command) return this.local(command);
        const error = refused();
        if (error) throw error;
        return this.deliver(text);
      })
      .catch(err => this.systemLine(t('notSent', { reason: this.reasonOf(refused() ?? err) })));
  }

  /**
   * Tab：光标前有字、且是某条指令写法的开头时补全指令名（分组指令的写法各级空格隔开，整段都是名字；参数不补）。候选是这条连接在
   * 当前会话里能用的指令（commands/list，同 WebUI 的指令菜单）加终端自己处理的那几条。指令随插件上下线增减、没有变更通知，所以
   * 每次按 Tab 现取；没有会话、取不到时只有终端自己的。只有一个对得上补成它加一个空格；几个对得上补到它们共同的开头，已经是时在
   * 输入行下面列出它们；对不上时撤下候选，输入不变。取回之前会话、输入或光标变了，这一次作罢
   */
  private complete(): void {
    const { inputLine: line, cursor, inputGeneration: generation } = this;
    const typed = line.slice(0, cursor);
    if (!typed) return;
    const { view } = this.deps;
    const sessionId = view.current();
    const fetched =
      sessionId === undefined
        ? Promise.resolve(undefined)
        : view.request('commands/list', { sessionId }).catch(() => undefined);
    void fetched.then(listing => {
      if (generation !== this.inputGeneration || sessionId !== view.current()) return;
      const remote = listing?.commands.map(({ name }) => listing.prefix + name) ?? [];
      // 同一个写法只算一个：实例登记了与终端同名的指令时，用到的是终端自己的那条
      const names = [...new Set([...LOCAL_COMMANDS.map(([name]) => name), ...remote])]
        .filter(name => name.startsWith(typed))
        .sort();
      this.candidates = undefined;
      if (names.length === 0) return this.refresh();
      let completion = names[0];
      if (names.length === 1) completion += ' ';
      else {
        const last = names.at(-1)!;
        while (!last.startsWith(completion)) completion = completion.slice(0, -1);
        if (completion === typed) {
          this.candidates = { line, cursor, names };
          return this.refresh();
        }
      }
      this.edit(completion + line.slice(cursor), completion.length);
    });
  }

  /**
   * 客户端换会话时先清空聊天区，订上之后画快照里的条目。接着做发给当前会话，还没有会话时写用法。指令失败时在聊天区写明原因。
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
    if (command.name === 'new') return this.switchSession(undefined);
    if (command.target === undefined) return this.listSessions();
    // 纯数字是最近一次列出的编号，别的是会话 id
    let sessionId = command.target;
    if (/^\d+$/.test(sessionId)) {
      const index = Number(sessionId);
      const listed = this.listed[index - 1];
      if (listed === undefined) return this.systemLine(t('resumeMissing', { index }));
      sessionId = listed;
    }
    await this.switchSession(sessionId).catch(err => this.lost(sessionId, err));
  }

  private switchSession(sessionId: string | undefined): Promise<void> {
    this.resetInputNavigation();
    this.refusal = undefined;
    this.log.clear();
    this.refresh();
    return this.deps.view.open(sessionId);
  }

  /** 用法：标题之后逐条列出本地指令和说明 */
  private usage(): void {
    this.systemLine(t('localUsage'), LOCAL_COMMANDS);
  }

  /** 列出「我的」区的前 20 个会话（排法同会话列表），记下编号 */
  private async listSessions(): Promise<void> {
    const { view } = this.deps;
    try {
      const { sessions } = await view.request('sessions/list', { section: 'owner', limit: 20 });
      const current = view.current();
      this.systemLine(
        sessions.length > 0 ? t('resumeHeading') : t('resumeEmpty'),
        sessions.map((session, i) => sessionRow(session, i + 1, session.id === current)),
      );
      this.listed = sessions.map(session => session.id);
    } catch (err) {
      this.systemLine(t('listFailed', { reason: this.reasonOf(err) }));
    }
  }

  /**
   * 发出一行：还没有会话时先建一个（默认工作区）、订上，这一轮的条目从头画进聊天区。这一行已写给实例、回应之前断线的，实例可能
   * 已经收下：写明可能已经发出，不重发
   */
  private async deliver(text: string): Promise<void> {
    const { view } = this.deps;
    let sessionId = view.current();
    if (sessionId === undefined) {
      sessionId = (await view.request('session/create', {})).session.id;
      this.resetInputNavigation();
      this.refresh();
      await view.open(sessionId).catch(err => {
        this.lost(sessionId!, err);
        throw err;
      });
    }
    await view.request('turn/send', { sessionId, content: text }).catch(err => {
      if (!(err instanceof ResultUnknown)) throw err;
      this.systemLine(t('maybeSent', { app: this.deps.displayName }));
    });
  }

  /** 请求没成的原因：没连上时写明，会话服务回的错误取它的说明 */
  private reasonOf(err: unknown): string | TextRef {
    return err instanceof ConnectionLost ? t('notConnected', { app: this.deps.displayName }) : textOf(err);
  }

  private recallHistory(delta: -1 | 1): void {
    if (!this.recall) {
      if (delta > 0 || !this.history.length) return;
      this.recall = { index: this.history.length, draft: this.inputLine, cursor: this.cursor };
    }
    const recall = this.recall;
    recall.index = Math.max(0, recall.index + delta);
    if (recall.index === this.history.length) {
      this.recall = undefined;
      this.edit(recall.draft, recall.cursor);
    } else this.edit(this.history[recall.index]);
  }

  private switchView(view: View): void {
    if (view === 'chat') this.unreadChat = 0;
    if (this.view !== view) {
      this.previousView = this.view;
      this.view = view;
    }
    this.refresh();
  }

  readonly refresh = (): void => {
    if (!this.running || this.renderQueued) return;
    this.renderQueued = true;
    setImmediate(() => {
      this.renderQueued = false;
      this.render();
    });
  };

  private get size() {
    const { columns: width = 100, rows: height = 30 } = this.deps.output;
    return { width, height, tooSmall: width < 40 || height < 14 };
  }

  private render(): void {
    if (!this.running) return;
    const { output } = this.deps;
    const { width, height, tooSmall } = this.size;
    if (tooSmall) {
      output.write('\x1b[?25l\x1b[H\x1b[2J');
      output.write(cliTruncate(this.deps.localize(t('smallTerminal')), width));
      return;
    }
    // 除去左侧缩进和分隔符的 5 列，给正文和工具状态至少留 25 列。
    this.labelCol = Math.min(this.labelWidth, width - 30);
    const input = this.view === 'chat' && !this.cards.length ? this.inputWindow(width, height) : undefined;
    // 正文下面的框：有审批卡时是卡片；聊天页是输入框，可变高度（多行输入）：内容行数 + 上下边框，最多 8 行内容；
    // 帮助页是一行视图说明（框高 3 行），在正文之后算，滚动值取正文钳制过的
    const box =
      this.cards.length > 0 ? this.renderCard(width, height) : input ? this.renderBox(width, input.lines) : undefined;
    // 布局：header(1) + sep(1) + body + box + footer(1)
    const bodyHeight = height - 3 - (box?.length ?? 3);
    const help = this.view === 'help' ? this.getHelpViewLines(width) : undefined;
    const body = this.renderBody(width, bodyHeight, help);

    const out: string[] = [];
    out.push(this.renderHeader(width));
    out.push(chalk.gray(LINE_H.repeat(width)));
    out.push(...body);
    out.push(...(box ?? this.renderBox(width, [this.viewLine(help!.length)])));
    out.push(this.renderFooter(width));

    output.write('\x1b[?25l\x1b[H');
    output.write(out.map(line => `\x1b[K${padAnsi(line, width)}`).join('\n'));
    this.drawnGeneration = this.cardGeneration;
    if (input) output.write(`\x1b[${4 + bodyHeight + input.row};${2 + input.col}H\x1b[?25h`);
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
    const room = width - stringWidth(right);
    return room > 0 ? padAnsi(left, room) + right : cliTruncate(right, width, { position: 'start' });
  }

  private renderBody(width: number, height: number, help?: string[]): string[] {
    let visible: string[];
    if (!help) visible = this.getChatViewLines(width, height);
    else {
      // 写回钳制：按 down 越过底部时不让存储值继续累加，否则视图说明里的 scroll 无限增大，回滚要先消化整段越界死区
      this.helpScroll = Math.min(this.helpScroll, Math.max(0, help.length - height));
      visible = help.slice(this.helpScroll, this.helpScroll + height);
    }
    while (visible.length < height) visible.push('');
    return visible;
  }

  private getChatViewLines(width: number, height: number): string[] {
    const assistant = chalk.green(cliTruncate(this.assistantLabel, this.labelCol));
    this.chatPage = height;
    const parts = this.log.layout(this.deps.view.taskRunning);
    const lines: string[] = [];
    const limit = height + this.chatScroll;
    for (let i = parts.length - 1; i >= 0 && lines.length < limit; i--) {
      const part = parts[i];
      const block =
        'lines' in part
          ? part.lines(width - 2)
          : 'row' in part
            ? this.rowLines(part.row, width - 2, assistant)
            : this.systemBlock(t(part.interrupted ? 'turnInterruptedHint' : 'turnInterrupted'), width - 2);
      for (let j = block.length - 1; j >= 0 && lines.length < limit; j--) lines.push(block[j]);
    }
    if (lines.length < limit) {
      const welcome = this.deps.localize(t('welcome', { app: this.deps.displayName, key: chalk.cyan('Ctrl+G') }));
      lines.push(chalk.gray(this.formatHead('')) + chalk.gray(welcome));
    }
    this.chatScroll = Math.max(0, lines.length - height);
    return lines
      .slice(-height)
      .reverse()
      .map(line => `  ${line}`);
  }

  /**
   * 一行画成的行：说的话（她的、owner 的、别人的）与画出来的通知各成一块，第一行带标签，正文之后每个附件一行；工具调用一行，
   * 收起的一组一行（展开时这一组的工具调用各一行），都用续行的空标签头。她还没定的话（带 pending，正文是结构化输出的信封原样）
   * 只写「正在生成」。思考与会话里的一步不画
   */
  private rowLines(row: Row, width: number, assistant: string): string[] {
    if ('group' in row) {
      if (this.expanded) return row.group.map(call => this.callLine(call, width));
      return [this.formatHead('') + chalk.gray(this.deps.localize(groupSummary(row.group)))];
    }
    const { item } = row;
    switch (item.kind) {
      case 'agent-message':
        return item.pending
          ? this.block(assistant, [chalk.gray(this.deps.localize(t('generating')))])
          : this.message(assistant, item, width);
      case 'user-message':
        return this.message(chalk.cyan(`❯ ${sanitizeInline(speakerName(item.speaker))}`), item, width);
      case 'notice':
        return item.step === undefined ? this.message(chalk.yellow('◆ System'), item, width) : [];
      case 'tool-call':
        return [this.callLine(item, width)];
      default:
        return [];
    }
  }

  private message(label: string, item: Extract<Entry, { attachments: unknown }>, width: number): string[] {
    const text = sanitizeForCard(item.text);
    const lines = text.trim() ? text.split('\n') : [];
    for (const att of item.attachments) {
      const kind = this.deps.localize(t('attachmentKind', { kind: att.kind }));
      lines.push(`[${kind}] ${sanitizeInline(att.name ?? '')}`.trimEnd());
    }
    return this.block(label, lines, width);
  }

  /** 工具调用一行：做了什么与状态，等你批准写成黄色、失败写成红色 */
  private callLine(call: ToolCallItem, width: number): string {
    const { localize, view } = this.deps;
    const { summary, status } = toolLine(call, view.taskRunning, languageOf(localize));
    const head = this.formatHead('');
    const paint = status?.tone === 'attention' ? chalk.yellow : status?.tone === 'danger' ? chalk.red : chalk.gray;
    const suffix = status ? chalk.gray(localize(t('partsSeparator'))) + paint(localize(status.text)) : '';
    let brief = localize(summary);
    if (status) brief = cliTruncate(brief, width - stringWidth(head) - stringWidth(suffix));
    return head + chalk.gray(brief) + suffix;
  }

  private getHelpViewLines(width: number): string[] {
    const help = this.deps.localize(helpPage(this.deps.displayName));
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
  private viewLine(total: number): string {
    return chalk.gray(this.deps.localize(t('viewLine', { view: this.view, total, scroll: this.helpScroll })));
  }

  /** 输入框的多行内容（不含边框、不含 padding）：输入的各行，下面是 Tab 列出的候选 */
  private inputWindow(width: number, height: number) {
    const all = this.inputLine.split('\n');
    const before = this.inputLine.slice(0, this.cursor).split('\n');
    const current = before.length - 1;
    const count = Math.min(8, height - 8);
    const start = Math.min(current, Math.max(0, all.length - count));
    const prompt = `${chalk.cyan('❯')} ${chalk.bold(PROMPT)} `;
    const cont = `${chalk.gray('…')} ${' '.repeat(PROMPT.length)} `;
    const promptWidth = stringWidth(prompt);
    const maxBody = width - 2 - promptWidth;
    const prefix = expandTabs(before[current], 1 + promptWidth);
    const shown = cliTruncate(prefix, maxBody - 1, { position: 'start', truncationCharacter: '' });
    const lines = all.slice(start, start + count).map((line, i) => {
      const index = start + i;
      const expanded = line === before[current] ? prefix : expandTabs(line, 1 + promptWidth);
      const text = index === current ? shown + expanded.slice(prefix.length) : expanded;
      return (index === 0 ? prompt : cont) + cliTruncate(text, maxBody, { truncationCharacter: '' });
    });
    lines.push(...this.candidateLines(maxBody, height - 8 - lines.length, promptWidth));
    return { lines, row: current - start, col: promptWidth + stringWidth(shown) };
  }

  /**
   * Tab 列出的候选：输入与光标还是列出时的样子才显示。缩进到输入的那一列，两个空格隔开，一个候选不拆到两行（分组指令的写法里有
   * 空格）；最多 rows 行，放不下时末行写明省略了多少行，一行的地方也没有时不列
   */
  private candidateLines(width: number, rows: number, promptWidth: number): string[] {
    const listed = this.candidates;
    if (rows < 1 || listed?.line !== this.inputLine || listed.cursor !== this.cursor) return [];
    const packed = packLines(listed.names, width, '  ');
    const shown =
      packed.length <= rows
        ? packed
        : [...packed.slice(0, rows - 1), this.deps.localize(t('linesOmitted', { count: packed.length - rows + 1 }))];
    const indent = ' '.repeat(promptWidth);
    return shown.map(row => indent + chalk.gray(row));
  }

  private renderBox(width: number, contentLines: string[], color = chalk.gray): string[] {
    const inner = width - 2;
    const edge = color(BOX_V);
    const top = color(`${BOX_TL}${LINE_H.repeat(inner)}${BOX_TR}`);
    const mid = contentLines.map(line => `${edge}${padAnsi(line, inner)}${edge}`);
    const bot = color(`${BOX_BL}${LINE_H.repeat(inner)}${BOX_BR}`);
    return [top, ...mid, bot];
  }

  /**
   * 审批卡：标题行、要什么人批、原因、事实、应答项，上下边框。事实放不下时保留首尾几行，写明省略了
   * 多少行。事实显示前经 clipForCard 清洗，太长的保留首尾、写明省略了多少字
   */
  private renderCard(width: number, height: number): string[] {
    const card = this.cards[0];
    const inner = width - 2;
    const tool = sanitizeInline(card.tool);
    const session = sanitizeInline(card.sessionId);
    const text = this.deps.localize({
      heading: t('cardHeading'),
      waiting: this.cards.length > 1 ? t('cardWaiting', { count: this.cards.length - 1 }) : '',
      labels: FACT_LABELS,
      approver: whoCanApprove(card),
      options: { approve: t('approve'), 'approve-turn': t('approveTurn'), deny: t('deny') },
      keys: t('cardKeys'),
    });
    // 张数先占位，工具名与会话号平分余宽，短的一边让出空位。
    const waiting = text.waiting ? ` ${text.waiting}` : '';
    const heading = chalk.bold.yellow(text.heading);
    const subject = (tool: string, session: string) => this.deps.localize(t('cardSubject', { tool, session }));
    const roomForNames = inner - 2 - stringWidth(heading + subject('', '') + waiting);
    const toolWidth = Math.max(Math.floor(roomForNames / 2), roomForNames - stringWidth(session));
    const brief = cliTruncate(tool, toolWidth);
    const id = cliTruncate(session, roomForNames - stringWidth(brief));
    const title = cliTruncate(`${heading} ${subject(brief, id)}`, inner - 1 - stringWidth(waiting)) + waiting;
    const rows: Array<[string, string]> = [
      [text.labels.approver, text.approver],
      [text.labels.reason, card.reason],
      ...(card.asks ? [[text.labels.asks, card.asks.join('；')] satisfies [string, string]] : []),
      ...cardFacts(card.facts, text.labels),
    ];
    const labelWidth = Math.max(...rows.map(([label]) => stringWidth(label)));
    const clipped = (value: string) => {
      const { head, omitted, tail } = clipForCard(value, CARD_FACT_LIMIT);
      return omitted === 0 ? head : `${head}${this.deps.localize(t('charsOmitted', { count: omitted }))}${tail}`;
    };
    const facts = rows.flatMap(([label, value]) => factLines(label, labelWidth, clipped(value), inner - 2));
    const choices = card.options.map(decision =>
      this.choice === decision ? chalk.inverse(`❯ ${text.options[decision]}`) : `  ${text.options[decision]}`,
    );
    // 给正文留三行。按键提示放不下就整段省去，选项各占一行时可再借一行正文给事实（含省略提示）。
    const available = height - 9;
    const minFacts = Math.min(3, facts.length);
    const keys = wrapWords(text.keys, inner - 1).map(line => chalk.gray(line));
    const choiceLines = packLines(choices, inner - 1, '   ');
    const withKeys = packLines(keys, inner - 1, '   ', [...choiceLines]);
    const answer = withKeys.length + minFacts <= available ? withKeys : choiceLines;
    const room = Math.max(minFacts, available - answer.length);
    const shown =
      facts.length <= room
        ? facts
        : [
            ...facts.slice(0, Math.ceil((room - 1) / 2)),
            chalk.gray(this.deps.localize(t('linesOmitted', { count: facts.length - room + 1 }))),
            ...facts.slice(facts.length - Math.floor((room - 1) / 2)),
          ];
    return this.renderBox(
      width,
      [title, ...shown, ...answer].map(line => ` ${line}`),
      chalk.yellow,
    );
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
    return cliTruncate(chalk.gray.dim(` ${items.join('  ')} `), width);
  }

  /** 复原终端：退出原始模式与备用屏、显示光标。进程退出时（含未捕获的异常与收到 SIGTERM）同样调 */
  private readonly restoreTerminal = (): void => {
    const { input, output } = this.deps;
    try {
      input.setRawMode?.(false);
    } catch {
      // 终端已经不在
    }
    try {
      output.write('\x1b[?2004l\x1b[?1007l\x1b[?25h\x1b[?1049l');
    } catch {
      // 终端已经不在
    }
  };
}

/**
 * 收到 SIGTERM（如 kill）：没有处理时进程直接结束、不发 'exit'，终端停在备用屏。按惯例以 128 + 15 退出，process.exit 先发
 * 'exit'，复原终端随之做
 */
const exitOnSigterm = (): void => process.exit(143);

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
  connection: connectionLabels,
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
  approver: t('factApprover'),
  reason: t('factReason'),
  asks: t('factAsks'),
  command: t('factCommand'),
  cwd: t('factCwd'),
  file: t('factFile'),
  patch: t('factPatch'),
  params: t('factParams'),
};

/** 卡上「要什么人批」：几级以上或只有 owner */
function whoCanApprove({ approver }: Approval): TextRef {
  return approver === 'owner' ? t('approverOwner') : t('approverLevel', { level: approver });
}

/** 卡上的事实：标签（已按读者渲染）与原文 */
function cardFacts(
  facts: Approval['facts'],
  labels: Localized<typeof FACT_LABELS>,
): Array<[label: string, text: string]> {
  const rows: Array<[string, string]> = [];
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

/** 按终端每八列一个的制表位展开，offset 是行首已经占用的列数。 */
function expandTabs(line: string, offset: number): string {
  if (!line.includes('\t')) return line;
  const parts = line.split('\t');
  for (let i = 0; i < parts.length - 1; i++) {
    const spaces = 8 - ((offset + stringWidth(parts[i])) % 8);
    parts[i] += ' '.repeat(spaces);
    offset = 0;
  }
  return parts.join('');
}

/** 把候选或审批选项逐项追加到 lines，按列宽折行，单项里的空格不作为断点。 */
function packLines(items: string[], width: number, gap: string, lines: string[] = []): string[] {
  for (const item of items) {
    const last = lines.length - 1;
    if (last >= 0 && stringWidth(lines[last] + gap + item) <= width) lines[last] += gap + item;
    else lines.push(item);
  }
  return lines;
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
    line = pieces.pop()!;
    lines.push(...pieces);
  }
  if (line) lines.push(line);
  return lines;
}

/** 把单行字符串按可见宽度软折行，保留完整字素。空字符串返回 [''] 以保留视觉空行 */
function wrapByVisibleWidth(s: string, width: number, first = width): string[] {
  if (width <= 0 || stringWidth(s) <= first) return [s];
  const lines: string[] = [];
  let line = '';
  let used = width - first;
  for (const { segment } of graphemes.segment(s)) {
    const columns = stringWidth(segment);
    if (used + columns > width) {
      lines.push(line);
      line = '';
      used = 0;
    }
    line += segment;
    used += columns;
  }
  lines.push(line);
  return lines;
}
const graphemes = new Intl.Segmenter();

/** 按终端列宽右侧补空格 */
function padAnsi(s: string, width: number): string {
  const w = stringWidth(s);
  if (w > width) return cliTruncate(s, width);
  return s + ' '.repeat(width - w);
}
