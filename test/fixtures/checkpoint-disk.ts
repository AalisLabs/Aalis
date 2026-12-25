import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { expect } from 'vitest';
import type { CheckpointState } from '../../packages/api-checkpoint/src/index.js';
import type { ContributionHandle } from '../../packages/api-contributions/src/index.js';
import type { ReachCredential } from '../../packages/api-reach/src/index.js';
import type { LocalItem, MutationRecorder } from '../../packages/api-storage/src/index.js';
import { CheckpointServiceImpl } from '../../packages/plugin-checkpoint/src/service.js';
import { readEntriesOf } from './memory-entries.js';
import { webStream } from './web-stream.js';

/** checkpoint 自己的备份与清单所在的存储地址 */
export const CHECKPOINT_ROOT = 'ws:/checkpoints';

/** 数据目录的 tmp（真实路径）：它下面的改动不记 */
export const TMP_DIR = '/d/tmp';

/** 回滚时交的凭据：替身只认它是同一个对象 */
export const CREDENTIAL = Object.freeze({}) as ReachCredential;

/**
 * 一份内存「磁盘」+ storage 的假实现，配一个直接构造的 checkpoint 服务。磁盘的键：checkpoint 自己的备份与清单是存储地址，
 * 用户文件是真实路径。存储地址的各方法不快照；`local(credential)` 交出本机文件视图，它的写入、删除与移动复刻 storage-local
 * 的写前快照（每次实际改动前调 beforeMutate，做完报给它），`local(credential, record)` 交出的改动前调的是 record，两者的方法都经
 * `files`，换掉它的方法两边都换。`opened` 记下开视图用的凭据。
 * `unreadable` 里的路径「存在但读不出来」：读取（含按流读）抛错；`warns` 收集服务记的告警。记忆替身里没有消息：提交时这一轮的
 * 消息时间戳只有 runTurn 的 received 交出的，用例要别的记忆时另调 setDeps。
 * 用例里的会话与回合 id 只用小写字母、数字与 `-`：这样的 id 目录名就是它本身，soleTurnId、manifestOf 与 blobOf 照 id 拼地址。
 */
