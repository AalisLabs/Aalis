// ============================================================
// cache.ts — 描述缓存：图片、视频与语音的识别结果（内容寻址键 + 落盘续命）
//
// 同一段内容在多处出现（聊天、看图工具、引用消息、合并转发、别的群再发一遍）时复用识别结果。值**只存裸文字**：ref 标记等包装由
// 各消费点按自己的形态重建，存格式化文本会让另一侧拿到嵌套包装（[图片: [图片 | ref:...]]）。
//
// 三种内容的键是同一种：`<识别它的>\n[<会话附件目录>/]<内容哈希>[#<变体>]`。
//   - 识别它的：识图模型的条目 id、听语音的处理器名；带音轨的视频两样都写。换了的不拿别的写的。
//   - 会话附件目录：识别时掺了会话语境的（contextHistory 开启、识别的一方用语境）带着，只在本会话复用，否则等于把 A 群的语境搬进
//     B 群；清这个会话时按它删。没掺的不带，表情包这类高频重复内容跨会话只识别一次。
//   - 内容哈希：与会话附件文件名里的同一种（api-media 的 contentHashOf），所以同一段内容不论从哪个网址、以哪种写法来都是同一个键
//     （来源怎么得出它见 knownContent 与 readContent）。
//   - 变体：图片的非默认详略档，视频看不看音轨，语音。
//
// 落盘：一次识别少则十几秒、动图要一分钟，而纯内存缓存进程一重启就全丢。
// 快照写在 `data:/media/descriptions.json`，启动灌回、写入后防抖落盘。
// 未调用 loadDescriptionCache（如单测直接用本模块）时不落盘，退化为纯内存。
// /clear 与删除会话经 clearDescriptionCache 清理内存条目与快照（memory:clear 中间件在 index.ts）。
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 内容的摘要要按流算（存储地址里的视频不整份读进内存），也要当场算（媒体服务的 lookupDescription 是同步的），Web Crypto 只收整份数据、只有异步接口
import { createHash, type Hash } from 'node:crypto';
import { addAbortSignal } from 'node:stream';
import { contentHashOf, inlineBase64, sessionAttachmentsUri } from '@aalis/api-media';
import { isStorageNotFound, isStorageUri, isWebUrl } from '@aalis/api-storage';
import { TextError } from '@aalis/schema-i18n';
import { createBoundedMap } from '@aalis/util-bounded-map';
import { MEDIA_FORMATS } from '@aalis/util-file-signature';
import { createWriteChain, type WriteChain } from '@aalis/util-write-chain';
import { readSourceBytes, SourceUnread } from './ffmpeg.js';
import { getMediaRuntime } from './runtime.js';
import { t } from './texts.js';

/** 按内容认，描述不会过时；长留才能让跨天复用的表情包命中缓存。 */
const TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30d
const MAX_ENTRIES = 5000;
const SNAPSHOT_URI = 'data:/media/descriptions.json';
/** 落盘防抖：识别是低频事件，攒一攒再整体写，避免高峰期反复重写整份快照。 */
const PERSIST_DEBOUNCE_MS = 30_000;

const cache = createBoundedMap<string, string>({ max: MAX_ENTRIES, ttlMs: TTL_MS });

/**
 * 网址本身定不出内容：落过盘的记着落盘的存储地址（见 {@link rememberDescriptionAlias}），取过没落盘的记着取到的内容的哈希（见
 * {@link readContent}）。不进快照，重启后由新一轮落盘或下载重新记
 */
const aliases = createBoundedMap<string, string>({ max: MAX_ENTRIES, ttlMs: TTL_MS });

type CacheLogger = { debug: (msg: string) => void; warn: (msg: string) => void };

/**
 * 这次激活的快照写盘：灌回读成功（或快照不存在）才有，关掉时撤掉。没有时不落盘（禁写运行）：读失败还写盘，会用一份空缓存
 * 整体覆盖掉磁盘上的好快照；关掉之后晚到的描述只进内存
 */
let writes: WriteChain | null = null;
/** 关掉的次数：灌回读完时与开始时不同，说明发起它的那次激活已关掉 */
let closes = 0;
let persistTimer: ReturnType<typeof setTimeout> | undefined;
/** 读盘确认不存在或全局清理已删除，直到写出快照或下一次读盘。 */
let snapshotDeleted = false;
/**
 * 快照读写与清理串行：清理要等在途的灌回与落盘完成后再动内存与磁盘，
 * 否则清理之前的内容会在清理之后被灌回内存或写回快照。
 */
let snapshotIO: Promise<void> = Promise.resolve();

/** 描述缓存的种类（清理时按它选）：静态图和动图的描述归 image，语音的转写归 audio，视频的描述归 video */
export const DESCRIPTION_KINDS = ['image', 'audio', 'video'] as const;
type DescriptionKind = (typeof DESCRIPTION_KINDS)[number];

