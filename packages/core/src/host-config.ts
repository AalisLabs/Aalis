// ============================================================
// host-config —— 把宿主配置文档接到 App：登记 host-config 服务，应用文档里的服务偏好
//
// 文档与密钥存储在 config-store，这里是插件经 host-config 看到的那一面：读法交出复制品，写入过形态检查、改了才通知订阅方，
// save() 带上各键的说明（config-notes）并记日志；applyPluginConfig 按配置同步的同一份政策（config-sync）补默认、裁剪，
// 再重载或登记实例、写文档、落盘。
// ============================================================

import { provide, services } from '@aalis/kernel';
import { defaultsFrom, sameConfigValue } from '@aalis/schema-config';
import { TextError, toSource } from '@aalis/schema-i18n';
import type { App } from './app.js';
import { describeConfig } from './config-notes.js';
import {
  applyServicePreferences,
  assertSafePluginId,
  type ConfigStore,
  describeNonMapping,
  intoDocument,
} from './config-store.js';
import {
  awaitsUnload,
  type ConfigSyncOptions,
  normalizePluginConfig,
  reloadFromDocument,
  warnOrphansKept,
  warnTrimmed,
} from './config-sync.js';
import { type ApplyPluginConfigResult, hostConfig, isConfigSaveRefused } from './host-config-contract.js';
import { definitionOf } from './plugin-discovery.js';
import { describeDangling, plainSecretPaths, referencedKeys, secretPlaces } from './secrets.js';
import { t } from './texts.js';

/**
 * 文档里引用了 `keys` 中任一键的已登记实例，按解析后的新值重载（解析结果与运行态相同的不动）。
 * 改了被共用的密钥之后，共用它的实例跟着换上新值。只发出重载，不等它们做完
 */
function reloadSecretSharers(app: App, store: ConfigStore, keys: ReadonlySet<string>, except?: string): void {
  if (keys.size === 0) return;
  for (const status of app.plugins.getStatus()) {
    if (status.instanceId === except) continue;
    const refs = referencedKeys(store.getPluginConfig(status.instanceId));
    if (![...keys].some(key => refs.has(key))) continue;
    reloadFromDocument(app, store, status.instanceId, '共用的密钥已更改');
  }
}

/**
 * 把文档接到 App：以 host-config 服务独占登记在根激活上，应用文档里的服务偏好。
 * 须在注册任何插件之前调用，偏好才先于全部提供者生效。
 * `opts` 传交给配置同步（withPluginConfigSync / installConfigHotReload）的同一份：applyPluginConfig 按它的政策补默认、裁剪。
 */
