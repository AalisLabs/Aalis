// ============================================================
// config-store —— 宿主配置文档（内存态 + 危险键闸 + 落盘委托）与密钥存储
//
// 运行态（实例配置、禁用态、服务偏好）在 App 与内核；本模块持「下次启动用什么」的文档：
//   - 启动：宿主从文档取每个实例的配置（解析密钥引用后）与禁用标记交给 app.plugins.register，偏好（全局与本插件）经根绑定
//     services.prefer 应用，热重载时按改动前后的文档核对；
//   - 运行：改插件配置经 host-config 的 applyPluginConfig 一步完成；启停、偏好等管理动作只改运行态，
//     要跨重启保留的调用方经 host-config 自己写文档并 save()。
// 文档是文档形态：schema 里 `secret: true` 的字段只放引用 `{ $secret: '<键>' }`，值在密钥存储里（见 secrets.ts）。
// 本模块不碰文件：持久化与外部变更监听由注入的 provider 完成。文档接到 App、作为 host-config 服务交给插件在 host-config.ts。
// ============================================================

import type { PreferenceScope, Services } from '@aalis/kernel';
import {
  CORE_CONFIG_SCHEMA,
  type ConfigSchema,
  cloneConfigValue,
  defaultsFrom,
  isSessionField,
  isUnsafeConfigKey,
  ownConfigObject,
} from '@aalis/schema-config';
import { TextError, type TextRef, textOf } from '@aalis/schema-i18n';
import { type ConfigDocument, type HostConfig, isConfigSaveRefused } from './host-config-contract.js';
import {
  carrySecretRefs,
  type ResolvedSecrets,
  referencedKeys,
  resolveSecrets,
  type SplitSecrets,
  splitSecrets,
} from './secrets.js';
import { t } from './texts.js';

/** 一个键的说明 */
export interface KeyNote {
  key: string;
  /** 键上方的整行注释：已渲染成一种语言，每项一行、不含换行、不带 `#` */
  lines: readonly string[];
  /** 文档里没有这个键时写成注释掉的键：说明之后再加一行 `# <键>:`，去掉 `#` 填上值即生效 */
  commentWhenAbsent?: boolean;
  /**
   * 值这个映射是分段的（各插件的段）：段与段之间空一行；空的一段有注释掉的子键要写时，写成空值、子键缩进写在它下面，
   * 去掉 `#` 就成了映射。读入时空值与空映射同义的映射才能标
   */
  sections?: boolean;
  /** 值是映射时里面各键的说明；先后就是文档里新出现的键参照的次序 */
  children?: readonly KeyNote[];
}

/** 整份文件的说明 */
export interface ConfigNotes {
  /** 文件开头的整行注释，写法同 {@link KeyNote.lines} */
  header: readonly string[];
  /** 顶层各键的说明 */
  keys: readonly KeyNote[];
}

/**
 * 配置提供者：负责持久化层。文档由宿主在构造前自己加载好传入。
 */
export interface ConfigProvider {
  /**
   * 持久化完整文档；`notes` 是各键的说明，写成文件的实现拿它生成注释。不提供表示宿主不持久化（内存配置 /
   * 只读部署），save() 立即兑现、不写盘。
   * 宿主的保存一个接一个做：上一次落定才调下一次，传入的是这次保存定格的一份，之后不再改它；
   * 写的原子性与外部编辑的合并由实现自负。
   */
  save?(config: ConfigDocument, notes: ConfigNotes): void | Promise<void>;
  /**
   * 此刻 save 会被拒写时抛出与 save 相同的拒写错误，不写任何东西；不提供表示不会拒写。宿主在写密钥文件之前问它，
   * 会拒写时密钥文件也不写。save 会拒写的实现须同时提供它，否则被拒的那次保存已经把密钥写出去了
   */
  assertSavable?(): void;
  /**
   * 订阅外部对配置源的变更；返回 dispose。`next` 是读到的那一份，缺的键由配置文档补（同初始内容）。
   * 只供一个订阅方：配置文档（createConfigStore）订阅一次，别处不再订阅
   */
  watch?(onChange: (next: Partial<ConfigDocument>) => void): () => void;
  /**
   * 写在整份说明最前面的一句（{@link ConfigNotes.header}）：讲这种存法自己的规矩，如写成文件的实现交代哪些注释会被改写。
   * 不提供时没有
   */
  readonly header?: string | TextRef;
}