function sessionPrefix(sessionId: string): string {
  return `${sessionAttachmentsUri(sessionId)}/`;
}

/** 会话目录名里的 `%`、`#` 不与变体的分隔混淆。按目录清理时也用同一种编码 */
function encodeSource(source: string): string {
  return source.replaceAll('%', '%25').replaceAll('#', '%23');
}

/** 一次在途的识别：cleared 是它期间的各次清理要删的键，识别完不写回这些键 */
type Generation = { cleared: Array<(key: string) => boolean> };
const generations = new Set<Generation>();

/** 开始识别（取会话语境之前）时登记，识别落定后撤掉：期间的清理挡得住它的写入 */
export function descriptionGeneration(): Generation & Disposable {
  const generation: Generation = { cleared: [] };
  generations.add(generation);
  return Object.assign(generation, { [Symbol.dispose]: () => void generations.delete(generation) });
}

const contentHash = (hash: Hash): string => hash.digest('hex').slice(0, 16);

/**
 * 来源不用取就定得出的内容哈希：会话附件在文件名里，内联数据当场算，网址看落盘或取回时记下的；别的存储地址与没见过的网址没有。
 * 内容哈希本身照样交回
 */
export function knownContent(source: string): string | undefined {
  const at = aliases.get(source) ?? source;
  const payload = inlineBase64(at);
  if (payload !== undefined) return contentHash(createHash('sha256').update(payload, 'base64'));
  return contentHashOf(at) ?? (/^[0-9a-f]{16}$/.test(at) ? at : undefined);
}

/** 取回的一份内容：data 是下载到的字节，或就地能读的来源；file:// 地址没有 hash（没有按流读它的办法），不进缓存 */
export interface Content {
  data: string | Uint8Array;
  hash?: string;
}

/**
 * 取回一份来源的内容、定出它的哈希。known 是 {@link knownContent} 已定出的。网址落过盘的用盘上那份，那份不在了的与没落过盘的
 * 下载，记下内容哈希；定不出哈希的存储地址按流读一遍算，不整份读进内存；别的原样交回。没取到时抛 {@link SourceUnread}
 * （what 是取的什么）。中止时下载断开、读流关掉，由调用方按信号认
 */
export async function readContent(
  source: string,
  known: string | undefined,
  what: string,
  signal: AbortSignal,
): Promise<Content> {
  if (isWebUrl(source)) {
    const landed = aliases.get(source);
    if (landed && isStorageUri(landed)) {
      const kept = await getMediaRuntime()
        .storage.stat(landed)
        .then(
          () => true,
          () => false,
        );
      if (kept) return readContent(landed, known, what, signal);
      signal.throwIfAborted();
    }
    const data = await readSourceBytes(source, what, signal);
    const hash = contentHash(createHash('sha256').update(data));
    aliases.set(source, hash);
    return { data, hash };
  }
  if (known !== undefined || !isStorageUri(source)) return { data: source, hash: known };
  try {
    const { stream } = await getMediaRuntime().storage.createReadStream(source);
    const hash = createHash('sha256');
    for await (const chunk of addAbortSignal(signal, stream)) hash.update(chunk);
    return { data: source, hash: contentHash(hash) };
  } catch (err) {
    throw new SourceUnread(what, source, err);
  }
}

/** 语音转写与视频描述的变体，与图片的详略档共用一位（见 cacheKey） */
export const AUDIO_VARIANT = 'audio';
export const VIDEO_VARIANT = 'video';
export const VIDEO_ASR_VARIANT = 'videoasr';

/**
 * processVideo 取不到视频、抽不出关键帧，或只转写音轨而没有转写出文字时写进描述位的说明（给模型看）。它作为失败结果交出，
 * 调用方不写进缓存：写进 30 天缓存的话，同一个视频或动图此后每次命中都直接回这句、永不重试。
 */
export const VIDEO_FAILURE_TEXTS = {
  noUrl: '[视频] 来源没有给出视频文件地址，无法获取内容',
  noFrames: '[视频] 已收到视频文件但未能抽取关键帧或音轨（可能缺少 ffmpeg/ffprobe，或视频解码失败）',
  noSpeech: '[视频] 画面没有识别，声音里没有转写出文字（可能没有音轨或没有人声）',
} as const;

/**
 * 登记「网址 → 落盘的存储地址」别名，由落盘方在落盘成功后调一次（适配器经 MediaService.rememberDescriptionAlias 调进来）：此后按这个
 * 网址查与识别都不必再下载。别的来源自己定得出内容，不登记
 */
export function rememberDescriptionAlias(source: string, landedRef: string): void {
  if (isWebUrl(source)) aliases.set(source, landedRef);
}

