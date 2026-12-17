import {
  type AuthorityService,
  type AuthorizeRequest,
  DEFAULT_AUTHORITY,
  type OperationPolicy,
  type Threshold,
  type TurnPeople,
  thresholdRank,
  type UserIdentity,
} from '@aalis/api-authority';
import type { StorageService } from '@aalis/api-storage';
import type { HostConfig, Logger } from '@aalis/core';
import { sameConfigValue } from '@aalis/schema-config';
import { TextError, type TextRef } from '@aalis/schema-i18n';
import { identityKey, parseIdentityKey } from '@aalis/schema-message';
import { isThreshold, matchAnyCap, OWNER_RANK, resolveAccess } from './authority-model.js';
import { t } from './texts.js';
import { type UserRecord, UserStore } from './user-store.js';

/** 裁决逐个判的人：名单里的每一个；空名单按一个查不到记录的人（undefined：0 级、没有组、不是 owner）判 */
const everyone = (people: TurnPeople): ReadonlyArray<UserIdentity | undefined> =>
  people.length > 0 ? people : [undefined];

/** 宿主配置里本插件校验着读的三项，校验之后的值（每次读都是新的一份） */
interface Checked {
  owners: UserIdentity[];
  deniedCapabilities: string[];
  authorityOverrides: Record<string, Partial<OperationPolicy>>;
}
type CheckedKey = keyof Checked;
const CHECKED_KEYS = ['owners', 'deniedCapabilities', 'authorityOverrides'] as const satisfies readonly CheckedKey[];

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 列表项：没写与写成 null 的按空，不是列表的整项按空，过不了 valid 的项不算。problems 给了时把写坏的地方逐处记进去；读值时不给，
 * 不生成文字
 */
function checkList<T>(
  raw: unknown,
  key: CheckedKey,
  valid: (item: unknown) => item is T,
  bad: (index: number) => TextRef,
  problems?: TextRef[],
): T[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    problems?.push(t('configNotList', { key }));
    return [];
  }
  return raw.filter((item, i): item is T => {
    if (valid(item)) return true;
    problems?.push(bad(i + 1));
    return false;
  });
}

/** 覆盖条目里认的项与写法：门槛写整数或 'owner'，确认写真假 */
const validOverride = (field: string, value: unknown): boolean =>
  field === 'confirm' ? typeof value === 'boolean' : (field === 'level' || field === 'inScope') && isThreshold(value);

/**
 * 三项各自的校验（手写的配置是外来数据）：owners 与 deniedCapabilities 见 checkList，写坏的项是缺字符串 platform 或 userId 的 owner
 * 与不是字符串的禁用规则；authorityOverrides 没写与写成 null 的按空，不是映射的整项按空，不是映射的条目不算，条目里写坏的项（不认的
 * 键、门槛与确认写法不对）不算。problems 同 checkList
 */
const CHECKS: { [K in CheckedKey]: (raw: unknown, problems?: TextRef[]) => Checked[K] } = {
  owners: (raw, problems) =>
    checkList(
      raw,
      'owners',
      (item): item is UserIdentity =>
        isMap(item) && typeof item.platform === 'string' && typeof item.userId === 'string',
      index => t('badOwnerEntry', { index }),
      problems,
    ),
  deniedCapabilities: (raw, problems) =>
    checkList(
      raw,
      'deniedCapabilities',
      (item): item is string => typeof item === 'string',
      index => t('badDeniedEntry', { index }),
      problems,
    ),
  authorityOverrides: (raw, problems) => {
    if (raw === undefined || raw === null) return {};
    if (!isMap(raw)) {
      problems?.push(t('configNotMap', { key: 'authorityOverrides' }));
      return {};
    }
    return Object.fromEntries(
      Object.entries(raw).flatMap(([capability, entry]) => {
        if (!isMap(entry)) {
          problems?.push(t('badOverrideEntry', { capability }));
          return [];
        }
        const fields = Object.entries(entry).filter(([field, set]) => {
          if (validOverride(field, set)) return true;
          problems?.push(t('badOverrideField', { capability, field }));
          return false;
        });
        return [[capability, Object.fromEntries(fields) as Partial<OperationPolicy>]];
      }),
    );
  },
};

/** overrides（校验过的覆盖）里对这个能力写的，两种写法的叠起来：先叠不带 hash 的，再叠带 hash 的 */
const overridesIn = (
  overrides: Checked['authorityOverrides'],
  capability: string,
  alias: string | undefined,
): Partial<OperationPolicy> => ({ ...overrides[capability], ...(alias === undefined ? {} : overrides[alias]) });

