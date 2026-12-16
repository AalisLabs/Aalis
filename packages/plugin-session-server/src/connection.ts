// ════════════════════════════════════════════════════════════
// 会话协议的连接层：JSON-RPC 帧的解析与校验、握手、按方法表分派、错误帧、推送与断开。
// 每条连接接入它所在的审批面（对端的登记句柄），审批推送经它到达，在场上报与应答也经它。
// 方法的业务逻辑不在这里，由 index 传入的处理函数表承担。
//
// 每条连接的读者都是 owner 自己：出帧（结果、错误、推送、暂存的推送）一律按全局层的语言（i18n 的 { host: true } 读者）
// 渲染帧里的文字对象（i18n 缺席或渲染抛错时按原文）再序列化，日期与时间按服务进程的时区；i18n 抛错时告警一次，出帧与收帧都
// 不因此抛错。一次推送发给多条连接时只渲染一次，各连接共用。原样数据（工具调用的参数、输出与结果，事实，设置项的取值与字段的
// 默认值）不渲染：那里形如文字对象的值可能是伪造的，取值也要原样读回再写。
// ════════════════════════════════════════════════════════════

import type { ApprovalAttendance, ApprovalSettlement } from '@aalis/api-approval';
import { type I18nService, localizeFor } from '@aalis/api-i18n';
import {
  type ErrorCode,
  RequestFrameSchema,
  RPC_ERROR_CODES,
  SESSION_PROTOCOL_VERSION,
  type SessionConnection,
  type SessionMethod,
  type SessionMethodParams,
  type SessionMethodResult,
  type SessionNotification,
  type SessionNotificationParams,
  type SessionPeer,
  sessionMethods,
} from '@aalis/api-session-protocol';
import type { Logger, ServiceSelection } from '@aalis/core';
import { type LocalizeSkip, type TextRef, textOf, toSource } from '@aalis/schema-i18n';
import type { IsOwner } from './history.js';
import { t } from './texts.js';

/**
 * 处理函数抛出它，连接层把它写成错误帧；数值码见 RPC_ERROR_CODES，业务错误另带 reason（error.data.code）。
 * text 是给人看的原因，按全局层的语言渲染进 error.message；message 是它的原文
 */
export class ProtocolError extends Error {
  constructor(
    readonly code: number,
    readonly text: string | TextRef,
    readonly reason?: ErrorCode,
  ) {
    super(toSource(text));
  }
}

/** 会话协议里的结算（工具卡与 approval/settled）：应答人写成说话人，客户端据 owner 判是不是 owner 批的 */
export function settlementItem(
  { by, ...settlement }: ApprovalSettlement,
  isOwner: IsOwner,
): Omit<SessionNotificationParams<'approval/settled'>, 'approvalId'> {
  return by ? { ...settlement, by: { ...by, owner: isOwner(by.platform, by.userId) } } : settlement;
}

/** 业务错误 */
export function failure(reason: ErrorCode, text: string | TextRef): ProtocolError {
  return new ProtocolError(RPC_ERROR_CODES.applicationError, text, reason);
}

/** 一条已握手的连接，处理函数从它取对端、登记 watch 与订阅 */
export interface ServerConnection {
  readonly peer: SessionPeer;
  /** 这条连接在它所在审批面上的接入：在场上报与应答 */
  readonly attendance: ApprovalAttendance;
  /** 调过 sessions/watch，会话列表的增量推给它 */
  watching: boolean;
  /** 调过 background/watch，后台任务的增量推给它 */
  watchingBackground: boolean;
  /**
   * 订阅一个会话（已订阅的换成新的一份）。返回的 release 调用之前，这个会话的推送先暂存；release 时按序补发，之后照常推送。
   * 订阅在快照取定的同一拍登记、回应发出之后 release，快照之后的推送一条不漏，也不会跑到快照前面。
   * 取快照失败时 cancel 撤掉这次登记。两者只在这个会话登记的仍是这一次时生效，不碰同一连接之后的另一次订阅
   */
  subscribe(sessionId: string): { release(): void; cancel(): void };
  unsubscribe(sessionId: string): void;
}

/** 一次请求：afterReply 登记的动作在这次请求的成功回应发出之后执行 */
export interface RequestContext {
  afterReply(action: () => void): void;
}

/** 方法名 → 处理函数。initialize 由连接层自己处理 */
export type MethodHandlers = {
  [M in Exclude<SessionMethod, 'initialize'>]: (
    params: SessionMethodParams<M>,
    conn: ServerConnection,
    request: RequestContext,
  ) => SessionMethodResult<M> | Promise<SessionMethodResult<M>>;
};

