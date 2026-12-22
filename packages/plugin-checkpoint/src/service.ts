import { AsyncLocalStorage } from 'node:async_hooks';
import { dirname, sep } from 'node:path';
import type {
  CheckpointChange,
  CheckpointService,
  CheckpointState,
  CheckpointTurn,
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
  type LocalStat,
  readLocalFileWithin,
  type StorageEntry,
} from '@aalis/api-storage';
import type { Logger, ServiceSelection } from '@aalis/core';
import { configError } from '@aalis/schema-config';
import { TextError, type TextRef, textOf, toSource, withText } from '@aalis/schema-i18n';
import { type Message, WellKnownMetadataKeys } from '@aalis/schema-message';
import { type CheckpointConfig, configSchema } from './config.js';
import { type PathState, type StateReader, stateOf, unchanged } from './path-state.js';
import { t } from './texts.js';

interface CheckpointFileRecord {
  /** 真实路径 */
  path: string;
  /** write=覆盖已有, write-new=新创建, delete=删除, rename=改名或移动, mkdir=新建的目录（回滚时已空才删） */
  action: 'write' | 'write-new' | 'delete' | 'rename' | 'mkdir';
  /** rename 的目标路径（回滚时原路移回）；别的动作没有 */
  toPath?: string;
  /** 备份文件名（相对于回合目录） */
  blob?: string;
  /** 原文件的权限位（有快照时）：写回删掉或移走的文件时照它新建 */
  mode?: number;
  /** 没有备份的原因（过大、读取失败、目录等），这一条不可回滚；回滚时原样放进 RollbackResult.errors */
  skipped?: TextRef;
}

/** 回滚要动的各路径（{@link actedOn}）的样子，按路径记；记的时候读不出的没有这一项 */
type PathStates = Record<string, PathState>;

/** 各贡献方的会话状态（checkpoint:state），按全局键记；没有值的没有这一项 */
type SessionStates = Record<string, unknown>;

/** 一轮的清单，提交时落盘为回合目录下的 manifest.json */
export interface TurnManifest {
  /** 回合 id，与 agent 的回合 id 相同 */
  turnId: string;
  sessionId: string;
  startedAt: number;
  files: CheckpointFileRecord[];
  /**
   * 这一轮对话消息的时间戳（只记属于这一轮的，见 persistTurn），删对话的回滚据此删除消息与向量条目；提交时没取到（抓取被拒、
   * 提供者撤回了登记）的没有这一项，与这一轮没有消息（空数组）分开
   */
  messageTimestamps?: number[];
  /** 这一轮结束时回滚要动的各路径的样子（提交时记下，之前为空），回滚前据此判它们之后被改过没有 */
  after: PathStates;
  /** 这一轮开始与结束时的会话状态记下了，在回合目录的 states.json 里（{@link TurnStates}）：清单常整批读，状态另放 */
  states?: true;
  /** 上一次回滚记下的撤销：回滚对文件做的改动与回滚完时的样子，备份在回合目录的 undo/blobs/ 下；撤销之后删掉 */
  undo?: { files: CheckpointFileRecord[]; after: PathStates };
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
  files: CheckpointFileRecord[];
  /** 各路径上记下的改动，按先后（移动在两端各有）；没做成、撤回了的拿掉。一个路径算不算备份过由它看出，不另记 */
  steps: Map<string, Step[]>;
  /** 排着的最后一次快照：一份记录里一次做一个，后到的等先到的备份完，才看得出靠不靠得上它 */
  tail: Promise<unknown>;
  /** 下一次改动的序号 */
  order: number;
  /** 备份文件计数器 */
  blobIndex: number;
  /** 一轮在结束时关上，撤销记录在回滚完时关上；关上之后的改动不记 */
  open: boolean;
}

/** 一次改动 */
interface Step {
  /** 这一份里的第几次 */
  order: number;
  /** 移走、删掉，或移来：这个路径与它下面的路径（`d` 不含 `dx`）上不再是之前备份过的那份 */
  replaces: boolean;
  /** 回滚这次改动靠的那一条：为它新记的，或同一路径上之前备份过、不必再备份时的那一条 */
  entry: CheckpointFileRecord;
  /** 存储为这次改动给的只读者：记下改完的样子经最近一次的读 */
  files: StateReader;
}

function recording(dir: string, files: CheckpointFileRecord[]): Recording {
  return { dir, files, steps: new Map(), tail: Promise.resolve(), order: 0, blobIndex: 0, open: true };
}

