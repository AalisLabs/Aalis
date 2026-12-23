import { AsyncLocalStorage } from 'node:async_hooks';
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
  type LocalItem,
  type MutationReader,
  type MutationRecorder,
  readLocalFileWithin,
  type StorageEntry,
} from '@aalis/api-storage';
import type { Logger, ServiceSelection } from '@aalis/core';
import { configError } from '@aalis/schema-config';
import { TextError, type TextRef, textOf, toSource, withText } from '@aalis/schema-i18n';
import {
  type ArchivedForward,
  buildAttachmentRefMatcher,
  type Message,
  parseAttachmentRefs,
  readableMentions,
  WellKnownMetadataKeys,
  withForwards,
} from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import { type CheckpointConfig, configSchema } from './config.js';
import {
  afterRollbacks,
  changedAt,
  type FileChange,
  type Item,
  isRolledBack,
  Ledger,
  rolledBackAt,
  sharing,
} from './ledger.js';
import { isInside, look } from './path-state.js';
import { type Recorded, revert } from './revert.js';
import { t } from './texts.js';
import {
  assertListed,
  type Backup,
  type Change,
  type ChangeRecord,
  isChanged,
  lineage,
  NO_VERSION,
} from './versions.js';

/** 各贡献方的会话状态（checkpoint:state），按全局键记；没有值的没有这一项 */
type SessionStates = Record<string, unknown>;
/** 登记着的会话状态 */
type States = ReadonlyArray<ContributionHandle<CheckpointState>>;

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
  /** 经视图做的各次改动，按先后；同一样东西只记最早的一次覆写，恢复旧版本的另记（每次都新存一份备份） */
  files: FileChange[];
  /** 收尾时看 after 的样子之前的时刻；还没收尾的没有 */
  settledAt?: number;
  /** 这一轮开始与结束时的会话状态记下了，在回合目录的 states.json 里（{@link TurnStates}）：清单常整批读，状态另放 */
  states?: true;
  /** 检查点在这一轮途中停下（停用、重载、停机），只记到那时；那之后还有没有没记下的见 {@link CheckpointServiceImpl.missed} */
  cut?: true;
  /**
   * 上一次回滚记下的撤销：回滚对文件做的改动与回滚完时的样子，备份在回合目录的 undo/blobs/ 下；撤销完删掉，有几处没撤销成时留着那几处。
   * 回滚时什么都没动的也记（{@link isRolledBack}）。rolledAt 是回滚完的时刻，这个会话里一次比一次晚。rolledBack 是那时还回滚着、又与这一轮
   * 动过同一处的各轮（{@link sharing}），撤销时靠它看先后（{@link blocking}）。partial 是有没回滚成的。undone 是已经撤销过了，之后又被改
   * 过的几处没撤成：files 里留着回滚换掉的那几份与两次移动的，给旧版本用
   */
  undo?: Recorded & {
    files: FileChange[];
    rolledAt: number;
    rolledBack: string[];
    partial?: true;
    undone?: true;
  };
  /** 撤销时动过文件的几次回滚，各从什么时刻回滚着、到什么时刻撤销：之前某一刻它回滚着没有，看这里（{@link rolledBackAt}） */
  rewound?: Array<{ from: number; to: number }>;
}

type RolledBack = TurnManifest & { undo: NonNullable<TurnManifest['undo']> };

/**
 * 撤销 turn 之前要先动哪一轮；撤得了的没有。撤销从那次回滚完的样子撤起，所以它回滚之前就有、又与它动过同一处的各轮，回滚没回滚都要与那时
 * 一样：后来才回滚的先撤销它，那时回滚着、后来撤销了的先回滚它。有几轮的，从最近变的一轮起：先变的压在它下面，还动不了。
 *
 * 那次回滚之后才开始的一轮不算：它改的是回滚之后的样子，撤销时同别的改动一样逐处比。清理掉的、再回滚时一处都没动的不挡：等不来它。
 */
function blocking({ turnId, undo: { rolledAt, rolledBack } }: RolledBack, turns: readonly TurnManifest[]) {
  const [by] = turns
    .filter(turn =>
      isRolledBack(turn)
        ? turn.startedAt < rolledAt && turn.undo.rolledBack.includes(turnId) && !rolledBackAt(turn, rolledAt)
        : rolledBack.includes(turn.turnId) && (!turn.undo || turn.undo.undone) && rolledBackAt(turn, rolledAt),
    )
    .sort((a, b) => changedAt(b) - changedAt(a));
  return by && { turn: by, first: isRolledBack(by) ? ('undo' as const) : ('rollback' as const) };
}

/** 一条输入里发言人自己写的话：存档另记了的用那一份（引用与附件的描述不在里面），附件与转发的占位去掉，@ 写成名字 */
function spokenIn({ content, metadata }: Message): string {
  const { SpokenContent, Forwards } = WellKnownMetadataKeys;
  const spoken = metadata?.[SpokenContent];
  const forwards = metadata?.[Forwards] as readonly ArchivedForward[] | undefined;
  const said = withForwards(
    readableMentions(typeof spoken === 'string' ? spoken : (content ?? '')),
    forwards?.map(({ id }) => ({ id, content: '' })),
  );
  return parseAttachmentRefs(said).reduce(
    (rest, { kind, ref }) => rest.replace(buildAttachmentRefMatcher(kind, ref), ''),
    said,
  );
}

/** 刚做完的一次回滚或撤销的时刻：取 now，不比 turns 里先前的各次晚就往后挪。同一毫秒里做的、时钟往回拨过的也分得出先后 */
const later = (turns: readonly TurnManifest[], now: number): number =>
  Math.max(
    now,
    ...turns
      .flatMap(({ undo, rewound = [] }) => [undo?.rolledAt ?? 0, ...rewound.map(({ to }) => to)])
      .map(at => at + 1),
  );

