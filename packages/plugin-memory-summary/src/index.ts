// 也是本包 declaration merging 的激活点（agent:* 钩子、agent:prompt 贡献点与 token:usage 事件）——删掉会丢键类型，不可删
import { type AgentService, agent, type FollowUpAsk, type FollowUpReply, type TokenUsageEvent } from '@aalis/api-agent';
import { authority } from '@aalis/api-authority';
import type {} from '@aalis/api-checkpoint'; // 加载 checkpoint:state 贡献点的键
import { contributions } from '@aalis/api-contributions';
import { events } from '@aalis/api-events';
import { hooks } from '@aalis/api-hooks';
import type { ChatResponse, LLMModel } from '@aalis/api-llm';
import {
  chatModelPicker,
  deliversReply,
  estimateMsgTokens,
  estimateTextTokens,
  incompleteStream,
  isDenied,
  isTransient,
  LLMCapabilities,
  largestFitting,
  llm,
} from '@aalis/api-llm';
import type { MemoryService } from '@aalis/api-memory';
import {
  clearMetadataNamespaces,
  compression,
  compressionDue,
  compressionLine,
  historyCleared,
  isRecord,
  memory,
  visibleText,
} from '@aalis/api-memory';
import { messageArchive } from '@aalis/api-message-archive';
import { roomClass, sessionManager } from '@aalis/api-session-manager';
import { sessionFields } from '@aalis/api-session-settings';
import { todoList } from '@aalis/api-todo-list';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, lifecycle, logger, optional, ownHostConfig, provide } from '@aalis/core';
import { defineConfig } from '@aalis/schema-config';
import { TextError, textOf, toSource } from '@aalis/schema-i18n';
import type { Message } from '@aalis/schema-message';
import {
  afterCut,
  CONTROL_KINDS,
  formatTimeLabel,
  groupToolCalls,
  modelContent,
  oneLine,
  settledBefore,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import { t } from './texts.js';

/** 工具相关条目与通知进摘要输入时的每条硬截断（工具参数、结果各自适用），工具名不参与截断 */
const ENTRY_MAX_CHARS = 200;

/** 摘要模型没声明输出上限时按这个数封顶，与对话代理对模型输出上限的缺省假设相同 */
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

/** 摘要请求的输出上限，至多为模型窗口的四分之一。 */
const physicalOf = (model: LLMModel) =>
  Math.min(model.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS, Math.floor(model.contextLength / 4));

/** 文字开头估出来不超过 maxTokens 的那一段，截掉了后面的时末尾接上 note */
const cutTo = (text: string, maxTokens: number, note = '') =>
  largestFitting(0, text.length, chars => truncateChars(text, chars, note), maxTokens);

/** 摘要预算的下限：比例乘出来很少（小窗口、小比例）、要压的内容很少时也留够写全各小节的篇幅；压缩线的四分之一与物理上限仍压过它 */
const MIN_BUDGET = 1000;

/** 摘要估出来超过预算这么多倍的算太长，单独请模型缩短一次（见 shorten） */
const TOO_LONG = 1.5;
const tooLong = (summary: string, budget: number) => estimateTextTokens(summary) > TOO_LONG * budget;

/** 表示关着思考的档位值 */
const THINKING_OFF = ['off', 'none'];

/** 后台压缩连续没压成时，两次尝试之间至多隔这么多轮 */
const MAX_RETRY_INTERVAL_TURNS = 32;

/**
 * 摘要文字稿沿用模型历史的写法，用户消息带时间标注，助手回复保留存下的整段正文（含结构化输出的 JSON 信封）。
 * 摘要用消息格式化：content 已含 [昵称(ID)] 前缀，故不再叠加 m.name（否则双重身份 用户[123]: [Alice(123)]:）。
 *
 * 工具回合必须留痕：带 toolCalls 的 assistant 行 content 常为空，直译成「助手: (空)」
 * 等于告诉摘要模型「这一轮什么也没发生」；tool 结果整条丢掉则连做了什么都看不见。
 * 工具调用的前言取存下的原文，去掉首尾空白。
 *
 * 工具名按 toolCallId 从 `nameByToolCallId` 反查（只查这一组的调用），
 * 查不到才回落消息自带的 `name`。形参必填，避免误写成 `.map(formatMsgForSummary)`
 * 把数组下标当成映射传进来。
 */
function formatMsgForSummary(m: Message, nameByToolCallId: ReadonlyMap<string, string>, now: number): string {
  if (m.role === 'notice' || m.role === 'tool') {
    const body = truncateChars((m.content ?? '').trim(), ENTRY_MAX_CHARS, '…') || '(空)';
    if (m.role === 'notice') return `通知: ${body}`;
    const toolName = (m.toolCallId ? nameByToolCallId.get(m.toolCallId) : undefined) ?? m.name;
    return `工具结果${toolName ? `(${toolName})` : ''}: ${body}`;
  }
  if (m.role === 'assistant' && m.toolCalls?.length) {
    const calls = m.toolCalls
      .map(tc => `${tc.function.name}(${truncateChars(tc.function.arguments, ENTRY_MAX_CHARS, '…')})`)
      .join('、');
    const preamble = m.content?.trim();
    return `助手: ${preamble ? `${preamble} ` : ''}调用 ${calls}`;
  }
  return `${m.role === 'user' ? '用户' : '助手'}: ${modelContent(m, now) || '(空)'}`;
}

/** 落定前逐条核对消息与工具调用，调用顺序、工具名与参数原文都影响摘要。 */
function samePrefix(span: Message[], current: readonly Message[]): boolean {
  return span.every((m, i) => {
    const now = current[i];
    return (
      now !== undefined &&
      now.timestamp === m.timestamp &&
      now.role === m.role &&
      now.content === m.content &&
      now.toolCallId === m.toolCallId &&
      now.name === m.name &&
      now.toolCalls?.length === m.toolCalls?.length &&
      (m.toolCalls?.every((call, j) => {
        const other = now.toolCalls![j];
        return (
          call.id === other.id &&
          call.function.name === other.function.name &&
          call.function.arguments === other.function.arguments
        );
      }) ??
        true)
    );
  });
}

/**
 * 摘要输入里能整体留下或整体不留的一块：一条不带工具调用的消息，或一组工具调用（按 groupToolCalls 归组，与 agent 装载历史的
 * 清洗同一个归组）
 */
interface Unit {
  /**
   * 各条在归档段里的下标，即存储次序（归档按它）：工具组是调用与它的各条结果，夹在其间的别的消息另成单位、排在组后
   */
  at: readonly number[];
  /** 进摘要输入的文字：各行同 formatMsgForSummary，以换行相接；有编号时开头加标注 */
  text: string;
  /** 原样留在上下文里要占的 token：各条消息的 estimateMsgTokens 之和，按落库的消息算，不按截断后的行 */
  cost: number;
  /** 形状完整：不带工具调用的消息，或结果找齐了的工具组。没找齐的组（agent 交给模型时给缺的结果补一条说明）与单独的工具结果不算 */
  whole: boolean;
  /** 能保留时的编号，这次压缩里从 1 起按挪过之后的次序连续编 */
  id?: number;
}

/**
 * 归档段停在截断点后第一条还没补全的入站之前（afterCut），避免同一轮既读到摘要又收到这条输入。
 * 最后一条回合记录之后还有未写全的工具组时，退到这组的调用之前，连同夹在其中的消息一起留在活跃历史。
 * 工具组不会跨过下一次调用，切分点之前的分组可直接用作摘要单位。回合记录之前的残缺组不会再有结果，照常压。
 */
function buildUnits(snapshot: Message[], from: number, now: number) {
  const first = snapshot.findIndex(m => afterCut(m, from));
  const head = first < 0 ? snapshot : snapshot.slice(0, first);
  const recorded = head.findLastIndex(m => isRecord(m.metadata?.[WellKnownMetadataKeys.TurnRecord]));
  const groups = groupToolCalls(head);
  const open = groups.findIndex(({ at, shape }) => shape === 'partial' && at[0] > recorded);
  let span = head;
  if (open >= 0) {
    span = head.slice(0, groups[open].at[0]);
    groups.length = open;
  }
  const units = groups.flatMap(({ at, shape }) => {
    const messages = at.map(i => span[i]);
    // system 消息（含压缩分隔标记）随段归档，不进摘要。
    const { role } = messages[0];
    if (role !== 'user' && role !== 'assistant' && role !== 'tool' && role !== 'notice') return [];
    const names = new Map(messages[0].toolCalls?.map(tc => [tc.id, tc.function.name]));
    return {
      at,
      text: messages.map(m => oneLine(formatMsgForSummary(m, names, now))).join('\n'),
      cost: messages.reduce((sum, m) => sum + estimateMsgTokens(m), 0),
      whole: shape === 'complete' || shape === 'single',
    };
  });
  return { span, units };
}

/**
 * 单位的文字稿只交出前 end 个字时，组首的那条消息读到哪里；它的正文全在里面时没有。正文在文字稿里写成别的样子（结构化回复是整串
 * JSON）时对不上，按一个字没读算
 */
function clippedOf(m: Message, text: string, end: number): Clipped | undefined {
  const body = oneLine(visibleText(m));
  const start = text.indexOf(body);
  const read = start < 0 ? 0 : Math.max(0, end - start);
  return read < body.length ? { at: m.timestamp!, chars: body.length, read } : undefined;
}

/**
 * 压成的结果：新摘要、挑中要原样保留的单位、归档段截到哪里（count，压进去的最后一条之后）、其中没压进去要照留的各条（stay）、
 * 只读了开头的那条
 */
interface Compressed {
  summary: string;
  kept: Unit[];
  count: number;
  stay: number[];
  clipped?: Clipped;
}

/** 编号为 id 的单位在摘要输入里的写法：开头加「#编号〔约 N token〕」，N 是 cost */
const label = (id: number, unit: Unit) => `#${id}〔约 ${unit.cost} token〕`;

/**
 * 接着问时，在上文里、有编号的单位在目录里的一行：「#编号〔约 N token〕谁 时间：正文前 30 字」。谁是用户、助手、通知，工具调用写
 * 工具名、正文是调用的参数；时间取单位第一条的，写法同历史里每句话前的标注（formatTimeLabel）。正文的空白并成一个空格，一个
 * 单位一行
 */
function tocLine(unit: Unit, span: Message[], now: number): string {
  const head = span[unit.at[0]];
  const calls = head.toolCalls ?? [];
  const who =
    calls.length > 0
      ? calls.map(call => call.function.name).join('、')
      : head.role === 'user'
        ? '用户'
        : head.role === 'notice'
          ? '通知'
          : '助手';
  const body = calls.length > 0 ? calls.map(call => call.function.arguments).join('、') : visibleText(head);
  const opening = truncateChars(body.replace(/\s+/g, ' ').trim(), 30, '…');
  return `${label(unit.id!, unit)}${who} ${formatTimeLabel(head.timestamp!, now)}：${opening}`;
}

/** 编号（预算定下之后）：形状完整、原样留下要占的不超过保留上限的，按时间从 1 起编号（见 label） */
function numberUnits(units: Unit[], keepCap: number): Unit[] {
  let numbered = 0;
  return units.map(unit => {
    if (!unit.whole || unit.cost > keepCap) return unit;
    numbered += 1;
    return { ...unit, id: numbered, text: label(numbered, unit) + unit.text };
  });
}

const KEEP_TITLE = '【保留原文】';

/** 只列编号：去掉编号与「无」之后只剩空白、标点与符号 */
const listsIds = (text: string) => !text.replace(/[#＃]\d+|无/g, '').replace(/[\s\p{P}\p{S}]/gu, '');

/** 去掉一行开头的空白与标记，认标题用 */
const unmarked = (line: string) => line.replace(/^[\s#＃*>-]+/, '');

/**
 * 拆开摘要模型的回复：以【保留原文】开头的标题行（取这一行余下的部分）连同紧随其后、只列编号的各行是一个保留段，遇到别的行
 * 就结束；其余各行是摘要。保留段在前在后都认得，摘要正文里的 #数字不在保留段里。有几个保留段时都不进摘要，编号认最后一个；
 * 没有这个标题时 keep 为 undefined
 */
function parseSummary(text: string): { summary: string; keep?: string } {
  const summary: string[] = [];
  let keep: string[] | undefined;
  let segment: string[] | undefined;
  for (const line of text.split('\n')) {
    const title = unmarked(line);
    if (title.startsWith(KEEP_TITLE)) {
      segment = [title.slice(KEEP_TITLE.length)];
      keep = segment;
    } else if (segment && listsIds(line)) {
      segment.push(line);
    } else {
      segment = undefined;
      summary.push(line);
    }
  }
  return { summary: summary.join('\n').trim(), keep: keep?.join('\n') };
}

/** 按字数取一条消息的工具（plugin-tool-session） */
const READ_TOOL = 'session_read_message';

/** 找回原文的工具（plugin-tool-session）与各自怎么找 */
const LOOKUPS = [
  ['session_search_messages', '按字、按人找用 session_search_messages（只找本会话时 sessions 写 ["current"]）'],
  ['session_get_history', '按时间取用 session_get_history'],
] as const;

/** 接在摘要后面的一句：原文还在、用哪个工具找回；这一轮没有这样的工具时没有这句 */
function lookupNote(tools: ReadonlySet<string>): string | undefined {
  const ways = LOOKUPS.filter(([name]) => tools.has(name)).map(([, how]) => how);
  return ways.length > 0 ? `压缩掉的原文都还在会话记录里，摘要里没写的细节别猜：${ways.join('；')}。` : undefined;
}

/** 接在摘要后面的一段：哪几条只有开头进了摘要；这一轮有按字数取消息的工具时，各写上接着取的参数 */
function clippedNote(clipped: readonly Clipped[], canRead: boolean): string {
  const now = Date.now();
  return [
    `下面几条很长，只有开头进了摘要，全文在会话记录里${canRead ? `；要看后面的，按各条末尾写的参数调 ${READ_TOOL}` : ''}：`,
    ...clipped.map(({ at, chars, read }) => {
      const seen = read > 0 ? `前 ${read} 个字` : '只有开头';
      const args = canRead ? `；${JSON.stringify({ at, from: read })}` : '';
      return `- ${formatTimeLabel(at, now)}：共 ${chars} 个字，进了摘要的${read > 0 ? '是' : ''}${seen}${args}`;
    }),
  ].join('\n');
}

/** 摘要请求不执行工具，调用前的说明不能当成摘要。 */
function summaryOf({ content, finishReason, toolCalls }: ChatResponse): { summary: string; keep?: string } {
  if (finishReason === 'content_filter') throw new TextError(t('filtered'));
  if (finishReason === 'length') throw new TextError(t('outputTruncated'));
  if (finishReason === 'tool_calls' || toolCalls?.length) throw new TextError(t('emptySummary'));
  const reply = parseSummary(content ?? '');
  if (!reply.summary) throw new TextError(t('emptySummary'));
  return reply;
}

function fitting(units: Unit[], room: number, weight: (unit: Unit) => number) {
  let start = units.length;
  while (start > 0) {
    const cost = weight(units[start - 1]);
    if (!(cost <= room)) break;
    room -= cost;
    start--;
  }
  return units.slice(start);
}
const transcriptTokens = (units: Unit[], todo?: string) =>
  units.reduce((sum, unit) => sum + estimateTextTokens(unit.text), todo ? estimateTextTokens(todo) : 0);
const conversational = (m: Message) => !CONTROL_KINDS.includes(m.kind ?? '');

// ===== 插件元数据 =====

const configSchema = defineConfig({
  // 按会话字段：只有 owner 能改
  summaryBudgetRatio: {
    type: 'number',
    label: t('budgetRatioLabel'),
    default: 0.1,
    min: 0,
    max: 0.5,
    description: t('budgetRatioDescription', { min: MIN_BUDGET }),
    session: { prominence: 'advanced' },
  },
  // 按会话字段：只有 owner 能改
  compressAt: {
    type: 'number',
    label: t('compressAtLabel'),
    min: 0,
    max: 1,
    default: 0.8,
    description: t('compressAtDescription'),
    session: { prominence: 'advanced' },
  },
  // 按会话字段：只有 owner 能改
  compressWithSessionModel: {
    type: 'boolean',
    label: t('sessionModelLabel'),
    default: false,
    description: t('sessionModelDescription'),
    session: { prominence: 'advanced' },
  },
  // 按会话字段：只有 owner 能改
  compressWhenIdle: {
    type: 'boolean',
    label: t('whenIdleLabel'),
    default: false,
    description: t('whenIdleDescription'),
    session: { prominence: 'advanced' },
  },
  // 按会话字段：只有 owner 能改
  idleSeconds: {
    type: 'number',
    label: t('idleSecondsLabel'),
    min: 1,
    max: 86_400,
    default: 240,
    description: t('idleSecondsDescription'),
    session: { prominence: 'advanced' },
  },
  // 按会话字段：只有 owner 能改
  idleCompressAt: {
    type: 'number',
    label: t('idleCompressAtLabel'),
    min: 0.1,
    max: 1,
    default: 0.5,
    description: t('idleCompressAtDescription'),
    session: { prominence: 'advanced' },
  },
});

/** 挑不出能对话的模型：这个原因只打一条统一的 warn，不再逐次打「压缩没有压成」 */
class NoChatModel extends TextError {
  constructor() {
    super(t('noChatModel'));
  }
}

/** 模型服务没接受请求，一段都没交出：说不清是不是太长 */
class Refused extends TextError {}

/** 接着问用不上（compose 里判出）：本插件接住后这一次照原来的做法压，模型用 compose 收到的、会话的模型 */
class CannotFollowUp extends Error {
  constructor(
    readonly model: LLMModel,
    reason: string,
  ) {
    super(reason);
  }
}

// ===== 摘要模板 =====

/** 摘要模板：对话的场合，与摘要的各小节（标题、这一节写什么），小节按顺序输出 */
interface SummaryTemplate {
  scene: string;
  sections: ReadonlyArray<readonly [title: string, content: string]>;
}

/** 聊天模板：房间类别为 room 的根会话（多方窗口与对端不是 owner 的一对一窗口），记谁在聊什么、谁还在等回应、哪些原话要记住 */
const CHAT_TEMPLATE: SummaryTemplate = {
  scene:
    '对话来自一个聊天窗口。消息开头的 [昵称(ID)] 标注了发言人，摘要里提到人时一律写成「昵称(ID)」，之后才能凭 ID 或昵称认出同一个人。',
  sections: [
    ['最近在聊什么', '按话题分段，写明每段的发言人'],
    ['谁有问题没回应', '点名提问或请求、还没得到回答的人与问题'],
    ['关键原话要点', '值得原样记住的话：承诺、约定、数字、链接、对助手的请求，保留发言人与原文要点'],
  ],
};

/** 工作模板：其余会话（owner 自己的会话、内部会话与全部子会话），按任务记 */
const WORK_TEMPLATE: SummaryTemplate = {
  scene: '对话是助手在完成任务：请求、回复、工具调用与工具结果。',
  sections: [
    ['目标', '这段对话要做成什么；最近一次请求，照录原话'],
    ['做过的决定', '定下的方案、放弃的方案与理由'],
    ['改过的文件', '路径与改了什么，只依据工具调用记录，不推测'],
    ['未完成的事', '待办列表的状态（以对话末尾的「当前任务列表状态」为准）、下一步'],
  ],
};

/**
 * 摘要模型的系统提示：模板的场合与小节，挑原文的规则，加上预算（摘要与保留的原文合计）与保留上限。
 * 摘要仍要覆盖全部对话：挑中的原文可能因超出上限或条数线的一半而被去掉、随之归档
 */
function instructions({ scene, sections }: SummaryTemplate, budget: number, keepCap: number): string {
  return [
    `你是对话摘要助手，把对话压缩成一份摘要，并挑出值得原样保留的原文。${scene}`,
    '对话里能原样保留的部分以「#编号〔约 N token〕」开头，工具调用连同它的全部结果是一个整体、共用一个编号；没有编号的不能保留。',
    ...summaryRules(sections, budget, keepCap),
  ].join('\n');
}

/** 各种请求共用的要求：摘要分哪几节、怎么写 */
const sectionRules = (sections: SummaryTemplate['sections']) => [
  '按下面的小节依次输出，每节以小节标题（连同【】）单独一行开头，标题照写、顺序不变；某一小节没有内容时写「无」。',
  ...sections.map(([title, content]) => `【${title}】${content}`),
];

/** 两种压缩请求共用的要求：挑原文的规则、输出的格式与小节，加上预算（摘要与保留的原文合计）与保留上限 */
function summaryRules(sections: SummaryTemplate['sections'], budget: number, keepCap: number): string[] {
  return [
    '值得原样保留的典型：正在进行的话题、未完成的事项、用户的明确指令、代码或数据原文。不必因为是最近几条就保留，按内容取舍。',
    '保留的原文会按原来的顺序原样接在摘要之后，但摘要仍要覆盖全部对话：挑出保留的部分照常概括，不必逐字复述。',
    ...sectionRules(sections),
    `最后一行写${KEEP_TITLE}，后面列出要保留的编号，如 #3 #12；一条都不留时写「无」。`,
    `摘要与保留的原文合计约 ${budget} tokens（约 ${budget * 4} 个英文字符，或约 ${Math.floor(budget / 1.5)} 个中文字符），其中保留的原文合计不超过 ${keepCap} tokens，按编号后标的 token 数计；摘要写多少、原文留多少由你权衡，每个小节都要完整输出。`,
  ];
}

/** 有已有摘要时的合并要求 */
const MERGE =
  '在之前摘要的同名小节上合并更新，旧内容里仍然成立的不要丢；之前的摘要没有这些小节、或小节与本模板不同时，把这些内容按意思归入对应小节，不保留模板之外的小节。输出完整的新摘要';

/** 摘要请求的正文：给了已有摘要时要求在它的同名小节上合并 */
function summaryRequest(previous: string | undefined, conversation: string): string {
  return previous === undefined
    ? `请为以下对话生成摘要：\n${conversation}`
    : `以下是之前的对话摘要：\n${previous}\n\n以下是新增的对话内容。${MERGE}：\n${conversation}`;
}

/**
 * 接着问时末尾那条用户消息：上文就是要压的对话；有已有摘要时全文写在这里、要求在它的同名小节上合并（上文开头的系统提示里本插件
 * 贡献的那一份可能被裁掉，不靠它）；挑原文的规则、格式、小节与预算同 instructions。能保留的编号：在上文里的列成目录（tocLine），
 * 更早的（上文里没有）照文字稿写在目录之后；待办那一段在最后
 */
function followUpRequest(
  { scene, sections }: SummaryTemplate,
  { budget, keepCap }: { budget: number; keepCap: number },
  previous: string | undefined,
  toc: string[],
  earlier: string[],
  todo: string | undefined,
): string {
  return [
    `暂停对话：把上文的对话压缩成一份摘要，并挑出值得原样保留的原文。这一次只输出摘要，不回复对话。${scene}`,
    ...(previous === undefined ? [] : [`以下是之前的对话摘要：\n${previous}\n\n上文是之后新增的对话内容。${MERGE}。`]),
    '能原样保留的部分标着「#编号〔约 N token〕」：上文里的列在下面的目录里（编号、约多少 token、谁、时间、开头几个字），更早的写在目录之后的对话里；工具调用连同它的全部结果是一个整体、共用一个编号；没有编号的不能保留。',
    ...summaryRules(sections, budget, keepCap),
    ...(toc.length > 0 ? ['目录：', ...toc] : []),
    ...(earlier.length > 0 ? ['以下是更早的对话（上文里没有）：', ...earlier] : []),
    ...(todo ? [todo] : []),
  ].join('\n');
}

/**
 * 缩短一份太长的摘要的请求：只给这份摘要、场合与各小节的要求，不带对话。长度按它自己的字符数折算，不写 token：一个 token 合几个字
 * 各家分词不同，按估算换算出的字数与 token 数对不上，写多长就看模型照哪个
 */
function shortenRequest({ scene, sections }: SummaryTemplate, summary: string, budget: number) {
  const size = estimateTextTokens(summary);
  const system = [
    `你是对话摘要助手。给你的是一份写得太长的对话摘要，把它缩短，不添新内容。${scene}`,
    ...sectionRules(sections),
  ].join('\n');
  const user = [
    `要缩短的摘要：\n${summary}\n`,
    `上面这份摘要有 ${summary.length} 个字符，缩短后整份至多 ${Math.floor((summary.length * budget) / size)} 个字符，约是它的 ${Math.round((100 * budget) / size)}%：照抄一遍一定会超，要重写。按这个次序去掉：一、已经过去、没有下文的话题与闲聊、做事的经过；二、已经得到回答的问题；三、同一件事的重复说法，谁怎么说的细节。`,
    '约定、决定、数字、路径、链接、承诺、对助手的请求、还在等谁回答的问题、没做完的事，只要还作数就一条不少，每条写成一行短句。',
  ].join('\n');
  return { system, user };
}

/** 各小节的标题都在，各写一遍，次序不变 */
function hasSections(summary: string, sections: SummaryTemplate['sections']): boolean {
  const titles = sections.map(([title]) => `【${title}】`);
  const written = summary.split('\n').flatMap(line => titles.filter(title => unmarked(line).startsWith(title)));
  return written.join() === titles.join();
}

// ===== 摘要存储 =====
//
// 通过 MemoryService 的 metadata API 持久化摘要，让摘要与对话历史共享同一存储后端。
// namespace 固定为 'summary'，key 为 sessionId。
// 摘要带上较晚的回合记录，没装进这次请求的入站也能在下一次压缩时判定；另记压到哪里（through，压过的消息里最晚的时间戳）与压完仍活
// 跃的各条（kept，时间戳），回滚对话时据此把这份摘要之后归档的原文恢复成活跃。
// 太长、只有开头进了摘要的各条另记着（clipped），注入摘要时写明，她要用后面的就按字数取。
/** 只有开头进了摘要的一条消息：时刻（毫秒）、可见正文共几个字、进了摘要的是前几个字 */
interface Clipped {
  at: number;
  chars: number;
  read: number;
}

/** 只有开头进了摘要的，记最近这么多条 */
const MAX_CLIPPED = 10;

type SummaryData = Record<string, unknown> & {
  summary: string;
  updatedAt?: string;
  turnRecord?: Record<string, unknown>;
  through?: number;
  kept?: number[];
  clipped?: Clipped[];
};

const SUMMARY_NAMESPACE = 'summary';

/**
 * 绑定一个提供者实例，按次构造：一次压缩（读历史 → 调 LLM → 写摘要 → 核对 → 归档或回滚）全程只认开头取到的那一个。
 * memory 胜者可能在 LLM 调用期间换人而本插件不重启，每步现取胜者会从 A 读历史、在 A 上归档，摘要却写进 B。
 */
class SummaryStore {
  constructor(readonly provider: MemoryService) {}

  async snapshot(sessionId: string) {
    const history = await this.provider.getHistory(sessionId, Infinity);
    const data = await this.getSummary(sessionId);
    return { history, data, prior: data?.turnRecord?.from ?? Number.NEGATIVE_INFINITY };
  }

  async getSummary(sessionId: string) {
    const data = await this.provider.getMetadata(SUMMARY_NAMESPACE, sessionId);
    if (data === undefined) return;
    const { summary, turnRecord, through, kept, clipped } = data;
    if (
      typeof summary !== 'string' ||
      (turnRecord !== undefined && (!isRecord(turnRecord) || !Number.isSafeInteger(turnRecord.from))) ||
      (through !== undefined && !(Number.isSafeInteger(through) && Array.isArray(kept))) ||
      (clipped !== undefined && !Array.isArray(clipped))
    )
      throw new TextError(t('invalidSummary'));
    return data as SummaryData & { turnRecord?: { from: number } };
  }

  async upsertSummary(sessionId: string, data: SummaryData) {
    await this.provider.saveMetadata(SUMMARY_NAMESPACE, sessionId, data);
  }

  async clearSession(sessionId: string): Promise<void> {
    await this.provider.deleteMetadata(SUMMARY_NAMESPACE, sessionId);
  }
}

// ===== 插件入口 =====

const uses = {
  memory,
  llm,
  messageArchive: optional(messageArchive),
  /** 读会话记录选摘要模板；不在场时摘要用工作模板 */
  sessionManager: optional(sessionManager),
  /** 按会话读自动压缩线；缺席时取插件配置里的值 */
  sessionFields: optional(sessionFields),
  /** 按会话字段的全局层：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
  /** 选摘要模板时判一对一窗口的对端是不是 owner；不在场时按不是 */
  authority: optional(authority),
  /** 工作模板的「未完成的事」以它此刻的待办为准；不在场时不写待办 */
  todoList: optional(todoList),
  /** 「用会话的模型压缩」开着时接着会话的上下文问（followUp）；不在场时照原来的做法压 */
  agent: optional(agent),
  config,
  logger,
  events,
  hooks,
  contributions,
  lifecycle,
  provide,
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-memory-summary',
  displayName: t('displayName'),
  subsystem: 'memory',
  configSchema,
  uses,
  apply: run,
});

async function run(caps: Caps): Promise<void> {
  const {
    memory,
    llm,
    messageArchive,
    sessionManager,
    authority,
    todoList,
    agent,
    logger,
    events,
    hooks,
    contributions,
    lifecycle,
    provide,
  } = caps;
  const fields = caps.sessionFields.use.fields(configSchema, caps);
  const selectedMemory = () => memory.list().find(p => p.selected)?.use;

  logger.use.info('会话摘要插件已启动（摘要持久化经由 memory.metadata）');

  // 清理中止在途压缩，等待已开始的存储读写（含续问前的归档记录读取），不等模型返回。
  type PendingCompression = {
    clear: AbortController;
    signal: AbortSignal;
    storage?: Promise<unknown>;
    commit?: Promise<void>;
  };
  const reads = new Set<{ sessionId: string; cleared: boolean }>();
  const clearing = new Set<(sessionId: string) => boolean>();
  function isClearing(sessionId: string) {
    for (const matches of clearing) if (matches(sessionId)) return true;
    return false;
  }
  const summarizing = new Map<string, PendingCompression>();
  /**
   * 清空与回滚共用：run 期间 matches 范围内的压缩停着。在途的中止、等它们开始了的存储读写落定之后才跑 run，期间新的不许开始，正在
   * 读的摘要不进提示。每次独立登记，同一范围的几次重叠时最后一个退出才放开
   */
  async function withoutCompression(matches: (sessionId: string) => boolean, run: () => Promise<void>): Promise<void> {
    clearing.add(matches);
    for (const read of reads) if (matches(read.sessionId)) read.cleared = true;
    try {
      const storage: Promise<unknown>[] = [];
      for (const [id, task] of summarizing) {
        if (!matches(id)) continue;
        task.clear.abort(new TextError(t('clearedDuring')));
        if (task.storage) storage.push(task.storage);
      }
      await Promise.allSettled(storage);
      await run();
    } finally {
      clearing.delete(matches);
    }
  }
  // 清理结束后只有未作废的任务还占用会话。
  const busy = (id: string) => summarizing.get(id)?.signal.aborted === false;

  /** 每个会话最近一条真实回合的用量（带 turnId）：回合结束时只认这一轮的那条做判定 */
  const turnUsages = new Map<string, TokenUsageEvent>();
  /** 每个会话最近一次用量（真实回合与 token:request 的快照都记），供摘要预算算压缩线、落定时取条数线 */
  const lastUsages = new Map<string, TokenUsageEvent>();
  /**
   * 后台压缩连续没压成的次数，与最后一次之后判过的轮数：第 count 次之后隔 2^count 轮（至多 MAX_RETRY_INTERVAL_TURNS 轮）
   * 才重试。按轮数退避而不按用量又涨了多少：用量是硬裁剪之后量的，涨到裁剪预算就不再涨
   */
  const failures = new Map<string, { count: number; turns: number }>();
  /** 每个会话最近开始的回合（turnId）。压成、清空或回滚时丢掉：那之前开始的一轮，用量是按改动之前的历史算的，不能用来判压缩 */
  const openTurns = new Map<string, string>();
  /** 等着闲时压缩的（见 agent:turn:after）：每轮至多一个，到点自己看那一轮的用量还作不作数，不逐处撤 */
  const waiting = new Set<ReturnType<typeof setTimeout>>();

  /** 这个会话此刻的自动压缩线：每次现读，改了下一轮即生效。platform 是入口平台：没有出生平台的会话按它选平台档 */
  const compressAtOf = (sessionId: string, platform?: string) => fields.get(sessionId, { platform }).compressAt;

  /** 这个会话的压缩线（compressionLine），按最近一次用量算；还没有用量、或用量里的窗口与裁剪预算算不出有限的正数时没有 */
  function usageLine(sessionId: string): number | undefined {
    const usage = lastUsages.get(sessionId);
    if (!usage) return undefined;
    const line = compressionLine(usage, compressAtOf(sessionId, usage.platform));
    return Number.isFinite(line) && line > 0 ? line : undefined;
  }

  const pickChatModel = chatModelPicker(llm, () => logger.use.warn('没有可用的对话模型，记忆摘要跳过'));
  /** 摘要模型：llm 服务给本插件挑的能对话的那一个（见 chatModelPicker） */
  function summaryModel(): LLMModel {
    const model = pickChatModel()?.use;
    if (!model) throw new NoChatModel();
    return model;
  }

  /**
   * 摘要预算（摘要与保留的原文合计）：这个会话的压缩线 × 它的摘要预算比例 ratio，不论怎么触发；不超过这次要压的内容 input（上一份摘要
   * 加新压的对话：摘要不比原文长），这两项合起来不少于 MIN_BUDGET。再不超过压缩线的四分之一（压过下限：摘要是每轮重发的常驻块，
   * 小窗口的会话里摘要一大，之后每轮都到线或被硬裁剪）与物理上限的三分之二。还没有用量时没有压缩线，按要压的内容，同样不少于
   * MIN_BUDGET、不超过物理上限的三分之二
   */
  function summaryBudget(sessionId: string, ratio: number, physical: number, input: number): number {
    const cap = Math.floor(physical / 1.5);
    const line = usageLine(sessionId);
    if (line === undefined) return Math.min(cap, Math.max(MIN_BUDGET, input));
    const share = Math.min(Math.floor(ratio * line), input);
    return Math.min(cap, Math.floor(line / 4), Math.max(MIN_BUDGET, share));
  }

  /**
   * 选摘要模板：根会话且房间类别为 room（多方的聊天窗口，或对端不是 owner 的一对一）用聊天模板，其余用工作模板；
   * 子会话执行任务，根会话是群也用工作模板。没有会话管理时按工作模板，没有权限服务时一对一的对端按不是 owner
   */
  function templateOf(sessionId: string): SummaryTemplate {
    const sessions = sessionManager.present ? sessionManager.use : undefined;
    const info = sessions?.getSession(sessionId);
    if (!sessions || info?.parentId) return WORK_TEMPLATE;
    const isOwner = (platform: string, userId: string) =>
      authority.present ? authority.use.isOwner(platform, userId) : false;
    return roomClass(info, id => sessions.getSession(id), isOwner) === 'room' ? CHAT_TEMPLATE : WORK_TEMPLATE;
  }

  /**
   * 调一次摘要模型，拆出摘要与保留段（parseSummary）：模型失败、流式中途断开、在输出上限处停下或摘要为空都以原因抛出
   */
  async function askSummaryModel(
    model: LLMModel,
    sessionId: string,
    system: string,
    user: string,
    maxTokens: number,
    signal: AbortSignal,
  ): Promise<{ summary: string; keep?: string }> {
    const messages: Message[] = [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
    // 后台调用档位：摘要是机械压缩任务，思考只增加耗时。
    const request = {
      messages,
      temperature: 0.3,
      maxTokens,
      think: model.thinking?.background,
      sessionId,
      purpose: '摘要',
      signal,
    };
    let response: ChatResponse;
    let answering = false;
    try {
      const stream = model.capabilities.includes(LLMCapabilities.Streaming) ? model.chatStream?.(request) : undefined;
      if (stream) {
        response = { content: '' };
        let complete = false;
        for await (const chunk of stream) {
          answering ||= deliversReply(chunk) || !!chunk.hiddenReasoning;
          response.content += chunk.contentDelta ?? '';
          if (chunk.toolCalls?.length) response.toolCalls = chunk.toolCalls;
          if (chunk.done) {
            complete = true;
            response.finishReason = chunk.finishReason;
          }
        }
        if (!complete) throw incompleteStream();
      } else {
        response = await model.chat(request);
      }
    } catch (err) {
      // 半截流式输出一并丢弃：provider 超时或断流可能发生在吐出部分内容之后，截断的文本入库会成为之后所有增量摘要的基底
      signal.throwIfAborted();
      if (answering || isTransient(err) || isDenied(err)) modelFailure(err);
      throw new Refused(t('modelFailed', { error: textOf(err) }), { cause: err });
    }
    signal.throwIfAborted();
    return summaryOf(response);
  }

  /**
   * 摘要太长（tooLong）时单独请模型缩短一次，交回短的那一份；不长的原样交回。没缩成的（模型失败、在输出上限处停下、为空、小节不齐或
   * 次序变了、没有变短）交回原来那份，记告警：它是完整的，压缩照样算成。这期间会话被清空、回滚或本插件开始关的，以中止原因抛出。
   *
   * merging 为真时这一份接着要与新的对话合并。它可能是在窗口大得多的模型上写的，装不进这个窗口又不截，就一直缩不成、合并不了，这个
   * 会话之后再也压不了：照估算装得下的整份送去，装不下的从末尾截到窗口余下的四分之三（与压缩的请求一样），不收的与压缩的请求照同一套
   * 重发（见 sendFitting）。截过又缩成了的，告警里写明截掉多少
   *
   * 后台档位明写着关思考的，输出里只有正文，输出上限取预算的 TOO_LONG 倍，写得没完的早些停。上限按实报的 token、预算按估算：估算
   * 多半偏多，数字密的少估两三成，写到预算的那一份至多实报预算的 1.43 倍，不会被截断；预算不超过物理上限的三分之二，这个上限也就
   * 不超过它。别的模型思考可能算在输出上限里，与压缩的请求一样取物理上限
   */
  async function shorten(
    model: LLMModel,
    sessionId: string,
    template: SummaryTemplate,
    summary: string,
    budget: number,
    signal: AbortSignal,
    merging = false,
  ): Promise<string> {
    if (!tooLong(summary, budget)) return summary;
    const maxTokens = THINKING_OFF.includes(model.thinking?.background ?? '')
      ? Math.floor(TOO_LONG * budget)
      : physicalOf(model);
    const size = estimateTextTokens(summary);
    const whole = shortenRequest(template, summary, budget);
    const prompt = estimateTextTokens(whole.system) + estimateTextTokens(whole.user) - size;
    const space = model.contextLength - maxTokens;
    const safe = Math.floor(space * 0.75) - prompt;
    const note = '\n…（后面的放不下，截掉了）';
    let given = summary;
    const send = (room: number, share: number) => {
      given = cutTo(summary, room, note);
      const { system, user } = shortenRequest(template, given, Math.floor(budget * share));
      return askSummaryModel(model, sessionId, system, user, Math.ceil(maxTokens * share), signal);
    };
    try {
      const { summary: shorter } = await (merging
        ? sendFitting(sessionId, size + prompt > space ? safe : size, Math.min(size, safe), send)
        : send(size, 1));
      const left = estimateTextTokens(shorter);
      if (!hasSections(shorter, template.sections) || left >= size) throw new Error('小节不齐，或没有变短');
      const done = `摘要约 ${size} token，预算 ${budget}，已缩短到约 ${left}`;
      if (given === summary) logger.use.info(`${done}: session=${sessionId}`);
      else {
        const cut = summary.length - (given.length - note.length);
        logger.use.warn(`${done}；整份放不进摘要模型的窗口，末尾 ${cut} 个字截掉了: session=${sessionId}`);
      }
      return shorter;
    } catch (err) {
      signal.throwIfAborted();
      // 服务商明说不给用的，接着合并也一样：当场报它的原因
      if (merging && isDenied((err as Error).cause)) throw err;
      logger.use.warn(`摘要约 ${size} token，预算 ${budget}，没缩成，用原来那份: session=${sessionId}`, err);
      return summary;
    }
  }

  /** 中止由调用方按信号处理，其余错误标为模型调用失败。 */
  function modelFailure(err: unknown): never {
    throw new TextError(t('modelFailed', { error: textOf(err) }), { cause: err });
  }

  /**
   * 这些单位（含待办那一段）压成一次时的预算与保留上限：预算见 summaryBudget，要压的内容按它们的文字稿（不带编号标注）加已有摘要
   * 估算；保留上限是 min(预算, ⌊比例 × 它们的文字稿⌋)，不算已有摘要。比例是这个会话此刻的 summaryBudgetRatio
   */
  function allowance(
    sessionId: string,
    physical: number,
    previous: string | undefined,
    added: number,
  ): { budget: number; keepCap: number } {
    const { summaryBudgetRatio: ratio } = fields.get(sessionId, { platform: lastUsages.get(sessionId)?.platform });
    const budget = summaryBudget(sessionId, ratio, physical, added + estimateTextTokens(previous ?? ''));
    return { budget, keepCap: Math.min(budget, Math.floor(ratio * added)) };
  }

  /** 工作模板的「未完成的事」以待办插件此刻的待办为准：逐项写成最后一段，不能保留；别的模板、没有待办时没有 */
  async function todoOf(template: SummaryTemplate, sessionId: string): Promise<string | undefined> {
    if (template !== WORK_TEMPLATE || !todoList.present) return undefined;
    const todos = await todoList.use.get(sessionId);
    if (todos.length === 0) return undefined;
    return ['当前任务列表状态：', ...todos.map(item => `- [${item.status}] ${item.title}`)].join('\n');
  }

  /**
   * 这一次请求挑中的单位（按时间排）。编号要在这次请求里出现过：不存在的丢掉、重复的算一次；合计超过 cap 时从最早的起去掉，
   * 直到不超或一个不剩（去掉的在这次的输入里，摘要按提示覆盖了它们）。没有保留段、或段里写了字却认不出编号时一个不留，记告警；
   * 段为空或写「无」时不告警；这次请求里没有编号可选时，没有保留段也不告警
   */
  function keptOf(
    { keep, summary }: { keep?: string; summary: string },
    offered: Unit[],
    budget: number,
    keepCap: number,
    sessionId: string,
  ): Unit[] {
    if (keep === undefined) {
      if (offered.some(unit => unit.id !== undefined)) {
        logger.use.warn(`摘要模型没有按格式列出保留原文的编号，这次只用摘要: session=${sessionId}`);
      }
      return [];
    }
    const ids = new Set([...keep.matchAll(/[#＃](\d+)/g)].map(match => Number(match[1])));
    if (ids.size === 0) {
      if (!listsIds(keep)) logger.use.warn(`没认出保留原文的编号，这次不保留原文: session=${sessionId}`);
      return [];
    }
    const kept = offered.filter(unit => unit.id !== undefined && ids.has(unit.id));
    if (kept.length < ids.size) {
      logger.use.debug(
        `摘要模型列出的保留编号有 ${ids.size - kept.length} 个不在这次的输入里，已丢掉: session=${sessionId}`,
      );
    }
    const cap = Math.min(keepCap, budget - estimateTextTokens(summary));
    // 一次至少压掉一个单位，否则装不进来的下一条会一直排在同一批原文之后。
    if (kept.length === offered.length) kept.shift();
    return fitting(kept, cap, unit => unit.cost);
  }

  /**
   * 把归档段里从最早起、一次请求装得下的单位连同已有摘要交给摘要模型，得到新摘要与挑中、原样保留的单位。对话只发一次请求：
   * 分几次发、每次接着上一次的摘要改写时，摘要一次比一次长，写到输出上限就整次作废，作废又让下一次要压的更多；装不下的单位因此
   * 留在活跃历史里，等下一次压缩。返回归档段截到哪里（count：压进去的最后一条之后；全部压进去时是整段）与其中没压进去、照留的
   * 各条（stay：排在工具组之后、夹在组里的别的消息）。
   * 已有的摘要太长时先缩短再合并：拿长的去合并，写出来的更长、常写到输出上限。写完的太长时也缩短一次（见 shorten），保留的原文
   * 按缩短后的那份算还放得下多少。
   * 预算按这个会话的压缩线算、不超过这次要压的内容（见 summaryBudget），摘要与保留的原文合计约为它；保留上限是
   * min(预算, ⌊比例 × 这次新压的对话⌋)，不算已有摘要：新压的少时留得很少。它按 token 算，落定时另限条数（见 commitCompression）。
   * 请求的输出上限是物理上限，不随预算变：会思考的模型把思考也算在输出上限里，思考多长由模型定，按预算算的上限会被思考用光、
   * 正文为空。预算不超过物理上限的三分之二：提示词按每 token 4 个英文字符换算，路径、代码这类文本的真实分词更密。请求的输入加
   * 输出上限要装进摘要模型的窗口，输入按估算算，实际分词可能比估算密，只用窗口余下的四分之三；去掉系统提示、已有摘要与请求里的固定
   * 文字，余下的是放对话的 token（容量）。
   * 容量按全部单位的提示词算：压进去的只是其中一部分时预算与保留上限只会更小，提示词不会更长。待办那一段排在最后，先给它留出地方（至多容量的一半）；单位按带编号标注算（编不上号的只会更短），从最早的起装到
   * 装不下为止；第一个就装不下（一条很长的消息）时截到装得下、不编号。模型服务没接受、说不清是不是太长的，容量减半再发，至多两次；
   * 要压的占不到容量一半的，当成别的错。会话在请求期间被清空过的，作废
   */
  async function summarize(
    model: LLMModel,
    sessionId: string,
    span: Message[],
    units: Unit[],
    existing: string | undefined,
    pending: PendingCompression,
  ): Promise<Compressed> {
    const template = templateOf(sessionId);
    const todo = await todoOf(template, sessionId);
    pending.signal.throwIfAborted();
    const physical = physicalOf(model);
    const total = transcriptTokens(units, todo);
    const previous =
      existing === undefined
        ? undefined
        : await shorten(
            model,
            sessionId,
            template,
            existing,
            allowance(sessionId, physical, existing, total).budget,
            pending.signal,
            true,
          );
    /** 这些单位连同待办压成一次、至多输出 maxTokens 时的预算、保留上限与系统提示 */
    const planOf = (tokens: number, maxTokens: number) => {
      const { budget, keepCap } = allowance(sessionId, maxTokens, previous, tokens);
      return { budget, keepCap, system: instructions(template, budget, keepCap) };
    };
    const room =
      Math.floor((model.contextLength - physical) * 0.75) -
      estimateTextTokens(planOf(total, physical).system) -
      estimateTextTokens(summaryRequest(previous, ''));
    if (room < MIN_ROOM) {
      throw new TextError(t('windowTooSmall', { contextLength: model.contextLength, maxTokens: physical }));
    }
    const press = async (capacity: number, share: number): Promise<Compressed> => {
      const tail = todo && cutTo(todo, Math.floor(capacity / 2) - 1);
      let left = capacity - (tail ? estimateTextTokens(tail) + 1 : 0);
      const taken: Unit[] = [];
      for (const unit of units) {
        const size = estimateTextTokens(label(taken.length + 1, unit) + unit.text) + 1;
        if (size > left) break;
        left -= size;
        taken.push(unit);
      }
      let clipped: Clipped | undefined;
      if (taken.length === 0) {
        // 工具组有好几行：都截到同样长，每条结果都留着开头
        const { at, text } = units[0];
        const [head, ...results] = text.split('\n');
        const cut = largestFitting(
          0,
          text.length,
          chars => [truncateChars(head, chars), ...results.map(line => truncateChars(line, chars, '…'))].join('\n'),
          left - 1,
        );
        taken.push({ ...units[0], text: cut, whole: false });
        clipped = clippedOf(span[at[0]], head, cut.split('\n', 1)[0].length);
      }
      const rest = units.slice(taken.length);
      const count = rest.length === 0 ? span.length : taken.reduce((last, unit) => Math.max(last, ...unit.at), 0) + 1;
      const maxTokens = Math.ceil(physical * share);
      const { budget, keepCap, system } = planOf(transcriptTokens(taken, todo), maxTokens);
      const offered = numberUnits(taken, keepCap);
      const lines = offered.map(unit => unit.text);
      if (tail) lines.push(tail);
      const conversation = lines.join('\n');
      const user = summaryRequest(previous, conversation);
      const reply = await askSummaryModel(model, sessionId, system, user, maxTokens, pending.signal);
      const summary = await shorten(model, sessionId, template, reply.summary, budget, pending.signal);
      const kept = keptOf({ ...reply, summary }, offered, budget, keepCap, sessionId);
      return {
        summary,
        kept,
        count,
        stay: rest.flatMap(unit => unit.at).filter(i => i < count),
        clipped,
      };
    };
    return sendFitting(sessionId, room, Math.min(room, total), press);
  }

  /**
   * send 照给它的地方（放内容的，估算的 token）与申请几成输出装好一次请求送去。没接受、说不清是不是太长的（Refused）原样再送一次，还
   * 不收的只放 amount 的四分之三、三分之一，申请的输出也裁到这几成（同 agent 被拒之后的重发：窗口填得比实际大时，输出上限自己就可能
   * 占满实际的窗口），至多送四次；别的错与最后一次的照抛
   */
  async function sendFitting<T>(
    sessionId: string,
    room: number,
    amount: number,
    send: (room: number, share: number) => Promise<T>,
  ): Promise<T> {
    const fewer = [3 / 4, 1 / 3]
      .map(share => ({ room: Math.floor(amount * share), share }))
      .filter(each => each.room >= MIN_ROOM);
    const tries = [{ room, share: 1 }, { room, share: 1 }, ...fewer];
    const last = tries.pop()!;
    for (const each of tries) {
      try {
        return await send(each.room, each.share);
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        logger.use.warn(`摘要模型没有接受请求，再发一次: session=${sessionId}`, err);
      }
    }
    return send(last);
  }

  /**
   * 接着会话的上下文压（compressWithSessionModel 开着、agent 在场时）：请 agent 接着这个会话最近一次请求问一句（followUp），末尾
   * 那条用户消息由 compose 按这次请求写（followUpRequest）。单位里每条的时间戳与正文都和请求一致的是「在上文里的」，其余是「更早的」：
   * 更早的都排在在上文里的之前、在上文里的至少有一个，才接着问，否则这一次照原来的做法压（summarize），模型用 compose 收到的、
   * 会话的模型。物理上限、预算与保留上限同 summarize，按会话的模型与全部单位算，编号同 numberUnits。room 余下的不到物理上限时
   * 输出上限降到余下的，不到预算的一倍半（写不完）时同样照原来的做法压，问了没成、又不是等一会儿再试就能好的也是；目录列不完时只列最近的，
   * 没列出的不能挑。已有的摘要太长时也照原来的做法压，那里先缩短它。接着问的只有一次请求，压进整个归档段；回复的拆法、写完的太长时
   * 缩短一次、挑中的单位同 summarize。续问现组上文也会等待，在 compose 交出请求前再检查一次中止信号
   */
  async function followUpSummary(
    service: AgentService,
    sessionId: string,
    span: Message[],
    afterSpan: Message | undefined,
    provider: MemoryService,
    units: Unit[],
    previous: string | undefined,
    pending: PendingCompression,
  ): Promise<Compressed> {
    const firstAfter = afterSpan?.timestamp;
    const template = templateOf(sessionId);
    const todo = await todoOf(template, sessionId);
    pending.signal.throwIfAborted();
    // 快照全部入选时，末条同毫秒或更晚的上文还可能是保留原文旁边已归档的消息。
    // 只把归档记录算入边界，读取期间新写的活跃消息不属于快照。
    const last = span.at(-1)!.timestamp!;
    const boundary = firstAfter ?? last;
    const counts = new Map<number, number>();
    const count = (at: number) => counts.set(at, (counts.get(at) ?? 0) + 1);
    for (const m of span) count(m.timestamp!);
    if (firstAfter === undefined) {
      const tail = provider.readEntries(sessionId, { after: last - 1, limit: Number.MAX_SAFE_INTEGER });
      pending.storage = tail;
      for (const { message, archived } of await tail) {
        if (archived) count(message.timestamp!);
      }
      pending.signal.throwIfAborted();
    }
    /** compose 定下的这次请求能挑的单位、预算与保留上限 */
    let offer: { offered: Unit[]; budget: number; keepCap: number; model: LLMModel } | undefined;
    const compose: FollowUpAsk['compose'] = ({ history, model, room, density }) => {
      pending.signal.throwIfAborted();
      const sent = new Map<number, Map<Message['content'], number>>();
      for (const m of history) {
        const at = m.timestamp!;
        // 补记按发送时间插入，可能早于切分点。
        if (at >= boundary || m.metadata?.[WellKnownMetadataKeys.Backfilled]) {
          const left = counts.get(at);
          if (!left) throw new CannotFollowUp(model, '请求里有切分点之后的对话');
          counts.set(at, left - 1);
        }
        if (!sent.has(at)) sent.set(at, new Map());
        const bodies = sent.get(at)!;
        bodies.set(m.content, (bodies.get(m.content) ?? 0) + 1);
      }
      const now = Date.now();
      // 上文只含末尾一段时，同毫秒同正文的条目从后往前逐条抵扣。
      let first = units.length;
      for (let i = units.length - 1; i >= 0; i--) {
        const inside = units[i].at.every(index => {
          const m = span[index];
          const bodies = sent.get(m.timestamp!);
          if (!bodies) return false;
          const body = bodies.get(m.content) ? m.content : modelContent(m, now);
          const left = bodies.get(body);
          if (!left) return false;
          bodies.set(body, left - 1);
          return true;
        });
        if (!inside) continue;
        if (i + 1 !== first) throw new CannotFollowUp(model, '请求之后还有要压的对话');
        first = i;
      }
      if (first === units.length) throw new CannotFollowUp(model, '请求里没有要压的对话');
      const physical = physicalOf(model);
      const limits = allowance(sessionId, physical, previous, transcriptTokens(units, todo));
      if (previous !== undefined && tooLong(previous, limits.budget))
        throw new CannotFollowUp(model, '已有的摘要太长，要先缩短');
      const numbered = numberUnits(units, limits.keepCap);
      const earlier = numbered.slice(0, first);
      const texts = earlier.map(unit => unit.text);
      const write = (toc: string[]) => followUpRequest(template, limits, previous, toc, texts, todo);
      const sizeOf = (toc: string[]) => estimateMsgTokens({ role: 'user', content: write(toc) }) * density;
      const left = Math.floor(room - sizeOf([]));
      const maxTokens = Math.min(physical, left);
      if (maxTokens < 1.5 * limits.budget) throw new CannotFollowUp(model, '请求里装不下压缩的要求');
      const lineOf = (unit: Unit) => tocLine(unit, span, now);
      const listed = fitting(
        numbered.slice(first).filter(unit => unit.id !== undefined),
        room - sizeOf(['']) - maxTokens,
        unit => (estimateTextTokens(lineOf(unit)) + 1) * density,
      );
      const shown = new Set([...earlier, ...listed]);
      offer = {
        offered: numbered.map(unit => (shown.has(unit) ? unit : { ...unit, id: undefined })),
        ...limits,
        model,
      };
      return { prompt: write(listed.map(lineOf)), maxTokens };
    };
    let reply: FollowUpReply;
    try {
      reply = await service.followUp(sessionId, { purpose: '摘要', signal: pending.signal, compose });
    } catch (err) {
      pending.signal.throwIfAborted();
      // 不是一时的失败、也没说不给用（如实际比算的长、模型不听限制要调用工具）：再接着问还是一样，照原来的做法不带工具，能分批、能少
      // 压一些重发
      const model =
        err instanceof CannotFollowUp ? err.model : isTransient(err) || isDenied(err) ? undefined : offer?.model;
      if (!model) modelFailure(err);
      logger.use.info(
        `接着会话的上下文没压成（${toSource(textOf(err))}），这次照原来的做法用会话的模型压: session=${sessionId}`,
      );
      return summarize(model, sessionId, span, units, previous, pending);
    }
    pending.signal.throwIfAborted();
    const parsed = summaryOf(reply);
    const { offered, budget, keepCap, model } = offer!;
    const summary = await shorten(model, sessionId, template, parsed.summary, budget, pending.signal);
    const kept = keptOf({ ...parsed, summary }, offered, budget, keepCap, sessionId);
    return { summary, kept, count: span.length, stay: [] };
  }

  /**
   * 落定：重读活跃历史 → 按活跃条数限制保留的原文 → 写摘要 → 归档这一段（留下的保留单位与 stay 不归档）。
   * 核对在后端选定归档记录时执行：回滚删了段里的消息、晚到的消息时间戳
   * 插进了这一段，位置就会错开，归档会归掉没进摘要的消息、拆开保留的工具组。核对不过时以「压缩期间历史被改动」失败；写下摘要之后
   * 已被中止的（清空或回滚了对话、本插件已开始关）以中止原因失败。这两种与归档抛错都把摘要回滚到写入前，原样抛出。
   */
  async function commitCompression(
    store: SummaryStore,
    sessionId: string,
    span: Message[],
    { summary, kept: picked, stay, clipped }: Compressed,
    { data: previous, prior, history }: Awaited<ReturnType<SummaryStore['snapshot']>>,
    pending: PendingCompression,
  ): Promise<void> {
    const { provider } = store;
    let kept = picked;
    const current = await provider.getHistory(sessionId, Infinity);
    // 只限 token 可能留下太多短消息，导致每轮都压。条数线的一半扣除仍活跃的对话（不计事件标记）后，
    // 剩下的位置才留给原文。超出时从最早的保留单位起整个去掉，摘要已覆盖这些原文。
    const historyLimit = lastUsages.get(sessionId)?.historyLimit;
    if (historyLimit && kept.length) {
      const after =
        current.slice(span.length).filter(conversational).length + stay.filter(i => conversational(span[i])).length;
      kept = fitting(kept, Math.floor(historyLimit / 2) - after, unit => unit.at.length);
    }
    const keep = [...kept.flatMap(unit => unit.at), ...stay];
    const staying = new Set(keep);
    const through = Math.max(span.at(-1)!.timestamp!, previous?.through ?? 0);
    const later = history.findLast(m => settledBefore([m]) > prior);
    const record = later?.metadata?.[WellKnownMetadataKeys.TurnRecord] ?? previous?.turnRecord;
    const partly = [...(previous?.clipped ?? []), ...(clipped ? [clipped] : [])].slice(-MAX_CLIPPED);
    await store.upsertSummary(sessionId, {
      summary,
      // 总比上一份晚：回滚时按它判哪一份新，墙钟往回校过也不颠倒
      updatedAt: new Date(Math.max(Date.now(), (Date.parse(previous?.updatedAt ?? '') || 0) + 1)).toISOString(),
      through,
      kept: current.filter((_, i) => i >= span.length || staying.has(i)).map(m => m.timestamp!),
      ...(isRecord(record) ? { turnRecord: record } : {}),
      ...(partly.length ? { clipped: partly } : {}),
    });
    let archived: number;
    try {
      pending.signal.throwIfAborted();
      archived = await provider.archiveSpan(sessionId, { count: span.length, keep }, selected => {
        if (!samePrefix(span, selected)) throw new TextError(t('historyChanged'));
      });
    } catch (err) {
      // 历史没归档，先在写入的后端撤回摘要。清理等这一步完成后才删除清理开始时选定的后端的摘要，两次选中的后端可能不同。
      try {
        if (previous) await store.upsertSummary(sessionId, previous);
        else await store.clearSession(sessionId);
      } catch (rollbackErr) {
        logger.use.warn('没落定，回滚摘要也失败（下一次压缩会把这一段再并进新摘要）:', rollbackErr);
      }
      throw err;
    }
    logger.use.info(`会话已压缩: session=${sessionId}, 归档 ${archived} 条，保留 ${keep.length - stay.length} 条原文`);
  }

  // 在途的压缩（后台与手动）：清理等它们落定（见文末）
  const compressing = new Set<Promise<unknown>>();

  /**
   * 压缩一次（后台与手动共用）：快照全部活跃历史，切分点之前的部分里从最早起、一次请求装得下的那些连同已有摘要压成一份新摘要（见
   * summarize），写摘要、核对快照前缀没被改过、归档这一段、写分隔标记；摘要模型挑出的单位（过了条数规则的，见 commitCompression）、
   * 这次没装下的与切分点之后的消息（快照之后到达的、没写全的工具调用组）原样留在活跃历史里。进度经 session:step（kind 为 compress）报 start、done、error，报 done
   * 才算压成（界面据此写「对话已压缩」）。没压成（没有能对话的模型、模型失败、期间被清空或历史被改动、归档之前本插件开始关）时以原因拒绝，
   * 归档失败时回滚摘要，清理期间由清理钩子等读写结束后删除摘要；待摘要部分没有对话时什么都不做、不报进度；开始之前就失败的（正在压缩、记忆不在、读不出
   * 历史）只拒绝，也不报。在途时记着，关闭时清理等它落定
   */
  function compressHistory(sessionId: string): Promise<void> {
    const work = runCompression(sessionId);
    const release = () => compressing.delete(done);
    const done: Promise<unknown> = work.then(release, release);
    compressing.add(done);
    return work;
  }

  async function runCompression(sessionId: string): Promise<void> {
    if (isClearing(sessionId)) throw new TextError(t('clearedDuring'));
    if (busy(sessionId)) throw new TextError(t('busy'));
    const now = Date.now();
    const clear = new AbortController();
    const pending: PendingCompression = { clear, signal: AbortSignal.any([clear.signal, lifecycle.use.signal]) };
    summarizing.set(sessionId, pending);
    const stepId = crypto.randomUUID();
    /** 压缩进度（session:step）各状态给人看的那句 */
    const texts = { start: 'compacting', done: 'compacted', error: 'compactionFailed' } as const;
    // 等这次派发完再往下：事件逐个监听方派发，不等的话结束可能比开始先到某个监听方
    const report = (status: 'start' | 'done' | 'error') =>
      events.use.emit('session:step', {
        sessionId,
        stepId,
        kind: 'compress',
        status,
        text: t(texts[status]),
      });

    let started = false;
    try {
      // 读快照、核对前缀到落定压缩固定同一家记忆后端：途中换了人也不会读一家、写另一家
      const provider = selectedMemory();
      if (!provider) throw new TextError(t('noMemory'));
      const store = new SummaryStore(provider);
      const reading = store.snapshot(sessionId);
      pending.storage = reading;
      const snapshot = await reading;
      pending.signal.throwIfAborted();
      const { history } = snapshot;
      const { span, units } = buildUnits(history, Math.max(settledBefore(history), snapshot.prior), now);
      if (!units.length) return;
      await report('start');
      started = true;
      const previous = snapshot.data?.summary;
      const sessionModel = fields.get(sessionId, {
        platform: lastUsages.get(sessionId)?.platform,
      }).compressWithSessionModel;
      const compressed =
        sessionModel && agent.present
          ? await followUpSummary(agent.use, sessionId, span, history[span.length], provider, units, previous, pending)
          : await summarize(summaryModel(), sessionId, span, units, previous, pending);
      pending.signal.throwIfAborted();
      const at = Date.now();
      pending.commit = commitCompression(
        store,
        sessionId,
        span.slice(0, compressed.count),
        compressed,
        snapshot,
        pending,
      );
      pending.storage = pending.commit.then(async () => {
        // 系统事件消息，供前端持久化显示压缩分隔线：正文是原文，文字对象另记，界面按读者语言显示
        if (!messageArchive.present || selectedMemory() !== provider) return;
        const compacted = t('compacted');
        // 摘要与归档已落定，压缩就是压成了：分隔标记只供界面显示，写不进只记告警
        try {
          await messageArchive.use.saveMessage(sessionId, {
            role: 'system',
            kind: WellKnownKinds.EventMarker,
            content: toSource(compacted),
            timestamp: at,
            metadata: { [WellKnownMetadataKeys.Text]: compacted },
          });
        } catch (err) {
          logger.use.warn(`压缩已落定，分隔标记没写进: session=${sessionId}`, err);
        }
      });
      await pending.storage;
      openTurns.delete(sessionId);
      failures.delete(sessionId);
      await report('done');
    } catch (err) {
      if (!(err instanceof NoChatModel) && !lifecycle.use.signal.aborted) {
        logger.use.warn(`压缩没有压成: session=${sessionId}`, err);
      }
      if (started) await report('error');
      throw err;
    } finally {
      if (summarizing.get(sessionId) === pending) summarizing.delete(sessionId);
    }
  }

  // === 贡献：在 LLM 调用前注入摘要（agent:prompt / context 槽）===
  // 不按预算截断：太长的在存下之前缩短过一次；换了窗口更小的模型时，下一次压缩会重写它（太长的先缩短），期间由硬裁剪兜底
  contributions.use.contribute('agent:prompt', {
    id: 'memory-summary',
    anchor: 'context',
    async build(view) {
      if (!view.sessionId) return null;
      // 只等写摘要、核对与归档或回滚。这段只访问记忆后端，不组装提示；模型续问与分隔标记的事件派发都在它之外。
      const commit = summarizing.get(view.sessionId)?.commit;
      if (commit) await Promise.allSettled([commit]);
      // 清理开始时作废范围内的读取，即使先于读取结束也不能交出旧值。
      const read = { sessionId: view.sessionId, cleared: isClearing(view.sessionId) };
      reads.add(read);
      try {
        const data = await new SummaryStore(memory.use).getSummary(view.sessionId);
        if (!data?.summary || read.cleared) return null;
        return [
          `以下是之前对话的摘要，包含了较早的对话上下文。压缩时原样保留的原文（如果有）按原来的时间顺序排在之后的历史开头，内容已在摘要里概括过：\n${data.summary}`,
          lookupNote(view.tools),
          data.clipped?.length ? clippedNote(data.clipped, view.tools.has(READ_TOOL)) : undefined,
        ]
          .filter(part => part !== undefined)
          .join('\n\n');
      } finally {
        reads.delete(read);
      }
    },
  });

  provide.use(
    compression,
    {
      compress(sessionId, request) {
        logger.use.info(`收到压缩请求: session=${sessionId}, reason=${request.reason}`);
        return compressHistory(sessionId);
      },
      compressAt: (sessionId, platform) => compressAtOf(sessionId, platform) || undefined,
    },
    { label: t('compressionLabel') },
  );

  events.use.on('token:usage', usage => {
    lastUsages.set(usage.sessionId, usage);
    if (usage.turnId) turnUsages.set(usage.sessionId, usage);
  });

  hooks.use.middleware('agent:turn:before', (data, next) => {
    openTurns.set(data.sessionId, data.turnId);
    return next();
  });

  /** 不等压完；没压成的记下，之后隔几轮再试 */
  function compressInBackground(sessionId: string): void {
    const work = compressHistory(sessionId);
    const pending = summarizing.get(sessionId);
    work.catch(() => {
      // 期间被清空的不记：清理已丢掉这个会话的记录，留下清理前的次数会让之后的压缩迟迟不来
      if (!pending?.signal.aborted)
        failures.set(sessionId, { count: (failures.get(sessionId)?.count ?? 0) + 1, turns: 0 });
    });
  }

  // === 回合结束时判一次是否该压缩（只判回复了与没回复的回合：被停下、被打断与出错的不判）===
  // 只认这一轮最后一次调用的用量：token:request 的快照不带 turnId，上一轮留下的属于别的回合；这一轮开始之后压成过或清空过的，
  // 它的用量是按那之前的历史算的，也不认。回合进行中不在后台改持久化的历史：长工具循环中途改历史，会与 agent 手里的
  // 消息列表对不上。可压缩部分按硬裁剪之前的历史算：裁掉的仍在会话里，全量压缩一并压掉。会话条数是回合结束时的、只数对话
  // 消息：结局为 replied 时最后一次调用之后还落库最终回复，加上它；silent 落库的回合记录是事件标记，不算。
  // 没到线、开了闲时压缩的，过了那么久这一轮仍是最近的一轮、历史没变过就压。用量照到线时的规则对着线的一部分判：压不掉的占了大半时
  // 压一次省不下多少，之后又会接着压。子会话做完多半不再来话，不等
  hooks.use.middleware('agent:turn:after', async (data, next) => {
    await next();
    if (data.outcome !== 'replied' && data.outcome !== 'silent') return;
    const { sessionId } = data;
    const usage = turnUsages.get(sessionId);
    if (usage?.turnId !== data.turnId || openTurns.get(sessionId) !== data.turnId) return;
    if (busy(sessionId) || isClearing(sessionId)) return;
    const failure = failures.get(sessionId);
    if (failure && ++failure.turns < Math.min(2 ** failure.count, MAX_RETRY_INTERVAL_TURNS)) return;
    // 没出声的不落库，不在下一轮的输入里
    const reply = data.outcome === 'replied' ? usage.reply : 0;
    const amounts = {
      used: usage.used + reply,
      contextWindow: usage.contextWindow,
      tokenBudget: usage.tokenBudget,
      compressible: usage.untrimmedHistory + reply,
      trimmed: usage.trimmed,
      historyMessages: usage.historyMessages + (data.outcome === 'replied' ? 1 : 0),
    };
    const { platform, historyLimit } = usage;
    const { compressAt, compressWhenIdle, idleSeconds, idleCompressAt } = fields.get(sessionId, { platform });
    if (compressionDue(amounts, { compressAt, historyLimit })) {
      logger.use.info(
        `到了压缩线（用量 ${usage.used}/${usage.contextWindow}${usage.trimmed ? '，被硬裁剪过' : ''}，会话条数 ${amounts.historyMessages}），后台压缩: session=${sessionId}`,
      );
      return compressInBackground(sessionId);
    }
    if (lifecycle.use.signal.aborted || !compressWhenIdle) return;
    const enough = compressionLine(amounts, compressAt) * idleCompressAt;
    if (amounts.used < enough || amounts.compressible < enough / 2) return;
    if (sessionManager.present && sessionManager.use.getSession(sessionId)?.parentId) return;
    const timer = setTimeout(() => {
      waiting.delete(timer);
      if (openTurns.get(sessionId) !== data.turnId || busy(sessionId)) return;
      logger.use.info(`${idleSeconds} 秒没有新的一轮，后台压缩: session=${sessionId}`);
      compressInBackground(sessionId);
    }, idleSeconds * 1000);
    waiting.add(timer);
  });

  // 统一记忆清除：通过 memory:clear hook 参与编排（删除会话也走它）；登记 summary 类型，/clear -t 才选得中
  contributions.use.contribute('memory:clear-type', { id: 'summary', label: t('clearType') });
  hooks.use.middleware('memory:clear', async (data, next) => {
    // 类型过滤：摘要是归档消息的压缩，随 context 一起清（也可单独选 summary）；两者都不含时跳过
    const explicit = data.types?.includes('summary');
    if (data.types && !explicit && !data.types.includes('context')) {
      await next();
      return;
    }
    const matches = (id: string) => data.scope === 'all' || id === data.sessionId;
    const forget = (...tables: Map<string, unknown>[]) => {
      for (const table of tables) {
        if (data.scope === 'all') table.clear();
        else if (data.sessionId) table.delete(data.sessionId);
      }
    };
    const provider = selectedMemory();
    forget(turnUsages, failures, openTurns);
    await withoutCompression(matches, async () => {
      await next();
      forget(turnUsages, failures, openTurns);
      // 没清成的，历史还在，压缩线照旧按最近一次用量算
      if (historyCleared(data)) forget(lastUsages);
      if (!explicit && !historyCleared(data)) return;

      try {
        if (!provider) throw new TextError(t('noMemory'));
        if (data.scope === 'all') {
          await clearMetadataNamespaces(provider, [SUMMARY_NAMESPACE], logger.use);
          data.results.push({ source: 'summary', type: 'summary', success: true, message: t('clearedAll') });
          logger.use.info('所有会话摘要已清空');
        } else if (data.sessionId) {
          await new SummaryStore(provider).clearSession(data.sessionId);
          data.results.push({ source: 'summary', type: 'summary', success: true, message: t('clearedSession') });
          logger.use.info(`会话摘要已清空: session=${data.sessionId}`);
        }
      } catch (err) {
        data.results.push({
          source: 'summary',
          type: 'summary',
          success: false,
          message: t('clearFailed', { error: textOf(err) }),
        });
        logger.use.warn('摘要清空失败:', err);
      }
    });
  });

  // 回滚对话时摘要跟着退回（checkpoint:state）：换回较早的那一份，它之后归档的原文恢复成活跃，活跃历史与当时的一样。此刻的摘要不比
  // 它新时（之后没压过，或之前已回滚到更早）不动：此刻这一份之后的原文都活跃着，上下文是全的。此刻没有摘要的（清掉过，或之前回滚
  // 到了还没压过的时候）只恢复原文，不把摘要放回来
  contributions.use.contribute('checkpoint:state', {
    id: 'summary',
    derived: true,
    async read(sessionId) {
      await Promise.allSettled([summarizing.get(sessionId)?.commit]);
      return new SummaryStore(memory.use).getSummary(sessionId);
    },
    write(sessionId, value) {
      const earlier = value as SummaryData | undefined;
      openTurns.delete(sessionId);
      return withoutCompression(
        id => id === sessionId,
        async () => {
          const store = new SummaryStore(memory.use);
          const now = await store.getSummary(sessionId);
          if (now && earlier && String(now.updatedAt) <= String(earlier.updatedAt)) return;
          const { through, kept }: Partial<SummaryData> = earlier ?? { through: Number.NEGATIVE_INFINITY, kept: [] };
          if (through === undefined || kept === undefined) throw new TextError(t('notRewindable'));
          await store.provider.restoreArchived(sessionId, { after: through, at: kept });
          if (!now) return;
          if (earlier) await store.upsertSummary(sessionId, earlier);
          else await store.clearSession(sessionId);
        },
      );
    },
  });

  // 清理：等在途的压缩落定（开始关时还没开始归档的不再落定，见 compressHistory），再记卸载
  lifecycle.use.onDispose(async () => {
    for (const timer of waiting) clearTimeout(timer);
    while (compressing.size > 0) await Promise.all(compressing);
    logger.use.info('会话摘要插件已卸载');
  }, '等在途的压缩');
}