export function installHostConfig(app: App, store: ConfigStore, opts?: ConfigSyncOptions): void {
  const host = app.bind({ provide, services });
  // 文档在内存里确实变了才通知：read 取写入所及的那一段，写前写后各取一次比较（写入相同的值不通知）。返回变没变
  const notifyIfChanged = (read: () => unknown, write: () => void): boolean => {
    const before = read();
    write();
    const changed = !sameConfigValue(before, read());
    if (changed) store.changed();
    return changed;
  };
  const sectionOf = (instanceId: string): Record<string, unknown> | undefined =>
    Object.hasOwn(store.getAll().plugins, instanceId) ? store.getPluginConfig(instanceId) : undefined;
  // 失败在这里记一笔并标记已处理：不 await 的调用方不会因一次落盘失败变成未处理拒绝、被宿主当致命错误退出
  const save = (): Promise<void> => {
    const done = (async () => {
      const result = await store.persist(describeConfig(app, store));
      // 宿主不持久化时没有写盘，不记「已保存」
      if (result.saved) app.logger.info('配置已保存');
      warnOrphansKept(app, store, result);
    })();
    done.catch(err => {
      // 拒写是保护盘上外部修改的预期结果，调用方已收到拒绝：一行告警即可，不带栈
      if (isConfigSaveRefused(err)) app.logger.warn(`配置未保存：${err.message}`);
      else app.logger.error('配置保存失败:', err);
    });
    return done;
  };

  /**
   * 各实例受理过的提交数。重载的调用里会执行外来代码，它可以再提交同一个实例；重载回来时数变了，就是这期间有后受理的提交。
   * 按提交认、不只按配置的值认：后受理的那一份解析出的值可以与这一份相同（只是引用的密钥键不同），那时它不重载、只写文档
   */
  const accepted = new Map<string, number>();
  const applyPluginConfig = async (
    instanceId: string,
    submitted: Record<string, unknown>,
  ): Promise<ApplyPluginConfigResult> => {
    assertSafePluginId(instanceId);
    assertPluginSection(instanceId, submitted);
    // 停机开始之后运行态不再受理：配置与运行态相同、用不着内核点头的提交也一样，文档不写
    if (app.stopping) return { status: 'refused' };
    const definition = definitionOf(app, instanceId);
    if (!definition) throw new TextError(t('noDefinition', { instance: instanceId }));
    const schema = definition.configSchema;
    // 提交的配置先照写文档的口径过一遍（intoDocument）：运行态与文档由同一份得出，__proto__ 这类键两边都没有，
    // 纯数据之外的值与放进文档会过深的值（配置段上面有文档的根与 plugins 两层）在动运行态之前抛给调用方。
    // 顶层为 null 的键是清空：有默认值的原地换成默认值，没有的删掉，键序不变（与 parseConfig 把 null 当缺失一致）。
    // 之后按宿主政策补默认、裁剪，与配置同步同一份（normalizePluginConfig）
    const defaults = defaultsFrom(schema);
    const cleared = Object.fromEntries(
      Object.entries(intoDocument(submitted, 2)).flatMap(([key, value]): Array<[string, unknown]> => {
        if (value !== null) return [[key, value]];
        return Object.hasOwn(defaults, key) ? [[key, defaults[key]]] : [];
      }),
    );
    const { config: normalized, trimmed } = normalizePluginConfig(schema, cleared, opts);
    const { doc, writes, placed } = store.splitPluginSecrets(instanceId, schema, normalized);
    // 补进的默认值、换成引用的密钥可以比提交的深：要写进文档的这一份再量一遍层数，放不下的同样在动运行态之前抛给调用方
    intoDocument(doc, 2);
    const { config: resolved, dangling } = store.resolvePluginConfig(instanceId, schema, doc, writes);
    if (dangling.length > 0) {
      // 本次提交新引入的悬空引用（键既不在密钥存储里、也不是这次写入的）拒收，运行态与文档都不动；
      // 提交前就悬空、原样带回的照常放行（插件仍会激活失败，写完文档之后记 error）
      const known = new Set(store.resolvePluginConfig(instanceId, schema).dangling.map(d => d.key));
      const introduced = dangling.filter(d => !known.has(d.key));
      if (introduced.length > 0) {
        throw new TextError(
          t('danglingRejected', { instance: instanceId, store: store.secretsLabel, items: secretPlaces(introduced) }),
        );
      }
    }
    const entry = app.plugins.getPlugin(instanceId);
    const earlier = accepted.get(instanceId);
    let reloaded = true;
    if (entry) {
      // 等着卸载的后缀实例（配置段已不在，见 awaitsUnload）拒收：把段写回去，下一次热重载会按它重新登记这个实例
      if (awaitsUnload(store, instanceId)) return { status: 'refused' };
      // 解析出的配置与运行态相同（只改了带标记的字段时也是）：不重建（reload 会连带重启去掉它之后
      // 站不住的插件），只写文档与落盘，pending、activating 与正在关的实例同样不碰。error 态的实例靠原样保存重试激活，
      // 照旧走 reload
      if (entry.state !== 'error' && sameConfigValue(resolved, entry.config)) reloaded = false;
      else if (app.plugins.reload(instanceId, { config: resolved }) === false) return { status: 'refused' };
      // 内核受理重载时当场叫停在跑的那一次激活，它的取消监听可以在这个调用栈里再提交同一个实例：以后受理的那一份为准。
      // 这期间受理过别的提交（见 accepted）、或运行态已不是这一份（如那次监听改了共用的密钥，带着这个实例按文档重载了）时
      // 它已被取代，什么都不写（不记裁剪、不提交密钥、不写文档、不落盘）
      else if (
        accepted.get(instanceId) !== earlier ||
        !sameConfigValue(app.plugins.getPlugin(instanceId)?.config, resolved)
      )
        return { status: 'applied', reloaded, changed: false, trimmed };
    } else if (
      // 没登记的后缀实例按同模块的定义登记，文档里的禁用标记照旧生效
      app.plugins.register(definition, resolved, instanceId, { disabled: store.isPluginDisabled(instanceId) }) === false
    )
      return { status: 'refused' };
    // 受理了就写文档、落盘，不等重载或登记做完：受理的那一刻运行态的目标已经是这份配置，被拒的什么都没写（也不记裁剪）。
    // 登记与写文档在同一个同步段里，登记之后的热重载看到的文档已有这一段，不会按没有这一段的文件把它卸掉。
    // 判完没被取代到写完文档之间不执行外来代码：裁剪的告警与悬空引用的 error 排在写完之后。日志的订阅方在回调里再提交时
    // 看到的文档已是这一份；它改了这个实例引用的密钥的，这个实例已在册、文档里已是这一段，照共用密钥的规矩跟着换上新值
    accepted.set(instanceId, (accepted.get(instanceId) ?? 0) + 1);
    store.commitSecrets(writes);
    const changed = notifyIfChanged(
      () => sectionOf(instanceId),
      () => store.setPluginConfig(instanceId, doc),
    );
    warnTrimmed(app, instanceId, trimmed);
    if (dangling.length > 0) app.logger.error(describeDangling(instanceId, dangling, store.secretsLabel).source);
    // 写进的若是被别处共用的已有键，共用它的实例跟着换上新值（新建的键没有别人引用）
    reloadSecretSharers(app, store, new Set(writes.keys()), instanceId);
    const failed = await save().then(
      () => undefined,
      (saveError: unknown) => ({ saveError }),
    );
    if (failed) return { status: 'applied', reloaded, changed, trimmed, ...failed };
    // 写成之后才记：落盘失败时值只在内存里；密钥存储不落盘的宿主没有写盘，不记
    if (store.savesSecrets)
      for (const { path, key } of placed)
        app.logger.info(`已把 ${instanceId} 的 ${path} 写进 ${toSource(store.secretsLabel)}（键 ${key}）`);
    return { status: 'applied', reloaded, changed, trimmed };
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
      // 只收文档形态：有密钥存储、查得到 schema 时，密钥字段上的明文（例如把 caps.config 原样写回）拒绝，不让原值进文档
      setPluginConfig: (instanceId, next) => {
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
      danglingSecrets: () =>
        app.plugins.getStatus().flatMap(({ instanceId }) => {
          const schema = app.plugins.getPlugin(instanceId)?.definition.configSchema;
          const refs = store.resolvePluginConfig(instanceId, schema).dangling;
          return refs.length > 0 ? [{ instanceId, refs }] : [];
        }),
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
      save,
    },
    { exclusive: true },
  );
  applyServicePreferences(host.services.use, store.getAll());
}

/**
 * host-config 写插件配置的入口只收映射：内存里的文档不能有不是映射的插件段，别处按映射读它。数组、标量与 null 都拒收
 * （读入时留空的段当作 {}，写入不做这一步转换）
 */
function assertPluginSection(instanceId: string, value: unknown): void {
  if (describeNonMapping(value)) throw new TextError(t('notMapping', { instance: instanceId }));
}
