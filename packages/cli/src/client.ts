// ════════════════════════════════════════════════════════════
// 终端客户端：找到实例（读数据目录里的运行文件），经 WebUI 服务的 /session 连上会话协议、握手，取界面的语言，接管终端。
// 连接断了按退避重连，每次重连都重读运行文件：实例重启换了端口或口令也接得上；接上之后重新握手、重新订阅当前会话。
// 握手被拒（协议版本不合等）时停下。Ctrl+C 只退出终端，不停实例。
// 有按键才报在场：这条连接上还没报过或距上次满一分钟才再报；重连之后最近十分钟有过按键就立即重报
// ════════════════════════════════════════════════════════════

import { SESSION_PROTOCOL_VERSION } from '@aalis/api-session-protocol';
import type { ClientArgs } from './args.js';
import { sanitizeInline } from './fold.js';
import { locateInstance, readRunFile } from './instance.js';
import { fetchLanguage, type Language, localizer, SOURCE_LANGUAGE } from './language.js';
import { ConnectionLost, RequestFailed, SessionView } from './session-view.js';
import { connectSession, type LinkHandlers, type SessionLink } from './transport.js';
import { type TerminalInput, type TerminalOutput, Tui } from './tui.js';

/** 找到的实例 */
export interface Endpoint {
  /** WebUI 服务的地址：帮助页上写它 */
  readonly address: string;
  /** 开一条会话连接；连不上时抛错，说明写明原因 */
  connect(handlers: LinkHandlers): Promise<SessionLink>;
  /** 取界面的语言；没取到时为 undefined */
  language(): Promise<Language | undefined>;
}

interface TerminalDeps {
  input: TerminalInput;
  output: TerminalOutput;
  /** 写一行给人看的错误 */
  error(line: string): void;
  /** 应用的显示名 */
  displayName: string;
  /** 数据目录：帮助页上写它 */
  data: string;
  /** 这个进程的环境变量：每次订阅会话时交给会话服务，本机执行命令时用它 */
  env: Readonly<Record<string, string>>;
  /** 找实例：每次连接（含重连）都调；没在运行、运行文件不对时抛错，说明写明原因 */
  find(): Promise<Endpoint>;
}

/** 重连的等待：1、2、5、10 秒，之后每 30 秒，同 WebUI */
const RETRY_DELAYS_MS = [1000, 2000, 5000, 10_000, 30_000];
/** 服务端看最近一次在场上报在不在这段时间内 */
const PRESENCE_WINDOW_MS = 10 * 60_000;
/** 持续有按键时，距这条连接上次报在场满这么久才再报，保证最近一次上报总在服务端的窗口之内 */
const PRESENCE_REFRESH_MS = 60_000;

