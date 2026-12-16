// ============================================================
// attachments.ts — 把 OutgoingMessage.attachments 转为 OneBot 的消息段与上传文件
//
// OneBot v11 image.file 字段支持三种 scheme：
//   - http(s)://...        OneBot 守护进程自行拉取
//   - file:///abs/path     OneBot 守护进程从本地文件系统读取
//   - base64://<b64>       数据内嵌在消息里随 WS 隧道发送（适合 Docker 部署）
//
// 由于 NapCat / go-cqhttp 经常跑在 Docker / 远端机器，file:// 不一定可达。
// 默认策略：把 storage URI / data:/http 都转成 base64:// 让数据走 WS 隧道，
// 最稳。超过 MAX_INLINE_BYTES 的 storage 文件经 upload_file_stream 分块交给实现端，消息段与上传用它交回的路径；实现端不认这个
// 动作时回退到 file:// + warn（见 streamToImplementation）。超过的网址拒发，不交给 daemon 去下载（它再下载一次不经 SSRF 判定）。
//
// image、audio、video 按文件头分流（格式签名见 @aalis/util-file-signature）：NapCat 能内联的格式走消息段；
// 认得出、但不能内联的媒体（如 BMP、HEIC 图片，MKV、AVI 视频）改经文件上传；不是媒体的拒发：不核对的话任意文件（如含
// 密钥的配置）能冒充媒体发出。超过内联上限的
// storage 文件分块交给实现端、退回 file://<宿主路径> 之前同样核对（daemon 与 Aalis 共享文件系统时它读得到）。原样透传的
// file:// 与裸路径不经 storage、也不核对。
// file 附件与改走上传的媒体不走消息段，经群文件、私聊文件上传，收 base64:// 与分块上传交回的路径，不收透传的宿主路径
// （见 materializeAttachments）。
//
// 她回复正文里的媒体标记只发网址的，同样经网络服务下载后内联（inlineMarkupMedia），不交给 daemon 去下载；其余地址的去掉。
// 一条回复里的媒体（正文的媒体段与 plugin-image-sender 把存储地址的标记转成的附件）合计有上限（capReplyMedia）。
// 下载接调用方给的中止信号（本插件这次激活的）：停用、停机时随之停下，不等 30 秒的时限。
// ============================================================

import { Buffer } from 'node:buffer';
// biome-ignore lint/style/noRestrictedImports: 分块上传的附件的 sha256 要按块算：Web Crypto 的 digest 只收整块数据，大文件不能整份读进内存
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { inlineBase64 } from '@aalis/api-media';
import type { Network } from '@aalis/api-network';
import { isStorageUri, isWebUrl, type StorageService } from '@aalis/api-storage';
import type { Logger } from '@aalis/core';
import { TextError, textOf } from '@aalis/schema-i18n';
import type { MessageAttachment } from '@aalis/schema-message';
import { detectMediaFormat, FILE_HEAD_BYTES, type MediaKind } from '@aalis/util-file-signature';
import { readBodyCapped } from './attachment-cache.js';
import { createConcurrencyLimited } from './forward-expand.js';
import { t } from './texts.js';
import type { OutgoingPiece, ParsedSegment } from './types.js';

/** base64 内联上限（10 MiB）。超过的 storage 文件分块上传（实现端不认时降级为 file:// 并记 warn），超过的网址拒发。 */
export const MAX_INLINE_BYTES = 10 * 1024 * 1024;
/** 分块上传每块的原始字节数：base64 之后约 5.3 MiB，在实现端的单帧上限之内 */
const STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
/** 她一条回复里最多发几个媒体（正文的媒体段与附件合计）：多出的不读、不下载，去掉 */
const MAX_MARKUP_MEDIA = 10;
/** 一条出站消息里的媒体同时最多读或下载几个：附件落盘前的读取与她回复里媒体段的下载各用一个，两段先后进行、不重叠 */
export const MEDIA_FETCH_CONCURRENCY = 4;

/**
 * NapCat 能以消息段内联的格式（格式名取自 @aalis/util-file-signature）；语音的 M4A 与视频的 MP4、MOV 同为
 * ftyp 容器。认得出、但不在这里的媒体，以及与附件 kind 不符的媒体，改经文件上传。
 */
