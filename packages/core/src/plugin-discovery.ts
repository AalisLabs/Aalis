import { lifecycle, type PluginDefinition } from '@aalis/kernel';
import { isUnsafeConfigKey, parseInstanceId } from '@aalis/schema-config';
import { type TextRef, textOf } from '@aalis/schema-i18n';
import type { Logger } from '@aalis/schema-log';
import type { App } from './app.js';
import type { ConfigStore } from './config-store.js';
import { declaredProvidesOf, type PluginSourceService } from './plugin-source-contract.js';
import { describeDangling } from './secrets.js';
import { t } from './texts.js';

// ============================================================
// plugin-discovery —— 插件发现与自动加载（宿主层）
//
// App 只接收定义好的插件（app.plugins.register）。「发现到的怎么交给 App」在这里：先把本轮发现的定义全部导入，
// 再连同配置文档里各实例的配置与停用标记在同一个同步段里逐个登记：它们各自起、同时初始化。
// 本模块不依赖平台：到哪里找、怎么导入由宿主交来的加载器（PluginLoader）回答，Node 宿主的加载器在 @aalis/runtime。
// ============================================================

/**
 * 已发现但尚未导入的插件条目。`source` 是 loader 自己理解的字符串
 * （fs loader 用绝对路径，URL loader 用 URL，内存 loader 用 module 别名）。
 */
export interface PluginDescriptor {
  /** 插件名，等于包名：这个条目导出的定义 `name` 必须与它相同，不一致的拒载；按它去重、认出已登记的 */
  name: string;
  /** 给 loader 自己用的不透明定位串 */
  source: string;
  /** 条目所在包的包清单（package.json）：插件来源按它回答这个包声明要提供的服务；不给时视为没有声明 */
  manifest?: Record<string, unknown>;
  /** loader 可挂任意辅助元数据（cache key、版本号等） */
  metadata?: Record<string, unknown>;
}

/**
 * 插件加载器：负责"插件从哪里来"。
 *
 * - `discover()` 列出当前可用的插件条目
 * - `load(descriptor)` 把条目导入成插件定义（模块默认导出的 definePlugin 产物）；不是插件返回 null，并由加载器自己记一条告警
 * - `reload(descriptor)` 可选：这个包可能在本进程导入过，要按盘上现在的文件重新导入。热扫描与给已登记的包换代码时用；
 *   不提供时热扫描退化为 `load()`，宿主不提供换代码（plugin-source 的 `reload`）
 * - `stale(definition)` 可选：本加载器导入出来的这份定义，它的来源是不是已经撤掉。导入到登记之间隔着同一批里别的包的
 *   导入，发现驱动在登记（或给已登记的包换上）之前问一次，撤掉了的不登记；不提供时都登记
 *
 * 各方法的 `logger` 由发现驱动交来：加载器的告警与报错记在它上面，不自建日志器
 */
export interface PluginLoader {
  discover(logger: Logger): Promise<PluginDescriptor[]>;
  load(descriptor: PluginDescriptor, logger: Logger): Promise<PluginDefinition | null>;
  reload?(descriptor: PluginDescriptor, logger: Logger): Promise<PluginDefinition | null>;
  stale?(definition: PluginDefinition): boolean;
}

export interface PluginDiscoveryOptions {
  /**
   * 按 `definition` 同步这个实例在文档里的配置段（宿主的配置同步政策 withPluginConfigSync 挂在这里）。每次要把一个实例
   * 交给 App（登记，或换上新定义）时先调它，随后在同一个同步段里按文档取配置、交出；抛错的不交出。交出之后调一次交回的
   * 函数，`accepted` 是 App 受理了没有：没受理的撤销这次同步，受理的到这时才记日志（见 {@link createPluginDiscovery} 里的 handOver）
   */
  prepare(definition: PluginDefinition, instanceId: string): (accepted: boolean) => void;
  /** 一批实例都交出之后、等它们之前调一次，收下这一批同步的结果（落盘） */
  settle(): void;
}

