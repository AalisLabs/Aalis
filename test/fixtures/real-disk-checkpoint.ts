import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, vi } from 'vitest';
import { checkpoint, type RollbackResult, type RollbackScope } from '../../packages/api-checkpoint/src/index.js';
import { type BoundStorage, type LocalFiles, storage as storageService } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import { CheckpointServiceImpl } from '../../packages/plugin-checkpoint/src/service.js';
import { realOf } from '../../packages/plugin-reach/src/host-dirs.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import { type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import { type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { provideHostPaths } from './host-paths.js';
import { readEntriesOf } from './memory-entries.js';
import { fullCredential, isolatedCredential } from './reach.js';

/** 一个目录下的样子：路径对内容，目录以 / 结尾、内容是 null，链接的内容写成「-> 指到的」 */
export type Tree = Record<string, string | null>;

function treeOf(dir: string, prefix = ''): Tree {
  const tree: Tree = {};
  for (const name of readdirSync(dir).sort()) {
    const at = join(dir, name);
    const stat = lstatSync(at);
    if (stat.isSymbolicLink()) tree[`${prefix}${name}`] = `-> ${readlinkSync(at)}`;
    else if (stat.isDirectory()) Object.assign(tree, { [`${prefix}${name}/`]: null }, treeOf(at, `${prefix}${name}/`));
    else tree[`${prefix}${name}`] = readFileSync(at, 'utf-8');
  }
  return tree;
}

/**
 * 临时目录里的真实磁盘，配本地存储插件与一个直接构造的检查点服务（记忆里只有 chat 的各轮写的消息），开着 tier 档凭据的本机文件视图
 * （隔离档只放行工作目录）。用例里的路径都相对工作目录；命令对文件做的改动用 node:fs 直接做
 */
