// ============================================================
// attachment-ref.ts — 跨插件统一的「附件引用」字符串契约
//
// Aalis 在多个地方需要把附件（图片 / 音频 / 视频 / 文件）以可读、可解析的
// 形式放回 LLM 上下文里。依赖 `[图片: desc | ref:xxx]` 这种格式的调用点：
//   - 平台适配器入站构造附件占位
//   - 消息存档把发出的附件记进会话历史（outboundMediaMessage）
//   - 媒体识别在到达时写入描述，以及按 ref 匹配并重写历史描述（另有一处本地正则提取 ref）
// 任何一处格式漂移都会让其它调用点的解析悄悄断链。
//
// 本模块提供单一格式来源 + 类型安全的 kind 枚举：
//   formatAttachmentRef({ kind: AttachmentRefKind.Image, desc: '一只猫', ref: 'data/x.png' })
//     === '[图片: 一只猫 | ref:data/x.png]'
//   formatAttachmentRef({ kind: AttachmentRefKind.Image, ref: 'data/x.png' })
//     === '[图片 | ref:data/x.png]'
//   parseAttachmentRefs(text)
//     === [{ kind: '图片', desc?: string, ref: string }, ...]
//
// 设计约束：
//   - parser 不消耗 desc 中的转义，故 desc 不得含分隔符 `|` / `]` / 换行；
//     这由 formatAttachmentRef 在写入时净化（全角替换 + 单行化）保证，
//     调用方无需自己处理。
// ============================================================

import type { MessageAttachment } from './index.js';

/** 附件 kind 显示名（中文，用作占位符前缀）。新增 kind 在此处加常量即可。 */
export const AttachmentRefKind = {
  Image: '图片',
  Audio: '音频',
  Video: '视频',
  File: '文件',
} as const;

export type AttachmentRefKind = (typeof AttachmentRefKind)[keyof typeof AttachmentRefKind];

/** 附件的种类（{@link MessageAttachment} 的 kind）→ 引用里写的种类。写引用与按种类认引用的各方都查这一份 */
export const ATTACHMENT_REF_KINDS: Readonly<Record<MessageAttachment['kind'], AttachmentRefKind>> = {
  image: AttachmentRefKind.Image,
  audio: AttachmentRefKind.Audio,
  video: AttachmentRefKind.Video,
  file: AttachmentRefKind.File,
};

export interface AttachmentRef {
  kind: AttachmentRefKind;
  /** 可选语义描述（视觉概要 / 文件备注 / 音频转写片段等） */
  desc?: string;
  /** 引用：本地路径 / file:// / http(s) URL；调用方决定如何解析 */
  ref: string;
}

/**
 * 地址在引用里的写法：引用以 `]` 结束，网址里的 `]` 写成 `%5D`，照样取得到；存储地址没有这种转义，原样。拿别处来的地址与
 * {@link parseAttachmentRefs} 解出的比之前，先换成它
 */
export function refAddress(address: string): string {
  return /^https?:/i.test(address) ? address.replaceAll(']', '%5D') : address;
}

/**
 * 把 ref 描述对象格式化为统一占位符字符串。
 *
 *   { kind: '图片', desc: 'x', ref: 'p' }  →  '[图片: x | ref:p]'
 *   { kind: '图片',          ref: 'p' }    →  '[图片 | ref:p]'
 *
 * desc 为空字符串视同未提供。
 *
 * desc 会被净化：换行折成空格、`|` → `丨`、`]` → `］`。parseAttachmentRefs 的 desc
 * 字符类排除这三者，不净化则整条占位符再也解析不到——视觉模型输出带表格或多行时，
 * 历史引用解析会静默落空。地址按 {@link refAddress} 写。
 */
export function formatAttachmentRef(r: AttachmentRef): string {
  const desc = (r.desc ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\|/g, '丨')
    .replace(/\]/g, '］')
    .trim();
  const ref = refAddress(r.ref);
  return desc ? `[${r.kind}: ${desc} | ref:${ref}]` : `[${r.kind} | ref:${ref}]`;
}

const escapeLiteral = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 内部：把所有 kind 拼成 alternation `图片|音频|视频|文件`
const KIND_ALTERNATION = Object.values(AttachmentRefKind).map(escapeLiteral).join('|');

/**
 * 在文本中扫描所有形如 `[<kind>(: <desc>)? | ref:<ref>]` 的占位符。
 * `<ref>` 内不允许出现 `]` 或换行。网址里的 `]` 由 formatAttachmentRef 转义（{@link refAddress}，解出的也是转义后的写法），
 * 其余是**调用方的责任**：带 `]` 的存储地址会让本函数在第一个 `]` 处截断（拿到半截 ref），带换行的会让本函数整条匹配不到。
 */
export function parseAttachmentRefs(text: string): AttachmentRef[] {
  const re = new RegExp(`\\[(${KIND_ALTERNATION})(?:: ([^\\]\\n|]+?))? \\| ref:([^\\]\\n]+?)\\]`, 'g');
  const out: AttachmentRef[] = [];
  for (const m of text.matchAll(re)) {
    const kind = m[1] as AttachmentRefKind;
    const desc = m[2]?.trim();
    const ref = m[3].trim();
    out.push(desc ? { kind, desc, ref } : { kind, ref });
  }
  return out;
}

/**
 * 构造一个用于在文本中匹配「指定 kind + 指定 ref」的全部已存在占位符的正则；ref 写原来的地址或引用里的写法都行。
 * 主要给改写图片描述的工具用，让它不必重新硬编码格式。
 */
export function buildAttachmentRefMatcher(kind: AttachmentRefKind, ref: string): RegExp {
  // desc 字符类与 parseAttachmentRefs 相同：排除 `|`、`]` 与换行（formatAttachmentRef 写入时已净化）。
  return new RegExp(`\\[${escapeLiteral(kind)}(?:: [^\\]\\n|]*?)? \\| ref:${escapeLiteral(refAddress(ref))}\\]`, 'g');
}
