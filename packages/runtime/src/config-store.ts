// ============================================================
// config-store —— 宿主配置文档（内存态 + 危险键闸 + 落盘委托）、密钥存储与 host-config 服务
//
// 运行态（实例配置、禁用态、服务偏好）在 core；本模块持「下次启动用什么」的文档：
//   - 启动：宿主从文档取每个实例的配置（解析密钥引用后）与禁用标记交给 app.plugin，偏好（全局与本插件）经根绑定
//     services.prefer 应用，热重载时按改动前后的文档核对；
//   - 运行：改插件配置经 host-config 的 applyPluginConfig 一步完成；启停、偏好等管理动作只改运行态，
//     要跨重启保留的调用方经 host-config 自己写文档并 save()。
// 文档是文档形态：schema 里 `secret: true` 的字段只放引用 `{ $secret: '<键>' }`，值在密钥存储里（见 secrets.ts）。
// 本模块不碰文件：持久化与外部变更监听由注入的 provider 完成。
// ============================================================

import { isDeepStrictEqual } from 'node:util';
import { type CheckResult, doctor } from '@aalis/api-doctor';
import {
  type AalisConfig,
  type ApplyPluginConfigResult,
  type HostConfig,
  hostConfig,
  isConfigSaveRefused,
} from '@aalis/api-host-config';
import { type App, type PreferenceScope, provide, type Services, services } from '@aalis/core';
import {
  CORE_CONFIG_SCHEMA,
  type ConfigSchema,
  cloneConfigObject,
  defaultsFrom,
  isSessionField,
  isUnsafeConfigKey,
} from '@aalis/schema-config';
import { TextError } from '@aalis/schema-i18n';
import { describeConfig } from './config-notes.js';
import { awaitsUnload, type ConfigSyncOptions, configToReload } from './config-sync.js';
import type { ConfigNotes } from './config-text.js';
import { definitionOf } from './plugin-discovery.js';
import {
  describeDangling,
  plainSecretPaths,
  type ResolvedSecrets,
  referencedKeys,
  resolveSecrets,
  type SplitSecrets,
  secretPlaces,
  splitSecrets,
} from './secrets.js';
import { t } from './texts.js';
import { describeNonMapping } from './yaml-file.js';

/**
 * 配置提供者：负责持久化层。文档由宿主在构造前自己加载好传入，provider 不必提供 load()。
 */
export interface ConfigProvider {
  /**
   * 持久化当前完整文档；`notes` 是这时各键的说明，写成文件的实现拿它生成注释。不提供表示宿主不持久化（内存配置 /
   * 只读部署），save() 立即兑现、不写盘。
   * 不排队也不去重：上一次未结束时可能再次被调用，实现须可重入；传入的是活对象，
   * 跨 await 使用须自行复制；写的原子性与外部编辑的合并由实现自负。
   */
  save?(config: AalisConfig, notes: ConfigNotes): void | Promise<void>;
  /** 订阅外部对配置源的变更；返回 dispose */
  watch?(onChange: (next: AalisConfig) => void): () => void;
}

/** 密钥存储的持久化层（Node 宿主是数据目录的 secrets.yaml）。约定同 {@link ConfigProvider} */
export interface SecretProvider {
  save?(values: Record<string, unknown>): void | Promise<void>;
  watch?(onChange: (next: Record<string, unknown>) => void): () => void;
}

/**
 * 宿主持有的配置文档。读写方法与插件经 host-config 看到的同名，但读法交出文档里的活对象（插件拿到的是复制品），写方法
 * 不检查形态（宿主自己的同步先拆后写）、不拦 plugins 整块替换、不通知订阅方（要通知另调 `changed`）；落盘、外部变更监听与密钥的换算只给宿主：
 * `persist(notes)` 是裸落盘，不记日志，先写密钥再写文档（连同这时各键的说明，见 config-notes.ts 的 describeConfig），兑现值
 * 表示文档是否交给了 provider 落盘（provider 不提供 save 时为 false），失败原样以拒绝传出。插件拿到的 `save()` 由
 * {@link installHostConfig} 包上说明、日志与「拒绝已处理」，
 * 两者名字不同，本对象因此不能被误当成 HostConfig 直接交出去。
 * 裁剪政策 `trimUnknownFields` 是宿主的同步政策、不属文档，同样由 {@link installHostConfig} 填入。
 */
