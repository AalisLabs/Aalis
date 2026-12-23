// ============================================================
// config-sync —— 插件配置同步政策 + 配置热重载编排（宿主政策层）
//
//   - syncPluginDefaults：schema 派生默认值回填 + 按 configSchema 裁剪未知字段 + 密钥字段上的明文移进密钥存储
//   - handleConfigChanged / installConfigHotReload：配置外部变更的 diff 与重载编排（后缀实例随文件增删登记或卸载，
//     停用名单里进出的实例随之停用或启用）
//
// 这些是**政策**（要不要裁剪、怎么合并、何时重载）。配置文档在 config-store，App 只持有
// 运行态与 reload 机制；把这些按先后接到 App 上的是 host.ts。
// ============================================================

import { lifecycle, type PluginDefinition, services } from '@aalis/kernel';
import {
  deepMergeDefaults,
  defaultsFrom,
  parseInstanceId,
  removeExtraFields,
  sameConfigValue,
  validateConfig,
} from '@aalis/schema-config';
import { toSource } from '@aalis/schema-i18n';
import type { App } from './app.js';
import { describeConfig } from './config-notes.js';
import { applyServicePreferences, type ConfigNotes, type ConfigStore, type Persisted } from './config-store.js';
import { type ConfigDocument, isConfigSaveRefused } from './host-config-contract.js';
import type { PluginDiscovery, PluginDiscoveryOptions } from './plugin-discovery.js';
import { describeDangling, type SplitSecrets } from './secrets.js';

/**
 * 后缀实例由配置段定义：在册而文档里没有它的段，就是等着卸载的（文件里删了它，卸载还没完成、或被停机拒绝），不是缺配置的。
 * 只有卸载碰它：同步会把默认值当成它的新配置段写回文件，重载会让它带着默认值重新激活。各轮热重载不排队，
 * 判断一律按当前文档现取
 */
export function awaitsUnload(store: ConfigStore, instanceId: string): boolean {
  return parseInstanceId(instanceId).suffix !== undefined && !Object.hasOwn(store.get('plugins'), instanceId);
}

/**
 * 正在关、配置段在这一次变更之前就删了的（市场卸载并删配置时先删段，不等它关完），这一轮热重载不碰：它不是缺配置的，
 * 补默认值会把删掉的段写回文件。重启、停用途中的也显示正在关，从状态上分不出是哪一种，段是这一次手改删掉的一律照常补
 */
function closingWithoutSection(
  app: App,
  store: ConfigStore,
  previous: Readonly<ConfigDocument>,
  instanceId: string,
): boolean {
  return (
    app.plugins.getPlugin(instanceId)?.state === 'deactivating' &&
    !Object.hasOwn(previous.plugins, instanceId) &&
    !Object.hasOwn(store.get('plugins'), instanceId)
  );
}

/** 这个实例的配置段与 `previous`（热重载前内存里的文档）里的相同 */
function sameSection(store: ConfigStore, previous: Readonly<ConfigDocument>, instanceId: string): boolean {
  return sameConfigValue(previous.plugins[instanceId], store.getAll().plugins[instanceId]);
}

export interface ConfigSyncOptions {
  /**
   * 是否按 configSchema 裁剪未知字段（默认 `true`），配置同步与 host-config 的 applyPluginConfig 同一政策。
   * 设为 `false` 时保留 schema 外的字段——适合允许手写实验性配置、
   * 或 schema 滞后于实现的场景。
   */
  trimUnknownFields?: boolean;
}

/**
 * 热重载换下文档之后，按各自的 configSchema 同步已登记实例的配置段：补上 schema 派生的默认值，裁掉多余字段，把密钥字段上的
 * 明文移进密钥存储。返回配置段变了的实例。不碰的有两种，见 {@link awaitsUnload} 与 {@link closingWithoutSection}；文件里新出现的
 * 后缀实例不在这里，发现驱动登记它时当场同步（见 {@link withPluginConfigSync}）。
 *
 * 同步完校验各实例的配置、有问题的记一条 warn。校验只看同步后的配置段与停用标记：这两样都与 `previous`（热重载前内存里的
 * 文档）相同的实例不再校验，结果就是上一次记过的那些，每次重载都重记会把别的日志淹掉。
 *
 * 要不要落盘见 {@link saveRound}，只改了注释的手改不回写；移进密钥存储的字段写成之后才记日志
 */
