/**
 * @aalis/api-approval — 审批契约
 *
 * 模型发起、需要批准的操作以审批对象的形式出现：发起方发起并等结算，审批对象推给审批面，能批的人应答，结果回给
 * 发起方。审批只有一种，发起方给出这一张谁能批（canAnswer）与卡上写的「要什么人批」（approver）。本包只有类型、服务描述符
 * `approvals`、卡片清洗函数 `sanitizeForCard`、`clipForCard`、参数在卡上的写法 `paramsForCard` 与打字应答的识别 `answerWordOf`。
 *
 * 三类使用方：
 * - 发起方（执行守卫）：`request(req, signal)` 发起一个审批并等它结算，拒绝时结果里带着回给模型的话。能不能出卡（这一轮是不是
 *   人亲手发起的、写没写原因等）由发起方判，审批服务只管推送、在场、排队、等待、应答与结算；
 * - 审批面（WebUI、聊天窗口）：经绑定门面 `registerSurface(name, windows?)` 登记，随激活撤回，审计里的审批面取登记身份，
 *   不取调用方自报。WebUI 的每个客户端 `attend` 一次，在场上报与应答都经它，推给能批这一张的在场客户端；聊天窗口不判在场：
 *   聊天窗口的会话里的审批一推出就推给登记时给了 `windows` 的审批面，窗口里的应答经 `respond(who, answer)` 带上应答人；
 * - 展示方：`list()` 与 `approval:created`、`approval:settled` 事件。
 */

import type {} from '@aalis/api-events'; // declaration merging 锚点（下方 EventMap 增强）
import { defineService } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';
import { t } from './texts.js';

// ════════════════════════════════════════════════════════════
// 发起
// ════════════════════════════════════════════════════════════

/**
 * 发起一个审批：要执行的工具与它的参数（目前只有工具这一种目标）。canAnswer 与 stale 只在进程内交给提供者，不进推给审批面的
 * 审批对象
 */
export interface ApprovalRequest {
  sessionId: string;
  /** 发起它的回合；回合结束或中止时没结的审批按 cancelled 结算。没有回合的卡不能「这一轮都批」 */
  turnId?: string;
  /** 这次工具调用的 id，客户端据它把审批卡挂到工具卡上 */
  callId?: string;
  /**
   * 这一轮的人（平台与账号），记进审计；恰好一个人时他是提请求的人，拒绝即撤掉自己这张（见 {@link ApprovalAttendance.respond}）
   */
  people: readonly ApprovalIdentity[];
  /** 名字（原名），写在卡上 */
  tool: string;
  /** 只指这一条登记的写法（api-authority 的 hashedName）：同名的登记有几条时，卡上的事实按它取要执行的那一条的展示种类 */
  alias: string;
  args: Record<string, unknown>;
  /** 命中的规则（如能力声明的确认要求、门槛），记进审计 */
  rule: string;
  /** 要什么人批，写在卡上：几级以上，或只有 owner */
  approver: number | 'owner';
  /** 调用里写的原因，写在卡上 */
  reason: string;
  /** 申请的项：判定要问的各项与原因（如读围栏外的某个路径），写在卡上 */
  asks?: string[];
  /** 这个人能不能批这一张，由发起方给，按应答的那一刻判 */
  canAnswer: (who: ApprovalIdentity) => boolean;
  /** 发起方撤卡：断开时没结的这一张按撤销结算（来源 settings-changed），如这个会话的档位、审批设置或权限变了 */
  stale?: AbortSignal;
}

// ════════════════════════════════════════════════════════════
// 审批对象
// ════════════════════════════════════════════════════════════

/** pending 之后结算为其余四种之一：批准、拒绝、没人应答（没人在场、等满时限）、撤销 */
export type ApprovalState = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';

/** 结算之后的四种结局 */
export type SettledState = Exclude<ApprovalState, 'pending'>;

