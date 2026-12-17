import { isStorageNotFound, type StorageService } from '@aalis/api-storage';
import type { Logger } from '@aalis/core';
import { type TextRef, textOf, toSource } from '@aalis/schema-i18n';
import { createWriteChain } from '@aalis/util-write-chain';
import { identityOfKey } from './authority-model.js';
import { t } from './texts.js';

// ════════════════════════════════════════════════════════════
// UserStore —— users.json v5 数据层（等级与权限组成员的存储）
//
// 单 owner 终态：每个外部身份恰好一个**整数等级**（默认 0，封禁=负数；owner 不入表），可属于任意几个权限组
// （记组名，组定义在宿主配置）。无能力 glob、无密码、无绑定、无委托树。非 v5 文件按加载失败处理（记 error、拒写），
// 不做迁移；v5 没有 groups 字段的记录即没有组。裁决在 authority-manager.ts；裁决引擎在 authority-model.ts。
// ════════════════════════════════════════════════════════════

/** users.json v5 单用户记录 */
export interface UserRecord {
  /** 登记等级（整数，越大越高；缺省 0，封禁=负数）；owner 不入表 */
  level?: number;
  /** 可选备注（这人是谁） */
  note?: string;
  /** 所属权限组的组名（去重；空数组即没有组，写盘时省掉） */
  groups?: string[];
}

/** 记录里还有没有等级、备注或组：什么都不剩的不留在表里 */
function hasContent(record: UserRecord): boolean {
  return record.level !== undefined || !!record.note || !!record.groups?.length;
}

const USERS_FILE = 'data:/users.json';
const USERS_VERSION = 5;

export class UserStore {
  private users = new Map<string, UserRecord>();
  private dirty = false;
  /**
   * 自上次成功落盘以来 set / delete 过的键 → 改动序号。重读时这些键以内存为准（删除也算，内存记录里没有的备注沿用文件）：
   * 这些改动还没进文件，按文件值覆盖就会静默撤回封禁或降权。
   * 写盘成功后清掉该次快照已含的改动；写链在飞期间又改过的键序号更大，留到下一次。
   */
  private dirtyKeys = new Map<string, number>();
  private rev = 0;
  /** 最近一次写盘失败（成功即清除） */
  private saveFailed = false;
  /**
   * 写全量快照。推迟与拒写在开始写、取快照的那一刻判，判过才写；写成功后清掉这份快照已含的改动，写失败时改动仍只在内存，
   * 留着脏标记，下次 save 重写整份。拒写不用写链的 refuse：读取失败的判定随重读成功解除（见 load）
   */
  private readonly writes = createWriteChain({
    write: async () => {
      // load 进行中（首载，或 storage 换人后的重读）：文件里的记录还没并进内存，此刻的全量快照是残缺的，
      // 写下去会覆盖健康的 users.json。dirty 保持为 true，由 load 收尾按正常路径补落盘（flushed 等它落定再写）。
      if (this.loading) return;
      if (this.loadError !== undefined) {
        // 写的是**全量快照**：坏文件没载进内存时一次 save 就把原有记录清空。
        // 宁可这一程的改动不落盘（内存里仍生效），也不能静默销毁封禁/等级数据。
        this.logger.error('users.json 上次加载失败，拒绝写入以免覆盖原数据；请人工修复或移走该文件后重启');
        return;
      }
      const users: Record<string, UserRecord> = {};
      for (const [key, { groups, ...rest }] of this.users) users[key] = groups?.length ? { ...rest, groups } : rest;
      const payload = JSON.stringify({ version: USERS_VERSION, users }, null, 2);
      const upTo = this.rev;
      this.dirty = false;
      await this.storage.writeFile(USERS_FILE, payload);
      for (const [key, rev] of this.dirtyKeys) if (rev <= upTo) this.dirtyKeys.delete(key);
      this.saveFailed = false;
      this.logger.debug('用户等级数据已保存');
    },
    onError: err => {
      this.dirty = true;
      this.saveFailed = true;
      // err 作参数交给 logger 渲染：模板字符串遇到转不成字符串的值（null 原型对象等）会抛
      this.logger.error('保存用户等级数据失败，改动仍只在内存生效，下次保存时重试:', err);
    },
  });
  /** load 时「文件在但读不出/解析不了」的原因——有值时一律拒写，别让全量快照覆盖掉封禁/等级记录 */
  private loadError: string | TextRef | undefined;
  /** 在飞的 load（首载或重读，含收尾补落盘）：期间 save 只保留 dirty、不写盘 */
  private loading: Promise<void> | undefined;
  /** 发起过几次 load。重叠的几次（storage 换成另一家时前一次还没读完）只有最后发起的那次算数 */
  private loads = 0;

