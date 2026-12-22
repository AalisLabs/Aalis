import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  CheckpointChange,
  CheckpointService,
  CheckpointState,
  CheckpointTurn,
  MutationOutcome,
  MutationReader,
  RangePreview,
  RangeRollbackResult,
  RollbackResult,
  RollbackScope,
} from '@aalis/api-checkpoint';
import type { ContributionHandle } from '@aalis/api-contributions';
import type { MemoryService } from '@aalis/api-memory';
import type { ReachCredential } from '@aalis/api-reach';
import {
  type BoundStorage,
  isStorageNotFound,
  isStorageUri,
  type LocalFiles,
  type LocalItem,
  readLocalFileWithin,
  type StorageEntry,
} from '@aalis/api-storage';
import type { Logger, ServiceSelection } from '@aalis/core';
import { configError } from '@aalis/schema-config';
import { TextError, type TextRef, textOf, toSource, withText } from '@aalis/schema-i18n';
import { type Message, WellKnownMetadataKeys } from '@aalis/schema-message';
import { type CheckpointConfig, configSchema } from './config.js';
import { type FileChange, type Item, Ledger } from './ledger.js';
import { isInside } from './path-state.js';
import { type Recorded, revert } from './revert.js';
import { t } from './texts.js';

/** 各贡献方的会话状态（checkpoint:state），按全局键记；没有值的没有这一项 */
type SessionStates = Record<string, unknown>;

/** 一轮的清单，提交时落盘为回合目录下的 manifest.json */
export interface TurnManifest extends Recorded {
  /** 回合 id，与 agent 的回合 id 相同 */
  turnId: string;
  sessionId: string;
  startedAt: number;
  /**
   * 这一轮对话消息的时间戳（只记属于这一轮的，见 persistTurn），删对话的回滚据此删除消息与向量条目；提交时没取到（抓取被拒、
   * 提供者撤回了登记）的没有这一项，与这一轮没有消息（空数组）分开
   */
  messageTimestamps?: number[];
  /** 经视图做的各次改动，按先后；同一样东西只记最早的一次覆写 */
  files: FileChange[];
  /** 这一轮开始与结束时的会话状态记下了，在回合目录的 states.json 里（{@link TurnStates}）：清单常整批读，状态另放 */
  states?: true;
  /** 上一次回滚记下的撤销：回滚对文件做的改动与回滚完时的样子，备份在回合目录的 undo/blobs/ 下；撤销之后删掉 */
  undo?: Recorded;
}

/** 一轮开始与结束时的会话状态 */
interface TurnStates {
  before: SessionStates;
  after: SessionStates;
}

/** 一份改动记录：一轮，或一次回滚的撤销记录。beforeMutate 把改动记进异步上下文里还开着的那一份，备份写到它的目录下 */
interface Recording {
  /** 备份所在的目录：一轮是回合目录，撤销记录是回合目录下的 undo */
  dir: string;
  ledger: Ledger;
  /** 备份文件计数器 */
  blobIndex: number;
  /** 一轮在结束时关上，撤销记录在回滚完时关上；关上之后的改动不记 */
  open: boolean;
}

const recording = (dir: string, ledger = new Ledger()): Recording => ({ dir, ledger, blobIndex: 0, open: true });

/** 进行中的回合：清单的 files 与 items 就是 ledger 的 */
interface ActiveTurn extends Recording {
  manifest: TurnManifest;
  /** 这一轮收下的各条输入记在会话历史里的时间戳，提交时取：群里一到就记的输入不带回合 id，按回合 id 认不出 */
  received: () => number[];
  /** 这一轮开始时的会话状态；还没读完、没读成的没有 */
  before?: SessionStates;
}

interface ServiceConfig {
  rootUri: string;
  /** 数据目录的 tmp 的真实路径：它下面的改动不记 */
  tmpDir: string;
  maxFileSize: number;
  keepSessions: number;
  keepTurns: number;
}

/**
 * Checkpoint 服务实现
 *
 * 在一轮对话期间按真实路径记录经存储的本机文件视图做的写入、删除与移动（数据目录的 tmp 下的除外，见 beforeMutate），
 * 在改动发生前自动备份原始文件内容，使用户可以一键回滚整轮操作。备份与清单经存储的内部地址存放。
 *
 * 协作模型：
 * - plugin-storage-local 的本机文件视图在执行写入、删除、移动之前先探测 checkpoint 服务，
 *   在场就调它的 `beforeMutate(...)` 留一次快照机会。
 * - 回滚经回滚方交来的触及凭据开的本机文件视图写回，按凭据此刻的判定。回滚前比这一轮结束时记下的样子，之后又被改过的不动。
 * - 回滚文件在一份撤销记录里跑（与一轮同一个记法），可以撤销一次；撤销按同一规则比回滚完时记下的样子。
 * - 本插件在 `agent:turn:before` 里用 agent 给的 turnId 把这一轮包进 `runTurn`：回合的异步上下文里发生的改动
 *   记进这一轮，回合执行完毕（含被下游拦下、出错）即提交。
 * - 命令与外部工具的副作用不经存储，不在本服务保护范围内（回滚对话框写明）。
 */
export class CheckpointServiceImpl implements CheckpointService {
  /**
   * 进行中的回合，按 turnId 记。几轮可以同时在跑（不同会话的回合并发），
   * 改动按写入时所在的异步上下文归属到其中一轮，见 {@link scope}。
   */
  private readonly running = new Map<string, ActiveTurn>();
  /**
   * 改动记录的异步上下文：runTurn 里跑的一切（钩子、工具、它们触发的存储写入）都带着这一轮，回滚文件的写入带着它的撤销记录
   */
  private readonly scope = new AsyncLocalStorage<Recording>();
  /**
   * 已结束、提交还没返回的回合（提交途中），列改动与回收时照样算它们：会话管理记下这一轮结束、客户端据此重取改动，可能先于清单
   * 落盘（两边在 agent:turn:before 上的中间件谁在外层不定）
   */
  private readonly committing = new Set<TurnManifest>();
  /** 正在回滚或撤销的，按检查点目录：一轮的，范围的是整个会话的 */
  private readonly rewinding = new Map<string, Promise<unknown>>();
  /** 正在删的检查点目录：会话的与一轮的 */
  private readonly deleting = new Map<string, Promise<unknown>>();
  /** 读失败的告警记录：位置（会话目录或 manifest URI）→ 已告警过的原因 */
  private readonly readFailures = new Map<string, string>();

  constructor(
    private readonly cfg: ServiceConfig,
    private readonly logger: Logger,
    private readonly storage: BoundStorage,
    /** 此刻登记着的会话状态（checkpoint:state 的贡献） */
    private readonly states: () => ReadonlyArray<ContributionHandle<CheckpointState>>,
  ) {}

  // ──────────── 生命周期 ────────────

