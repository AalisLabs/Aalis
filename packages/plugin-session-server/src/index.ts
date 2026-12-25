import { agent } from '@aalis/api-agent';
import { answerWordOf, approvals } from '@aalis/api-approval';
import { authority } from '@aalis/api-authority';
import { checkpoint } from '@aalis/api-checkpoint';
import { commands } from '@aalis/api-commands';
import { contributions } from '@aalis/api-contributions';
import { events } from '@aalis/api-events';
import { gateway, INBOUND_PHASE } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { i18n } from '@aalis/api-i18n';
import { sessionAttachments } from '@aalis/api-media';
import { compression, historyCleared, memory } from '@aalis/api-memory';
import { messageArchive, speakerOf } from '@aalis/api-message-archive';
import { persona } from '@aalis/api-persona';
import { platform } from '@aalis/api-platform';
import { reach } from '@aalis/api-reach';
import { deletedSince, roomAddressOf, type SessionInfo, sessionManager } from '@aalis/api-session-manager';
import { type Features, type SessionPeer, sessionProtocol } from '@aalis/api-session-protocol';
import { sessionSettings } from '@aalis/api-session-settings';
import { storage } from '@aalis/api-storage';
import { todoList } from '@aalis/api-todo-list';
import { backgroundTasks, tools } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import {
  type BoundOf,
  definePlugin,
  lifecycle,
  logger,
  optional,
  ownHostConfig,
  pluginsService,
  provide,
} from '@aalis/core';
import { getSenderLabel, type IncomingMessage, saidToSelf, wasAddressed, withoutAtSelf } from '@aalis/schema-message';
import { approvalHandlers, createApprovals } from './approvals.js';
import { createBackground } from './background.js';
import { createChanges } from './changes.js';
import { createSessionServer } from './connection.js';
import { listDirs } from './dirs.js';
import { createFileHandles } from './files.js';
import type { IsOwner } from './history.js';
import { openSeenStore } from './seen.js';
import { createSessions } from './sessions.js';
import { t } from './texts.js';
import { createTimeline } from './timeline.js';
import { createTurnControl } from './turns.js';

// ════════════════════════════════════════════════════════════
// plugin-session-server — 会话协议的服务端（契约见 @aalis/api-session-protocol）
//
// owner 的客户端经传输层（WebUI 的 WebSocket 等）接到 sessionProtocol.connect。会话本身在 session-manager 里，
// 本插件把它投影成会话列表（分区、分组、工作区的各组与它们的目录、状态）、按 session:* 事件推增量，转发会话的增删改（删之前按
// 会话管理的 session:holdings 登记列出会一起停掉的）、工作区的
// 登记与取消登记（目录经触及服务判）、工作区附加目录的增删（经触及服务）与设置（会话设置的管理面：各插件声明的按会话字段与
// 会话之上的各层），设置、工作区或宿主配置文档变了推 session/config/changed，列本机文件夹给界面选目录，另记「我的」区的已读时间；
// 订阅一个会话时给出快照，之后把 agent、工具与存档的事件拼成条目推送；条目里她发出的文件给本服务签发的下载句柄，
// 传输层经 resolveFile 核验之后下发；回合控制转给 agent、网关、检查点、压缩与待办，发来的附件先存成会话附件。检查点记下的改动
// 列成会话改过的文件，一个文件改动前后的差异按行求。后台任务登记投影成列表与增量，
// 取输出、停止与按会话树全部停止转给它与 agent。握手给出功能位（发送、回滚、压缩、会话设置、登记工作区、改动各看对话、检查点、
// 压缩、会话设置、触及服务、检查点在不在），服务上下线时推 features/changed。帧里的文字对象按全局层的语言渲染（见 connection.ts）。
// 另提供审批服务（approvals，契约见 @aalis/api-approval）：审批推给在场的客户端与发起它的聊天窗口，连接上的在场上报与应答经它所在的审批面。
// ════════════════════════════════════════════════════════════