/**
 * 写入缓存（空串不缓存）。只交识别出的描述：识别失败的说明由调用方挡在外面（见 {@link VIDEO_FAILURE_TEXTS}）。by 是识别它的，
 * content 是内容哈希或定得出它的来源，contextSession 是描述里掺进的对话语境所在的会话（没掺时不给），generation 是这次识别的
 * （见 {@link descriptionGeneration}）
 */
export function rememberDescription(
  by: string,
  content: string,
  raw: string,
  contextSession?: string,
  variant?: string,
  generation?: Generation,
): void {
  const key = cacheKey(by, content, contextSession, variant);
  if (!raw || key === undefined || generation?.cleared.some(hit => hit(key))) return;
  cache.set(key, raw);
  schedulePersist();
}

/** 查询缓存。命中且未过期返回字符串，否则返回 null（有界 Map 自行处理过期与淘汰）。参数同 rememberDescription */
export function lookupCachedDescription(
  by: string,
  content: string,
  contextSession?: string,
  variant?: string,
): string | null {
  const key = cacheKey(by, content, contextSession, variant);
  return key === undefined ? null : (cache.get(key) ?? null);
}

/** 缓存键（形态见文件头）。定不出内容的来源没有键 */
function cacheKey(by: string, content: string, contextSession?: string, variant?: string): string | undefined {
  const hash = knownContent(content);
  if (hash === undefined) return undefined;
  const id = by.replaceAll('%', '%25').replaceAll('\n', '%0A');
  const home = contextSession === undefined ? '' : encodeSource(sessionPrefix(contextSession));
  return `${id}\n${home}${hash}${variant ? `#${variant}` : ''}`;
}

/**
 * 从快照灌回缓存并启用落盘。apply() 时调用一次；读不到快照（首次运行）不是错误。发起它的那次激活在读完之前已关掉的，
 * 读到的照样灌进内存（缓存是模块级共享的），不开落盘。
 * 返回灌回条数。
 */
export function loadDescriptionCache(logger: CacheLogger): Promise<number> {
  const opened = closes;
  return queueSnapshotIO(async () => {
    snapshotDeleted = false;
    try {
      const { storage } = getMediaRuntime();
      const text = await storage.readFile(SNAPSHOT_URI, 'utf8');
      const parsed: unknown = JSON.parse(typeof text === 'string' ? text : text.toString('utf8'));
      if (!Array.isArray(parsed)) return 0;
      // 快照按最久未访问的在前。只取空位装得下的最近条目，启动期间的读写排在它们之后。
      const live = new Map(cache.entries());
      const saved = new Map<string, string>();
      for (const pair of parsed) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') continue;
        if (isCacheKey(pair[0]) && !live.has(pair[0])) saved.set(pair[0], pair[1]);
      }
      const restored = [...saved].slice(Math.max(0, saved.size + live.size - MAX_ENTRIES));
      for (const [key, value] of restored) cache.set(key, value);
      for (const key of live.keys()) cache.get(key);
      if (closes === opened) writes = snapshotWrites(logger); // 读成功才开落盘
      return restored.length;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 首次运行读不到文件是正常的；其余错因（存储根未就绪、权限、JSON 损坏）要能被看见，
      // 否则表现只是「重启后缓存莫名从头开始」。
      if (isStorageNotFound(err)) {
        snapshotDeleted = true;
        if (closes === opened) writes = snapshotWrites(logger);
        logger.debug(`描述缓存快照不存在，按首次运行处理: ${msg}`);
      } else {
        logger.warn(`描述缓存快照读取失败，本次运行不落盘（避免覆盖磁盘上的旧快照）: ${msg}`);
      }
      return 0;
    }
  });
}

/** 立即落盘并解除防抖定时器 */
export async function flushDescriptionCache(): Promise<void> {
  if (persistTimer !== undefined) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  if (!writes) return;
  writes.request();
  await writes.flushed();
}

/**
 * 本插件这次激活关掉（dispose）时调用：落盘一次，避免最后一段识别结果白丢；之后不再排落盘，直到下一次 loadDescriptionCache。
 * 缓存是模块级共享的，关掉之后晚到的描述只进内存，不由已关掉的这次激活写快照
 */
export async function closeDescriptionCache(): Promise<void> {
  closes++;
  const flushing = flushDescriptionCache(); // 已排上这次激活的最后一次落盘
  writes = null;
  await flushing;
}