  /**
   * 在一轮里跑 fn：先读下此刻的会话状态，fn 的异步上下文里发生的存储改动记进这一轮，fn 结束（含抛错）即提交；received 在提交时交出这一轮收下的
   * 各条输入记在会话历史里的时间戳（不给时没有）。开始与结束在同一次调用里配对，同一会话并发的几轮互不结束对方。提交失败只
   * 告警：回复已经发出，这一轮只是不能回滚。
   */
  async runTurn<T>(
    turnId: string,
    sessionId: string,
    fn: () => Promise<T>,
    received: () => number[] = () => [],
  ): Promise<T> {
    const dir = this.turnDir(sessionId, turnId);
    const rec = recording(dir);
    const { files, items } = rec.ledger;
    const manifest: TurnManifest = { turnId, sessionId, startedAt: Date.now(), files, items, after: {} };
    const turn: ActiveTurn = { ...rec, manifest, received };
    this.running.set(turnId, turn);
    this.logger.debug(`checkpoint 回合开始 ${sessionId} turn=${turnId}`);
    try {
      // 不等的话，备份写进正在删的目录，一起没了
      await Promise.allSettled(touching(this.deleting, dir));
      turn.before = await this.captureStates(sessionId);
      return await this.scope.run(turn, fn);
    } finally {
      turn.open = false;
      // flushAll 可能已经提交过它（拆卸时回合还在跑）
      if (this.running.get(turnId) === turn) {
        this.running.delete(turnId);
        await this.commitTurn(turn).catch(err =>
          this.logger.warn(`checkpoint 提交回合失败: ${(err as Error).message}`),
        );
      }
    }
  }

  /**
   * 进程退出前提交所有活跃回合，避免未结束回合丢失；还在做的回滚、撤销与删除等它们做完，不然文件停在一半、撤销记录也没存下。几轮一起
   * 提交：每一轮同步进提交途中的表，先提交完的那一轮触发的回收不会把还没轮到的当成崩溃留下的删掉
   */
  async flushAll(): Promise<void> {
    const active = [...this.running.values()];
    this.running.clear();
    for (const turn of active) turn.open = false;
    await Promise.all(
      active.map(turn =>
        this.commitTurn(turn).catch(err => this.logger.warn(`flush 回合失败: ${(err as Error).message}`)),
      ),
    );
    await Promise.allSettled([...this.rewinding.values(), ...this.deleting.values()]);
  }

  /** 提交一个回合（{@link persistTurn}），途中记在 {@link committing} 里 */
  private async commitTurn(turn: ActiveTurn): Promise<void> {
    this.committing.add(turn.manifest);
    try {
      await this.persistTurn(turn);
    } finally {
      this.committing.delete(turn.manifest);
    }
  }

  /**
   * 落盘一个回合：抓消息时间戳 + 记下回滚要比的各路径此刻的样子 + 落盘 manifest + 触发 GC。无改动则跳过。
   * 消息只记属于这一轮的：这一轮收下的各条输入（received 交出的，不看时间），与这一轮开始之后（不设上界）元数据的回合 id 是这一轮
   * 的（工具调用组、回复、带回合 id 的出站记录与投递失败记录，经工具发出的也带它；IM 房间以外的会话里的输入与带来源的注入进了这一轮才记，也带）。同一段时间里别的来源的输入
   * 与别的回合的产出不记，回滚时不连带删掉
   */
  private async persistTurn(turn: ActiveTurn): Promise<void> {
    const m = turn.manifest;
    // 在持久化前抓取本轮对话的消息时间戳（供删对话的回滚使用）；即使无文件改动，只要有消息就持久化。
    // memory 的提供者自己撤回登记之后、本插件关完之前取不到它（访问句柄的成员就抛）：同样算抓取失败，改过文件的照写清单
    try {
      const memory = this._memory.use;
      // 从这一轮开始时的墙钟（放宽 200ms 容纳各方取时间的先后）读到末尾：这一轮写下的各条，存档给的时间戳不早于这一轮里的时刻，
      // 却可能远晚于结束时的墙钟（存档按会话错开，这个会话存着的最后一条晚于此刻时之后各条都排在它后面，如重启之前墙钟偏快、
      // 重启之后被校回），按结束时的墙钟截会漏掉
      // readEntries 从 after 排他起读，并把页尾同毫秒的整组读完；不必每轮扫全会话。
      const msgs: Message[] = [];
      let after = m.startedAt - 201;
      for (;;) {
        const page = await memory.readEntries(m.sessionId, { after, limit: 256 });
        if (!page.length) break;
        msgs.push(...page.map(entry => entry.message));
        const next = page[page.length - 1].message.timestamp;
        if (typeof next !== 'number' || next <= after) throw new Error('Invalid memory page timestamp');
        after = next;
        if (page.length < 256) break;
      }
      const ours = msgs.filter(({ metadata }) => metadata?.[WellKnownMetadataKeys.TurnId] === m.turnId);
      const stamps = ours.map(msg => msg.timestamp).filter((t): t is number => typeof t === 'number');
      m.messageTimestamps = [...new Set([...turn.received(), ...stamps])];
    } catch (err) {
      this.logger.warn(`抓取本轮消息时间戳失败: ${(err as Error).message}`);
    }
    // 没做成的这时才从记录里去掉
    m.after = await this.settle(turn);
    if (m.files.length === 0 && (!m.messageTimestamps || m.messageTimestamps.length === 0)) {
      this.logger.debug(`checkpoint 回合无改动，跳过 ${m.turnId}`);
      return;
    }
    const after = turn.before && (await this.captureStates(m.sessionId));
    if (turn.before && after) {
      const states: TurnStates = { before: turn.before, after };
      await this.storage.writeFile(this.statesUri(m), JSON.stringify(states));
      m.states = true;
    }
    await this.writeManifest(m);
    this.logger.info(`checkpoint 回合提交 turn=${m.turnId} 文件数=${m.files.length}`);
    // 能回滚的回合变了：回收跑完再告知，删掉的回合不在里面
    this.gc(m.sessionId)
      .catch(err => this.logger.warn(`checkpoint GC 失败: ${(err as Error).message}`))
      .then(() => this._emitChanged(m.sessionId));
  }

  /** 各贡献方此刻的会话状态；有一项读不出就抛错 */
  private async readStates(sessionId: string): Promise<SessionStates> {
    return Object.fromEntries(
      await Promise.all(this.states().map(async ({ key, spec }) => [key, await spec.read(sessionId)] as const)),
    );
  }

  /** 回合开始与结束时读会话状态：读不出的只告警，这一轮之后不能范围回滚对话 */
  private async captureStates(sessionId: string): Promise<SessionStates | undefined> {
    try {
      return await this.readStates(sessionId);
    } catch (err) {
      this.logger.warn(`checkpoint 读不出会话状态 ${sessionId}: ${toSource(textOf(err))}`);
      return undefined;
    }
  }

