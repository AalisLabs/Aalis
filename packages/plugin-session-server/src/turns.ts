// ════════════════════════════════════════════════════════════
// 回合控制：发消息、工具调用达到上限后继续、接着做被打断的一轮、停止、手动压缩、回滚与撤销回滚、清空待办，与输入框的指令菜单。
// 消息以连接的身份（传输层认证出的平台与用户）发进入站事件，经网关进 agent，与平台适配器收到的消息走同一条路；网关不在时
// 没人收，回 unsupported、不发。只有文字、是应答词（「同意」「这一轮都同意」）、带着发的人看着的那张卡的，轮到它交出时经这条
// 连接应答那张卡、不发。接着做被打断的一轮不按连接的身份，按那一轮的事实注入（指令 /continue 也经它）。附件先存成会话附件（api-media 的
// sessionAttachments），消息里带存储地址，与适配器落盘后交出的同一个形状。停止、压缩、回滚与撤销回滚、清空待办转给对应的服务，
// 服务不在回 unsupported。指令菜单按这条连接的身份向指令服务取（与这条连接发来的指令同一个身份），服务不在回 unsupported。
// ════════════════════════════════════════════════════════════

import type { AgentService } from '@aalis/api-agent';
import { answerWordOf } from '@aalis/api-approval';
import type { TurnPeople } from '@aalis/api-authority';
import type { CheckpointService } from '@aalis/api-checkpoint';
import type { CommandService } from '@aalis/api-commands';
import type { Events } from '@aalis/api-events';
import { type GatewayService, inOrder, type Tails } from '@aalis/api-gateway';
import type { AttachmentReceipt, SessionAttachmentsService } from '@aalis/api-media';
import type { CompressionService } from '@aalis/api-memory';
import type { ReachCredential } from '@aalis/api-reach';
import type { SessionInfo } from '@aalis/api-session-manager';
import { RPC_ERROR_CODES, type SessionMethodParams, type SessionPeer } from '@aalis/api-session-protocol';
import type { TodoListService } from '@aalis/api-todo-list';
import type { Logger, ServiceSelection } from '@aalis/core';
import {
  type IncomingMessage,
  type Message,
  type MessageAttachment,
  onePerson,
  sameIdentity,
} from '@aalis/schema-message';
import { detectMediaFormat, FILE_HEAD_BYTES } from '@aalis/util-file-signature';
import { respondOn } from './approvals.js';
import { failure, type MethodHandlers, ProtocolError, type ServerConnection } from './connection.js';
import { t } from './texts.js';

/** 工具调用达到上限后请她接着做 */
const CONTINUE_PROMPT = '[请继续执行未完成的工具调用]';

/** 接着做被打断的那一轮：写给模型的一句 */
const RESUME_PROMPT =
  '[接着做] 上面被打断的那一轮现在接着做。已经执行完的工具调用以上面的记录为准，不再重做；结果写着被中止或出错的那几次，先查清做到了哪一步再定要不要重做。';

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
  /** 回滚与撤销写回本机文件用的这条连接的凭据；没有时检查点不写回、如实报错 */
  localFilesCredential(sessionId: string, peer: SessionPeer): Promise<ReachCredential | undefined>;
  compression: ServiceSelection<CompressionService>;
  todoList: ServiceSelection<TodoListService>;
  commands: ServiceSelection<CommandService>;
  requireSession(id: string): SessionInfo;
  /** 这个会话有回合在跑 */
  isRunning(sessionId: string): boolean;
  isOwner(platform: string, userId: string): boolean;
  runningBackground(session: SessionInfo): number;
  /** 这几条存档消息里 owner 发的提问的文字（同时间线上提问条目的文字），空行连起来；没有时没有 */
  ownerPrompt(sessionId: string, messages: readonly Message[]): string | undefined;
}

type TurnHandlers = Pick<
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
>;

