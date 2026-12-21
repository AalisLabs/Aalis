import type {
  BackgroundTask as DeclaredBackgroundTask,
  RoomGroup as DeclaredRoomGroup,
  SessionItem as DeclaredSessionItem,
  SessionSummary as DeclaredSessionSummary,
  WorkspaceGroup as DeclaredWorkspaceGroup,
  ErrorCode,
  SessionMethod,
  SessionMethodParams,
  SessionMethodResult,
  SessionNotification,
  SessionNotificationParams,
} from '@aalis/api-session-protocol';
import type { Localized } from '@aalis/schema-i18n';
import { version } from '../../package.json';
import { tr } from '../language';
import { type ConnectionState, openSocket } from './socket';

// 会话协议的客户端：一条 /session 连接上握手、配对请求与回应、订阅多个会话。
// 推送带 epoch 与按会话递增的 seq：快照之前与不大于快照 seq 的推送丢掉，epoch 变了或收到 resync 就重新订阅取快照。
// 会话列表与后台任务的增量要先 watch：有人登记了处理函数才发，每条连接一次。
// 断线后重连，重新握手、watch 并重订打开着的会话；断开时在途的请求以 ConnectionLostError 失败，不重发。

/** 本客户端实现的协议版本 */
export const PROTOCOL_VERSION = '0.5.2';
const CLIENT = { name: 'webui', version };

// 线上的形状：帧里的文字已由服务端按全局层的语言渲染成字符串
export type SessionSnapshot = Localized<SessionMethodResult<'session/subscribe'>>;
type InitializeResult = Localized<SessionMethodResult<'initialize'>>;
export type SessionSummary = Localized<DeclaredSessionSummary>;
export type SessionItem = Localized<DeclaredSessionItem>;
export type RoomGroup = Localized<DeclaredRoomGroup>;
export type WorkspaceGroup = Localized<DeclaredWorkspaceGroup>;
export type BackgroundTask = Localized<DeclaredBackgroundTask>;

/** JSON-RPC 的「参数不合」：请求的参数没过服务端的校验 */
export const INVALID_PARAMS = -32602;
/** JSON-RPC 的「内部错误」：服务端处理请求时出了错，不是参数不合，也不带业务错误码 */
export const INTERNAL_ERROR = -32603;

/** 服务端回了错误：code 是 JSON-RPC 的错误码；reason 是业务错误码，帧或参数不合时没有 */
export class RequestError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly reason?: ErrorCode,
  ) {
    super(message);
    this.name = 'RequestError';
  }
}

export const isNotFound = (error: unknown) => error instanceof RequestError && error.reason === 'not-found';

/** 请求发出后连接断开：服务端可能执行了，也可能没有 */
export class ConnectionLostError extends Error {
  constructor() {
    super(tr('connectionLost'));
    this.name = 'ConnectionLostError';
  }
}

/** 一个会话的订阅者：快照（初次与每次重订）、条目的开始与完成、流式增量，以及订阅失败 */
export interface SubscriptionListener {
  /** 断线或重订后，已显示的正文只供回看。 */
  invalidate(): void;
  snapshot(snapshot: SessionSnapshot): void;
  /**
   * insertBefore 与 replace 同推送里的那两项：第一次放入这个条目时排在 insertBefore 那个 itemId 的条目之前；replace 为真的只换掉
   * 已有的同一 itemId，没有就不放
   */
  item(item: SessionItem, phase: 'started' | 'completed', insertBefore?: string, replace?: boolean): void;
  delta(itemId: string, text: string): void;
  failed(error: Error): void;
}

/** 不属于某个订阅的推送 */
type ConnectionNotification = Exclude<
  SessionNotification,
  'item/started' | 'item/delta' | 'item/completed' | 'session/resync'
>;

export interface SessionClient {
  /** 握手完成才算 open */
  readonly state: ConnectionState;
  onState(listener: (state: ConnectionState) => void): () => void;
  /**
   * 每次握手完成（包括重连后的）时调用；登记时这一次连接已握手完成的，当即以这一次握手的结果调用一次，功能位换成握手之后最近一次
   * features/changed 推来的
   */
  onReady(listener: (init: InitializeResult) => void): () => void;
  /** 发一个请求；还没握手时等握手完再发。回来的文字已按读者语言渲染成字符串 */
  request<M extends SessionMethod>(
    method: M,
    params: SessionMethodParams<M>,
  ): Promise<Localized<SessionMethodResult<M>>>;
  on<N extends ConnectionNotification>(
    name: N,
    handler: (params: Localized<SessionNotificationParams<N>>) => void,
  ): () => void;
  /** 订阅一个会话，返回退订。同一会话再来一个订阅者时重新订阅，各订阅者都收到新的快照 */
  subscribe(sessionId: string, listener: SubscriptionListener): () => void;
  /** 关掉当前连接立即重连（换语言后重取服务端渲染的文字）：在途的请求失败，重新握手、watch 并重订打开着的会话 */
  reconnect(): void;
  close(): void;
}