  /** 把 picked 选中的各项写回 values 里的值 */
  private async writeStates(
    sessionId: string,
    values: SessionStates,
    picked: (handle: ContributionHandle<CheckpointState>) => boolean = () => true,
  ): Promise<void> {
    for (const handle of this.states().filter(picked)) {
      try {
        await handle.spec.write(sessionId, values[handle.key]);
      } catch (err) {
        throw new TextError(t('stateNotRestored', { error: textOf(err) }), { cause: err });
      }
    }
  }

  private statesUri({ sessionId, turnId }: TurnManifest): string {
    return joinUri(this.turnDir(sessionId, turnId), 'states.json');
  }

  /** 这一轮开始与结束时的会话状态；没记下的为 undefined，记下了读不出的抛错 */
  private async statesOfTurn(manifest: TurnManifest): Promise<TurnStates | undefined> {
    if (!manifest.states) return undefined;
    return JSON.parse(String(await this.storage.readFile(this.statesUri(manifest), 'utf-8'))) as TurnStates;
  }

  // ──────────── beforeMutate ────────────

  async beforeMutate(
    path: string,
    op: 'write' | 'delete' | 'rename' | 'mkdir' | 'rmdir',
    files: MutationReader,
    toPath?: string,
  ): Promise<((outcome: MutationOutcome) => void) | undefined> {
    // 只记进写入所在的那一份记录：异步上下文带着的一轮还没结束、撤销记录所属的回滚还没完才算。回合外的改动（别的插件在后台的
    // 写入）不属于任何一份；回合里发起的异步任务在回合提交之后才写入的仍带着这一轮的上下文，改动也已不属于任何一轮。存储每次
    // 写入都会调到这里，这些写入先在这一步返回
    const rec = this.scope.getStore();
    if (!rec?.open) return;
    // 数据目录的 tmp 下（各会话的临时区）是临时文件：清理不经检查点，记了回滚只会报找不到。移动的一端在它外面就记：移进来的
    // 要能撤掉，移出去的要能移回
    const { tmpDir } = this.cfg;
    if (isInside(tmpDir, path) && (toPath === undefined || isInside(tmpDir, toPath))) return;
    return rec.ledger.record(files, path, op, toPath, there => this.backUp(rec, op, files, there));
  }

  /** 备份 there 这个文件此刻的内容，交回写进那一样的；备份不了的写入与删除写明原因 */
  private async backUp(rec: Recording, op: string, files: MutationReader, there: LocalItem): Promise<Partial<Item>> {
    const { path, size, mtime } = there;
    // 移走的没有备份也回得去：原路移回。记下此刻的大小与修改时间，这一轮结束时据此看它移走之后改过没有
    const without = (skipped: TextRef): Partial<Item> => (op === 'rename' ? { size, mtime } : { skipped });
    // 原内容经存储给的只读者读，超过上限的不读内容；判过大小之后文件变大的，读到超过上限就停下，同样按过大记
    const max = this.cfg.maxFileSize;
    let data: Buffer | number;
    try {
      data = size > max ? size : await readLocalFileWithin(files, path, max);
    } catch (err) {
      this.logger.warn(`checkpoint 加载原文件失败 ${path}: ${(err as Error).message}`);
      return without(t('notSnapshotUnreadable'));
    }
    if (typeof data === 'number') return without(t('tooLarge', { size: data, max }));
    const blob = `${rec.blobIndex++}.bin`;
    await this.storage.writeFile(joinUri(rec.dir, `blobs/${blob}`), data);
    return { blob };
  }

  // ──────────── 查询 ────────────

  /** 这个会话里有检查点的回合（清单已落盘的），按开始的时刻新到旧 */
  async turns(sessionId: string): Promise<CheckpointTurn[]> {
    return (await this.manifests(sessionId))
      .sort((a, b) => b.startedAt - a.startedAt)
      .map(m => ({
        turnId: m.turnId,
        files: m.files.length > 0,
        chat: (m.messageTimestamps?.length ?? 0) > 0,
        undo: m.undo !== undefined,
      }));
  }

  /** 还在跑的与提交途中的回合（各在一张表里，同一轮不会两边都有） */
  private live(): TurnManifest[] {
    return [...[...this.running.values()].map(turn => turn.manifest), ...this.committing];
  }

  /** 某会话已提交回合的清单，读不出来的回合跳过（并留痕） */
  private async manifests(sessionId: string): Promise<TurnManifest[]> {
    const manifests: TurnManifest[] = [];
    for (const dir of await this.turnDirs(sessionId)) {
      const manifest = await this.readManifest(joinUri(dir.uri, 'manifest.json'));
      if (manifest) manifests.push(manifest);
    }
    return manifests;
  }

  /** 某会话目录下的各回合目录（按地址读，不把目录名当回合 id 再编一遍）；列不出来的当作没有 */
  private async turnDirs(sessionId: string): Promise<StorageEntry[]> {
    const sessionDir = this.sessionDir(sessionId);
    try {
      const listed = await this.storage.list(sessionDir);
      this.readFailures.delete(sessionDir);
      return listed.entries.filter(e => e.isDirectory);
    } catch (err) {
      // 目录不存在即该会话还没有检查点；其它失败（storage 不在线、权限被拒）要留痕，不能静默成空列表
      this.readFailed(sessionDir, '列出回合失败', err);
      return [];
    }
  }

  getManifest(sessionId: string, turnId: string): Promise<TurnManifest | null> {
    return this.readManifest(joinUri(this.turnDir(sessionId, turnId), 'manifest.json'));
  }

  private async readManifest(uri: string): Promise<TurnManifest | null> {
    try {
      const raw = await this.storage.readFile(uri, 'utf-8');
      const manifest = JSON.parse(String(raw)) as TurnManifest;
      this.readFailures.delete(uri);
      return manifest;
    } catch (err) {
      // 不向上抛：列改动与回收时 manifests() 逐个读全会话的清单，一个坏 manifest 不能拖垮其余的。读失败与损坏要留痕
      this.readFailed(uri, '读取 manifest 失败', err);
      return null;
    }
  }

  /**
   * 读失败留痕：「不存在」不算失败；其它原因告警，但同一位置同一原因只记一次——每次列改动、列能回滚的回合、提交回合都要读这个
   * 会话的全部清单，storage 不在线或 manifest 损坏时不能每次都记一条。读通（或确认不存在）即清掉记录，之后再失败会再记。
   */
  private readFailed(location: string, what: string, err: unknown): void {
    if (isStorageNotFound(err)) {
      this.readFailures.delete(location);
      return;
    }
    const reason = err instanceof Error ? err.message : String(err);
    if (this.readFailures.get(location) === reason) return;
    this.readFailures.set(location, reason);
    this.logger.warn(`checkpoint ${what} ${location}: ${reason}`);
  }