/** 最近一次动到 path 的改动：在它自己上的，或换掉了它哪一级上级的 */
function lastStep({ steps }: Recording, path: string): Step | undefined {
  let last = steps.get(path)?.at(-1);
  for (let dir = dirname(path), below = path; dir !== below; below = dir, dir = dirname(dir)) {
    const step = steps.get(dir)?.findLast(({ replaces }) => replaces);
    if (step && !(last && last.order > step.order)) last = step;
  }
  return last;
}

/** 进行中的回合：files 与 manifest.files 是同一个数组 */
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
  /** 正在回滚或撤销的回合（按回合目录记）：同一轮同一时刻只跑一个 */
  private readonly rewinding = new Set<string>();
  private readonly rangeRewinding = new Set<string>();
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
    const manifest: TurnManifest = { turnId, sessionId, startedAt: Date.now(), files: [], after: {} };
    const turn: ActiveTurn = { ...recording(this.turnDir(sessionId, turnId), manifest.files), manifest, received };
    this.running.set(turnId, turn);
    this.logger.debug(`checkpoint 回合开始 ${sessionId} turn=${turnId}`);
    try {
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
   * 进程退出前提交所有活跃回合，避免未结束回合丢失。几轮一起提交：每一轮同步进提交途中的表，先提交完的那一轮触发的回收不会把
   * 还没轮到的当成崩溃留下的删掉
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
   * 落盘一个回合：抓消息时间戳 + 记下回滚要动的各路径此刻的样子 + 落盘 manifest + 触发 GC。无改动则跳过。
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
    if (m.files.length === 0 && (!m.messageTimestamps || m.messageTimestamps.length === 0)) {
      this.logger.debug(`checkpoint 回合无改动，跳过 ${m.turnId}`);
      return;
    }
    m.after = await this.statesOf(turn);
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
    op: 'write' | 'delete' | 'rename' | 'mkdir',
    files: Pick<LocalFiles, 'stat' | 'createReadStream'>,
    toPath?: string,
    symlink?: boolean,
  ): Promise<(() => void) | undefined> {
    // 只记进写入所在的那一份记录：异步上下文带着的一轮还没结束、撤销记录所属的回滚还没完才算。回合外的改动（别的插件在后台的
    // 写入）不属于任何一份；回合里发起的异步任务在回合提交之后才写入的仍带着这一轮的上下文，改动也已不属于任何一轮。存储每次
    // 写入都会调到这里，这些写入先在这一步返回
    const rec = this.scope.getStore();
    if (!rec?.open) return;
    // 数据目录的 tmp 下（各会话的临时区）是临时文件：清理不经检查点，记了回滚只会报找不到。移动的一端在它外面就记：移进来的
    // 要能撤掉，移出去的要能移回
    if (this.inTmp(path) && (toPath === undefined || this.inTmp(toPath))) return;
    const step = rec.tail.then(() => this.record(rec, path, op, files, toPath, symlink));
    rec.tail = step.catch(() => {});
    return step;
  }

  /** 记下一次改动，交回撤回它的 */
  private async record(
    rec: Recording,
    path: string,
    op: 'write' | 'delete' | 'rename' | 'mkdir',
    files: StateReader,
    toPath: string | undefined,
    symlink: boolean | undefined,
  ): Promise<(() => void) | undefined> {
    if (!rec.open) return;
    // 同一路径这一轮只备份最早的原内容。被移走、删掉或移来的盖掉之后，这个路径与它下面的路径上的改动照一次新的记（写入不存在的
    // 路径就是新建），回滚逆序先撤掉它
    const last = lastStep(rec, path);
    const backed = last?.replaces ? undefined : last?.entry;
    let entry = backed;
    // rename 不能因去重被吞掉：同一回合里「先 write/改写 f，再把 f 移走」时补记一条不带 blob 的 rename（内容已由更早的条目备份，
    // 不重复备份）：LIFO 回滚先由它把目标移回源端，再由更早的 write/write-new 条目恢复原文或删除
    if (backed && op === 'rename') entry = { path, action: 'rename', toPath };
    entry ??= await this.snapshot(rec, path, op, files, toPath, symlink);
    if (entry !== backed) rec.files.push(entry);
    const step: Step = { order: rec.order++, replaces: op === 'delete' || op === 'rename', entry, files };
    const lists = (toPath === undefined ? [path] : [path, toPath]).map(at => {
      const list = rec.steps.get(at) ?? [];
      rec.steps.set(at, list);
      list.push(step);
      return list;
    });
    return () => {
      for (const list of lists) list.splice(list.indexOf(step), 1);
      // 同一路径上还有别的改动靠着的那一条留着
      if (!lists[0].some(other => other.entry === entry)) rec.files.splice(rec.files.indexOf(entry), 1);
    };
  }

  /** 改动之前的样子：有内容的备份下来，备份不了的写明原因 */
  private async snapshot(
    rec: Recording,
    path: string,
    op: 'write' | 'delete' | 'rename' | 'mkdir',
    files: StateReader,
    toPath: string | undefined,
    symlink: boolean | undefined,
  ): Promise<CheckpointFileRecord> {
    if (op === 'mkdir') return { path, action: 'mkdir' };
    // 删除、移动的是链接本身，读到的是它指到的内容：不备份，回滚时删掉的如实报回不去（不写成一份普通文件），移走的照常原路移回
    if (symlink) return { path, action: op, toPath, skipped: t('notSnapshotSymlink') };

    // 原内容经存储给的只读者读，超过上限的不读内容（data 是大小）；判过大小之后文件变大的，读到超过上限就停下，同样按过大记。
    // 只有「不存在」与「是目录」算没有原内容；「读不出来」必须与「本就不存在」区分：前者记成 write-new 的话，回滚会把一个回合开始前
    // 就存在、且没有备份的文件直接删掉（这个路径结束时的样子没变就删），所以读取失败的 write 记成 'write' + skipped，回滚时如实报
    // 「不可回滚」
    let original: { stat: LocalStat; data: Buffer | number } | null;
    try {
      const stat = await files.stat(path);
      const max = this.cfg.maxFileSize;
      original = stat.isDirectory
        ? null
        : { stat, data: stat.size > max ? stat.size : await readLocalFileWithin(files, path, max) };
    } catch (err) {
      if (!isStorageNotFound(err)) {
        this.logger.warn(`checkpoint 加载原文件失败 ${path}: ${(err as Error).message}`);
        return { path, action: op, toPath, skipped: t('notSnapshotUnreadable') };
      }
      original = null;
    }

    // 情况 1：write 且原文件不存在 → 标记为新创建（回滚时需要删除）；
    // 情况 2：delete/rename 拿不到内容（目录）→ 仍要记一条：
    //   否则目录递归删除零记录，UI 却照样渲染「回滚本轮对话（含文件）」并报回滚完成。
    //   rename 有 toPath 时回滚仍能原路移回；delete 则如实标为不可回滚。
    if (!original) {
      return op === 'write'
        ? { path, action: 'write-new' }
        : { path, action: op, toPath, skipped: t('notSnapshotDirectory') };
    }
    const { stat, data } = original;
    // 情况 3：过大 → 没读内容，记录为「skipped」
    if (typeof data === 'number') {
      return { path, action: op, toPath, skipped: t('tooLarge', { size: data, max: this.cfg.maxFileSize }) };
    }
    // 情况 4：正常快照
    const blobName = `${rec.blobIndex++}.bin`;
    await this.storage.writeFile(joinUri(rec.dir, `blobs/${blobName}`), data);
    return { path, action: op, toPath, blob: blobName, mode: stat.mode };
  }

  /** 在数据目录的 tmp 下（含它本身） */
  private inTmp(path: string): boolean {
    const { tmpDir } = this.cfg;
    return path === tmpDir || path.startsWith(tmpDir.endsWith(sep) ? tmpDir : `${tmpDir}${sep}`);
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
      for (const { path, action, toPath, blob } of manifest.files) {
        const key = toPath ?? path;
        // 新建的目录不是文件的改动
        if (action === 'mkdir' || changes.has(key)) continue;
        const original = async () => {
          if (action === 'write-new') return null;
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
    const selected = manifests.filter(
      m => m.messageTimestamps?.some(t => stamps.has(t)) || (m.files.length > 0 && m.startedAt >= target.startedAt),
    );
    const byId = new Map(selected.map(m => [m.turnId, m]));
    const ordered: string[] = [];
    for (const message of suffix) {
      const id = message.metadata?.[WellKnownMetadataKeys.TurnId];
      if (typeof id === 'string' && !ordered.includes(id)) ordered.push(id);
    }
    for (const m of selected.sort((a, b) => a.startedAt - b.startedAt || a.turnId.localeCompare(b.turnId))) {
      if (!ordered.includes(m.turnId)) ordered.push(m.turnId);
    }
    const complete =
      !ambiguousBoundary &&
      (scope === 'code' || target.states === true) &&
      ordered.every(id => byId.has(id)) &&
      selected.every(m => m.messageTimestamps !== undefined && (scope === 'chat' || m.files.every(f => !f.skipped))) &&
      !this.live().some(m => m.sessionId === sessionId);
    const revision = await this.historyHash({ targetTurnId, scope, history, manifests });
    return {
      revision,
      turnIds: ordered,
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
    if (this.rangeRewinding.has(sessionId))
      return { ...rollbackResult([{ path: '', reason: t('rewinding') }]), turnIds: [] };
    this.rangeRewinding.add(sessionId);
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
      if (scope !== 'chat') for (const m of [...manifests].reverse()) await this.rollbackFiles(m!, credential, result);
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
    } finally {
      this.rangeRewinding.delete(sessionId);
    }
  }

  async undoRange(sessionId: string, rangeId: string, credential?: ReachCredential): Promise<RangeRollbackResult> {
    let record:
      | {
          turnIds: string[];
          fileTurnIds: string[];
          messages: Message[];
          remainingHash?: string;
          states?: SessionStates;
        }
      | undefined;
    try {
      record = JSON.parse(String(await this.storage.readFile(this.rangeUndoUri(sessionId, rangeId)))) as typeof record;
    } catch {
      /* No durable undo record. */
    }
    if (
      !record ||
      !(await Promise.all(record.turnIds.map(id => this.getManifest(sessionId, id)))).every(Boolean) ||
      this.rangeRewinding.has(sessionId)
    )
      return {
        ...rollbackResult([{ path: '', reason: t('noUndo') }]),
        turnIds: [],
      };
    this.rangeRewinding.add(sessionId);
    const result: RangeRollbackResult = { ...rollbackResult(), turnIds: record.turnIds };
    /** 这次真写下的各条的时间戳 */
    const inserted: number[] = [];
    try {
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
        const undone = await this.undoRollback(sessionId, id, credential);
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
      this.rangeRewinding.delete(sessionId);
    }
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
    return this.exclusive(sessionId, turnId, async () => {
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
    return this.exclusive(sessionId, turnId, async () => {
      const manifest = await this.getManifest(sessionId, turnId);
      if (!manifest?.undo) return rollbackResult([{ path: '', reason: t('noUndo') }]);
      const undoDir = joinUri(this.turnDir(sessionId, turnId), 'undo');
      const result = rollbackResult();
      // 撤销不开记录：没有撤销的撤销
      await this.revert(manifest.undo, undoDir, credential, result);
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
    });
  }

  /** 同一轮的回滚与撤销同一时刻只跑一个，后到的回错误 */
  private async exclusive(
    sessionId: string,
    turnId: string,
    fn: () => Promise<RollbackResult>,
  ): Promise<RollbackResult> {
    const key = this.turnDir(sessionId, turnId);
    if (this.rewinding.has(key)) return rollbackResult([{ path: '', reason: t('rewinding') }]);
    this.rewinding.add(key);
    try {
      return await fn();
    } finally {
      this.rewinding.delete(key);
    }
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
    const undo = recording(joinUri(turnDir, 'undo'), []);
    // 写回按回滚方此刻能改的范围：经它的凭据开本机文件视图，写不了的照实报错，不另开后门
    await this.scope.run(undo, () =>
      this.revert({ files: manifest.files, after: manifest.after }, turnDir, credential, result),
    );
    undo.open = false;
    if (undo.files.length === 0) return;
    manifest.undo = { files: undo.files, after: await this.statesOf(undo) };
    try {
      await this.writeManifest(manifest);
      this._emitChanged(manifest.sessionId);
    } catch (err) {
      result.errors.push({ path: '', reason: t('undoNotSaved', { error: textOf(err) }) });
    }
  }

  /**
   * 按逆序撤掉 files 记下的改动，备份在 dir 下，经 credential 开的本机文件视图比与写回：没给凭据、开不出视图（存储不支持时开视图的
   * 调用就抛）的，每一条报进 errors，什么都不动。先逐个比要动的路径与 after 记下的样子：之后又被改过的进 conflicts，比不了的原因
   * 进 errors，牵涉它们的条目都不动
   */
  private async revert(
    { files, after }: { files: CheckpointFileRecord[]; after: PathStates },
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
      for (const file of [...files].reverse()) result.errors.push({ path: file.path, reason });
      return;
    }
    const held = new Set<string>();
    for (const path of actedOn(files)) {
      try {
        if (await unchanged(view, path, after[path])) continue;
        result.conflicts.push(path);
      } catch (err) {
        result.errors.push({ path, reason: textOf(err) });
      }
      held.add(path);
    }

    // 逆序撤销（LIFO）：同回合内后发生的改动先回退，否则先前条目的复原会被后来条目再次覆盖。
    // 例：`move a.txt -> b.txt` 后又改写 b.txt，正序回滚先把 b 移回 a，再把 b 的快照写回，
    // b.txt 又冒出来；逆序则先把 b 还原成改写前内容，再整体移回 a，磁盘回到回合开始的样子。
    for (const file of [...files].reverse()) {
      if (held.has(file.path) || (file.toPath !== undefined && held.has(file.toPath))) continue;
      try {
        if (file.action === 'write-new') {
          // 新创建的文件 → 删除。已不存在即期望状态已达成（本回合新建后又删掉：delete 条目被按路径
          // 去重吞掉，只剩这条 write-new），不算失败。
          try {
            await view.delete(file.path);
            result.deleted.push(file.path);
          } catch (delErr) {
            if (!isStorageNotFound(delErr)) throw delErr;
          }
        } else if (file.action === 'rename') {
          const toPath = file.toPath as string;
          // 改名/移动 → 优先原路移回：目录与超限大文件也能复原，且不会在目标端留一份重复。
          // 移不动（目标已被占、移动失败等）才回落到「写回源端 + 删目标」。
          try {
            await view.move(toPath, file.path);
            result.restored.push(file.path);
          } catch (moveErr) {
            if (!file.blob) throw moveErr;
            const data = await this.storage.readFile(joinUri(dir, `blobs/${file.blob}`));
            await view.writeFile(file.path, data, { mode: file.mode });
            result.restored.push(file.path);
            // 源端复原即算成功；删目标是善后动作，单独 try：目标已不在（ENOENT——别处已清）就是期望状态，才忽略；
            // 其它失败（权限被拒等）如实入 errors，也不谎报 deleted。
            try {
              await view.delete(toPath);
              result.deleted.push(toPath);
            } catch (delErr) {
              const reason = textOf(delErr);
              if (isStorageNotFound(delErr)) {
                this.logger.debug(`回滚善后：目标 ${toPath} 已不在，跳过删除: ${toSource(reason)}`);
              } else {
                result.errors.push({ path: toPath, reason });
              }
            }
          }
        } else if (file.action === 'mkdir') {
          // 这一轮建的目录：在它下面建的已先撤掉（逆序），空了才删；不在了、不是目录了、里面还有东西的（不是这一轮留下的，或已另
          // 报在 errors 里）不动，也不报。删在撤销记录之外：撤销写回文件时存储顺带把父目录建回来
          await this.scope
            .exit(() => view.rmdir(file.path))
            .catch(err => {
              if (!['ENOENT', 'ENOTDIR', 'ENOTEMPTY'].includes((err as { code?: string }).code ?? '')) throw err;
            });
        } else if (file.skipped) {
          // 跳过快照的，无法恢复
          result.errors.push({ path: file.path, reason: file.skipped });
        } else if (file.blob) {
          const data = await this.storage.readFile(joinUri(dir, `blobs/${file.blob}`));
          await view.writeFile(file.path, data, { mode: file.mode });
          result.restored.push(file.path);
        }
      } catch (err) {
        result.errors.push({ path: file.path, reason: textOf(err) });
      }
    }
  }

  /** 记下 rec 里回滚要动的各路径此刻的样子，经各自最近一次改动时的只读者读；读不出的不记（回滚时按改过处理）并告警 */
  private async statesOf(rec: Recording): Promise<PathStates> {
    const states: PathStates = {};
    for (const path of actedOn(rec.files)) {
      try {
        states[path] = await stateOf(rec.steps.get(path)!.at(-1)!.files, path);
      } catch (err) {
        this.logger.warn(`checkpoint 记不下 ${path} 此刻的样子: ${(err as Error).message}`);
      }
    }
    return states;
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
    let removedTurn = false;
    const remove = async (dir: StorageEntry) => {
      try {
        await this.storage.delete(dir.uri);
        removedTurn = true;
      } catch (err) {
        // 同一会话的几次清理撞在一起时可能删同一个回合，已不在就是删过了
        if (!isStorageNotFound(err)) this.logger.warn(`GC 删除回合 ${dir.name} 失败: ${(err as Error).message}`);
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
    if (removedTurn && !this.rangeRewinding.has(sessionId)) {
      const remaining = new Set((await this.turnDirs(sessionId)).map(d => d.name));
      const sessionDir = this.sessionDir(sessionId);
      const entries = await this.storage.list(sessionDir).then(
        x => x.entries,
        () => [] as StorageEntry[],
      );
      for (const entry of entries.filter(e => !e.isDirectory && e.name.startsWith('range-undo-'))) {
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
    // 别的会话相同）。列目录与删前一个时也会有会话用起来、提交完，逐个删之前现看：在用的，与重取的修改时间比排的时候晚的，都不删
    const lastUse = async (item: StorageEntry): Promise<number> => {
      const { entries } = await this.storage.list(item.uri).catch(() => ({ entries: [] }));
      return Math.max(...[item, ...entries].map(entry => Date.parse(entry.mtime)));
    };
    const inUse = ({ name }: StorageEntry): boolean =>
      [sessionId, ...this.live().map(m => m.sessionId), ...this.rangeRewinding].some(
        id => encodeSegment(id) === name,
      ) || [...this.rewinding].some(dir => dir.startsWith(`${joinUri(this.cfg.rootUri, name)}/`));
    const lastUsed = new Map<StorageEntry, number>();
    for (const item of sessions) lastUsed.set(item, await lastUse(item));
    sessions.sort((a, b) => lastUsed.get(b)! - lastUsed.get(a)!);
    let evicted = false;
    for (const item of sessions.slice(this.cfg.keepSessions)) {
      // 重取的前后各看一次：重取之前在用的可能在重取时提交完，重取时用起来的修改时间还没变
      if (inUse(item) || (await lastUse(item)) > lastUsed.get(item)! || inUse(item)) continue;
      evicted = true;
      try {
        await this.storage.delete(item.uri);
      } catch (err) {
        this.logger.warn(`GC 删除 ${item.name} 失败: ${(err as Error).message}`);
      }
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
    const sessionDir = this.sessionDir(sessionId);
    try {
      const listed = await this.storage.list(sessionDir);
      const count = listed.entries.filter(e => e.isDirectory).length;
      await this.storage.delete(sessionDir);
      this._emitChanged(sessionId);
      if (count > 0) this.logger.info(`checkpoint 清理 session=${sessionId} 共 ${count} 个 turn`);
      return count;
    } catch (err) {
      if (isStorageNotFound(err)) return 0;
      throw err;
    }
  }

  /**
   * 清掉全部会话的检查点，交回会话数。一个会话删不掉不拦住别的：删完能删的再抛出，一处原样抛出，几处合成一个挂着给人看的文字的
   * AggregateError。目录不在是没有检查点，列不出的抛出
   */
  async clearAll(): Promise<number> {
    let sessions: StorageEntry[];
    try {
      sessions = (await this.storage.list(this.cfg.rootUri)).entries.filter(e => e.isDirectory);
    } catch (err) {
      if (isStorageNotFound(err)) return 0;
      throw err;
    }
    const failures: unknown[] = [];
    for (const item of sessions) {
      try {
        await this.storage.delete(item.uri);
      } catch (err) {
        this.logger.warn(`checkpoint clearAll 删 ${item.name} 失败: ${(err as Error).message}`);
        failures.push(err);
      }
    }
    if (sessions.length > 0) {
      this.logger.info(`checkpoint 全量清理：${sessions.length} 个 session`);
      this._emitChanged();
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      const text = t('clearAllFailed', { count: failures.length });
      throw withText(new AggregateError(failures, text.source), text);
    }
    return sessions.length;
  }
}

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

/**
 * 回滚要动的路径：新建的、有备份的写入与删除、移动的两端；新建的目录与没有备份的条目不算。去重保序
 */
function actedOn(files: CheckpointFileRecord[]): string[] {
  const paths = files.flatMap(f =>
    f.action === 'rename' ? [f.path, f.toPath as string] : f.action === 'write-new' || f.blob ? [f.path] : [],
  );
  return [...new Set(paths)];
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
