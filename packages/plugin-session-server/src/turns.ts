// ════════════════════════════════════════════════════════════
// 回合控制：发消息、工具调用达到上限后继续、接着做被打断的一轮、停止、手动压缩、回滚与撤销回滚、清空待办，与输入框的指令菜单。
// 消息以连接的身份（传输层认证出的平台与用户）发进入站事件，经网关进 agent，与平台适配器收到的消息走同一条路；网关不在时
// 没人收，回 unsupported、不发。只有文字、是应答词（「同意」「这一轮都同意」）的，轮到它交出时这个会话里有卡在等，就经这条
// 连接应答那张卡、不发。接着做被打断的一轮不按连接的身份，按那一轮的事实注入。附件先存成会话附件（api-media 的
// sessionAttachments），消息里带存储地址，与适配器落盘后交出的同一个形状。停止、压缩、回滚与撤销回滚、清空待办转给对应的服务，
// 服务不在回 unsupported。指令菜单按这条连接的身份向指令服务取（与这条连接发来的指令同一个身份），服务不在回 unsupported。
// ════════════════════════════════════════════════════════════

import type { AgentService } from '@aalis/api-agent';
import { type Approval, answerWordOf } from '@aalis/api-approval';
import type { CheckpointService } from '@aalis/api-checkpoint';
import type { CommandService } from '@aalis/api-commands';
import type { Events } from '@aalis/api-events';
import { type GatewayService, inOrder, type Tails } from '@aalis/api-gateway';
import type { AttachmentReceipt, SessionAttachmentsService } from '@aalis/api-media';
import type { CompressionService } from '@aalis/api-memory';
import type { ReachService } from '@aalis/api-reach';
import { type SessionInfo, sessionKind } from '@aalis/api-session-manager';
import type { SessionMethodParams, SessionPeer } from '@aalis/api-session-protocol';
import type { TodoListService } from '@aalis/api-todo-list';
import type { Logger, ServiceSelection } from '@aalis/core';
import {
  type IncomingMessage,
  type Message,
  type MessageAttachment,
  WellKnownMetadataKeys,
} from '@aalis/schema-message';
import { detectMediaFormat, FILE_HEAD_BYTES } from '@aalis/util-file-signature';
import { respondOn } from './approvals.js';
import { failure, type MethodHandlers, type ServerConnection } from './connection.js';
import { t } from './texts.js';

/** 工具调用达到上限后请她接着做 */
const CONTINUE_PROMPT = '[请继续执行未完成的工具调用]';

/** 接着做被打断的那一轮：写给模型的一句 */
const RESUME_PROMPT =
  '[接着做] 上面被打断的那一轮现在接着做。已经执行完的工具调用以上面的记录为准，不再重做；结果写着被中止或出错的那几次，先查清做到了哪一步再定要不要重做。';

type OutgoingAttachment = NonNullable<SessionMethodParams<'turn/send'>['attachments']>[number];

type RangeCheckpoint = CheckpointService &
  Required<Pick<CheckpointService, 'previewRange' | 'rollbackRange' | 'undoRange'>>;

/** 旧提供者只有单轮方法。对选中登记的句柄核对范围方法，调用期间固定这一家。 */
export function selectedRangeCheckpoint(selection: ServiceSelection<CheckpointService>): RangeCheckpoint | undefined {
  const provider = selection.list().find(entry => entry.selected)?.use;
  if (!provider) return undefined;
  try {
    return typeof provider.previewRange === 'function' &&
      typeof provider.rollbackRange === 'function' &&
      typeof provider.undoRange === 'function'
      ? (provider as RangeCheckpoint)
      : undefined;
  } catch (err) {
    if (err instanceof Error && err.name === 'ServiceUnavailableError') return undefined;
    throw err;
  }
}

interface TurnControlDeps {
  events: Events;
  /** 发出的入站消息只有它收 */
  gateway: ServiceSelection<GatewayService>;
  /** 发来的附件存成会话附件：还在路上的清理不删 */
  attachments: SessionAttachmentsService;
  logger: Logger;
  /** 本插件这次激活的取消信号：开始关之后不再交出 */
  signal: AbortSignal;
  agent: ServiceSelection<AgentService>;
  checkpoint: ServiceSelection<CheckpointService>;
  /** 回滚与撤销写回本机文件时按发起的那条连接签发凭据；不在时检查点不写回、如实报错 */
  reach: ServiceSelection<ReachService>;
  compression: ServiceSelection<CompressionService>;
  todoList: ServiceSelection<TodoListService>;
  commands: ServiceSelection<CommandService>;
  requireSession(id: string): SessionInfo;
  /** 这个会话有回合在跑 */
  isRunning(sessionId: string): boolean;
  isOwner(platform: string, userId: string): boolean;
  runningBackground(sessionId: string): number;
  /** 请 agent 重发某会话的用量 */
  requestUsage(sessionId: string, platform: string): void;
  /** 这几条存档消息里 owner 发的提问的文字（同时间线上提问条目的文字），空行连起来；没有时没有 */
  ownerPrompt(sessionId: string, messages: readonly Message[]): string | undefined;
  /** 这个会话里推出、还没结的审批 */
  approvalsOf(sessionId: string): Approval[];
}