const INLINE_FORMATS: Record<MediaKind, ReadonlySet<string>> = {
  image: new Set(['PNG', 'JPEG', 'GIF', 'WebP']),
  audio: new Set(['MP3', 'WAV', 'OGG', 'FLAC', 'AMR', 'SILK', 'M4A']),
  video: new Set(['MP4', 'MOV', 'WebM']),
};

/**
 * 媒介附件按文件头分流：能内联的返回 undefined（走消息段），认得出但不能内联的返回上传用的扩展名，
 * 都不是就抛错拒发。file 附件不经这里（群文件本来就收任意类型）。
 */
function routeByHead(kind: MediaKind, head: Uint8Array): string | undefined {
  const media = detectMediaFormat(head);
  if (!media) throw new TextError(t('notMedia', { kind }));
  if (media.kind === kind && INLINE_FORMATS[kind].has(media.format)) return undefined;
  return media.format.toLowerCase();
}

/**
 * 按字节区间 [start, end) 读 storage 文件的一段，不整份读进内存。读不出就抛错拒发：按区间读的是超过内联上限的文件，能分块
 * 上传、能退回宿主路径的是本机存储，本机存储都支持区间读取
 */
async function readRange(storage: StorageService, uri: string, start: number, end: number): Promise<Buffer> {
  const range = await storage.readFileRange?.(uri, start, end);
  if (!range) throw new TextError(t('unreadable'));
  return range;
}

/**
 * 这条消息所在连接上的分块上传（upload_file_stream），由 index.ts 给：实现端回「不支持」时那条连接记下，unsupported 随之为真
 */
export interface StreamUpload {
  /** 实现端在这条连接上回过不认 upload_file_stream */
  unsupported(): boolean;
  /** 发一个请求，交回回执的数据；失败抛错 */
  send(params: Record<string, unknown>): Promise<unknown>;
}

/**
 * 把超过内联上限的 storage 文件分块交给实现端，交回它存下的路径（消息段与上传的 file 用它）；实现端不认 upload_file_stream
 * （这一次第一块回了不支持，或这条连接上早先回过，后者不读文件）时交回 undefined，由调用方退回原来的做法。按区间逐块读、不整份
 * 读进内存：第一块要带 sha256，先读一遍算出它，再逐块读、base64 后交出，每块 STREAM_CHUNK_BYTES。每个附件一个新的流 id；
 * 第一块另带总块数、大小、sha256 与文件名（存储地址的最后一段），块都交完再发收尾请求，回执里的 file_path 是实现端存下的路径。
 * 中途出错（实现端回失败、没等到回执、连接断开、读不出、本插件停下）抛错，这个附件发不出；不重试、不丢流（不发 reset），
 * 没收齐的流实现端过一阵自己丢掉
 */
async function streamToImplementation(
  storage: StorageService,
  uri: string,
  size: number,
  upload: StreamUpload,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (upload.unsupported()) return undefined;
  try {
    const total = Math.ceil(size / STREAM_CHUNK_BYTES);
    const chunk = (i: number) => {
      signal.throwIfAborted();
      return readRange(storage, uri, i * STREAM_CHUNK_BYTES, Math.min(size, (i + 1) * STREAM_CHUNK_BYTES));
    };
    const hash = createHash('sha256');
    for (let i = 0; i < total; i++) hash.update(await chunk(i));
    const first = {
      total_chunks: total,
      file_size: size,
      expected_sha256: hash.digest('hex'),
      filename: uri.slice(uri.lastIndexOf('/') + 1),
    };
    const streamId = crypto.randomUUID();
    for (let i = 0; i < total; i++) {
      const params = { stream_id: streamId, chunk_data: (await chunk(i)).toString('base64'), chunk_index: i };
      try {
        await upload.send(i === 0 ? { ...params, ...first } : params);
      } catch (err) {
        if (i === 0 && upload.unsupported()) return undefined;
        throw err;
      }
    }
    const done = (await upload.send({ stream_id: streamId, is_complete: true })) as { file_path?: unknown } | null;
    if (typeof done?.file_path !== 'string' || done.file_path === '') throw new TextError(t('noFilePath'));
    return done.file_path;
  } catch (err) {
    throw new TextError(t('streamFailed', { error: textOf(err) }));
  }
}

