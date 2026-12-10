import {
  type AuthorityService,
  type AuthorityUserEntry,
  type AuthorizeRequest,
  type OperationPolicy,
  type OriginKind,
  type OriginTurn,
  type Threshold,
  type TurnPeople,
  thresholdRank,
  type UserIdentity,
} from '@aalis/api-authority';
import type { HostConfig } from '@aalis/api-host-config';
import type { StorageService } from '@aalis/api-storage';
import type { Logger } from '@aalis/core';
import { TextError, type TextRef } from '@aalis/schema-i18n';
import { identityKey } from '@aalis/schema-message';
import {
  DEFAULT_AUTHORITY,
  isThreshold,
  matchAnyCap,
  OWNER_RANK,
  originKind,
  resolveAccess,
} from './authority-model.js';
import { t } from './texts.js';
import { type UserRecord, UserStore } from './user-store.js';

/** 裁决逐个判的人：名单里的每一个；空名单按一个查不到记录的人（undefined：0 级、没有组、不是 owner）判 */
const everyone = (people: TurnPeople): ReadonlyArray<UserIdentity | undefined> =>
  people.length > 0 ? people : [undefined];

// ════════════════════════════════════════════════════════════
// AuthorityManager —— 等级加权限组的 AuthorityService 实现（策略层）
//
// owner=∞；每个外部身份一个登记等级（缺省 0，封禁=负数），可属于任意几个权限组；操作一个门槛（声明的，owner 在
// authorityOverrides 里改过的按改过的）；裁决 deniedCapabilities(全局硬禁) > owner > 封禁 > 等级不低于门槛 >
// 所属组覆盖（纯函数在 authority-model）。一轮带的是人：名单里每个人各自过，人人都过才放行，等级与组每次判时现查。
// 组定义在宿主配置 authorityGroups，成员关系记在用户记录里，读写只在本类上。
// confirm 轴另在执行守卫里（plugin-authority 的 index.ts），要不要确认由这里叠上覆盖之后给出（policyOf）。
// 数据层（users.json v5 的等级与组成员存储）委托给 UserStore。
// ════════════════════════════════════════════════════════════

export class AuthorityManager implements AuthorityService {
  private store: UserStore;

  constructor(
    private readonly config: HostConfig,
    private readonly logger: Logger,
    storage: StorageService,
  ) {
    this.store = new UserStore(storage, this.logger.child('authority'));
  }

  init(): Promise<void> {
    return this.store.load();
  }

  // ── owner ─────────────────────────────────────────────────
  isOwner(platform: string, userId?: string): boolean {
    if (!userId) return false;
    // 本机控制台恒为 owner（WebUI 的已认证会话，终端客户端也经它连进来）。**这是设计不是后门**：
    // `platform` 由适配器自己填（onebot 适配器填 'onebot'），远端用户无从选择它，所以
    // 「伪造成 webui:console」这条路对外不存在。能填 'webui' 的只有本进程内的代码，而那已经
    // 拥有完全能力（服务容器里想调什么调什么），冒充 owner 对它毫无增益。
    // 反过来说：**任何新增的平台适配器都不得把自己的 platform 起名为 'webui'**。
    if (platform === 'webui' && userId === 'console') return true;
    const owners = this.config.get('owners') ?? [];
    return owners.some((o: UserIdentity) => o.platform === platform && o.userId === userId);
  }

  ownerOn(platform: string): UserIdentity | undefined {
    return (this.config.get('owners') ?? []).find((o: UserIdentity) => o.platform === platform);
  }

  originOf(turn: OriginTurn): OriginKind {
    return originKind(turn);
  }

  /**
   * 一个人此刻的有效等级（owner→∞；登记等级；无记录→默认 0）；没有人（undefined，空名单代表的那一个）是默认 0。平台身份（如
   * onebot 群角色）不参与
   */
  private level(person: UserIdentity | undefined): number {
    if (!person) return DEFAULT_AUTHORITY;
    if (this.isOwner(person.platform, person.userId)) return OWNER_RANK;
    return this.store.get(identityKey(person.platform, person.userId))?.level ?? DEFAULT_AUTHORITY;
  }

  /** 已定义的权限组（宿主配置 authorityGroups）：组名 → 放行条目；手改坏了的组（条目不是数组）不算定义 */
  definedGroups(): Map<string, readonly string[]> {
    const defs = Object.entries(this.config.get('authorityGroups') ?? {});
    return new Map(defs.filter(([, entries]) => Array.isArray(entries)));
  }