export interface PluginDiscovery extends PluginSourceService {
  /**
   * 冷启动：发现、导入并登记全部插件，等到没有正在初始化的插件才返回（缺 required 服务的留在 pending，不算在内）。
   * 等插件期间开始停机的不再等，至迟在停机关到宿主的根激活时返回；发现与导入还在途的要等加载器返回，之后不再发起新的导入
   */
  loadAll(): Promise<void>;
  /**
   * 登记配置文档里尚未注册的 `name:suffix` 实例，模块取注册表里该模块在册实例的定义（主实例优先）；判据与冷启动、热扫描相同。
   * 配置热重载在同步文档之后调用。返回时新登记的各自这一次初始化已落定（内核评估过之后还没起激活的不等，留在 pending，如缺 required 服务的），别的插件不等。
   */
  registerConfiguredInstances(): Promise<void>;
  /** 本驱动总是提供：导入走加载器的 `reload`，加载器没有时退化为 `load()`，与热扫描相同 */
  reload(name: string): Promise<boolean>;
}

/**
 * 模块在注册表里的定义：主实例在册取主实例的，否则取同模块任一在册实例的（主实例已卸载、后缀实例还在时）。
 * 由配置段定义、还没登记的后缀实例按它登记或新建：发现驱动登记、配置文件里的说明与 host-config 新建实例同一判据。
 * 模块名即定义名：以 `moduleName` 为 id 的实例跑的若是别的模块的定义（给的是某个后缀实例的 id），不算这个模块的
 */
export function moduleDefinitionOf(app: App, moduleName: string): PluginDefinition | undefined {
  const main = app.plugins.getPlugin(moduleName)?.definition;
  if (main?.name === moduleName) return main;
  const other = app.plugins.getStatus().find(status => status.name === moduleName);
  return other && app.plugins.getPlugin(other.instanceId)?.definition;
}

/** 实例的定义：已登记的取它自己的；没登记的后缀实例取同模块的（见 {@link moduleDefinitionOf}），模块需声明 reusable */
export function definitionOf(app: App, instanceId: string): PluginDefinition | undefined {
  const own = app.plugins.getPlugin(instanceId)?.definition;
  if (own) return own;
  const { moduleName, suffix } = parseInstanceId(instanceId);
  const found = suffix ? moduleDefinitionOf(app, moduleName) : undefined;
  return found?.reusable ? found : undefined;
}

/**
 * @param doc 配置文档：登记时按实例 id 取配置（解析密钥引用后交给 App）与停用标记，并从中枚举 `name:suffix` 实例。
 *   默认值回填与密钥拆出由 `options.prepare`（宿主的配置同步政策）在取之前写进文档。
 */
