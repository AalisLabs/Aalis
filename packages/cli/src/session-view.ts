// ════════════════════════════════════════════════════════════
// 终端的会话视图：经会话协议的一条连接跟着当前会话。帧的规则同 WebUI 的会话客户端：请求按 id 配对；推送的 epoch 变了重新订阅，
// seq 不大于快照的丢掉；收到 session/resync 重新订阅。快照里的条目换掉聊天区里的条目：实时条目与历史条目的 itemId 不同，只能整份换。
// 计划、用量、排着的输入与能回滚的回合不进聊天区。审批的推出与结算按连接推来，与订着哪个会话无关。
// 一次收到的几帧可能在同一拍里依次交来，中间不让出：订阅的回应要在到达的那一拍写上快照的位置，紧接着补发的推送才接得上，所以它不经
// Promise 的下一拍处理。
// 连接断开时等着的请求以 ConnectionLost 失败，已写给连接的以它的子类 ResultUnknown（会话服务可能已经办了）；接上新的连接时重新握手，
// 订着会话的重新订阅，断线时等着的请求不重发
// ════════════════════════════════════════════════════════════

import {
  type ErrorCode,
  SESSION_PROTOCOL_VERSION,
  type SessionItem,
  type SessionMethod,
  type SessionMethodParams,
  type SessionMethodResult,
  type SessionNotificationParams,
} from '@aalis/api-session-protocol';
import type { Localized } from '@aalis/schema-i18n';
import { isRecord } from './language.js';

/** 聊天区画的条目：时间线上的条目，计划、用量、排着的输入与能回滚的回合不算（与 WebUI 的时间线同一取法）。帧里的文字已渲染成字符串 */
export type TimelineItem = Localized<Exclude<SessionItem, { kind: 'plan' | 'usage' | 'queue' | 'rewind' }>>;
const inTimeline = (item: Localized<SessionItem>): item is TimelineItem =>
  item.kind !== 'plan' && item.kind !== 'usage' && item.kind !== 'queue' && item.kind !== 'rewind';

/** 推来的审批 */
export type Approval = Localized<SessionNotificationParams<'approval/requested'>['approval']>;
export type Settled = Localized<SessionNotificationParams<'approval/settled'>>;

/** 客户端名写包名，版本写它实现的协议版本 */
const CLIENT = { name: '@aalis/cli', version: SESSION_PROTOCOL_VERSION };
const INITIALIZE_TIMEOUT_SECONDS = 30;

/** 会话服务回了错误；reason 是业务错误码，message 已按全局层的语言渲染 */
export class RequestFailed extends Error {
  constructor(
    message: string,
    readonly reason?: ErrorCode,
  ) {
    super(message);
  }
}

/** 没有连接，或请求所在的连接已断开 */
export class ConnectionLost extends Error {
  override message = 'The connection is closed';
}

/** 请求已写给连接、回应到达之前连接断开：会话服务可能已经收下并办了，结果不知道 */
export class ResultUnknown extends ConnectionLost {}

/** 发帧的一端 */
interface FrameSender {
  send(frame: string): void;
}

type IncomingFrame =
  | { id: number; result: unknown }
  | { id: number | null; error: { message: string; data?: { code: ErrorCode } } }
  | { method: string; params: unknown };

/** 推送的位置：哪个会话、哪次启动、第几个 */
type Push = SessionNotificationParams<'session/resync'>;
type BackgroundChange = Localized<SessionNotificationParams<'background/changed'>>;
type Snapshot = Localized<SessionMethodResult<'session/subscribe'>>;

/** 等着回应的请求：回应到达的那一拍调 */
interface Waiting {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

export interface SessionViewSink {
  /** 订上了：快照里的条目换掉聊天区里的 */
  load(items: TimelineItem[]): void;
  /** 一个条目开始或更新（同一 itemId 覆盖）；insertBefore 与 replace 是推送带的放置方式（见会话协议的条目推送） */
  item(item: TimelineItem, insertBefore?: string, replace?: boolean): void;
  /** 流式增量：接在这个条目的正文后面 */
  delta(itemId: string, text: string): void;
  /** 后台任务的状态变了 */
  tasks(): void;
  /** 推来一张审批 */
  requested(approval: Approval): void;
  /** 推来过的审批结算了 */
  settled(settlement: Settled): void;
  /** 会话设置或宿主配置变了：全局层的语言可能变了 */
  configChanged(): void;
  /** 重新订阅当前会话（重连、epoch 变了、resync 之后）被会话服务拒了 */
  lost(sessionId: string, error: RequestFailed): void;
}

export class SessionView {
  private link?: FrameSender;
  private nextId = 0;
  /** 等着回应的请求；written：帧已写给连接 */
  private readonly pending = new Map<number, { waiting: Waiting; written: boolean }>();
  /** 当前的会话：第一句话发出之前没有 */
  private sessionId?: string;
  /** 最近一次快照的位置；没订上或正在订时为空，这期间的推送都丢掉 */
  private position?: { epoch: string; seq: number };
  /** 切换会话与断线时递增，同一会话重新同步只换快照 */
  private generation = 0;
  /** initialize 有回应之前，订阅在内的业务请求都等它。handshake 还包括后台任务同步与发起重订阅。 */
  private initializing?: Promise<unknown>;
  private handshake?: Promise<void>;
  private subscription?: Promise<void>;
  private readonly tasks = new Set<string>();
  /** 取后台任务列表期间到的增量，取完以后补上 */
  private listing?: BackgroundChange[];