export interface ConfigStore extends Omit<HostConfig, 'save' | 'trimUnknownFields' | 'applyPluginConfig' | 'watch'> {
  persist(notes: ConfigNotes): Promise<boolean>;
  /** 订阅「文档在内存里被改了」（host-config 的 watch 接在这里，见 {@link ConfigStore.changed}）；返回退订 */
  subscribe(fn: () => void): () => void;
  /** 通知订阅方文档被改了：下一个微任务里各调一次，期间再调的合并进这一次；只调那时还登记着的 */
  changed(): void;
  /**
   * `notes` 与上一次写成时用的说明不同（装了插件、换了语言、插件改了说明）。本进程还没写成过时为 false：那时不知道盘上
   * 用的是哪一份，由加载完之后的那一次对齐去比文本
   */
  notesChanged(notes: ConfigNotes): boolean;
  /**
   * 订阅外部变更（配置文件或密钥文件；新内容已过同一道闸替换进来后回调，参数是替换前的文档）；单订阅者，返回退订。
   * 密钥文件拒写之后的那次变更按文件核对，同主配置拒写：还没写成的密钥作废，文档退回配置文件上最后读入或写出的那一份
   */
  watch(onChange: (previous: Readonly<AalisConfig>) => void): () => void;
  unwatch(): void;
  /** 宿主有没有密钥存储：没有时密钥照旧以明文留在文档里，不拆 */
  readonly hasSecretStore: boolean;
  /**
   * 文档形态解析成运行态：`doc` 缺省取该实例在文档里的配置；`staged` 是还没提交的写入，优先于存储。
   * 悬空的引用原样留着并列在 dangling 里。顶层带标记的字段（schema 里写了 `session`，判定见 isSessionField）不进运行态：
   * 插件经会话设置的读取器读它们，登记、热重载与 applyPluginConfig 比较的都是去掉它们之后的配置，只改它们不重载插件
   */
  resolvePluginConfig(
    instanceId: string,
    schema: ConfigSchema | undefined,
    doc?: Record<string, unknown>,
    staged?: ReadonlyMap<string, unknown>,
  ): ResolvedSecrets;
  /**
   * 提交的配置拆成文档形态（见 secrets.ts 的 splitSecrets）。`base` 是改动前的文档，缺省取该实例当前的文档。
   * 只暂存、不写存储；没有密钥存储时原样返回
   */
  splitPluginSecrets(
    instanceId: string,
    schema: ConfigSchema | undefined,
    submitted: Record<string, unknown>,
    base?: Record<string, unknown>,
  ): SplitSecrets;
  /** 把暂存的写入提交进密钥存储，返回撤回函数（恢复写之前的值） */
  commitSecrets(writes: ReadonlyMap<string, unknown>): () => void;
}

/**
 * 插件 id 不得当 `plugins` / 禁用名单的对象键——那三条会落到原型链。
 * 按 id 取放的入口共用这一抛错，文案给 WebUI 映射 400。
 */
function assertSafePluginId(id: string): void {
  if (isUnsafeConfigKey(id)) throw new TextError(t('unsafePluginId', { id }));
}

export interface SecretStoreInit {
  values: Record<string, unknown>;
  provider?: SecretProvider;
}

/**
 * 写进文档的值（set 与 setPluginConfig 共用）：整份深复制，调用方之后改入参写不穿文档，函数这类复制不了的值在这里就抛给
 * 写入方；再按配置拷贝规则滤掉落到原型链的键，外来对象（WebUI 请求体、工具参数）里 JSON 解出的 __proto__ 等不进文档
 */
function intoDocument<T>(value: T): T {
  return cloneConfigObject({ value: structuredClone(value) }).value as T;
}

/**
 * @param secrets 宿主的密钥存储；不给时没有密钥存储（嵌入式宿主、只在内存里的配置），密钥照旧以明文留在文档里
 */