// ════════════════════════════════════════════════════════════
// AuthorityManager —— 等级加权限组的 AuthorityService 实现（策略层）
//
// owner=∞；每个外部身份一个登记等级（缺省 0，封禁=负数），可属于任意几个权限组；操作一个门槛（声明的，owner 在
// authorityOverrides 里改过的按改过的）；裁决的先后见 authority-model 的文件头（硬禁在 access 里先判一次，其余逐人按 resolveAccess）。一轮带的是人：名单里每个人各自过，人人都过才放行，等级与组每次判时现查。
// 组定义在宿主配置 authorityGroups，成员关系记在用户记录里，读写只在本类上。
// confirm 轴另在执行守卫里（plugin-authority 的 index.ts），要不要确认由这里叠上覆盖之后给出（policyOf）。
// 数据层（users.json v5 的等级与组成员存储）委托给 UserStore。
// ════════════════════════════════════════════════════════════

export class AuthorityManager implements AuthorityService {
  private store: UserStore;
  /** configProblems 上次交出时三项读到的原值 */
  private reported?: readonly unknown[];
  /** watchUsers 交来的回调 */
  private readonly watchers = new Set<() => void>();

  constructor(
    private readonly config: HostConfig,
    private readonly logger: Logger,
    storage: StorageService,
    /**
     * 一个不带 hash 的能力串（`tool:<名字>`、`command:<名字>`）此刻登记着的每一条的带 hash 的写法（`<type>:<alias>`），没有登记的
     * 为空；缺省一条登记都没有。不带 alias 的 authorize 据它判
     */
    private readonly aliasesOf: (capability: string) => readonly string[] = () => [],
  ) {
    this.store = new UserStore(storage, this.logger.child('authority'));
  }

  /** 读等级表；读落定之后（读成读不成都算）通知 watchUsers 交来的回调：重读可能整份换掉名单 */
  init(): Promise<void> {
    return this.store.load().finally(() => this.usersChanged());
  }

  /** 等级表每次变了（设等级、设组、删掉记录、重读落定）之后调 listener；交回摘掉它的函数 */
  watchUsers(listener: () => void): () => void {
    this.watchers.add(listener);
    return () => void this.watchers.delete(listener);
  }

  private usersChanged(): void {
    for (const listener of this.watchers) listener();
  }

  // ── 宿主配置里的 owners、deniedCapabilities、authorityOverrides ──
  /** 校验过的一项（见 CHECKS）：裁决与权限页每次都读它，写坏的部分不算 */
  checked<K extends CheckedKey>(key: K): Checked[K] {
    return CHECKS[key](this.config.get(key));
  }

  /**
   * 三项此刻写坏的地方。三项读到的值与上次交出时有不同才交出，否则为 undefined：激活时与配置文档改了之后由 index.ts 调，据它记告警、
   * 发提示，裁决与取数不报
   */
  configProblems(): readonly TextRef[] | undefined {
    const raw = CHECKED_KEYS.map(key => this.config.get(key));
    if (this.reported !== undefined && sameConfigValue(raw, this.reported)) return undefined;
    this.reported = raw;
    const problems: TextRef[] = [];
    for (const [i, key] of CHECKED_KEYS.entries()) CHECKS[key](raw[i], problems);
    return problems;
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
    return this.checked('owners').some(o => o.platform === platform && o.userId === userId);
  }