/**
 * 卡片上的事实，按工具定义上声明的展示种类（api-tools 的 `display`）从参数里取，各项逐字、与执行的参数一致：
 * - `command`、`cwd`：命令类工具声明的命令与工作目录；命令写在工具定义里的，`command` 是定义里的原文，参数全在 `params`；
 * - `diff`：改文件类工具声明的路径，与删、加两侧的参数按行求出的统一差异：两侧共有的行以空格开头、删的行以 `-` 开头、
 *   加的行以 `+` 开头，行间用 `\n` 隔开。去掉行首，上下文行与删的行依次用 `\n` 接起来是删的一侧，上下文行与加的行
 *   接起来是加的一侧；
 * - `params`：其余参数，逐字。没声明展示种类的工具，全部参数都在这里。
 *
 * 显示之前一律经 {@link sanitizeForCard} 清洗，要截断的经 {@link clipForCard}。
 */
export interface ApprovalFacts {
  command?: string;
  cwd?: string;
  diff?: { path: string; patch: string };
  params: Record<string, unknown>;
}

export interface Approval {
  /** 由审批服务签发 */
  id: string;
  sessionId: string;
  turnId?: string;
  callId?: string;
  tool: string;
  facts: ApprovalFacts;
  /** 要什么人批：几级以上，或只有 owner */
  approver: number | 'owner';
  /** 调用里写的原因 */
  reason: string;
  /** 申请的项：判定要问的各项与原因 */
  asks?: string[];
  /**
   * 可选的应答：批准；这一轮都批（这一回合里同一条登记之后的调用免卡，见 {@link ApprovalService.request}），请求带回合、没有
   * 判定要问的项时才有；拒绝，可以附说明
   */
  options: Array<'approve' | 'approve-turn' | 'deny'>;
  /** 请求内容（会话、回合、调用、工具与参数）的哈希，应答时原样带回 */
  contentHash: string;
  /** 到期的时刻（毫秒时间戳），是这张审批自己的事实：审批服务推出时按它的等待时限填，到时没人应答即按过期结算 */
  expiresAt: number;
  state: ApprovalState;
}

/**
 * 结算从哪里来：
 * - `answer`：能批的人应答（批准或拒绝），或这一轮的那个人拒绝（撤掉自己这张卡）；有人点了「这一轮都批」而免卡批准的也是
 *   它（结算带 forTurn，应答人是点的人）；
 * - `unqualified`：这一轮的那个人回批准（含这一轮都批），可他不能批这一张：当场按拒绝结算，应答人是他；
 * - `absent`：没人在场：发起时没有覆盖它的在场接入，或排在同一会话后面的、轮到它推出时没有了。推出之后不再看在场，覆盖它的
 *   接入都离开也等满时限。聊天窗口的会话里的审批在有审批面接着聊天窗口时一直有覆盖，不会这样结算；
 * - `subtask`：所在会话是子会话：子会话里不出卡，发起时当场按拒绝结算；
 * - `timeout`：等满时限；
 * - `next-message`：卡还在等的时候，这个会话里来了一条真人发的、叫到她的别的消息（不是应答词）：当场按拒绝结算（这个会话里排着的
 *   一并结算），那条消息照常往下走；模型同一次回复里叫出、之后才要批的几次随它拒绝，不出卡；
 * - `settings-changed`：发起方撤卡（请求的 stale 断开），如这个会话的档位、审批设置或权限变了；
 * - `turn-ended`：发起它的回合结束或中止，或发起方的中止信号断开（如工具撤回登记）；
 * - `shutdown`：审批服务停止。
 */
export type ApprovalSource =
  | 'answer'
  | 'unqualified'
  | 'absent'
  | 'subtask'
  | 'timeout'
  | 'next-message'
  | 'settings-changed'
  | 'turn-ended'
  | 'shutdown';

/** `answer` 之外的结算来源给人看的原因：审批面写「已按拒绝，<原因>」「已撤销，<原因>」时共用这一份 */
export const SETTLEMENT_REASONS: Readonly<Record<Exclude<ApprovalSource, 'answer'>, TextRef>> = {
  unqualified: t('settledUnqualified'),
  absent: t('settledAbsent'),
  subtask: t('settledSubtask'),
  timeout: t('settledTimeout'),
  'next-message': t('settledNextMessage'),
  'settings-changed': t('settledSettingsChanged'),
  'turn-ended': t('settledTurnEnded'),
  shutdown: t('settledShutdown'),
};

/** 一个审批怎样结算的：结局、从哪里来、结算的时刻（毫秒时间戳），有人应答的带上应答人 */
export interface ApprovalSettlement {
  state: SettledState;
  source: ApprovalSource;
  at: number;
  by?: ApprovalIdentity;
  /** 按「这一轮都批」批准的：点的那一张，与之后因它免卡的调用 */
  forTurn?: true;
}