export function createConfigStore(
  initial: Partial<AalisConfig>,
  provider?: ConfigProvider,
  secrets?: SecretStoreInit,
): ConfigStore {
  // 配置会落盘、密钥却不能：引用写进文件，值只在内存里，重启后全部落空
  if (secrets && !secrets.provider?.save && provider?.save) {
    throw new Error(
      'The config document is persisted but the secret store cannot save, so references would be lost after a restart: give the secret store a provider that can save, or give no secret store',
    );
  }
  let config = normalize(initial);
  // 配置文件上的那一份（最后读入或写出的）：密钥文件拒写之后按文件核对时，文档退回这一份
  let fileDoc = snapshot(config);
  let values = secretMap(secrets?.values ?? {});
  // 已提交、还没写进密钥文件的值：密钥文件在这期间被外部改动重新读入时并进新内容，文档里的引用可能正指着它们
  const pending = new Map<string, unknown>();
  // 密钥文件拒写过：下一次密钥文件变更按文件核对，不再并进 pending（见 watch）。refusedGen 是拒写的代数：
  // 写成的那次保存只在它写盘期间没有新的拒写时清标志，并发的另一次保存被拒时标志留着
  let secretsRefused = false;
  let refusedGen = 0;
  // 宿主经自己的写入换掉、删掉或新建的键，与经 removeSecret 点名要删的键：文档落盘之后，不再被任何配置引用的就从密钥存储里
  // 删掉。手改配置文件不经这里，不触发删除；手加进 secrets.yaml 还没被引用的键不点名就不在其中
  const orphanCandidates = new Set<string>();
  // 上一次写成时用的说明（JSON 文本），见 notesChanged
  let writtenNotes: string | undefined;
  const unwatchFns: Array<() => void> = [];
  let onChangeCallback: ((previous: Readonly<AalisConfig>) => void) | null = null;
  // 文档改动的订阅方：每次登记一条，同一个函数登记两次各算各的
  const subscribers = new Set<{ fn: () => void }>();
  let notifying = false;
  const markReplaced = (instanceId: string) => {
    if (Object.hasOwn(config.plugins, instanceId)) referencedKeys(config.plugins[instanceId], orphanCandidates);
  };
  const store: ConfigStore = {
    hasSecretStore: secrets !== undefined,
    subscribe(fn) {
      const entry = { fn };
      subscribers.add(entry);
      return () => void subscribers.delete(entry);
    },
    changed() {
      if (notifying) return;
      notifying = true;
      queueMicrotask(() => {
        notifying = false;
        for (const entry of [...subscribers]) if (subscribers.has(entry)) entry.fn();
      });
    },
    get: key => config[key],
    getAll: () => config,
    set: (key, value) => {
      config[key] = intoDocument(value);
    },
    getPluginConfig<T extends Record<string, unknown>>(instanceId: string): T {
      assertSafePluginId(instanceId);
      return (Object.hasOwn(config.plugins, instanceId) ? config.plugins[instanceId] : {}) as T;
    },
    setPluginConfig(instanceId, next) {
      assertSafePluginId(instanceId);
      markReplaced(instanceId);
      config.plugins[instanceId] = intoDocument(next);
    },
    removePluginConfig(instanceId) {
      assertSafePluginId(instanceId);
      markReplaced(instanceId);
      delete config.plugins[instanceId];
    },
    unreferencedSecrets() {
      const inUse = referencedKeys(config.plugins);
      return [...values.keys()].filter(key => !inUse.has(key));
    },
    // 与换掉、删掉的键走同一条路：只记成候选，文档落盘之后仍没人引用的才从存储里删
    removeSecret(key) {
      if (!store.unreferencedSecrets().includes(key)) throw new TextError(t('secretNotRemovable', { key }));
      orphanCandidates.add(key);
    },
    isPluginDisabled(instanceId) {
      assertSafePluginId(instanceId);
      return (config.disabledPlugins ?? []).includes(instanceId);
    },
    setPluginEnabled(instanceId, enabled) {
      assertSafePluginId(instanceId);
      config.disabledPlugins ??= [];
      const idx = config.disabledPlugins.indexOf(instanceId);
      if (enabled && idx >= 0) config.disabledPlugins.splice(idx, 1);
      else if (!enabled && idx < 0) config.disabledPlugins.push(instanceId);
    },
    getServicePreferences: scope => preferencesIn(config, scope) ?? {},
    setServicePreference(name, contextId, scope) {
      if (isUnsafeConfigKey(name)) return;
      let prefs = preferencesIn(config, scope);
      if (!prefs) {
        prefs = {};
        if (scope?.for === undefined) config.servicePreferences = prefs;
        else config.pluginServicePreferences = { ...config.pluginServicePreferences, [scope.for]: prefs };
      }
      prefs[name] = contextId;
    },
    removeServicePreference(name, scope) {
      const prefs = preferencesIn(config, scope);
      if (!prefs || isUnsafeConfigKey(name)) return;
      delete prefs[name];
      // 本插件偏好删空了就整段去掉，文件里不留空段
      if (scope?.for !== undefined && Object.keys(prefs).length === 0)
        delete config.pluginServicePreferences?.[scope.for];
    },
    resolvePluginConfig(instanceId, schema, doc, staged) {
      const source = doc ?? store.getPluginConfig(instanceId);
      const resolved = resolveSecrets(schema, source, key => {
        if (staged?.has(key)) return { value: staged.get(key) };
        return values.has(key) ? { value: values.get(key) } : undefined;
      });
      return { ...resolved, config: withoutSessionFields(schema, resolved.config) };
    },
    splitPluginSecrets(instanceId, schema, submitted, base) {
      if (!secrets) return { doc: submitted, writes: new Map(), placed: [] };
      const inUse = referencedKeys(config.plugins);
      referencedKeys(submitted, inUse);
      return splitSecrets(schema, instanceId, submitted, base ?? store.getPluginConfig(instanceId), key => {
        return inUse.has(key) || values.has(key);
      });
    },
    commitSecrets(writes) {
      if (writes.size === 0) return () => {};
      const before = new Map<string, { stored?: { value: unknown }; pending?: { value: unknown } }>();
      for (const [key, value] of writes) {
        before.set(key, {
          stored: values.has(key) ? { value: values.get(key) } : undefined,
          pending: pending.has(key) ? { value: pending.get(key) } : undefined,
        });
        values.set(key, value);
        pending.set(key, value);
        // 新写入的键同样是候选：落盘时还有人引用就留着，没人引用了（文件核对回退、被后来的写入顶掉）就删
        orphanCandidates.add(key);
      }
      return () => {
        for (const [key, prev] of before) {
          if (prev.stored) values.set(key, prev.stored.value);
          else values.delete(key);
          if (prev.pending) pending.set(key, prev.pending.value);
          else pending.delete(key);
        }
      };
    },
    // async：同步 provider 的抛错也以拒绝传出，调用方统一经 Promise 接住。
    // 先写密钥再写文档：文档里的引用落盘时，它指向的键已经在盘上
    persist: async notes => {
      const secretProvider = secrets?.provider;
      if (pending.size > 0 && secretProvider?.save) {
        // 写盘途中可能有新的提交：写成后只清掉这次写出去、之后没再改过的
        const flushing = new Map(pending);
        const gen = refusedGen;
        try {
          await secretProvider.save(Object.fromEntries(values));
        } catch (err) {
          if (isConfigSaveRefused(err)) {
            refusedGen++;
            secretsRefused = true;
          }
          throw err;
        }
        // 写成了：盘上已是内存里的内容，不必再按文件核对（文件被原样改回后保存就会走到这里）
        if (refusedGen === gen) secretsRefused = false;
        for (const [key, value] of flushing) if (pending.get(key) === value) pending.delete(key);
      }
      if (!provider?.save) return false;
      // 写出的这一份在交给 provider 时定格：落盘途中文档可能又被改过
      const written = snapshot(config);
      await provider.save(config, notes);
      fileDoc = written;
      writtenNotes = JSON.stringify(notes);
      // 孤儿键在文档写成之后删：没写成时盘上的旧文档可能还引用着它们。主配置已经写成，这一步写密钥失败
      // 不让保存报错，删掉的键放回去，下次保存再删
      if (orphanCandidates.size > 0 && secretProvider?.save) {
        const onDisk = referencedKeys(written.plugins);
        const live = referencedKeys(config.plugins);
        const removed = new Map<string, unknown>();
        for (const key of orphanCandidates) {
          // 刚写出的文档与内存文档对它的引用不一致（落盘途中才去掉或才引用的）：留作候选，下次落盘后再判
          if (onDisk.has(key) !== live.has(key)) continue;
          orphanCandidates.delete(key);
          if (live.has(key) || !values.has(key)) continue;
          removed.set(key, values.get(key));
          values.delete(key);
        }
        if (removed.size > 0) {
          try {
            await secretProvider.save(Object.fromEntries(values));
          } catch {
            for (const [key, value] of removed) {
              values.set(key, value);
              orphanCandidates.add(key);
            }
          }
        }
      }
      return true;
    },
    notesChanged: notes => writtenNotes !== undefined && writtenNotes !== JSON.stringify(notes),
    watch(onChange) {
      if (onChangeCallback)
        throw new Error('Only one config change subscriber is supported; unwatch before subscribing again');
      onChangeCallback = onChange;
      const configWatch = provider?.watch?.(next => {
        const previous = config;
        // 先算完再换：拷贝拒收（如成环的数组）时抛出，文档与运行态都不动，文件层据此搁置这次变更
        const normalized = normalize(next);
        const doc = snapshot(normalized);
        config = normalized;
        fileDoc = doc;
        onChangeCallback?.(previous);
      });
      if (configWatch) unwatchFns.push(configWatch);
      const secretsWatch = secrets?.provider?.watch?.(next => {
        const previous = config;
        values = secretMap(next);
        if (secretsRefused) {
          // 拒写之后的这次变更按文件核对，同主配置拒写：没写成的密钥作废，与它们一起改的文档退回配置文件上那一份。
          // 配置不落盘的宿主没有那一份，文档不动
          secretsRefused = false;
          pending.clear();
          if (provider?.save) config = snapshot(fileDoc);
        } else {
          for (const [key, value] of pending) values.set(key, value);
        }
        onChangeCallback?.(previous);
      });
      if (secretsWatch) unwatchFns.push(secretsWatch);
      return () => store.unwatch();
    },
    unwatch() {
      for (const fn of unwatchFns.splice(0)) fn();
      onChangeCallback = null;
    },
  };
  return store;
}