  constructor(
    private readonly storage: StorageService,
    private readonly logger: Logger,
  ) {}

  // ── 记录读写 ──────────────────────────────────────────────
  get(key: string): UserRecord | undefined {
    return this.users.get(key);
  }
  set(key: string, record: UserRecord): void {
    this.users.set(key, record);
    this.touch(key);
  }
  delete(key: string): boolean {
    const ok = this.users.delete(key);
    // 找不到也记脏键，作为删除墓碑：读取失败拒写期间内存表可能缺文件里的记录，
    // 不记的话之后重读按文件重建时被删的记录（如封禁）又回来
    this.touch(key);
    return ok;
  }
  entries(): IterableIterator<[string, UserRecord]> {
    return this.users.entries();
  }
  private touch(key: string): void {
    this.dirtyKeys.set(key, ++this.rev);
    this.dirty = true;
  }

  // ── 持久化（版本见 USERS_VERSION；非当前版本按加载失败拒写，无迁移）──
  /** 上次加载失败、正在拒写：此时的等级改动只在本次运行生效，不会写入 users.json */
  get persistBlocked(): boolean {
    return this.loadError !== undefined;
  }

  /** 上次加载失败的原因（读不出的报错、解析错误、版本不对）；没有失败时为 undefined */
  get lastLoadError(): string | TextRef | undefined {
    return this.loadError;
  }

  /** 最近一次写盘失败（权限、磁盘满）：改动仍只在内存，下次 save 重写整份快照 */
  get lastSaveFailed(): boolean {
    return this.saveFailed;
  }

  save(): void {
    if (this.dirty) this.writes.request();
  }

  /**
   * 等在飞的 load 落定（期间又发起了新的 load 就接着等）；load 成败都算落定，本身不抛。
   * 最后发起的那次 load 无论成败都先清掉 loading 再落定，这里的递归只会接着等新发起的 load。
   */
  whenLoaded(): Promise<void> {
    if (!this.loading) return Promise.resolve();
    const next = (): Promise<void> => this.whenLoaded();
    return this.loading.then(next, next);
  }

  /**
   * 等待此前挂上去的落盘真正完成。
   *
   * `save()` 是同步返回的（写排上写链），所以拆卸路径必须显式等这个，
   * 否则进程退出时在飞的写会被丢掉——封禁/等级是安全语义，丢了就是「封了但没封住」。
   * load 在飞时 save 把写推迟到 load 收尾，所以先等 load 落定再等写链；写链不抛，await 它是安全的。
   */
  flushed(): Promise<void> {
    return this.whenLoaded().then(() => this.writes.flushed());
  }

  load(): Promise<void> {
    // 重读即重判：storage 换人（follow 重挂）或重启后 load 成功即恢复落盘；
    // 同一进程内不会自动重读——没有新的 load，这一程就一直拒写。
    const seq = ++this.loads;
    // 重叠的 load 只有最后发起的那次算数：之前的几次读的是换之前的那一家，读到什么都不动等级表与拒写判定，
    // 也不解除推迟（最后那次还在读，快照照样残缺）
    const latest = (): boolean => seq === this.loads;
    const settle = (error: string | TextRef | undefined): void => {
      if (!latest()) return;
      // 判定要等读完、解析完才落到 loadError：重读在飞期间 persistBlocked 沿用上一次的判定
      this.loadError = error;
      this.loading = undefined;
      // 在飞期间被推迟的写按正常路径补上；仍拒写时 save 自会拦下
      this.save();
    };
    const run: Promise<void> = this.readUsersFile(latest).then(settle, err => {
      // readUsersFile 自己的兜底也抛了（storage 抛出转不成字符串的值、宿主注入的 logger 抛错等）：
      // 文件状态不明，按读不懂拒写；推迟照常解除，否则 save 与 flushed 会一直等这次 load。错误交还调用方
      // （它可能转不成字符串，原因不从它取）
      settle(t('loadUnknown'));
      throw err;
    });
    this.loading = run;
    return run;
  }