/** 密钥存储的持久化层。约定同 {@link ConfigProvider} */
export interface SecretProvider {
  save?(values: Record<string, unknown>): void | Promise<void>;
  watch?(onChange: (next: Record<string, unknown>) => void): () => void;
}

/** `persist` 的兑现值 */
export interface Persisted {
  /** 文档是否交给了 provider 落盘（provider 不提供 save 时为 false） */
  readonly saved: boolean;
  /**
   * 文档写成之后删没人引用的键、那一次写密钥失败：不算保存失败（文档已经写成），这些键留到下次保存再删，
   * 原因交给调用方记。没失败时没有这一项
   */
  readonly orphansKept?: { readonly keys: readonly string[]; readonly error: unknown };
}

/**
 * 宿主持有的配置文档。读写方法与插件经 host-config 看到的同名，但读法交出文档里的活对象（插件拿到的是复制品），写方法
 * 不检查形态（宿主自己的同步先拆后写）、不拦 plugins 整块替换、不通知订阅方（要通知另调 `changed`）；落盘、外部变更监听与密钥的换算只给宿主：
 * `persist(notes)` 是裸落盘，不记日志，先写密钥再写文档（连同各键的说明，见 config-notes.ts 的 describeConfig），兑现值
 * 见 {@link Persisted}，失败原样以拒绝传出；保存一个接一个做，上一次落定才开始下一次，前一次失败不挡后一次。插件拿到的 `save()` 由
 * host-config.ts 的 installHostConfig 包上说明、日志与「拒绝已处理」，
 * 两者名字不同，本对象因此不能被误当成 HostConfig 直接交出去。
 * `applyPluginConfig` 与 `danglingSecrets` 要各实例的定义，也在那里给。
 */
export interface ConfigStore extends Omit<HostConfig, 'save' | 'applyPluginConfig' | 'watch' | 'danglingSecrets'> {
  /**
   * 原段里的引用缺省记成待删：落盘之后没人引用的键从密钥存储里删掉。`keepSecrets` 为 true 时不记，被这次写入去掉的引用
   * 指向的键留在密钥存储里，成为没人引用的键，由 unreferencedSecrets 列出、由人经 removeSecret 处置。配置同步写回规范化的
   * 结果时这样调：它裁掉的是手改留下的 schema 外字段，不是宿主要删的引用
   */
  setPluginConfig(instanceId: string, next: Record<string, unknown>, opts?: { keepSecrets?: boolean }): void;
  persist(notes: ConfigNotes): Promise<Persisted>;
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
   * 订阅外部变更（配置文件或密钥文件；新内容已过同一道闸替换进来后回调）；单订阅者，返回退订。`previous` 是替换前内存里的
   * 文档。`secretBase` 是拆密钥的底（见 splitPluginSecrets 的 `base`）：配置文件上的那一份，其中还留着明文的位置换成它
   * 改成明文之前的引用（见 secrets.ts 的 carrySecretRefs）。手改是对着文件做的；内存里的文档可以领先于文件，带着这一刻
   * 作废的改动。
   * 配置文件的变更换下文档时，还没写成的密钥一并作废（密钥存储不落盘的宿主照旧留着）。
   * 密钥文件拒写之后的那次变更按文件核对，同主配置拒写：还没写成的密钥作废，文档退回配置文件上最后读入或写出的那一份。
   * 这两处文档都按文件换下，宿主还没落盘的写入不在了：它们换掉、删掉引用与 removeSecret 留下的待删记号一并作废。
   * 配置不落盘的宿主没有那一份可退：还没写成的密钥照写入失败时那样并进读入的内容，下次保存再写
   */
  watch(onChange: (previous: Readonly<ConfigDocument>, secretBase: Readonly<ConfigDocument>) => void): () => void;
  /** 宿主有没有密钥存储：没有时密钥照旧以明文留在文档里，不拆 */
  readonly hasSecretStore: boolean;
  /** 密钥存储落不落盘（它的 provider 给了 save）：不落盘时写进密钥存储的值只在内存里 */
  readonly savesSecrets: boolean;
  /** 密钥存储的称呼（{@link SecretStoreInit.label}，没给时是本包字典里的「密钥存储」） */
  readonly secretsLabel: string | TextRef;
  /** provider 交来的那句写在说明最前面的话（{@link ConfigProvider.header}） */
  readonly header: string | TextRef | undefined;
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
   * 提交的配置拆成文档形态（见 secrets.ts 的 splitSecrets）。`base` 是改动前的文档，缺省取该实例当前的文档；
   * `earlier` 是同一轮里先拆的实例写下的键值。只暂存、不写存储；没有密钥存储时原样返回
   */
  splitPluginSecrets(
    instanceId: string,
    schema: ConfigSchema | undefined,
    submitted: Record<string, unknown>,
    base?: Record<string, unknown>,
    earlier?: ReadonlyMap<string, unknown>,
  ): SplitSecrets;
  /** 把暂存的写入提交进密钥存储 */
  commitSecrets(writes: ReadonlyMap<string, unknown>): void;
  /**
   * 写下对一个实例的一次提交：配置段换成 `doc`，拆出的 `writes` 提交进密钥存储。交回撤销，运行态没受理这次提交时在同一个
   * 同步段里调：段、各键的值与待删的记号都回到写下之前；写下之后又被别处改过的段与键不动
   */
  submitPluginConfig(
    instanceId: string,
    doc: Record<string, unknown>,
    writes: ReadonlyMap<string, unknown>,
  ): () => void;
}

