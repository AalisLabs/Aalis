// ════════════════════════════════════════════════════════════
// 会话附件服务（api-media 的 sessionAttachments）：布局与文件名见契约。
//
// 同一个会话目录上的写、删、清、收目录与写说明一个接一个做（按目录排队）：清理列完目录之后要写进来的等它做完再写，不会写进
// 正在删的目录，也不会被它删掉。列出、查询与清理都读存储里的元信息，内存里只记各地址最后写入的会话代号和目录说明。
// 收到的消息的附件经 receive 存：存下起到这条消息交接完为止还在路上，清理与保留期都不删；删了会话时删除之前那一代的放掉。
// 说明在写进目录时、会话建档时与会话或场所改名时按会话此刻的样子写，与目录里那份一样的不重写。
// ════════════════════════════════════════════════════════════

import { isDeepStrictEqual } from 'node:util';
import { type I18nService, localizeFor } from '@aalis/api-i18n';
import {
  ATTACHMENTS_ROOT,
  type AttachmentInput,
  type AttachmentKind,
  type AttachmentOrigin,
  type AttachmentReceipt,
  isAttachmentName,
  type SessionAttachment,
  type SessionAttachmentMeta,
  type SessionAttachmentsService,
  sessionDirName,
} from '@aalis/api-media';
import { placeLabel, rootSessionOf, type SessionManagerService, sessionLabel } from '@aalis/api-session-manager';
import { isStorageNotFound, parseStorageUri, type StorageEntry, type StorageService } from '@aalis/api-storage';
import type { Logger, ServiceSelection } from '@aalis/core';
import type { IncomingMessage } from '@aalis/schema-message';
import { decodeUtf8Text, detectDocumentFormat, detectMediaFormat, FILE_HEAD_BYTES } from '@aalis/util-file-signature';
import { t } from './texts.js';

/** 附件的四种种类：/clear 的类型按这个次序登记、出结果行 */
export const ATTACHMENT_KINDS: readonly AttachmentKind[] = ['image', 'audio', 'video', 'file'];
/** 每个会话目录里的说明：文件名不带内容哈希，与附件不会重名 */
const README = 'README.txt';
/** 原文件名去掉扩展名后最多留的字数（按码点） */
const STEM_MAX = 80;
/** 文件名里不能有的字符：控制字符、Unicode 行段分隔符与 Windows 文件名的保留字符 */
const UNSAFE_NAME = /[\p{Cc}\u2028\u2029<>:"/\\|?*]/gu;
/**
 * 文件名开头的 Windows 保留设备名。依据是 Windows 的文件命名规则（Naming Files, Paths, and Namespaces）：CON、PRN、AUX、NUL、
 * COM1 至 COM9、LPT1 至 LPT9，以及 COM、LPT 跟上标的 ¹ ² ³，不分大小写；后面跟扩展名的同样是设备（`NUL.txt`、`NUL.tar.gz` 都是
 * NUL）。设备名与点之间隔着空格的也算（`nul .txt`）：Windows 认设备名时去掉名字尾部的空格。窗口目录段的同类规则在 api-gateway 的
 * windowDirSegments，那里的段已转义成小写、整段比对，这里比对的是文件名第一个点之前的部分
 */
const RESERVED_STEM = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?= *(?:\.|$))/i;
/**
 * 扫描目录时每批并发读取的元信息份数。一个目录可以有上万份附件，逐份等着读要好几秒，一次全读又会同时打开上万个文件。
 * 读文件在 Node 的文件线程池里排队，量过 4、8、16、32、64 份一批，16 起不再变快
 */
const META_READS = 16;

/** 一个会话目录的状态 */
interface Dir {
  /** 排在这个目录上的操作的队尾 */
  tail: Promise<void>;
  /** 文件名 → 最后写入的会话代号，迟到的交接只撤销自己这一代的写入 */
  written: Map<string, number>;
  /** 目录里那份说明的原文：不知道时没有，目录不在时为 null，目录在而说明还没写（会话没建档）时为空串 */
  readme?: string | null;
}

/** 一条收到的消息存下的附件，交出之后连同消息 */
interface Carried {
  sessionId: string;
  uris: Set<string>;
  generation: number;
  message?: IncomingMessage;
}