/**
 * 文档里引用了 `keys` 中任一键的已登记实例，按解析后的新值重载（解析结果与运行态相同的不动）。
 * 改了被共用的密钥之后，共用它的实例跟着换上新值。各实例的重载在调用的这一个同步段里全部发出，返回的 Promise 等它们
 * 都落定：一个清理不返回的实例不挡住别的
 */
function reloadSecretSharers(
  app: App,
  store: ConfigStore,
  keys: ReadonlySet<string>,
  except?: string,
): Promise<unknown> {
  if (keys.size === 0) return Promise.resolve();
  const reloads: Promise<boolean>[] = [];
  for (const status of app.plugins.getStatus()) {
    if (status.instanceId === except) continue;
    const refs = referencedKeys(store.getPluginConfig(status.instanceId));
    if (![...keys].some(key => refs.has(key))) continue;
    const next = configToReload(app, store, status.instanceId, '共用的密钥已更改');
    if (next) reloads.push(app.plugins.reload(status.instanceId, { config: next }));
  }
  return Promise.all(reloads);
}

/**
 * 把文档接到 App：以 host-config 服务独占登记在根激活上，应用文档里的服务偏好。
 * 须在注册任何插件之前调用，偏好才先于全部提供者生效。
 * `opts` 传交给配置同步（withPluginConfigSync / installConfigHotReload）的同一份：host-config 的
 * `trimUnknownFields` 据此声明宿主的裁剪政策（缺省与配置同步一样按裁剪）。
 */