export function syncPluginDefaults(
  app: App,
  store: ConfigStore,
  previous: Readonly<ConfigDocument>,
  opts?: ConfigSyncOptions,
): string[] {
  const round = newRound();
  for (const { instanceId: id } of app.plugins.getStatus()) {
    const definition = app.plugins.getPlugin(id)?.definition;
    if (!definition || awaitsUnload(store, id) || closingWithoutSection(app, store, previous, id)) continue;
    const synced = syncPluginConfig(store, definition, id, opts);
    keep(app, store, round, id, synced);
    const same =
      sameSection(store, previous, id) && (previous.disabledPlugins ?? []).includes(id) === store.isPluginDisabled(id);
    if (!same) warnConfigProblems(app, store, definition, id);
  }
  saveRound(app, store, round);
  return round.changed;
}

/**
 * 宿主加载政策，交给 createPluginDiscovery 的 options：发现驱动把一个实例交给 App 之前（冷启动、热扫描、热重载时的登记，
 * 给已登记的包换代码），当场按要跑的那份定义规范化它的配置段，首次 apply 拿到的就是规范化后的这一份；App 没受理的撤销。
 * 不在导入时做：导入了不等于要登记，被跳过、拒载的定义按它的 schema 同步，会裁掉同名配置段的字段。
 * 一批交完之后至多落盘一次（见 {@link saveRound}）。配置段被改了就通知 host-config 的 watch
 */
export function withPluginConfigSync(app: App, store: ConfigStore, opts?: ConfigSyncOptions): PluginDiscoveryOptions {
  let round = newRound();
  return {
    prepare(definition, id) {
      // 换代码时可以轮到等着卸载的后缀实例：不给它补回配置段（卸载还没发出的，内核照常受理它换代码）
      if (awaitsUnload(store, id)) return () => {};
      const synced = syncPluginConfig(store, definition, id, opts);
      return accepted => {
        if (!accepted) return synced?.undo();
        keep(app, store, round, id, synced);
        if (synced) {
          store.changed();
          app.logger.debug(`同步插件配置: ${id}`);
        }
        warnConfigProblems(app, store, definition, id);
      };
    },
    settle() {
      const done = round;
      round = newRound();
      saveRound(app, store, done);
    },
  };
}

/**
 * 配置外部变更时的处理：先核对服务偏好（全局与本插件），按启动路径同一政策同步，再把各实例的动作一起发出、一起等：
 * 卸载文件里已没有配置段的 `name:suffix` 实例，热重载配置有差异的（reload 换配置），停用名单里这一轮进出的实例停用或启用，
 * 经发现驱动登记文件里新出现的后缀实例（判据同冷启动与热扫描）。`previous` 是变更前内存里的文档：核对偏好与停用名单的基线。
 * 同步段做完（各实例的动作已发出、还没开始等它们；同步段抛错时一样）文档与 `previous` 不同就通知 host-config 的 watch：
 * 热重载换下整份文档，不经 host-config 的写方法；订阅方不等那些动作做完，之后登记实例时同步又改了文档的另有通知。
 * 只换了密钥文件、文档没换时不通知。配置文件解析失败的变更到不了这里
 */