interface Subscription {
  listeners: Set<SubscriptionListener>;
  /** 最近一次快照的位置；等快照时为空，这期间的推送都丢掉，快照已包含它们 */
  position?: { epoch: string; seq: number };
  /** 每次等待快照都用独立的集合记录已结算的审批，收到回执时也据此识别本次订阅。 */
  settled?: Set<string>;
}

interface PushPosition {
  sessionId: string;
  epoch: string;
  seq: number;
}

/** 要先 watch 才推的增量：推送名 → 开始推送的方法 */
const WATCHES = {
  'sessions/changed': 'sessions/watch',
  'background/changed': 'background/watch',
} as const satisfies Partial<Record<ConnectionNotification, SessionMethod>>;

type ErrorBody = { code: number; message: string; data?: { code: ErrorCode } };

type IncomingFrame =
  | { id: number; result: unknown }
  | { id: number; error: ErrorBody }
  | { id: null; error: ErrorBody }
  | { method: string; params: unknown };

/** 后台发出、没人等结果的请求：断线时失败是预期的，别的失败照常抛出 */
export function unlessLost(error: unknown): void {
  if (!(error instanceof ConnectionLostError)) throw error;
}

/** 握手的等待：断线后换一个新的；停止或关闭时拒绝，等着的请求一并失败 */
function handshakeGate() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // 没有请求在等时被拒绝不算未处理：等着的请求各自从 promise 收到拒绝
  promise.catch(() => {});
  return { promise, resolve, reject };
}