export function installHostConfig(app: App, store: ConfigStore, opts?: ConfigSyncOptions): void {
  const host = app.bind({ provide, services });
  // 文档在内存里确实变了才通知：read 取写入所及的那一段，写前写后各取一次比较（写入相同的值不通知）
  const notifyIfChanged = (read: () => unknown, write: () => void): void => {
    const before = read();
    write();
    if (!isDeepStrictEqual(before, read())) store.changed();
  };
  const sectionOf = (instanceId: string): Record<string, unknown> | undefined =>
    Object.hasOwn(store.getAll().plugins, instanceId) ? store.getPluginConfig(instanceId) : undefined;
  // 失败在这里记一笔并标记已处理：不 await 的调用方不会因一次落盘失败变成未处理拒绝、被宿主当致命错误退出
  const save = (): Promise<void> => {
    const done = (async () => {
      // 宿主不持久化时没有写盘，不记「已保存」
      if (await store.persist(describeConfig(app, store))) app.logger.info('配置已保存');
    })();
    done.catch(err => {
      // 拒写是保护盘上外部修改的预期结果，调用方已收到拒绝：一行告警即可，不带栈
      if (isConfigSaveRefused(err)) app.logger.warn(`配置未保存：${err.message}`);
      else app.logger.error('配置保存失败:', err);
    });
    return done;
  };

  const applyPluginConfig = async (
    instanceId: string,
    submitted: Record<string, unknown>,
  ): Promise<ApplyPluginConfigResult> => {
    assertSafePluginId(instanceId);
    assertPluginSection(instanceId, submitted);
    const entry = app.plugins.getPlugin(instanceId);
    const definition = entry?.definition ?? definitionOf(app, instanceId);
    if (!definition) throw new TextError(t('noDefinition', { instance: instanceId }));
    const schema = definition.configSchema;
    const { doc, writes, placed } = store.splitPluginSecrets(instanceId, schema, submitted);
    const { config: resolved, dangling } = store.resolvePluginConfig(instanceId, schema, doc, writes);
    if (dangling.length > 0) {
      // 本次提交新引入的悬空引用（键既不在密钥存储里、也不是这次写入的）拒收，运行态与文档都不动；
      // 提交前就悬空、原样带回的照常放行（插件仍会激活失败，并记 error）
      const known = new Set(store.resolvePluginConfig(instanceId, schema).dangling.map(d => d.key));
      const introduced = dangling.filter(d => !known.has(d.key));
      if (introduced.length > 0) {
        throw new TextError(t('danglingRejected', { instance: instanceId, items: secretPlaces(introduced) }));
      }
      app.logger.error(describeDangling(instanceId, dangling).source);
    }
    let reloaded = true;
    if (entry) {
      // 等着卸载的后缀实例（配置段已不在，见 awaitsUnload）拒收：把段写回去，下一次热重载会按它重新登记这个实例
      if (awaitsUnload(store, instanceId)) return { status: 'refused' };
      // 解析出的配置与运行态相同（只改了带标记的字段时也是）：不重建（reload 会连带重启去掉它之后
      // 站不住的插件），只写文档与落盘，pending、activating 与正在关的实例同样不碰：reload 要等它关完，清理不返回时这次保存
      // 就一直不返回。error 态的实例靠原样保存重试激活，照旧走 reload；已被停机关掉的（disposed）也交给 reload，由它拒收
      if (entry.state !== 'error' && entry.state !== 'disposed' && isDeepStrictEqual(resolved, entry.config))
        reloaded = false;
      else if (!(await app.plugins.reload(instanceId, { config: resolved }))) return { status: 'refused' };
      store.commitSecrets(writes);
      notifyIfChanged(
        () => sectionOf(instanceId),
        () => store.setPluginConfig(instanceId, doc),
      );
    } else {
      // 后缀实例由配置段定义：先写文档再登记，免得登记途中的热重载按还没有这一段的文件把它卸掉
      const previous = sectionOf(instanceId);
      const undo = store.commitSecrets(writes);
      store.setPluginConfig(instanceId, doc);
      const registered = await app.plugins.register(definition, resolved, instanceId, {
        disabled: store.isPluginDisabled(instanceId),
      });
      if (!registered) {
        undo();
        if (previous) store.setPluginConfig(instanceId, previous);
        else store.removePluginConfig(instanceId);
        return { status: 'refused' };
      }
      if (!isDeepStrictEqual(previous, sectionOf(instanceId))) store.changed();
    }
    // 写进的若是被别处共用的已有键，共用它的实例跟着换上新值（新建的键没有别人引用）。落盘不等它们：重载发出之后就写，
    // 一个清理不返回的共用者拖住的只是这次调用的返回，改动已经在盘上
    const sharers = reloadSecretSharers(app, store, new Set(writes.keys()), instanceId);
    const failed = await save().then(
      () => undefined,
      (saveError: unknown) => ({ saveError }),
    );
    await sharers;
    if (failed) return { status: 'applied', reloaded, ...failed };
    // 写成之后才记：落盘失败时值只在内存里
    for (const { path, key } of placed) app.logger.info(`已把 ${instanceId} 的 ${path} 写进 secrets.yaml（键 ${key}）`);
    return { status: 'applied', reloaded };
  };

  // 读法交出复制品（与写方法存入参的复制品对称）：插件就地改读到的值改不到文档，改了再写回照常算改动、照常通知
  host.provide.use(
    hostConfig,
    {
      // 订阅方是插件的代码：抛错与被拒的 Promise 在这里接住记一条，不打断别的订阅方，也不变成未处理的拒绝
      watch: fn =>
        store.subscribe(() => {
          new Promise<void>(resolve => resolve(fn())).catch(err =>
            app.logger.error('host-config 的 watch 回调出错:', err),
          );
        }),
      get: key => structuredClone(store.get(key)),
      getAll: () => structuredClone(store.getAll()),
      // plugins 整块替换会绕过下面 setPluginConfig 的形态检查与孤儿键记录
      set: (key, value) => {
        if (key === 'plugins')
          throw new Error('plugins 不能整块替换：改插件配置用 applyPluginConfig 或 setPluginConfig');
        notifyIfChanged(
          () => store.get(key),
          () => store.set(key, value),
        );
      },
      getPluginConfig: <T extends Record<string, unknown>>(instanceId: string) =>
        structuredClone(store.getPluginConfig<T>(instanceId)),
      // 只收文档形态：查得到 schema 时，密钥字段上的明文（例如把 caps.config 原样写回）拒绝，不让原值进文档
      setPluginConfig: (instanceId, next) => {
        assertSafePluginId(instanceId);
        assertPluginSection(instanceId, next);
        const schema = store.hasSecretStore ? definitionOf(app, instanceId)?.configSchema : undefined;
        const plain = plainSecretPaths(schema, next);
        if (plain.length > 0) throw new TextError(t('plainSecret', { instance: instanceId, paths: plain }));
        notifyIfChanged(
          () => sectionOf(instanceId),
          () => store.setPluginConfig(instanceId, next),
        );
      },
      applyPluginConfig,
      removePluginConfig: instanceId =>
        notifyIfChanged(
          () => sectionOf(instanceId),
          () => store.removePluginConfig(instanceId),
        ),
      unreferencedSecrets: store.unreferencedSecrets,
      removeSecret: store.removeSecret,
      isPluginDisabled: store.isPluginDisabled,
      // 启停不通知：由插件管理面的 watch 通知
      setPluginEnabled: store.setPluginEnabled,
      getServicePreferences: scope => structuredClone(store.getServicePreferences(scope)),
      setServicePreference: (name, contextId, scope) =>
        notifyIfChanged(
          () => store.getServicePreferences(scope)[name],
          () => store.setServicePreference(name, contextId, scope),
        ),
      removeServicePreference: (name, scope) =>
        notifyIfChanged(
          () => store.getServicePreferences(scope)[name],
          () => store.removeServicePreference(name, scope),
        ),
      trimUnknownFields: opts?.trimUnknownFields ?? true,
      save,
    },
    { exclusive: true },
  );
  // 悬空的密钥引用除了日志，也在诊断里报出来：不走 parseConfig 的第三方插件拿到引用对象不会激活失败，
  // 只看日志的话这种情况没人发现。诊断插件没上线时登记排队，上线后生效
  app.bind({ doctor }).doctor.use.registerCheck({
    id: 'config.secrets',
    category: 'config',
    run: () => {
      const results: CheckResult[] = [];
      for (const status of app.plugins.getStatus()) {
        const entry = app.plugins.getPlugin(status.instanceId);
        if (!entry) continue;
        const { dangling } = store.resolvePluginConfig(status.instanceId, entry.definition.configSchema);
        if (dangling.length === 0) continue;
        results.push({
          id: `config.secrets.${status.instanceId}`,
          category: 'config',
          level: 'error',
          message: describeDangling(status.instanceId, dangling),
        });
      }
      return results.length > 0
        ? results
        : { id: 'config.secrets', category: 'config', level: 'ok', message: t('secretsResolved') };
    },
  });
  applyServicePreferences(host.services.use, store.getAll());
}