type Frame = Record<string, unknown>;

type LiveConnection = ServerConnection & {
  /** 订阅的会话 → 暂存的推送（已渲染）；null 为照常推送 */
  readonly subscriptions: Map<string, string[] | null>;
  /** 渲染一帧并发出 */
  send(frame: Frame): void;
  sendText(frame: string): void;
  drop(): void;
};

const SERVER_NAME = '@aalis/plugin-session-server';

/** 握手比的部分：没到 1.0 的比前两段，1.0 以后比第一段 */
const compatOf = (version: string): string => {
  const [major, minor] = version.split('.');
  return major === '0' ? `${major}.${minor}` : major;
};

/** 设置行的 actual：只有取值与可选的称呼 */
const isActual = (parent: Readonly<Record<string, unknown>>) =>
  Object.keys(parent).every(key => key === 'value' || key === 'label');

/** 原样数据：不渲染的属性，按键与所在的对象认 */
export const raw: LocalizeSkip = (key, parent) => {
  switch (key) {
    case 'params':
      return parent.kind === 'command';
    case 'args':
    case 'output':
    case 'result':
      return parent.kind === 'tool-call';
    // 审批的逐字参数，宿主通知给界面的事实
    case 'facts':
      return true;
    // 设置项的取值：一行里本层的值与生效值，此刻实际在用的值（actual 的称呼照常渲染），写过的各处的条目（带 target）
    case 'value':
      return 'prominence' in parent || 'target' in parent || isActual(parent);
    case 'effective':
      return 'prominence' in parent;
    // 设置项字段（schema-config）的默认值
    case 'default':
      return typeof parent.type === 'string';
    default:
      return false;
  }
};