/**
 * 插件 id 是 `plugins` 与本插件偏好（pluginServicePreferences）的对象键，危险键名会落到原型链，不收。
 * 按 id 取放的入口（含只查改禁用名单的）共用这一抛错，文案给 WebUI 映射 400。
 */
export function assertSafePluginId(id: string): void {
  if (isUnsafeConfigKey(id)) throw new TextError(t('unsafePluginId', { id }));
}

export interface SecretStoreInit {
  values: Record<string, unknown>;
  provider?: SecretProvider;
  /** 给人看的称呼（写成文件的宿主给文件名）：填进说到密钥存储的报错、日志与配置说明。不给时是「密钥存储」 */
  label?: string | TextRef;
}

/**
 * 外来的值进文档与运行态之前过的一道（set、setPluginConfig 与 applyPluginConfig 收下的提交共用）：照配置的拷贝规则拷一份
 * （cloneConfigValue）。调用方之后改入参写不穿；纯数据之外的值在这里就抛给写入方；外来对象（WebUI 请求体、工具参数）里
 * JSON 解出的 __proto__ 等不进文档，也不进交给 App 的配置。文档自己的快照也经它拷：之后就地改文档改不到快照。
 * `depth` 是值在文档里上面已有的层数（顶层键的值是 1，插件配置段是 2），文档里的嵌套从文档的根数起不超过上限
 * （见 cloneConfigValue）
 */
export function intoDocument<T>(value: T, depth = 0): T {
  return cloneConfigValue(value, depth) as T;
}

/**
 * @param secrets 宿主的密钥存储；不给时没有密钥存储（嵌入式宿主、只在内存里的配置），密钥照旧以明文留在文档里
 */