  /**
   * 这个会话改过的路径，每个路径取最早的一次（见 CheckpointService.changes）。回合是清单已落盘的、还在跑的与提交途中的（清单还在
   * 落盘，或已写下而提交还没返回，同一轮只算一次）：后两种的改动在清单落盘之前就已记下、备份已写好
   */
  async changes(sessionId: string): Promise<CheckpointChange[]> {
    const all = [...(await this.manifests(sessionId)), ...this.live().filter(m => m.sessionId === sessionId)];
    const manifests = [...new Map(all.map(m => [m.turnId, m])).values()].sort((a, b) => a.startedAt - b.startedAt);
    const changes = new Map<string, CheckpointChange>();
    for (const manifest of manifests) {
      const turnDir = this.turnDir(sessionId, manifest.turnId);
      for (const { path, action, toPath, created, blob } of manifest.files) {
        const key = toPath ?? path;
        // 建与删的空目录不是文件的改动
        if (action === 'mkdir' || action === 'rmdir' || changes.has(key)) continue;
        const original = async () => {
          if (created) return null;
          if (blob === undefined) return undefined;
          return Buffer.from((await this.storage.readFile(joinUri(turnDir, `blobs/${blob}`))) as Uint8Array);
        };
        changes.set(key, { path, action, ...(toPath === undefined ? {} : { toPath }), original });
      }
    }
    return [...changes.values()];
  }

  // ──────────── 回滚 ────────────

  async previewRange(sessionId: string, targetTurnId: string, scope: RollbackScope): Promise<RangePreview> {
    const history = await this._memory.use.getFullHistory(sessionId, Infinity);
    const manifests = await this.manifests(sessionId);
    const target = manifests.find(m => m.turnId === targetTurnId);
    if (!target?.messageTimestamps?.length) throw new TextError(t('rangeTargetIncomplete'));
    const stampsOfTarget = new Set(target.messageTimestamps);
    const index = this.rangeStart(history, targetTurnId, stampsOfTarget);
    if (index < 0) throw new TextError(t('rangeTargetGone'));
    const boundary = history[index].timestamp;
    const boundaryGroup = history.filter(m => m.timestamp === boundary);
    const ambiguousBoundary =
      history.slice(0, index).some(m => m.timestamp === boundary) ||
      (boundaryGroup.length > 1 &&
        boundaryGroup.some(m => m.metadata?.[WellKnownMetadataKeys.TurnId] !== targetTurnId));
    const suffix = history.slice(index);
    const stamps = new Set(suffix.map(m => m.timestamp));
    const selected = manifests
      .filter(
        m => m.messageTimestamps?.some(t => stamps.has(t)) || (m.files.length > 0 && m.startedAt >= target.startedAt),
      )
      .sort((a, b) => a.startedAt - b.startedAt || a.turnId.localeCompare(b.turnId));
    /** 有消息在这一段里、却没有检查点的回合 */
    const missing = new Set<string>();
    for (const { metadata } of suffix) {
      const id = metadata?.[WellKnownMetadataKeys.TurnId];
      if (typeof id === 'string' && !selected.some(m => m.turnId === id)) missing.add(id);
    }
    const complete =
      !ambiguousBoundary &&
      (scope === 'code' || target.states === true) &&
      missing.size === 0 &&
      selected.every(
        m => m.messageTimestamps !== undefined && (scope === 'chat' || m.items.every(item => !item.skipped)),
      ) &&
      !this.live().some(m => m.sessionId === sessionId);
    const revision = await this.historyHash({ targetTurnId, scope, history, manifests });
    return {
      revision,
      turnIds: [...selected.map(m => m.turnId), ...missing],
      fileCount: new Set(selected.flatMap(m => m.files.map(f => f.toPath ?? f.path))).size,
      messageCount: suffix.length,
      complete,
    };
  }

  async rollbackRange(
    sessionId: string,
    targetTurnId: string,
    scope: RollbackScope,
    expectedRevision: string,
    credential?: ReachCredential,
  ): Promise<RangeRollbackResult> {
    const busy = { ...rollbackResult([{ path: '', reason: t('rewinding') }]), turnIds: [] };
    return this.exclusive<RangeRollbackResult>(this.sessionDir(sessionId), busy, async () => {
      let inProgress: RangeRollbackResult | undefined;
      try {
        const preview = await this.previewRange(sessionId, targetTurnId, scope);
        if (!preview.complete || preview.revision !== expectedRevision)
          return {
            ...rollbackResult([{ path: '', reason: t('rangeIncomplete') }]),
            turnIds: preview.turnIds,
          };
        const manifests = await Promise.all(preview.turnIds.map(id => this.getManifest(sessionId, id)));
        if (manifests.some(m => !m || (scope !== 'chat' && m.undo)))
          return {
            ...rollbackResult([{ path: '', reason: t('rangeUnavailable') }]),
            turnIds: preview.turnIds,
          };
        const result: RangeRollbackResult = { ...rollbackResult(), turnIds: preview.turnIds };
        inProgress = result;
        const memory = this._memory.use;
        const history = scope === 'code' ? [] : await memory.getFullHistory(sessionId, Infinity);
        const target = manifests.find(m => m!.turnId === targetTurnId)!;
        const start = this.rangeStart(history, targetTurnId, new Set(target.messageTimestamps));
        const removed = start < 0 ? [] : history.slice(start);
        // New history invalidates the preview before any file or message mutation.
        if ((await this.previewRange(sessionId, targetTurnId, scope)).revision !== expectedRevision)
          return {
            ...rollbackResult([{ path: '', reason: t('rangePreviewExpired') }]),
            turnIds: preview.turnIds,
          };
        const states = scope === 'code' ? undefined : await this.statesOfTurn(target);
        const rangeId = crypto.randomUUID();
        const undo = {
          turnIds: preview.turnIds,
          fileTurnIds: scope === 'chat' ? [] : manifests.filter(m => m!.files.length > 0).map(m => m!.turnId),
          messages: removed,
          ...(states && {
            remainingHash: await this.historyHash(history.slice(0, start)),
            states: await this.readStates(sessionId),
          }),
        };
        // Durable recovery must precede every destructive operation.
        await this.storage.writeFile(this.rangeUndoUri(sessionId, rangeId), JSON.stringify(undo));
        result.rangeId = rangeId;
        if (scope !== 'chat')
          for (const m of [...manifests].reverse()) await this.rollbackFiles(m!, credential, result);
        if (states && removed.length && result.errors.length === 0 && result.conflicts.length === 0) {
          if (JSON.stringify(await memory.getFullHistory(sessionId, Infinity)) !== JSON.stringify(history)) {
            result.errors.push({ path: '', reason: t('rangeHistoryChanged') });
          } else {
            const timestamps = removed.map(m => m.timestamp).filter((t): t is number => typeof t === 'number');
            try {
              await this.writeStates(sessionId, states.before);
              result.deletedMessages = await memory.deleteMessagesByTimestamps(sessionId, timestamps);
              result.removedMessages = removed;
              if (result.deletedMessages !== timestamps.length)
                result.errors.push({ path: '', reason: t('rangeHistoryChanged') });
              this._emitMessagesDeleted(sessionId, timestamps);
              this._emitHistoryChanged(sessionId);
            } catch (err) {
              result.errors.push({ path: '', reason: textOf(err) });
            }
          }
        }
        result.ok = result.errors.length === 0 && result.conflicts.length === 0;
        return result;
      } catch (err) {
        if (inProgress) {
          inProgress.errors.push({ path: '', reason: textOf(err) });
          inProgress.ok = false;
          return inProgress;
        }
        return { ...rollbackResult([{ path: '', reason: textOf(err) }]), turnIds: [] };
      }
    });
  }