export function createSessionClient(): SessionClient {
  let nextId = 1;
  const pending = new Map<number, { resolve(result: unknown): void; reject(error: Error): void }>();
  const subscriptions = new Map<string, Subscription>();
  const handlers = new Map<string, Set<(params: never) => void>>();
  const readyListeners = new Set<(init: InitializeResult) => void>();
  /** 当前连接握手的结果，功能位随 features/changed 更新；还没握手完、已断开时为空 */
  let ready: InitializeResult | undefined;
  /** 当前连接已 watch 的增量 */
  const watching = new Set<string>();
  let handshake = handshakeGate();

  function call(method: string, params: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      if (!socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))) {
        reject(new ConnectionLostError());
        return;
      }
      pending.set(id, { resolve, reject });
    });
  }

  function request<M extends SessionMethod>(
    method: M,
    params: SessionMethodParams<M>,
  ): Promise<Localized<SessionMethodResult<M>>> {
    const sent = ready ? call(method, params) : handshake.promise.then(() => call(method, params));
    return sent as Promise<Localized<SessionMethodResult<M>>>;
  }

  /** 有处理函数、这条连接还没 watch 的增量，发它的 watch */
  function watch(name: string): void {
    if (!Object.hasOwn(WATCHES, name) || watching.has(name) || !handlers.get(name)?.size) return;
    const method = WATCHES[name as keyof typeof WATCHES];
    watching.add(name);
    request(method, {}).catch(unlessLost);
  }

  function invalidate(subscription: Subscription) {
    subscription.position = undefined;
    subscription.settled = undefined;
    for (const listener of subscription.listeners) listener.invalidate();
  }

  function resubscribe(sessionId: string): void {
    const subscription = subscriptions.get(sessionId) as Subscription;
    invalidate(subscription);
    const settled = new Set<string>();
    subscription.settled = settled;
    const current = () => subscriptions.get(sessionId)?.settled === settled;
    request('session/subscribe', { sessionId }).then(
      snapshot => {
        if (!current()) return;
        subscription.settled = undefined;
        const approvals = snapshot.approvals.filter(approval => !settled.has(approval.id));
        subscription.position = { epoch: snapshot.epoch, seq: snapshot.seq };
        for (const listener of subscription.listeners) listener.snapshot({ ...snapshot, approvals });
      },
      (error: Error) => {
        // 断线时等重连后重订
        if (!current() || error instanceof ConnectionLostError) return;
        subscription.settled = undefined;
        for (const listener of subscription.listeners) listener.failed(error);
      },
    );
  }

  /** 推送是否该交给订阅者：快照之后、没见过的才交，epoch 变了就重订 */
  function accept({ sessionId, epoch, seq }: PushPosition): Subscription | undefined {
    const subscription = subscriptions.get(sessionId);
    const position = subscription?.position;
    if (!position) return undefined;
    if (epoch !== position.epoch) {
      resubscribe(sessionId);
      return undefined;
    }
    if (seq <= position.seq) return undefined;
    position.seq = seq;
    return subscription;
  }

  function notify(method: string, params: unknown): void {
    switch (method) {
      case 'item/started':
      case 'item/completed': {
        const push = params as Localized<SessionNotificationParams<'item/started'>>;
        const phase = method === 'item/started' ? 'started' : 'completed';
        for (const listener of accept(push)?.listeners ?? [])
          listener.item(push.item, phase, push.insertBefore, push.replace);
        return;
      }
      case 'item/delta': {
        const push = params as SessionNotificationParams<'item/delta'>;
        for (const listener of accept(push)?.listeners ?? []) listener.delta(push.itemId, push.text);
        return;
      }
      case 'session/resync': {
        const push = params as SessionNotificationParams<'session/resync'>;
        if (accept(push)) resubscribe(push.sessionId);
        return;
      }
      default:
        if (method === 'approval/settled') {
          const { approvalId } = params as SessionNotificationParams<'approval/settled'>;
          for (const subscription of subscriptions.values()) subscription.settled?.add(approvalId);
        }
        // 握手之前推来的不记：这时没有握手的结果可改，握手的回应带着服务端处理握手时的功能位
        if (method === 'features/changed' && ready) {
          ready = { ...ready, features: (params as SessionNotificationParams<'features/changed'>).features };
        }
        for (const handler of handlers.get(method) ?? []) (handler as (params: unknown) => void)(params);
    }
  }

  const socket = openSocket('/session', {
    async opened() {
      const init = (await call('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        client: CLIENT,
      })) as InitializeResult;
      ready = init;
      handshake.resolve();
      for (const name of Object.keys(WATCHES)) watch(name);
      for (const sessionId of subscriptions.keys()) resubscribe(sessionId);
      for (const listener of readyListeners) listener(init);
    },
    message(text) {
      const frame = JSON.parse(text) as IncomingFrame;
      if ('method' in frame) {
        notify(frame.method, frame.params);
        return;
      }
      // id 为空的错误帧：服务端认不出这一帧是哪个请求（不是 JSON、不合帧格式），只会是客户端的缺陷
      if (frame.id === null) throw new Error(tr('frameRejected', { message: frame.error.message }));
      const waiting = pending.get(frame.id)!;
      pending.delete(frame.id);
      if ('error' in frame) {
        waiting.reject(new RequestError(frame.error.message, frame.error.code, frame.error.data?.code));
      } else waiting.resolve(frame.result);
    },
    closed() {
      for (const waiting of pending.values()) waiting.reject(new ConnectionLostError());
      pending.clear();
      if (ready) handshake = handshakeGate();
      ready = undefined;
      watching.clear();
      for (const subscription of subscriptions.values()) invalidate(subscription);
    },
  });

  socket.onState(state => {
    if (state.status === 'stopped') handshake.reject(new Error(state.reason));
  });

  return {
    get state() {
      return socket.state;
    },
    onState: listener => socket.onState(listener),
    onReady(listener) {
      readyListeners.add(listener);
      if (ready) listener(ready);
      return () => readyListeners.delete(listener);
    },
    request,
    on(name, handler) {
      const set = handlers.get(name) ?? new Set();
      handlers.set(name, set);
      set.add(handler as (params: never) => void);
      if (ready) watch(name);
      return () => set.delete(handler as (params: never) => void);
    },
    subscribe(sessionId, listener) {
      const subscription = subscriptions.get(sessionId) ?? { listeners: new Set<SubscriptionListener>() };
      subscriptions.set(sessionId, subscription);
      subscription.listeners.add(listener);
      // 还没握手时由握手之后统一订阅
      if (ready) resubscribe(sessionId);
      return () => {
        subscription.listeners.delete(listener);
        if (subscription.listeners.size > 0) return;
        subscriptions.delete(sessionId);
        if (ready) request('session/unsubscribe', { sessionId }).catch(unlessLost);
      };
    },
    reconnect: () => socket.reconnect(),
    close() {
      socket.close();
      handshake.reject(new ConnectionLostError());
    },
  };
}
