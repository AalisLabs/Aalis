// ============================================================
// 运行历史（追加、按上限滚动）、once 触发记录与定义者记录：私有目录 pluginData:/subagent/workflow-runs.json（位置固定）。
// 整份重写，经写链一次一个，不互相覆盖。文件形状：{ runs: [...], onceFired: { <编排 id>: <firedAt> },
// definers: { <编排 id>: { people: ['平台:账号', …], sha256 } } }
// ============================================================

import type { TurnPeople, UserIdentity } from '@aalis/api-authority';
import { isStorageNotFound, type PluginDirStorage } from '@aalis/api-storage';
import type { Logger } from '@aalis/core';
import { isTextRef } from '@aalis/schema-i18n';
import { identityKey, parseIdentityKey } from '@aalis/schema-message';
import { createWriteChain } from '@aalis/util-write-chain';
import { t } from '../texts.js';
import { isObject, NODE_STATUSES, RUN_STATUSES, type WorkflowRun } from './spec.js';

/** 运行历史文件（相对私有目录） */
const FILE = 'workflow-runs.json';

const filled = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const timestamp = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(new Date(v).getTime());
function validTimesAndError(v: Record<string, unknown>): boolean {
  return (
    (v.finishedAt === undefined || timestamp(v.finishedAt)) &&
    (v.error === undefined || typeof v.error === 'string' || isTextRef(v.error))
  );
}

const isRun = (v: unknown): v is WorkflowRun =>
  isObject(v) &&
  filled(v.runId) &&
  filled(v.workflowId) &&
  filled(v.triggerSource) &&
  isObject(v.vars) &&
  RUN_STATUSES.some(status => status === v.status) &&
  timestamp(v.startedAt) &&
  validTimesAndError(v) &&
  Array.isArray(v.nodes) &&
  v.nodes.every(
    node =>
      isObject(node) &&
      filled(node.id) &&
      ['tool', 'send-message', 'wait', 'agent'].includes(node.type as string) &&
      NODE_STATUSES.some(status => status === node.status) &&
      (node.startedAt === undefined || timestamp(node.startedAt)) &&
      validTimesAndError(node) &&
      (node.sessionId === undefined || filled(node.sessionId)) &&
      (node.output === undefined || typeof node.output === 'string'),
  );

export class RunStore {
  private storage: PluginDirStorage;
  private maxRuns: number;
  private logger: Logger;
  private runs: WorkflowRun[] = [];
  /** once 触发记录：workflowId → 首次触发时刻（ms）。与运行历史同文件，重启后读回即不再触发 */
  private onceFired: Record<string, number> = Object.create(null);
  /**
   * 定义者记录：workflowId → 定义的那一轮的人与写进定义文件的那份文本的哈希。不放进定义文件：内容目录能被文件工具写，写在
   * 文件里的定义者伪造得出来。与运行历史同文件，读不出时没有定义者
   */
  private definers: Record<string, { people: TurnPeople; sha256: string }> = Object.create(null);
  /**
   * 整份写入，名单写成「平台:账号」。init 读失败且不是「文件不存在」（读错误、解析失败、结构不对）时拒写，否则第一次运行
   * 就用空的 once 记录覆盖文件，下次启动过期 once 全部重放
   */
  private readonly writes = createWriteChain({
    write: () => {
      const definers = Object.fromEntries(
        Object.entries(this.definers).map(([id, { people, sha256 }]) => [
          id,
          { people: people.map(who => identityKey(who.platform, who.userId)), sha256 },
        ]),
      );
      return this.storage.writeFile(
        FILE,
        JSON.stringify({ runs: this.runs, onceFired: this.onceFired, definers }, null, 2),
      );
    },
    onError: err => this.logger.warn(`写入运行历史失败: ${err}`),
  });

  constructor(storage: PluginDirStorage, maxRuns: number, logger: Logger) {
    this.storage = storage;
    this.maxRuns = Math.max(10, maxRuns);
    this.logger = logger;
  }

