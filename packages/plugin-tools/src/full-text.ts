// ════════════════════════════════════════════════════════════
// 工具调用的全文存进记忆服务的元数据：一个会话一个命名空间，一次调用一份（输出，后面接着工具的结果），按 64 Ki 字切块。
// 存与删都经这里排成一队；什么时候存、取哪一段由后台任务登记定（background.ts）。
// ════════════════════════════════════════════════════════════

import type { MemoryService } from '@aalis/api-memory';
import type { Logger, ServiceSelection } from '@aalis/core';

const NAMESPACE = 'tool-output:';
/**
 * 第 i 块管第 i × PIECE 个字起的 PIECE 个字。正好切在一个表情中间的，这一块多存一个字、把表情存全：有的库存不了半个表情，
 * 后一块开头的那半个拼的时候不要
 */
const PIECE = 64 * 1024;
/** 一份最多留最近这么多块（8 Mi 字），更早的丢掉 */
const PIECES = 128;

/** 一份全文：留着第 start 到第 total 个字，工具的结果从第 resultAt 个字起（还没有结果的没有） */
export interface Head {
  start: number;
  total: number;
  resultAt?: number;
}

/** 一份要存的全文：还没存的攒在 pending 里，从第 at 个字起，at 是整块的开头 */
export class KeptText {
  total = 0;
  resultAt?: number;
  pending = '';
  at = 0;
  /** 库里留着的：从第 stored 个字到第 saved 个字 */
  stored = 0;
  saved = 0;
  warned = false;

  append(chunk: string): void {
    this.pending += chunk;
    this.total += chunk.length;
    // 超出两倍上限才收回，免得每次写都复制整份
    if (this.pending.length > 2 * PIECES * PIECE) this.keepLast(PIECES);
  }

  /** 攒着的只留最近几块 */
  keepLast(pieces: number): void {
    this.dropTo(this.at + (Math.ceil(this.pending.length / PIECE) - pieces) * PIECE);
  }

  /** 第 at 个字之前的不再攒着 */
  dropTo(at: number): void {
    if (at <= this.at) return;
    // slice 交回的那一段引着原来的整份，存过的几兆字要等它也没了才收回：另拷一份
    this.pending = Buffer.from(this.pending.slice(at - this.at), 'utf16le').toString('utf16le');
    this.at = at;
  }
}

/** key 是 callId：它自己那一条记 {@link Head}，第 i 块在 `<callId>/<i>` */
export class FullTexts {
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly memory: Pick<ServiceSelection<MemoryService>, 'present' | 'use'>,
    private readonly logger: Logger,
  ) {}

  get available(): boolean {
    return this.memory.present;
  }

  /** 存下还没存的，交回存下没有；写不进去的留着，下一次一并存，每份只告警一次 */
  save(sessionId: string, callId: string, text: KeptText): Promise<boolean> {
    return this.enqueue(async () => {
      if (text.saved === text.total) return text.total > 0;
      if (this.closed) return false;
      if (!this.memory.present) {
        // 存不了的只在内存里留最近两块
        text.keepLast(2);
        return false;
      }
      const namespace = NAMESPACE + sessionId;
      text.keepLast(PIECES);
      const { at, pending, total, resultAt } = text;
      // 与库里留着的接不上的（隔着没存就放掉的），库里的不要了
      const start = at >= text.saved ? at : Math.max(text.stored, (Math.ceil(total / PIECE) - PIECES) * PIECE);
      const put = (key: string, data: Record<string, unknown>) => ({ op: 'put' as const, namespace, key, data });
      const pieces = [];
      for (let i = 0; i < pending.length; i += PIECE) {
        const end = i + PIECE;
        const split = (pending.codePointAt(end - 1) ?? 0) > 0xffff;
        pieces.push(put(`${callId}/${(at + i) / PIECE}`, { text: pending.slice(i, split ? end + 1 : end) }));
      }
      const gone = [];
      for (let i = text.stored; i < Math.min(start, text.saved); i += PIECE) {
        gone.push({ op: 'del' as const, namespace, key: `${callId}/${i / PIECE}` });
      }
      try {
        await this.memory.use.commitMetadata([...pieces, put(callId, { start, total, resultAt }), ...gone]);
      } catch (err) {
        if (!text.warned) this.logger.warn(`会话 ${sessionId} 里一次工具调用的全文没存下，之后有机会再存:`, err);
        text.warned = true;
        return false;
      }
      // 最后一块没写满，留着与后面的一起重写
      text.dropTo(at + (Math.ceil(pending.length / PIECE) - 1) * PIECE);
      text.stored = start;
      text.saved = total;
      return true;
    });
  }

  async head(sessionId: string, callId: string): Promise<Head | undefined> {
    if (!this.memory.present) return undefined;
    return (await this.memory.use.getMetadata(NAMESPACE + sessionId, callId)) as Head | undefined;
  }

  /** 存着的第 from 个字起至多 chars 个字 */
  async read(sessionId: string, callId: string, from: number, chars: number): Promise<string> {
    const first = Math.floor(from / PIECE);
    const skip = from % PIECE;
    let text = '';
    for (let i = first; text.length < skip + chars; i++) {
      const piece = await this.memory.use.getMetadata(NAMESPACE + sessionId, `${callId}/${i}`);
      if (!piece) break;
      text += (piece.text as string).slice(text.length - (i - first) * PIECE);
    }
    return text.slice(skip, skip + chars);
  }

  /** 删掉一次调用的，不给 callId 时删这个会话的，都不给时删全部 */
  remove(sessionId?: string, callId?: string): Promise<void> {
    return this.enqueue(async () => {
      if (!this.memory.present) return;
      const memory = this.memory.use;
      const namespaces =
        sessionId === undefined
          ? (await memory.listMetadataNamespaces()).filter(name => name.startsWith(NAMESPACE))
          : [NAMESPACE + sessionId];
      for (const namespace of namespaces) {
        const keys = await memory.listMetadataKeys(namespace);
        const gone = callId === undefined ? keys : keys.filter(key => key === callId || key.startsWith(`${callId}/`));
        await memory.commitMetadata(gone.map(key => ({ op: 'del', namespace, key })));
      }
    });
  }

  /** 等排着的都做完，此后不再存：处理函数这之后才返回的，不写进重载之后那一份管着的库 */
  async close(): Promise<void> {
    await this.queue;
    this.closed = true;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const done = this.queue.then(work);
    this.queue = done.catch(() => {});
    return done;
  }
}
