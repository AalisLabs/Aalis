import { createBoundedMap } from '@aalis/util-bounded-map';

type DocType = 'docx' | 'xlsx' | 'pptx' | 'pdf';

interface DocSession {
  id: string;
  type: DocType;
  filename: string;
  saving?: boolean;
  /** 编辑状态，Word 的正文与元数据在保存时组装成文档 */
  doc: unknown;
}

/**
 * 管理内存中的文档会话。
 * create 返回 docId，后续操作引用该 ID，save 后释放。
 */
export class DocSessionManager {
  // 有界：max 50 + 30min 滑动 TTL（每次 require 刷新存活）。
  // 超过容量时，逐出最久未访问的文档。
  private sessions = createBoundedMap<string, DocSession>({ max: 50, ttlMs: 30 * 60 * 1000 });

  create(type: DocType, filename: string, doc: unknown): string {
    const id = `doc-${crypto.randomUUID().slice(0, 8)}`;
    this.sessions.set(id, { id, type, filename, doc });
    return id;
  }

  /** 从序列化到落盘独占文档，保存失败时释放占用，保留文档。 */
  beginSave(id: string, type: DocType) {
    const session = this.require(id, type);
    session.saving = true;
    return {
      id,
      doc: session.doc,
      filename: session.filename,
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