  /** 初始化时从存储加载历史；文件不存在视为空，其它失败本次运行拒写。 */
  async init(): Promise<void> {
    let raw: string | Buffer;
    try {
      raw = await this.storage.readFile(FILE, 'utf-8');
    } catch (err) {
      if (isStorageNotFound(err)) return;
      this.writes.refuse();
      this.logger.warn(`读取运行历史失败，本次运行不再写入该文件: ${err}`);
      return;
    }
    // 解析与结构校验单独一段：解析报错的文案（会带上短文件原文）不能进「不存在」判据
    try {
      const data: unknown = JSON.parse(String(raw));
      if (!isObject(data)) throw new Error('顶层不是 JSON 对象');
      if (data.runs !== undefined && !Array.isArray(data.runs)) throw new Error('runs 不是数组');
      const { onceFired = {}, definers = {} } = data;
      if (!isObject(onceFired)) throw new Error('onceFired 不是对象');
      if (!isObject(definers)) throw new Error('definers 不是对象');
      if (data.runs) {
        // 各条彼此独立：读不懂的（null、缺字段、起止时刻无效）略过、记一条告警，别的照常，once 记录也照常可信
        this.runs = data.runs.filter(isRun);
        const skipped = data.runs.length - this.runs.length;
        if (skipped > 0) this.logger.warn(`运行历史里有 ${skipped} 条读不懂，已略过`);
      }
      // 还在「运行中」的是进程没有正常退出时留下的（停机会中止在跑的、等它们收尾）：收口成已取消，与停机打断的同一状态；
      // 不知道停在何时，不写结束时刻。节点与引擎取消时同样收：在跑的记失败、等着的记跳过
      for (const run of this.runs) {
        if (run.status !== 'running') continue;
        run.status = 'cancelled';
        run.error = t('interruptedByExit');
        for (const node of run.nodes) {
          if (node.status === 'pending') node.status = 'skipped';
          if (node.status !== 'running') continue;
          node.status = 'failed';
          node.error = t('interruptedByExit');
        }
      }
      for (const [id, at] of Object.entries(onceFired)) {
        if (!timestamp(at)) throw new Error('onceFired 中的触发时刻无效');
        this.onceFired[id] = at;
      }
      // 名单有一项拆不开的整条不认：丢掉那一项会把定义者变成别人
      for (const [id, entry] of Object.entries(definers)) {
        if (!isObject(entry) || !filled(entry.sha256) || !Array.isArray(entry.people)) continue;
        const people = entry.people.map(key => (typeof key === 'string' ? parseIdentityKey(key) : undefined));
        if (
          people.every((who): who is UserIdentity => who !== undefined && filled(who.platform) && filled(who.userId))
        ) {
          this.definers[id] = { people, sha256: entry.sha256 };
        }
      }
      if (this.runs.length > this.maxRuns) this.persist();
    } catch (err) {
      this.writes.refuse();
      this.logger.warn(`解析运行历史失败，本次运行不再写入该文件: ${err}`);
    }
  }

  /** once 记录是否可信：读失败时可能只读到部分记录，据它安排 once 会重放已触发过的一次性工作流 */
  onceLedgerReadable(): boolean {
    return !this.writes.refused;
  }

  /** 等到目前为止排队的写入全部落盘（dispose 时调用：否则 app.stop() 返回后还有写入在飞）。 */
  flushed(): Promise<void> {
    return this.writes.flushed();
  }

  /** 加入一条新 run（push）；超过 maxRuns 则裁剪最旧的已结束的：在跑的留着，收尾时照常更新，工作流页上也还取消得了 */
  add(run: WorkflowRun): void {
    this.runs.push(run);
    this.persist();
  }

  private persist(): void {
    let excess = this.runs.length - this.maxRuns;
    if (excess > 0) this.runs = this.runs.filter(r => r.status === 'running' || excess-- <= 0);
    this.writes.request();
  }

  /** 替换已存在的 run（按 runId），节点进度与运行结束时都更新状态：在跑的不会被裁，收尾时总找得到 */
  update(run: WorkflowRun): void {
    const i = this.runs.findIndex(r => r.runId === run.runId);
    if (i >= 0) this.runs[i] = run;
    this.persist();
  }

  /** once 触发器的首次触发时刻；undefined = 从未触发过 */
  onceFiredAt(workflowId: string): number | undefined {
    return this.onceFired[workflowId];
  }

  /** 首次触发才记账并返回 true，已有记录不覆盖、不重复落盘。 */
  markOnceFired(workflowId: string): boolean {
    if (this.onceFired[workflowId] !== undefined) return false;
    this.onceFired[workflowId] = Date.now();
    this.writes.request();
    return true;
  }

  /** 定义文件这份文本的定义者：记录里的哈希对得上才有，手写的、被改过的与没有记录的都没有（空名单） */
  definerOf(workflowId: string, sha256: string): TurnPeople {
    const entry = this.definers[workflowId];
    return entry?.sha256 === sha256 ? entry.people : [];
  }

  /** 记下写进定义文件的这份文本的定义者；匿名（空名单）定义的清掉这一条，不留覆盖之前的定义者 */
  recordDefiner(workflowId: string, definer: TurnPeople, sha256: string): void {
    if (definer.length === 0 && !this.definers[workflowId]) return;
    if (definer.length > 0) this.definers[workflowId] = { people: definer, sha256 };
    else delete this.definers[workflowId];
    this.writes.request();
  }

  /** 删除 workflow 时一并清掉记录：同 id 重建视为新工作流，可再触发一次 once，也没有原来的定义者 */
  forget(workflowId: string): void {
    if (this.onceFired[workflowId] === undefined && this.definers[workflowId] === undefined) return;
    delete this.onceFired[workflowId];
    delete this.definers[workflowId];
    this.writes.request();
  }

  /**
   * 按现存定义集清掉记录：不在 ids 里的 workflowId 的 once 记录与定义者一并删除。
   * 删除定义之外还有一条路能让定义消失——直接删定义目录里的 yaml 文件，
   * 那条路不经本插件、清不掉记录，同 id 重建就会被旧记录永久压住，写回同样的文本还会认回原来的定义者。
   * 启动扫描完定义后调一次，语义收敛为「定义不存在时记录随之清除」。
   */
  prune(ids: Set<string>): void {
    let changed = false;
    for (const ledger of [this.onceFired, this.definers]) {
      for (const id of Object.keys(ledger)) {
        if (ids.has(id)) continue;
        delete ledger[id];
        changed = true;
      }
    }
    if (changed) this.writes.request();
  }

  list(limit?: number, workflowId?: string): WorkflowRun[] {
    const arr = workflowId ? this.runs.filter(r => r.workflowId === workflowId) : [...this.runs];
    arr.sort((a, b) => b.startedAt - a.startedAt);
    return limit && limit > 0 ? arr.slice(0, limit) : arr;
  }
}
