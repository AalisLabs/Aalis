// 入站附件在归档正文里留下什么：记进元数据的清单、每个附件的引用与描述

import { isWebUrl, storageRootOf } from '@aalis/api-storage';
import {
  type ArchivedAttachment,
  ATTACHMENT_REF_KINDS,
  formatAttachmentRef,
  type IncomingMessage,
  parseAttachmentRefs,
  refAddress,
} from '@aalis/schema-message';

/**
 * 能当地址的写法：网址，以及根是存储根之一的存储地址。形似存储地址而根不是存储根的与相对路径不算。交回正文引用里的写法
 */
function addressOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return isWebUrl(value) || storageRootOf(value) ? refAddress(value) : undefined;
}

/**
 * 入站附件清单带上预处理识别出的描述与识别的起止。地址取 data，内联数据和本机路径取预处理写下的 ref。
 * 附件判据把清单当作系统记下的引用，不能从可能含有群友所起文件名的描述里取地址。
 */
export function archivedAttachments(incoming: IncomingMessage): ArchivedAttachment[] {
  return (incoming.attachments ?? []).map(attachment => {
    const { kind, name, description, descriptionReused, recognition } = attachment;
    const ref = addressOf(attachment.data) ?? addressOf(attachment.ref);
    return {
      kind,
      ...(name ? { name } : {}),
      ...(ref ? { ref } : {}),
      ...(description ? { description } : {}),
      ...(descriptionReused ? { descriptionReused } : {}),
      ...(recognition ? { recognition } : {}),
    };
  });
}

/** 附件写成它的引用，desc 不给时是空着的；地址不明的没有 */
export function attachmentPointer({ kind, ref }: ArchivedAttachment, desc?: string): string | undefined {
  return ref ? formatAttachmentRef({ kind: ATTACHMENT_REF_KINDS[kind], ref, desc }) : undefined;
}

/** 附件的描述前面带上它的引用；地址不明的、描述里已有它的地址的不带 */
export function withPointer(attachment: ArchivedAttachment, text: string): string {
  const pointer = attachmentPointer(attachment);
  return !pointer || parseAttachmentRefs(text).some(r => r.ref === attachment.ref) ? text : `${pointer} ${text}`;
}

/**
 * 附件描述位，每个附件都带着它的引用：读上文的一方看得到这里有个附件，按需看、按需听找得到它。没有描述的（识别还没落定、不识别
 * 这一种、提供描述的插件不在）只写引用，识别落定之后存档补成带描述的样子；有描述的写在引用后面。attachments 是
 * {@link archivedAttachments}；地址不明的，与正文里已有它的引用的（适配器按消息段写下的）不写引用
 */
export function archivedDescriptions(
  incoming: IncomingMessage,
  attachments: readonly ArchivedAttachment[],
): IncomingMessage['_attachmentDescriptions'] {
  const descriptions = incoming._attachmentDescriptions;
  const inContent = new Set(parseAttachmentRefs(incoming.content).map(r => r.ref));
  const slots = attachments.map((attachment, i) => {
    const text = descriptions?.[i];
    if (attachment.ref && inContent.has(attachment.ref)) return text;
    return text ? withPointer(attachment, text) : attachmentPointer(attachment);
  });
  return slots.some(Boolean) ? slots : descriptions;
}