  async undoRange(sessionId: string, rangeId: string, credential?: ReachCredential): Promise<RangeRollbackResult> {
    const noUndo = { ...rollbackResult([{ path: '', reason: t('noUndo') }]), turnIds: [] };
    return this.exclusive<RangeRollbackResult>(this.sessionDir(sessionId), noUndo, async () => {
      const result: RangeRollbackResult = { ...rollbackResult(), turnIds: [] };
      /** 这次真写下的各条的时间戳 */
      const inserted: number[] = [];
      try {
        const record:
          | {
              turnIds: string[];
              fileTurnIds: string[];
              messages: Message[];
              remainingHash?: string;
              states?: SessionStates;
            }
          | undefined = await this.storage
          .readFile(this.rangeUndoUri(sessionId, rangeId))
          .then(text => JSON.parse(String(text)))
          .catch(() => undefined);
        if (!record || !(await Promise.all(record.turnIds.map(id => this.getManifest(sessionId, id)))).every(Boolean))
          return noUndo;
        result.turnIds = record.turnIds;
        const memory = this._memory.use;
        if (record.messages.length) {
          const existing = await memory.getFullHistory(sessionId, Infinity);
          const removedStamps = new Set(record.messages.map(m => m.timestamp));
          const originals = new Map<string, number>();
          for (const m of record.messages) {
            const key = JSON.stringify(m);
            originals.set(key, (originals.get(key) ?? 0) + 1);
          }
          const hasUnexpected = existing.some(m => {
            if (!removedStamps.has(m.timestamp)) return false;
            const key = JSON.stringify(m);
            const left = originals.get(key) ?? 0;
            if (left === 0) return true;
            originals.set(key, left - 1);
            return false;
          });
          if (
            hasUnexpected ||
            (await this.historyHash(existing.filter(m => !removedStamps.has(m.timestamp)))) !== record.remainingHash
          )
            return {
              ...rollbackResult([{ path: '', reason: t('rangeUndoUnsafe') }]),
              turnIds: record.turnIds,
            };
        }
        for (const id of record.fileTurnIds) {
          if (!(await this.getManifest(sessionId, id))?.undo) continue;
          const undone = await this.undoTurn(sessionId, id, credential);
          result.restored.push(...undone.restored);
          result.deleted.push(...undone.deleted);
          result.errors.push(...undone.errors);
          result.conflicts.push(...undone.conflicts);
        }
        if (record.messages.length) {
          const existing = new Map<string, number>();
          for (const m of await memory.getFullHistory(sessionId, Infinity)) {
            const key = JSON.stringify(m);
            existing.set(key, (existing.get(key) ?? 0) + 1);
          }
          for (const message of record.messages) {
            const key = JSON.stringify(message);
            const left = existing.get(key) ?? 0;
            if (left > 0) existing.set(key, left - 1);
            else {
              await memory.saveMessage(sessionId, message);
              inserted.push(message.timestamp!);
            }
          }
        }
        if (record.states) await this.writeStates(sessionId, record.states);
        if (record.messages.length) this._emitHistoryChanged(sessionId);
        await this.storage.delete(this.rangeUndoUri(sessionId, rangeId));
        result.ok = result.errors.length === 0 && result.conflicts.length === 0;
        return result;
      } catch (err) {
        result.errors.push({ path: '', reason: textOf(err) });
        result.ok = false;
        return result;
      } finally {
        // 中途失败时也报已写下的：重试撤销只写还缺的，不会再报它们
        if (inserted.length) this._emitMessagesInserted(sessionId, inserted);
      }
    });
  }

  private rangeUndoUri(sessionId: string, rangeId: string): string {
    return joinUri(this.sessionDir(sessionId), `range-undo-${encodeSegment(rangeId)}.json`);
  }

  private rangeStart(history: readonly Message[], turnId: string, stamps: ReadonlySet<number>): number {
    return history.findIndex(
      m =>
        m.metadata?.[WellKnownMetadataKeys.TurnId] === turnId ||
        (typeof m.timestamp === 'number' && stamps.has(m.timestamp)),
    );
  }

