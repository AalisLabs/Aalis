// ════════════════════════════════════════════════════════════
// 审批（契约见 @aalis/api-approval）：发起、推送、在场、排队、应答核验、结算、回给模型的话与审计。
//
// 审批只有一种，发起方给出这一张谁能批（canAnswer）与卡上写的要什么人批；能不能出卡由发起方判，这里只管推送与之后的事。
// 推给谁、算谁在场看接入：客户端（WebUI、终端）覆盖全部，身份能批这一张、在场的才推、才算；最近一次活动在 10 分钟内、或推给它的
// 卡还没结的算在场，上报离开时推给它、还没结的卡对它算没收到，变为在场时补推。聊天窗口那一份（登记审批面时给了 windows 的）
// 覆盖聊天窗口的会话里的审批，不看谁、不判在场：一推出就推，接上时补推，这些审批因此一直有覆盖。子会话里不出卡，
// 发起时当场按拒绝结算；发起时没有覆盖它的在场接入直接拒绝。同一会话的审批排队，一次只推出一张卡，等待从推出那一刻算起；不设
// 频率上限。轮到时没有覆盖它的在场接入的直接拒绝；推出之后不再看在场。等满 30 秒、卡在等时这个会话里来了叫到她的别的话、
// 发起方撤卡、发起方的中止信号断开、服务停止时结算。被别的话拒掉过卡的，模型同一次回复里叫出、之后才要批的按同一句话拒，不再出卡，
// 「这一轮都批」罩着的也一样：她要到下一次回复才看得到这句话。
// 应答先答先得：已结算的一律回已结算；还在等的，id 由本服务签发、归这个接入覆盖（否则不认识），应答人（客户端的身份，聊天窗口里
// 是回复的人）能批这一张（这一轮恰好一个人时他拒绝自己这张除外：不要求他能批，算他拒绝，来源 answer），内容哈希一致。
// 「这一轮都批」按回合记下点的那一张，同一会话同一回合同一条登记之后的请求合条件的不出卡、按批准结算（排着的当场结算），回合结束即删。
// 请求与决定成对追加到数据目录的 state/audit/approvals.jsonl，不进模型上下文；每个结算另记一行 info 日志（会话、工具、结局、原因）。
// ════════════════════════════════════════════════════════════

// biome-ignore lint/style/noRestrictedImports: 请求在发起的同一拍里定下去留与排队次序，内容哈希要同步算；异步的摘要会让并行的请求按完成先后乱序
import { createHash } from 'node:crypto';
// biome-ignore lint/style/noRestrictedImports: 审计是只追加的记录，存储服务没有追加写；位置向存储服务要（data:/audit）
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  Approval,
  ApprovalAnswer,
  ApprovalAttendance,
  ApprovalFacts,
  ApprovalIdentity,
  ApprovalOutcome,
  ApprovalRefusal,
  ApprovalRequest,
  ApprovalResponse,
  ApprovalService,
  ApprovalSettlement,
  ApprovalSink,
  ApprovalSource,
  SettledState,
  SurfaceBinding,
} from '@aalis/api-approval';
import type { Events } from '@aalis/api-events';
import type { ToolDisplay } from '@aalis/api-tools';
import type { Logger } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';
import { onePerson, quoted, readableMentions, sameIdentity } from '@aalis/schema-message';
import { createBoundedMap } from '@aalis/util-bounded-map';
import { truncateChars } from '@aalis/util-text-normalize';
import { failure, type MethodHandlers } from './connection.js';
import { otherArgs, resolveDisplay } from './display.js';
import { t } from './texts.js';

/** 推出之后等应答的时限 */
const APPROVAL_WAIT_MS = 30_000;
/** 客户端最近一次活动在这段时间内算在场 */
const PRESENCE_WINDOW_MS = 10 * 60_000;
/** 记住最近结算的这么多个 id：后到的应答回 approval-settled，更早的按不认识的 id 处理 */
const SETTLED_MEMORY = 1000;
/** 卡在等时来的别的话写进回给模型的原因时留的字数 */
const SAID_MAX = 200;

interface SurfaceRecord {
  name: string;
  /** 登记它的插件实例 */
  registrant: string;
  attendees: Set<Attendee>;
}