/**
 * 物化结果：`file` 是消息段或上传接口的 file 字段；`uploadExt` 有值时这个媒介附件改经文件上传，值是扩展名。
 * 原样透传的 file:// 不读内容，没有这个字段。
 */
interface OneBotFile {
  file: string;
  uploadExt?: string;
}

/** 网址附件在缓存和发送前只取一次，体积上限由发送规则决定。 */
export async function downloadForInline(
  data: string,
  network: Pick<Network, 'fetchUntrusted'>,
  signal: AbortSignal,
  logger: Logger,
) {
  logger.debug(`OneBot 下载远程附件: ${data.slice(0, 120)}`);
  // 与入站缓存同一上限：慢源不能把发送这条消息的回合阻塞几分钟。
  const res = await network.fetchUntrusted(data, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`download failed (${res.status}): ${data}`);
  }
  // 流式限额读取：不先全量 arrayBuffer 再判大小（避免无 Content-Length 时耗尽内存，与入站对称）。
  const capped = await readBodyCapped(res, MAX_INLINE_BYTES);
  if (!capped) throw new TextError(t('tooLargeToInline'));
  return capped;
}

/**
 * 把附件物化为 OneBot 消息段 `file` 字段或上传接口可接受的字符串，媒介附件同时按文件头分流。upload 是超过内联上限的 storage
 * 文件分块交给实现端的通道：只有附件（materializeAttachments）给，她回复里的网址（inlineMarkupMedia）用不到
 */
async function attachmentToOneBotFile(
  att: MessageAttachment,
  storage: StorageService,
  network: Pick<Network, 'fetchUntrusted'>,
  signal: AbortSignal,
  logger: Logger,
  upload?: StreamUpload,
): Promise<OneBotFile> {
  const data = att.data;
  if (!data) throw new Error('attachment.data is empty');
  /** 字节已在手：媒介附件先分流（不是媒体就在这里拒发），再包成 base64:// */
  const fromBytes = (buf: Buffer): OneBotFile => ({
    uploadExt: att.kind === 'file' ? undefined : routeByHead(att.kind, buf),
    file: `base64://${buf.toString('base64')}`,
  });

  // data:image/...;base64,xxx → base64://xxx
  // 注意：data[5] === '/' 时是 storage URI（data:/images/...），不是 data URI
  if (/^data:/i.test(data) && data[5] !== '/') {
    const payload = inlineBase64(data);
    if (!payload) throw new Error('invalid data URI');
    const buf = Buffer.from(payload, 'base64');
    if (buf.byteLength > MAX_INLINE_BYTES) {
      logger.warn(`OneBot 附件超过 ${MAX_INLINE_BYTES} bytes，无法 base64 内联，已跳过`);
      throw new Error('attachment too large for base64 inline');
    }
    return fromBytes(buf);
  }

  // http(s):// → 下载后 base64 内联
  if (isWebUrl(data)) {
    return fromBytes(await downloadForInline(data, network, signal, logger));
  }

  // storage URI（如 data:/images/xxx）→ storage.readFile → base64
  if (isStorageUri(data)) {
    // 读前先量：视频也走这里，超限的不整份读进内存
    const { size } = await storage.stat(data);
    if (size > MAX_INLINE_BYTES) {
      // 交给实现端、交宿主路径之前同样按文件头分流：任意可读文件不能借「超过上限」冒充媒体发出
      const uploadExt =
        att.kind === 'file' ? undefined : routeByHead(att.kind, await readRange(storage, data, 0, FILE_HEAD_BYTES));
      const streamed = upload && (await streamToImplementation(storage, data, size, upload, signal));
      if (streamed !== undefined) return { file: streamed, uploadExt };
      // 实现端不认分块上传：上传收不了宿主路径（实现端在容器里时读不到），能内联的媒体退回宿主路径
      if (att.kind === 'file' || uploadExt !== undefined) {
        throw new TextError(t('tooLargeToUpload', { size }));
      }
      logger.warn(
        `OneBot storage 附件 ${size}B 超过内联上限、实现端不认分块上传，改交 file:// 宿主路径（实现端与 Aalis 不共享文件系统时读不到）`,
      );
      try {
        const local = await storage.resolveLocalPath?.(data, 'read');
        if (local) return { file: pathToFileURL(local).href };
      } catch {
        /* fall through */
      }
      throw new Error('attachment too large and not resolvable to local path');
    }
    const raw = (await storage.readFile(data)) as Uint8Array;
    return fromBytes(Buffer.from(raw));
  }

  // file:// 或裸路径：直接交给 daemon 处理（依赖 daemon 与文件系统共享）。上传不收：实现端在容器里时读不到
  if (att.kind === 'file') throw new TextError(t('uploadNoHostPath'));
  if (data.startsWith('file://')) {
    return { file: data };
  }
  // 兜底：当作本地绝对路径，包成 file://
  return { file: pathToFileURL(data).href };
}