  private async historyHash(value: unknown): Promise<string> {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async rollback(
    sessionId: string,
    turnId: string,
    scope: RollbackScope,
    credential?: ReachCredential,
  ): Promise<RollbackResult> {
    const busy = rollbackResult([{ path: '', reason: t('rewinding') }]);
    return this.exclusive(this.turnDir(sessionId, turnId), busy, async () => {
      const manifest = await this.getManifest(sessionId, turnId);
      if (!manifest) return rollbackResult([{ path: '', reason: t('noCheckpoint') }]);
      const withFiles = scope !== 'chat';
      // 再回滚文件会拿这一轮的备份盖掉回滚之后的样子，撤销记录也被冲掉
      if (withFiles && manifest.undo) return rollbackResult([{ path: '', reason: t('alreadyRewound') }]);
      const result = rollbackResult();
      if (withFiles) await this.rollbackFiles(manifest, credential, result);
      if (scope !== 'code') await this.deleteChat(manifest, result);
      result.ok = result.errors.length === 0;
      return result;
    });
  }

  async undoRollback(sessionId: string, turnId: string, credential?: ReachCredential): Promise<RollbackResult> {
    const busy = rollbackResult([{ path: '', reason: t('rewinding') }]);
    return this.exclusive(this.turnDir(sessionId, turnId), busy, () => this.undoTurn(sessionId, turnId, credential));
  }

  private async undoTurn(sessionId: string, turnId: string, credential?: ReachCredential): Promise<RollbackResult> {
    const manifest = await this.getManifest(sessionId, turnId);
    if (!manifest?.undo) return rollbackResult([{ path: '', reason: t('noUndo') }]);
    const undoDir = joinUri(this.turnDir(sessionId, turnId), 'undo');
    const result = rollbackResult();
    // 撤销不开记录：没有撤销的撤销
    await this.revertFiles(manifest.undo, undoDir, credential, result);
    // 只能撤销一次：比不了、写不成的也不留着重试，重试时撤销过的路径都成了「之后又被改过」
    delete manifest.undo;
    try {
      await this.writeManifest(manifest);
      this._emitChanged(sessionId);
      await this.storage.delete(undoDir).catch(err => {
        if (!isStorageNotFound(err)) {
          this.logger.warn(`checkpoint 删撤销记录的备份失败 ${undoDir}: ${(err as Error).message}`);
        }
      });
    } catch (err) {
      result.errors.push({ path: '', reason: t('undoNotCleared', { error: textOf(err) }) });
    }
    result.ok = result.errors.length === 0;
    return result;
  }

  /**
   * 在检查点目录 dir 上回滚或撤销：牵涉它的同一时刻只跑一个，后到的交回 busy。正在删的等删完，不然备份读到一半没了，撤销记录写进去
   * 一起被删；之后要删的等这一次做完
   */
  private async exclusive<T>(dir: string, busy: T, fn: () => Promise<T>): Promise<T> {
    if (touching(this.rewinding, dir).length > 0) return busy;
    const run = Promise.allSettled(touching(this.deleting, dir)).then(fn);
    this.rewinding.set(dir, run);
    try {
      return await run;
    } finally {
      this.rewinding.delete(dir);
    }
  }

  /**
   * 删掉检查点目录 dir（给了 remove 的由它删 dir 里要删的），已经不在的算删过了。牵涉它的回滚、撤销与先来的删除先做完：两次删叠在
   * 一起时，后一次列到的没了，存储报不存在、剩下的不删
   */
  private async discard(dir: string, remove = () => this.storage.delete(dir)): Promise<void> {
    const earlier = [...touching(this.rewinding, dir), ...touching(this.deleting, dir)];
    const run = Promise.allSettled(earlier)
      .then(remove)
      .catch(err => {
        if (!isStorageNotFound(err)) throw err;
      });
    this.deleting.set(dir, run);
    try {
      await run;
    } finally {
      if (this.deleting.get(dir) === run) this.deleting.delete(dir);
    }
  }

  /** dir 正在用着：有回滚、撤销在它上面跑，或正在删 */
  private busy(dir: string): boolean {
    return touching(this.rewinding, dir).length > 0 || touching(this.deleting, dir).length > 0;
  }

  /**
   * 回滚这一轮的文件：在一份撤销记录里跑，回滚经本机文件视图做的改动照写前快照记进去，备份在回合目录的 undo 下。改了文件的，
   * 记下改完的样子，连同改动写进清单的 undo
   */
  private async rollbackFiles(
    manifest: TurnManifest,
    credential: ReachCredential | undefined,
    result: RollbackResult,
  ): Promise<void> {
    const turnDir = this.turnDir(manifest.sessionId, manifest.turnId);
    const undo = recording(joinUri(turnDir, 'undo'), new Ledger(true));
    // 写回按回滚方此刻能改的范围：经它的凭据开本机文件视图，写不了的照实报错，不另开后门
    await this.scope.run(undo, () => this.revertFiles(manifest, turnDir, credential, result));
    undo.open = false;
    const { items } = undo.ledger;
    if (items.length === 0) return;
    manifest.undo = { items, after: await this.settle(undo) };
    try {
      await this.writeManifest(manifest);
      this._emitChanged(manifest.sessionId);
    } catch (err) {
      result.errors.push({ path: '', reason: t('undoNotSaved', { error: textOf(err) }) });
    }
  }

  /**
   * 撤掉一份记录里的改动（{@link revert}），备份在 dir 下，经 credential 开的本机文件视图比与写回：没给凭据、开不出视图（存储不支持时开
   * 视图的调用就抛）的，每一条报进 errors，什么都不动
   */
  private async revertFiles(
    record: Recorded,
    dir: string,
    credential: ReachCredential | undefined,
    result: RollbackResult,
  ): Promise<void> {
    let view: LocalFiles | undefined;
    let reason: string | TextRef = t('noCredential');
    try {
      view = credential && this.storage.local(credential);
    } catch (err) {
      reason = textOf(err);
    }
    if (!view) {
      for (const { home, at } of record.items) result.errors.push({ path: home ?? at, reason });
      return;
    }
    const read = async (blob: string) =>
      Buffer.from((await this.storage.readFile(joinUri(dir, `blobs/${blob}`))) as Uint8Array);
    await revert(record, view, { read, max: this.cfg.maxFileSize }, result);
  }

  /** 收尾一份记录（{@link Ledger.settle}），记不下的告警 */
  private settle({ ledger }: Recording): Promise<Recorded['after']> {
    return ledger.settle((path, err) =>
      this.logger.warn(`checkpoint 记不下 ${path} 此刻的样子: ${(err as Error).message}`),
    );
  }

  private writeManifest(manifest: TurnManifest): Promise<void> {
    const uri = joinUri(this.turnDir(manifest.sessionId, manifest.turnId), 'manifest.json');
    return this.storage.writeFile(uri, JSON.stringify(manifest, null, 2));
  }

  // ──────────── 依赖注入 ────────────
  /** 插件构造服务之后当即调 setDeps 注入，用到之前总在 */
  private _memory!: ServiceSelection<MemoryService>;
  private _emitMessagesDeleted!: (sessionId: string, timestamps: number[]) => void;
  private _emitMessagesInserted!: (sessionId: string, timestamps: number[]) => void;
  private _emitHistoryChanged!: (sessionId: string) => void;
  private _emitChanged!: (sessionId?: string) => void;

  /**
   * 注入 memory 引用（每次用时解析当前提供者；提交回合时取消息时间戳、删对话）与事件发出器：删对话的两个，撤销范围回滚放回消息的
   * memory:messages-inserted，与能回滚的回合变了的 checkpoint:changed（不带会话是哪个会话都可能变了）
   */
  setDeps(deps: {
    memory: ServiceSelection<MemoryService>;
    emitMessagesDeleted: (sessionId: string, timestamps: number[]) => void;
    emitMessagesInserted: (sessionId: string, timestamps: number[]) => void;
    emitHistoryChanged: (sessionId: string) => void;
    emitChanged: (sessionId?: string) => void;
  }): void {
    this._memory = deps.memory;
    this._emitMessagesDeleted = deps.emitMessagesDeleted;
    this._emitMessagesInserted = deps.emitMessagesInserted;
    this._emitHistoryChanged = deps.emitHistoryChanged;
    this._emitChanged = deps.emitChanged;
  }

  // ──────────── 删对话 ────────────

  /** 按清单记的时间戳删这一轮的对话消息，通知向量条目跟着删、前端刷新历史；删不成的原因进 errors */
  private async deleteChat(manifest: TurnManifest, result: RollbackResult): Promise<void> {
    const { sessionId, messageTimestamps: timestamps } = manifest;
    if (timestamps === undefined) {
      result.errors.push({ path: '', reason: t('messagesNotCaptured') });
      return;
    }
    // 这一轮没有消息
    if (timestamps.length === 0) return;

    // memory 取不到时（提供者自己撤回了登记）访问句柄的成员就抛：与删除失败一样报在结果里，文件回滚已经做完
    try {
      const memory = this._memory.use;
      // 删之前按时间先后逐条读出要删的各条，交给调用方：按整段时间一次读会被记忆后端的条数上限截断，这一轮的输入可能远早于它结束，
      // 中间夹着的别的消息多了，靠后的就读不到
      const removed: Message[] = [];
      for (const at of [...timestamps].sort((a, b) => a - b)) {
        removed.push(...(await memory.getMessagesBySessionRange(sessionId, at, at)));
      }
      const states = await this.statesOfTurn(manifest);
      if (states) {
        const { before, after } = states;
        const now = await this.readStates(sessionId);
        const same = (key: string, a: SessionStates, b: SessionStates) =>
          JSON.stringify(a[key]) === JSON.stringify(b[key]);
        // 与文件同一规则：这一轮改过、之后没再变的才写回；从消息算出来的可能算进了这一轮，总是退回
        await this.writeStates(
          sessionId,
          before,
          ({ key, spec }) => spec.derived === true || (!same(key, before, after) && same(key, now, after)),
        );
      }
      result.deletedMessages = await memory.deleteMessagesByTimestamps(sessionId, timestamps);
      result.removedMessages = removed;
    } catch (err) {
      result.errors.push({ path: '', reason: t('deleteMessagesFailed', { error: textOf(err) }) });
      return;
    }

    // 通知向量插件清理同时间戳的向量条目
    try {
      this._emitMessagesDeleted(sessionId, timestamps);
    } catch (err) {
      this.logger.warn(`emit memory:messages-deleted 失败: ${(err as Error).message}`);
    }
    // 通知前端刷新历史
    try {
      this._emitHistoryChanged(sessionId);
    } catch (err) {
      this.logger.warn(`emit history:changed 失败: ${(err as Error).message}`);
    }
  }

  // ──────────── GC ────────────

  /**
   * 提交回合后清理这个会话：没有清单的回合目录（进程崩溃或被杀时在跑的回合只落下了备份）删掉，清单读不出的留着排查；超出
   * keepTurns 的最旧回合连同备份删掉。会话目录超出 keepSessions 时删最旧的会话，备份还要用的跳过。每次提交
   * 都读一遍这个会话的清单（最多 keepTurns + 1 份），GC 在提交后异步跑，不拖回合
   */
  private async gc(sessionId: string): Promise<void> {
    const sessionDir = this.sessionDir(sessionId);
    let removedTurn = false;
    // 正在回滚、撤销的留给下一次提交
    const remove = async (dir: StorageEntry) => {
      const uri = joinUri(sessionDir, dir.name);
      if (this.busy(uri)) return;
      try {
        await this.discard(uri);
        removedTurn = true;
      } catch (err) {
        this.logger.warn(`GC 删除回合 ${dir.name} 失败: ${(err as Error).message}`);
      }
    };
    const dirs = await this.turnDirs(sessionId);
    // 在跑的与提交途中的回合还没有清单，不删。列出之后再看这两张表：列出时已有目录、此刻又不在表里的回合已经提交完，清单在就读得到
    const live = new Set(this.live().map(m => encodeSegment(m.turnId)));
    const committed: Array<{ dir: StorageEntry; startedAt: number }> = [];
    for (const dir of dirs.filter(d => !live.has(d.name))) {
      const uri = joinUri(dir.uri, 'manifest.json');
      const manifest = await this.readManifest(uri);
      if (manifest) committed.push({ dir, startedAt: manifest.startedAt });
      // 读不出的（损坏、权限被拒，readManifest 已告警）留着；确认不存在才删
      else if (await this.storage.stat(uri).then(() => false, isStorageNotFound)) {
        this.logger.info(`checkpoint 清掉没有清单的回合目录 ${dir.name}`);
        await remove(dir);
      }
    }
    if (this.cfg.keepTurns > 0) {
      committed.sort((a, b) => b.startedAt - a.startedAt);
      for (const { dir } of committed.slice(this.cfg.keepTurns)) await remove(dir);
    }
    // Undo files contain removed chat text. Drop them when retention has removed
    // any checkpoint they depend on, rather than retaining private history forever.
    if (removedTurn) {
      const remaining = new Set((await this.turnDirs(sessionId)).map(d => d.name));
      const entries = await this.storage.list(sessionDir).then(
        x => x.entries,
        () => [] as StorageEntry[],
      );
      for (const entry of entries.filter(isRangeUndo)) {
        try {
          const record = JSON.parse(String(await this.storage.readFile(entry.uri))) as { turnIds?: string[] };
          if (record.turnIds?.every(id => remaining.has(encodeSegment(id)))) continue;
          await this.storage.delete(entry.uri);
        } catch (err) {
          this.logger.warn(`checkpoint 清理范围撤销记录失败 ${entry.uri}: ${toSource(textOf(err))}`);
        }
      }
    }
    if (this.cfg.keepSessions <= 0) return;
    let sessions: StorageEntry[];
    try {
      sessions = (await this.storage.list(this.cfg.rootUri)).entries.filter(e => e.isDirectory);
    } catch {
      return;
    }
    if (sessions.length <= this.cfg.keepSessions) return;

    // 淘汰最近一次提交最早的。会话目录的修改时间只在新增回合时变，按它排的话，开得早、刚跑完的一轮会当成最旧：取回合目录里
    // 最晚的修改时间，提交写清单时会变。备份还要用的会话不淘汰：有回合在跑、在提交或在回滚的，与刚提交的这一个（修改时间可能与
    // 别的会话相同）；正在淘汰的不再删一次。列目录与删前一个时也会有会话用起来、提交完，逐个删之前现看：在用的，与重取的修改时间
    // 比排的时候晚的，都不删
    const lastUse = async (item: StorageEntry): Promise<number> => {
      const { entries } = await this.storage.list(item.uri).catch(() => ({ entries: [] }));
      return Math.max(...[item, ...entries].map(entry => Date.parse(entry.mtime)));
    };
    const inUse = ({ name }: StorageEntry): boolean =>
      [sessionId, ...this.live().map(m => m.sessionId)].some(id => encodeSegment(id) === name) ||
      this.busy(joinUri(this.cfg.rootUri, name));
    const lastUsed = new Map<StorageEntry, number>();
    for (const item of sessions) lastUsed.set(item, await lastUse(item));
    sessions.sort((a, b) => lastUsed.get(b)! - lastUsed.get(a)!);
    let evicted = false;
    for (const item of sessions.slice(this.cfg.keepSessions)) {
      // 重取的前后各看一次：重取之前在用的可能在重取时提交完，重取时用起来的修改时间还没变
      if (inUse(item) || (await lastUse(item)) > lastUsed.get(item)! || inUse(item)) continue;
      evicted = true;
      await this.discard(joinUri(this.cfg.rootUri, item.name)).catch(err =>
        this.logger.warn(`GC 删除 ${item.name} 失败: ${(err as Error).message}`),
      );
    }
    // 回收按目录删，不把目录名反解回会话 id：按哪个会话都可能变了告知
    if (evicted) this._emitChanged();
  }

  /** 会话的检查点目录 */
  private sessionDir(sessionId: string): string {
    return joinUri(this.cfg.rootUri, encodeSegment(sessionId));
  }

  private turnDir(sessionId: string, turnId: string): string {
    return joinUri(this.sessionDir(sessionId), encodeSegment(turnId));
  }

  // ──────────── 会话级清理 ────────────
  // 与 plugin-commands / plugin-session-manager 的 memory:clear 调度对齐，
  // 避免 /clear 与 deleteSession 后 checkpoint 目录泄露。
  /** 清掉这个会话的检查点，交回清掉的回合数；目录不在是没有检查点，别的失败抛出 */
  async clearSession(sessionId: string): Promise<number> {
    const count = await this.discardSession(this.sessionDir(sessionId));
    if (count > 0) {
      this._emitChanged(sessionId);
      this.logger.info(`checkpoint 清理 session=${sessionId} 共 ${count} 个 turn`);
    }
    return count;
  }

  /**
   * 清掉全部会话的检查点，交回会话数。一个要等的（在回滚）、删不掉的不拦住别的。目录不在是没有检查点，列不出的抛出
   */
  async clearAll(): Promise<number> {
    const dirs = await this.sessionDirs();
    try {
      await this.inEach(dirs, dir => this.discardSession(dir));
    } finally {
      if (dirs.length > 0) {
        this.logger.info(`checkpoint 全量清理：${dirs.length} 个 session`);
        this._emitChanged();
      }
    }
    return dirs.length;
  }

  /** 各会话的目录里一起删，都删过了才抛出删不掉的：一处的原样抛出，几处的合成一个挂着给人看的文字的 AggregateError */
  private async inEach(dirs: string[], remove: (dir: string) => Promise<unknown>): Promise<void> {
    const failures: unknown[] = [];
    await Promise.all(
      dirs.map(dir =>
        remove(dir).catch(err => {
          this.logger.warn(`checkpoint 清理 ${dir} 失败: ${(err as Error).message}`);
          failures.push(err);
        }),
      ),
    );
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      const text = t('clearAllFailed', { count: failures.length });
      throw withText(new AggregateError(failures, text.source), text);
    }
  }