  /** env：这个进程的环境变量，每次订阅都交给会话服务，本机执行命令时用它 */
  constructor(
    private readonly env: Readonly<Record<string, string>>,
    private readonly sink: SessionViewSink,
  ) {}

  /** 转到后台的调用的任务还在跑 */
  readonly taskRunning = (taskId: string): boolean => this.tasks.has(taskId);

  /** 当前的会话 */
  current(): string | undefined {
    return this.sessionId;
  }

  /**
   * 接上一条连接：握手，跟上后台任务，订着会话的重新订阅。握手被拒时以 RequestFailed 失败，连接在这期间断开时以 ConnectionLost
   * 失败；重新订阅被拒不算握手失败，交给 sink.lost
   */
  attach(link: FrameSender): Promise<void> {
    this.link = link;
    this.handshake = this.initialize(this.generation);
    return this.handshake;
  }

  private async initialize(generation: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      this.initializing = Promise.race([
        this.request('initialize', { protocolVersion: SESSION_PROTOCOL_VERSION, client: CLIENT }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`No response to initialize within ${INITIALIZE_TIMEOUT_SECONDS} seconds`)),
            INITIALIZE_TIMEOUT_SECONDS * 1000,
          );
        }),
      ]);
      await this.initializing;
      this.initializing = undefined;
    } finally {
      clearTimeout(timer);
    }
    await this.request('background/watch', {});
    this.listing = [];
    const listed = await this.request('background/list', {}).then(
      ({ tasks }) => tasks,
      (err: unknown) => {
        // 没有后台任务登记：按没有任务
        if (err instanceof RequestFailed && err.reason === 'unsupported') return [];
        throw err;
      },
    );
    this.tasks.clear();
    this.apply({ upserts: listed, removes: [] });
    for (const change of this.listing) this.apply(change);
    this.listing = undefined;
    this.sink.tasks();
    if (generation === this.generation && this.sessionId !== undefined) void this.subscribe(true);
  }

  /**
   * 连接断开：等着的请求失败，已写给连接的以 ResultUnknown（会话服务可能已经办了），还没写出的以 ConnectionLost；订阅作废。
   * 当前会话留着，接上新连接时重新订阅
   */
  drop(): void {
    this.link = undefined;
    this.initializing = undefined;
    this.position = undefined;
    this.listing = undefined;
    this.tasks.clear();
    for (const { waiting, written } of this.pending.values())
      waiting.reject(written ? new ResultUnknown() : new ConnectionLost());
    this.pending.clear();
    // 当前这一代要收到断线失败，只有被另一次切换取代的订阅才可忽略。
    this.generation++;
  }

  /**
   * 换到这个会话：退订原来的、订上它；不给会话时只退订，没有当前会话（下一句话再建）。订不上时以 RequestFailed 失败、不再跟着
   * 它。发出后断线也不保留未确认的目标。离线时指定的目标留到重连时订
   */
  async open(sessionId: string | undefined): Promise<void> {
    const previous = this.sessionId;
    this.generation++;
    this.sessionId = sessionId;
    // 退订不成（连接断了、本来就没订上）不用管：别的会话的推送照样丢掉
    if (previous !== undefined && previous !== sessionId) {
      this.request('session/unsubscribe', { sessionId: previous }).catch(() => {});
    }
    if (sessionId === undefined) {
      // 重连时发出、还没回的订阅：回来的快照不再交给聊天区
      this.position = undefined;
      return;
    }
    await this.subscribe(false);
  }

  /** 发一个请求，回应之后的下一拍落定；没有连接时以 ConnectionLost 失败 */
  async request<M extends SessionMethod>(
    method: M,
    params: SessionMethodParams<M>,
  ): Promise<Localized<SessionMethodResult<M>>> {
    // 重连握手完成时才发起重订阅，等这一代快照落地后才能发送。
    if (method === 'turn/send' && this.link && !this.position) {
      const generation = this.generation;
      await this.handshake;
      // 快照落地的同一拍可能又收到重新同步通知，继续等它换上的那份。
      let waited: Promise<void> | undefined;
      while (generation === this.generation && waited !== this.subscription) {
        waited = this.subscription;
        await waited;
      }
      if (generation !== this.generation || !this.position) throw new ConnectionLost();
    }
    return new Promise((resolve, reject) =>
      this.send(method, params, {
        resolve: result => resolve(result as Localized<SessionMethodResult<M>>),
        reject,
      }),
    );
  }

  /** 收到一帧。解析不到对象时交回 false，由连接方断开。 */
  receive(text: string): boolean {
    let frame: IncomingFrame;
    try {
      frame = JSON.parse(text);
    } catch {
      return false;
    }
    if (!isRecord(frame)) return false;
    if ('method' in frame) {
      this.notify(frame.method, frame.params);
      return true;
    }
    // id 为空的错误帧：会话服务认不出这边发的一帧，没有等着它的请求
    if (frame.id === null) return true;
    const waiting = this.pending.get(frame.id)?.waiting;
    if (!waiting) return true;
    this.pending.delete(frame.id);
    if ('error' in frame) waiting.reject(new RequestFailed(frame.error.message, frame.error.data?.code));
    else waiting.resolve(frame.result);
    return true;
  }

  /** 订阅当前会话：快照在回应到达的那一拍交给聊天区、写上位置。被后来的订阅取代的照常落定 */
  private subscribe(resuming: boolean): Promise<void> {
    const generation = this.generation;
    const sessionId = this.sessionId as string;
    this.position = undefined;
    const connected = this.link !== undefined;
    this.subscription = new Promise<void>((settled, failed) =>
      this.send(
        'session/subscribe',
        { sessionId, env: this.env },
        {
          resolve: result => {
            if (generation === this.generation) {
              const snapshot = result as Snapshot;
              this.position = { epoch: snapshot.epoch, seq: snapshot.seq };
              this.sink.load(snapshot.items.filter(inTimeline));
            }
            settled();
          },
          reject: err => {
            if (generation !== this.generation) return settled();
            const refused = err instanceof RequestFailed;
            if (refused || (!resuming && connected)) this.sessionId = undefined;
            if (resuming && refused) this.sink.lost(sessionId, err);
            if (resuming) settled();
            else failed(err);
          },
        },
      ),
    );
    return this.subscription;
  }

  /** 发一个请求，回应到达的那一拍交给 waiting；没有连接时以 ConnectionLost 失败 */
  private send<M extends SessionMethod>(method: M, params: SessionMethodParams<M>, waiting: Waiting): void {
    const link = this.link;
    if (!link) {
      waiting.reject(new ConnectionLost());
      return;
    }
    const id = ++this.nextId;
    // 等握手的请求也先登记，断线时由 drop 在切换订阅代次之前一起拒绝。
    const entry = { waiting, written: false };
    this.pending.set(id, entry);
    const write = () => {
      link.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      entry.written = true;
    };
    if (method === 'initialize' || !this.initializing) {
      write();
      return;
    }
    this.initializing
      .then(() => {
        if (this.pending.has(id)) write();
      })
      .catch(err => {
        if (this.pending.delete(id)) waiting.reject(err);
      });
  }

  private notify(method: string, params: unknown): void {
    switch (method) {
      case 'item/started':
      case 'item/completed': {
        const push = params as Localized<SessionNotificationParams<'item/started'>>;
        if (this.accept(push) && inTimeline(push.item)) this.sink.item(push.item, push.insertBefore, push.replace);
        return;
      }
      case 'item/delta': {
        const push = params as SessionNotificationParams<'item/delta'>;
        if (this.accept(push)) this.sink.delta(push.itemId, push.text);
        return;
      }
      case 'session/resync':
        if (this.accept(params as Push)) void this.subscribe(true);
        return;
      case 'background/changed': {
        const change = params as BackgroundChange;
        if (this.listing) this.listing.push(change);
        else {
          this.apply(change);
          this.sink.tasks();
        }
        return;
      }
      case 'approval/requested':
        this.sink.requested((params as Localized<SessionNotificationParams<'approval/requested'>>).approval);
        return;
      case 'approval/settled': {
        this.sink.settled(params as Settled);
        return;
      }
      case 'session/config/changed':
        this.sink.configChanged();
        return;
    }
  }

  /** 推送是否该交给聊天区：当前会话的、快照之后、没见过的才交；epoch 变了（会话服务重启过）就重新订阅 */
  private accept({ sessionId, epoch, seq }: Push): boolean {
    const position = this.position;
    if (sessionId !== this.sessionId || !position) return false;
    if (epoch !== position.epoch) {
      void this.subscribe(true);
      return false;
    }
    if (seq <= position.seq) return false;
    position.seq = seq;
    return true;
  }

  private apply(change: BackgroundChange): void {
    for (const task of change.upserts) {
      if (task.status === 'running') this.tasks.add(task.id);
      else this.tasks.delete(task.id);
    }
    for (const id of change.removes) this.tasks.delete(id);
  }
}