/**
 * 文档里的服务偏好（全局与本插件）对到运行态：`previous` 是改动前的文档（热重载时给），这一份没有、它有的撤回，
 * 没变的不动；不给时（启动）全部应用
 */
export function applyServicePreferences(
  live: Pick<Services, 'prefer' | 'unprefer'>,
  next: Readonly<AalisConfig>,
  previous?: Readonly<AalisConfig>,
): void {
  const scopes = (doc: Readonly<AalisConfig> | undefined): Array<PreferenceScope | undefined> =>
    doc ? [undefined, ...Object.keys(doc.pluginServicePreferences ?? {}).map(id => ({ for: id }))] : [];
  const prefsOf = (doc: Readonly<AalisConfig> | undefined, scope?: PreferenceScope) =>
    (doc && preferencesIn(doc, scope)) ?? {};
  for (const scope of scopes(previous)) {
    const kept = prefsOf(next, scope);
    for (const name of Object.keys(prefsOf(previous, scope)))
      if (!Object.hasOwn(kept, name)) live.unprefer(name, scope);
  }
  for (const scope of scopes(next)) {
    const before = prefsOf(previous, scope);
    for (const [name, contextId] of Object.entries(prefsOf(next, scope))) {
      if (!Object.hasOwn(before, name) || before[name] !== contextId) live.prefer(name, contextId, scope);
    }
  }
}