  /**
   * 读入并解析 users.json（以文件重建内存表，再叠加尚未落盘的改动）；文件在但读不出或解析不了时返回原因。
   * 读完时 latest 为假（期间又发起了新的 load）的不动内存表、不记日志
   */
  private async readUsersFile(latest: () => boolean): Promise<string | TextRef | undefined> {
    // 开读时已标脏的键：读取期间在飞的写成功会清掉它们，读到的却可能是写入前的内容，
    // 只看读完时的脏键就会按旧文件重建、撤回刚写进去的改动
    const dirtyAtStart = [...this.dirtyKeys.keys()];
    let raw: string;
    try {
      raw = (await this.storage.readFile(USERS_FILE, 'utf-8')) as string;
    } catch (err) {
      if (!latest()) return undefined;
      const msg = err instanceof Error ? err.message : String(err);
      if (isStorageNotFound(err)) {
        // 无文件 = 全新（owners 配置 seed owner）。内存表不动：首载时本就是空表，
        // 重读时按空表重建会把内存里的封禁一并清掉
        this.logger.debug(`users.json 不存在，按全新开始: ${msg}`);
        return undefined;
      }
      // 文件在但读不出（权限等）：标记失败并拒写，否则下一次等级改动即清空原表
      this.logger.error(`读取 users.json 失败，本次运行不再写入该文件: ${msg}`);
      return textOf(err);
    }
    if (!latest()) return undefined;
    try {
      const data = JSON.parse(raw) as { version?: number; users?: Record<string, unknown> };
      if (data.version === USERS_VERSION && data.users && typeof data.users === 'object') {
        // 重建而非并入：运行中从文件里删掉的记录随重读生效
        const next = new Map<string, UserRecord>();
        for (const [key, record] of Object.entries(data.users)) {
          // 键是外来数据（文件可以手改）：拆不出身份的那条对不上任何人，权限页上也删不掉它
          if (!identityOfKey(key)) {
            this.logger.warn(`users.json 里的键 "${key}" 不是「平台:用户 ID」，这条记录不载入，下次保存时不写回`);
            continue;
          }
          if (typeof record !== 'object' || record === null || Array.isArray(record)) {
            this.logger.warn(`users.json 里 "${key}" 的记录不是对象，不载入，下次保存时不写回`);
            continue;
          }
          // 字段同样是外来数据：等级要整数，备注与组名要非空字符串，不合的与不认的不载入
          const clean: UserRecord = {};
          const bad: string[] = [];
          for (const [field, value] of Object.entries(record)) {
            if (field === 'level' && Number.isInteger(value)) clean.level = value;
            else if (field === 'note' && typeof value === 'string' && value) clean.note = value;
            else if (field === 'groups' && Array.isArray(value)) {
              const names = value.filter(name => typeof name === 'string' && name !== '');
              if (names.length > 0) clean.groups = [...new Set(names)];
              if (names.length < value.length) bad.push(field);
            } else bad.push(field);
          }
          for (const field of bad)
            this.logger.warn(`users.json 里 "${key}" 的 ${field} 写得不对，写坏的部分不载入，下次保存时不写回`);
          if (hasContent(clean)) next.set(key, clean);
        }
        for (const key of new Set([...dirtyAtStart, ...this.dirtyKeys.keys()])) {
          const record = this.users.get(key);
          // 内存里的字段盖过文件的：内存记录可能缺文件里才有的备注（如读取失败拒写期间改的等级），按整条覆盖会丢掉它。
          // 合并后什么都不剩的（如拒写期间清空了组，文件里也没有等级与备注）删掉，随下次写盘生效
          const merged = record && { ...next.get(key), ...record };
          if (merged && hasContent(merged)) next.set(key, merged);
          else next.delete(key);
        }
        this.users = next;
        this.logger.debug(`加载 ${this.users.size} 条用户等级记录`);
        return undefined;
      }
      // 版本不是 v5（旧的能力/密码/档位模型或更高版本）或 users 不是对象（截断/被外部工具写坏）：
      // 原表仍可能在文件里，等同解析失败按拒写处理，别让一次全量快照抹掉它。
      const reason = t('badVersion', { version: data.version == null ? t('unknown') : String(data.version) });
      this.logger.error(
        `users.json ${toSource(reason)}，本次运行不再写入该文件；请人工修复，或删除/移走该文件后重启按全新开始`,
      );
      return reason;
    } catch (err) {
      // 解析失败同理：坏文件不能被一次全量快照覆盖掉
      const reason = t('badJson', { error: textOf(err) });
      this.logger.error(`users.json ${toSource(reason)}，本次运行不再写入该文件`);
      return reason;
    }
  }
}
