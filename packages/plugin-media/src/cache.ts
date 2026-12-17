// ============================================================
// cache.ts — 图片描述缓存（内容寻址键 + 落盘续命）
//
// 同一张图片在多处被引用（聊天 + analyze_image + 引用消息 + 合并转发）时
// 复用 vision 识别结果。值**只存裸描述**：ref 标记等包装由各消费点按自己的
// 形态重建，存格式化文本会让另一侧拿到嵌套包装（[图片: [图片 | ref:...]]）。
//
// 键按识别它的模型分开：`<模型条目 id>\n<来源键>`，前台的识图模型与后台识图模型各存各的，换了模型的不拿别的模型写的描述。
// 来源键：会话附件的存储地址带着会话目录（`attachments:/{会话目录}/{原文件名}.{内容哈希}.{扩展名}`，见 @aalis/api-media 的
// 会话附件约定），同一张图在不同群会落成两个地址。**无上下文**的描述取文件名里的内容哈希（api-media 的 contentHashOf）
// 做键，让表情包这类高频重复内容跨会话只识别一次；其他存储地址按完整来源区分。**带会话上下文**的描述（contextHistory
// 开启、识别时带上了会话语境）只用这个会话附件目录下的存储地址做键，只在本会话内复用——否则等于把 A 群的语境搬进 B 群。
// 网址按完整来源区分；data URI 按图的内容取摘要（`sha256:<十六进制>`，见 sourceKey），不把图的内容存进键里。这两类来源
// **落盘后**就有存储地址了，落盘点登记一次「来源 → 落盘地址」别名（见 rememberDescriptionAlias），此后按原始来源查也落到
// 落盘地址的键上。
//
// 落盘：一次识别少则十几秒、动图要一分钟，而纯内存缓存进程一重启就全丢。
// 快照写在 `data:/media/descriptions.json`，启动灌回、写入后防抖落盘。
// 未调用 loadDescriptionCache（如单测直接用本模块）时不落盘，退化为纯内存。
// /clear 与删除会话经 clearDescriptionCache 清理内存条目与快照（memory:clear 中间件在 index.ts）。
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 来源键要当场算出：描述缓存的查与别名登记有同步的入口（媒体服务的 lookupDescription、rememberDescriptionAlias），Web Crypto 的摘要只有异步接口
import { createHash } from 'node:crypto';
import { contentHashOf, inlineBase64, sessionAttachmentsUri } from '@aalis/api-media';
import { isStorageNotFound, isStorageUri } from '@aalis/api-storage';
import { TextError } from '@aalis/schema-i18n';
import { createBoundedMap } from '@aalis/util-bounded-map';
import { MEDIA_FORMATS } from '@aalis/util-file-signature';
import { createWriteChain, type WriteChain } from '@aalis/util-write-chain';
import { getMediaRuntime } from './runtime.js';
import { t } from './texts.js';

/** 图片内容不会变，描述也就不会过期；长留才能让跨天复用的表情包命中缓存。 */
const TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30d
const MAX_ENTRIES = 5000;
const SNAPSHOT_URI = 'data:/media/descriptions.json';
/** 落盘防抖：识别是低频事件，攒一攒再整体写，避免高峰期反复重写整份快照。 */
const PERSIST_DEBOUNCE_MS = 30_000;

const cache = createBoundedMap<string, string>({ max: MAX_ENTRIES, ttlMs: TTL_MS });

/**
 * 「来源键 → 落盘 ref」别名表（来源键见 sourceKey）。网址与 data URI（内联的 base64）本身不是存储地址，
 * 落盘后才有存储地址可用。
 *
 * 键空间不变：别名只把来源映到落盘的存储地址，键照它的规则取（内容哈希或存储地址），
 * 不引入新键形态。纯派生、不进快照——快照里只有落盘的键，重启后由新一轮落盘重登记。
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

/** 清理时视频描述归 video，静态图和动图描述归 image。 */
export const DESCRIPTION_KINDS = ['image', 'video'] as const;
type DescriptionKind = (typeof DESCRIPTION_KINDS)[number];

function sessionPrefix(sessionId: string): string {
  return `${sessionAttachmentsUri(sessionId)}/`;
}

/** 来源中的网址片段不能与档位或视频后缀混淆。按目录清理时也用同一种编码。 */
function encodeSource(source: string): string {
  return source.replaceAll('%', '%25').replaceAll('#', '%23');
}

// 在途识别一直登记到落定。会话清理只挡住该目录的写入，全局清理还要挡住共享哈希。
type Generation = { directory: string; cleared?: string };
const generations = { image: new Set<Generation>(), video: new Set<Generation>() };

/**
 * 来源键：data URI 换成图的内容的摘要 `sha256:<十六进制>`，别的来源原样。整段 data URI 可达数 MB，做键会按看过的图的大小
 * 长期占住内存
 */
function sourceKey(source: string): string {
  const payload = inlineBase64(source);
  return payload === undefined ? source : `sha256:${createHash('sha256').update(payload, 'base64').digest('hex')}`;
}

