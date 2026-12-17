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
import { definitionOf, type PluginDiscovery, type PluginDiscoveryOptions } from './plugin-discovery.js';
import { describeDangling } from './secrets.js';

const bindRoot = (app: App) => app.bind({ services });
const roots = new WeakMap<App, ReturnType<typeof bindRoot>>();
/** 宿主根上的绑定，每个 App 只做一次：每绑一次都在根激活上留一份，到停机才撤 */
function rootOf(app: App): ReturnType<typeof bindRoot> {
  const held = roots.get(app);
  if (held) return held;
  const host = bindRoot(app);
  roots.set(app, host);
  return host;
}

/**
 * 后缀实例由配置段定义：在册而文档里没有它的段，就是等着卸载的（文件里删了它，卸载还没完成、或被停机拒绝），不是缺配置的。
 * 只有卸载碰它：同步会把默认值当成它的新配置段写回文件，重载会让它带着默认值重新激活。各轮热重载不排队，
 * 判断一律按当前文档现取
 */
export function awaitsUnload(store: ConfigStore, instanceId: string): boolean {
  return parseInstanceId(instanceId).suffix !== undefined && !Object.hasOwn(store.get('plugins'), instanceId);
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
 * 将各插件 schema 派生默认值中缺失的字段合并到配置；同时按 configSchema
 * 移除多余字段。返回发生变更的插件 instanceId 列表。
 *
 * 覆盖已登记的实例（等着卸载的后缀实例除外，见 {@link awaitsUnload}），以及文档里新出现、尚未登记的 `name:suffix` 实例
 * （模块已登记且 reusable 时，定义取法同热重载登记）：
 * 后者随后由热重载按文档登记，先在这里规范化，首次 apply 拿到的就是带默认值的这一份。
 *
 * `previous` 是热重载前的文档：密钥字段上的明文写进它在同一位置引用的键，与 WebUI 替换同一规则。
 * 不给（启动时）就取新键。
 *
 * 同步完校验各实例的配置、有问题的记一条 warn。校验只看同步后的配置段与停用标记：给了 `previous` 时，这两样都与它
 * 相同的实例不再校验，结果就是上一次记过的那些，每次重载都重记会把别的日志淹掉。
 *
 * 副作用：对每个变化条目 setPluginConfig；有变化、或各键的说明与上一次写盘用的不同（换了语言等）时落盘，只改了注释的
 * 手改不回写；移进密钥存储的字段写成之后才记日志。
 * 插件的 configSchema 经 `getPlugin(instanceId).definition` 读取
 * （状态摘要不携带定义）。
 */
export function syncPluginDefaults(
  app: App,
  store: ConfigStore,
  opts?: ConfigSyncOptions,
  previous?: Readonly<ConfigDocument>,
): string[] {
  const changed: string[] = [];
  const round: SyncRound = { moved: [], written: new Map() };
  const sectionIn = (doc: Readonly<ConfigDocument>, id: string) =>
    Object.hasOwn(doc.plugins, id) ? doc.plugins[id] : undefined;
  const sync = (definition: PluginDefinition, id: string): void => {
    const base = previous && sectionIn(previous, id);
    if (syncPluginConfig(app, store, definition, id, round, opts, base)) changed.push(id);
    const same =
      previous !== undefined &&
      sameConfigValue(base, sectionIn(store.getAll(), id)) &&
      (previous.disabledPlugins ?? []).includes(id) === store.isPluginDisabled(id);
    if (!same) warnConfigProblems(app, store, definition, id);
  };
  for (const status of app.plugins.getStatus()) {
    const entry = app.plugins.getPlugin(status.instanceId);
    if (!entry || awaitsUnload(store, status.instanceId)) continue;
    sync(entry.definition, status.instanceId);
  }
  for (const id of Object.keys(store.get('plugins'))) {
    if (app.plugins.getPlugin(id)) continue;
    const definition = definitionOf(app, id);
    if (definition) sync(definition, id);
  }
  const notes = describeConfig(app, store);
  if (changed.length > 0 || store.notesChanged(notes)) saveSyncedConfig(app, store, round.moved, notes);
  return changed;
}

/**
 * 宿主加载政策，交给 createPluginDiscovery 的 options：发现驱动每批定下要登记的定义后、交给 App 登记前，规范化各定义的主实例
 * 与已配置的复用实例，以及发现驱动同一批里按注册表里的定义登记的后缀实例（模块早已登记、不在这一批里，文档里有它的段而它
 * 还没登记；定义取法见 {@link definitionOf}）。这一批有改动、或带上这一批的定义之后各键的说明与上一次写盘用的不同
 * （装进了新插件）就落盘一次（冷启动整批至多一次，之后每次热扫描至多一次；写出的说明含这一批的定义）。
 * 不在导入时做：导入了不等于要登记，被跳过、拒载的定义按它的 schema 同步，会裁掉同名配置段的字段。
 * 发现驱动随后按文档取每个实例的配置交给 App，首次 apply 拿到的就是规范化后的这一份。
 * 有实例的配置段被改了就通知 host-config 的 watch。某个定义同步时抛错只记该条、不登记它，其余照常
 */
export function withPluginConfigSync(app: App, store: ConfigStore, opts?: ConfigSyncOptions): PluginDiscoveryOptions {
  return {
    prepare(definitions) {
      const ready: PluginDefinition[] = [];
      let changed = false;
      const round: SyncRound = { moved: [], written: new Map() };
      const sync = (definition: PluginDefinition, id: string): void => {
        const synced = syncPluginConfig(app, store, definition, id, round, opts);
        warnConfigProblems(app, store, definition, id);
        if (!synced) return;
        app.logger.debug(`同步插件配置: ${id}`);
        changed = true;
        store.changed();
      };
      for (const definition of definitions) {
        try {
          const ids = [definition.name];
          if (definition.reusable) {
            for (const id of Object.keys(store.get('plugins'))) {
              const { moduleName, suffix } = parseInstanceId(id);
              if (suffix && moduleName === definition.name) ids.push(id);
            }
          }
          for (const id of ids) sync(definition, id);
          ready.push(definition);
        } catch (err) {
          app.logger.error(`同步插件 "${definition.name}" 的配置失败，不加载:`, err);
        }
      }
      // 发现驱动同一批里还会按注册表里的定义登记文档里还没登记的后缀实例（模块早已登记、不在这一批里），先在这里规范化。
      // 模块在这一批里的跳过：已按这一批的定义同步过，换代码时注册表里还是旧定义，按它再同步一遍会按旧 schema 裁掉新字段。
      // 同步时抛错、不登记的那份不算在内：发现驱动这时按在册的定义登记它的后缀实例，这里也按在册的定义同步
      const batch = new Set(ready.map(definition => definition.name));
      for (const id of Object.keys(store.get('plugins'))) {
        if (app.plugins.getPlugin(id) || batch.has(parseInstanceId(id).moduleName)) continue;
        const definition = definitionOf(app, id);
        if (definition) sync(definition, id);
      }
      const notes = describeConfig(app, store, ready);
      if (changed || store.notesChanged(notes)) saveSyncedConfig(app, store, round.moved, notes);
      return ready;
    },
  };
}

/**
 * 配置外部变更时的处理：先核对服务偏好（全局与本插件），按启动路径同一政策同步，再把各实例的动作一起发出、一起等：
 * 卸载文件里已没有配置段的 `name:suffix` 实例，热重载配置有差异的（reload 换配置），停用名单里这一轮进出的实例停用或启用，
 * 经发现驱动登记文件里新出现的后缀实例（判据同冷启动与热扫描）。`previous` 是变更前的文档：核对偏好与停用名单的基线
 * （不给时只应用新文档里的：偏好全部应用，名单里列着的停用），也交给同步作拆密钥的基线（见 {@link syncPluginDefaults}）。
 * 同步段做完（各实例的动作已发出、还没开始等它们；同步段抛错时一样）文档与 `previous` 不同就通知 host-config 的 watch：
 * 热重载换下整份文档，不经 host-config 的写方法；文档到这里已定形，之后的动作不再改它，订阅方不等它们做完。
 * 只换了密钥文件、文档没换时不通知；不给 `previous` 时按变了处理。配置文件解析失败的变更到不了这里
 */
export async function handleConfigChanged(
  app: App,
  store: ConfigStore,
  discovery: Pick<PluginDiscovery, 'registerConfiguredInstances'>,
  opts?: ConfigSyncOptions,
  previous?: Readonly<ConfigDocument>,
): Promise<void> {
  app.logger.info('检测到配置变更，正在热重载...');
  const host = rootOf(app);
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

      // 与启动路径同一政策先同步一遍（补 schema 派生默认值缺失字段 + 裁剪 schema 外字段）
      // ——否则热重载读入的原始快照会绕过政策，内存态与启动态在字段清理上不一致。
      const synced = syncPluginDefaults(app, store, opts, previous);
      for (const id of synced) app.logger.debug(`热重载配置同步: ${id}`);

      // 启用中的插件由 reload 引起的状态变化通知 plugins.watch 的订阅；禁用插件只换配置、状态不变，这里都不必再补发。
      // 密钥文件的变更也走这里，只有解析结果变了的实例才重载
      /** 配置与运行态不同的：换配置、记日志；相同的不动 */
      const swap = (id: string): unknown => reloadFromDocument(app, store, id, '配置已变更');
      // 停用名单同样以文件为准，只碰这一轮在名单里进出的实例：名单没变的，记着失败的不借此重试，管理动作改了运行态、还没写进
      // 文档的不改回。新列进去的先停、停下再看配置（那时它停着，只换不起，日志照此说明）；拿掉的先换配置再启用，起来就是新配置。
      // 等着卸载的不另判：下面先发出它的卸载，卸载在途的登记内核不再接启停。
      // 每个实例的动作在发出的那一刻才按文档判：内核受理重载时当场叫停在跑的那次激活，它的取消监听可以在这个调用栈里经
      // host-config 改别的实例的配置或停用标记；排在后面的实例照改过的文档来，先判好再发的会把运行态发成文件里的那一份、与文档不一致。
      // 排在换配置之后的启用也在发出时再判一次：换配置落定之前，下一轮热重载或管理动作可以又把它列回名单，那时不启用
      const was = new Set(previous?.disabledPlugins);
      const actions = app.plugins.getStatus().map(({ instanceId: id }) => (): unknown => {
        const off = store.isPluginDisabled(id);
        if (off === was.has(id)) return swap(id);
        return off
          ? Promise.resolve(app.plugins.disable(id)).then(() => swap(id))
          : Promise.resolve(swap(id)).then(() => store.isPluginDisabled(id) || app.plugins.enable(id));
      });

      // 各实例的动作到这里才一起发出、一起等：一个清理不返回的实例只拖住它自己的动作与这一轮最后的「配置热重载完成」，
      // 别的实例照常换上新配置。卸完之后按那时的文档再登记一遍：卸载途中文件又把它加了回来的，
      // 这时才登记得上（还在册的不重复登记）。新出现的后缀实例按上面已规范化的文档登记，首次 apply 即带默认值
      settled = Promise.all([
        ...gone.map(id => {
          app.logger.info(`实例 ${id} 已不在配置文件中，正在卸载...`);
          return Promise.resolve(app.plugins.unload(id)).then(() => discovery.registerConfiguredInstances());
        }),
        ...actions.map(act => act()),
        discovery.registerConfiguredInstances(),
      ]);
    } finally {
      // 文档在这里已定形（同步段抛错时也已换下）：通知不等上面发出的动作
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
    if (!app.stopping) void handleConfigChanged(app, store, discovery, opts, previous);
  });
  app.bind({ lifecycle }).lifecycle.use.onDispose(unwatch);
}