/** resume 接着做被打断的最近一轮，rewound 等在做的回滚与撤销都做完 */
export function createTurnControl(deps: TurnControlDeps) {
  const { events, requireSession } = deps;

  /**
   * 客户端发来的附件进入站消息：种类按文件头判定，mimeType 是判定格式的 MIME，不是媒体的写 application/octet-stream，下游看不到
   * 浏览器报的类型。先存成这个会话的附件（带上客户端给的文件名），data 是这个存储地址；存不下来时记一条告警，data 照旧是内联
   * 数据（类型头换成同一个 MIME），由下游各自处理。不抛错。发送入口已核过整批附件的编码
   */
  async function inboundAttachment(
    store: AttachmentReceipt['store'],
    sessionId: string,
    { bytes, name }: { bytes: Buffer; name?: string },
  ): Promise<MessageAttachment> {
    const format = detectMediaFormat(bytes.subarray(0, FILE_HEAD_BYTES));
    const kind: MessageAttachment['kind'] = format?.kind ?? 'file';
    const mimeType = format?.mime ?? 'application/octet-stream';
    const attachment = { kind, mimeType, ...(name !== undefined ? { name } : {}) };
    try {
      return { ...attachment, data: await store({ kind, bytes, name }) };
    } catch (err) {
      deps.logger.warn(`客户端发来的附件没能存下，照内联数据交出（session=${sessionId}）:`, err);
      return { ...attachment, data: `data:${mimeType};base64,${bytes.toString('base64')}` };
    }
  }

  /** 各会话在途的发送的队尾 */
  const sending: Tails = new Map();
  /** 各会话在做的回滚、撤销与范围回滚的预览 */
  const rewinding = new Map<string, Promise<unknown>>();
  const compressing = new Set<string>();
  const ensureNotRewinding = (sessionId: string) => {
    if (rewinding.has(sessionId)) throw failure('conflict', t('rewindBusy'));
  };

  /**
   * 发一条入站消息：附件先存下来，同一会话的各条按发来的先后交出（api-gateway 的 inOrder）。存附件从收到时就开始（同一会话的
   * 各份由会话附件服务依次写）；交出这一步排队，前面几条都交出了、自己的附件也存完了才交，不同会话互不等待；交不出的错误由这一条
   * 的请求回给客户端，不拦后面的。
   * 本插件开始关之后不再交出、请求回错误：关的时候连接随即断开，客户端按发送失败算、留着没发出的内容，这时再交出，重发时就进了两遍。
   * 交出的那一拍再核会话与网关：存附件期间会话删了的回 not-found、存下的附件删掉（会话附件的 handOver，与平台适配器同一个
   * 做法）；网关停了的回 unsupported，附件留给这个会话之后的清理（同名同内容是同一份，这个会话里别的消息可能也指着同一个文件）。
   * 网关收下就回，回合的进展经条目推送。
   * 只有文字、是应答词、带着发的人看着的那张卡（answering）的，交出的那一拍经这条连接应答那张卡、不发，同 approval/respond：
   * 那张已经结算的回已结算，不应答别的卡（应答被拒的由这一条的请求回给客户端）；不带卡的应答词照常发出
   */
  function send(
    conn: ServerConnection,
    { sessionId, content, attachments = [], answering }: SessionMethodParams<'turn/send'>,
  ) {
    requireSession(sessionId);
    ensureNotRewinding(sessionId);
    if (!deps.gateway.present) throw failure('unsupported', t('noGateway'));
    // 解码器会跳过非法字符。逐份回编码核对字符、长度和填充，整批通过后才开始存。
    const files = attachments.map(({ data, name }) => {
      const body = data.slice(data.indexOf(',') + 1);
      const bytes = Buffer.from(body, 'base64');
      if (bytes.toString('base64') !== body) throw new ProtocolError(RPC_ERROR_CODES.invalidParams, t('badBase64'));
      return { bytes, name };
    });
    const { platform, userId } = conn.peer.identity;
    const decision = attachments.length === 0 ? answerWordOf(content) : undefined;
    const upload = deps.attachments.receive(sessionId, { from: platform, sender: userId });
    const delivered = inOrder(sending, sessionId, async () => {
      const landed = await Promise.all(files.map(file => inboundAttachment(upload.store, sessionId, file)));
      return async () => {
        deps.signal.throwIfAborted();
        ensureNotRewinding(sessionId);
        if (decision && answering) {
          respondOn(conn.attendance, { ...answering, decision });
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
        deps.signal.throwIfAborted();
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
   * 那一轮，不随发起的人。给了 sender（发起的人）的按它判能不能用，同 /stop：恰好一个人，在被打断的那一轮的人里或是 owner。接不上、
   * 不能用时抛错；核完当场登记，连着两次只有一次交出；交出就返回，不等续的那一轮跑完，之后网关报的错只记告警
   */
  function resume(sessionId: string, sender?: TurnPeople): void {
    deps.signal.throwIfAborted();
    ensureNotRewinding(sessionId);
    const { lastTurn } = requireSession(sessionId);
    if (!deps.gateway.present) throw failure('unsupported', t('noGateway'));
    // agent 不在时网关只把这条通知记进历史，会话里什么都不说：发起的人当场知道接不上
    if (!deps.agent.present) throw failure('unsupported', t('noAgentToResume'));
    if (deps.isRunning(sessionId) || resuming.has(sessionId)) throw failure('conflict', t('resumeBusy'));
    const origin = lastTurn?.origin;
    if (!origin) throw failure('conflict', t('notInterrupted'));
    if (sender) {
      const by = onePerson(sender);
      const allowed = by && (origin.people.some(who => sameIdentity(who, by)) || deps.isOwner(by.platform, by.userId));
      if (!allowed) throw failure('forbidden', t('resumeDenied'));
    }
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
  }

  /** 检查点与写回本机文件的凭据：按发起的那条连接（入口平台与身份）此刻能改的范围；检查点不在回 unsupported */
  async function rewinder(sessionId: string, peer: SessionPeer) {
    if (!deps.checkpoint.present) throw failure('unsupported', t('noCheckpoint'));
    const checkpoint = deps.checkpoint.use;
    return { checkpoint, credential: await deps.localFilesCredential(sessionId, peer) };
  }

  /** 范围操作要求会话空闲，单轮只检查互斥和会话是否存在。操作期间挡住发送、压缩与别的回滚。 */
  async function withRewindGuard<T>(sessionId: string, peer: SessionPeer, range: boolean, run: () => Promise<T>) {
    if (range) {
      const { platform, userId } = peer.identity;
      const session = deps.isOwner(platform, userId) && requireSession(sessionId);
      if (!session || session.kind !== 'owner') throw failure('forbidden', t('rangeOwnerOnly'));
      if (
        deps.isRunning(sessionId) ||
        deps.runningBackground(session) > 0 ||
        sending.has(sessionId) ||
        resuming.has(sessionId) ||
        compressing.has(sessionId) ||
        rewinding.has(sessionId)
      )
        throw failure('conflict', t('rangeWait'));
    } else {
      ensureNotRewinding(sessionId);
      requireSession(sessionId);
    }
    const work = run();
    rewinding.set(sessionId, work);
    try {
      return await work;
    } finally {
      rewinding.delete(sessionId);
    }
  }

  const handlers: TurnHandlers = {
    'turn/send': async ({ sessionId, content, attachments, answering }, conn) => {
      await send(conn, { sessionId, content: content.trim(), attachments, answering });
      return {};
    },
    'turn/continue': async ({ sessionId }, conn) => {
      await send(conn, { sessionId, content: CONTINUE_PROMPT });
      return {};
    },
    // 与发消息排在同一队里，轮到时才核
    'turn/resume': async ({ sessionId }) => {
      await inOrder(sending, sessionId, async () => async () => resume(sessionId));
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
    'session/compress': async ({ sessionId }) => {
      requireSession(sessionId);
      ensureNotRewinding(sessionId);
      if (compressing.has(sessionId)) throw failure('conflict', t('compressBusy'));
      if (!deps.compression.present) throw failure('unsupported', t('noCompression'));
      const compression = deps.compression.use;
      compressing.add(sessionId);
      try {
        await compression.compress(sessionId, { reason: 'manual' });
      } finally {
        compressing.delete(sessionId);
      }
      return {};
    },
    'turn/rewind/preview': ({ sessionId, turnId, scope }, conn) =>
      withRewindGuard(sessionId, conn.peer, true, async () => {
        if (!deps.checkpoint.present) throw failure('unsupported', t('noCheckpoint'));
        return deps.checkpoint.use.previewRange(sessionId, turnId, scope);
      }),
    'turn/rewind': async ({ sessionId, turnId, scope, expectedRevision }, conn) => {
      const run = async () => {
        const { checkpoint, credential } = await rewinder(sessionId, conn.peer);
        // 那一轮删掉的各条不上线，只交回其中 owner 发的话：进一轮之前就记下的输入不带回合 id，客户端按回合认不出
        const { removedMessages, ...result } =
          expectedRevision === undefined
            ? await checkpoint.rollback(sessionId, turnId, scope, credential)
            : await checkpoint.rollbackRange(sessionId, turnId, scope, expectedRevision, credential);
        const prompt = deps.ownerPrompt(sessionId, removedMessages);
        return prompt === undefined ? result : { ...result, prompt };
      };
      return withRewindGuard(sessionId, conn.peer, expectedRevision !== undefined, run);
    },
    'turn/rewind/undo': async ({ sessionId, turnId, rangeId }, conn) => {
      const run = async () => {
        const { checkpoint, credential } = await rewinder(sessionId, conn.peer);
        const { removedMessages: _none, ...result } =
          rangeId === undefined
            ? await checkpoint.undoRollback(sessionId, turnId, credential)
            : await checkpoint.undoRange(sessionId, rangeId, credential);
        return result;
      };
      return withRewindGuard(sessionId, conn.peer, rangeId !== undefined, run);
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
  return { handlers, resume, rewound: () => Promise.allSettled(rewinding.values()) };
}