export async function handleConfigChanged(
  app: App,
  store: ConfigStore,
  discovery: Pick<PluginDiscovery, 'registerConfiguredInstances'>,
  previous: Readonly<ConfigDocument>,
  opts?: ConfigSyncOptions,
): Promise<void> {
  app.logger.info('检测到配置变更，正在热重载...');
  const host = app.bind({ services });
  try {
    let settled: Promise<unknown>;
    try {
      applyServicePreferences(host.services.use, store.getAll(), previous);
      // 后缀实例由配置段定义，冷启动只登记文件里有的；重载同样以文件为准，没有配置段的就卸载，新出现的登记。
      // 等着卸载的，下面的同步与重载都不碰，见 awaitsUnload
      const gone = app.plugins
        .getStatus()
        .map(status => status.instanceId)
        .filter(id => awaitsUnload(store, id));

      // 在册的实例按登记时的同一政策先同步一遍（补 schema 派生默认值缺失字段 + 裁剪 schema 外字段）
      // ——否则热重载读入的原始快照会绕过政策，内存态与启动态在字段清理上不一致。
      const synced = syncPluginDefaults(app, store, previous, opts);
      for (const id of synced) app.logger.debug(`热重载配置同步: ${id}`);

      // 启用中的插件由 reload 引起的状态变化通知 plugins.watch 的订阅；停用插件只换配置、状态不变，这里都不必再补发。
      // 密钥文件的变更也走这里，只有解析结果变了的实例才重载
      /** 配置与运行态不同的，或 `edited` 而还没起来的（见 {@link reloadFromDocument}）：换配置、记日志；别的不动 */
      const swap = (id: string, edited = false): unknown =>
        closingWithoutSection(app, store, previous, id) || reloadFromDocument(app, store, id, '配置已变更', edited);
      // 停用名单同样以文件为准，只碰这一轮在名单里进出的实例：名单没变的，记着失败的不借此重试，管理动作改了运行态、还没写进
      // 文档的不改回。新列进去的先停、停下再看配置（那时它停着，只换不起，日志照此说明）；拿掉的先换配置再启用，起来就是新配置。
      // 等着卸载的不另判：下面先发出它的卸载，卸载在途的登记内核不再接启停。
      // 每个实例的动作在发出的那一刻才按文档判：内核受理重载时当场叫停在跑的那次激活，它的取消监听可以在这个调用栈里经
      // host-config 改别的实例的配置或停用标记；排在后面的实例照改过的文档来，先判好再发的会把运行态发成文件里的那一份、与文档不一致。
      // 排在换配置之后的启用也在发出时再判一次：换配置落定之前，下一轮热重载或管理动作可以又把它列回名单，那时不启用
      const was = new Set(previous.disabledPlugins);
      const actions = app.plugins.getStatus().map(({ instanceId: id }) => (): unknown => {
        const off = store.isPluginDisabled(id);
        // 只有这里带上「配置段改过」：下面两支里它是停着的，停下之后那一步等到时它若又被启用，起的已是改过的配置
        if (off === was.has(id)) return swap(id, !sameSection(store, previous, id));
        return off
          ? Promise.resolve(app.plugins.disable(id)).then(() => swap(id))
          : Promise.resolve(swap(id)).then(() => store.isPluginDisabled(id) || app.plugins.enable(id));
      });

      // 各实例的动作到这里才一起发出、一起等：一个清理不返回的实例只拖住它自己的动作与这一轮最后的「配置热重载完成」，
      // 别的实例照常换上新配置。卸完之后按那时的文档再登记一遍：卸载途中文件又把它加了回来的，
      // 这时才登记得上（还在册的不重复登记）
      settled = Promise.all([
        ...gone.map(id => {
          app.logger.info(`实例 ${id} 已不在配置文件中，正在卸载...`);
          return Promise.resolve(app.plugins.unload(id)).then(() => discovery.registerConfiguredInstances());
        }),
        ...actions.map(act => act()),
        discovery.registerConfiguredInstances(),
      ]);
    } finally {
      // 文档在这里已换下、同步过（同步段抛错时也已换下）：通知不等上面发出的动作
      if (!sameConfigValue(previous, store.getAll())) store.changed();
    }
    await settled;
    app.logger.info('配置热重载完成');
  } catch (e) {
    app.logger.error('配置热重载失败:', e);
  }
}

/**
 * 把配置文件对齐到现在的说明：加载完一批插件之后调（那时各插件的 schema 与 i18n 都已在场）。生成的文本与盘上相同时不重写；
 * 拒写、写失败只记一条告警
 */
export function alignConfigFile(app: App, store: ConfigStore): void {
  saveSyncedConfig(app, store, [], describeConfig(app, store));
}

/**
 * 接管配置外部变更监听（配置与密钥存储的 provider 都不支持 watch 时收不到变更）。应用开始停机之后到来的变更不再重载；
 * 监听在宿主根清理时摘掉（那时插件都已关完）。`Host.start()` 在发现插件之前调
 */
export function installConfigHotReload(
  app: App,
  store: ConfigStore,
  discovery: Pick<PluginDiscovery, 'registerConfiguredInstances'>,
  opts?: ConfigSyncOptions,
): void {
  const unwatch = store.watch(previous => {
    if (!app.stopping) void handleConfigChanged(app, store, discovery, previous, opts);
  });
  app.bind({ lifecycle }).lifecycle.use.onDispose(unwatch);
}

