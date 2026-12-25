// ============================================================
// cache.ts — 描述缓存：图片、视频与语音的识别结果
//
// 按内容认：同一段内容在聊天、看图工具、引用、合并转发或别的群里再出现时复用。值只存裸文字，附件引用等包装由各消费点自己加。
// 每次激活一份：登记媒体服务之前先读回快照，写入后隔一阵存一次，关掉时再存一次。
//
// 键：`<识别它的>\n[<会话附件目录>/]<内容哈希>[#<变体>]`，三种内容同一种写法。
//   - 识别它的：识图模型的条目 id、听语音的处理器名；带音轨的视频两样都写。换了的不拿别的写的。
//   - 会话附件目录：识别时用了会话语境的才有，只在本会话复用，否则会把一个群里说的话带进另一个群；清这个会话时按它删。
//   - 内容哈希：与会话附件文件名里的同一种（api-media 的 contentHashOf）。
//   - 变体：图片的非默认详略档，视频看不看音轨，语音。
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 媒体服务的 lookupDescription 是同步的，哈希要当场算，Web Crypto 只有异步接口
import { createHash, type Hash } from 'node:crypto';
import { addAbortSignal } from 'node:stream';
import { contentHashOf, inlineBase64, sessionAttachmentsUri } from '@aalis/api-media';
import { isStorageNotFound, isStorageUri, isWebUrl } from '@aalis/api-storage';
import type { Logger } from '@aalis/core';
import { createBoundedMap } from '@aalis/util-bounded-map';
import { createWriteChain } from '@aalis/util-write-chain';
import { readSourceBytes, SourceUnread } from './ffmpeg.js';
import { getMediaRuntime } from './runtime.js';

/** 按内容认，描述不会过时；长留才能让跨天复用的表情包命中缓存。 */
const LIMITS = { max: 5000, ttlMs: 30 * 24 * 60 * 60 * 1000 };
const SNAPSHOT_URI = 'data:/media/descriptions.json';
/** 攒一阵再存：高峰期不反复重写整份快照 */
const SAVE_DELAY_MS = 30_000;

/** 描述的种类（清理时按它选）：静图与动图归 image，语音的转写归 audio，视频归 video */
export const DESCRIPTION_KINDS = ['image', 'audio', 'video'] as const;
type DescriptionKind = (typeof DESCRIPTION_KINDS)[number];

/** 语音转写与视频描述的变体，与图片的详略档共用一位 */
export const AUDIO_VARIANT = 'audio';
export const VIDEO_VARIANT = 'video';
export const VIDEO_ASR_VARIANT = 'videoasr';

/** 内容之外的部分：识别它的，掺了哪个会话的语境（没掺的不给），变体 */
export interface DescriptionSlot {
  by: string;
  contextSession?: string;
  variant?: string;
}

/** 取到的一份内容：data 是下载到的字节，或就地能读的来源；file:// 地址没有 hash（没有按流读它的办法），不进缓存 */
export interface Content {
  data: string | Uint8Array;
  hash?: string;
}

const short = (hash: Hash): string => hash.digest('hex').slice(0, 16);
const digest = (bytes: Uint8Array): string => short(createHash('sha256').update(bytes));

/** 键里的会话附件目录：目录名里的 `%`、`#` 不与变体的分隔混淆 */
const homeOf = (sessionId: string): string =>
  `${sessionAttachmentsUri(sessionId)}/`.replaceAll('%', '%25').replaceAll('#', '%23');

function keyOf({ by, contextSession, variant }: DescriptionSlot, hash: string): string {
  const id = by.replaceAll('%', '%25').replaceAll('\n', '%0A');
  const home = contextSession === undefined ? '' : homeOf(contextSession);
  return `${id}\n${home}${hash}${variant ? `#${variant}` : ''}`;
}

