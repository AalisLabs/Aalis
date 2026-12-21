import { createBoundedMap } from '@aalis/util-bounded-map';

type DocType = 'docx' | 'xlsx' | 'pptx' | 'pdf';

interface DocSession {
  type: DocType;
  /** 省略 filename 时存到哪：建文档时解析出的绝对路径 */
  path: string;
  saving?: boolean;
  /** 编辑状态，Word 的正文与元数据在保存时组装成文档 */
  doc: unknown;
  /** 插进去的图片合计多少字节 */
  imageBytes: number;
}

/**
 * Word 与幻灯片里插的图片，打开的文档合计最多多少字节：与本机来源单张图的上限相同。图片随文档留在内存里，会话是全局的，
 * 单张有上限、份数有上限，合计不设上限时几十次插图就能占满宿主的堆
 */
const MAX_IMAGE_BYTES = 100 * 1024 * 1024;

/**
 * 管理内存中的文档会话。
 * create 返回 docId，后续操作引用该 ID，save 后释放。合计的上限按还开着的会话算：关闭、过期、被逐出的会话不在表里，
 * 它占的随之不算
 */
export class DocSessionManager {
  // 有界：max 50 + 30min 滑动 TTL（每次 require 刷新存活）。
  // 超过容量时，逐出最久未访问的文档。
  private sessions = createBoundedMap<string, DocSession>({ max: 50, ttlMs: 30 * 60 * 1000 });

  create(type: DocType, path: string, doc: unknown): string {
    const id = `doc-${crypto.randomUUID().slice(0, 8)}`;
    this.sessions.set(id, { type, path, doc, imageBytes: 0 });
    return id;
  }

  /** 开着的 type 类文档的编辑状态 */
  docs(type: DocType): unknown[] {
    return this.sessions
      .values()
      .filter(session => session.type === type)
      .map(session => session.doc);
  }

  /**
   * 往文档里插一张 bytes 字节的图片之前记下它，交回文档的编辑状态；开着的文档合计会超过上限时抛错，不记，调用方不插
   */
  addImage(id: string, type: DocType, bytes: number): unknown {
    const session = this.require(id, type);
    const total = this.sessions.values().reduce((sum, open) => sum + open.imageBytes, bytes);
    if (total > MAX_IMAGE_BYTES) {
      throw new Error(
        `打开的文档里插的图片合计会超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MiB，没有插入；请先保存一些文档（保存后释放）再插`,
      );
    }
    session.imageBytes += bytes;
    return session.doc;
  }

  /** 从序列化到落盘独占文档，保存失败时释放占用，保留文档。 */
  beginSave(id: string, type: DocType) {
    const session = this.require(id, type);
    session.saving = true;
    return {
      doc: session.doc,
      path: session.path,
      assertCurrent: () => {
        if (this.sessions.get(id) !== session) throw new Error('文档不存在或已过期');
      },
      [Symbol.dispose]() {
        session.saving = false;
      },
    };
  }

  remove(id: string): void {
    this.sessions.delete(id);
  }

  /** 清空所有会话（插件卸载/热重载时由 onDispose 调用）。 */
  clear(): void {
    this.sessions.clear();
  }

  /** 获取会话或抛出错误（简化工具代码） */
  require(id: string, expectedType?: DocType): DocSession {
    const session = this.sessions.get(id);
    if (!session)
      throw new Error(`文档不存在或已过期（30 分钟未操作或超过 50 份时释放最久未访问的文档）；请重新 create: ${id}`);
    if (expectedType && session.type !== expectedType) {
      throw new Error(`文档类型不匹配: 期望 ${expectedType}，实际 ${session.type}`);
    }
    if (session.saving) throw new Error('文档正在保存，不能编辑或重复保存');
    return session;
  }
}
