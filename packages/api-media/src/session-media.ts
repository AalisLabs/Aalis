// ============================================================
// session-media.ts — 会话媒体的目录约定：会话里收发与产生的媒体写在哪、谁来清
//
// 布局 `data:/<种类目录>/<会话目录>/<写入方>/<文件>`：种类目录见 MEDIA_KIND_DIRS，会话目录由 sessionDirName 从会话 id
// 换来，写入方（收消息的平台适配器、存客户端发来的附件的会话服务、落盘识别结果的媒体识别、生成媒体的插件等，各用自己的名字）
// 各写自己的子目录，引用一律写完整的存储地址。谁写的谁清：写入方挂 memory:clear 中间件，按所选类型调 clearSessionMedia 清自己的
// 子目录里的文件，空了的目录一并收掉，/clear 与删会话都走这一条。写入方经 writeSessionMedia 或 inboundMedia 写：往一个会话目录写
// 文件与收它的空目录互斥。收到的消息的附件经 inboundMedia 存，还在路上的清理不删，交出之前按会话的代号认出删除之前的一代。
//
// 命名约定：按内容寻址的写入方把文件名写成内容 SHA-256 的前 16 位小写十六进制加扩展名（writeSessionMedia 不带前缀时就是这样），
// 媒体识别的描述缓存据此让不带会话语境的描述跨会话复用；文件名不是这种写法的（如带前缀的绘图产物）按存储地址各存一条。
// ============================================================

import { isStorageNotFound, type StorageService } from '@aalis/api-storage';
import type { IncomingMessage, MessageAttachment } from '@aalis/schema-message';

type MediaKind = MessageAttachment['kind'];
type Storage = Pick<StorageService, 'list' | 'delete'>;

/** 各种会话媒体的目录：下面一级是会话目录，再下面是写入方的子目录 */
export const MEDIA_KIND_DIRS: Readonly<Record<MediaKind, string>> = {
  image: 'data:/images',
  audio: 'data:/audios',
  video: 'data:/videos',
  file: 'data:/files',
};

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

/** 写入方在这个会话里这种媒体的目录：`data:/<种类目录>/<会话目录>/<写入方>` */
export function sessionMediaUri(kind: MediaKind, sessionId: string, writer: string): string {
  return `${MEDIA_KIND_DIRS[kind]}/${sessionDirName(sessionId)}/${writer}`;
}

/**
 * 各会话目录（`<种类目录>/<会话目录>`）此刻的占用：在写的份数，或正在收它的空目录（收完时落定）。存储的删除连目录里的内容一起删、
 * 写入先建目录再写，收目录与写入交错时刚写下的会被删掉或写不进去：同一进程里经本模块往一个会话目录写与收它互斥。写与写不互斥
 */
const dirUses = new Map<string, { writes: number; sweep?: Promise<void> }>();

/** 写一份进 uri（place 的目录里）：它的会话目录正在收的，等收完再写 */
async function writeInto(
  storage: Pick<StorageService, 'writeFile'>,
  { kind, sessionId }: Pick<MediaPlace, 'kind' | 'sessionId'>,
  uri: string,
  bytes: Buffer<ArrayBuffer>,
): Promise<void> {
  const dir = `${MEDIA_KIND_DIRS[kind]}/${sessionDirName(sessionId)}`;
  let use = dirUses.get(dir);
  while (use?.sweep) {
    await use.sweep;
    use = dirUses.get(dir);
  }
  if (!use) {
    use = { writes: 0 };
    dirUses.set(dir, use);
  }
  use.writes++;
  try {
    await storage.writeFile(uri, bytes);
  } finally {
    if (--use.writes === 0) dirUses.delete(dir);
  }
}

/**
 * 收会话目录 dir 里写入方 writer 的子目录与 dir 本身，只收列出来是空的：有在写的、或已在收的，这一次不收（不等，免得清理等一份慢的
 * 写入），留给之后清到这个会话目录的那一次；收的期间要写进来的等它收完
 */
async function sweep(storage: Storage, dir: string, writer: string): Promise<void> {
  if (dirUses.has(dir)) return;
  let done!: () => void;
  dirUses.set(dir, { writes: 0, sweep: new Promise<void>(resolve => (done = resolve)) });
  try {
    for (const each of [`${dir}/${writer}`, dir]) {
      if ((await listDir(storage, each))?.length === 0) await removeIfPresent(storage, each);
    }
  } finally {
    dirUses.delete(dir);
    done();
  }
}

/** 写入方在某个会话里存某种媒体的地方 */
export interface MediaPlace {
  kind: MediaKind;
  sessionId: string;
  writer: string;
}