export async function realDiskCheckpoint(tier: 'full' | 'isolated' = 'full') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-cp-disk-')));
  const work = join(base, 'work');
  mkdirSync(work);
  const app = new App({ logger: silentLogger() });
  provideHostPaths(app, base);
  await app.plugins.register(storageLocalPlugin, {});
  const storage: BoundStorage = app.bind({ storage: storageService }).storage.use;
  const warnings: string[] = [];
  const svc = new CheckpointServiceImpl(
    {
      rootUri: 'data:/checkpoints',
      tmpDir: await storage.resolveLocalPath('tmp:/'),
      maxFileSize: 1024,
      keepSessions: 0,
      keepTurns: 0,
    },
    { ...silentLogger(), warn: (text: string) => warnings.push(text) } as never,
    storage,
    () => [],
    new AbortController().signal,
  );
  const history: Message[] = [];
  svc.setDeps({
    memory: {
      use: {
        readEntries: readEntriesOf(history),
        getFullHistory: async () => [...history],
        getMessagesBySessionRange: async (_: string, from: number, to: number) =>
          history.filter(({ timestamp }) => (timestamp as number) >= from && (timestamp as number) <= to),
        saveMessage: async (_: string, message: Message) => {
          history.push(message);
          history.sort((a, b) => (a.timestamp as number) - (b.timestamp as number));
        },
        deleteMessagesByTimestamps: async (_: string, stamps: number[]) => {
          const kept = history.filter(message => !stamps.includes(message.timestamp as number));
          return history.splice(0, history.length, ...kept).length - kept.length;
        },
      },
    } as never,
    emitMessagesDeleted() {},
    emitMessagesInserted() {},
    emitHistoryChanged() {},
    emitChanged() {},
  });
  app.bind({ provide }).provide.use(checkpoint, svc);
  const credential =
    tier === 'full' ? fullCredential() : isolatedCredential(work, path => realOf(path, process.platform));
  const view: LocalFiles = storage.local(credential);
  const at = (rel: string) => join(work, rel);
  /** 工作目录里的路径报成相对的 */
  const relative = (path: string) => path.slice(work.length + 1);

  /** 回滚或撤销之后的样子与报出来的。again 是这次范围回滚还能再撤销 */
  const outcome = ({ errors, conflicts, blockedBy, rangeId, ...result }: RollbackResult & { rangeId?: string }) => {
    restored = result.restored.map(relative);
    reasons = errors.map(error => toSource<string | TextRef>(error.reason));
    return {
      tree: treeOf(work),
      errors: errors.map(error => relative(error.path)),
      conflicts: conflicts.map(relative),
      ...(blockedBy && { blockedBy }),
      ...(rangeId && { again: true }),
    };
  };
  let restored: string[] = [];
  let reasons: string[] = [];

  let range = '';
  let turns = 0;
  /** 最近的一轮：每一轮一个会话，提交时不用重读之前各轮的清单 */
  const latest = () => [`s${turns}`, 't1'] as const;

  return {
    storage,
    svc,
    credential,
    /** 检查点记的告警 */
    warnings,
    at,
    /** 各方法的路径相对工作目录 */
    files: {
      write: (path: string, data: string) => view.writeFile(at(path), data),
      move: (from: string, to: string, options?: Parameters<typeof view.move>[2]) =>
        view.move(at(from), at(to), options),
      delete: (path: string) => view.delete(at(path)),
      mkdir: (path: string) => view.mkdir(at(path)),
      rmdir: (path: string) => view.rmdir(at(path)),
    },
    /** 不经视图建一个文件，连同上级目录 */
    put(path: string, content: string) {
      mkdirSync(dirname(at(path)), { recursive: true });
      writeFileSync(at(path), content);
    },
    /** 工作目录（或 dir 这个目录）此刻的样子 */
    tree: (dir = '.') => treeOf(at(dir)),
    /** 跑一轮；rollback 与 undo 对的是最近的一轮 */
    async turn(body: () => Promise<unknown>) {
      turns++;
      // Linux 上建立时间几毫秒一格，删了再建的又常是同一个编号：这一轮之前就有的，要早过一格
      if (process.platform === 'linux') await new Promise(resolve => setTimeout(resolve, 10));
      const [sessionId, turnId] = latest();
      await svc.runTurn(turnId, sessionId, async () => void (await body()));
    },
    /** 在同一个会话里跑一轮，这一轮写一条消息 */
    async chat(turnId: string, body: () => Promise<unknown>) {
      const timestamp = Math.max(Date.now(), (history.at(-1)?.timestamp ?? 0) + 1);
      await svc.runTurn(turnId, 'chat', async () => {
        history.push({
          role: 'user',
          content: turnId,
          timestamp,
          metadata: { [WellKnownMetadataKeys.TurnId]: turnId },
        });
        await body();
      });
      // 下一轮的开始时刻与消息都晚于这一轮
      await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(timestamp));
    },
    /** 从 turnId 这一轮回滚到会话末尾：预览说能不能执行，执行后的样子，与留下的消息 */
    async rollbackFrom(turnId: string, scope: RollbackScope) {
      const { complete, revision } = await svc.previewRange('chat', turnId, scope);
      const { rangeId, ...ranged } = await svc.rollbackRange('chat', turnId, scope, revision, credential);
      range = rangeId ?? '';
      return { complete, ...outcome(ranged), messages: history.map(message => message.content) };
    },
    /** chat 的对话里此刻有哪几轮说的话 */
    said: () => history.map(message => message.content),
    /** 从 turnId 这一轮回滚到会话末尾会怎样：能不能执行，要回滚几个文件 */
    async previewFrom(turnId: string, scope: RollbackScope) {
      const { complete, fileCount } = await svc.previewRange('chat', turnId, scope);
      return { complete, fileCount };
    },
    /** 单独回滚、撤销 chat 里的一轮的文件 */
    rollbackTurn: async (turnId: string) => outcome(await svc.rollback('chat', turnId, 'code', credential)),
    undoTurn: async (turnId: string) => outcome(await svc.undoRollback('chat', turnId, credential)),
    /** 撤销最近一次回滚到会话末尾 */
    undoFrom: async () => outcome(await svc.undoRange('chat', range, credential)),
    /** 最近的一轮记下了改动 */
    recorded: async () => (await svc.getManifest(...latest())) !== null,
    rollback: async () => outcome(await svc.rollback(...latest(), 'code', credential)),
    /** 最近一次回滚或撤销报的复原了的 */
    restored: () => restored,
    /** 最近一次回滚或撤销报的各个错误的原因 */
    reasons: () => reasons,
    undo: async () => outcome(await svc.undoRollback(...latest(), credential)),
    async close() {
      await app.stop();
      rmSync(base, { recursive: true, force: true });
    },
  };
}