export function makeCheckpointService({
  keepTurns = 0,
  keepSessions = 0,
  states = [],
}: {
  keepTurns?: number;
  keepSessions?: number;
  /** 登记着的会话状态（checkpoint:state 的贡献） */
  states?: ContributionHandle<CheckpointState>[];
} = {}) {
  const disk = new Map<string, string>();
  const unreadable = new Set<string>();
  const opened: ReachCredential[] = [];
  let svc: CheckpointServiceImpl;

  // 不给编码时交回纯 Uint8Array（存储契约只承诺它），不交 Buffer
  const read = async (key: string, encoding?: 'utf-8' | 'utf8') => {
    if (unreadable.has(key)) throw new Error('EACCES: permission denied');
    const cur = disk.get(key);
    if (cur === undefined) throw Object.assign(new Error(`ENOENT: ${key}`), { code: 'ENOENT' });
    return encoding ? cur : new Uint8Array(Buffer.from(cur));
  };
  /** 删目录连同其下全部文件（GC 删回合与会话目录、视图删目录） */
  const remove = (key: string) => {
    const inside = [...disk.keys()].filter(other => other.startsWith(`${key}/`));
    if (!disk.delete(key) && inside.length === 0) throw Object.assign(new Error(`ENOENT: ${key}`), { code: 'ENOENT' });
    for (const other of inside) disk.delete(other);
    for (const other of [key, ...inside]) ids.delete(other);
  };
  /** 文件的编号，第一次看到时给：移动时跟着走，删掉、经视图写过之后在那里的是另一个 */
  const ids = new Map<string, string>();
  const idOf = (path: string) => {
    const id = ids.get(path) ?? crypto.randomUUID();
    ids.set(path, id);
    return id;
  };
  const move = (from: string, to: string) => {
    const cur = disk.get(from);
    if (cur === undefined) throw Object.assign(new Error(`ENOENT: ${from}`), { code: 'ENOENT' });
    if (disk.has(to)) throw new Error(`目标已存在：${to}`);
    disk.set(to, cur);
    disk.delete(from);
    ids.set(to, idOf(from));
    ids.delete(from);
  };

  /** 这一次调用改动前要调的，用掉就清：用例在换掉的方法里另做的改动不算它的 */
  const calling = new AsyncLocalStorage<{ record?: MutationRecorder }>();
  // 照 storage-local：做之前交快照，交出这个视图、原内容经它读，做完报给它；回合外的写入由 checkpoint 跳过
  const recorded = async (path: string, op: 'write' | 'delete' | 'rename', step: () => void, toPath?: string) => {
    const call = calling.getStore();
    const report = await (call?.record?.(path, op, files, toPath) ?? svc.beforeMutate(path, op, files, toPath));
    if (call) call.record = undefined;
    try {
      step();
    } catch (err) {
      await report?.('undone');
      throw err;
    }
    await report?.('done');
  };

  const files = {
    /** 有这个键是文件（权限位一律 644），有以它加 / 开头的键是目录；unreadable 里的照样取得到属性、读内容抛错 */
    lstat: async (path: string) => {
      const cur = disk.get(path);
      if (cur !== undefined)
        return {
          path,
          id: idOf(path),
          nlink: 1,
          birthtime: '',
          isDirectory: false,
          size: Buffer.byteLength(cur),
          mode: 0o644,
        } as LocalItem;
      if ([...disk.keys()].some(key => key.startsWith(`${path}/`)))
        return { path, id: path, birthtime: '', isDirectory: true } as LocalItem;
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    },
    writeFile: async (path: string, data: string | Uint8Array) => {
      await recorded(path, 'write', () => {
        disk.set(path, typeof data === 'string' ? data : Buffer.from(data).toString());
        ids.delete(path);
      });
      return path;
    },
    /** 内存磁盘没有空目录：文件的上级随它有、随它没 */
    mkdir: async (path: string) => path,
    readFile: read,
    createReadStream: async (path: string) => webStream([await read(path)]),
    delete: async (path: string) => {
      await recorded(path, 'delete', () => remove(path));
    },
    /** 内存磁盘没有空目录：有这个键是文件，有以它加 / 开头的键是不空的目录，都没有是不存在 */
    rmdir: async (path: string) => {
      const code = disk.has(path)
        ? 'ENOTDIR'
        : [...disk.keys()].some(key => key.startsWith(`${path}/`))
          ? 'ENOTEMPTY'
          : 'ENOENT';
      throw Object.assign(new Error(`${code}: ${path}`), { code });
    },
    move: async (from: string, to: string) => {
      await recorded(from, 'rename', () => move(from, to), to);
      return { from, to };
    },
  };

  const storage = {
    writeFile: async (uri: string, data: string | Uint8Array) => {
      disk.set(uri, typeof data === 'string' ? data : Buffer.from(data).toString());
    },
    readFile: read,
    delete: async (uri: string) => remove(uri),
    move: async (from: string, to: string) => move(from, to),
    list: async (dirUri: string) => {
      const prefix = dirUri.endsWith('/') ? dirUri : `${dirUri}/`;
      const names = new Map<string, boolean>();
      for (const key of disk.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf('/');
        const name = slash === -1 ? rest : rest.slice(0, slash);
        names.set(name, names.get(name) === true || slash !== -1);
      }
      return {
        entries: [...names].map(([name, isDirectory]) => ({ name, isDirectory, uri: `${prefix}${name}` })),
      };
    },
    /** 有这个键是文件，有以它加 / 开头的键是目录，都没有抛「不存在」；unreadable 里的抛权限被拒 */
    stat: async (uri: string) => {
      if (unreadable.has(uri)) throw new Error('EACCES: permission denied');
      const mtime = new Date().toISOString();
      if (disk.has(uri)) return { isDirectory: false, size: Buffer.byteLength(disk.get(uri) as string), mtime };
      if ([...disk.keys()].some(key => key.startsWith(`${uri}/`))) return { isDirectory: true, size: 0, mtime };
      throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
    },
    local: (credential: ReachCredential, record?: MutationRecorder) => {
      opened.push(credential);
      if (!record) return files;
      return new Proxy(files, {
        get:
          (_, method: keyof typeof files) =>
          (...args: unknown[]) =>
            calling.run({ record }, () => (files[method] as (...args: unknown[]) => unknown)(...args)),
      });
    },
  };

  const warns: string[] = [];
  const logger = { debug() {}, info() {}, warn: (msg: string) => void warns.push(msg), error() {} };
  const cfg = { rootUri: CHECKPOINT_ROOT, tmpDir: TMP_DIR, maxFileSize: 1024 * 1024, keepSessions, keepTurns };
  /** 同真的登记表：每次交出此刻登记着的，之后停用的不从里面去掉 */
  const collect = () => [...states];
  svc = new CheckpointServiceImpl(cfg, logger as never, storage as never, collect, new AbortController().signal);
  svc.setDeps({
    memory: { use: { readEntries: readEntriesOf([]) } } as never,
    emitMessagesDeleted() {},
    emitMessagesInserted() {},
    emitHistoryChanged() {},
    emitChanged() {},
  });
  return { svc, disk, storage, files, opened, unreadable, warns };
}

/** 取某会话唯一一个已落盘回合的 turnId */
export function soleTurnId(disk: Map<string, string>, sessionId: string): string {
  const prefix = `${CHECKPOINT_ROOT}/${sessionId}/`;
  const ids = [...disk.keys()].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length).split('/')[0]);
  const uniq = [...new Set(ids)];
  expect(uniq).toHaveLength(1);
  return uniq[0] as string;
}

/** 某回合的清单 */
export function manifestOf(disk: Map<string, string>, sessionId: string, turnId: string) {
  return JSON.parse(disk.get(`${CHECKPOINT_ROOT}/${sessionId}/${turnId}/manifest.json`) ?? 'null') as {
    files: Array<{ path: string; action: string; toPath?: string; blob?: string }>;
  } | null;
}

/** 某回合 manifest 里某个文件条目对应的备份内容 */
export function blobOf(disk: Map<string, string>, sessionId: string, turnId: string, path: string): string | undefined {
  const blob = manifestOf(disk, sessionId, turnId)?.files.find(f => f.path === path)?.blob;
  return blob === undefined ? undefined : disk.get(`${CHECKPOINT_ROOT}/${sessionId}/${turnId}/blobs/${blob}`);
}
