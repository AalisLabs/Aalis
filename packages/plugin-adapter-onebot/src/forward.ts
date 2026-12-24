import { forwardSender, forwardSenderId, participantsForModel, segmentSource } from '@aalis/api-platform';
/**
 * 合并转发（forward）展开、图片识别，与信封、给界面的事实的构造。
 *
 * 设计目标：让 agent 处理合并转发更接近"人类阅读"的方式：
 * - 进入对话上下文 / 历史归档的是一份摘要（信封），而非整块原文，
 *   避免长转发淹没真正对话；
 * - 内部媒体存成这个会话的附件、经 media 服务的后台识别转写为文字描述，渲染时带引用，保证多模态信息
 *   不在摘要里丢失、事后可按引用回看；
 * - 嵌套转发递归展开（带深度上限与已访问 id 集合防环），让摘要能反映
 *   多层结构；
 * - 完整原文仍保留在缓存与 memory metadata 中，agent 想看细节时通过
 *   onebot_get_forward_msg 工具 / 缓存命中拿回。
 *
 * 本模块仅做"纯逻辑"，不碰任何服务；适配器通过依赖注入提供
 * fetchForward / resolveMedia 两个能力函数。
 */

import {
  ATTACHMENT_REF_KINDS,
  buildAttachmentRefMatcher,
  escapeMarkup,
  type ForwardedChat,
  type ForwardFacts,
  formatAttachmentRef,
  joinRendered,
  labelName,
  parseAttachmentRefs,
  type RenderedPart,
} from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import type { OneBotMessageSegment } from './types.js';
import {
  ATTACHMENT_LABELS,
  collectForwardSegments,
  getForwardNodes,
  idOf,
  parseCqMessageToSegments,
  segmentsToText,
} from './types.js';

/** 单个转发节点的扁平表示 */
interface ForwardLine {
  /** 遍历深度从 1 开始，顶层不缩进 */
  depth: number;
  index: number;
  /** 发送人的写法；说明展开情形的行写「系统」 */
  sender: string;
  text: string;
}

export interface ExpandedForward {
  /** forward id */
  id: string;
  /** 顶层节点条数（嵌套不计入） */
  count: number;
  /** 去重后的参与人列表（写法见 api-platform 的 forwardSender，最多前 8 个） */
  participants: string[];
  /** 没列出的参与人数（多于 8 个时）；都列出了时没有 */
  unlisted?: number;
  /** 完整渲染文本（用于缓存 / 工具回看 / 摘要输入） */
  fullText: string;
  /** 每个顶层节点（含其嵌套内容）的结束偏移，供原文查询按条截取。 */
  ends?: number[];
  /** 无媒体时省略。有媒体但没存齐时为空数组，不能复用。 */
  refs?: string[];
  /** 嵌套转发是否被截断（命中深度上限） */
  truncatedDepth: boolean;
  /** 是否有节点被截断（命中 maxNodesPerLevel） */
  truncatedNodes: boolean;
  /** 遇到的嵌套转发的 id（含超过深度没展开、获取失败的：原文里写着它们的 id），按遇到的先后 */
  nested: string[];
}

/** 一个媒体项的解析结果：识别出的描述（没识别、识别失败的没有）与落盘的地址（没落盘的没有） */
export interface ResolvedForwardMedia {
  desc?: string;
  ref?: string;
}

/** 遍历转发节点时只登记附件任务并在行文本里放 token。文件只落盘，不送去识别。 */
export interface ForwardMediaTask {
  /** 行文本中的占位 token（NUL 包裹，聊天文本不可能撞上），解析完成后被替换 */
  token: string;
  kind: keyof typeof ATTACHMENT_LABELS;
  fileId?: string;
  name?: string;
  /** 段里的网址或 base64 的 data URL。文件只有 fileId 时为空串。 */
  src: string;
}