/**
 * 按文档重新解析一个已登记实例的配置，与运行态不同就交给 reload 换上（禁用态只换配置、保持禁用），返回 reload 的结果；
 * 相同、或它是等着卸载的后缀实例时不重载，返回 undefined。悬空引用记 error，换了的按那时的状态记一行（`change` 是起因，
 * 如「配置已变更」）。两条日志都排在重载发出之后：日志的订阅方可以在回调里再提交这个实例，排在前面的话，交给 reload 的
 * 是它提交之前算好的那一份，运行态与文档就对不上。
 * 热重载与改了共用密钥之后的重载共用；不在这里 await，没有改动时调用方一路同步走完
 */
export function reloadFromDocument(
  app: App,
  store: ConfigStore,
  instanceId: string,
  change: string,
): false | Promise<true> | undefined {
  const entry = app.plugins.getPlugin(instanceId);
  if (!entry || awaitsUnload(store, instanceId)) return undefined;
  // 拿解析后的配置与运行态比：文档里是引用、运行态是原值，直接比永远不等
  const { config, dangling } = store.resolvePluginConfig(instanceId, entry.definition.configSchema);
  const changed = !sameConfigValue(config, entry.config);
  const reloading = changed ? app.plugins.reload(instanceId, { config }) : undefined;
  if (dangling.length > 0) app.logger.error(describeDangling(instanceId, dangling, store.secretsLabel).source);
  if (changed)
    app.logger.info(
      entry.state === 'disabled'
        ? `插件 ${instanceId} ${change}；插件已禁用，启用时按新配置激活`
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

/** 一轮同步（一次热重载、一批加载）里跨实例攒着的 */
interface SyncRound {
  /** 移进密钥存储的字段的说明：落盘写成之后才记日志 */
  moved: string[];
  /** 这一轮里已经写进密钥存储的键值：后面的实例拆密钥时据此不往同一个键写不同的值（见 splitSecrets） */
  written: Map<string, unknown>;
}

/** 同步一个实例的配置，返回文档有没有变。移进密钥存储的字段说明在这个实例写进文档之后才记进 `round.moved` */
function syncPluginConfig(
  app: App,
  store: ConfigStore,
  definition: PluginDefinition,
  id: string,
  round: SyncRound,
  opts?: ConfigSyncOptions,
  base?: Record<string, unknown>,
): boolean {
  const schema = definition.configSchema;
  const fileConfig = store.getPluginConfig(id);
  const normalized = normalizePluginConfig(schema, fileConfig, opts);
  // 密钥字段上的明文（手写进配置文件的、旧配置里的）移进密钥存储，文档里换成引用。这会改写用户刚编辑过的文件，
  // 日志只写路径与键，不写值
  const { doc, writes, placed } = store.splitPluginSecrets(id, schema, normalized.config, base, round.written);
  store.commitSecrets(writes);
  for (const [key, value] of writes) round.written.set(key, value);
  if (JSON.stringify(doc) === JSON.stringify(fileConfig)) return false;
  // 裁掉的字段里的引用不记成待删：那是手改留下的（如字段名写错），键留在密钥存储里，由人经 unreferencedSecrets 处置
  store.setPluginConfig(id, doc, { keepSecrets: true });
  // 拆出了密钥时文档换成了引用、与原段必然不同，一定走到这里
  for (const p of placed) round.moved.push(`${id} 的 ${p.path} 移进 ${toSource(store.secretsLabel)}（键 ${p.key}）`);
  // 裁剪的告警排在写完文档之后（裁掉了字段的文档同样与原段不同，一定走到这里）：日志的订阅方可以在回调里提交这个实例，
  // 排在前面的话，上面写下的是它提交之前算好的那一份，把它的提交盖掉
  warnTrimmed(app, id, normalized.trimmed);
  return true;
}

/**
 * 校验一个实例同步之后的配置，有问题记一条 warn。脏值只告警、不改文档也不拦登记，读取时怎么处置归插件（parseConfig 回落
 * 默认值、忽略或拒绝激活）；禁用实例的休眠配置不产生必填缺失噪音
 */
function warnConfigProblems(app: App, store: ConfigStore, definition: PluginDefinition, id: string): void {
  if (store.isPluginDisabled(id)) return;
  const problems = validateConfig(definition.configSchema, store.getPluginConfig(id));
  if (problems.length === 0) return;
  const detail = problems.map(p => `${p.path}: ${p.message}`).join('；');
  app.logger.warn(`配置校验：${id} 有 ${problems.length} 处问题：${detail}`);
}

/** 落盘之后删没人引用的键没删成（见 Persisted.orphansKept）：点名记一条 warn，配置同步与 host-config 的 save 同一句 */
export function warnOrphansKept(app: App, store: ConfigStore, { orphansKept }: Persisted): void {
  if (orphansKept)
    app.logger.warn(
      `${toSource(store.secretsLabel)} 里没人引用的键没删成，留到下次保存再删：${orphansKept.keys.join('、')}`,
      orphansKept.error,
    );
}

/**
 * 落盘；`moved` 是这批移进密钥存储的字段，写成之后才记：拒写或写失败时明文还在配置文件里；密钥存储不落盘的宿主没有
 * 写盘，不记
 */
function saveSyncedConfig(app: App, store: ConfigStore, moved: readonly string[], notes: ConfigNotes): void {
  store.persist(notes).then(
    result => {
      if (store.savesSecrets) for (const line of moved) app.logger.info(`配置同步：已把 ${line}`);
      warnOrphansKept(app, store, result);
    },
    err => {
      // 拒写是保护盘上外部修改的预期结果，与 host-config 的 save 同一口径：一行告警，不带栈
      if (isConfigSaveRefused(err)) app.logger.warn(`配置同步未落盘：${err.message}`);
      else app.logger.warn('配置同步落盘失败:', err);
    },
  );
}