const uses = {
  /** 会话表与增删改都经它；审批按会话认它是不是子会话、是不是聊天窗口；读回已读记录时判哪些会话已经删掉 */
  sessionManager,
  /**
   * 已读时间落在本插件的插件数据里；签发文件句柄时按存储根的名字挡掉插件状态；审批的审计写在 data:/audit 下
   */
  storage,
  /** 历史从存档归并 */
  memory,
  /**
   * 回合进出（agent:turn:before、agent:turn:after）、模型的每次回复（agent:llm:after，工具调用按它分批）与定稿校验
   * （agent:reply:before）拼出在途条目，工具结果落库前（agent:tool:after）写上历史要还原的结局；memory:clear 之后重新取快照
   */
  hooks,
  /** session:* 事件推列表增量，agent、工具、存档的写入与记忆改写的事件推条目（含 agent:queue 报的排着的输入） */
  events,
  lifecycle,
  logger,
  provide,
  /** 房间分组的组名：适配器实例的显示名 */
  plugins: pluginsService,
  /** 会话按哪个入口平台选平台档：看根会话的 id 归哪个平台适配器 */
  platform: optional(platform),
  /** 会话设置的管理面：设置的各行、各层、写入与写过的各处，建子会话时写下的那一层；缺席时这些方法与建子会话回 unsupported */
  sessionSettings: optional(sessionSettings),
  /** 宿主配置文档变了（watch）也推 session/config/changed；只收通知，用只读窄面 */
  document: optional(ownHostConfig),
  /** turn/send、turn/continue、turn/resume 发的入站消息只有它收，缺席时这三个方法回 unsupported；全部停止经它放掉还没交给 agent 的 */
  gateway: optional(gateway),
  /** 停止回合 */
  agent: optional(agent),
  /** 回滚 */
  checkpoint: optional(checkpoint),
  /** 手动压缩，用量条目的压缩线 */
  compression: optional(compression),
  /** 计划的快照与清空 */
  todoList: optional(todoList),
  /** 输入框的指令菜单；缺席时 commands/list 回 unsupported */
  commands: optional(commands),
  /** 开轮时问这一轮的回复经不经结构化输出：经的话她说的话在成为回复之前带 pending；缺席时都不经 */
  persona: optional(persona),
  /** 说话人与审批的应答人是不是 owner；缺席时都不是 */
  authority: optional(authority),
  /** 工具卡与审批卡的展示按工具定义上声明的展示种类取；缺席时都走通用卡 */
  tools: optional(tools),
  /** 后台任务的列表、增量、取输出与停止，摘要里在跑的后台任务数；缺席时这几个方法回 unsupported（watch 与全部停止除外） */
  backgroundTasks: optional(backgroundTasks),
  /** 全部停止之后把停了哪些写进会话历史；缺席时不写 */
  messageArchive: optional(messageArchive),
  /** 删之前列出会一起停掉的，按会话管理的 session:holdings 登记数；缺席时 sessions/holdings 回 unsupported */
  contributions: optional(contributions),
  /** 出帧里的文字对象按全局层的语言渲染；缺席时按原文 */
  i18n: optional(i18n),
  /**
   * 登记工作区时判目录，各组里的主目录，增删工作区的附加目录；缺席时 workspace/add、workspace/dirs/* 回 unsupported，
   * 各组不带目录
   */
  reach: optional(reach),
  /** 发来的附件存成会话附件：与会话管理同一个插件提供 */
  attachments: sessionAttachments,
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-session-server',
  displayName: t('displayName'),
  subsystem: 'session',
  uses,
  apply: run,
});