  ownerOn(platform: string): UserIdentity | undefined {
    return this.checked('owners').find(o => o.platform === platform);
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

  /**
   * 已定义的权限组（宿主配置 authorityGroups 校验之后的值，每次读都是新的一份）：组名 → 放行条目；整项不是映射的按没有组，手改坏了
   * 的组（条目不是数组）不算定义。裁决与权限页都读它，权限页写回也基于它
   */
  definedGroups(): Map<string, string[]> {
    const raw = this.config.get('authorityGroups');
    if (!isMap(raw)) return new Map();
    return new Map(Object.entries(raw).filter(([, entries]) => Array.isArray(entries)));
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
  /**
   * 给了 alias 的只判那一条。不给的问的是「这个名字」：这个名字此刻登记着的每一条（aliasesOf）各按自己的 alias 判，全部过了才算过，
   * 哪一条没过按那一条的原因回。同名的几条里 owner 收紧了任何一条都算没过，失败时关闭；只有一条登记（常见情形）时这一遍就是带上
   * 它的 alias 判的那一遍，结果相同。这个名字此刻一条登记都没有的（会话设置项、已撤回的工具）只按不带 hash 的写法判
   */
  authorize(people: TurnPeople, request: AuthorizeRequest): TextRef | null {
    const aliases = request.alias === undefined ? this.aliasesOf(request.capability) : [request.alias];
    const overrides = this.checked('authorityOverrides');
    for (const alias of aliases.length > 0 ? aliases : [undefined]) {
      const threshold = overridesIn(overrides, request.capability, alias).level ?? request.level;
      const verdict = this.access(people, request.capability, threshold, request.toolGroups, alias);
      if (verdict) return 'refused' in verdict ? verdict.refused : verdict.below;
    }
    return null;
  }

  /**
   * 执行守卫与 authorize 共用的裁决，门槛由调用方给（执行守卫给生效声明里的，已叠上覆盖）。全局硬禁与人无关，先判一次：命中即
   * refused，连 owner 都拒。没命中的，名单里每个人各自按 resolveAccess 判，空名单按一个查不到记录的人判：人人放行才放行
   * （undefined）；有人被封禁为 refused，不出审批卡；其余是门槛不够（below，工具调用可以出卡）。拒绝语的当前等级写没过的人里
   * 最低的。alias 是只指这一条登记的能力串，硬禁与组条目命中它也算
   */
  access(
    people: TurnPeople,
    capability: string,
    threshold: Threshold,
    toolGroups?: readonly string[],
    alias?: string,
  ): { refused: TextRef } | { below: TextRef } | undefined {
    const denied = this.checked('deniedCapabilities');
    // 文案点名能力，因此会向无权用户暴露该能力的**存在性**。这是评估后刻意保留的：
    // 改成「未知指令」式的模糊回应会牵动所有能力的拒绝语义（本函数同时服务 tools 与
    // commands 两个注入点），而开源项目里能力存在性本就公开——防泄漏不是这里的目标，
    // 说清「差多少等级」对用户更有用。指令的帮助（/help、-h、裸敲分组）另按本函数过滤，
    // 用不了的在那里当作不存在；直接执行时仍是这条点名的拒绝。
    // 被禁用的写哪一种写法命中的
    const deniedAs = [capability, ...(alias === undefined ? [] : [alias])].find(cap => matchAnyCap(denied, cap));
    if (deniedAs) return { refused: t('capabilityDenied', { capability: deniedAs }) };
    const minLevel = thresholdRank(threshold);
    const failed = everyone(people).flatMap(person => {
      const level = this.level(person);
      const verdict = resolveAccess({
        level,
        minLevel,
        capability,
        alias,
        granted: this.grantsOf(person),
        toolGroups,
      });
      return verdict === 'allow' ? [] : [{ level, verdict }];
    });
    if (failed.length === 0) return undefined;
    const level = Math.min(...failed.map(each => each.level));
    const reason =
      minLevel === OWNER_RANK
        ? t('ownerOnlyCapability', { capability })
        : t('levelTooLow', { capability, required: minLevel, level });
    return failed.some(each => each.verdict === 'refuse') ? { refused: reason } : { below: reason };
  }

  meetsLevel(people: TurnPeople, threshold: Threshold): boolean {
    return everyone(people).every(person => {
      const level = this.level(person);
      return level >= 0 && level >= thresholdRank(threshold);
    });
  }

  /** 操作的生效声明：owner 在 authorityOverrides 里写了的那几项代替声明的（给了 alias 的，带 hash 的那条压过不带的） */
  policyOf(capability: string, declared: OperationPolicy, alias?: string): OperationPolicy {
    return this.policies()(capability, declared, alias);
  }

  /** 读一次覆盖，交回按这一份查生效声明的函数（叠法同 policyOf）；配置之后改了要重新取 */
  policies(): (capability: string, declared: OperationPolicy, alias?: string) => OperationPolicy {
    const overrides = this.checked('authorityOverrides');
    return (capability, declared, alias) => ({ ...declared, ...overridesIn(overrides, capability, alias) });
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
    this.usersChanged();
  }

  removeUser(platform: string, userId: string): void {
    const key = identityKey(platform, userId);
    if (!this.store.delete(key)) return;
    this.logger.debug(`删除用户记录: ${key}`);
    this.usersChanged();
  }

  // ── 列表 ──────────────────────────────────────────────────
  /** 用户记录（owner 恒为 ∞ 的另记 isOwner；等级缺省 0，封禁为负数）带所属组：权限页与 /authority 用 */
  listUsers() {
    return [...this.store.entries()].map(([key, record]) => {
      // 键都带冒号：读入时滤掉了拆不出的，写入的由 identityKey 拼
      const { platform, userId } = parseIdentityKey(key)!;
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