export function createConfigStore(
  initial: Partial<ConfigDocument>,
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
  let fileDoc = intoDocument(config);
  // 拆密钥的底（见 watch）：跟着 fileDoc 走，其中还留着明文的位置留着它改成明文之前的引用（见 carrySecretRefs）
  let secretBase = fileDoc;
  const setFileDoc = (doc: ConfigDocument): void => {
    secretBase = { ...doc, plugins: carrySecretRefs(secretBase.plugins, doc.plugins) as ConfigDocument['plugins'] };
    fileDoc = doc;
  };
  // 密钥文件上的那一份（启动时读入、最后写出或读入的）：主配置按文件换下文档时，values 退回这一份
  const secretsLabel = secrets?.label ?? t('secretStore');
  let fileSecrets = secretMap(secrets?.values ?? {}, secretsLabel);
  let values = new Map(fileSecrets);
  // 已提交、还没写进密钥文件的值：密钥文件在这期间被外部改动重新读入时并进新内容，文档里的引用可能正指着它们；
  // 密钥存储能落盘时，主配置按文件换下文档就作废（见 watch）。每次提交各造一项：两次提交给一个键的值可以相同，认是哪一次的靠它
  const pending = new Map<string, { value: unknown }>();
  // 密钥文件拒写过：配置落盘的宿主上，下一次密钥文件变更按文件核对，pending 不再并进读入的内容（见 watch）
  let secretsRefused = false;
  // 还有保存没落定时，最后发起的那一次落定即兑现（失败也兑现），下一次保存接在它后面；都落定了为 undefined
  let saving: Promise<unknown> | undefined;
  // 文档按文件换下的次数（见 watch）：保存开始时定格的文档，途中被换下就作废
  let replaced = 0;
  // 待删的键：文档落盘之后，不再被任何配置引用的就从密钥存储里删掉。按文档被文件换下时（见 watch）留不留分两种。
  // created 是宿主新建的键（提交时密钥存储里还没有的）：写进过密钥文件的留着，之后的落盘照判；一次都没写成就作废的
  // 随它的值一起去掉（见 voidPending），密钥文件里之后读到的同名键是手加的。
  // dropped 是宿主的写入换掉或删掉的段里引用的键，与经 removeSecret 点名要删的键：记号随那次还没落盘的改动走，改动被文件
  // 换下就作废，之后引用是手改去掉的，手改不触发删除。配置同步写回时被它裁掉的字段里的引用不记（keepSecrets），那些键
  // 留着、没人引用；写进原处已有的键、手加进密钥存储还没被引用的键，都不在其中
  const created = new Set<string>();
  const dropped = new Set<string>();
  /** 没写成的密钥作废。`written` 是作废之前密钥文件上的那一份：不在里面的键宿主一次都没写成过，不再算它新建的 */
  const voidPending = (written: ReadonlyMap<string, unknown>): void => {
    for (const key of pending.keys()) if (!written.has(key)) created.delete(key);
    pending.clear();
  };
  // 上一次写成时用的说明（JSON 文本），见 notesChanged
  let writtenNotes: string | undefined;
  let onChangeCallback: Parameters<ConfigStore['watch']>[0] | null = null;
  // 文档改动的订阅方：每次登记一条，同一个函数登记两次各算各的
  const subscribers = new Set<{ fn: () => void }>();
  let notifying = false;
  const markReplaced = (instanceId: string) => {
    if (Object.hasOwn(config.plugins, instanceId)) referencedKeys(config.plugins[instanceId], dropped);
  };
  /**
   * 一次保存。开始时把密钥与文档各定格一份，先写密钥再写文档：文档里的引用落盘时，它指向的键已经在盘上。
   * 写密钥途中文档按文件换下的（见 watch），定格的两份里的改动都已作废：values 已退回写之前盘上的那一份，刚写成的密钥文件
   * 却带着作废的值。照换下之后的再定格、再写一遍，直到有一遍途中没被换下：盘上的密钥与内存里是同一份，写出去的是换下之后的文档。
   * 写文档途中被换下的从定格重来：盘上的文档、`fileDoc` 与内存里是同一份（写与读交错时分不出盘上最后是哪一份）；换下之后
   * 又提交的密钥（同步把手写的明文移进密钥存储）照样先于引用它的文档写出去
   */
  const persistOnce = async (notes: ConfigNotes): Promise<Persisted> => {
    const secretProvider = secrets?.provider;
    // 配置不落盘的宿主没有盘上的那一份，孤儿键按这一份判
    let written: ConfigDocument;
    for (;;) {
      let epoch = replaced;
      written = intoDocument(config);
      if (pending.size > 0 && secretProvider?.save) {
        // 主配置这次会拒写时先抛，密钥文件也不写：否则这次提交只落盘一半，原处引用的键已换成新值、主配置还是旧的。
        // 问过之后、写完密钥文件之前主配置文件又被别的进程改了的窗口消除不了，那时照旧只写成密钥文件
        provider?.assertSavable?.();
        for (;;) {
          // 写盘途中可能有新的提交：写成后只清掉这次写出去、之后没再改过的
          const flushing = new Map(pending);
          const writing = new Map(values);
          try {
            await secretProvider.save(Object.fromEntries(writing));
          } catch (err) {
            if (isConfigSaveRefused(err)) secretsRefused = true;
            throw err;
          }
          fileSecrets = writing;
          // 写成了：盘上已是内存里的内容，不必再按文件核对（文件被原样改回后保存就会走到这里）
          secretsRefused = false;
          for (const [key, entry] of flushing) if (pending.get(key) === entry) pending.delete(key);
          if (replaced === epoch) break;
          epoch = replaced;
          written = intoDocument(config);
        }
      }
      if (!provider?.save) break;
      await provider.save(written, notes);
      setFileDoc(written);
      if (replaced === epoch) break;
    }
    if (provider?.save) writtenNotes = JSON.stringify(notes);
    // 孤儿键在文档写成之后删：没写成时盘上的旧文档可能还引用着它们。主配置已经写成，这一步写密钥失败
    // 不让保存报错，没删成的留到下次保存再删；原因随兑现值交给调用方记
    let orphansKept: Persisted['orphansKept'];
    if (created.size + dropped.size > 0) {
      const onDisk = referencedKeys(written.plugins);
      const live = referencedKeys(config.plugins);
      // 删掉的键 → 它的值与记着它的那一种记号（两种都记着的算 created）
      const removed = new Map<string, { value: unknown; marks: Set<string> }>();
      // 其中删的时候还没写进密钥文件的：一并从 pending 里拿掉（留着的话密钥文件下一次变更会把它并回来），放回去时照旧算没写成
      const unwritten = new Set<string>();
      for (const marks of [created, dropped]) {
        for (const key of marks) {
          // 刚写出的文档与内存文档对它的引用不一致（落盘途中才去掉或才引用的）：留作候选，下次落盘后再判
          if (onDisk.has(key) !== live.has(key)) continue;
          marks.delete(key);
          if (live.has(key) || !values.has(key)) continue;
          removed.set(key, { value: values.get(key), marks });
          values.delete(key);
          if (pending.delete(key)) unwritten.add(key);
        }
      }
      if (removed.size > 0 && secretProvider?.save) {
        const held = values;
        const writing = new Map(values);
        try {
          await secretProvider.save(Object.fromEntries(writing));
          fileSecrets = writing;
        } catch (error) {
          // 放回去的只有等待期间没人动过的：密钥按文件重新读入过的（values 换了一份，见 watch）照读入的那一份，
          // 同名的键又提交了新值的留着新值。记号都放回，下次落盘照判
          for (const [key, { value, marks }] of removed) {
            marks.add(key);
            if (values !== held || values.has(key)) continue;
            values.set(key, value);
            if (unwritten.has(key)) pending.set(key, { value });
          }
          orphansKept = { keys: [...removed.keys()], error };
        }
      }
    }
    return { saved: provider?.save !== undefined, ...(orphansKept && { orphansKept }) };
  };
  const store: ConfigStore = {
    hasSecretStore: secrets !== undefined,
    savesSecrets: secrets?.provider?.save !== undefined,
    secretsLabel,
    header: provider?.header,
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
    // 只读自有键：文档里没有的键是 undefined，不是原型链上的 constructor、toString 之类
    get: key => (Object.hasOwn(config, key) ? config[key] : undefined),
    getAll: () => config,
    // 顶层键与值里各层的键同一规则：危险键名不写（给 __proto__ 赋对象会换掉文档的原型），值是 undefined 即没有这个键
    set: (key, value) => {
      if (isUnsafeConfigKey(String(key))) return;
      if (value === undefined) delete config[key];
      else config[key] = intoDocument(value, 1);
    },
    getPluginConfig<T extends Record<string, unknown>>(instanceId: string): T {
      assertSafePluginId(instanceId);
      return (Object.hasOwn(config.plugins, instanceId) ? config.plugins[instanceId] : {}) as T;
    },
    setPluginConfig(instanceId, next, opts) {
      assertSafePluginId(instanceId);
      // 先拷再记被换掉的键：拒收的写入在拷贝时抛出，那之前什么都没动
      const own = intoDocument(next, 2);
      if (!opts?.keepSecrets) markReplaced(instanceId);
      config.plugins[instanceId] = own;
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
      if (!store.unreferencedSecrets().includes(key))
        throw new TextError(t('secretNotRemovable', { key, store: secretsLabel }));
      dropped.add(key);
    },
    isPluginDisabled(instanceId) {
      assertSafePluginId(instanceId);
      return (config.disabledPlugins ?? []).includes(instanceId);
    },
    // 启用时拿掉名单里等于它的全部项：文件里与经 set 写进来的名单都可能有重复
    setPluginEnabled(instanceId, enabled) {
      assertSafePluginId(instanceId);
      const disabled = config.disabledPlugins ?? [];
      if (enabled) config.disabledPlugins = disabled.filter(id => id !== instanceId);
      else if (!disabled.includes(instanceId)) config.disabledPlugins = [...disabled, instanceId];
    },
    getServicePreferences: scope => preferencesIn(config, scope) ?? {},
    setServicePreference(name, contextId, scope) {
      let prefs = preferencesIn(config, scope);
      if (isUnsafeConfigKey(name)) return;
      if (!prefs) {
        prefs = {};
        if (scope?.for === undefined) config.servicePreferences = prefs;
        else config.pluginServicePreferences = { ...config.pluginServicePreferences, [scope.for]: prefs };
      }
      prefs[name] = contextId;
    },
    removeServicePreference(name, scope) {
      const prefs = preferencesIn(config, scope);
      if (!prefs) return;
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
    splitPluginSecrets(instanceId, schema, submitted, base, earlier) {
      if (!secrets) return { doc: submitted, writes: new Map(), placed: [] };
      const inUse = referencedKeys(config.plugins);
      referencedKeys(submitted, inUse);
      const taken = (key: string): boolean => inUse.has(key) || values.has(key);
      return splitSecrets(schema, instanceId, submitted, base ?? store.getPluginConfig(instanceId), taken, earlier);
    },
    commitSecrets(writes) {
      for (const [key, value] of writes) {
        // 新建的键是待删的候选：落盘时还有人引用就留着，没人引用了（文件核对回退、被后来的写入顶掉）就删
        if (!values.has(key)) created.add(key);
        values.set(key, value);
        pending.set(key, { value });
      }
    },
    submitPluginConfig(instanceId, doc, writes) {
      const held = Object.hasOwn(config.plugins, instanceId) ? config.plugins[instanceId] : undefined;
      const before = [...writes.keys()].map(key => ({
        key,
        value: values.get(key),
        unsaved: pending.get(key),
      }));
      store.setPluginConfig(instanceId, doc);
      store.commitSecrets(writes);
      const own = config.plugins[instanceId];
      const submitted = new Map(pending);
      return () => {
        if (config.plugins[instanceId] === own) {
          if (held) {
            config.plugins[instanceId] = held;
            for (const key of referencedKeys(held)) dropped.delete(key);
          } else delete config.plugins[instanceId];
        }
        for (const { key, value, unsaved } of before) {
          if (pending.get(key) !== submitted.get(key)) continue;
          if (value === undefined) {
            values.delete(key);
            created.delete(key);
          } else values.set(key, value);
          if (unsaved) pending.set(key, unsaved);
          else pending.delete(key);
        }
      };
    },
    // 保存一个接一个做：没有保存在途时当场开始，有的话等上一次落定（写成或失败）才开始；provider 同步的抛错也以拒绝传出。
    // 交叠着写的话，前一次的文档会带上后一次才提交的引用，那个键要等后一次保存才写出去。
    // 排队的那一环（settled）只挂在 turn 上：交给调用方的是本函数自己的 Promise，没人接住的失败照旧算未处理的拒绝；
    // 在途的记号在交出去的 Promise 落定之前清掉，调用方等到结果后发起的保存当场开始
    persist: async notes => {
      const turn = saving ? saving.then(() => persistOnce(notes)) : persistOnce(notes);
      const settled = turn.catch(() => {});
      saving = settled;
      try {
        return await turn;
      } finally {
        if (saving === settled) saving = undefined;
      }
    },
    notesChanged: notes => writtenNotes !== undefined && writtenNotes !== JSON.stringify(notes),
    watch(onChange) {
      if (onChangeCallback)
        throw new Error(
          'Only one config change subscriber is supported; call the function returned by the previous watch() before subscribing again',
        );
      onChangeCallback = onChange;
      const configWatch = provider?.watch?.(next => {
        const previous = config;
        // 先算完再换：拷贝拒收（如成环的数组）时抛出，文档与运行态都不动，文件层据此搁置这次变更
        const normalized = normalize(next);
        const doc = intoDocument(normalized);
        config = normalized;
        setFileDoc(doc);
        replaced++;
        dropped.clear();
        // 还没写进密钥文件的密钥都是随还没落盘的文档改动提交的（密钥先写、写成了才写主配置）：文档按文件换下，它们对应的
        // 改动已经不在了，同密钥文件拒写之后按文件核对，一并作废、values 退回密钥文件上那一份。密钥存储不落盘的宿主没有那一份，照旧
        if (secrets?.provider?.save) {
          voidPending(fileSecrets);
          values = new Map(fileSecrets);
        }
        onChangeCallback?.(previous, secretBase);
      });
      const secretsWatch = secrets?.provider?.watch?.(next => {
        // 这一支多半不换文档对象，回调里的同步就地改它：交出去的是改动前的一份拷贝，回调才比得出文档变没变
        const previous = intoDocument(config);
        const written = fileSecrets;
        // 同主配置先算完再换：拷贝拒收时在这里抛出，这之前什么都没动，文件层据此搁置这次变更
        fileSecrets = secretMap(next, secretsLabel);
        values = new Map(fileSecrets);
        // 拒写之后的这次变更按文件核对，同主配置拒写：没写成的密钥作废，与它们一起改的文档退回配置文件上那一份。
        // 配置不落盘的宿主没有那一份可退，作废了密钥文档里的引用就悬空：照没被拒时的做法，没写成的并进读入的内容，下次保存再写
        const reconcile = secretsRefused && provider?.save !== undefined;
        secretsRefused = false;
        if (reconcile) {
          voidPending(written);
          config = intoDocument(fileDoc);
          replaced++;
          dropped.clear();
        } else {
          for (const [key, { value }] of pending) values.set(key, value);
        }
        onChangeCallback?.(previous, secretBase);
      });
      return () => {
        configWatch?.();
        secretsWatch?.();
        onChangeCallback = null;
      };
    },
  };
  return store;
}

/**
 * 文档里的服务偏好（全局与本插件）对到运行态：`previous` 是改动前的文档（热重载时给），这一份没有、它有的撤回，
 * 没变的不动；不给时（启动）全部应用
 */
export function applyServicePreferences(
  live: Pick<Services, 'prefer' | 'unprefer'>,
  next: Readonly<ConfigDocument>,
  previous?: Readonly<ConfigDocument>,
): void {
  const scopes = (doc: Readonly<ConfigDocument> | undefined): Array<PreferenceScope | undefined> =>
    doc ? [undefined, ...Object.keys(doc.pluginServicePreferences ?? {}).map(id => ({ for: id }))] : [];
  const prefsOf = (doc: Readonly<ConfigDocument> | undefined, scope?: PreferenceScope) =>
    (doc && preferencesIn(doc, scope)) ?? {};
  for (const scope of scopes(previous)) {
    const kept = prefsOf(next, scope);
    for (const name of Object.keys(prefsOf(previous, scope)))
      if (!Object.hasOwn(kept, name)) live.unprefer(name, scope);
  }
  for (const scope of scopes(next)) {
    const before = prefsOf(previous, scope);
    for (const [name, contextId] of Object.entries(prefsOf(next, scope))) {
      if (before[name] !== contextId) live.prefer(name, contextId, scope);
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

/**
 * 文档里的插件配置：plugins 与其中每一段都须是映射。留空（null）读入即 {}，与整份文件为空同一规则；
 * 数组、标量报错点名那一段——启动时拒启，热重载时搁置这次变更，不按 Object.entries 摊开写回文件
 */
function pluginSections(input: unknown): ConfigDocument['plugins'] {
  const plugins = mappingAt(input, 'plugins') as ConfigDocument['plugins'];
  for (const [id, section] of Object.entries(plugins)) plugins[id] = mappingAt(section, `plugins.${id}`);
  return plugins;
}

/** 值必须是纯映射：裸标量、数组会被下游按 Object.entries 摊开写回垃圾。是映射时为 null，不是时说出它是什么 */
export function describeNonMapping(v: unknown): string | null {
  if (v === null) return 'empty';
  if (Array.isArray(v)) return 'array';
  if (typeof v !== 'object') return typeof v;
  return null;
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

/** 一个范围里的偏好：不给 `for` 是全局偏好，给了是那个插件实例的本插件偏好；还没有时为 undefined */
function preferencesIn(doc: Readonly<ConfigDocument>, scope?: PreferenceScope): Record<string, string> | undefined {
  if (scope?.for === undefined) return doc.servicePreferences;
  assertSafePluginId(scope.for);
  const byPlugin = doc.pluginServicePreferences;
  return byPlugin && Object.hasOwn(byPlugin, scope.for) ? byPlugin[scope.for] : undefined;
}

/**
 * 密钥存储的键值，与读配置文档同一个口径：键名与值里各层的危险键都不收，成环的值与纯数据之外的值抛错。
 * 报错带上密钥存储的称呼：它的键名带点，单看像主配置里的路径
 */
function secretMap(input: Record<string, unknown>, store: string | TextRef): Map<string, unknown> {
  try {
    return new Map(Object.entries(ownConfigObject(input)));
  } catch (err) {
    throw new TextError(t('secretStoreRejected', { store, reason: textOf(err) }), { cause: err });
  }
}

/** 本插件偏好：插件实例 id → 服务偏好（{@link preferencesAt}），空段不留 */
function pluginPreferences(input: unknown): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const [id, section] of Object.entries(mappingAt(input, 'pluginServicePreferences'))) {
    const prefs = preferencesAt(section, `pluginServicePreferences.${id}`);
    if (Object.keys(prefs).length > 0) out[id] = prefs;
  }
  return out;
}

/**
 * 文档里 `at` 处的服务偏好：服务名 → 条目 id。留空读入即没有偏好；不是映射、或有哪一项不是字符串，与插件段不是映射
 * 同一处置，报错点名。照收的话这一段当成没写，下一次保存就从文件里抹掉
 */
function preferencesAt(input: unknown, at: string): Record<string, string> {
  const prefs = mappingAt(input, at);
  for (const [name, id] of Object.entries(prefs)) {
    if (typeof id !== 'string') {
      throw new TextError(t('entryNotString', { at: `${at}.${name}`, kind: describeNonMapping(id) ?? 'mapping' }));
    }
  }
  return prefs as Record<string, string>;
}

function normalize(input: Partial<ConfigDocument>): ConfigDocument {
  // 读入的文档整份照配置的拷贝规则收下：根与各层里纯数据之外的值在这里抛出，JSON 解出的 __proto__ 等键各层都不留。
  // 下面各段只管形态
  const doc: Partial<ConfigDocument> = ownConfigObject(input);
  // 核心字段的缺省值取自 CORE_CONFIG_SCHEMA，与 WebUI 设置页显示、比较用的默认值同一来源
  const coreDefaults = defaultsFrom(CORE_CONFIG_SCHEMA);
  const merged: ConfigDocument = {
    logLevel: (doc.logLevel as string) ?? (coreDefaults.logLevel as string),
    plugins: pluginSections(doc.plugins),
    disabledPlugins: disabledIds(doc.disabledPlugins),
  };
  for (const [key, value] of Object.entries(doc)) {
    if (key === 'servicePreferences') merged.servicePreferences = preferencesAt(value, key);
    else if (key === 'pluginServicePreferences') merged.pluginServicePreferences = pluginPreferences(value);
    else if (!Object.hasOwn(merged, key)) merged[key] = value;
  }
  return merged;
}