/** 快照只读回这种形态的键：别的查不到 */
const isKey = (key: string): boolean => /^[^\n]+\n(?:attachments:\/[^/]+\/)?[0-9a-f]{16}(?:#[a-z]+)?$/.test(key);

/** 没有变体与带详略档的都是图片 */
function kindOf(key: string): DescriptionKind {
  if (key.endsWith(`#${AUDIO_VARIANT}`)) return 'audio';
  return key.endsWith(`#${VIDEO_VARIANT}`) || key.endsWith(`#${VIDEO_ASR_VARIANT}`) ? 'video' : 'image';
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class DescriptionCache {
  private readonly texts = createBoundedMap<string, string>(LIMITS);
  /** 网址 → 取到的或落了盘的内容的哈希。不进快照 */
  private readonly urls = createBoundedMap<string, string>(LIMITS);
  private readonly saves = createWriteChain({
    write: () => this.write(),
    onError: err => this.logger.warn(`描述缓存没存下，重启后要重新识别：${message(err)}`),
  });
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** 盘上那份读过了（没有的也算）。没读出来时不写，写了会把盘上还好好的那份盖掉 */
  private loaded = false;

  constructor(private readonly logger: Logger) {}

  /** 读回快照。读不出或读不懂的记一条告警、从空的开始 */
  async restore(): Promise<void> {
    try {
      await this.load();
      this.logger.info(`描述缓存已读回 ${this.texts.size} 条`);
    } catch (err) {
      this.logger.warn(`描述缓存读不出，从空的开始：${message(err)}`);
    }
  }

  /** 读盘上那份，已有的不换；读过的不再读 */
  private async load(): Promise<void> {
    if (this.loaded) return;
    let saved = '[]';
    try {
      saved = String(await getMediaRuntime().storage.readFile(SNAPSHOT_URI, 'utf8'));
    } catch (err) {
      if (!isStorageNotFound(err)) throw err;
    }
    this.loaded = true;
    for (const pair of JSON.parse(saved) as unknown[]) {
      const [key, text] = pair as unknown[];
      if (typeof key !== 'string' || !isKey(key) || typeof text !== 'string') continue;
      if (this.texts.get(key) === undefined) this.texts.set(key, text);
    }
  }

  /** 不用取就定得出的内容哈希：会话附件在文件名里，内联数据当场算，网址要取过或落过盘 */
  hashOf(source: string): string | undefined {
    const payload = inlineBase64(source);
    if (payload !== undefined) return digest(Buffer.from(payload, 'base64'));
    return contentHashOf(source) ?? this.urls.get(source);
  }

  /**
   * 网址下载下来，记下它的内容哈希；别的来源原样交回，由识别的一方就地读，定不出哈希的存储地址（工作区里的文件）按流读一遍算，不
   * 整份读进内存
   */
  async read(source: string, what: string, signal: AbortSignal): Promise<Content> {
    if (isWebUrl(source)) {
      const data = await readSourceBytes(source, what, signal);
      const hash = digest(data);
      this.urls.set(source, hash);
      return { data, hash };
    }
    const known = this.hashOf(source);
    if (known || !isStorageUri(source)) return { data: source, hash: known };
    try {
      const { stream } = await getMediaRuntime().storage.createReadStream(source);
      const hash = createHash('sha256');
      for await (const chunk of addAbortSignal(signal, stream)) hash.update(chunk);
      return { data: source, hash: short(hash) };
    } catch (err) {
      signal.throwIfAborted();
      throw new SourceUnread(what, source, err);
    }
  }

  /** 网址的内容落在了这个会话附件里：之后按网址也查得到 */
  landed(url: string, attachment: string): void {
    const hash = contentHashOf(attachment);
    if (hash && isWebUrl(url)) this.urls.set(url, hash);
  }

  lookup(slot: DescriptionSlot, hash: string): string | undefined {
    return this.texts.get(keyOf(slot, hash));
  }

  /** 只交识别出的文字：把失败的说明写进来，同一段内容三十天里都不会再识别 */
  remember(slot: DescriptionSlot, hash: string, text: string): void {
    if (!text) return;
    this.texts.set(keyOf(slot, hash), text);
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.saves.request();
    }, SAVE_DELAY_MS).unref();
  }

  /**
   * 删 kinds 的描述，按种类交回删掉的条数。给了会话的只删用了它的语境的，没用语境的跨会话共享、分不出归谁。快照没改写成时抛出：
   * 重启后删掉的还会回来。盘上那份读不出时，清一个会话的照样抛出；全部会话的整份改写掉，里面也有要清的，分不出来
   */
  async clear(
    sessionId: string | undefined,
    kinds: readonly DescriptionKind[],
  ): Promise<Record<DescriptionKind, number>> {
    const unread = await this.load().catch((err: unknown) => err);
    const home = sessionId === undefined ? '' : homeOf(sessionId);
    const removed: Record<DescriptionKind, number> = { image: 0, audio: 0, video: 0 };
    for (const [key] of this.texts.entries()) {
      const kind = kindOf(key);
      if (!kinds.includes(kind) || !key.startsWith(home, key.indexOf('\n') + 1)) continue;
      this.texts.delete(key);
      removed[kind]++;
    }
    if (unread && sessionId !== undefined) throw unread;
    this.loaded = true;
    await this.saves.flushed();
    await this.write();
    return removed;
  }

  /** 关掉时调：没存的存下 */
  async close(): Promise<void> {
    clearTimeout(this.timer);
    this.saves.request();
    await this.saves.flushed();
  }

  private async write(): Promise<void> {
    await this.load();
    await getMediaRuntime().storage.writeFile(SNAPSHOT_URI, JSON.stringify(this.texts.entries()));
  }
}