  /**
   * 一个人所属各组的放行条目合集：成员关系的唯一入口；没有人（undefined）没有组。
   * 用户记录里的组名按配置里定义了的取，没定义的组不放行任何东西
   */
  private grantsOf(person: UserIdentity | undefined): string[] {
    const groups = person && this.store.get(identityKey(person.platform, person.userId))?.groups;
    if (!groups?.length) return [];
    const defs = this.definedGroups();
    return groups.flatMap(name => defs.get(name) ?? []);
  }

  // ── 统一权限闸（等级与权限组静态判定；确认在执行守卫）──────────
  authorize(people: TurnPeople, request: AuthorizeRequest): TextRef | null {
    const threshold = this.overridesOf(request.capability, request.alias).level ?? request.level;
    const verdict = this.access(people, request.capability, threshold, request.toolGroups, request.alias);
    return verdict ? ('refused' in verdict ? verdict.refused : verdict.below) : null;
  }

  /**
   * 执行守卫与 authorize 共用的裁决，门槛由调用方给（执行守卫给生效声明里的，已叠上覆盖）。名单里每个人各自按 resolveAccess 判，
   * 空名单按一个查不到记录的人判：人人放行才放行（undefined）；有人被拒（硬禁、封禁）为 refused，不出审批卡；其余是门槛不够
   * （below，工具调用可以出卡）。拒绝语的当前等级写没过的人里最低的。alias 是只指这一条登记的能力串，硬禁与组条目命中它也算
   */
  access(
    people: TurnPeople,
    capability: string,
    threshold: Threshold,
    toolGroups?: readonly string[],
    alias?: string,
  ): { refused: TextRef } | { below: TextRef } | undefined {
    const denied = (this.config.get('deniedCapabilities') ?? []) as string[];
    const minLevel = thresholdRank(threshold);
    const failed = everyone(people).flatMap(person => {
      const level = this.level(person);
      const verdict = resolveAccess({
        level,
        minLevel,
        isOwner: person !== undefined && this.isOwner(person.platform, person.userId),
        denied,
        capability,
        alias,
        granted: this.grantsOf(person),
        toolGroups,
      });
      return verdict === 'allow' ? [] : [{ level, verdict }];
    });
    if (failed.length === 0) return undefined;
    const level = Math.min(...failed.map(each => each.level));
    // 文案点名能力，因此会向无权用户暴露该能力的**存在性**。这是评估后刻意保留的：
    // 改成「未知指令」式的模糊回应会牵动所有能力的拒绝语义（本函数同时服务 tools 与
    // commands 两个注入点），而开源项目里能力存在性本就公开——防泄漏不是这里的目标，
    // 说清「差多少等级」对用户更有用。指令的帮助（/help、-h、裸敲分组）另按本函数过滤，
    // 用不了的在那里当作不存在；直接执行时仍是这条点名的拒绝。
    // 被禁用的写哪一种写法命中的
    const deniedAs = [capability, ...(alias === undefined ? [] : [alias])].find(cap => matchAnyCap(denied, cap));
    const reason = deniedAs
      ? t('capabilityDenied', { capability: deniedAs })
      : minLevel === OWNER_RANK
        ? t('ownerOnlyCapability', { capability })
        : t('levelTooLow', { capability, required: minLevel, level });
    return failed.some(each => each.verdict === 'refuse') ? { refused: reason } : { below: reason };
  }

  meetsLevel(people: TurnPeople, threshold: Threshold): boolean {
    return everyone(people).every(person => {
      const level = this.level(person);
      return level === OWNER_RANK || (level >= 0 && level >= thresholdRank(threshold));
    });
  }

  /** 操作的生效声明：owner 在 authorityOverrides 里写了的那几项代替声明的（给了 alias 的，带 hash 的那条压过不带的） */
  policyOf(capability: string, declared: OperationPolicy, alias?: string): OperationPolicy {
    return { ...declared, ...this.overridesOf(capability, alias) };
  }

  /** 两种写法的覆盖叠起来：先叠不带 hash 的，再叠带 hash 的 */
  private overridesOf(capability: string, alias: string | undefined): Partial<OperationPolicy> {
    return { ...this.overrideOf(capability), ...(alias === undefined ? {} : this.overrideOf(alias)) };
  }