async function run(caps: Caps): Promise<void> {
  const { events, hooks, lifecycle, logger } = caps;
  const signal = lifecycle.use.signal;
  // session-manager 是 required 依赖：它换提供者时本插件随之重新激活，这里存下的引用不会过期
  const sm = caps.sessionManager.use;
  const store = caps.storage.use;
  // 已删的会话只认会话表里没有、会话管理又记着删过（从没删过的 0 次算起）的。会话表没读出来时（读表失败）会话管理既没有会话、也
  // 读不出次数：这时一条都不丢，不把读不出来当成全被删了
  const seen = await openSeenStore(
    store.own,
    logger.use,
    id => sm.getSession(id) === undefined && deletedSince(sm, id, 0),
  );
  const files = createFileHandles(caps.sessionManager);
  const isOwner: IsOwner = (platformName, userId) =>
    userId !== undefined && (caps.authority.present ? caps.authority.use.isOwner(platformName, userId) : false);
  /**
   * 模型在这个会话里调用时写的名字对的那条登记：只在这个会话看得见的里找（处处可见的与它的场所的，同执行器），别的场所里同名的
   * 不算；alias 只指一条，先按它找，再按露出的名字
   */
  const declared = (sessionId: string, tool: string) => {
    const place = sm.placeOf(sessionId).key;
    const seen = (caps.tools.present ? caps.tools.use.getAll() : []).filter(
      t => t.place === undefined || t.place === place,
    );
    return seen.find(t => t.alias === tool) ?? seen.find(t => t.exposed === tool);
  };
  /** 后台任务与审批卡上的展示种类 */
  const displaySpec = (sessionId: string, tool: string) => declared(sessionId, tool)?.display;
  /**
   * 请 agent 重发某会话的用量。房间与它的子会话不填平台，agent 按出生平台算，与群里真实的回合一致；其余会话填连接的
   * 入口平台，与从这条连接发起的回合一致
   */
  const requestUsage = (sessionId: string, platformName: string) => {
    const info = sm.getSession(sessionId);
    const pinned = info !== undefined && sessions.sectionOf(info) === 'rooms';
    void events.use.emit('token:request', pinned ? { sessionId } : { sessionId, platform: platformName });
  };

  /**
   * 这条连接在这个会话上动本机文件的凭据：按它的入口平台与身份此刻能改的范围签发，回滚的写回与看改动读现在的内容都用它；
   * 触及服务不在时没有
   */
  const localFilesCredential = async (sessionId: string, { identity }: SessionPeer) =>
    caps.reach.present
      ? caps.reach.use.forCall({ sessionId, platform: identity.platform, people: [identity] })
      : undefined;

  const inherited = new Set<string>();
  const isRunning = (id: string) => inherited.has(id) || timeline.isRunning(id);
  const approvalsOf = (sessionId: string) => approval.service.list({ sessionId });
  const sessions = createSessions({
    sm,
    seen,
    isRunning,
    runningTasks: () => background.runningBySession(),
    changed: sessionChanged,
    workspacesChanged: () => {
      sessionChanged();
      configChanged();
    },
    reach: caps.reach,
    platform: caps.platform,
    settings: caps.sessionSettings,
    contributions: caps.contributions,
    plugins: caps.plugins.use,
    logger: logger.use,
  });
  const timeline = createTimeline({
    memory: caps.memory,
    todoList: caps.todoList,
    checkpoint: caps.checkpoint,
    reach: caps.reach,
    isOwner,
    signFile: files.sign,
    declared,
    requireSession: sessions.requireSession,
    summarize: sessions.summarize,
    isRoom: sessionId => sm.getSession(sessionId)?.kind === 'room',
    notify: (sessionId, method, params) => server.notifySession(sessionId, method, params),
    requestUsage,
    compressAt: (sessionId, platform) =>
      caps.compression.present ? caps.compression.use.compressAt(sessionId, platform) : undefined,
    approvalsOf,
    signal,
    logger: logger.use,
  });
  const approval = createApprovals({
    events: events.use,
    logger: logger.use,
    auditFile: await store.resolveLocalPath('data:/audit/approvals.jsonl', 'write'),
    displaySpec,
    // 有父会话的是子会话；记了聊天窗口的根会话（IM 的群与私聊）是聊天窗口
    kindOf: sessionId => {
      const info = sm.getSession(sessionId);
      if (info?.parentId) return 'subtask';
      return roomAddressOf(info) ? 'window' : undefined;
    },
    batchOf: timeline.batchOf,
    changed: (card, settlement) => timeline.approval(card, settlement),
  });
  const control = createTurnControl({
    events: events.use,
    gateway: caps.gateway,
    attachments: caps.attachments.use,
    logger: logger.use,
    signal,
    agent: caps.agent,
    checkpoint: caps.checkpoint,
    localFilesCredential,
    compression: caps.compression,
    todoList: caps.todoList,
    commands: caps.commands,
    requireSession: sessions.requireSession,
    isRunning,
    isOwner,
    runningBackground: sessions.runningBackground,
    ownerPrompt: timeline.ownerPrompt,
  });
  const background = createBackground({
    tasks: caps.backgroundTasks,
    agent: caps.agent,
    gateway: caps.gateway,
    archive: caps.messageArchive,
    logger: logger.use,
    titleOf: sessions.titleOf,
    displaySpec,
    requireSession: sessions.requireSession,
    descendantsOf: sessions.descendantsOf,
    isRunning,
    stopping: (sessionId, below) => events.use.emit('session:stopping', sessionId, below),
    notify: build => server.notify('background/changed', build, conn => conn.watchingBackground),
    sessionChanged,
  });
  const changes = createChanges({
    checkpoint: caps.checkpoint,
    localFilesCredential,
    storage: store,
    requireSession: sessions.requireSession,
  });
  const currentFeatures = (): Features => ({
    send: caps.agent.present,
    rewind: caps.checkpoint.present,
    compress: caps.compression.present,
    settings: caps.sessionSettings.present,
    workspaces: caps.reach.present,
    changes: caps.checkpoint.present,
  });
  const server = createSessionServer(
    {
      ...sessions.handlers,
      ...timeline.handlers,
      ...control.handlers,
      ...changes,
      ...background.handlers,
      ...approvalHandlers,
      'dirs/list': listDirs,
    },
    currentFeatures,
    logger.use,
    caps.i18n,
    isOwner,
  );
  // 功能位所看的服务上线或下线（通知在变化之后送达）：与上次推的不同才推给每条连接
  let features = currentFeatures();
  const refreshFeatures = () => {
    const next = currentFeatures();
    if ((Object.keys(next) as Array<keyof Features>).every(key => next[key] === features[key])) return;
    features = next;
    server.notify(
      'features/changed',
      () => ({ features: next }),
      () => true,
    );
  };
  for (const selection of [caps.agent, caps.checkpoint, caps.compression, caps.sessionSettings])
    selection.watch(refreshFeatures);
  // 触及服务上下线时工作区的各组多出或少掉 dirs，而界面收到 features/changed 只换功能位、不重取列表：各组重推一遍
  caps.reach.watch(() => {
    refreshFeatures();
    sessionChanged();
  });

  /**
   * 把这个会话连同各级父会话的最新摘要与删掉的 id 推给 watch 的连接，附最新的房间分组与工作区的各组：父会话的摘要里有按子树算的
   * 字段（在跑的后台工作数、token 合计），子会话的回合与任务进出、token 记账都会改它
   */
  function sessionChanged(id?: string, removes: string[] = [], renamed = false): void {
    server.notify(
      'sessions/changed',
      () => {
        const info = id === undefined ? undefined : sm.getSession(id);
        const changed = info
          ? [info, ...sessions.ancestorsOf(info), ...(renamed ? sessions.descendantsOf(info) : [])]
          : [];
        return { upserts: sessions.summarizeMany(changed), removes, ...sessions.grouping() };
      },
      conn => conn.watching,
    );
  }

  // 同一条记录的默认名由建档时间与父子关系决定。只比较标题和名字，避免每次记账都推送子孙。
  const titles = new WeakMap<SessionInfo, string | undefined>();
  const rememberTitle = (session: SessionInfo) => {
    const title = session.title || session.name;
    const renamed = titles.get(session) !== title;
    titles.set(session, title);
    return renamed;
  };
  const currentAgent = caps.agent.present ? caps.agent.use : undefined;
  for (const session of sm.listSessions()) {
    rememberTitle(session);
    // 上线之前开始的回合没有本次激活的开轮登记。空闲的会话马上落定，在跑的等 agent 通知。
    if (!currentAgent) continue;
    const { id } = session;
    inherited.add(id);
    const finish = () => {
      if (!signal.aborted && inherited.delete(id)) sessionChanged(id);
    };
    currentAgent.idle(id).then(finish, finish);
  }

  const upsert = (session: SessionInfo) => sessionChanged(session.id, [], rememberTitle(session));
  events.use.on('session:created', upsert);
  events.use.on('session:updated', upsert);
  events.use.on('session:completed', upsert);
  events.use.on('session:deleted', id => {
    inherited.delete(id);
    sessionChanged(undefined, [id]);
    server.unsubscribeAll(id);
    timeline.forget(id);
    seen.forget(id).catch(err => logger.use.warn(`删除会话后清理已读记录失败 (${id}):`, err));
  });
  // 设置变了（字段登记增减、场所或会话这一层被改写、会话增删）或宿主配置文档变了（插件配置、平台档、平台类型档等）：每条连接各推
  // 一次，客户端重取打开着的设置。登记与取消登记工作区改了层的列表，会话设置不发事件，由上面的 workspacesChanged 推
  const configChanged = () =>
    server.notify(
      'session/config/changed',
      () => ({}),
      () => true,
    );
  events.use.on('session-settings:changed', configChanged);
  caps.document.follow(document => document.watch(configChanged));

  // 回合真正开始（agent:turn:before）到它的 next 返回之间算运行中；被下游拦下、出错的一轮同样在 finally 里结束
  hooks.use.middleware('agent:turn:before', async (data, next) => {
    const { sessionId } = data;
    const [{ message }] = data.inputs;
    const structured =
      caps.persona.present &&
      caps.persona.use.getReplyReader?.({ sessionId, platform: message.platform }) !== undefined;
    const turn = timeline.begin(data.turnId, sessionId, message.source, structured);
    sessionChanged(sessionId);
    try {
      await turn.run(next);
    } finally {
      turn.end();
      sessionChanged(sessionId);
    }
  });
  hooks.use.middleware('agent:turn:after', async (data, next) => {
    // 审批的回合结束放在这里：服务重载前开始的一轮，开轮时的链里没有本实例的中间件，结束时的这条链里有。调过模型的每一轮都发它
    // （被停下、出错的也发）；不发它的一轮（开轮时被拦下，或调模型之前就出错）没有调工具，也就没有审批
    approval.turnEnded(data.turnId);
    // 这一轮在服务重载前开始，当前实例没有它的实时条目。
    if (!timeline.outcome(data.turnId, data.outcome)) timeline.resync(data.sessionId);
    await next();
  });
  // 工具返回时回合的中止信号已触发：停止时这次调用还没结束。转到后台的调用此时已在登记表里
  hooks.use.middleware('agent:tool:after', async (data, next) => {
    const { sessionId, turnId, callId, signal } = data.toolCallContext;
    if (turnId && callId) {
      const taskId = background.taskOf(sessionId, turnId, callId);
      Object.assign(
        data.metadata,
        await timeline.toolMetadata(turnId, callId, signal?.aborted === true, data.result, taskId),
      );
    }
    await next();
  });
  // 卡在等时这个会话里来了真人发的、叫到她的别的话：在等的卡按拒绝结算，话照常往下走。指令不算，应答词也不算：认得出回哪一张的已在
  // 指令相位截下。每条只算一次，一认出是叫她的就算：私聊与 owner 自己的会话里的、群里 @ 她的、引用她的话的，过了指令相位就认得出，不等前面排着的，
  // 叫得太勤、禁言期里判下来不让她回的也作数；群里别的（叫她名字的、戳她的），过了触发判定与流控才知道，频率挑中的不算叫她。判定要
  // 一会儿，期间新出的卡不是这句话说的：只拒它到的时候在等的，与它们同一批、之后才要批的（见 approvals.ts）
  const waiting = new WeakMap<IncomingMessage, ReturnType<typeof approval.waiting>>();
  const supersede = (message: IncomingMessage, cards: ReturnType<typeof approval.waiting>) => {
    if (message.source !== undefined || !message.userId || answerWordOf(withoutAtSelf(message.content))) return;
    const speaker = speakerOf(message, {
      sessionManager: sm,
      authority: caps.authority.present ? caps.authority.use : undefined,
    });
    cards.supersede(getSenderLabel(speaker?.nickname, speaker?.userId), message.content);
  };
  hooks.use.middleware(INBOUND_PHASE.COMMAND, async ({ message, chat }, next) => {
    const cards = approval.waiting(message.sessionId);
    waiting.set(message, cards);
    // 是不是指令，走到底之后网关才认得出：登记它的一方在重载时要等一阵，在等的卡按这句话到的时候算。等的期间本插件停下了的，卡已随它结了
    await next();
    if (signal.aborted || message.takenAsCommand) return;
    if (!chat?.multiParty || saidToSelf(message)) supersede(message, cards);
  });
  hooks.use.middleware(INBOUND_PHASE.FLOW, async ({ message }, next) => {
    const cards = waiting.get(message);
    if (cards && wasAddressed(message)) supersede(message, cards);
    await next();
  });
  hooks.use.middleware('agent:llm:after', async (_data, next) => {
    timeline.modelReplied();
    await next();
  });
  hooks.use.middleware('agent:reply:before', async (_data, next) => {
    timeline.replyCheck();
    await next();
  });
  /**
   * 会话历史的结构变了（压缩做完、清掉消息历史、history:changed）：订阅的客户端重新取快照，有人订阅、手上有用量的会话请 agent
   * 重报用量。用量只在 agent 调模型与回应 token:request 时报，不重报的话要等这个会话下一次调模型才变
   */
  const historyChanged = (sessionId: string, subscribed = server.subscribedSessions()) => {
    timeline.resync(sessionId);
    timeline.staleUsage(sessionId, subscribed.has(sessionId));
  };
  // 消息历史清掉之后（/clear）；只清别的类型（摘要、召回的记忆等）时聊天记录没变，提示里有什么变了，只重报用量。删除会话也经这条钩子，
  // 那时会话已不在，删除由列表增量告知
  hooks.use.middleware('memory:clear', async (data, next) => {
    await next();
    if (historyCleared(data)) timeline.clearHistory(data.scope === 'all' ? undefined : data.sessionId);
    const context = !data.types || data.types.includes('context');
    const subscribed = server.subscribedSessions();
    const ids = data.scope === 'all' ? new Set([...subscribed, ...timeline.usageSessions()]) : [data.sessionId];
    for (const id of ids) {
      if (id === undefined || !sm.getSession(id)) continue;
      if (context) historyChanged(id, subscribed);
      else timeline.staleUsage(id, subscribed.has(id));
    }
  });
  events.use.on('outbound:stream', timeline.stream);
  events.use.on('tool:execute', timeline.tool);
  events.use.on('tool:output', timeline.toolOutput);
  events.use.on('background:changed', background.changed);
  events.use.on('outbound:message', timeline.outbound);
  events.use.on('message-archive:written', ({ sessionId, message }) => timeline.written(sessionId, message));
  events.use.on('memory:messages-rewritten', ({ sessionId, messages }) => timeline.rewritten(sessionId, messages));
  // 入站记成了最终的样子：一到就记下的那一条补完了，或附件识别落定之后补上了（落盘的地址这时才有）。时间线上它是先前写下的样子，
  // 按最终的样子换掉客户端已有的；记下就是最终样子的，换成一样的
  events.use.on('inbound:message:archived', ({ sessionId, archivedMessage }) =>
    timeline.rewritten(sessionId, [archivedMessage]),
  );
  events.use.on('todo:updated', timeline.plan);
  // 能回滚的回合变了：带会话的推给订阅它的连接，不带的推给每个被订阅的会话；没人订阅的不去取
  events.use.on('checkpoint:changed', ({ sessionId }) => {
    for (const id of server.subscribedSessions()) {
      if (sessionId !== undefined && id !== sessionId) continue;
      timeline.rewind(id).catch(err => logger.use.warn(`取会话 ${id} 能回滚的回合失败:`, err));
    }
  });
  events.use.on('agent:queue', ({ sessionId, waiting }) => timeline.queue(sessionId, waiting));
  events.use.on('token:usage', timeline.usage);
  events.use.on('session:step', step => {
    timeline.step(step);
    if (step.kind === 'compress' && step.status === 'done') historyChanged(step.sessionId);
  });
  events.use.on('history:changed', ({ sessionId }) => historyChanged(sessionId));

  caps.provide.use(
    sessionProtocol,
    { connect: server.connect, resolveFile: files.resolve },
    { label: t('protocolLabel') },
  );
  caps.provide.use(approvals, approval.service, { label: t('approvalsLabel') });
  // 取消信号在开始关的那一刻断开，先于对外登记的撤回：这时结算没结的审批，还挂着的审批面上拿到过卡的客户端收得到结算
  // （必需审批服务的插件已先关完、它登记的审批面已摘掉；可选地用它的不排先后）；之后的请求直接拒绝
  signal.addEventListener('abort', () => approval.close());
  // 对外登记撤回之后断开现有连接：客户端重连时接到新的提供者。停用完成之前把审计和已读记录写完；在做的回滚与撤销等它们做完：
  // 写回每个文件都按凭据现判，判要用会话管理，本插件关完它才开始关
  lifecycle.use.onDispose(async () => {
    background.dispose();
    server.disconnectAll('会话服务已停止');
    await Promise.all([approval.flushed(), seen.flushed(), control.rewound()]);
  }, '断开会话连接、写完审计和已读记录、等回滚做完');
}