/** 保留期：天数与总字节数，0 为不按它清 */
interface Retention {
  days: number;
  maxBytes: number;
}

/** 一份附件：所在的会话目录、文件名与元信息 */
interface Item {
  name: string;
  file: string;
  meta: SessionAttachmentMeta;
}

interface Deps {
  /** 可选：不在时写入抛错，清理、保留期与说明什么都不做 */
  storage: Pick<ServiceSelection<StorageService>, 'present' | 'use'>;
  sessions: Pick<SessionManagerService, 'getSession' | 'generationOf' | 'isRetired' | 'placeOf' | 'getPlace'>;
  i18n: Pick<ServiceSelection<I18nService>, 'present' | 'use'>;
  logger: Logger;
  retention: Retention;
}

const dirUri = (dir: string) => `${ATTACHMENTS_ROOT}:/${dir}`;
const zero = (): Record<AttachmentKind, number> => ({ image: 0, audio: 0, video: 0, file: 0 });

export function createSessionAttachments({ storage, sessions, i18n, logger, retention }: Deps) {
  const dirs = new Map<string, Dir>();
  const carrying = new Set<Carried>();

  /**
   * 在目录 name 上排一个操作。做完时后面没有排着的，而这个目录没有要记着的（没有写入记录，也不知道目录在）：它在表里的那一项
   * 拿掉，之后再来的操作另起一项照常排
   */
  function inDir<T>(name: string, op: (dir: Dir) => Promise<T>): Promise<T> {
    let dir = dirs.get(name);
    if (!dir) {
      dir = { tail: Promise.resolve(), written: new Map() };
      dirs.set(name, dir);
    }
    const target = dir;
    const run = target.tail.then(() => op(target));
    const settle = () => {
      if (target.tail === tail && typeof target.readme !== 'string') dirs.delete(name);
    };
    const tail = run.then(settle, settle);
    target.tail = tail;
    return run;
  }

  /** 摘掉交接完的 */
  const prune = () => {
    for (const carried of carrying) if (carried.message?.handedOver) carrying.delete(carried);
  };
  /** 这个地址的附件此刻还在路上 */
  const onTheWay = (uri: string): boolean => {
    prune();
    return [...carrying].some(carried => carried.uris.has(uri));
  };

  /** 目录里的条目；目录不在时没有 */
  async function entriesOf(uri: string): Promise<StorageEntry[] | undefined> {
    try {
      return (await storage.use.list(uri)).entries;
    } catch (err) {
      if (isStorageNotFound(err)) return undefined;
      throw err;
    }
  }

  /** 删一个文件或目录，回删到了没有 */
  async function removeIfPresent(uri: string): Promise<boolean> {
    try {
      await storage.use.delete(uri);
      return true;
    } catch (err) {
      if (isStorageNotFound(err)) return false;
      throw err;
    }
  }

  /** 读一份元信息：不在、不是 JSON、字段不合规的没有（不合规的记一条告警） */
  async function readMeta(uri: string): Promise<SessionAttachmentMeta | undefined> {
    let text: string;
    try {
      text = String(await storage.use.readFile(uri, 'utf8'));
    } catch (err) {
      if (isStorageNotFound(err)) return undefined;
      throw err;
    }
    let meta: SessionAttachmentMeta | undefined;
    try {
      meta = validMeta(JSON.parse(text));
    } catch {
      meta = undefined;
    }
    if (!meta) logger.warn(`会话附件的元信息不合规，这一份不列：${uri}`);
    return meta;
  }

  /** 按列出的次序分批读元信息，只收有合规元信息的附件 */
  async function indexOf(name: string, entries: readonly StorageEntry[]): Promise<Map<string, SessionAttachmentMeta>> {
    const files = new Map<string, SessionAttachmentMeta>();
    const names = entries.filter(entry => !entry.isDirectory && isAttachmentName(entry.name)).map(entry => entry.name);
    for (let start = 0; start < names.length; start += META_READS) {
      const batch = names.slice(start, start + META_READS);
      const metas = await Promise.all(batch.map(file => readMeta(`${dirUri(name)}/${file}.json`)));
      batch.forEach((file, i) => {
        const meta = metas[i];
        if (meta) files.set(file, meta);
      });
    }
    return files;
  }

  /** 删一份附件与它的元信息 */
  async function removeAttachment(name: string, dir: Dir, file: string): Promise<boolean> {
    const uri = `${dirUri(name)}/${file}`;
    const removed = await removeIfPresent(uri);
    await removeIfPresent(`${uri}.json`);
    dir.written.delete(file);
    return removed;
  }

  /** 只删空目录和仅剩说明或附件配套元信息的目录，保留其他文件和子目录 */
  async function sweep(name: string, dir: Dir): Promise<void> {
    const entries = await entriesOf(dirUri(name));
    for (const entry of entries ?? []) {
      if (entry.isDirectory) return;
      const file = entry.name;
      if (file !== README && !(file.endsWith('.json') && isAttachmentName(file.slice(0, -5)))) return;
    }
    if (entries) await removeIfPresent(dirUri(name));
    dir.written.clear();
    dir.readme = null;
  }

  /** 这个会话的说明：会话还没建档时没有 */
  function readmeOf(sessionId: string): string | undefined {
    const session = sessions.getSession(sessionId);
    if (!session) return undefined;
    const root = rootSessionOf(session, id => sessions.getSession(id)) ?? session;
    const platform = root.originPlatform ?? root.createdFrom;
    const place = sessions.placeOf(sessionId);
    const record = sessions.getPlace(place.key);
    const text = t('readme', {
      title: session.title ?? sessionLabel(session),
      id: session.id,
      hasPlatform: platform === undefined ? 'no' : 'yes',
      platform: platform ?? '',
      place: record ? placeLabel(record) : place.key,
      placeKind: place.kind,
    });
    return localizeFor(
      i18n,
      text,
      { host: true },
      { onError: err => logger.warn('会话附件的说明没能按语言渲染', err) },
    );
  }

  /** 目录 name 在时写这个会话此刻的说明，与目录里那份一样的不重写 */
  async function writeReadme(name: string, dir: Dir, sessionId: string): Promise<void> {
    const text = readmeOf(sessionId);
    if (text === undefined || dir.readme === null || dir.readme === text) return;
    await storage.use.writeFile(`${dirUri(name)}/${README}`, text);
    dir.readme = text;
  }

  /** 写一份进会话 sessionId 的目录；carried 是收到的消息的记账，写之前记下地址（排在前面的清理也不删它） */
  async function put(
    sessionId: string,
    file: AttachmentInput,
    origin: AttachmentOrigin,
    carried?: Carried,
  ): Promise<string> {
    if (!carried && sessions.isRetired(sessionId)) throw new Error(`会话 ${sessionId} 已删除，不能写入附件`);
    const generation = carried?.generation ?? sessions.generationOf(sessionId);
    const store = storage.use;
    const name = sessionDirName(sessionId);
    const { format, ext } = detect(file.bytes);
    const fileName = `${stemOf(file)}.${await contentHash(file.bytes)}.${ext ?? extOf(file.name) ?? 'bin'}`;
    const uri = `${dirUri(name)}/${fileName}`;
    carried?.uris.add(uri);
    return inDir(name, async dir => {
      // 算哈希和排队期间可能换代。迟到的收据不覆盖同地址的新写入，交接时会按代号放掉这条消息。
      if (sessions.generationOf(sessionId) !== generation) {
        if (!carried) throw new Error(`会话 ${sessionId} 已删除，不能写入附件`);
        if (dir.written.has(fileName)) return uri;
      }
      const meta: SessionAttachmentMeta = {
        ...(file.name ? { name: file.name } : {}),
        size: file.bytes.byteLength,
        kind: file.kind,
        ...(format ? { format } : {}),
        from: origin.from,
        ...(origin.sender ? { sender: origin.sender } : {}),
        receivedAt: Date.now(),
      };
      // 先写元信息：写不下时附件不落下（没有元信息的附件列不出、保留期删不到）；附件写不下时留下的元信息不算附件
      await store.writeFile(`${uri}.json`, `${JSON.stringify(meta, null, 2)}\n`);
      await store.writeFile(uri, Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength));
      dir.written.set(fileName, generation);
      dir.readme ||= '';
      // 说明写不下不拦附件：下一次写进这个目录时再写
      await writeReadme(name, dir, sessionId).catch(err => logger.warn(`会话附件的说明没能写下 (${name}):`, err));
      if (!carried && sessions.generationOf(sessionId) !== generation) {
        await removeAttachment(name, dir, fileName);
        await sweep(name, dir);
        throw new Error(`会话 ${sessionId} 已删除，已撤销附件写入`);
      }
      return uri;
    });
  }

  /** 会话附件的地址拆成会话目录与文件名；不是 `attachments:/<目录>/<附件名>` 的没有 */
  function parse(uri: string): { name: string; file: string } | undefined {
    if (!uri.startsWith(`${ATTACHMENTS_ROOT}:/`)) return undefined;
    const { segments } = parseStorageUri(uri);
    if (segments.length !== 2 || !isAttachmentName(segments[1])) return undefined;
    return { name: segments[0], file: segments[1] };
  }

  const service: SessionAttachmentsService = {
    write: (sessionId, file, origin) => put(sessionId, file, origin),
    receive(sessionId, origin): AttachmentReceipt {
      prune();
      const carried: Carried = { sessionId, uris: new Set(), generation: sessions.generationOf(sessionId) };
      carrying.add(carried);
      return {
        store: file => put(sessionId, file, origin, carried),
        async handOver(message) {
          if (sessions.generationOf(sessionId) === carried.generation) {
            carried.message = message;
            return true;
          }
          carrying.delete(carried);
          const name = sessionDirName(sessionId);
          await inDir(name, async dir => {
            for (const uri of carried.uris) {
              const file = uri.slice(uri.lastIndexOf('/') + 1);
              if (dir.written.get(file) === carried.generation && !onTheWay(uri))
                await removeAttachment(name, dir, file);
            }
            await sweep(name, dir);
          });
          return false;
        },
        dropped() {
          carrying.delete(carried);
        },
      };
    },
    list(sessionId) {
      const name = sessionDirName(sessionId);
      return inDir(name, async () =>
        [...(await indexOf(name, (await entriesOf(dirUri(name))) ?? []))]
          .map(([file, meta]): SessionAttachment => ({ uri: `${dirUri(name)}/${file}`, ...meta }))
          .sort((a, b) => b.receivedAt - a.receivedAt),
      );
    },
    async get(uri) {
      const at = parse(uri);
      if (!at) return undefined;
      return inDir(at.name, async () => {
        const entries = await entriesOf(dirUri(at.name));
        // 文件被移走后仍可凭旁边的元信息清理这一份。同名目录不当作附件。
        if (entries?.some(entry => entry.isDirectory && entry.name === at.file)) return undefined;
        const meta = await readMeta(`${dirUri(at.name)}/${at.file}.json`);
        return meta && { uri: `${dirUri(at.name)}/${at.file}`, ...meta };
      });
    },
    async remove(uri) {
      const at = parse(uri);
      if (!at) return false;
      return inDir(at.name, async dir => {
        const removed = await removeAttachment(at.name, dir, at.file);
        await sweep(at.name, dir);
        return removed;
      });
    },
  };

  /** 清目录 name 里元信息种类在 kinds 里的附件（四种都清时连同没有元信息的），不删还在路上的；回按种类删掉的份数 */
  async function clearDir(name: string, dir: Dir, kinds: readonly AttachmentKind[]) {
    const removed = zero();
    const entries = await entriesOf(dirUri(name));
    if (!entries) {
      dir.written.clear();
      dir.readme = null;
      return removed;
    }
    const all = ATTACHMENT_KINDS.every(kind => kinds.includes(kind));
    for (const entry of entries) {
      if (entry.isDirectory || !isAttachmentName(entry.name) || onTheWay(`${dirUri(name)}/${entry.name}`)) continue;
      const meta = await readMeta(`${dirUri(name)}/${entry.name}.json`);
      if (meta ? !kinds.includes(meta.kind) : !all) continue;
      if ((await removeAttachment(name, dir, entry.name)) && meta) removed[meta.kind]++;
    }
    await sweep(name, dir);
    return removed;
  }

  /**
   * /clear 与删会话时按 kinds 清指定会话或所有会话的附件，四种都清时包括没有合规元信息的附件。还在路上的不删。
   * 目录由 {@link sweep} 收尾，返回按种类删掉的份数
   */
  async function clear(sessionId: string | undefined, kinds: readonly AttachmentKind[]) {
    const removed = zero();
    const names =
      sessionId !== undefined
        ? [sessionDirName(sessionId)]
        : ((await entriesOf(`${ATTACHMENTS_ROOT}:/`)) ?? []).filter(e => e.isDirectory).map(e => e.name);
    for (const name of names) {
      const counts = await inDir(name, dir => clearDir(name, dir, kinds));
      for (const kind of ATTACHMENT_KINDS) removed[kind] += counts[kind];
    }
    return removed;
  }

  /** 删了会话：删除之前那一代还在路上的附件不再留，接着的清理照常删；删除开始之后收到的是新的一代，照旧在路上 */
  function forget(sessionId: string): void {
    for (const carried of carrying)
      if (carried.sessionId === sessionId && sessions.generationOf(sessionId) !== carried.generation)
        carrying.delete(carried);
  }

  /** 会话建档或改了名（标题、名字、场所）：它有附件目录时按此刻的样子改写说明；sessionIds 是它与它的各级子会话 */
  async function refresh(sessionIds: readonly string[]): Promise<void> {
    if (!storage.present) return;
    for (const sessionId of sessionIds) {
      const text = readmeOf(sessionId);
      const name = sessionDirName(sessionId);
      const known = dirs.get(name)?.readme;
      if (text === undefined || known === null || known === text) continue;
      await inDir(name, async dir => {
        if (dir.readme === undefined) dir.readme = (await entriesOf(dirUri(name))) ? '' : null;
        await writeReadme(name, dir, sessionId);
      });
    }
  }

  /**
   * 保留期与按收到时间清理时，逐目录读取元信息，移除已消失文件的写入记录。pick 从本次读到的合规附件里挑要删的。
   * 删除前元信息变了或还在路上的不删，目录由 {@link sweep} 收尾。signal 断开时不再往下清。返回删掉的附件
   */
  async function cleanEach(pick: (all: Item[]) => Item[], signal: AbortSignal): Promise<Item[]> {
    const all: Item[] = [];
    const entries = (await entriesOf(`${ATTACHMENTS_ROOT}:/`)) ?? [];
    // 根目录里消失的也在各自的队里核实，不能摘掉正在写入的目录。
    const names = new Set(entries.filter(entry => entry.isDirectory).map(entry => entry.name));
    for (const name of dirs.keys()) names.add(name);
    for (const name of names) {
      if (signal.aborted) return [];
      await inDir(name, async dir => {
        const entries = (await entriesOf(dirUri(name))) ?? [];
        const files = await indexOf(name, entries);
        const present = new Set(entries.map(entry => entry.name));
        for (const file of dir.written.keys()) if (!present.has(file)) dir.written.delete(file);
        for (const [file, meta] of files) all.push({ name, file, meta });
        if (!files.size && !signal.aborted) await sweep(name, dir);
      });
    }
    const doomed = new Map<string, Item[]>();
    for (const item of pick(all)) {
      const list = doomed.get(item.name);
      if (list) list.push(item);
      else doomed.set(item.name, [item]);
    }
    const removed: Item[] = [];
    for (const [name, items] of doomed) {
      if (signal.aborted) break;
      await inDir(name, async dir => {
        for (const item of items)
          if (
            isDeepStrictEqual(await readMeta(`${dirUri(name)}/${item.file}.json`), item.meta) &&
            !onTheWay(`${dirUri(name)}/${item.file}`) &&
            (await removeAttachment(name, dir, item.file))
          )
            removed.push(item);
        await sweep(name, dir);
      });
    }
    return removed;
  }

  /** 按保留期清一次：收到超过天数的删掉，剩下的总量超过上限时从最早收到的删起；还在路上的不删，也不算腾出了地方 */
  async function expire(signal: AbortSignal): Promise<void> {
    if (!storage.present || (retention.days <= 0 && retention.maxBytes <= 0)) return;
    await cleanEach(all => {
      all.sort((a, b) => a.meta.receivedAt - b.meta.receivedAt);
      const cutoff = retention.days > 0 ? Date.now() - retention.days * 86_400_000 : Number.NEGATIVE_INFINITY;
      let total = all.reduce((sum, { meta }) => sum + (meta.receivedAt < cutoff ? 0 : meta.size), 0);
      const doomed: Item[] = [];
      for (const item of all) {
        const expired = item.meta.receivedAt < cutoff;
        if (!expired && (retention.maxBytes <= 0 || total <= retention.maxBytes)) continue;
        if (onTheWay(`${dirUri(item.name)}/${item.file}`)) continue;
        if (!expired) total -= item.meta.size;
        doomed.push(item);
      }
      return doomed;
    }, signal);
  }

  /** 按收到时间清（/attachments clean）：收到时间在 [start, end) 里的删掉，还在路上的不删；回删掉的份数与合计字节数 */
  async function cleanBetween(start: number, end: number, signal: AbortSignal) {
    const removed = await cleanEach(
      all => all.filter(({ meta }) => meta.receivedAt >= start && meta.receivedAt < end),
      signal,
    );
    return { count: removed.length, bytes: removed.reduce((sum, { meta }) => sum + meta.size, 0) };
  }

  return { service, clear, forget, refresh, expire, cleanBetween };
}