/** 连上实例、接管终端，直到 Ctrl+C、输入结束或重连握手被拒。第一次没连上时写明原因，退出码 1 */
export async function runTerminal(deps: TerminalDeps): Promise<number> {
  let translate = localizer(SOURCE_LANGUAGE);
  let languageRequest = 0;
  let endpoint: Endpoint;
  /** 当前的连接：连上之后、断开之前 */
  let link: SessionLink | undefined;
  /** 当前的连接握完了手 */
  let attached = false;
  const exitController = new AbortController();
  const { signal } = exitController;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let lastActivity = Number.NEGATIVE_INFINITY;
  /** 这条连接上最近一次报在场的时刻；没报过、换了连接后为空 */
  let reportedAt: number | undefined;
  let finish!: (code: number) => void;
  const finished = new Promise<number>(resolve => {
    finish = resolve;
  });

  const view = new SessionView(deps.env, {
    load: items => tui.load(items),
    item: (item, insertBefore, replace) => tui.item(item, insertBefore, replace),
    delta: (itemId, text) => tui.delta(itemId, text),
    tasks: () => tui.refresh(),
    requested: approval => tui.requested(approval),
    settled: settlement => tui.settled(settlement),
    lost: (sessionId, error) => tui.lost(sessionId, error),
    configChanged: () => void refreshLanguage(),
  });
  const tui: Tui = new Tui({
    input: deps.input,
    output: deps.output,
    view,
    displayName: sanitizeInline(deps.displayName),
    get localize() {
      return translate;
    },
    connection: () => ({ address: endpoint.address, data: deps.data, protocol: SESSION_PROTOCOL_VERSION }),
    online: () => attached,
    active: () => {
      lastActivity = Date.now();
      if (attached && (reportedAt === undefined || lastActivity - reportedAt >= PRESENCE_REFRESH_MS)) reportPresence();
    },
    exit: () => shutdown(0),
  });

  function reportPresence(): void {
    reportedAt = Date.now();
    // 在场上报只有连接断了才会不成：重连之后最近有按键就重报
    view.request('presence/update', { active: true }).catch(() => {});
  }

  async function refreshLanguage(): Promise<void> {
    const request = ++languageRequest;
    const next = await endpoint.language();
    if (!next || request !== languageRequest || !attached) return;
    translate = localizer(next);
    tui.refresh();
  }

  /** 连接关了：等着的请求作废、卡片撤走；握过手的这条断了才重连（握手途中断开的由发起连接的一方处理） */
  function disconnect(which: SessionLink, reason: 'error' | 'closed'): void {
    if (which !== link) return;
    link = undefined;
    view.drop();
    tui.disconnected();
    if (reason === 'error') which.close();
    if (!attached) return;
    attached = false;
    schedule();
  }

  /** 找实例、连上、握手；没成时抛错。握手被拒时以 RequestFailed 失败，这条连接随之关掉 */
  async function connect(): Promise<void> {
    const found = await deps.find();
    if (signal.aborted) throw new ConnectionLost();
    const opened: SessionLink = await found.connect({
      signal,
      onFrame: frame => {
        if (link !== opened) return;
        if (!view.receive(frame)) disconnect(opened, 'error');
      },
      onClose: () => disconnect(opened, 'closed'),
    });
    // 套接字已经打开，但交回连接之前终端退出了。
    if (signal.aborted) {
      opened.close();
      throw new ConnectionLost();
    }
    endpoint = found;
    link = opened;
    try {
      await view.attach(opened);
    } catch (err) {
      disconnect(opened, 'error');
      throw err;
    }
    attached = true;
    failures = 0;
    reportedAt = undefined;
    if (Date.now() - lastActivity <= PRESENCE_WINDOW_MS) reportPresence();
    await refreshLanguage();
  }

  function schedule(): void {
    retry = setTimeout(
      () => {
        retry = undefined;
        connect().then(tui.refresh, err => {
          if (err instanceof RequestFailed) {
            // 握手被拒：复原终端之后写明原因
            shutdown(1);
            deps.error(err.message);
          } else if (!signal.aborted) schedule();
        });
      },
      RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)],
    );
  }

  function shutdown(code: number): void {
    if (signal.aborted) return;
    exitController.abort();
    clearTimeout(retry);
    tui.stop();
    const last = link;
    link = undefined;
    view.drop();
    last?.close();
    finish(code);
  }

  try {
    await Promise.race([connect(), finished]);
  } catch (err) {
    shutdown(1);
    deps.error(err instanceof Error ? err.message : String(err));
  }
  if (!signal.aborted) tui.start();
  return finished;
}

/**
 * 在这个进程的终端里跑客户端：标准输入与输出都要是终端；按宿主的规则定数据目录，读它的运行文件连接。
 * 参数与环境变量有误时抛 ClientArgsError
 */
export async function startTerminal(options: {
  name: string;
  displayName: string;
  appDir: string;
  args: Pick<ClientArgs, 'data' | 'profile'>;
  cwd?: string;
}): Promise<number> {
  const { name, displayName } = options;
  const error = (line: string) => console.error(`[${name}] ${line}`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    error('The terminal client needs an interactive terminal: stdin and stdout must both be a TTY.');
    return 1;
  }
  const { data, runFile } = await locateInstance({ ...options, env: process.env });
  return runTerminal({
    input: process.stdin,
    output: process.stdout,
    error,
    displayName,
    data,
    env: Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    async find() {
      const info = await readRunFile(runFile);
      if (!info) {
        throw new Error(
          `${displayName} is not running on ${data}: there is no ${runFile}. ` +
            `Start ${displayName} first; the terminal connects through its WebUI server.`,
        );
      }
      return {
        address: info.url,
        connect: handlers =>
          connectSession(info, handlers).catch((err: Error) => {
            throw new Error(
              `${err.message}: ${displayName} is not running, or ${runFile} was left by an earlier run. ` +
                `Start ${displayName} first.`,
            );
          }),
        language: () => fetchLanguage(info),
      };
    },
  });
}