export function createTurnControl(deps: TurnControlDeps) {
  const { events, requireSession } = deps;

  /**
   * 客户端发来的附件进入站消息：种类按文件头判定，mimeType 是判定格式的 MIME，不是媒体的写 application/octet-stream，下游看不到
   * 浏览器报的类型。先存成这个会话的附件（带上客户端给的文件名），data 是这个存储地址；存不下来时记一条告警，data 照旧是内联
   * 数据（类型头换成同一个 MIME），由下游各自处理。不抛错。协议已核过 data 是 base64 的 data URL
   */
  async function inboundAttachment(
    store: AttachmentReceipt['store'],
    sessionId: string,
    { data, name }: OutgoingAttachment,
  ): Promise<MessageAttachment> {
    const base64 = data.slice(data.indexOf(',') + 1);
    const bytes = Buffer.from(base64, 'base64');
    const format = detectMediaFormat(bytes.subarray(0, FILE_HEAD_BYTES));
    const kind: MessageAttachment['kind'] = format?.kind ?? 'file';
    const mimeType = format?.mime ?? 'application/octet-stream';
    const attachment = { kind, mimeType, ...(name !== undefined ? { name } : {}) };
    try {
      return { ...attachment, data: await store({ kind, bytes, name }) };
    } catch (err) {
      deps.logger.warn(`客户端发来的附件没能存下，照内联数据交出（session=${sessionId}）:`, err);
      return { ...attachment, data: `data:${mimeType};base64,${base64}` };
    }
  }

  /** 各会话在途的发送的队尾 */
  const sending: Tails = new Map();
  const rangeBusy = new Set<string>();
  const compressing = new Set<string>();
  const ensureNotRangeBusy = (sessionId: string) => {
    if (rangeBusy.has(sessionId)) throw failure('conflict', t('rangeBusy'));
  };

  /**
   * 发一条入站消息：附件先存下来，同一会话的各条按发来的先后交出（api-gateway 的 inOrder）。存附件从收到时就开始（同一会话的
   * 各份由会话附件服务依次写）；交出这一步排队，前面几条都交出了、自己的附件也存完了才交，不同会话互不等待；交不出的错误由这一条
   * 的请求回给客户端，不拦后面的。
   * 本插件开始关之后不再交出、请求回错误：关的时候连接随即断开，客户端按发送失败算、留着没发出的内容，这时再交出，重发时就进了两遍。
   * 交出的那一拍再核会话与网关：存附件期间会话删了的回 not-found、存下的附件删掉（会话附件的 handOver，与平台适配器同一个
   * 做法）；网关停了的回 unsupported，附件留给这个会话之后的清理（同名同内容是同一份，这个会话里别的消息可能也指着同一个文件）。
   * 网关收下就回，回合的进展经条目推送。
   * 只有文字、是应答词的，交出的那一拍这个会话里有推出的卡就经这条连接应答它、不发（应答被拒的由这一条的请求回给客户端）；
   * 没有卡在等的照常发出
   */
  function send(conn: ServerConnection, sessionId: string, content: string, attachments: OutgoingAttachment[] = []) {
    ensureNotRangeBusy(sessionId);
    if (!deps.gateway.present) throw failure('unsupported', t('noGateway'));
    const { platform, userId } = conn.peer.identity;
    const decision = attachments.length === 0 ? answerWordOf(content) : undefined;
    const upload = deps.attachments.receive(sessionId, { from: platform, sender: userId });
    const delivered = inOrder(sending, sessionId, async () => {
      const landed = await Promise.all(
        attachments.map(attachment => inboundAttachment(upload.store, sessionId, attachment)),
      );
      return async () => {
        deps.signal.throwIfAborted();
        ensureNotRangeBusy(sessionId);
        const [card] = decision ? deps.approvalsOf(sessionId) : [];
        if (decision && card) {
          respondOn(conn.attendance, { approvalId: card.id, decision, contentHash: card.contentHash });
          upload.dropped();
          return;
        }
        const message: IncomingMessage = {
          content,
          sessionId,
          platform,
          userId,
          ...(landed.length ? { attachments: landed } : {}),
        };
        if (!(await upload.handOver(message))) throw failure('not-found', t('noSession', { id: sessionId }));
        if (!deps.gateway.present) throw failure('unsupported', t('noGateway'));
        return events.emit('inbound:message', message);
      };
    });
    delivered.catch(() => upload.dropped());
    return delivered;
  }

  /** 正在接着做的会话：交出了接着做的那一条、它还没落定（续的那一轮结束，或在入站相位被挡下）。同一会话同时只接着做一次 */
  const resuming = new Set<string>();

  /**
   * 接着做被打断的最近一轮：以会话记下的那一轮的事实（lastTurn.origin）注入一条宿主通知，续的那一轮的人、平台与类别都随被打断的
   * 那一轮，不随发起请求的连接。与发消息排在同一队里，轮到时才核会话、网关与状态，核完当场登记，连点两下只有一次交出；交出就回，
   * 不等续的那一轮跑完。交出之后网关报的错只记告警（请求已经回了）
   */
  function resume(sessionId: string) {
    ensureNotRangeBusy(sessionId);
    return inOrder(sending, sessionId, async () => async () => {
      deps.signal.throwIfAborted();
      ensureNotRangeBusy(sessionId);
      const { lastTurn } = requireSession(sessionId);
      if (!deps.gateway.present) throw failure('unsupported', t('noGateway'));
      const origin = lastTurn?.outcome === 'interrupted' ? lastTurn.origin : undefined;
      if (!origin) throw failure('conflict', t('notInterrupted'));
      if (deps.isRunning(sessionId) || resuming.has(sessionId)) throw failure('conflict', t('resumeBusy'));
      resuming.add(sessionId);
      deps.gateway.use
        .ingressMessage({
          content: RESUME_PROMPT,
          sessionId,
          platform: origin.platform,
          source: 'session-server:resume',
          fromTurn: origin,
          hostNotice: { kind: 'turn-resume', text: t('resumeNotice') },
        })
        .catch(err => deps.logger.warn(`接着做被打断的一轮出错（session=${sessionId}）:`, err))
        .finally(() => resuming.delete(sessionId));
    });
  }

  /** 检查点与写回本机文件的凭据：按发起的那条连接（入口平台与身份）此刻能改的范围；检查点不在回 unsupported */
  async function rewinder(sessionId: string, peer: SessionPeer) {
    requireSession(sessionId);
    if (!deps.checkpoint.present) throw failure('unsupported', t('noCheckpoint'));
    const checkpoint = deps.checkpoint.use;
    const { identity } = peer;
    const credential = deps.reach.present
      ? await deps.reach.use.forCall({ sessionId, platform: identity.platform, people: [identity] })
      : undefined;
    return { checkpoint, credential };
  }

  function rangeRewinder() {
    const provider = selectedRangeCheckpoint(deps.checkpoint);
    if (!provider) throw failure('unsupported', t('noCheckpointRange'));
    return provider;
  }

  function requireRangeIdle(sessionId: string, peer: SessionPeer) {
    const { platform, userId } = peer.identity;
    if (!deps.isOwner(platform, userId) || sessionKind(requireSession(sessionId)) !== 'owner')
      throw failure('forbidden', t('rangeOwnerOnly'));
    if (
      deps.isRunning(sessionId) ||
      deps.runningBackground(sessionId) > 0 ||
      sending.has(sessionId) ||
      resuming.has(sessionId) ||
      compressing.has(sessionId) ||
      rangeBusy.has(sessionId)
    )
      throw failure('conflict', t('rangeWait'));
  }

  async function withRangeGuard<T>(sessionId: string, peer: SessionPeer, run: () => Promise<T>): Promise<T> {
    requireRangeIdle(sessionId, peer);
    rangeBusy.add(sessionId);
    try {
      return await run();
    } finally {
      rangeBusy.delete(sessionId);
    }
  }
  async function withLegacyRewindGuard<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    ensureNotRangeBusy(sessionId);
    rangeBusy.add(sessionId);
    try {
      return await run();
    } finally {
      rangeBusy.delete(sessionId);
    }
  }

  const handlers: Pick<
    MethodHandlers,
    | 'turn/send'
    | 'turn/continue'
    | 'turn/resume'
    | 'turn/abort'
    | 'session/compress'
    | 'turn/rewind'
    | 'turn/rewind/preview'
    | 'turn/rewind/undo'
    | 'plan/clear'
    | 'commands/list'
  > = {
    'turn/send': async ({ sessionId, content, attachments }, conn) => {
      requireSession(sessionId);
      await send(conn, sessionId, content.trim(), attachments);
      return {};
    },
    'turn/continue': async ({ sessionId }, conn) => {
      requireSession(sessionId);
      await send(conn, sessionId, CONTINUE_PROMPT);
      return {};
    },
    'turn/resume': async ({ sessionId }) => {
      await resume(sessionId);
      return {};
    },
    'turn/abort': ({ sessionId, turnId }, conn) => {
      requireSession(sessionId);
      if (!deps.agent.present) throw failure('unsupported', t('noAgent'));
      // 停止键只停在跑的一轮，排着的照常开下一轮；停下的人是这条连接的身份
      if (
        !deps.agent.use.abort(sessionId, { turnId, reason: '停止键', by: conn.peer.identity }) &&
        turnId !== undefined
      ) {
        throw failure('expected-turn-mismatch', t('turnNotRunning', { turnId }));
      }
      return {};
    },
    'session/compress': async ({ sessionId }, conn) => {
      requireSession(sessionId);
      ensureNotRangeBusy(sessionId);
      if (!deps.compression.present) throw failure('unsupported', t('noCompression'));
      const compression = deps.compression.use;
      compressing.add(sessionId);
      try {
        await compression.compress(sessionId, { reason: 'manual' });
      } finally {
        compressing.delete(sessionId);
      }
      deps.requestUsage(sessionId, conn.peer.identity.platform);
      return {};
    },
    'turn/rewind/preview': async ({ sessionId, turnId, scope }, conn) => {
      return withRangeGuard(sessionId, conn.peer, async () => {
        const checkpoint = rangeRewinder();
        return checkpoint.previewRange(sessionId, turnId, scope);
      });
    },
    'turn/rewind': async ({ sessionId, turnId, scope, expectedRevision }, conn) => {
      const run = async () => {
        const { checkpoint, credential } = await rewinder(sessionId, conn.peer);
        const range = expectedRevision === undefined ? undefined : rangeRewinder();
        // 删掉的各条不上线，只交回其中 owner 发的话：群里的输入不带回合 id，客户端按回合认不出那一轮的输入
        const { removedMessages, ...result } =
          expectedRevision === undefined
            ? await checkpoint.rollback(sessionId, turnId, scope, credential)
            : await range!.rollbackRange(sessionId, turnId, scope, expectedRevision, credential);
        const draftMessages =
          expectedRevision === undefined
            ? removedMessages
            : removedMessages.filter(message => message.metadata?.[WellKnownMetadataKeys.TurnId] === turnId);
        const prompt = deps.ownerPrompt(sessionId, draftMessages);
        return prompt === undefined ? result : { ...result, prompt };
      };
      return expectedRevision === undefined
        ? withLegacyRewindGuard(sessionId, run)
        : withRangeGuard(sessionId, conn.peer, run);
    },
    'turn/rewind/undo': async ({ sessionId, turnId, rangeId }, conn) => {
      const run = async () => {
        const { checkpoint, credential } = await rewinder(sessionId, conn.peer);
        const range = rangeId === undefined ? undefined : rangeRewinder();
        const { removedMessages: _none, ...result } =
          rangeId === undefined
            ? await checkpoint.undoRollback(sessionId, turnId, credential)
            : await range!.undoRange(sessionId, rangeId, credential);
        return result;
      };
      return rangeId === undefined ? withLegacyRewindGuard(sessionId, run) : withRangeGuard(sessionId, conn.peer, run);
    },
    'plan/clear': async ({ sessionId }) => {
      requireSession(sessionId);
      if (!deps.todoList.present) throw failure('unsupported', t('noTodoList'));
      const todoList = deps.todoList.use;
      await todoList.clear(sessionId);
      return {};
    },
    'commands/list': ({ sessionId }, conn) => {
      requireSession(sessionId);
      if (!deps.commands.present) throw failure('unsupported', t('noCommands'));
      const service = deps.commands.use;
      const { identity } = conn.peer;
      const listed = service.listFor({ sessionId, platform: identity.platform, people: [identity] });
      return {
        prefix: service.prefix,
        commands: listed.map(({ name, summary }) => ({ name: name.split('.').join(' '), summary })),
      };
    },
  };

  return { handlers };
}