/**
 * 清理描述缓存里属于 kinds 的条目，按类型回删掉的条目数。/clear 与删除会话（memory:clear）用。
 * 条目按键归类（见 {@link kindOfKey}），别名按落盘地址的扩展名归类。正在识别的，识别完不写回清掉的这些键。
 *
 * 不传会话即全局清理：删掉所选类型的全部条目与别名。各类都清时删掉快照文件；只清一部分时重写快照，别的留在快照里。本次运行因读
 * 快照失败而禁写时，全局清理一律删掉快照文件：读不出就无从只删一类，那份旧快照里也有要清的描述；别的类随之从磁盘上消失，代价只是
 * 重启后重新识别。
 *
 * 传会话只删带这个会话语境的条目，与落盘在它附件目录下的别名：没带语境的跨会话共享，无从按会话归属，保留。别名不进快照。即使内存
 * 条目已过期，也要改写尚存的快照。禁写时磁盘上的旧快照无从改写，内存侧清完后抛错说明；本次运行里全局清理已删掉快照文件时不抛，
 * 那时磁盘上已没有会在重启时恢复的描述。
 *
 * signal 是本插件这次激活的中止信号：排到时已断（这次激活已开始关闭）的不清，抛它的中止原因。信号在关闭一开始就断，
 * 早于 {@link closeDescriptionCache} 停掉落盘，没断时落盘停没停只取决于读快照成没成
 */
export function clearDescriptionCache(
  sessionId: string | undefined,
  kinds: readonly DescriptionKind[],
  signal: AbortSignal,
): Promise<Record<DescriptionKind, number>> {
  return queueSnapshotIO(async () => {
    signal.throwIfAborted();
    const prefix = sessionId === undefined ? '' : sessionPrefix(sessionId);
    const keyPrefix = encodeSource(prefix);
    const hit = (key: string) => kinds.includes(kindOfKey(key)) && key.startsWith(keyPrefix, key.indexOf('\n') + 1);
    for (const generation of generations) generation.cleared.push(hit);
    const removed: Record<DescriptionKind, number> = { image: 0, audio: 0, video: 0 };
    for (const [key] of cache.entries()) {
      if (!hit(key)) continue;
      cache.delete(key);
      removed[kindOfKey(key)]++;
    }
    for (const [source, at] of aliases.entries()) {
      if (kinds.includes(kindOfAlias(at)) && at.startsWith(prefix)) aliases.delete(source);
    }
    if (sessionId === undefined && (!writes || DESCRIPTION_KINDS.every(k => kinds.includes(k)))) {
      try {
        await getMediaRuntime().storage.delete(SNAPSHOT_URI);
      } catch (err) {
        if (!isStorageNotFound(err)) throw err;
      }
      snapshotDeleted = true;
      return removed;
    }
    const total = Object.values(removed).reduce((sum, count) => sum + count);
    if (!writes) {
      if (snapshotDeleted) return removed;
      throw new TextError(t('snapshotUnreadable', { count: total }));
    }
    if (total > 0 || !snapshotDeleted) await writeSnapshot();
    return removed;
  });
}

/** 键属于哪一种，按变体认：没有变体与带详略档的都是图片 */
function kindOfKey(key: string): DescriptionKind {
  if (key.endsWith(`#${AUDIO_VARIANT}`)) return 'audio';
  return key.endsWith(`#${VIDEO_VARIANT}`) || key.endsWith(`#${VIDEO_ASR_VARIANT}`) ? 'video' : 'image';
}

/** 别名属于哪一种，按落盘地址的扩展名认；认不出的与只记着内容哈希的归图片 */
function kindOfAlias(at: string): DescriptionKind {
  const ext = /\.([a-z0-9]+)$/.exec(at)?.[1];
  return Object.values(MEDIA_FORMATS).find(f => f.ext === ext)?.kind ?? 'image';
}

/** 快照只灌回这种形态的键（见文件头）：别的查不到，不收 */
function isCacheKey(key: string): boolean {
  return /^[^\n]+\n(?:attachments:\/[^/]+\/)?[0-9a-f]{16}(?:#[a-z]+)?$/.test(key);
}

function queueSnapshotIO<T>(op: () => Promise<T>): Promise<T> {
  const run = snapshotIO.then(op);
  snapshotIO = run.then(
    () => {},
    () => {},
  );
  return run;
}

function schedulePersist(): void {
  if (!writes || persistTimer !== undefined) return;
  persistTimer = setTimeout(() => {
    persistTimer = undefined;
    writes?.request();
  }, PERSIST_DEBOUNCE_MS);
  // 防抖定时器不该阻塞进程退出：宿主在 Node 下 unref，其它环境无此方法即跳过。
  (persistTimer as unknown as { unref?: () => void }).unref?.();
}

/** 快照写盘：与灌回、清理排在同一队里；失败只影响重启后的复用 */
function snapshotWrites(logger: CacheLogger): WriteChain {
  return createWriteChain({
    write: () => queueSnapshotIO(writeSnapshot),
    onError: err => logger.warn(`描述缓存落盘失败（仅影响重启后的复用）: ${err instanceof Error ? err.message : err}`),
  });
}

async function writeSnapshot(): Promise<void> {
  await getMediaRuntime().storage.writeFile(SNAPSHOT_URI, JSON.stringify(cache.entries()));
  snapshotDeleted = false;
}