interface ForwardExpandOptions {
  /** 抓取一个 forward id 的原始数据（成功则返回 OneBot 返回的 data） */
  fetchForward: (id: string) => Promise<unknown | null>;
  /**
   * 两阶段媒体解析：结构遍历（含嵌套抓取）完成后，把收集到的全部任务一次性交给
   * resolveMedia，由注入方决定下载与识别的并发、上限与降级（取不到、识别失败的由它降级，不拒绝）。返回 token→解析结果：
   * 落了盘的渲染成带引用的附件占位，没落盘的写描述或占位符。没有对应结果的媒体只写占位符。
   *
   * 之所以不做「遍历中内联识别」：节点串行渲染会把「取媒体源」排到前面所有识别
   * 之后——QQ 媒体 URL 的 rkey 短时效，排到即已过期（实测 61 图连环 400 的风暴）。
   * 遍历与识别解耦后，注入方能在展开瞬间趁 URL 新鲜先落盘。
   */
  resolveMedia: (tasks: ForwardMediaTask[]) => Promise<Map<string, ResolvedForwardMedia>>;
  /** 嵌套展开深度上限（顶层为 1） */
  maxDepth: number;
  /** 单层节点数上限 */
  maxNodesPerLevel: number;
}

/**
 * 剥除 NUL：媒体 token 用 NUL 做哨兵，所有进入行文本的外部字符串（CQ 串、text 段、
 * at/face/share/未知段、昵称、发送者 id、forward 段 id、系统行里的转发 id）都必须过这道——
 * 剥掉后消息内容无法伪造/搬运 token（NUL 经 JSON \u0000 转义可达，非理论面）。
 */
function stripNul(s: string): string {
  return s.replaceAll('\u0000', '');
}

/** 有来源或文件号的附件登记任务并返回 token，其余直接返回占位符。 */
type MediaCollector = (kind: ForwardMediaTask['kind'], src: string, fileId?: string, name?: string) => string;

/**
 * 渲染一个节点的消息段为纯文本。用户写的字（文字段、分享标题）与入站正文一样转义（相邻的文字段连成串再转义），手打的标记
 * 不算标记。收集器用 token 标出附件位置，渲染时不等待下载或识别。
 */
function renderNodeContent(segments: OneBotMessageSegment[], collect: MediaCollector): string {
  const parts: RenderedPart[] = [];
  for (const seg of segments) {
    const data = seg.data ?? {};
    switch (seg.type) {
      case 'text':
        parts.push({ user: stripNul(String(data.text ?? '')) });
        break;
      case 'at':
      case 'mention':
      case 'mention_all':
      case 'flash_file': {
        // 先剥再转义：转义之后才剥的话，隔着 NUL 的标记剥完就拼起来了
        const clean = Object.entries(data).map(([key, value]) => [
          key,
          typeof value === 'string' ? stripNul(value) : value,
        ]);
        parts.push(segmentsToText([{ type: seg.type, data: Object.fromEntries(clean) }]));
        break;
      }
      case 'face':
        parts.push(`[表情:${stripNul(String(data.id ?? ''))}]`);
        break;
      case 'image':
        parts.push(collect('image', segmentSource(data.url)));
        break;
      case 'reply':
        break;
      case 'forward':
        // 带 id 的嵌套转发由 walk 按这一段在本节点之后展开（取法同 collectForwardSegments）
        parts.push(data.id != null && String(data.id) ? '[展开见下]' : '[合并转发]');
        break;
      case 'file':
        parts.push(collect('file', segmentSource(data.url), idOf(data.file_id), idOf(data.file || data.file_name)));
        break;
      case 'voice':
      case 'audio':
      case 'record':
        parts.push(collect('audio', segmentSource(data.url)));
        break;
      case 'video':
        parts.push(collect('video', segmentSource(data.url)));
        break;
      case 'share':
        parts.push(`[分享:${escapeMarkup(labelName(stripNul(String(data.title ?? ''))))}]`);
        break;
      case 'json':
        parts.push('[JSON卡片]');
        break;
      case 'xml':
        parts.push('[XML卡片]');
        break;
      default:
        if (seg.type) parts.push(`[${stripNul(seg.type)}]`);
    }
  }
  return joinRendered(parts);
}

interface NodeMeta {
  nickname: string;
  userId?: string;
  /** 节点内容的消息段：CQ 码字符串先规范化成段（文本段已做 CQ 反转义），与段数组走同一条渲染路径 */
  segments: OneBotMessageSegment[];
}

function nodeParts(item: unknown) {
  const node = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
  const data = (node.type === 'node' && node.data && typeof node.data === 'object' ? node.data : node) as Record<
    string,
    unknown
  >;
  const content = data.content ?? node.content ?? data.message ?? node.message;
  const segments =
    typeof content === 'string'
      ? parseCqMessageToSegments(stripNul(content))
      : Array.isArray(content)
        ? content.filter((seg): seg is OneBotMessageSegment => !!seg && typeof seg === 'object')
        : [];

  return { node, data, segments };
}