/** 开始识别时固定落盘地址，识别期间同一网址可能指向另一张图。 */
export function descriptionSource(key: string) {
  const source = sourceKey(key);
  return { source: aliases.get(source) ?? source };
}

type Source = ReturnType<typeof descriptionSource>;

export function descriptionGeneration(kind: DescriptionKind, target: { sessionId: string } | Source) {
  const directory =
    'sessionId' in target ? sessionPrefix(target.sessionId) : (/^attachments:\/[^/]+\//.exec(target.source)?.[0] ?? '');
  const current = generations[kind];
  const generation = {
    directory,
    [Symbol.dispose]() {
      current.delete(generation);
    },
  };
  current.add(generation);
  return generation;
}

/** 视频描述的键后缀，与详略档共用后缀位（见 cacheKey）。 */
export const VIDEO_VARIANT = 'video';
export const VIDEO_ASR_VARIANT = 'videoasr';

/**
 * 会话附件的地址 → 内容哈希键；其余来源（网址、data URI 的摘要、不是会话附件的存储地址）原样返回。不认网址：远端直链的文件名
 * 也可能带着十六位十六进制，按它认会把两张不同的图判成同一张。
 */
export function descriptionKey(source: string): string {
  return contentHashOf(source) ?? source;
}

/**
 * processVideo 取不到视频或抽不出关键帧时写进描述位的说明（给模型看）。它作为失败结果交出，调用方不写进缓存：写进 30 天
 * 缓存的话，同一个视频或动图此后每次命中都直接回这句、永不重试。
 */
export const VIDEO_FAILURE_TEXTS = {
  unreadable: '[视频] 无法下载或读取视频文件内容（URL 不可访问或解码失败）',
  noUrl: '[视频] 来源没有给出视频文件地址，无法获取内容',
  noFrames: '[视频] 已收到视频文件但未能抽取关键帧或音轨（可能缺少 ffmpeg/ffprobe，或视频解码失败）',
} as const;

/**
 * 登记「来源 → 落盘 ref」别名，按来源键（见 sourceKey）记。**落盘时调一次**（本插件 cacheImageRef 落盘成功处；
 * 适配器落远端 URL 时经 MediaService.rememberDescriptionAlias 调进来），
 * 查询和识别开始时按别名取得落盘 ref，写入时沿用识别开始时的来源。同一张图经不同来源
 * （内联的 base64 / 已落盘的存储地址）进来只识别一次，且描述能进快照续命
 * （快照只收落盘的键，data URI 的摘要做键的条目重启即丢）。
 *
 * 来源与 ref 相同（http URL 与存储地址原样返回）时不登记——恒等别名无意义。
 *
 * 登记**之前**已按原始来源串写入的条目不迁移：那要求登记时反查旧键搬运，而能走到这一步
 * 的只有「先识别、后落盘」的窄场景，代价是多识别一次，判跳。
 */
export function rememberDescriptionAlias(source: string, landedRef: string): void {
  if (!source || !landedRef || source === landedRef) return;
  aliases.set(sourceKey(source), landedRef);
}

/**
 * 写入缓存（空串不缓存）。只交识别出的描述：识别失败的说明由调用方挡在外面（见 {@link VIDEO_FAILURE_TEXTS}）。
 *
 * contextSession 是描述里掺进的对话语境所在的会话（contextHistory 开启时 vision prompt 里带着它的近期聊天），没掺时不给。
 * 掺了的是「这张图在这个群此刻的解读」，复用到别的群等于把 A 群的语境搬进 B 群：只记在这个会话附件目录下的存储地址上
 * （见 cacheKey），来源经别名落不到那里的不记。
 */
export function rememberDescription(
  model: string,
  key: Source,
  raw: string,
  contextSession?: string,
  variant?: string,
  generation?: Generation,
): void {
  const k = cacheKey(model, key, contextSession, variant);
  if (!raw || k === undefined) return;
  // 清理的范围是会话目录（全局清理为空前缀）。内容哈希键跨会话共享，不受单个会话的清理影响。
  if (generation?.cleared !== undefined && sourceKeyOf(k).startsWith(generation.cleared)) return;
  cache.set(k, raw);
  schedulePersist();
}

/** 查询缓存。命中且未过期返回字符串，否则返回 null（有界 Map 自行处理过期与淘汰）。contextSession 同 rememberDescription */
export function lookupCachedDescription(
  model: string,
  key: string | Source,
  contextSession?: string,
  variant?: string,
): string | null {
  const k = cacheKey(model, typeof key === 'string' ? descriptionSource(key) : key, contextSession, variant);
  return k === undefined ? null : (cache.get(k) ?? null);
}

/**
 * 最终缓存键由模型条目 id、已解析的来源键和可选的变体后缀组成。没有语境的来源键是内容哈希（descriptionKey），跨会话共享；
 * 带 contextSession 语境的来源键是落在这个会话附件目录下的存储地址本身，别的（落盘别名指到别的会话目录、不是会话附件的地址、
 * 还没落盘的网址与 data URI）没有键：别名表不分会话，A 群落盘登记的别名会把 B 群的同一个来源带到 A 群的条目上。
 * variant 是 describeImage 的非默认详略档（casual/detailed/professional）：同一张图按档位各存一条，
 * 默认档（auto）与不带前文的到达识别共用无后缀的那条。后缀加在哈希之后，别名与跨会话共享对各档同样生效。
 * describeVideo 启用音轨转写时用 {@link VIDEO_ASR_VARIANT} 后缀，只看画面时用 {@link VIDEO_VARIANT}。
 */
function cacheKey(model: string, { source: src }: Source, contextSession: string | undefined, variant?: string) {
  let base: string;
  if (contextSession === undefined) base = descriptionKey(src);
  else if (src.startsWith(sessionPrefix(contextSession))) base = src;
  else return undefined;
  const source = encodeSource(base);
  const id = model.replaceAll('%', '%25').replaceAll('\n', '%0A');
  return `${id}\n${variant ? `${source}#${variant}` : source}`;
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
        if (isDurableKey(pair[0]) && !live.has(pair[0])) saved.set(pair[0], pair[1]);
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
        logger.debug(`图片描述缓存快照不存在，按首次运行处理: ${msg}`);
      } else {
        logger.warn(`图片描述缓存快照读取失败，本次运行不落盘（避免覆盖磁盘上的旧快照）: ${msg}`);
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
 * 条目按键归类（见 {@link kindOfKey}），别名按落盘地址的扩展名归类（视频格式的归 video）。
 *
 * 不传会话即全局清理：删掉所选类型的全部条目与别名。两类都清时删掉快照文件；只清一类时重写快照，
 * 另一类留在快照里。本次运行因读快照失败而禁写时，全局清理一律删掉快照文件：读不出就无从只删一类，
 * 那份旧快照里也有要清的描述；另一类随之从磁盘上消失，代价只是重启后重新识别。
 *
 * 传会话只删来源键与别名落在这个会话的附件目录下（`attachments:/<会话目录>/`）的：带该会话语境的描述以存储地址为键；
 * 内容哈希键跨会话共享，无从按会话归属，保留。别名不进快照。即使内存条目已过期，也要改写尚存的快照。禁写时磁盘上的旧快照无从改写，内存侧清完后抛错说明；本次运行里全局清理已删掉快照文件时不抛，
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
    for (const kind of kinds) {
      for (const generation of generations[kind]) {
        if (generation.cleared !== '' && generation.directory.startsWith(prefix)) generation.cleared = keyPrefix;
      }
    }
    const removed: Record<DescriptionKind, number> = { image: 0, video: 0 };
    for (const [key] of cache.entries()) {
      const kind = kindOfKey(key);
      if (kinds.includes(kind) && sourceKeyOf(key).startsWith(keyPrefix)) {
        cache.delete(key);
        removed[kind]++;
      }
    }
    for (const [source, ref] of aliases.entries()) {
      if (kinds.includes(kindOfRef(ref)) && ref.startsWith(prefix)) aliases.delete(source);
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
    const total = removed.image + removed.video;
    if (!writes) {
      if (snapshotDeleted) return removed;
      throw new TextError(t('snapshotUnreadable', { count: total }));
    }
    if (total > 0 || !snapshotDeleted) await writeSnapshot();
    return removed;
  });
}