/** 日志里对各类附件的称呼 */
const LABELS: Record<MessageAttachment['kind'], string> = { image: '图片', audio: '语音', video: '视频', file: '文件' };

/** 出站附件的物化结果 */
interface OneBotOutgoingAttachments {
  /**
   * 能走消息段的媒介附件物化出的段（地址是 `base64://…`，超过内联上限的 storage 文件是分块上传交回的路径，实现端不认分块上传
   * 时是宿主路径），不拼成标记再解析：附件自带的地址原样留在一个段里，拆不出别的段
   */
  segments: ParsedSegment[];
  /** segments 对应的成功物化附件；只有平台发送成功后才可归档。 */
  inlineAttachments: MessageAttachment[];
  /** 文字与消息段发出之后逐个上传的文件：file 附件与改走上传的媒体 */
  uploads: Array<{ file: string; name: string; attachment: MessageAttachment }>;
  /** 没发出去的附件各自的原因（已记 warn），调用方据此留投递失败记录 */
  errors: unknown[];
}

/**
 * 把出站附件分成消息段与上传文件：
 * - image / audio / video：按文件头分流。能内联的物化为 base64://（走 WS 隧道，Docker 部署最稳）的消息段，超过内联
 *   上限的 storage 文件经 upload 分块交给实现端、段用它交回的路径（实现端不认时退回 file:// 宿主路径，daemon 读不到时发不出），
 *   超过内联上限的网址拒发；认得出但不能内联的改经文件上传；不是媒体的拒发
 * - file 与改走上传的媒体经群文件、私聊文件上传，内容是 `base64://` 或分块上传交回的路径：实现端不认分块上传时超过内联上限
 *   的拒发，透传的 `file://` 路径容器里的实现端读不到，一律拒发。`name` 是群文件里显示的文件名，
 *   去掉路径分隔符；缺省时 file 附件叫 `file`，改走上传的媒体按类型与格式命名（如 `image.bmp`）
 * - 没发出去的附件 warn 后跳过，原因收进 `errors`
 */
export async function materializeAttachments(
  attachments: MessageAttachment[],
  storage: StorageService,
  network: Pick<Network, 'fetchUntrusted'>,
  upload: StreamUpload,
  signal: AbortSignal,
  logger: Logger,
): Promise<OneBotOutgoingAttachments> {
  const segments: ParsedSegment[] = [];
  const inlineAttachments: MessageAttachment[] = [];
  const uploads: OneBotOutgoingAttachments['uploads'] = [];
  const errors: unknown[] = [];
  for (const att of attachments) {
    try {
      const { file, uploadExt } = await attachmentToOneBotFile(att, storage, network, signal, logger, upload);
      if (att.kind !== 'file' && uploadExt === undefined) {
        segments.push({ type: att.kind, data: { url: file } });
        inlineAttachments.push(att);
        continue;
      }
      const name = (att.name ?? '').replace(/[/\\]/g, '');
      uploads.push({ file, name: name || (uploadExt ? `${att.kind}.${uploadExt}` : 'file'), attachment: att });
    } catch (err) {
      logger.warn(`OneBot ${LABELS[att.kind]}附件未发出: ${err instanceof Error ? err.message : err}`);
      errors.push(err);
    }
  }
  return { segments, inlineAttachments, uploads, errors };
}

/**
 * 一条回复（带 markup 的出站，即她的回复）里的媒体合计最多 MAX_MARKUP_MEDIA 个：正文里的媒体段与附件里的媒体一起数——附件是
 * plugin-image-sender 把存储地址的标记从正文摘出来转成的，与网址的标记同是她写在回复里的媒体，只数网址的话存储地址的条数与读取
 * 都不受限。按发出的先后数（正文在前，附件接在后面），多出的不读、不下载，去掉，原因一条（已记 warn）。去掉后没有段的那一条
 * 由 inlineMarkupMedia 交 undefined、不发
 */