/**
 * 按文档重新解析一个已登记实例的配置，与运行态不同就交给 reload 换上（停用态只换配置、保持停用），返回 reload 的结果；
 * 相同、或它是等着卸载的后缀实例时不重载，返回 undefined。悬空引用记 error，换了的按那时的状态记一行（`change` 是起因，
 * 如「配置已变更」）。热重载与改了共用密钥之后的重载共用；不在这里 await，没有改动时调用方一路同步走完。
 * `edited` 是它的配置段这一次改过：还没起来的（正在启动，或启动失败、回滚没做完的也算）因此重来，改的全是不进运行态的
 * 条目、与运行态相同时也一样：那一次可能是按旧值走的，之后没有别的事会让它按新值再起
 */
export function reloadFromDocument(
  app: App,
  store: ConfigStore,
  instanceId: string,
  change: string,
  edited = false,
): false | Promise<true> | undefined {
  const entry = app.plugins.getPlugin(instanceId);
  if (!entry || awaitsUnload(store, instanceId)) return undefined;
  // 拿解析后的配置与运行态比：文档里是引用、运行态是原值，直接比永远不等
  const { config, dangling } = store.resolvePluginConfig(instanceId, entry.definition.configSchema);
  const changed =
    !sameConfigValue(config, entry.config) || (edited && (entry.state === 'activating' || entry.failure !== undefined));
  const reloading = changed ? app.plugins.reload(instanceId, { config }) : undefined;
  if (dangling.length > 0) app.logger.error(describeDangling(instanceId, dangling, store.secretsLabel).source);
  // 内核没受理的（实例正在卸载、新配置无效）不说正在重新加载
  if (reloading)
    app.logger.info(
      entry.state === 'disabled'
        ? `插件 ${instanceId} ${change}；插件已停用，启用时按新配置激活`
        : `插件 ${instanceId} ${change}，正在重新加载...`,
    );
  return reloading;
}

/**
 * 宿主的插件配置政策，配置同步与 host-config 的 applyPluginConfig 共用：把 configSchema 派生的默认值深合并进配置，
 * 宿主裁剪时（缺省）按 configSchema 删掉 schema 外字段；没有 configSchema、或它是空对象的不裁。`trimmed` 是删掉的字段
 * 路径（分组里的写成 `组.键`）。不改入参
 */
export function normalizePluginConfig(
  schema: PluginDefinition['configSchema'],
  config: Record<string, unknown>,
  opts?: ConfigSyncOptions,
): { config: Record<string, unknown>; trimmed: string[] } {
  const merged = deepMergeDefaults(defaultsFrom(schema), config);
  const trimmed: string[] = [];
  if (!(opts?.trimUnknownFields ?? true) || !schema || Object.keys(schema).length === 0) {
    return { config: merged, trimmed };
  }
  return { config: removeExtraFields(merged, schema, trimmed), trimmed };
}

/** 裁掉了 schema 外字段时点名记一条 warn，配置同步与 applyPluginConfig 同一句 */
export function warnTrimmed(app: App, id: string, trimmed: readonly string[]): void {
  if (trimmed.length > 0) app.logger.warn(`配置同步：${id} 裁掉 schema 外字段 [${trimmed.join(', ')}]`);
}

// ---- helpers ----

/** 一轮同步（一次热重载、一批登记或换代码）里跨实例攒着的 */
interface SyncRound {
  /** 配置段变了的实例 */
  changed: string[];
  /** 移进密钥存储的字段的说明：落盘写成之后才记日志 */
  moved: string[];
  /** 有实例引用着的键要补空条目（见 {@link ConfigStore.lacksSecrets}） */
  lacking: boolean;
}

const newRound = (): SyncRound => ({ changed: [], moved: [], lacking: false });

/**
 * 一轮同步完：有实例的配置段变了、有引用要补空条目、或各键的说明与上一次写盘用的不同（换了语言、装进了新插件等），就落盘一次
 */
function saveRound(app: App, store: ConfigStore, round: SyncRound): void {
  const notes = describeConfig(app, store);
  if (round.changed.length > 0 || round.lacking || store.notesChanged(notes))
    saveSyncedConfig(app, store, round.moved, notes);
}