export function createPluginDiscovery(
  app: App,
  loader: PluginLoader,
  doc: Pick<ConfigStore, 'get' | 'isPluginDisabled' | 'resolvePluginConfig' | 'secretsLabel'>,
  options: PluginDiscoveryOptions,
): PluginDiscovery {
  const log = app.logger;
  const loaderLog = log.child('loader');

  /**
   * 把一个实例交给 App 的唯一一处：同步它在文档里的配置段，按文档取配置，当场交给 `hand`（登记，或换上新定义）；App 没受理的
   * 撤销这次同步，配置段与密钥照旧，不记悬空引用。同步与交出之间不执行外来代码（schema 里的 validate 排在交出之后）：它可以
   * 改文档与共用的密钥，隔着它才交出的，交出去的是改之前的那一份，运行态与文档对不上。
   * 停机开始之后不交出，也不同步：App 这时一律拒收
   */
  const handOver = (
    definition: PluginDefinition,
    instanceId: string,
    hand: (config: Record<string, unknown>) => false | Promise<true>,
  ): false | Promise<true> => {
    if (app.stopping) return false;
    const done = options.prepare(definition, instanceId);
    const { config, dangling } = doc.resolvePluginConfig(instanceId, definition.configSchema);
    const handed = hand(config);
    done(handed !== false);
    if (handed && dangling.length > 0) log.error(describeDangling(instanceId, dangling, doc.secretsLabel).source);
    return handed;
  };

  /**
   * 一批实例都交出之后收尾，再等它们各自这一次初始化落定。一个也没交出的不收；停机开始之后也不收：提供各键说明的插件多半
   * 已关掉，这时落盘写出的说明不对
   */
  const settle = (started: (false | Promise<true>)[]): Promise<boolean[]> => {
    if (started.some(Boolean) && !app.stopping) options.settle();
    return Promise.all(started);
  };

  /** 包名 → 上一次导入没成的原因，见插件来源契约的 `loadFailure`：宿主自己的话是文字对象，接住的报错经 textOf 取 */
  const failures = new Map<string, string | TextRef>();

  /**
   * 把一个实例交给 App 登记，交回 App 的结果。出错（如按定义的 configSchema 同步不了）只记这一条、算没登记：主实例的记进
   * `failures`，后缀实例的只报错（包本身加载上了）。后缀实例只跑声明了 reusable 的定义
   */
  const registerOne = (definition: PluginDefinition, instanceId: string): false | Promise<true> => {
    const main = instanceId === definition.name;
    try {
      if (!main && !definition.reusable) {
        log.error(`插件 "${definition.name}" 未声明 reusable，配置里的实例 "${instanceId}" 不登记`);
        return false;
      }
      return handOver(definition, instanceId, config =>
        app.plugins.register(definition, config, instanceId, { disabled: doc.isPluginDisabled(instanceId) }),
      );
    } catch (err) {
      if (main) failures.set(instanceId, textOf(err));
      log.error(main ? `加载插件 "${instanceId}" 失败:` : `登记实例 "${instanceId}" 失败:`, err);
      return false;
    }
  };

  /**
   * 登记这一批定下要登记的定义（`loaded`）的主实例，连同配置键里还没登记的 `name:suffix` 实例：在同一个同步段里逐个登记，
   * 它们各自起、同时初始化。每一项轮到它时才按文档判、同步、取配置（见 {@link handOver}）：登记前面的实例时跑的外来代码改了
   * 文档的，后面的照改过的来，配置段被删掉的不登记。返回值的前几项与 loaded 逐项对应，各等自己这一次初始化落定；
   * 内核评估过之后还没起激活的不等（如它 required 的服务还没有提供者），之后条件成立时它自己起。
   *
   * 后缀实例：模块在注册表里查得到定义（{@link moduleDefinitionOf}；这一批的主实例已先登记，就在其中）、定义声明了 reusable
   * 才登记，已在注册表的跳过。插件名已登记的包不再导入，它的后缀实例跟已登记的定义走（主实例优先；主实例换过定义之后，
   * 两边可以不是同一份）。查不到定义的先不登记：模块可能晚到（如别的插件接上的目录里的），到时随热扫描登记。
   * 冷启动、热扫描与热重载共用，任何一处都不得少收
   */
  const register = (loaded: PluginDefinition[] = []): Promise<boolean[]> => {
    const started = loaded.map(definition => registerOne(definition, definition.name));
    for (const configKey of Object.keys(doc.get('plugins'))) {
      const { moduleName, suffix } = parseInstanceId(configKey);
      if (!suffix || !Object.hasOwn(doc.get('plugins'), configKey) || app.plugins.getPlugin(configKey)) continue;
      const definition = moduleDefinitionOf(app, moduleName);
      if (definition) started.push(registerOne(definition, configKey));
    }
    return settle(started);
  };

  /**
   * 经本驱动交给 App 的定义，与它所在包的包清单声明要提供的服务（登记时从加载器交来的包清单取定）。插件来源据此回答注册表里
   * 以某个名字登记的是不是经它登记的、那个包声明要提供什么：跟着注册表走，回答不读盘；卸掉的不再答，重扫登记的新定义带着新包清单
   */
  const ours = new WeakMap<PluginDefinition, string[]>();

  /** 以 instanceId 登记的实例跑的定义：是经本驱动登记的才交回 */
  const ourDefinition = (instanceId: string): PluginDefinition | undefined => {
    const registered = app.plugins.getPlugin(instanceId)?.definition;
    return registered && ours.has(registered) ? registered : undefined;
  };

  /** 以 name 登记的主实例是不是经本驱动登记的；没登记、登记的是别的包的后缀实例、或宿主直接登记的为 false */
  const isOurs = (name: string): boolean => ourDefinition(name)?.name === name;

  /** name 包在册的、经本驱动登记的各实例（主实例与后缀实例）的 id */
  const ourInstances = (name: string): string[] =>
    app.plugins
      .getStatus()
      .filter(status => status.name === name && ourDefinition(status.instanceId))
      .map(status => status.instanceId);

  /**
   * 各包名最后开始的那一次导入，每个包名一项。一次导入是一遍冷启动、一遍热扫描或一次换代码对这个包名的全部尝试：同名的几份里
   * 前面的没导入成接着试后面的，算同一次。同一个包的导入交叠时以后开始的那一次为准（它读到的盘上内容更新）：先开始的
   * 落定得再晚，登记或换上之前核对到这期间同名的又开始过一次，就不用它。记号跟着这一次导入走，不记在定义上：加载器两次
   * 可以交回同一个定义对象（模块缓存里的那一份）
   */
  const latest = new Map<string, symbol>();
  const begin = (name: string): symbol => {
    const mark = Symbol(name);
    latest.set(name, mark);
    return mark;
  };

  /**
   * 导入一个描述符的定义。交不出的都是 undefined，原因记进 `failures`：入口不是插件定义（加载器已按入口约定判定并告警）、
   * 定义名与包名不同（拒载，报错）、导入失败（报错）。导入成了才清掉这个包上一次的原因。记与清都只在 `mark`（这一次导入的
   * 记号）还是这个包名最后开始的那一次时做：同一个包的导入交叠时留下的是后开始的那一次的结果，与用不用导入出来的定义同一
   * 口径。没有交叠时 `mark` 一直是最后开始的那一次（只有 `begin` 改它），每次都记
   */
  async function importDefinition(
    desc: PluginDescriptor,
    fresh: boolean,
    mark: symbol,
  ): Promise<PluginDefinition | undefined> {
    const record = (reason?: string | TextRef): void => {
      if (latest.get(desc.name) !== mark) return;
      if (reason === undefined) failures.delete(desc.name);
      else failures.set(desc.name, reason);
    };
    try {
      const definition =
        fresh && loader.reload ? await loader.reload(desc, loaderLog) : await loader.load(desc, loaderLog);
      if (!definition) record(t('noPluginDefinition'));
      else if (definition.name === desc.name) {
        record();
        return definition;
      } else {
        record(t('definitionNameMismatch', { name: definition.name }));
        log.error(`插件包 "${desc.name}" 的定义 name 是 "${definition.name}"，必须与包名相同，已拒绝加载`);
      }
    } catch (err) {
      record(textOf(err));
      log.error(`加载插件 "${desc.name}" 失败:`, err);
    }
    return undefined;
  }

  /** 一批导入里对一个包名的那一次导入：它的记号，与同名的几份里导入成了的那一份（都没成时没有） */
  interface Attempt {
    mark: symbol;
    loaded?: { definition: PluginDefinition; desc: PluginDescriptor };
  }

  /**
   * 导入一批描述符，按包名交回各自那一次导入；单个失败只记该条，不拖累其余。
   * 插件名即包名，是登记的身份、配置文档里的键。包名不能作插件名的最先拒载：带 `:` 的会被读成另一个插件的后缀实例
   * （{@link parseInstanceId}），`root` 与空串是内核留给宿主根的实例 id 与位次，纯空白的在文档里认不出来，
   * `__proto__` / `constructor` / `prototype` 不能当文档的键。名字已登记的、同一批里已导入过同名一份的，
   * 在导入之前跳过；导入后定义名与包名不同的拒载。只有导入成了的那份占名：前面的没导入成（导入失败、拒载）时照常导入后面同名的
   */
  async function importAll(descriptors: PluginDescriptor[], fresh: boolean): Promise<Map<string, Attempt>> {
    const batch = new Map<string, Attempt>();
    for (const desc of descriptors) {
      // 停机开始之后不再发起导入（在途的那一个照常等）：导入就是执行包的模块代码，导入出来的也一律不登记
      if (app.stopping) break;
      if (
        desc.name.trim() === '' ||
        desc.name === 'root' ||
        parseInstanceId(desc.name).suffix !== undefined ||
        isUnsafeConfigKey(desc.name)
      ) {
        failures.set(desc.name, t('unusablePackageName'));
        log.error(`插件包 "${desc.name}" 已拒绝加载：${t('unusablePackageName').source}`);
        continue;
      }
      if (app.plugins.getPlugin(desc.name)) {
        // 经本驱动登记过的是已加载的包，不再导入；宿主直接登记的占着这个名字
        if (!isOurs(desc.name)) log.warn(`插件 "${desc.name}" 已由宿主直接登记，跳过发现到的同名包`);
        continue;
      }
      let attempt = batch.get(desc.name);
      if (attempt?.loaded) {
        log.warn(`插件 "${desc.name}" 发现了两份（${attempt.loaded.desc.source} 与 ${desc.source}），只加载前一份`);
        continue;
      }
      if (!attempt) {
        attempt = { mark: begin(desc.name) };
        batch.set(desc.name, attempt);
      }
      const definition = await importDefinition(desc, fresh, attempt.mark);
      if (definition) attempt.loaded = { definition, desc };
    }
    return batch;
  }

  /**
   * 这一批导入出来的定义里要登记的，与登记在同一个同步段里调：导入到这里隔着同一批里别的包的导入，这期间同名的又开始过
   * 一次导入的、来源撤掉了的、名字被别处登记了的（并发的另一次热扫描、宿主直接登记）在这里丢掉，之后到登记不再让出。
   * 要登记的记下它所在包的包清单声明要提供的服务
   */
  function admit(batch: Map<string, Attempt>): PluginDefinition[] {
    const admitted: PluginDefinition[] = [];
    for (const [name, { mark, loaded }] of batch) {
      if (!loaded || latest.get(name) !== mark) continue;
      const { definition, desc } = loaded;
      if (loader.stale?.(definition) || app.plugins.getPlugin(name)) continue;
      ours.set(definition, declaredProvidesOf(desc.manifest));
      admitted.push(definition);
    }
    return admitted;
  }

  return {
    async loadAll() {
      const discovered = await loader.discover(loaderLog);
      log.info(`发现 ${discovered.length} 个插件`);
      await register(admit(await importAll(discovered, false)));
      // 调用方接着报没起来的插件，要等到没有正在初始化的插件。登记只等各自这一次初始化，靠别的插件在初始化里发布的服务
      // 才起的插件起在那之后，只有插件状态的通知看得到：通知到时条件成立的都已在初始化中，读到没有 activating 就是它们
      // 都起来过了。正在关的不等：关不完的插件不该挡住冷启动。停机开始之后通知不再来：开始了就不再等，正等着的那一次由
      // 根激活的取消信号叫醒，它在根激活开始关时断开（全部插件关完之后）。每轮先判停机没开始：根激活只在停机时关，这时
      // 取得到它，信号也还没断，挂上的监听一定等得到。引导路径不在任何 apply 内，无自等死锁面
      while (!app.stopping && app.plugins.getStatus().some(entry => entry.state === 'activating')) {
        const { signal } = app.bind({ lifecycle }).lifecycle.use;
        await new Promise<void>(resolve => {
          const wake = (): void => {
            off();
            signal.removeEventListener('abort', wake);
            resolve();
          };
          const off = app.plugins.watch(wake);
          signal.addEventListener('abort', wake);
        });
      }
    },

    async rescan() {
      const loaded = admit(await importAll(await loader.discover(loaderLog), true));
      const results = await register(loaded);
      // App 拒收的（定义校验不过、已在停机等）不算热加载，不报进名单
      const names = loaded.filter((_, i) => results[i]).map(definition => definition.name);
      for (const name of names) log.info(`热加载插件: ${name}`);
      return names;
    },

    async registerConfiguredInstances() {
      // 主实例已卸载时用同模块任一在册实例的定义，与冷启动时这一段照常登记一致
      await register();
    },

    async reload(name) {
      if (ourInstances(name).length === 0) {
        log.warn(`插件 "${name}" 不是经插件来源加载的，无法重新导入`);
        return false;
      }
      // 入口与包清单以盘上现在的为准。同名的包发现了几份时与冷启动同一口径：前面的没导入成就试后面的，换上头一份导入成的
      const found = (await loader.discover(loaderLog)).filter(d => d.name === name);
      if (found.length === 0) {
        log.warn(`没有发现插件 "${name}" 的包，无法重新导入`);
        return false;
      }
      const mark = begin(name);
      let desc = found[0];
      let definition: PluginDefinition | undefined;
      for (desc of found) {
        // 停机开始之后不再发起导入，在途的那一个照常等（同 importAll）
        if (app.stopping) break;
        definition = await importDefinition(desc, true, mark);
        if (definition) break;
      }
      // 停机开始之后不换：重载这时一律被拒
      if (app.stopping) {
        log.warn(`已开始停机，插件 "${name}" 不换代码`);
        return false;
      }
      if (!definition) return false;
      // 从这里到发出各实例的重载不再让出
      if (latest.get(name) !== mark) {
        log.warn(`插件 "${name}" 重新导入途中又开始了一次导入，以后开始的那一次为准，不换上这一份`);
        return false;
      }
      if (loader.stale?.(definition)) {
        log.warn(`插件 "${name}" 的来源已撤掉，不换上新导入的定义`);
        return false;
      }
      // 换的是此刻还在册的、经本驱动登记的那些：发现与导入途中它们可能已卸掉，名字可能已由宿主直接登记
      const instances = ourInstances(name);
      if (instances.length === 0) {
        log.warn(`插件 "${name}" 在重新导入途中已卸载，不换上新导入的定义`);
        return false;
      }
      ours.set(definition, declaredProvidesOf(desc.manifest));
      // 各实例一起发出、一起等：按文档取各自的配置（见 handOver），停用着的只换不起
      const started = instances.map(instanceId => {
        // 发出每一个之前再认一次：内核受理前面的重载时当场叫停在跑的那一次，它的取消监听可以把后面的换成别的定义
        // （宿主直接登记的、别的包的），那样的已不是这个包经本驱动登记的实例，不换
        if (ourDefinition(instanceId)?.name !== name) {
          log.warn(`实例 "${instanceId}" 在换代码途中已不是经插件来源登记的 "${name}"，不换上新导入的定义`);
          return false;
        }
        // 后缀实例只跑声明了 reusable 的定义：新定义不再声明的，这个实例不换，在跑的那一次不动
        if (instanceId !== name && !definition.reusable) {
          log.warn(`插件 "${name}" 的新定义没有声明 reusable，实例 "${instanceId}" 不换上它`);
          return false;
        }
        try {
          return handOver(definition, instanceId, config => app.plugins.reload(instanceId, { definition, config }));
        } catch (err) {
          // 按新定义同步不了的（如它的 configSchema 读不了）不换，在跑的那一次不动
          failures.set(name, textOf(err));
          log.error(`实例 "${instanceId}" 换上新导入的定义失败:`, err);
          return false;
        }
      });
      return (await settle(started)).every(Boolean);
    },

    loaded: isOurs,

    loadFailure: name => failures.get(name),

    declaredProvides(name) {
      // 插件名即包名：取这个模块在册实例的定义，主实例优先；不是经本驱动登记的读不到包清单
      const definition = moduleDefinitionOf(app, name);
      const declared = definition && ours.get(definition);
      return declared && [...declared];
    },
  };
}