interface Attendee {
  surface: SurfaceRecord;
  /** 客户端的身份；聊天窗口那一份没有：推给它不看谁，应答各带回复的人 */
  who?: ApprovalIdentity;
  sink: ApprovalSink;
  /** 客户端在场到这个时刻为止；离开或从没上报过活动为 0 */
  until: number;
  /** 推给它、还没结、它也没上报过离开的：有就算客户端在场 */
  held: Set<Pending>;
}

interface Pending {
  id: string;
  req: ApprovalRequest;
  /** 所在会话是聊天窗口还是子会话；都不是（WebUI 里建的根会话、不在会话表里的）时没有 */
  kind?: SessionKind;
  signal?: AbortSignal;
  /** 发起的时刻，等待时长从这里算 */
  at: number;
  facts: ApprovalFacts;
  contentHash: string;
  resolve(outcome: ApprovalOutcome): void;
  offAbort?: () => void;
  /** 推出之后才有 */
  approval?: Approval;
  timer?: ReturnType<typeof setTimeout>;
  /** 推给过的客户端（含之后上报过离开的），结算时通知它们 */
  delivered: Set<Attendee>;
}

/** 有人点了「这一轮都批」的一张：它的 id 与请求，点的人 */
interface Grant {
  id: string;
  req: ApprovalRequest;
  who: ApprovalIdentity;
}

/** 结算的应答人：有人应答的是他、他所在的审批面与说明（点的是「这一轮都批」的带 forTurn）；免卡批准的是罩着它的那一次 */
type Answered = { who: ApprovalIdentity; surface: SurfaceRecord; note?: string; forTurn?: true } | { grant: Grant };

/** 工具卡认审批用的几项：推出的审批对象，或发起时就结算、没有对象的请求 */
type ApprovalRef = Pick<Approval, 'id' | 'turnId' | 'callId'>;

/** 审批所在的会话：聊天窗口（记了聊天窗口的根会话），或子会话 */
type SessionKind = 'window' | 'subtask';

interface ApprovalDeps {
  events: Events;
  logger: Logger;
  /** 审计文件的绝对路径 */
  auditFile: string;
  /** 这个会话里这一条登记（alias 或露出的名字）在工具定义上声明的展示种类：卡片上的事实按它取 */
  displaySpec(sessionId: string, tool: string): ToolDisplay | undefined;
  /** 会话是聊天窗口还是子会话；都不是、不在会话表里时为 undefined */
  kindOf(sessionId: string): SessionKind | undefined;
  /** 这次工具调用所在的一批（模型同一次回复里叫出的相同，工具卡的 batch）；在跑的回合里没有它的工具卡时没有 */
  batchOf(call: Pick<ApprovalRequest, 'turnId' | 'callId'>): string | undefined;
  /** 这次调用转到了后台 */
  inBackground(sessionId: string, turnId: string, callId: string): boolean;
  /** 一个审批推出或结算了（结算时带上怎样结算的，发起时就结算的也算）：工具卡跟着变 */
  changed(approval: ApprovalRef, settlement?: ApprovalSettlement): void;
}

// ───────── 事实与哈希 ─────────

/** 统一差异的行首：上下文、删、加 */
const MARK = { context: ' ', removed: '-', added: '+' } as const;

/**
 * 卡片上的事实：按工具声明的展示种类从参数里取，各项逐字；用掉的参数不在 params 里重复。没声明（或解析不出）的，
 * 全部参数都在 params 里；命令写在定义里的取定义里的原文，参数全在 params 里。改文件的差异写成统一差异的行；审批在执行
 * 之前，差异没有行号，不带 @@ 行
 */
function factsOf(spec: ToolDisplay | undefined, args: Record<string, unknown>): ApprovalFacts {
  const display = resolveDisplay(spec, args);
  if (display?.kind === 'command') {
    const { command, cwd, params = {} } = display;
    return { command, ...(cwd === undefined ? {} : { cwd }), params };
  }
  if (!display || spec?.kind !== 'file-change') return { params: { ...args } };
  const patch = display.hunks.flatMap(hunk => hunk.lines.map(line => MARK[line.op] + line.text)).join('\n');
  return { diff: { path: display.path, patch }, params: otherArgs(spec.fields, args) };
}