/** 审批的结局。拒绝时 message 是回给模型的话：写明被什么拦下、能不能再申请 */
export type ApprovalOutcome =
  | { approvalId: string; approved: true }
  | { approvalId: string; approved: false; source: ApprovalSource; message: string };

// ════════════════════════════════════════════════════════════
// 审批面
// ════════════════════════════════════════════════════════════

/** 审批面的客户端（或聊天窗口）收到的推送 */
export interface ApprovalSink {
  /** 有审批要处理：客户端在场时推出，变为在场时补推还没结的；聊天窗口一推出就推，接上时补推还没结的 */
  requested(approval: Approval): void;
  /** 推给过它的审批结算了 */
  settled(approvalId: string, settlement: ApprovalSettlement): void;
}

export interface ApprovalAnswer {
  approvalId: string;
  /** 审批对象的 options 里有的一项 */
  decision: 'approve' | 'approve-turn' | 'deny';
  /** 原样带回审批对象的 contentHash */
  contentHash: string;
  note?: string;
}

/**
 * 应答被拒的原因：`forbidden` 应答人不能批这一张（这一轮的那个人拒绝自己这张、回批准的不算），或这张没有所选的一项；`not-found` 不是本服务签发的 id，或还在等的审批不归这个接入覆盖；
 * `approval-settled` 已经结算（先答先得，后到的都是它，不论接入覆盖不覆盖它）；`hash-mismatch` 内容哈希对不上；
 * `unavailable` 审批服务不在
 */
export type ApprovalRefusal = 'forbidden' | 'not-found' | 'approval-settled' | 'hash-mismatch' | 'unavailable';

/** 应答的结果。被拒时 message 是给应答人看的原因，可以是文字对象（出口按读者语言渲染） */
export type ApprovalResponse = { ok: true } | { ok: false; refusal: ApprovalRefusal; message: string | TextRef };

/**
 * 审批面的一个客户端（WebUI 的一条连接，浏览器与终端客户端各算一条）：在场上报与应答都记在它接入的审批面的登记身份名下
 */
export interface ApprovalAttendance {
  /**
   * 在场上报。true 表示刚有活动（WebUI 另要页面可见），最近一次这样的上报在时限内即算在场；推给它、还没结的审批也让它一直
   * 算在场。false 表示离开（页面转到后台），即刻不在场：推给它、还没结的审批对它算没收到，它变为在场时补推
   */
  presence(active: boolean): void;
  /**
   * 应答：能批的人批准或拒绝；这一轮恰好一个人时（请求的 people），他拒绝即撤掉自己这张卡，按拒绝结算，他不能批却回
   * 批准的当场按拒绝结算（来源 unqualified）
   */
  respond(answer: ApprovalAnswer): ApprovalResponse;
  /** 客户端断开 */
  leave(): void;
}

/** 一个人的身份（平台与账号）：接入审批面的人、应答人与这一轮的人（{@link ApprovalRequest.people}）都用它 */
export interface ApprovalIdentity {
  platform: string;
  userId: string;
}

/** 登记过的审批面 */
export interface ApprovalSurface {
  /** 登记名（如 webui、chat） */
  readonly name: string;
  /**
   * 接入一个客户端，覆盖全部审批：只给 owner 的面（WebUI 的连接，含终端客户端的），别的身份接入会收到各会话里它能批的审批。
   * 推给它、算它在场另要它的身份能批这一张；应答另要能批，这一轮的那个人拒绝自己这张除外，他不能批却回批准的当场按拒绝结算
   *（来源 unqualified）
   */
  attend(who: ApprovalIdentity, sink: ApprovalSink): ApprovalAttendance;
  /**
   * 聊天窗口里的应答，应答人是回复的人 who：只认还在等、在聊天窗口的会话里的审批，登记时没给 windows 的审批面一律不认（回
   * not-found）；要他能批这一张，这一轮的那个人拒绝自己这张除外，他不能批却回批准的当场按拒绝结算（来源 unqualified）
   */
  respond(who: ApprovalIdentity, answer: ApprovalAnswer): ApprovalResponse;
}