/** 当场取回的节点只把正文交成消息段，随帧带来的各层转发也一样。 */
export function normalizeForwardNodes(response: unknown): unknown[] | undefined {
  const nodes = getForwardNodes(response);
  if (!nodes) return;
  const pending = [...nodes];
  for (const item of pending) {
    const { data, segments } = nodeParts(item);
    data.content = segments;
    for (const seg of segments) {
      if (seg.type === 'forward') for (const child of getForwardNodes(seg.data) ?? []) pending.push(child);
    }
  }
  return nodes;
}

function extractNodeMeta(item: unknown): NodeMeta {
  const { node, data, segments } = nodeParts(item);
  const sender = (node.sender && typeof node.sender === 'object' ? node.sender : undefined) as
    | Record<string, unknown>
    | undefined;

  const id = forwardSenderId(data.user_id, data.uin, sender?.user_id);
  const userId = id && stripNul(id);
  const nickname = stripNul(String(data.nickname ?? sender?.nickname ?? data.name ?? userId ?? '匿名'));
  return { nickname, userId, segments };
}

/** 不展示的节点只登记随帧带来的各层转发，不拉取原文或附件。 */
export function collectInlineIds(nodes: unknown[], ids: Set<string>): void {
  for (const node of nodes) {
    for (const child of collectForwardSegments(nodeParts(node).segments)) {
      ids.add(stripNul(child.id));
      for (const nested of child.inlineNodes ?? []) nodes.push(nested);
    }
  }
}

/**
 * 递归展开转发，返回渲染后的全文、顶层节点边界、参与者、截断标记、嵌套编号和附件引用。
 *
 * @param topId 顶层 forward id
 * @param topNodes 顶层节点数组（如果调用方已抓到了，可直接传入；否则将通过 fetchForward 抓取）
 */
export async function expandForward(
  topId: string,
  topNodes: unknown[] | null,
  opts: ForwardExpandOptions,
): Promise<ExpandedForward> {
  const visited = new Set<string>();
  const nested = new Set<string>();
  const lines: ForwardLine[] = [];
  /** 键是账号，没给账号的是写法 */
  const participants = new Map<string, string>();
  let truncatedDepth = false;
  let truncatedNodes = false;
  let topCount = 0;

  let mediaCount = 0;
  const tasks: ForwardMediaTask[] = [];
  const collect: MediaCollector = (kind, src, fileId, name) => {
    mediaCount++;
    if (!src && !fileId) return `[${ATTACHMENT_LABELS[kind]}]`;
    const token = `\u0000M${tasks.length}\u0000`;
    tasks.push({ token, kind, src, fileId, name });
    return token;
  };

  async function walk(id: string, nodesInput: unknown[] | null, depth: number): Promise<void> {
    if (depth > opts.maxDepth) {
      truncatedDepth = true;
      if (nodesInput) collectInlineIds(nodesInput.slice(), nested);
      lines.push({
        depth,
        index: 0,
        sender: '系统',
        text: `[嵌套合并转发 id=${stripNul(id)} 已超过深度上限，未展开]`,
      });
      return;
    }

    visited.add(id);
    let nodes: unknown[] | null | undefined = nodesInput;
    if (!nodes?.length) {
      const data = await opts.fetchForward(id);
      if (!data) {
        lines.push({ depth, index: 0, sender: '系统', text: `[嵌套合并转发 id=${stripNul(id)} 拉取失败]` });
        return;
      }
      nodes = getForwardNodes(data);
      if (!nodes?.length) {
        lines.push({ depth, index: 0, sender: '系统', text: `[嵌套合并转发 id=${stripNul(id)} 内容为空]` });
        return;
      }
    }

    if (depth === 1) topCount = nodes.length;

    const slice = nodes.slice(0, opts.maxNodesPerLevel);

    for (let i = 0; i < slice.length; i++) {
      const meta = extractNodeMeta(slice[i]);
      const sender = escapeMarkup(forwardSender(meta.nickname, meta.userId));
      participants.set(meta.userId ?? sender, sender);

      const rendered = renderNodeContent(meta.segments, collect);
      lines.push({
        depth,
        index: i + 1,
        sender,
        text: rendered,
      });

      // 嵌套转发只认本节点内容里的 forward 段（节点自带的 inline content 优先于网络抓取），节点文字不扫
      for (const child of collectForwardSegments(meta.segments)) {
        const childId = stripNul(child.id);
        if (visited.has(childId)) {
          // 防环
          continue;
        }
        nested.add(childId);
        await walk(childId, child.inlineNodes ?? null, depth + 1);
      }
    }
    if (slice.length < nodes.length) {
      truncatedNodes = true;
      collectInlineIds(nodes.slice(slice.length), nested);
    }
  }

  await walk(topId, topNodes, 1);

  const resolved = tasks.length ? await opts.resolveMedia(tasks) : undefined;
  const listed = [...participants.values()].slice(0, 8);
  const unlisted = participants.size - listed.length;

  // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL 是刻意选的 token 哨兵；输入文本已在渲染时剥 NUL，仅我方 token 含之
  const tokenRe = /\u0000M(\d+)\u0000/g;
  const ends: number[] = [];
  const refs: string[] = [];
  let offset = 0;
  const fullLines = lines.map(ln => {
    if (ln.depth === 1 && offset) ends.push(offset - 1);
    const rendered = ln.text.replace(tokenRe, (tok, index: string) => {
      const task = tasks[Number(index)];
      // 描述是识别模型写的字（图上写着什么就可能写出什么），与用户写的字同样转义
      const { desc, ref } = resolved?.get(tok) ?? {};
      const trimmed = desc?.trim();
      const text = trimmed && escapeMarkup(trimmed);
      if (ref) {
        refs.push(ref);
        return formatAttachmentRef({ kind: ATTACHMENT_REF_KINDS[task.kind], desc: text, ref });
      }
      const label = ATTACHMENT_LABELS[task.kind];
      return text ? `[${label}: ${text}]` : `[${label}]`;
    });
    const line = `${'  '.repeat(ln.depth - 1)}${ln.index}. ${ln.sender}: ${rendered.trim() || '[空消息]'}`;
    offset += line.length + 1;
    return line;
  });
  if (offset) ends.push(offset - 1);
  return {
    id: topId,
    count: topCount,
    participants: listed,
    ...(unlisted > 0 ? { unlisted } : {}),
    fullText: fullLines.join('\n'),
    ends,
    ...(mediaCount ? { refs: refs.length === mediaCount ? refs : [] } : {}),
    truncatedDepth,
    truncatedNodes,
    nested: [...nested],
  };
}