// ----- helpers -----

/** 去掉顶层带标记的字段（运行态不含它们） */
function withoutSessionFields(
  schema: ConfigSchema | undefined,
  config: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...config };
  for (const [key, entry] of Object.entries(schema ?? {})) if (isSessionField(entry)) delete out[key];
  return out;
}

/** 文档的拷贝：之后对文档的就地修改（禁用名单、服务偏好、插件配置里的子对象）不会改到它 */
function snapshot(doc: AalisConfig): AalisConfig {
  return cloneConfigObject(doc) as AalisConfig;
}

/**
 * 文档里的插件配置：plugins 与其中每一段都须是映射。留空（null）读入即 {}，与整份文件为空同一规则；
 * 数组、标量报错点名那一段——启动时拒启，热重载时搁置这次变更，不按 Object.entries 摊开写回文件
 */
function pluginSections(input: unknown): AalisConfig['plugins'] {
  const plugins = cloneConfigObject(mappingAt(input, 'plugins'));
  for (const [id, section] of Object.entries(plugins)) plugins[id] = mappingAt(section, `plugins.${id}`);
  return plugins as AalisConfig['plugins'];
}

function mappingAt(value: unknown, at: string): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  const kind = describeNonMapping(value);
  if (kind) throw new TextError(t('sectionNotMapping', { at, kind }));
  return value as Record<string, unknown>;
}