  /** 各会话的检查点目录 */
  private async sessionDirs(): Promise<string[]> {
    try {
      const { entries } = await this.storage.list(this.cfg.rootUri);
      return entries.filter(e => e.isDirectory).map(e => joinUri(this.cfg.rootUri, e.name));
    } catch (err) {
      if (isStorageNotFound(err)) return [];
      throw err;
    }
  }

  /** 删掉一个会话的检查点目录，交回删掉的回合数。它有回合在跑、在提交的，那几轮的备份还要用，只删别的 */
  private async discardSession(dir: string): Promise<number> {
    let count = 0;
    await this.discard(dir, async () => {
      const { entries } = await this.storage.list(dir);
      const live = this.live().filter(m => this.sessionDir(m.sessionId) === dir);
      const gone = entries.filter(({ name }) => !live.some(m => encodeSegment(m.turnId) === name));
      if (live.length === 0) await this.storage.delete(dir);
      else await Promise.all(gone.map(({ name }) => this.storage.delete(joinUri(dir, name))));
      count = gone.filter(e => e.isDirectory).length;
    });
    return count;
  }

  /**
   * 消息历史要清掉时：回滚到会话末尾的恢复记录里有删掉的原文，等正在做的回滚与撤销做完，删掉这些记录，清掉的不再放得回来。不给会话的是
   * 全部会话
   */
  async forgetRanges(sessionId?: string): Promise<void> {
    const dirs = sessionId === undefined ? await this.sessionDirs() : [this.sessionDir(sessionId)];
    await this.inEach(dirs, dir =>
      this.discard(dir, async () => {
        const { entries } = await this.storage.list(dir);
        await Promise.all(entries.filter(isRangeUndo).map(({ name }) => this.storage.delete(joinUri(dir, name))));
      }),
    );
  }
}