function kindOfKey(key: string): DescriptionKind {
  return key.endsWith(`#${VIDEO_VARIANT}`) || key.endsWith(`#${VIDEO_ASR_VARIANT}`) ? 'video' : 'image';
}

/** 别名的落盘地址的种类：扩展名是视频格式的归 video，其余归 image */
function kindOfRef(ref: string): DescriptionKind {
  const ext = /\.([a-z0-9]+)$/.exec(ref)?.[1];
  return Object.values(MEDIA_FORMATS).some(f => f.kind === 'video' && f.ext === ext) ? 'video' : 'image';
}

/** 键里的来源键（模型之后的部分） */
function sourceKeyOf(key: string): string {
  return key.slice(key.indexOf('\n') + 1);
}

/**
 * 可进快照的键：带模型、来源键是落盘的两种之一，内容哈希键与存储地址键（都可带详略档或视频后缀）。快照只灌回这种键：
 * 不带模型的条目查不到，不收
 */
function isDurableKey(key: string): boolean {
  const cut = key.indexOf('\n');
  const base = key.slice(cut + 1).replace(/#[a-z]+$/, '');
  return cut > 0 && (/^[0-9a-f]{16}$/.test(base) || isStorageUri(base));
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
    onError: err =>
      logger.warn(`图片描述缓存落盘失败（仅影响重启后的复用）: ${err instanceof Error ? err.message : err}`),
  });
}

async function writeSnapshot(): Promise<void> {
  // 只落落盘的键：内容哈希键，以及带会话上下文的描述、文件名不是内容哈希的描述所用的存储地址键
  // （体积可控，重启后同会话重发的图照样命中）。
  // 网址与 data URI 的摘要做键的条目只在内存里：网址指向的内容会变，data URI 落了盘的经别名用落盘的键。
  const durable = cache.entries().filter(([k]) => isDurableKey(k));
  await getMediaRuntime().storage.writeFile(SNAPSHOT_URI, JSON.stringify(durable));
  snapshotDeleted = false;
}