/** 元信息的字段合规时交回只带这些字段的一份，否则没有 */
function validMeta(value: unknown): SessionAttachmentMeta | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { name, size, kind, format, from, sender, receivedAt } = value as Record<string, unknown>;
  const optional = (field: unknown) => field === undefined || typeof field === 'string';
  if (!(typeof size === 'number' && size >= 0 && typeof from === 'string' && Number.isFinite(receivedAt)))
    return undefined;
  if (!ATTACHMENT_KINDS.includes(kind as AttachmentKind) || !optional(name) || !optional(format) || !optional(sender))
    return undefined;
  return {
    ...(name === undefined ? {} : { name: name as string }),
    size,
    kind: kind as AttachmentKind,
    ...(format === undefined ? {} : { format: format as string }),
    from,
    ...(sender === undefined ? {} : { sender: sender as string }),
    receivedAt: receivedAt as number,
  };
}

/** 按内容判格式与扩展名：认得出的媒体格式、PDF、DOCX 带扩展名，旧版 Office 文档与 UTF-8 文本只有格式（扩展名取原文件名的） */
function detect(bytes: Uint8Array): { format?: string; ext?: string } {
  const media = detectMediaFormat(bytes.subarray(0, FILE_HEAD_BYTES));
  if (media) return { format: media.format, ext: media.ext };
  const doc = detectDocumentFormat(bytes);
  if (doc === 'PDF' || doc === 'DOCX') return { format: doc, ext: doc.toLowerCase() };
  if (doc === 'OLE') return { format: doc };
  return decodeUtf8Text(bytes) === null ? {} : { format: 'TEXT' };
}

/** 原文件名的扩展名（小写，只认 1 到 10 位字母数字）；没有或不合规时没有 */
function extOf(name: string | undefined): string | undefined {
  const base = baseName(name);
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : undefined;
}

/**
 * 文件名的前一段：原文件名去掉路径与扩展名，换掉不能用的字符，去掉首尾的点与空白，第一个点之前是保留设备名的在它后面加 `_`，
 * 过长截断；剩不下什么时用种类名
 */
function stemOf({ name, kind }: AttachmentInput): string {
  const base = baseName(name);
  const dot = base.lastIndexOf('.');
  const stem = (dot > 0 ? base.slice(0, dot) : base)
    .replace(UNSAFE_NAME, '_')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .replace(RESERVED_STEM, '$&_');
  return Array.from(stem).slice(0, STEM_MAX).join('') || kind;
}

/** 去掉路径：`/` 与 `\` 之后的最后一段 */
function baseName(name: string | undefined): string {
  return (name ?? '').split(/[/\\]/).pop() ?? '';
}

/** 内容 SHA-256 的前 16 位小写十六进制。存进来的字节都在普通的 ArrayBuffer 上（解码、读文件得来），不是共享内存 */
async function contentHash(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return Array.from(digest.subarray(0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
}