/** 一轮开始与结束时的会话状态 */
interface TurnStates {
  before: SessionStates;
  after: SessionStates;
}

/** 一份改动记录：一轮，或一次回滚的撤销记录 */
interface Recording {
  /** 备份所在的目录：一轮是回合目录，撤销记录是回合目录下的 undo */
  dir: string;
  ledger: Ledger;
  /** 备份文件计数器 */
  blobIndex: number;
}

const recording = (dir: string, ledger = new Ledger()): Recording => ({ dir, ledger, blobIndex: 0 });

/** 进行中的回合：清单的 files 与 items 就是 ledger 的 */
interface ActiveTurn extends Recording {
  manifest: TurnManifest;
  /** 改动还记进来；这一轮结束了、检查点关了的不记 */
  open: boolean;
  /** 这一轮收下的各条输入记在会话历史里的时间戳，提交时取：群里一到就记的输入不带回合 id，按回合 id 认不出 */
  received: () => number[];
  /** 这一轮开始时的会话状态；还没读完、没读成的没有 */
  before?: SessionStates;
}

/** 这里正在跑的一轮：runTurn 里跑的一切（钩子、工具、它们触发的存储写入）都带着它，换了一个检查点服务也认得出 */
const scope = new AsyncLocalStorage<ActiveTurn>();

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
 * - 回滚文件的视图把改动直接记进这次的撤销记录（与一轮同一个记法），可以撤销一次；撤销按同一规则比回滚完时记下的样子。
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
   * 已结束、提交还没返回的回合（提交途中），列改动与回收时照样算它们：会话管理记下这一轮结束、客户端据此重取改动，可能先于清单
   * 落盘（两边在 agent:turn:before 上的中间件谁在外层不定）
   */
  private readonly committing = new Set<ActiveTurn>();
  /** 正在回滚或撤销的，按会话的检查点目录 */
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
    private readonly states: () => States,
    /** 本插件开始关了就中止 */
    private readonly closing: AbortSignal,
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
    const turn: ActiveTurn = { ...rec, manifest, received, open: true };
    this.running.set(turnId, turn);
    this.logger.debug(`checkpoint 回合开始 ${sessionId} turn=${turnId}`);
    try {
      // 不等的话，备份写进正在删的目录，一起没了
      await Promise.allSettled(touching(this.deleting, dir));
      turn.before = await this.captureStates(sessionId);
      return await scope.run(turn, fn);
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
    for (const turn of active) {
      turn.open = false;
      turn.manifest.cut = true;
    }
    await Promise.all(
      active.map(turn =>
        this.commitTurn(turn).catch(err => this.logger.warn(`flush 回合失败: ${(err as Error).message}`)),
      ),
    );
    await Promise.allSettled([...this.rewinding.values(), ...this.deleting.values()]);
  }

  /**
   * 一轮收尾了。检查点在它途中停下过的，那之后还有没有工具在做这时才看得全（{@link missed}），列出来的可能变了；提交它的那个检查点
   * 服务已经关了，由此刻在的通知
   */
  async turnEnded(sessionId: string, turnId: string): Promise<void> {
    if ((await this.getManifest(sessionId, turnId))?.cut) this._emitChanged(sessionId);
  }

  /** 提交一个回合（{@link persistTurn}），途中记在 {@link committing} 里 */
  private async commitTurn(turn: ActiveTurn): Promise<void> {
    this.committing.add(turn);
    try {
      await this.persistTurn(turn);
    } finally {
      this.committing.delete(turn);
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
      m.messageTimestamps = [...new Set([...turn.received(), ...(await this.messagesOf(m)).map(stampOf)])];
    } catch (err) {
      this.logger.warn(`抓取本轮消息时间戳失败: ${(err as Error).message}`);
    }
    // 没做成的这时才从记录里去掉
    Object.assign(m, await this.settle(turn));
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

  /** 会话历史里带这一轮回合 id 的各条，从这一轮开始读到末尾 */
  private async messagesOf({ sessionId, turnId, startedAt }: TurnManifest): Promise<Stamped[]> {
    const memory = this._memory.use;
    const messages: Stamped[] = [];
    // 从这一轮开始时的墙钟（放宽 200ms 容纳各方取时间的先后）读到末尾：这一轮写下的各条，存档给的时间戳不早于这一轮里的时刻，
    // 却可能远晚于结束时的墙钟（存档按会话错开，这个会话存着的最后一条晚于此刻时之后各条都排在它后面，如重启之前墙钟偏快、
    // 重启之后被校回），按结束时的墙钟截会漏掉
    // readEntries 从 after 排他起读，并把页尾同毫秒的整组读完；不必每轮扫全会话。
    let after = startedAt - 201;
    for (;;) {
      const page = await memory.readEntries(sessionId, { after, limit: 256 });
      if (!page.length) break;
      for (const { message } of page)
        if (message.metadata?.[WellKnownMetadataKeys.TurnId] === turnId && isStamped(message)) messages.push(message);
      const next = page[page.length - 1].message.timestamp;
      if (typeof next !== 'number' || next <= after) throw new Error('Invalid memory page timestamp');
      after = next;
      if (page.length < 256) break;
    }
    return messages;
  }

  /**
   * 检查点在这一轮途中停下过，那之后这一轮还有工具在做：它们改的文件、会话状态没有记下。看停下之后才存进会话历史的：又叫过工具的，或停下时
   * 正在跑的有了结果的。随着 agent 停下一起被中止的不算
   */
  private async missed(manifest: TurnManifest): Promise<boolean> {
    if (!manifest.cut) return false;
    const recorded = new Set(manifest.messageTimestamps);
    return (await this.messagesOf(manifest)).some(
      ({ timestamp, role, toolCalls, metadata }) =>
        !recorded.has(timestamp) &&
        (toolCalls?.length || (role === 'tool' && !metadata?.[WellKnownMetadataKeys.AgentStopped])),
    );
  }

  /** 各贡献方此刻的会话状态；有一项读不出就抛错 */
  private async readStates(sessionId: string, states = this.states()): Promise<SessionStates> {
    return Object.fromEntries(
      await Promise.all(states.map(async ({ key, spec }) => [key, await spec.read(sessionId)] as const)),
    );
  }

  /**
   * 要写回的各项 states，此刻都登记着才交回登记（重载过的换成新登记的）；有停用了的抛错。不看的话，停用、停机撤下的一项写不回去也不报，
   * 对话照删、照放回
   */
  private stillThere(states: ReadonlyArray<{ key: string }>): States {
    const now = new Map(this.states().map(handle => [handle.key, handle]));
    return states.map(({ key }) => {
      const handle = now.get(key);
      if (!handle) throw new TextError(t('stateNotRestored', { error: t('stateGone') }));
      return handle;
    });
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

  /** 把 states 各项写回 values 里的值 */
  private async writeStates(
    sessionId: string,
    values: SessionStates,
    states: ReadonlyArray<{ key: string }>,
  ): Promise<void> {
    for (const { key, spec } of this.stillThere(states)) {
      try {
        await spec.write(sessionId, values[key]);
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
    ...[path, op, files, toPath]: Parameters<MutationRecorder>
  ): Promise<Awaited<ReturnType<MutationRecorder>>> {
    // 只记进写入所在的那一轮：异步上下文带着的一轮还没结束才算。回合外的改动（别的插件在后台的写入）不属于任何一轮；回合里发起的异步
    // 任务在回合提交之后才写入的仍带着这一轮的上下文，改动也已不属于任何一轮。存储每次写入都会调到这里，这些写入先在这一步返回
    const turn = scope.getStore();
    if (!turn?.open) return undefined;
    // 数据目录的 tmp 下（各会话的临时区）是临时文件：清理不经检查点，记了回滚只会报找不到。移动的一端在它外面就记：移进来的
    // 要能撤掉，移出去的要能移回
    const { tmpDir } = this.cfg;
    if (isInside(tmpDir, path) && (toPath === undefined || isInside(tmpDir, toPath))) return undefined;
    return this.recordInto(turn)(path, op, files, toPath);
  }

  /** 改动记进 rec */
  private recordInto(rec: Recording): MutationRecorder {
    return (path, op, files, toPath) =>
      rec.ledger.record(files, path, op, toPath, there => this.backUp(rec, op, files, there));
  }

  /** 备份 there 这个文件此刻的内容，交回写进那一样的；备份不了的写入与删除写明原因 */
  private async backUp(rec: Recording, op: string, files: MutationReader, there: LocalItem): Promise<Partial<Item>> {
    const { path, size, mtime } = there;
    // 移走的没有备份也回得去：原路移回。记下此刻的大小与修改时间，这一轮结束时据此看它移走之后改过没有
    const without = (skipped: TextRef): Partial<Item> => (op === 'rename' ? { size, mtime } : { skipped });
    let data: Uint8Array | number;
    try {
      data = await this.load(files, there);
    } catch (err) {
      this.logger.warn(`checkpoint 加载原文件失败 ${path}: ${(err as Error).message}`);
      return without(t('notSnapshotUnreadable'));
    }
    if (typeof data === 'number') return without(t('tooLarge', { size: data, max: this.cfg.maxFileSize }));
    return { blob: await this.store(rec, data) };
  }

  /**
   * there 这个文件此刻的内容，经存储给的只读者读。超过上限的不读内容，交回大小；判过大小之后文件变大的，读到超过上限就停下，同样交回
   * 大小
   */
  private async load(files: MutationReader, { path, size }: LocalItem): Promise<Uint8Array | number> {
    const max = this.cfg.maxFileSize;
    return size > max ? size : readLocalFileWithin(files, path, max);
  }

  /** data 存成 rec 的一份备份，交回文件名；存不下的抛错，要备份的那次改动不做。存储给的原因里有备份在数据目录里的位置，只写进日志 */
  private async store(rec: Recording, data: Uint8Array): Promise<string> {
    const blob = `${rec.blobIndex++}.bin`;
    await this.storage.writeFile(joinUri(rec.dir, `blobs/${blob}`), data).catch(err => {
      this.logger.warn(`checkpoint 备份没存下: ${(err as Error).message}`);
      throw new TextError(t('backupNotStored'));
    });
    return blob;
  }

  // ──────────── 查询 ────────────

  /** 这个会话里有检查点的回合（清单已落盘的），按开始的时刻新到旧 */
  async turns(sessionId: string): Promise<CheckpointTurn[]> {
    const manifests = (await this.manifests(sessionId)).sort((a, b) => b.startedAt - a.startedAt);
    return Promise.all(
      manifests.map(async m => ({
        turnId: m.turnId,
        files: m.files.length > 0 || (await this.missed(m)),
        chat: (m.messageTimestamps?.length ?? 0) > 0,
        undo: isRolledBack(m),
      })),
    );
  }

  /** 还在跑的与提交途中的回合（各在一张表里，同一轮不会两边都有） */
  private live(): TurnManifest[] {
    return [...this.running.values(), ...this.committing].map(turn => turn.manifest);
  }

  /** 某会话已提交回合的清单，读不出来的回合跳过（并留痕）；没有收尾时刻的是旧格式的，同样跳过，由 {@link gc} 按保留数清掉 */
  private manifests(sessionId: string): Promise<TurnManifest[]> {
    return this.manifestsIn(this.sessionDir(sessionId));
  }

  /** 会话目录 sessionDir 下的 {@link manifests} */
  private async manifestsIn(sessionDir: string): Promise<TurnManifest[]> {
    const manifests: TurnManifest[] = [];
    for (const dir of await this.turnDirs(sessionDir)) {
      const manifest = await this.readManifest(joinUri(dir.uri, 'manifest.json'));
      if (manifest?.settledAt !== undefined) manifests.push(manifest);
    }
    return manifests;
  }

  /** 会话目录 sessionDir 下的各回合目录（按地址读，不把目录名当回合 id 再编一遍）；列不出来的当作没有 */
  private async turnDirs(sessionDir: string): Promise<StorageEntry[]> {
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
   * 落盘，或已写下而提交还没返回，同一轮只算一次）：后两种的改动在清单落盘之前就已记下、备份已写好。先取这两种再读清单：读清单途中
   * 提交完的，读到它时清单可能还没有，读完又已经不在跑
   */
  async changes(sessionId: string): Promise<CheckpointChange[]> {
    const all = [...this.live().filter(m => m.sessionId === sessionId), ...(await this.manifests(sessionId))];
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
          return (await this.storage.readFile(joinUri(turnDir, `blobs/${blob}`))) as Uint8Array;
        };
        changes.set(key, { path, action, ...(toPath === undefined ? {} : { toPath }), original });
      }
    }
    return [...changes.values()];
  }

  // ──────────── 旧版本 ────────────

  /**
   * 全部会话留着的各份记录里的改动，按先后：各轮的（含还在跑的与提交途中的，同 {@link changes} 先取），与回滚过、还没撤销的那次回滚
   * 做的。每次从清单现读，各会话一起读
   */
  async history(): Promise<Change[]> {
    const live = [...this.running.values(), ...this.committing];
    const dirs = await this.sessionDirs().catch(err => {
      throw new Error(this.logged('旧版本的记录读不出', err));
    });
    const committed = await Promise.all(dirs.map(dir => this.manifestsIn(dir)));
    const turns = new Map([...live.map(({ manifest }) => manifest), ...committed.flat()].map(m => [m.turnId, m]));
    const records = [...turns.values()].flatMap(({ turnId: id, sessionId, undo, ...turn }): ChangeRecord[] => {
      const dir = this.turnDir(sessionId, id);
      const messages = turn.messageTimestamps ?? live.find(each => each.manifest.turnId === id)?.received() ?? [];
      const own = { ...turn, id, sessionId, dir, messages };
      if (!undo) return [own];
      const undone = { id: `${id}/undo`, sessionId, dir: joinUri(dir, 'undo'), messages: [], settledAt: undo.rolledAt };
      return [own, { ...undo, ...undone }];
    });
    return records.flatMap(record => record.files.map(change => ({ ...change, record }))).sort((a, b) => a.at - b.at);
  }

  /** 上一次读各会话的记录时有读不出的 */
  get unread(): boolean {
    return this.readFailures.size > 0;
  }

  /** 会回给模型的报错：存储给的原因里有备份在数据目录里的位置，只写进日志 */
  private logged(what: string, err: unknown): string {
    this.logger.warn(`checkpoint ${what}: ${(err as Error).message}`);
    return `${what}，原因在日志里`;
  }

  /** 一份旧版本的内容；清理掉了的、读不出的抛错 */
  async read({ record, saved }: Backup): Promise<Buffer> {
    try {
      return Buffer.from((await this.storage.readFile(joinUri(record.dir, `blobs/${saved.blob}`))) as Uint8Array);
    } catch (err) {
      if (isStorageNotFound(err)) throw new Error(NO_VERSION);
      throw new Error(this.logged('这一份旧版本的备份读不出', err));
    }
  }

  /**
   * 恢复 path（真实路径）之前，现在的内容没有地方存：此刻不在记着的一轮里，或在临时目录下。restore 是没有恢复时回给模型的话，none 是这个
   * 文件没有旧版本时的原因，与它无关的没有。存得下的交回 undefined
   */
  unsavable(path: string): { restore: string; none?: string } | undefined {
    const turn = scope.getStore();
    if (!turn) {
      const none = '这个会话不记检查点';
      const where = '让 owner 在设置里把这个会话的「记检查点的会话」设成「记」，或到记检查点的会话里说';
      return { restore: notRestored(`${none}，恢复前的内容存不下。${where}`), none };
    }
    if (!turn.open) {
      return {
        restore: notRestored('这一轮的备份已经收尾（这一轮结束了，或检查点途中停用、重载过），恢复前的内容存不下'),
      };
    }
    const none = '临时目录下的文件不留备份';
    return isInside(this.cfg.tmpDir, path) ? { restore: notRestored(none), none } : undefined;
  }

  /** 恢复 path 之前：现在的内容有地方存的，交回正在记的这一轮；没有的抛错（{@link unsavable}） */
  savable(path: string): ActiveTurn {
    const unsavable = this.unsavable(path);
    if (unsavable) throw new Error(unsavable.restore);
    return scope.getStore()!;
  }

  /**
   * 把 path 恢复成 version：在这一轮里经 credential 开的本机文件视图写一次，内容与权限位都照那一份。写之前现在的内容一定先存下。存不下的，
   * 与 version 不是这个路径的旧版本的，抛错、什么都不写；内容与权限位本来就一样的也不写。交回真实路径、写了没有、现在的内容存成了哪一份
   * （原来没有文件的没有），与它和最近一次记下的改动之后是不是不一样
   */
  async restore(
    credential: ReachCredential,
    path: string,
    version: Backup,
  ): Promise<{ path: string; written: boolean; before?: { version: string; size: number }; changed: boolean }> {
    const { mode } = version.saved;
    let target = path;
    let same = false;
    let changed = false;
    let before: { version: string; size: number } | undefined;
    // 直接交给视图，不靠它到服务表里找检查点：停用、重载时登记先撤，之后的写入没有谁来存。看过还没收尾就当即排进这一轮的记录，中间不等
    // 别的：排进去了的，收尾时等它写完
    const view = this.storage.local(credential, async (at, op, files, toPath) => {
      const turn = this.savable(at);
      const refuse = (why: string): never => {
        throw new Error(notRestored(`现在的内容${why}`));
      };
      const keep = async (there: LocalItem) => {
        const data = await this.load(files, there).catch(err => refuse(`读不出（${(err as Error).message}），存不下`));
        if (typeof data === 'number') {
          const limits = `${sizeText(data)}，上限 ${sizeText(this.cfg.maxFileSize)}`;
          return refuse(`太大（${limits}），存不下。要恢复，先用 file_move 把现在这份挪开，再恢复`);
        }
        const blob = await this.store(turn, data);
        before = { version: `${turn.manifest.turnId}/${blob}`, size: data.length };
        return { blob };
      };
      return turn.ledger.record(files, at, op, toPath, keep, true);
    });
    // 轮到这次写时才比：同一批里先做的改动已经记下，不会当成人改的
    const content = async (_original: unknown, at: string) => {
      target = at;
      this.savable(at);
      const known = lineage(await this.history(), at);
      assertListed(known, version);
      const data = await this.read(version);
      const now = await look(view, at);
      same = now?.mode === mode && now.size === data.length && data.equals((await view.readFile(at)) as Uint8Array);
      if (same) throw new Error('现在就是这一份');
      changed = await isChanged(view, at, now, known.after);
      return data;
    };
    await view.writeFile(path, content, { mode }).catch(err => {
      if (!same) throw err;
    });
    return { path: target, written: !same, before, changed };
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
        m =>
          m.messageTimestamps !== undefined &&
          (scope === 'chat' || (m.items.every(item => !item.skipped) && !(isRolledBack(m) && m.undo.partial))),
      ) &&
      (scope === 'chat' || !(await Promise.all(selected.map(m => this.missed(m)))).some(Boolean)) &&
      !this.live().some(m => m.sessionId === sessionId);
    const revision = await this.historyHash({ targetTurnId, scope, history, manifests });
    return {
      revision,
      turnIds: [...selected.map(m => m.turnId), ...missing],
      fileCount: new Set(selected.flatMap(m => (isRolledBack(m) ? [] : m.files.map(f => f.toPath ?? f.path)))).size,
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
    return this.exclusive<RangeRollbackResult>(sessionId, this.sessionDir(sessionId), busy, async () => {
      let inProgress: RangeRollbackResult | undefined;
      const handles = this.states();
      try {
        const preview = await this.previewRange(sessionId, targetTurnId, scope);
        const turns = await this.manifests(sessionId);
        const manifests = preview.turnIds.flatMap(id => turns.find(m => m.turnId === id) ?? []);
        if (!preview.complete || preview.revision !== expectedRevision || manifests.length < preview.turnIds.length)
          return {
            ...rollbackResult([{ path: '', reason: t('rangeIncomplete') }]),
            turnIds: preview.turnIds,
          };
        // 单独回滚过的不再动
        const withFiles = scope === 'chat' ? [] : manifests.filter(m => m.files.length > 0 && !isRolledBack(m));
        const result: RangeRollbackResult = { ...rollbackResult(), turnIds: preview.turnIds };
        inProgress = result;
        const memory = this._memory.use;
        const history = scope === 'code' ? [] : await memory.getFullHistory(sessionId, Infinity);
        const target = manifests.find(m => m.turnId === targetTurnId)!;
        const own = new Set(target.messageTimestamps);
        const start = this.rangeStart(history, targetTurnId, own);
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
          fileTurnIds: withFiles.map(m => m.turnId),
          messages: removed,
          ...(states && {
            remainingHash: await this.historyHash(history.slice(0, start)),
            // 一项一条：没有值的也在，与那时停用着的分得开
            states: Object.entries(await this.readStates(sessionId, handles)).map(([key, value]) => ({ key, value })),
          }),
        };
        // Durable recovery must precede every destructive operation.
        await this.storage.writeFile(this.rangeUndoUri(sessionId, rangeId), JSON.stringify(undo));
        result.rangeId = rangeId;
        for (const m of withFiles.reverse()) await this.rollbackFiles(m, turns, credential, result);
        if (states && removed.length && result.errors.length === 0 && result.conflicts.length === 0) {
          if (this.closing.aborted) {
            result.errors.push({ path: '', reason: t('chatNotRewound') });
          } else if (JSON.stringify(await memory.getFullHistory(sessionId, Infinity)) !== JSON.stringify(history)) {
            result.errors.push({ path: '', reason: t('rangeHistoryChanged') });
          } else {
            const timestamps = removed.map(m => m.timestamp).filter((t): t is number => typeof t === 'number');
            try {
              await this.writeStates(sessionId, states.before, handles);
              result.deletedMessages = await memory.deleteMessagesByTimestamps(sessionId, timestamps);
              result.removedMessages = removed.filter(m => own.has(m.timestamp!));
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
    const refused = (reason: TextRef) => ({ ...rollbackResult([{ path: '', reason }]), turnIds: [] });
    const uri = this.rangeUndoUri(sessionId, rangeId);
    return this.exclusive<RangeRollbackResult>(sessionId, uri, refused(t('rewinding')), async () => {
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
              states?: Array<{ key: string; value?: unknown }>;
            }
          | undefined = await this.storage
          .readFile(uri, 'utf-8')
          .then(text => JSON.parse(String(text)))
          .catch(() => undefined);
        const turns = await this.manifests(sessionId);
        if (!record?.turnIds.every(id => turns.some(({ turnId }) => turnId === id))) return refused(t('noUndo'));
        const { turnIds, fileTurnIds } = record;
        Object.assign(result, { turnIds, rangeId });
        // 回滚时停用着的没有动过，记录里没有它
        this.stillThere(record.states ?? []);
        // 从最晚回滚的撤起，这几轮互相不挡
        const rolledBack = turns
          .filter(isRolledBack)
          .filter(({ turnId }) => fileTurnIds.includes(turnId))
          .sort((a, b) => b.undo.rolledAt - a.undo.rolledAt);
        const others = turns.filter(({ turnId }) => !fileTurnIds.includes(turnId));
        for (const turn of rolledBack) {
          const blocked = await this.blocked(turn, others);
          if (blocked) return { ...result, ...blocked };
        }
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
            return { ...result, ...rollbackResult([{ path: '', reason: t('rangeUndoUnsafe') }]) };
        }
        // 先放回对话与会话状态，再动文件：对话只能靠这份恢复记录，文件在各轮的清单里还撤销得了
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
        if (record.states) {
          const values = Object.fromEntries(record.states.map(({ key, value }) => [key, value]));
          await this.writeStates(sessionId, values, record.states);
        }
        if (record.messages.length) {
          this._emitHistoryChanged(sessionId);
          // 文件停在半路、之后接着撤时，不再动对话与状态：那时可能又聊过了
          await this.storage.writeFile(uri, JSON.stringify({ turnIds, fileTurnIds, messages: [] }));
        }
        // 有没做成、能再撤销的就停下：更早回滚的几轮要等它
        for (const turn of rolledBack) {
          await this.undoFiles(turn, turns, credential, result);
          if (isRolledBack(turn)) break;
        }
        if (!rolledBack.some(isRolledBack)) {
          await this.storage.delete(uri);
          delete result.rangeId;
        }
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
    return this.exclusive(sessionId, this.turnDir(sessionId, turnId), busy, async () => {
      const turns = await this.manifests(sessionId);
      const manifest = turns.find(m => m.turnId === turnId);
      if (!manifest) return rollbackResult([{ path: '', reason: t('noCheckpoint') }]);
      const withFiles = scope !== 'chat';
      // 再回滚文件会拿这一轮的备份盖掉回滚之后的样子，撤销记录也被冲掉
      if (withFiles && isRolledBack(manifest)) return rollbackResult([{ path: '', reason: t('alreadyRewound') }]);
      const result = rollbackResult();
      const handles = this.states();
      if (withFiles) await this.rollbackFiles(manifest, turns, credential, result);
      if (scope !== 'code') await this.deleteChat(manifest, handles, result);
      result.ok = result.errors.length === 0;
      return result;
    });
  }

  async undoRollback(sessionId: string, turnId: string, credential?: ReachCredential): Promise<RollbackResult> {
    const busy = rollbackResult([{ path: '', reason: t('rewinding') }]);
    return this.exclusive(sessionId, this.turnDir(sessionId, turnId), busy, async () => {
      const turns = await this.manifests(sessionId);
      const turn = turns.find(m => m.turnId === turnId);
      if (!turn || !isRolledBack(turn)) return rollbackResult([{ path: '', reason: t('noUndo') }]);
      const blocked = await this.blocked(turn, turns);
      if (blocked) return blocked;
      const result = rollbackResult();
      await this.undoFiles(turn, turns, credential, result);
      result.ok = result.errors.length === 0;
      return result;
    });
  }

  /** 撤销 turn 被 turns 里的一轮挡着（{@link blocking}）时的结果：写明先动哪一轮；没挡着的没有 */
  private async blocked(turn: RolledBack, turns: readonly TurnManifest[]): Promise<RollbackResult | undefined> {
    const by = blocking(turn, turns);
    if (!by) return undefined;
    const { sessionId, turnId, startedAt, messageTimestamps } = by.turn;
    const said = await this.asked(sessionId, messageTimestamps ?? [], 20).catch(() => undefined);
    const name = { turn: said ? t('turnSaid', { said }) : t('turnAt', { at: startedAt }) };
    const reason = by.first === 'undo' ? t('undoFirst', name) : t('rollbackFirst', name);
    return { ...rollbackResult([{ path: '', reason }]), blockedBy: { turnId, first: by.first } };
  }

  /**
   * 一轮收下的各条输入说了什么，至多 chars 个字；messages 是这一轮各条消息的时间戳，收下的几条排在前面。没有输入的、记忆里删掉了的、
   * 没有字的没有
   */
  async asked(sessionId: string, messages: readonly number[], chars: number): Promise<string | undefined> {
    let asked = '';
    // 到第一条不是输入的为止；够长了就不再取
    for (const at of messages) {
      if (asked.length > chars) break;
      const said = await this._memory.use.getMessagesBySessionRange(sessionId, at, at);
      const input = said.find(({ role }) => role === 'user');
      if (!input) break;
      asked = `${asked} ${spokenIn(input)}`.replace(/\s+/g, ' ').trim();
    }
    return truncateChars(asked, chars, '…') || undefined;
  }

  /** 撤销 turn 上一次回滚对文件做的改动，结果记进 result。有没做成的，turn 还算回滚着。turns 是这个会话的各轮 */
  private async undoFiles(
    turn: RolledBack,
    turns: readonly TurnManifest[],
    credential: ReachCredential | undefined,
    result: RollbackResult,
  ): Promise<void> {
    const { undo } = turn;
    const undoDir = joinUri(this.turnDir(turn.sessionId, turn.turnId), 'undo');
    // 撤销不记：没有撤销的撤销。没撤成的都留着，做成了的去掉，不然下一次都成了「之后又被改过」。写不了、看不了的之后再撤销一次；之后又被
    // 改过的再撤多少次也不动，留在能撤销里，这一轮就再也不能回滚：只留回滚换掉的那一份
    const count = () => result.restored.length + result.deleted.length;
    const before = count();
    const { rest, used, moved } = await this.revertFiles(undo, undoDir, credential, result);
    // 旧版本照改名跟着文件走：回滚时移的与撤销时移的都留着
    const files = undo.files
      .map(change => (change.saved && used.has(change.saved.blob) ? { ...change, saved: undefined } : change))
      .filter(({ saved, toPath }) => saved || toPath !== undefined)
      .concat(moved);
    const left = rest
      ? { ...undo, ...rest, files, partial: true as const }
      : files.some(({ saved }) => saved)
        ? { ...undo, items: [], files, undone: true as const }
        : undefined;
    // 一处都没动的（都在之后又被改过）不算撤销过：那里不是这一轮的那一份
    const interval = { from: undo.rolledAt, to: later(turns, Date.now()) };
    const rewound = count() > before ? [...(turn.rewound ?? []), interval] : turn.rewound;
    try {
      await this.saveUndo(turn, { undo: left, rewound });
      const spent = left ? [...used].map(blob => joinUri(undoDir, `blobs/${blob}`)) : [undoDir];
      await Promise.all(spent.map(uri => this.storage.delete(uri))).catch(err => {
        if (!isStorageNotFound(err)) {
          this.logger.warn(`checkpoint 删撤销记录的备份失败 ${undoDir}: ${(err as Error).message}`);
        }
      });
    } catch (err) {
      result.errors.push({ path: '', reason: t('undoNotCleared', { error: textOf(err) }) });
    }
  }

  /** 回滚或撤销了 turn 之后改它的清单，发 checkpoint:changed；没写成的抛错，turn 还是原来的 */
  private async saveUndo(turn: TurnManifest, changed: Pick<TurnManifest, 'undo' | 'rewound'>): Promise<void> {
    await this.writeManifest({ ...turn, ...changed });
    Object.assign(turn, changed);
    this._emitChanged(turn.sessionId);
  }

  /**
   * 回滚或撤销，at 是它的那一轮或那份恢复记录：一个会话同一时刻只跑一个，后到的交回 busy，各轮的先后（{@link blocking}）看过到做完之间不
   * 会变。检查点正在删的等删完，不然备份读到一半没了，撤销记录写进去一起被删；之后要删的等这一次做完。没做全的进日志：停机时做完的，发起
   * 的一方已经断开，收不到结果
   */
  private async exclusive<T extends RollbackResult>(
    sessionId: string,
    at: string,
    busy: T,
    fn: () => Promise<T>,
  ): Promise<T> {
    const dir = this.sessionDir(sessionId);
    if (this.rewinding.has(dir)) return busy;
    const run = Promise.allSettled(touching(this.deleting, dir)).then(fn);
    this.rewinding.set(dir, run);
    try {
      const result = await run;
      const left = [
        ...result.errors.map(({ path, reason }) => `${path} ${toSource<string | TextRef>(reason)}`.trim()),
        ...result.conflicts.map(path => `${path} 之后又被改过，没有动`),
      ];
      if (left.length > 0) this.logger.warn(`checkpoint 回滚或撤销没做全 ${at}: ${left.join('；')}`);
      return result;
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
      // 删掉了的不再读，之前读不出的不留着
      for (const at of this.readFailures.keys()) if (`${at}/`.startsWith(`${dir}/`)) this.readFailures.delete(at);
    }
  }

  /** dir 正在用着：有回滚、撤销在它上面跑，或正在删 */
  private busy(dir: string): boolean {
    return touching(this.rewinding, dir).length > 0 || touching(this.deleting, dir).length > 0;
  }

  /**
   * 回滚这一轮的文件：经本机文件视图做的改动照写前快照记进一份撤销记录，备份在回合目录的 undo 下。做完记下改完的样子，连同改动写进清单的
   * undo；有写不了、看不了的，又什么都没动的不算回滚过，不写。turns 是这个会话的各轮：比它早的几轮可能单独回滚过（{@link afterRollbacks}）
   */
  private async rollbackFiles(
    manifest: TurnManifest,
    turns: readonly TurnManifest[],
    credential: ReachCredential | undefined,
    result: RollbackResult,
  ): Promise<void> {
    const turnDir = this.turnDir(manifest.sessionId, manifest.turnId);
    const undo = recording(joinUri(turnDir, 'undo'), new Ledger(true));
    // 上一次撤销没撤成、留着的几份还在那里：接着往后存
    const kept = manifest.undo?.files ?? [];
    undo.blobIndex = Math.max(0, ...kept.map(({ saved }) => (saved ? Number.parseInt(saved.blob, 10) + 1 : 0)));
    const told = result.errors.length + result.conflicts.length;
    if (await this.missed(manifest)) result.errors.push({ path: '', reason: t('missedFiles') });
    // 直接交给视图，不靠它到服务表里找检查点：停用、停机时登记先撤，之后写回的就记不下、撤销不了
    const earlier = turns
      .filter(({ startedAt }) => startedAt < manifest.startedAt)
      .sort((a, b) => a.startedAt - b.startedAt);
    const record = afterRollbacks(manifest, earlier);
    const { rest } = await this.revertFiles(record, turnDir, credential, result, this.recordInto(undo));
    const { files, items } = undo.ledger;
    if (rest && items.length === 0) return;
    const partial = result.errors.length + result.conflicts.length > told;
    const { settledAt, after } = await this.settle(undo);
    const rolledAt = later(turns, settledAt);
    const shared = sharing({ ...manifest, undo: { items, rolledAt } }, turns);
    const rolledBack = shared.map(({ turnId }) => turnId);
    try {
      await this.saveUndo(manifest, {
        undo: { files: [...kept, ...files], items, after, rolledAt, rolledBack, ...(partial && { partial }) },
      });
    } catch (err) {
      result.errors.push({ path: '', reason: t('undoNotSaved', { error: textOf(err) }) });
    }
  }

  /**
   * 撤掉一份记录里的改动（{@link revert}）；备份在 dir 下。写回按回滚方此刻能改的范围：经 credential 开的本机文件视图比与写，
   * 写不了的照实报错，不另开后门；它做的改动交给 mutated 记，没给的是撤销，没做成的之后还可以再撤一次。没给凭据、开不出视图（存储不支持时
   * 开视图的调用就抛）的，每一条报进 errors，什么都不动
   */
  private async revertFiles(
    record: Recorded,
    dir: string,
    credential: ReachCredential | undefined,
    result: RollbackResult,
    mutated?: MutationRecorder,
  ): ReturnType<typeof revert> {
    let view: LocalFiles | undefined;
    let reason: string | TextRef = t('noCredential');
    try {
      view = credential && this.storage.local(credential, mutated);
    } catch (err) {
      reason = textOf(err);
    }
    if (!view) {
      for (const { home, at } of record.items) result.errors.push({ path: home ?? at, reason });
      return { rest: record, used: new Set(), moved: [] };
    }
    const read = async (blob: string) => {
      try {
        return Buffer.from((await this.storage.readFile(joinUri(dir, `blobs/${blob}`))) as Uint8Array);
      } catch (err) {
        if (isStorageNotFound(err)) return undefined;
        throw err;
      }
    };
    return revert(record, view, { read, max: this.cfg.maxFileSize }, result, !mutated);
  }

  /** 收尾一份记录（{@link Ledger.settle}），记不下的告警 */
  private settle({ ledger }: Recording): ReturnType<Ledger['settle']> {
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

  /**
   * 删这一轮的对话消息（清单记下的，与提交之后才存下的），通知向量条目跟着删、前端刷新历史；handles 是动手之前登记着的会话状态。删不成的
   * 原因进 errors
   */
  private async deleteChat(manifest: TurnManifest, handles: States, result: RollbackResult): Promise<void> {
    const { sessionId, messageTimestamps: captured } = manifest;
    if (captured === undefined) {
      result.errors.push({ path: '', reason: t('messagesNotCaptured') });
      return;
    }
    // 停机时交会话状态的、跟着删向量的各方陆续停下，删了对话它们跟不上
    if (this.closing.aborted) {
      result.errors.push({ path: '', reason: t('chatNotRewound') });
      return;
    }

    let timestamps: number[];
    // memory 取不到时（提供者自己撤回了登记）访问句柄的成员就抛：与删除失败一样报在结果里，文件回滚已经做完
    try {
      const memory = this._memory.use;
      // 检查点在这一轮途中停下过的，提交之后还存过消息
      timestamps = [...new Set([...captured, ...(await this.messagesOf(manifest)).map(stampOf)])];
      // 这一轮没有消息
      if (timestamps.length === 0) return;
      // 删之前按时间先后逐条读出要删的各条，交给调用方：按整段时间一次读会被记忆后端的条数上限截断，这一轮的输入可能远早于它结束，
      // 中间夹着的别的消息多了，靠后的就读不到
      const removed: Message[] = [];
      for (const at of [...timestamps].sort((a, b) => a - b)) {
        removed.push(...(await memory.getMessagesBySessionRange(sessionId, at, at)));
      }
      const states = await this.statesOfTurn(manifest);
      if (states) {
        const { before, after } = states;
        const same = (key: string, a: SessionStates, b: SessionStates) =>
          JSON.stringify(a[key]) === JSON.stringify(b[key]);
        // 从消息算出来的可能算进了这一轮，总是退回
        const changed = this.stillThere(
          handles.filter(({ key, spec }) => spec.derived === true || !same(key, before, after)),
        );
        const missed = await this.missed(manifest);
        const now = await this.readStates(sessionId, missed ? handles : changed);
        // 与文件同一规则：这一轮改过、之后没再变的才写回
        await this.writeStates(
          sessionId,
          before,
          changed.filter(({ key, spec }) => spec.derived === true || same(key, now, after)),
        );
        // after 只记到检查点停下时：与它不同的，是这一轮后来改的还是之后改的，分不清
        if (missed && handles.some(({ key, spec }) => !spec.derived && !same(key, now, after)))
          result.errors.push({ path: '', reason: t('missedStates') });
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
    const dirs = await this.turnDirs(sessionDir);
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
      const remaining = new Set((await this.turnDirs(sessionDir)).map(d => d.name));
      const entries = await this.storage.list(sessionDir).then(
        x => x.entries,
        () => [] as StorageEntry[],
      );
      for (const entry of entries.filter(isRangeUndo)) {
        try {
          const record = JSON.parse(String(await this.storage.readFile(entry.uri, 'utf-8'))) as { turnIds?: string[] };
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

/** 存进了会话历史的一条：带着存档给的时间戳 */
type Stamped = Message & { timestamp: number };
const isStamped = (message: Message): message is Stamped => typeof message.timestamp === 'number';
const stampOf = ({ timestamp }: Stamped) => timestamp;

/** 没有恢复时回给模型的话 */
const notRestored = (why: string) => `没有恢复，文件没动：${why}`;

/** 字节数写成给人看的 */
const sizeText = (bytes: number) =>
  bytes < 1024 * 1024 ? `${+(bytes / 1024).toFixed(1)} KB` : `${+(bytes / 1024 / 1024).toFixed(1)} MB`;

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