/** 提供者那一侧的审批面登记；登记撤回时 detach */
export interface SurfaceBinding {
  attend(who: ApprovalIdentity, sink: ApprovalSink): ApprovalAttendance;
  respond(who: ApprovalIdentity, answer: ApprovalAnswer): ApprovalResponse;
  detach(): void;
}

// ════════════════════════════════════════════════════════════
// 服务
// ════════════════════════════════════════════════════════════

/** 提供者契约。审批面不直接在这里登记：经 {@link approvals} 的绑定门面登记，随激活撤回 */
export interface ApprovalService {
  /**
   * 发起一个审批并等它结算。signal 是发起方的中止信号（回合中止、工具撤回登记等），中止即按 cancelled 结算。所在会话是子会话的
   * 不出卡，当场按拒绝结算（来源 subtask）。
   * 同一会话同一回合里已有人对同一条登记（alias）点了「这一轮都批」时，这一张不出卡、按批准结算（在排着的也当场结算），条件是：
   * 它没有判定要问的项，点的人此刻能批它（canAnswer），它的 people 里此刻不能批的人都在点的那一张的 people 里。回合结束之后
   * 这一回合点的不再算
   */
  request(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome>;
  /** 已推给审批面、还没结算的审批 */
  list(filter?: { sessionId?: string }): Approval[];
  /** 登记审批面；registrant 是登记方的插件实例，审计记在它名下；windows 见 {@link BoundApprovals.registerSurface} */
  attachSurface(name: string, registrant: string, windows?: ApprovalSink): SurfaceBinding;
}

/** `approvals` 的业务层：调用转发给选中的那一家，审批面登记自动归属这次激活 */
export interface BoundApprovals extends ApprovalService {
  /**
   * 登记审批面：同一激活同名再登记替换旧的；提供者换人自动重挂，随激活撤回。
   * 给了 windows 的，这个审批面另接着聊天窗口：聊天窗口的会话（会话管理记了聊天窗口的根会话，群与私聊一样）里的审批一推出就推给
   * windows，不看那里有谁、能不能批，接上时补推还没结的；这样的审批因此一直有覆盖，不按没人在场结算。
   * 提供者不在场时接入的客户端照样拿到句柄：在场上报不生效，应答回 `unavailable`（窗口里的应答也是）；提供者上线后客户端在下一次
   * 上报时接上，windows 随登记重挂即接上
   */
  registerSurface(name: string, windows?: ApprovalSink): ApprovalSurface;
}

export const approvals = defineService<ApprovalService, BoundApprovals>('approvals', port => {
  interface Entry {
    name: string;
    windows?: ApprovalSink;
    binding?: SurfaceBinding;
  }
  const surfaces = port.registrar<Entry>({
    key: entry => entry.name,
    register: (service, entry) => {
      const binding = service.attachSurface(entry.name, port.id, entry.windows);
      entry.binding = binding;
      return () => {
        if (entry.binding === binding) entry.binding = undefined;
        binding.detach();
      };
    },
  });

  const unavailable = (): ApprovalResponse => ({ ok: false, refusal: 'unavailable', message: t('serviceAbsent') });

  /** 客户端的句柄转到当前提供者的登记上；提供者换了，下一次调用时在新的登记上重新接入 */
  function attend(entry: Entry, who: ApprovalIdentity, sink: ApprovalSink): ApprovalAttendance {
    let left = false;
    let current: { binding: SurfaceBinding; attendance: ApprovalAttendance } | undefined;
    const bound = () => {
      const binding = entry.binding;
      if (left || !binding) return undefined;
      if (current?.binding !== binding) current = { binding, attendance: binding.attend(who, sink) };
      return current.attendance;
    };
    bound();
    return {
      presence: active => bound()?.presence(active),
      respond: answer => bound()?.respond(answer) ?? unavailable(),
      leave() {
        left = true;
        current?.attendance.leave();
        current = undefined;
      },
    };
  }

  return Object.assign(Object.create(port.provider) as BoundApprovals, {
    registerSurface: (name: string, windows?: ApprovalSink): ApprovalSurface => {
      const entry: Entry = { name, windows };
      surfaces.add(entry);
      return {
        name,
        attend: (who, sink) => attend(entry, who, sink),
        respond: (who, answer) => entry.binding?.respond(who, answer) ?? unavailable(),
      };
    },
  });
});

declare module '@aalis/api-events' {
  /** 审批事件（由审批服务的提供者发出） */
  interface EventMap {
    /** 一个审批推给了审批面 */
    'approval:created': [approval: Approval];
    /** 一个推给过审批面的审批结算了，state 是结局 */
    'approval:settled': [approval: Approval];
  }
}

// ════════════════════════════════════════════════════════════
// 打字的应答
// ════════════════════════════════════════════════════════════

/** 应答首尾不论的一个字：空白（含全角空格）与标点 */
const EDGE = /[\s。！!.~，,？?：:]/;
const APPROVE = /^(?:同意|approve)$/i;
const APPROVE_TURN = /^(?:这一轮都同意|approve turn)$/i;

/**
 * 打字回的应答词，让人打字应答的审批面共用：去掉首尾的空白与标点之后，整条恰为「同意」「approve」是批准，恰为「这一轮都同意」
 * 「approve turn」是这一轮都批，英文不分大小写；别的（「同意吗」「同意不了」）都不是，交出 undefined。首尾逐字扫描，很长的一串
 * 空白也是线性的
 */
export function answerWordOf(text: string): 'approve' | 'approve-turn' | undefined {
  let start = 0;
  let end = text.length;
  while (start < end && EDGE.test(text[start])) start++;
  while (end > start && EDGE.test(text[end - 1])) end--;
  const whole = text.slice(start, end);
  if (APPROVE.test(whole)) return 'approve';
  if (APPROVE_TURN.test(whole)) return 'approve-turn';
  return undefined;
}

// ════════════════════════════════════════════════════════════
// 卡片清洗
// ════════════════════════════════════════════════════════════

/** 控制符（C0、DEL、C1；ANSI 转义序列以 ESC 或 CSI 开头），换行与制表符除外 */
const CONTROL = /[\p{Cc}]/gu;
/** 看不见或会改变显示顺序的字符：格式符（双向控制、零宽字符、软连字符、标签字符等）、行与段分隔符、落单的代理项 */
const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu;

const hex = (char: string, width: number) => (char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(width, '0');

/**
 * 审批卡显示事实之前的清洗：控制符（含 ANSI 转义序列的 ESC）转义成 `\x1B` 的样子显示；双向控制符、零宽字符等
 * 看不见的字符换成 `⟨U+202E⟩` 的样子。换行与制表符保留。原文里的每个字符都显示出来，不隐藏、不改变顺序。
 */
export function sanitizeForCard(text: string): string {
  return text
    .replace(CONTROL, char => (char === '\n' || char === '\t' ? char : `\\x${hex(char, 2)}`))
    .replace(INVISIBLE, char => `⟨U+${hex(char, 4)}⟩`);
}

/**
 * 参数在卡上的写法：一项一行「名字: 值」，字符串的值照原文（多行的按原文换行），其余的值写成缩进两格的 JSON；续行一律再缩进
 * 两格，顶格的行总是一项的开头，值里的换行冒充不了另一项。交出的是原文，显示前照旧经 {@link sanitizeForCard} 或
 * {@link clipForCard}
 */
export function paramsForCard(params: Readonly<Record<string, unknown>>): string {
  return Object.entries(params)
    .map(([name, value]) =>
      `${name}: ${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`.replaceAll('\n', '\n  '),
    )
    .join('\n');
}

/** {@link clipForCard} 的结果：清洗过的开头与结尾，中间省略的字数（没有截断时为 0，整段在 head、tail 为空） */
export interface CardClip {
  head: string;
  omitted: number;
  tail: string;
}

/**
 * 清洗（同 {@link sanitizeForCard}）并截断：原文超过 limit 个字符时保留开头与结尾共 limit 个字符，交出两段与中间省略的
 * 字数，显示方在两段之间按读者语言写明省略了多少。截断按原文的字符算，不会切开转义或占位符。
 */
export function clipForCard(text: string, limit: number): CardClip {
  const chars = [...text];
  if (chars.length <= limit) return { head: sanitizeForCard(text), omitted: 0, tail: '' };
  const head = Math.ceil(limit / 2);
  const tail = limit - head;
  return {
    head: sanitizeForCard(chars.slice(0, head).join('')),
    omitted: chars.length - limit,
    tail: sanitizeForCard(chars.slice(chars.length - tail).join('')),
  };
}