/** 一份媒体在 place 的目录里的地址：文件名是前缀（缺省没有）、内容 SHA-256 的前 16 位小写十六进制与扩展名（命名约定见文件头） */
async function mediaFileUri(
  place: MediaPlace,
  bytes: Buffer<ArrayBuffer>,
  ext: string,
  prefix: string,
): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hash = Array.from(digest.subarray(0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
  return `${sessionMediaUri(place.kind, place.sessionId, place.writer)}/${prefix}${hash}.${ext}`;
}

/** 存一份会话媒体，交回它的存储地址（文件名见 mediaFileUri） */
export async function writeSessionMedia(
  storage: Pick<StorageService, 'writeFile'>,
  place: MediaPlace,
  bytes: Buffer<ArrayBuffer>,
  ext: string,
  prefix = '',
): Promise<string> {
  const uri = await mediaFileUri(place, bytes, ext, prefix);
  await writeInto(storage, place, uri, bytes);
  return uri;
}

/** 一条收到的消息存下的附件，交出之后连同消息 */
interface Carried {
  sessionId: string;
  uris: Set<string>;
  message?: IncomingMessage;
  /** 是这个会话此刻的一代：收到时取的代号与现在的相同；两次有一次取不到时为假 */
  current(): boolean;
}

/**
 * 写入方收到的消息的附件：按内容寻址存进写入方的目录。存下起到这条消息交接完（schema-message 的 handedOver：进了 agent 的通道，
 * 或网关处理完没进通道）为止它们还在路上，clear 不删。这与清消息历史时 agent 放掉的边界对齐：agent 放掉的是清理开始（按住这个
 * 会话）时已在它通道里的输入，它们进通道时就标上了交接完；还在路上的（写入方还没交出、网关还在相位里、按住期间等在 agent 入口
 * 的）都还没标，清完照常处理，附件留着。已记进历史的、被放掉的都已交接完，附件照常删。同一个写入方有几个实例、共用目录、各自
 * 清理时，共用一份（各实例的清理都要知道别的实例还在路上的）
 */
export function inboundMedia(writer: string) {
  const carrying = new Set<Carried>();
  /** 这个写入方正在删的文件（清理、不交出的那条删它的附件）：同一个地址要写时等它删完再写 */
  const deleting = new Map<string, Promise<unknown>>();
  /** 删一份，删完之前记在 deleting 里 */
  const remove = (storage: Pick<StorageService, 'delete'>, uri: string): Promise<void> => {
    const done = storage.delete(uri);
    deleting.set(uri, done);
    void done
      .catch(() => {})
      .then(() => {
        if (deleting.get(uri) === done) deleting.delete(uri);
      });
    return done;
  };
  /** 摘掉交接完的 */
  const prune = () => {
    for (const carried of carrying) if (carried.message?.handedOver) carrying.delete(carried);
  };
  /** 这个地址的附件此刻还在路上 */
  const onTheWay = (uri: string): boolean => {
    prune();
    return [...carrying].some(carried => carried.uris.has(uri));
  };
  return {
    /**
     * 收到一条这个会话的消息：store 存一份附件（交回存储地址），handOver 交出这条消息之前调，dropped 不交了（附件不再在路上，留给
     * 之后的清理）。generationOf 是会话的代号（api-session-manager 的 generationOf），收到时取一次，handOver 时再取：会话在这期间
     * 删过的不该交出。不给、或两次有一次取不到（会话管理不在）时不核
     */
    receive(
      storage: Pick<StorageService, 'writeFile' | 'delete'>,
      sessionId: string,
      generationOf?: (sessionId: string) => number | undefined,
    ) {
      prune();
      const generation = generationOf?.(sessionId);
      const current = () => generation !== undefined && generationOf?.(sessionId) === generation;
      const carried: Carried = { sessionId, uris: new Set(), current };
      carrying.add(carried);
      return {
        async store(kind: MediaKind, bytes: Buffer<ArrayBuffer>, ext: string): Promise<string> {
          // 先记下再写：写完之前开始的清理也不删它。清理正在删同一个地址（同样的内容之前存过）时等它删完再写
          const uri = await mediaFileUri({ kind, sessionId, writer }, bytes, ext, '');
          carried.uris.add(uri);
          await deleting.get(uri)?.catch(() => {});
          await writeInto(storage, { kind, sessionId }, uri, bytes);
          return uri;
        },
        /**
         * 交出这条消息之前调：会话在收到之后删过（代号变了）的不交出，回 false，这条不再在路上、存下的附件删掉（删会话时的清理
         * 可能在存完之前就跑过，之后不会再有清这个会话的；删附件的存储错误照抛）。同一个地址还有别的消息在路上的不删：删除之后
         * 收到的同样内容存在同一个地址，它交出时要用。其余记下这条消息、回 true，它交接完之前附件还在路上
         */
        async handOver(message: IncomingMessage): Promise<boolean> {
          const now = generationOf?.(sessionId);
          if (generation === undefined || now === undefined || now === generation) {
            carried.message = message;
            return true;
          }
          carrying.delete(carried);
          for (const uri of carried.uris) {
            if (onTheWay(uri)) continue;
            await remove(storage, uri).catch((err: unknown) => {
              if (!isStorageNotFound(err)) throw err;
            });
          }
          return false;
        },
        dropped(): void {
          carrying.delete(carried);
        },
      };
    },
    /**
     * 删了这个会话：删除之前那一代还在路上的附件不再留，接着的清理照常删（删会话的事件在清它的数据之前发）；还没交出的消息在交出时
     * 按代号放掉（handOver），已交出的由网关与 agent 按代号放掉。删除开始（换代）之后收到的是新的一代，照旧在路上：它们的附件在删除
     * 期间就存进了同一个目录，消息交出之后等删除做完才往下走。取不到代号的当作删除之前的一代
     */
    forget(sessionId: string): void {
      for (const carried of carrying)
        if (carried.sessionId === sessionId && !carried.current()) carrying.delete(carried);
    },
    /**
     * 清这种媒体（给会话时只清这个会话的，不给时清各会话的），还在路上的附件不删：删每一份之前现看，清理开始之后才存下的同样不删。
     * 回删掉的文件数（同 clearSessionMedia）
     */
    clear(storage: Storage, kind: MediaKind, sessionId?: string): Promise<number> {
      const tracked: Storage = { list: storage.list.bind(storage), delete: uri => remove(storage, uri) };
      return clearSessionMedia(tracked, kind, writer, sessionId, onTheWay);
    },
  };
}

/** 写入方收到的消息的附件（{@link inboundMedia}） */
export type InboundMedia = ReturnType<typeof inboundMedia>;

/**
 * 清写入方在这种媒体里的子目录：删掉列出来的文件，给会话时只清这个会话的，不给时清各会话的；keep 认的地址不删，删每一份之前现问
 * 它。删完收掉空了的这个子目录，会话目录空了一并收掉（几家写入方各清各的，最后清空它的那一家收）。收目录与经本模块往这个会话目录的
 * 写入互斥（见 sweep）：先列再删，只删列出来是空的，列完之后要写进来的等它收完再写（建目录写下），有在写的这一次不收。回删掉的文件
 * 数，要删的不在时回 0；其余存储错误照抛
 */
export async function clearSessionMedia(
  storage: Storage,
  kind: MediaKind,
  writer: string,
  sessionId?: string,
  keep: (uri: string) => boolean = () => false,
): Promise<number> {
  const kindDir = MEDIA_KIND_DIRS[kind];
  const sessionDirs =
    sessionId !== undefined
      ? [sessionDirName(sessionId)]
      : ((await listDir(storage, kindDir)) ?? []).filter(entry => entry.isDirectory).map(entry => entry.name);
  let removed = 0;
  for (const name of sessionDirs) {
    const sessionDir = `${kindDir}/${name}`;
    removed += await removeWriterFiles(storage, `${sessionDir}/${writer}`, keep);
    await sweep(storage, sessionDir, writer);
  }
  return removed;
}

/** 删掉写入方子目录 dir 里列出来的文件（keep 认的留着）；回删掉的文件数，子目录不在时回 0 */
async function removeWriterFiles(storage: Storage, dir: string, keep: (uri: string) => boolean): Promise<number> {
  let removed = 0;
  for (const { name } of (await listDir(storage, dir)) ?? []) {
    const uri = `${dir}/${name}`;
    if (!keep(uri) && (await removeIfPresent(storage, uri))) removed++;
  }
  return removed;
}

/** 删一个文件或目录，回删到了没有：不在时回 false；其余存储错误照抛 */
async function removeIfPresent(storage: Storage, uri: string): Promise<boolean> {
  try {
    await storage.delete(uri);
    return true;
  } catch (err) {
    if (isStorageNotFound(err)) return false;
    throw err;
  }
}

/** 目录里的条目；目录不在时回 undefined */
async function listDir(storage: Storage, uri: string) {
  try {
    return (await storage.list(uri)).entries;
  } catch (err) {
    if (isStorageNotFound(err)) return undefined;
    throw err;
  }
}