/** 正文截到哪里：至多 600 字（代理安全），落在一条附件引用里时截到它前面，断开的取不到东西 */
function cutAt(full: string): number {
  const end = truncateChars(full, 600).length;
  // 引用里没有换行：切点后面的行不必看
  const lines = full.slice(0, `${full}\n`.indexOf('\n', end));
  for (const { kind, ref } of parseAttachmentRefs(lines))
    for (const { index, 0: written } of lines.matchAll(buildAttachmentRefMatcher(kind, ref)))
      if (index < end && index + written.length > end) return index;
  return end;
}

/**
 * 一段展开交出的转发：给界面的事实与给模型的信封出自同一份事实，信封的写法逐字不变（存档正文因此不变）。有摘要时文字是摘要，
 * 摘要是模型写的字，与用户写的字同样转义；没有时是截到 600 字的原文（见 {@link cutAt}）。
 * 「摘要：」、没列出的人数与截断说明是给模型的字，只在信封里
 */
export function forwardedChat(expanded: ExpandedForward, summary: string | null): ForwardedChat {
  const summarized = summary?.trim();
  // 代理安全截断：信封随消息归档、进 agent 与 Laya 的请求，截在 emoji 中间留下的孤代理会让严格的 JSON 解析器或分词器拒收
  const cut = expanded.fullText.slice(0, cutAt(expanded.fullText));
  const cutOff = !summarized && cut.length < expanded.fullText.length;
  const text = summarized ? escapeMarkup(summarized) : cut;
  const facts: ForwardFacts = {
    count: expanded.count,
    participants: expanded.participants,
    ...(expanded.unlisted ? { unlisted: expanded.unlisted } : {}),
    text,
    ...(cutOff ? { cutOff: true as const } : {}),
  };
  const meta = `count=${expanded.count} participants="${participantsForModel(expanded)}"${expanded.truncatedDepth ? ' truncatedDepth' : ''}${expanded.truncatedNodes ? ' truncatedNodes' : ''}`;
  const body = summarized ? `摘要：${text}` : cutOff ? `${text}\n…（已截断，原文保留在缓存中）` : text;
  return { id: expanded.id, content: `<forward id="${expanded.id}" ${meta}>\n${body}\n</forward>`, facts };
}