/** 一个实例的配置段同步的结果 */
interface SyncedConfig extends Pick<SplitSecrets, 'placed'> {
  /** 裁掉的字段路径 */
  trimmed: string[];
  /** 撤销，见 ConfigStore 的 submitPluginConfig */
  undo(): void;
}

/** 同步一个实例的配置段，写进文档与密钥存储：没有变化的返回 undefined。留下结果的再调 {@link keep} */
function syncPluginConfig(
  store: ConfigStore,
  definition: PluginDefinition,
  id: string,
  opts?: ConfigSyncOptions,
): SyncedConfig | undefined {
  const schema = definition.configSchema;
  const fileConfig = store.getPluginConfig(id);
  const normalized = normalizePluginConfig(schema, fileConfig, opts);
  // 密钥字段上的明文（手写进配置文件的、旧配置里的）移进密钥存储，文档里换成引用。这会改写用户刚编辑过的文件，
  // 日志只写路径与键，不写值。明文所在的位置没有引用，都取新键：手改把引用写岔了也当明文收下，不能盖掉原来的密钥
  const { doc, writes, placed } = store.splitPluginSecrets(id, schema, normalized.config);
  if (JSON.stringify(doc) === JSON.stringify(fileConfig)) return undefined;
  // 裁掉的字段里的引用不记成待删：那是手改留下的（如字段名写错），键留在密钥存储里，由人经 unreferencedSecrets 处置
  const undo = store.submitPluginConfig(id, doc, writes, { keepSecrets: true });
  return { trimmed: normalized.trimmed, placed, undo };
}

/** 一个实例的同步结果（没有变化的是 undefined）留下：记进这一轮，裁掉的字段点名 */
function keep(app: App, store: ConfigStore, round: SyncRound, id: string, synced: SyncedConfig | undefined): void {
  if (store.lacksSecrets(id)) round.lacking = true;
  if (!synced) return;
  round.changed.push(id);
  for (const p of synced.placed)
    round.moved.push(`${id} 的 ${p.path} 移进 ${toSource(store.secretsLabel)}（键 ${p.key}）`);
  warnTrimmed(app, id, synced.trimmed);
}

/**
 * 校验一个实例同步之后的配置，有问题记一条 warn。脏值只告警、不改文档也不拦登记，读取时怎么处置归插件（parseConfig 回落
 * 默认值、忽略或拒绝激活）；停用实例的休眠配置不产生必填缺失噪音
 */
function warnConfigProblems(app: App, store: ConfigStore, definition: PluginDefinition, id: string): void {
  if (store.isPluginDisabled(id)) return;
  const problems = validateConfig(definition.configSchema, store.getPluginConfig(id));
  if (problems.length === 0) return;
  const detail = problems.map(p => `${p.path}: ${p.message}`).join('；');
  app.logger.warn(`配置校验：${id} 有 ${problems.length} 处问题：${detail}`);
}

/** 落盘之后整理密钥文件没做成（见 Persisted.untidied）：点名记一条 warn，配置同步与 host-config 的 save 同一句 */
export function warnUntidied(app: App, store: ConfigStore, { untidied }: Persisted): void {
  if (!untidied) return;
  const { orphans, blanks, error } = untidied;
  const parts = [
    ...(orphans.length > 0 ? [`没人引用的键没删成，还留着：${orphans.join('、')}`] : []),
    ...(blanks.length > 0 ? [`缺的键没补上空条目：${blanks.join('、')}`] : []),
  ];
  app.logger.warn(`${toSource(store.secretsLabel)} 里${parts.join('；')}`, error);
}

/**
 * 落盘；`moved` 是这批移进密钥存储的字段，写成之后才记：拒写或写失败时明文还在配置文件里；密钥存储不落盘的宿主没有
 * 写盘，不记
 */
function saveSyncedConfig(app: App, store: ConfigStore, moved: readonly string[], notes: ConfigNotes): void {
  store.persist(notes, true).then(
    result => {
      if (store.savesSecrets) for (const line of moved) app.logger.info(`配置同步：已把 ${line}`);
      warnUntidied(app, store, result);
    },
    err => {
      // 拒写是保护盘上外部修改的预期结果，与 host-config 的 save 同一口径：一行告警，不带栈
      if (isConfigSaveRefused(err)) app.logger.warn(`配置同步未落盘：${err.message}`);
      else app.logger.warn('配置同步落盘失败:', err);
    },
  );
}
