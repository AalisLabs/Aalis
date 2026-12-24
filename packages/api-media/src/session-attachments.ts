// ============================================================
// session-attachments.ts — 会话附件：会话里收发与产生的图、音、视频与文件存在哪、什么格式，与经手它们的服务
//
// 布局：存储根 attachments 下每个会话一个目录 `attachments:/<会话目录>/`（目录名由 sessionDirName 从会话 id 换来），下面不再按
// 平台、场所、种类与写入方分。一份附件的文件名是「原文件名.内容哈希.扩展名」（见 SessionAttachmentsService.write），旁边一份
// 同名加 `.json` 的元信息（SessionAttachmentMeta）；每个会话目录另有一份给人看的说明（这是哪个会话的附件），它的文件名不带内容
// 哈希，与附件不会重名。引用一律写完整的存储地址。
//
// 写入、清理、说明与保留期都归会话附件服务（sessionAttachments）：写入方经它写，收到的消息的附件经它的 receive 存（这条消息
// 交接完之前清理不删）；/clear 与删会话按种类清、按天数与总量清旧的、会话改名时改写说明，都由提供者做。
// ============================================================

import { defineService } from '@aalis/core';
import type { IncomingMessage, MessageAttachment } from '@aalis/schema-message';

/** 附件的种类 */
export type AttachmentKind = MessageAttachment['kind'];

/** 会话附件所在的存储根 */
export const ATTACHMENTS_ROOT = 'attachments';

/** 文件名里的内容哈希（SHA-256 的前 16 位小写十六进制）与其后的扩展名：附件的文件名以它结尾，说明与元信息的不是 */
const CONTENT_HASHED = /\.([0-9a-f]{16})\.[^./]+$/;

/**
 * 会话 id → 会话目录名：`:`、`/`、`\`、`..` 与前导点换成 `_`。换法有损：会话 id 不能只在这几处有区别（`x:a_b` 与
 * `x:a:b` 落进同一个目录），大小写不敏感的卷上只差大小写的也落进同一个目录。空 id 抛错：工具调用上下文的 sessionId
 * 必填，空的是调用方的缺陷
 */
export function sessionDirName(sessionId: string): string {
  if (!sessionId) throw new Error('会话 id 为空，取不出会话目录');
  return sessionId
    .replace(/[:/\\]/g, '_')
    .replace(/\.\./g, '_')
    .replace(/^\.+/, '_');
}

/** 这个会话的附件目录：`attachments:/<会话目录>` */
export function sessionAttachmentsUri(sessionId: string): string {
  return `${ATTACHMENTS_ROOT}:/${sessionDirName(sessionId)}`;
}

/** 文件名是不是附件的写法（「原文件名.内容哈希.扩展名」）：说明与元信息不是 */
export function isAttachmentName(name: string): boolean {
  return CONTENT_HASHED.test(name);
}

/**
 * 会话附件的内容哈希：attachments 根里文件名带内容哈希的取出它，别的（其他根、网址、不是附件写法的文件名）没有。同样的内容
 * 在哪个会话、叫什么名字都是同一个哈希，按内容复用的一方（如图片描述）拿它做键
 */
export function contentHashOf(uri: string): string | undefined {
  if (!uri.startsWith(`${ATTACHMENTS_ROOT}:/`)) return undefined;
  return CONTENT_HASHED.exec(uri)?.[1];
}

/** 一份附件的元信息：附件旁边同名加 `.json` 的文件就是它 */
export interface SessionAttachmentMeta {
  /** 发来时带的原文件名；没有时没有 */
  name?: string;
  /** 字节数 */
  size: number;
  kind: AttachmentKind;
  /**
   * 按内容判出的格式：媒体格式名（PNG、MP3、MP4…，见 util-file-signature）、PDF、DOCX、OLE（旧版 Office 文档）或 TEXT
   * （UTF-8 文本）；都判不出时没有
   */
  format?: string;
  /** 从哪个入口来：收到它的平台名（如 onebot、webui），或写下它的插件名（如生成图片的插件） */
  from: string;
  /** 发来的人：平台上的账号；不是谁发来的（生成的、发出去的）没有 */
  sender?: string;
  /** 收到的时间（毫秒时间戳）：同一份（同一个地址）再写一次时换成这一次的 */
  receivedAt: number;
}

/** 一份会话附件：存储地址与元信息 */
export interface SessionAttachment extends SessionAttachmentMeta {
  uri: string;
}

/** 要写的一份附件 */
export interface AttachmentInput {
  kind: AttachmentKind;
  bytes: Uint8Array;
  /** 原文件名；没有时文件名按种类起（image、audio、video、file） */
  name?: string;
}

/** 附件的来历（记进元信息）：从哪个入口来、谁发来的 */
export type AttachmentOrigin = Pick<SessionAttachmentMeta, 'from' | 'sender'>;

/**
 * 一条收到的消息的附件（{@link SessionAttachmentsService.receive}）：存下起到这条消息交接完（schema-message 的 handedOver：进了
 * agent 的通道，或网关处理完没进通道）为止它们还在路上，清理与保留期都不删
 */
export interface AttachmentReceipt {
  /** 存一份，交回存储地址 */
  store(file: AttachmentInput): Promise<string>;
  /**
   * 交出这条消息之前调：会话在收到之后删过（会话管理的 generationOf 变大了）的不交出，回 false，这条不再在路上、存下的附件删掉
   * （删会话时的清理可能在存完之前就跑过）。同一个地址还有别的消息在路上或已有新一代写入的不删。其余记下这条消息、
   * 回 true，它交接完之前附件还在路上
   */
  handOver(message: IncomingMessage): Promise<boolean>;
  /** 不交了：附件不再在路上，留给之后的清理 */
  dropped(): void;
}

/** 会话附件服务：写入方经它写，读与列出经它取元信息。地址都是 `attachments:/<会话目录>/<文件名>` */
export interface SessionAttachmentsService {
  /**
   * 写一份进这个会话的附件目录，交回存储地址。文件名是「原文件名.内容哈希.扩展名」：原文件名去掉扩展名与路径、换掉控制字符与
   * 文件名里不能有的字符、过长的截断，没有时用种类名；内容哈希是 SHA-256 的前 16 位小写十六进制；扩展名按内容判出（认得出的
   * 媒体格式、PDF、DOCX），判不出时取原文件名的，再没有是 bin。同一会话里名字与内容都相同的是同一份，再写一次改写它的元信息。
   * 写进这个会话的目录时说明不是最新的（目录刚建出、会话的标题或场所改过名）一并写说明。
   * 会话已永久删除（会话管理的 isRetired）时拒绝写入。写入期间会话被删除时，撤销这份写入并报错
   */
  write(sessionId: string, file: AttachmentInput, origin: AttachmentOrigin): Promise<string>;
  /** 收到一条这个会话的消息：它的附件经交回的 {@link AttachmentReceipt} 存，来历按 origin 记 */
  receive(sessionId: string, origin: AttachmentOrigin): AttachmentReceipt;
  /** 这个会话的附件，收到得晚的在前；没有时是空列表。不含元信息与说明 */
  list(sessionId: string): Promise<SessionAttachment[]>;
  /** 一份附件的元信息。地址不是会话附件、元信息缺失或不合规时没有。文件被移走后仍可取到留下的元信息 */
  get(uri: string): Promise<SessionAttachment | undefined>;
  /** 删一份附件和它的元信息，返回是否删到附件。目录为空或仅剩说明、附件配套元信息时一并删除 */
  remove(uri: string): Promise<boolean>;
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const sessionAttachments = defineService<SessionAttachmentsService>('session-attachments');