export function capReplyMedia(
  pieces: OutgoingPiece[],
  attachments: MessageAttachment[],
  logger: Logger,
): { pieces: OutgoingPiece[]; attachments: MessageAttachment[]; error?: TextError } {
  let media = 0;
  const keep = (kind: string) =>
    !(kind === 'image' || kind === 'audio' || kind === 'video') || ++media <= MAX_MARKUP_MEDIA;
  const kept = {
    pieces: pieces.map(({ text, segments }) => ({ text, segments: segments.filter(segment => keep(segment.type)) })),
    attachments: attachments.filter(att => keep(att.kind)),
  };
  if (media <= MAX_MARKUP_MEDIA) return kept;
  const error = new TextError(t('tooManyMedia', { max: MAX_MARKUP_MEDIA, count: media - MAX_MARKUP_MEDIA }));
  logger.warn(`OneBot 回复里的媒体未全部发出: ${error.message}`);
  return { ...kept, error };
}

/**
 * 她回复正文（OutgoingMessage.markup）里的媒体段只发网址的：实现端自己去下载不经 SSRF 判定，这里与附件同一条路，经网络服务
 * 下载、按文件头核对后改成 base64:// 内联。条数的上限在这之前由 capReplyMedia 去掉；下载同时最多 MEDIA_FETCH_CONCURRENCY
 * 个，按段的先后排队。地址不是网址的（file://、本机路径、存储地址、data URI、正文里写的 base64:// 等）不交给实现端，与解析
 * 不了、下载不了、超过内联上限、不是能内联的媒体的段一样去掉，原因收进 errors（已记 warn）；存储里的媒体由 plugin-image-sender
 * 在派发前转成附件。在解析出的段上改、不回头改正文：从正文里删掉标记再解析，两边的文字会拼出
 * 新的标记。
 *
 * 各条按原顺序各交一个 Promise，下载在调用时就排进队：调用方逐条等、等到一条发一条，前面的文字不等后面的下载。去掉后没有段的
 * 那一条为 undefined，不发。errors 在各条都落定之后交出
 */
export function inlineMarkupMedia(
  pieces: OutgoingPiece[],
  storage: StorageService,
  network: Pick<Network, 'fetchUntrusted'>,
  signal: AbortSignal,
  logger: Logger,
): { pieces: Promise<OutgoingPiece | undefined>[]; errors: Promise<unknown[]> } {
  const errors: unknown[] = [];
  const download = createConcurrencyLimited(
    (att: MessageAttachment) => attachmentToOneBotFile(att, storage, network, signal, logger),
    MEDIA_FETCH_CONCURRENCY,
  );
  /** 一个媒体段换成的段：网址的换成内联后的（原文照旧），发不出的为 undefined */
  const inline = async (segment: ParsedSegment, type: MediaKind): Promise<ParsedSegment | undefined> => {
    const address = String(segment.data.url);
    try {
      // 按网址解析得出 http、https 的才下载：不计首尾空白、不分大小写
      const url = URL.canParse(address) ? new URL(address) : undefined;
      if (!url || !/^https?:$/.test(url.protocol)) throw new TextError(t('notUrl'));
      const { file, uploadExt } = await download({ kind: type, data: url.href });
      if (uploadExt !== undefined) throw new TextError(t('cannotInline', { format: uploadExt }));
      return { ...segment, data: { url: file } };
    } catch (err) {
      logger.warn(`OneBot 正文里的${LABELS[type]}标记未发出: ${err instanceof Error ? err.message : err}`);
      errors.push(err);
      return undefined;
    }
  };
  const inlined = pieces.map(({ text, segments }) =>
    Promise.all(
      segments.map(segment => {
        const { type } = segment;
        if (type !== 'image' && type !== 'audio' && type !== 'video') return segment;
        return inline(segment, type);
      }),
    ).then(done => {
      const kept = done.filter(segment => segment !== undefined);
      return kept.length > 0 ? { text, segments: kept } : undefined;
    }),
  );
  return { pieces: inlined, errors: Promise.all(inlined).then(() => errors) };
}