/**
 * 文档里的停用名单：实例 id 的列表。留空读入即 []；不是列表、或列表里有不是字符串的，与插件段不是映射同一处置，报错点名。
 * 照收的话写成字符串时按子串判停用，启停开关与写成映射时的读取抛 TypeError
 */
function disabledIds(input: unknown): string[] {
  if (input === null || input === undefined) return [];
  if (!Array.isArray(input)) {
    throw new TextError(t('sectionNotList', { at: 'disabledPlugins', kind: describeNonMapping(input) ?? 'mapping' }));
  }
  for (const [i, id] of input.entries()) {
    if (typeof id !== 'string') {
      throw new TextError(
        t('entryNotString', { at: `disabledPlugins[${i}]`, kind: describeNonMapping(id) ?? 'mapping' }),
      );
    }
  }
  return input;
}

/** host-config 写插件配置的入口与读入同一规则；写进文档的数组、标量、null 会让下次读入失败 */
function assertPluginSection(instanceId: string, value: unknown): void {
  if (describeNonMapping(value)) throw new TextError(t('notMapping', { instance: instanceId }));
}

/** 一个范围里的偏好：不给 `for` 是全局偏好，给了是那个插件实例的本插件偏好；还没有时为 undefined */
function preferencesIn(doc: Readonly<AalisConfig>, scope?: PreferenceScope): Record<string, string> | undefined {
  if (scope?.for === undefined) return doc.servicePreferences;
  assertSafePluginId(scope.for);
  const byPlugin = doc.pluginServicePreferences;
  return byPlugin && Object.hasOwn(byPlugin, scope.for) ? byPlugin[scope.for] : undefined;
}

/** 密钥文件的键值：危险键不收 */
function secretMap(input: Record<string, unknown>): Map<string, unknown> {
  return new Map(Object.entries(input).filter(([key]) => !isUnsafeConfigKey(key)));
}

/** 本插件偏好：插件实例 id → 服务偏好，危险键不收，空段不留 */
function copyPluginPreferences(input: unknown): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const id of Object.keys(input)) {
    if (isUnsafeConfigKey(id)) continue;
    const prefs = copyOwnSafeStringDict((input as Record<string, unknown>)[id]);
    if (Object.keys(prefs).length > 0) out[id] = prefs;
  }
  return out;
}

function copyOwnSafeStringDict(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const key of Object.keys(input)) {
    if (isUnsafeConfigKey(key)) continue;
    const val = (input as Record<string, unknown>)[key];
    if (typeof val === 'string') out[key] = val;
  }
  return out;
}

/** 文档里由宿主专门处理的顶层键：读入时逐个规范化；其余顶层键原样透传 */
const CORE_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'logLevel',
  'plugins',
  'disabledPlugins',
  'servicePreferences',
  'pluginServicePreferences',
]);

function normalize(input: Partial<AalisConfig>): AalisConfig {
  // 核心字段的缺省值取自 CORE_CONFIG_SCHEMA，与 WebUI 设置页显示、比较用的默认值同一来源
  const coreDefaults = defaultsFrom(CORE_CONFIG_SCHEMA);
  const merged: AalisConfig = {
    logLevel: (input.logLevel as string) ?? (coreDefaults.logLevel as string),
    // 键与值都过闸：JSON 解出的 plugins.__proto__ / 插件配置里的 __proto__ 都不能当自有键留下
    plugins: pluginSections(input.plugins),
    disabledPlugins: disabledIds(input.disabledPlugins),
  };
  for (const [key, value] of Object.entries(input)) {
    if (key === 'servicePreferences') merged.servicePreferences = copyOwnSafeStringDict(value);
    else if (key === 'pluginServicePreferences') merged.pluginServicePreferences = copyPluginPreferences(value);
    else if (!CORE_TOP_LEVEL_KEYS.has(key) && !isUnsafeConfigKey(key)) merged[key] = value;
  }
  return merged;
}