  /** owner 对这个能力写的覆盖：手写的配置是外来数据，写坏的项（门槛不是整数或 'owner'、确认不是真假）不算 */
  private overrideOf(capability: string): Partial<OperationPolicy> {
    const entry: unknown = this.config.get('authorityOverrides')?.[capability];
    if (typeof entry !== 'object' || entry === null) return {};
    const { level, inScope, confirm, inScopeConfirm } = entry as Record<string, unknown>;
    return {
      ...(isThreshold(level) && { level }),
      ...(isThreshold(inScope) && { inScope }),
      ...(typeof confirm === 'boolean' && { confirm }),
      ...(typeof inScopeConfirm === 'boolean' && { inScopeConfirm }),
    };
  }

  // ── 等级与组成员设置（owner 管理）──────────
  setUserLevel(target: UserIdentity, level: number): void {
    const key = identityKey(target.platform, target.userId);
    this.put(key, { ...this.store.get(key), level });
    this.logger.debug(`设置等级: ${key} → ${level}`);
  }

  /**
   * 覆盖式设 target 所属的权限组（去重，空即清空）。这次新加的组须都已定义，否则抛错并列出已有的组，记录不动；原有的组
   * 即使已被删掉也照收（删组不级联，原样保存不受它影响）。
   * 清空而记录留着时（还有等级或备注，或读取失败拒写期间）记成 `groups: []`：读取按字段合并时由它盖掉文件里的组
   */
  setUserGroups(target: UserIdentity, groups: readonly string[]): void {
    const key = identityKey(target.platform, target.userId);
    const record = this.store.get(key);
    const names = [...new Set(groups)];
    const defs = this.definedGroups();
    const unknown = names.filter(name => !defs.has(name) && !record?.groups?.includes(name));
    if (unknown.length > 0) {
      const known = [...defs.keys()];
      throw new TextError(
        known.length > 0 ? t('unknownGroups', { groups: unknown, known }) : t('noGroupsDefined', { groups: unknown }),
      );
    }
    this.put(key, { ...record, groups: names });
    this.logger.debug(`设置权限组: ${key} → [${names.join(', ')}]`);
  }

  /**
   * 写回一条记录：默认等级(0)、无备注、没有组时直接清记录（保持 users.json 精简）。读取失败拒写期间
   * 内存里看不到文件里的字段，删除会记成墓碑、之后读取成功时连同文件里的备注与组删掉整条记录；这时改为保留记录，
   * 读取按字段合并带上文件里的
   */
  private put(key: string, record: UserRecord): void {
    const empty = (record.level ?? DEFAULT_AUTHORITY) === DEFAULT_AUTHORITY && !record.note && !record.groups?.length;
    if (empty && !this.store.persistBlocked) this.store.delete(key);
    else this.store.set(key, record);
  }

  removeUser(platform: string, userId: string): void {
    const key = identityKey(platform, userId);
    if (this.store.delete(key)) this.logger.debug(`删除用户记录: ${key}`);
  }

  // ── 列表 ──────────────────────────────────────────────────
  /** 带所属组的用户记录：权限页与 /authority 用，契约的 AuthorityUserEntry 不带组 */
  listUsers(): Array<AuthorityUserEntry & { groups: string[] }> {
    return [...this.store.entries()].map(([key, record]) => {
      const idx = key.indexOf(':');
      const platform = key.slice(0, idx);
      const userId = key.slice(idx + 1);
      return {
        platform,
        userId,
        isOwner: this.isOwner(platform, userId),
        level: record.level ?? DEFAULT_AUTHORITY,
        note: record.note,
        groups: record.groups ?? [],
      };
    });
  }

  /** 等在飞的等级表读取落定（管理入口改等级前等它：首次读取完成前内存表是空的） */
  whenLoaded(): Promise<void> {
    return this.store.whenLoaded();
  }

  /** 等待落盘完成（拆卸路径与管理入口用；save() 本身只是把写挂上链） */
  flushed(): Promise<void> {
    return this.store.flushed();
  }

  save(): void {
    this.store.save();
  }

  /** users.json 加载失败而拒写（实现层状态，不在契约里）：管理动作据此在回执里注明改动未落盘 */
  get persistBlocked(): boolean {
    return this.store.persistBlocked;
  }

  /** users.json 上次加载失败的原因（实现层状态，不在契约里）：读不出来的提示据此写明原因 */
  get lastLoadError(): string | TextRef | undefined {
    return this.store.lastLoadError;
  }

  /** 最近一次写 users.json 失败（实现层状态，不在契约里）：管理动作据此在回执里注明改动未落盘 */
  get lastSaveFailed(): boolean {
    return this.store.lastSaveFailed;
  }
}