export function createSessionServer(
  handlers: MethodHandlers,
  /** 当前的功能位：握手回应里随时会变的一项 */
  features: () => SessionMethodResult<'initialize'>['features'],
  logger: Logger,
  i18n: Pick<ServiceSelection<I18nService>, 'present' | 'use'>,
  isOwner: IsOwner,
) {
  const connections = new Set<LiveConnection>();
  let warned = false;
  /** i18n 渲染抛错时告警，只告警一次 */
  const warn = (err: unknown) => {
    if (warned) return;
    warned = true;
    logger.warn('按全局层的语言渲染出帧时 i18n 出错，这一帧照样发出（之后再出错不再告警）:', err);
  };
  /** 按全局层的语言渲染并序列化一帧；i18n 渲染抛错时按原文 */
  const encode = (frame: Frame) =>
    JSON.stringify({ jsonrpc: '2.0', ...localizeFor(i18n, frame, { host: true }, { skip: raw, onError: warn }) });

  function connect(peer: SessionPeer, send: (frame: string) => void): SessionConnection {
    let initialized = false;
    let closed = false;
    /** 握手时协议版本不兼容：回完错误帧再断开，断开的原因取它的原文 */
    let farewell: TextRef | undefined;
    const subscriptions = new Map<string, string[] | null>();
    // 审批推送只发给上报过在场的连接，在场上报要先握手：握手之前不会有推送
    const attendance = peer.surface.attend(peer.identity, {
      requested: approval => {
        const params: SessionNotificationParams<'approval/requested'> = { approval };
        conn.send({ method: 'approval/requested', params });
      },
      settled: (approvalId, settlement) => {
        const params: SessionNotificationParams<'approval/settled'> = {
          approvalId,
          ...settlementItem(settlement, isOwner),
        };
        conn.send({ method: 'approval/settled', params });
      },
    });
    const conn: LiveConnection = {
      peer,
      attendance,
      watching: false,
      watchingBackground: false,
      subscriptions,
      sendText(frame) {
        if (!closed) send(frame);
      },
      send(frame) {
        conn.sendText(encode(frame));
      },
      subscribe(sessionId) {
        const held: string[] = [];
        subscriptions.set(sessionId, held);
        return {
          release() {
            if (subscriptions.get(sessionId) !== held) return;
            subscriptions.set(sessionId, null);
            for (const frame of held) conn.sendText(frame);
          },
          cancel() {
            if (subscriptions.get(sessionId) === held) subscriptions.delete(sessionId);
          },
        };
      },
      unsubscribe(sessionId) {
        subscriptions.delete(sessionId);
      },
      drop() {
        closed = true;
        connections.delete(conn);
        attendance.leave();
      },
    };
    connections.add(conn);

    const initialize = (params: SessionMethodParams<'initialize'>): SessionMethodResult<'initialize'> => {
      if (initialized) throw new ProtocolError(RPC_ERROR_CODES.invalidRequest, '这条连接已经握过手');
      if (compatOf(params.protocolVersion) !== compatOf(SESSION_PROTOCOL_VERSION)) {
        farewell = t('versionMismatch', { client: params.protocolVersion, server: SESSION_PROTOCOL_VERSION });
        throw failure('unsupported', farewell);
      }
      initialized = true;
      return {
        protocolVersion: SESSION_PROTOCOL_VERSION,
        experimental: true,
        server: { name: SERVER_NAME },
        identity: peer.identity,
        surface: peer.surface.name,
        features: features(),
      };
    };

    const dispatch = async (method: string, params: unknown, request: RequestContext): Promise<unknown> => {
      if (method !== 'initialize' && !initialized) {
        throw new ProtocolError(RPC_ERROR_CODES.invalidRequest, '请先 initialize 握手');
      }
      if (!Object.hasOwn(sessionMethods, method)) {
        throw new ProtocolError(RPC_ERROR_CODES.methodNotFound, `没有这个方法：${method}`);
      }
      const spec = sessionMethods[method as SessionMethod];
      const handler = method === 'initialize' ? initialize : handlers[method as keyof MethodHandlers];
      const parsed = spec.params.safeParse(params ?? {});
      if (!parsed.success) {
        const detail = parsed.error.issues.map(issue => `${issue.path.join('.') || '参数'}：${issue.message}`);
        throw new ProtocolError(RPC_ERROR_CODES.invalidParams, detail.join('；'));
      }
      return (handler as (params: unknown, conn: ServerConnection, request: RequestContext) => unknown)(
        parsed.data,
        conn,
        request,
      );
    };

    const fail = (id: string | number | null, code: number, message: string | TextRef, reason?: ErrorCode) =>
      conn.send({ id, error: { code, message, ...(reason ? { data: { code: reason } } : {}) } });

    return {
      async receive(raw) {
        if (closed) return;
        let frame: unknown;
        try {
          frame = JSON.parse(raw);
        } catch {
          fail(null, RPC_ERROR_CODES.parseError, '帧不是合法的 JSON');
          return;
        }
        const request = RequestFrameSchema.safeParse(frame);
        if (!request.success) {
          fail(null, RPC_ERROR_CODES.invalidRequest, '不是 JSON-RPC 2.0 请求');
          return;
        }
        const { id, method, params } = request.data;
        const after: Array<() => void> = [];
        try {
          conn.send({ id, result: await dispatch(method, params, { afterReply: action => void after.push(action) }) });
          for (const action of after) {
            if (closed) break;
            action();
          }
        } catch (err) {
          if (err instanceof ProtocolError) {
            fail(id, err.code, err.text, err.reason);
          } else {
            logger.warn(`处理 ${method} 出错:`, err);
            fail(id, RPC_ERROR_CODES.internalError, textOf(err));
          }
        }
        if (farewell !== undefined) {
          conn.drop();
          peer.disconnect(toSource(farewell));
        }
      },
      close: conn.drop,
    };
  }

  /** 推一条通知给 to 选中的连接；没有连接要推时不调 build */
  function notify<N extends SessionNotification>(
    method: N,
    build: () => SessionNotificationParams<N>,
    to: (conn: ServerConnection) => boolean,
  ): void {
    const targets = [...connections].filter(to);
    if (targets.length === 0) return;
    const frame = encode({ method, params: build() });
    for (const conn of targets) conn.sendText(frame);
  }

  /** 推一条通知给订阅了这个会话的连接；订阅还在等快照回应的先暂存 */
  function notifySession<N extends SessionNotification>(
    sessionId: string,
    method: N,
    params: SessionNotificationParams<N>,
  ): void {
    let frame: string | undefined;
    for (const conn of connections) {
      const held = conn.subscriptions.get(sessionId);
      if (held === undefined) continue;
      frame ??= encode({ method, params });
      if (held) held.push(frame);
      else conn.sendText(frame);
    }
  }

  function unsubscribeAll(sessionId: string): void {
    for (const conn of connections) conn.unsubscribe(sessionId);
  }

  /** 有连接订阅着的会话 */
  function subscribedSessions(): Set<string> {
    return new Set([...connections].flatMap(conn => [...conn.subscriptions.keys()]));
  }

  /** 断开全部连接（会话服务停止时），客户端重连到新的提供者 */
  function disconnectAll(reason: string): void {
    for (const conn of [...connections]) {
      conn.drop();
      conn.peer.disconnect(reason);
    }
  }

  return { connect, notify, notifySession, subscribedSessions, unsubscribeAll, disconnectAll };
}