/** 会话的检查点目录里，回滚到会话末尾的恢复记录 */
const isRangeUndo = ({ name, isDirectory }: StorageEntry): boolean => !isDirectory && name.startsWith('range-undo-');

/** 一份回滚结果；带着错误的 ok 为 false */
function rollbackResult(errors: RollbackResult['errors'] = []): RollbackResult {
  return {
    ok: errors.length === 0,
    restored: [],
    deleted: [],
    errors,
    conflicts: [],
    deletedMessages: 0,
    removedMessages: [],
  };
}

/** 牵涉 dir 的各项：记在它自己上的、装着它的与它里面的 */
function touching<T>(dirs: ReadonlyMap<string, T>, dir: string): T[] {
  return [...dirs]
    .filter(([at]) => `${dir}/`.startsWith(`${at}/`) || at.startsWith(`${dir}/`))
    .map(([, value]) => value);
}

function joinUri(base: string, rel: string): string {
  const b = base.endsWith('/') ? base : `${base}/`;
  return `${b}${rel.replace(/^\/+/, '')}`;
}

/**
 * 会话 id、回合 id 转成目录名，一一对应：只留小写字母、数字与 -，其余每个 UTF-16 码元（含 _、. 与大写字母）写成 _ 加四位十六进制，
 * _ 只作转义的起头。不含大写，大小写不敏感的文件系统上不撞；不含 .，id 为 . 或 .. 时不成路径段
 */
function encodeSegment(s: string): string {
  return s.replace(/[^a-z0-9-]/g, c => `_${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** tmpDir 是数据目录的 tmp 的真实路径 */
export function normalizeConfig(cfg: CheckpointConfig, tmpDir: string): ServiceConfig {
  return {
    rootUri: resolveRootUri(cfg.rootDir),
    tmpDir,
    maxFileSize: Math.max(1024, cfg.maxFileSize),
    keepSessions: Math.max(0, Math.floor(cfg.keepSessions)),
    keepTurns: Math.max(0, Math.floor(cfg.keepTurns)),
  };
}

/** rootDir 只接受 storage URI；留空使用默认值，非 URI 在副作用前拒绝。 */
function resolveRootUri(input: string): string {
  const s = input.trim();
  if (!s) return configSchema.rootDir.default;
  if (!isStorageUri(s)) {
    throw configError(t('rootDirNotUri'));
  }
  return s;
}