/** 请求内容的哈希：会话、回合、调用、工具与参数 */
function hashOf(req: ApprovalRequest): string {
  const content = [req.sessionId, req.turnId ?? null, req.callId ?? null, req.tool, req.args];
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

// ───────── 回给模型的话 ─────────

/** 各结算来源：被什么拦下、能不能再申请（拒绝另附说明，要的人自己批不了的另写要谁批）。不指名应答人 */
const REASONS: Record<Exclude<ApprovalSource, 'answer' | 'unqualified'>, [reason: string, again: string]> = {
  absent: ['没人在场，没有人能批准', '有能批的人在场时可以再申请；不要换别的办法绕过，先说明需要批准什么'],
  subtask: [
    '子会话里不出审批卡，没有人能在这里批准',
    '不能在子会话里申请；不要换别的办法绕过，把需要批准的事交回主会话，由主会话申请',
  ],
  timeout: [`等了 ${APPROVAL_WAIT_MS / 1000} 秒没有人应答`, '可以再申请；不要换别的办法绕过'],
  'next-message': [
    '卡还在等的时候，这个会话里来了别的话，按拒绝算',
    '照对方的意思调整，还要做的话可以再申请；不要换别的办法绕过',
  ],
  'settings-changed': ['这个会话的档位、审批设置或权限变了，这张卡已撤掉', '可以按新的设置再申请'],
  'turn-ended': ['发起它的调用已停下', '可以在新的一轮里再申请'],
  shutdown: ['审批服务已停止', '服务恢复后可以再申请'],
};

/** 日志里的结局 */
const OUTCOMES: Record<SettledState, string> = { approved: '批准', denied: '拒绝', expired: '过期', cancelled: '撤销' };

const UNQUALIFIED = '要的人自己批不了这一张，回的批准按拒绝算';

/**
 * 卡在等时来的别的话写进回给模型的原因：谁说了什么，排成一行、@ 写成「@名字」、长的截断。那句话还可能在判定、排着，或没让她回，
 * 模型在这里就看得到它。没有写说话人的（受众只有 owner 的会话）写「对方」，没写文字的（只有附件）写发了别的内容
 */
function supersededBy(speaker: string | undefined, content: string): string {
  const said = truncateChars(readableMentions(content).trim(), SAID_MAX, '…');
  return `卡还在等的时候，${speaker ?? '对方'}${said ? `说了${quoted(said)}` : '发了别的内容'}，按拒绝算`;
}

/** detail：应答时附的说明；卡在等时来了别的话的是写明那句话的原因（{@link supersededBy}） */
function denialFor(source: ApprovalSource, detail: string | undefined, approver: number | 'owner'): string {
  const [reason, again] =
    source === 'answer'
      ? [`被拒绝了${detail ? `，说明：「${detail}」` : ''}`, '不要原样再申请，按拒绝的意思调整']
      : source === 'unqualified'
        ? [
            UNQUALIFIED,
            `要${approver === 'owner' ? ' owner ' : ` ${approver} 级以上的人`}批准；有能批的人在场时可以再申请`,
          ]
        : [detail ?? REASONS[source][0], REASONS[source][1]];
  return `需要批准的操作没有执行。原因：${reason}。能否再申请：${again}。`;
}

/** 日志里的结算原因 */
function reasonOf(source: ApprovalSource, by: Answered | undefined): string {
  if (source === 'unqualified') return UNQUALIFIED;
  if (source !== 'answer') return REASONS[source][0];
  if (by && 'grant' in by) return '这一轮已有人点了这一轮都批';
  return by?.forTurn ? '有人应答，这一轮都批' : '有人应答';
}

// ───────── 服务 ─────────

export function createApprovals(deps: ApprovalDeps) {
  const surfaces = new Set<SurfaceRecord>();
  /** 每个会话的审批队列：队首推出了就有 approval，其余排着 */
  const queues = new Map<string, Pending[]>();
  /** 最近结算的审批 id */
  const settledIds = createBoundedMap<string, true>({ max: SETTLED_MEMORY });
  /** 按回合记下点了「这一轮都批」的各张 */
  const grants = new Map<string, Grant[]>();
  /** 有卡被别的话拒掉的各批调用（{@link ApprovalDeps.batchOf}）：所在的回合，写明那句话的原因 */
  const superseded = new Map<string, { turnId: string | undefined; detail: string }>();

  let closed = false;

  // 写入排队：请求总在它的决定之前落盘
  let writing: Promise<void> = Promise.resolve();
  function audit(record: Record<string, unknown>): void {
    // 换行写在每条前面：上一条只写了一半（磁盘满、断电）时，这一条照样自成一行
    const line = `\n${JSON.stringify(record)}`;
    writing = writing
      .then(async () => {
        await mkdir(dirname(deps.auditFile), { recursive: true });
        await appendFile(deps.auditFile, line);
      })
      .catch(err => deps.logger.warn(`审批审计追加失败 (${deps.auditFile}):`, err));
  }

  /** 通知审批面与工具卡：哪个接收方出错只告警，不影响结算、排队与别的接收方 */
  function tell(what: string, notify: () => void): void {
    try {
      notify();
    } catch (err) {
      deps.logger.warn(`审批${what}的通知出错:`, err);
    }
  }

  /** 要它的调用转到了后台：它的回合不等它，可能已经结束 */
  const detached = ({ sessionId, turnId, callId }: ApprovalRequest) =>
    turnId !== undefined && callId !== undefined && deps.inBackground(sessionId, turnId, callId);
  /** 回合在等的、没有判定要问的项：卡上有「这一轮都批」 */
  const turnable = (req: ApprovalRequest): req is ApprovalRequest & { turnId: string } =>
    req.turnId !== undefined && !detached(req) && !req.asks?.length;
  /** 接入覆盖这张：客户端覆盖全部；聊天窗口那一份覆盖聊天窗口的会话里的 */
  const covers = ({ who }: Attendee, { kind }: Pending) => who !== undefined || kind === 'window';
  /** 这一轮恰好一个人时是他：拒绝自己这张不要求他能批，算他拒绝（来源 answer）；几个人或没有人的一轮没有这样的人 */
  const initiates = (who: ApprovalIdentity, { req }: Pending) => {
    const one = onePerson(req.people);
    return one !== undefined && sameIdentity(one, who);
  };
  /**
   * 这个人此刻能批这一张。canAnswer 是发起方交来的回调，取消信号的 abort 监听与定时器回调里也会经这里调到它，那里抛出去就是
   * 未捕获异常：抛错按不能批算，只告警
   */
  const answers = (req: ApprovalRequest, who: ApprovalIdentity) => {
    try {
      return req.canAnswer(who);
    } catch (err) {
      deps.logger.warn('审批发起方给的 canAnswer 出错，按不能批算:', err);
      return false;
    }
  };
  /**
   * 推给谁、算谁在场都看这一条：接入覆盖这张，且客户端的身份能批（不能批的，推给它、算它在场都只会让审批空等；聊天窗口那一份
   * 不看谁）
   */
  const attends = (attendee: Attendee, pending: Pending) =>
    covers(attendee, pending) && (attendee.who === undefined || answers(pending.req, attendee.who));
  /**
   * 罩着这一张的「这一轮都批」：同一会话同一回合同一条登记，这一张没有要问的项，点的人此刻能批它，它的名单里此刻不能批的人都在
   * 点的那一张的名单里
   */
  const grantFor = ({ req }: Pending) =>
    turnable(req)
      ? grants
          .get(req.turnId)
          ?.find(
            grant =>
              grant.req.sessionId === req.sessionId &&
              grant.req.alias === req.alias &&
              answers(req, grant.who) &&
              req.people.every(
                person => grant.req.people.some(other => sameIdentity(other, person)) || answers(req, person),
              ),
          )
      : undefined;
  /** 它此刻在场：聊天窗口那一份一直在场；客户端最近一次活动在时限内，或推给它的卡还没结 */
  const isPresent = (attendee: Attendee, now: number) =>
    attendee.who === undefined || now < attendee.until || attendee.held.size > 0;
  /** 此刻在场、覆盖这张的接入 */
  const present = (now: number, pending: Pending) =>
    [...surfaces].flatMap(surface =>
      [...surface.attendees].filter(attendee => isPresent(attendee, now) && attends(attendee, pending)),
    );
  /** 已推出、还没结的 */
  const shown = () => [...queues.values()].flatMap(queue => (queue[0]?.approval ? [queue[0]] : []));

  /** 推给它：它此刻拿着这张，结算时通知它；已经拿着的不重推 */
  function deliver(pending: Pending, attendee: Attendee): void {
    const { approval } = pending;
    if (!approval || attendee.held.has(pending) || !attends(attendee, pending)) return;
    attendee.held.add(pending);
    pending.delivered.add(attendee);
    tell('推出', () => attendee.sink.requested(approval));
  }

  /** detail 见 {@link denialFor}，应答的取它附的说明 */
  function settle(
    pending: Pending,
    state: SettledState,
    source: ApprovalSource,
    by?: Answered,
    detail = by && !('grant' in by) ? by.note : undefined,
  ): void {
    pending.offAbort?.();
    clearTimeout(pending.timer);
    const { sessionId } = pending.req;
    const queue = queues.get(sessionId) ?? [];
    const index = queue.indexOf(pending);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) queues.delete(sessionId);
    const now = Date.now();
    const responder = by && ('grant' in by ? by.grant.who : by.who);
    const forTurn = by !== undefined && ('grant' in by || by.forTurn === true);
    const settlement: ApprovalSettlement = {
      state,
      source,
      at: now,
      ...(responder && { by: responder }),
      ...(forTurn && { forTurn: true }),
    };
    const approval = pending.approval;
    if (approval) {
      approval.state = state;
      settledIds.set(approval.id, true);
      for (const attendee of pending.delivered) {
        attendee.held.delete(pending);
        if (attendee.surface.attendees.has(attendee))
          tell('结算', () => attendee.sink.settled(approval.id, settlement));
      }
      void deps.events.emit('approval:settled', approval);
    }
    // 没推出就结算的（发起时没人在场等）工具卡同样带上结算：历史里显示真实的结局，不是「失败」
    const { turnId, callId, tool } = pending.req;
    tell('结算', () => deps.changed({ id: pending.id, turnId, callId }, settlement));
    // 每个结算一行 info，发起时没人在场的请求也在里面，运行状况的日志按提供审批服务的实例筛出它们
    deps.logger.info(`审批结算：会话 ${sessionId}，工具 ${tool}，${OUTCOMES[state]}（${reasonOf(source, by)}）`);
    audit({
      type: 'decision',
      id: pending.id,
      at: now,
      state,
      source,
      ...(by &&
        ('grant' in by
          ? { responder: by.grant.who, grant: by.grant.id }
          : {
              responder: by.who,
              surface: { name: by.surface.name, plugin: by.surface.registrant },
              note: by.note,
              ...(by.forTurn && { forTurn: true }),
            })),
      waitedMs: now - pending.at,
    });
    pending.resolve(
      state === 'approved'
        ? { approvalId: pending.id, approved: true }
        : {
            approvalId: pending.id,
            approved: false,
            source,
            message: denialFor(source, detail, pending.req.approver),
          },
    );
    if (index === 0 && queue.length > 0) show(queue[0]);
  }

  /** 队首推给覆盖它的在场接入；排队期间变得不用出卡的，直接结算 */
  function show(pending: Pending): void {
    const now = Date.now();
    const settled = withoutCard(pending, now);
    if (settled) {
      settle(pending, ...settled);
      return;
    }
    const audience = present(now, pending);
    const { req } = pending;
    const approval: Approval = {
      id: pending.id,
      sessionId: req.sessionId,
      turnId: req.turnId,
      callId: req.callId,
      tool: req.tool,
      facts: pending.facts,
      approver: req.approver,
      reason: req.reason,
      ...(req.asks && { asks: req.asks }),
      options: turnable(req) ? ['approve', 'approve-turn', 'deny'] : ['approve', 'deny'],
      contentHash: pending.contentHash,
      expiresAt: now + APPROVAL_WAIT_MS,
      state: 'pending',
    };
    pending.approval = approval;
    pending.timer = setTimeout(() => settle(pending, 'expired', 'timeout'), APPROVAL_WAIT_MS);
    void deps.events.emit('approval:created', approval);
    tell('推出', () => deps.changed(approval));
    for (const attendee of audience) deliver(pending, attendee);
  }

  /**
   * 发起时与轮到它推出时，不出卡、当场就结算的：服务已停、发起方不要了（回合已中止，或已撤卡）、在子会话里、同一批里有卡被别的话
   * 拒掉了、有「这一轮都批」罩着、没人在场
   */
  function withoutCard(pending: Pending, now: number): [SettledState, ApprovalSource, Answered?, string?] | undefined {
    if (closed) return ['cancelled', 'shutdown'];
    if (pending.signal?.aborted) return ['cancelled', 'turn-ended'];
    if (pending.req.stale?.aborted) return ['cancelled', 'settings-changed'];
    if (pending.kind === 'subtask') return ['denied', 'subtask'];
    const batch = deps.batchOf(pending.req);
    const said = batch === undefined ? undefined : superseded.get(batch);
    if (said) return ['denied', 'next-message', undefined, said.detail];
    const grant = grantFor(pending);
    if (grant) return ['approved', 'answer', { grant }];
    if (present(now, pending).length === 0) return ['expired', 'absent'];
    return undefined;
  }

  function request(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome> {
    return new Promise(resolve => {
      const at = Date.now();
      const pending: Pending = {
        id: crypto.randomUUID(),
        req,
        kind: deps.kindOf(req.sessionId),
        signal,
        at,
        facts: factsOf(deps.displaySpec(req.sessionId, req.alias), req.args),
        contentHash: hashOf(req),
        resolve,
        delivered: new Set(),
      };
      const { sessionId, turnId, callId, people, tool, rule, approver, reason, stale } = req;
      audit({
        type: 'request',
        id: pending.id,
        at,
        sessionId,
        turnId,
        callId,
        people,
        tool,
        facts: pending.facts,
        contentHash: pending.contentHash,
        rule,
        approver,
        reason,
      });
      const settled = withoutCard(pending, at);
      if (settled) {
        settle(pending, ...settled);
        return;
      }
      const onAbort = () => settle(pending, 'cancelled', 'turn-ended');
      const onStale = () => settle(pending, 'cancelled', 'settings-changed');
      signal?.addEventListener('abort', onAbort, { once: true });
      stale?.addEventListener('abort', onStale, { once: true });
      pending.offAbort = () => {
        signal?.removeEventListener('abort', onAbort);
        stale?.removeEventListener('abort', onStale);
      };
      const queue = queues.get(sessionId) ?? [];
      queues.set(sessionId, queue);
      queue.push(pending);
      if (queue.length === 1) show(pending);
    });
  }

  /** 经接入 attendee（没有即不认任何还在等的）应答，应答人是 who */
  function respond(attendee: Attendee | undefined, who: ApprovalIdentity, answer: ApprovalAnswer): ApprovalResponse {
    const refuse = (refusal: ApprovalRefusal, message: TextRef) => ({ ok: false as const, refusal, message });
    const pending = attendee && shown().find(p => p.id === answer.approvalId && covers(attendee, p));
    if (!attendee || !pending?.approval) {
      // 已经结了的一律回已结算，不看覆盖：id 是本服务签发的随机串，接入只拿得到推给它的，回已结算不泄露什么
      return settledIds.get(answer.approvalId)
        ? refuse('approval-settled', t('approvalSettled'))
        : refuse('not-found', t('noSuchApproval', { id: answer.approvalId }));
    }
    const { decision } = answer;
    if (!pending.approval.options.includes(decision)) return refuse('forbidden', t('optionUnavailable'));
    // 这一轮的那个人拒绝是撤掉自己这张；他批不了却回批准的当场按拒绝结算：他在等，拒掉之后这一轮马上不挡，回给模型的话写明要谁批
    const own = initiates(who, pending);
    const qualified = (decision === 'deny' && own) || pending.req.canAnswer(who);
    if (!qualified && !own) {
      const { approver } = pending.req;
      return refuse(
        'forbidden',
        approver === 'owner' ? t('responderNotOwner') : t('responderBelowLevel', { level: approver }),
      );
    }
    if (answer.contentHash !== pending.approval.contentHash) return refuse('hash-mismatch', t('contentHashMismatch'));
    if (!qualified) {
      settle(pending, 'denied', 'unqualified', { who, surface: attendee.surface });
      return { ok: true };
    }
    const { req } = pending;
    // 推出之后转到后台了的，只批这一张
    const forTurn = decision === 'approve-turn' && turnable(req);
    // 先记下再结算：结算时轮到的下一张若被罩着，推出前就按批准结算（推出的因此都不被罩着）；排在后面、被罩着的随后一并结算
    if (forTurn) grants.set(req.turnId, [...(grants.get(req.turnId) ?? []), { id: pending.id, req, who }]);
    settle(pending, decision === 'deny' ? 'denied' : 'approved', 'answer', {
      who,
      surface: attendee.surface,
      note: answer.note,
      ...(forTurn && { forTurn: true }),
    });
    if (forTurn) {
      for (const queued of [...(queues.get(req.sessionId) ?? [])]) {
        const grant = grantFor(queued);
        if (grant) settle(queued, 'approved', 'answer', { grant });
      }
    }
    return { ok: true };
  }

  function attendance(attendee: Attendee, who: ApprovalIdentity): ApprovalAttendance {
    return {
      presence(active) {
        attendee.until = active ? Date.now() + PRESENCE_WINDOW_MS : 0;
        // 变为在场：补推它覆盖的、还没结、它没拿着的审批；离开：推给它、还没结的对它算没收到
        if (active) for (const pending of shown()) deliver(pending, attendee);
        else attendee.held.clear();
      },
      respond: answer => respond(attendee, who, answer),
      leave() {
        attendee.surface.attendees.delete(attendee);
      },
    };
  }

  function attachSurface(name: string, registrant: string, windows?: ApprovalSink): SurfaceBinding {
    const surface: SurfaceRecord = { name, registrant, attendees: new Set() };
    surfaces.add(surface);
    const join = (sink: ApprovalSink, who?: ApprovalIdentity): Attendee => {
      const attendee: Attendee = { surface, who, sink, until: 0, held: new Set() };
      surface.attendees.add(attendee);
      return attendee;
    };
    // 聊天窗口那一份：接上时补推还没结的、根会话是聊天窗口的审批
    const window = windows && join(windows);
    if (window) for (const pending of shown()) deliver(pending, window);
    return {
      attend: (who, sink) => attendance(join(sink, who), who),
      respond: (who, answer) => respond(window, who, answer),
      detach() {
        surfaces.delete(surface);
        surface.attendees.clear();
      },
    };
  }

  /** 结算一批：从队尾往前，队首最后结，免得排在后面的同批审批先被推出来 */
  function settleAll(
    match: (pending: Pending) => boolean,
    state: SettledState,
    source: ApprovalSource,
    detail?: string,
  ): void {
    for (const queue of [...queues.values()]) {
      for (const pending of queue.filter(match).reverse()) settle(pending, state, source, undefined, detail);
    }
  }

  const service: ApprovalService = {
    request,
    list: filter =>
      shown().flatMap(({ approval }) =>
        approval && (filter?.sessionId === undefined || approval.sessionId === filter.sessionId) ? [approval] : [],
      ),
    attachSurface,
  };

  return {
    service,
    /** 回合结束：这一回合点的「这一轮都批」与记下的别的话不再算。还没结的审批不动：转到后台的调用比回合活得久，不要了的由发起方断开 signal */
    turnEnded: (turnId: string) => {
      grants.delete(turnId);
      for (const [batch, said] of superseded) if (said.turnId === turnId) superseded.delete(batch);
    },
    /** 这个会话里来了叫到她的别的话，speaker 说了 content：在等的（推出的与排着的）按拒绝结算，那句话写进回给模型的原因；转到后台的调用要的除外：它们不挡着这句话 */
    supersede(sessionId: string, speaker: string | undefined, content: string): void {
      const detail = supersededBy(speaker, content);
      const refused = (queues.get(sessionId) ?? []).filter(({ req }) => !detached(req));
      for (const { req } of refused) {
        const batch = deps.batchOf(req);
        if (batch !== undefined) superseded.set(batch, { turnId: req.turnId, detail });
      }
      settleAll(pending => refused.includes(pending), 'denied', 'next-message', detail);
    },
    /** 服务停止：没结的全部按 cancelled 结算，之后的请求直接拒绝 */
    close() {
      closed = true;
      settleAll(() => true, 'cancelled', 'shutdown');
    },
    /** 已排进写入队列的审计都写完（写失败的已告警） */
    flushed: () => writing,
  };
}

/** 经这条连接的接入应答：被拒的按协议错误抛出（审批服务不在回 unsupported） */
export function respondOn(attendance: ApprovalAttendance, answer: ApprovalAnswer): void {
  const response = attendance.respond(answer);
  if (!response.ok) {
    throw failure(response.refusal === 'unavailable' ? 'unsupported' : response.refusal, response.message);
  }
}

/** 连接上的在场上报与应答：都经这条连接所在审批面的句柄，记在它的登记身份名下 */
export const approvalHandlers: Pick<MethodHandlers, 'presence/update' | 'approval/respond'> = {
  'presence/update': ({ active }, conn) => {
    conn.attendance.presence(active);
    return {};
  },
  'approval/respond': (answer, conn) => {
    respondOn(conn.attendance, answer);
    return {};
  },
};
