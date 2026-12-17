/**
 * plugin-source-contract.ts — 插件来源契约
 *
 * 插件从哪里来是宿主的事（内核只接收定义好的插件）。这里另有两份共用判定：包是不是插件（declaresPlugin）与插件包的入口
 * 约定（pluginDefinitionOf）。经 createHost 装配的宿主总在根上提供本服务；不经它、自己编排的宿主没有可重扫的来源时
 * 可以不提供。没有它也能降级的消费方以 optional 声明，离不开它的以 required 声明、没有时停在 pending。
 */

import { defineService, type PluginDefinition } from '@aalis/kernel';
import type { TextRef } from '@aalis/schema-i18n';

/** {@link PluginSourceService.addDirectory} 交回的句柄 */
export interface PluginDirectory {
  /**
   * 对一遍：把目录下现在的插件包与上一遍见到的比（第一遍当作上一遍什么都没有），新出现的装载，入口所在目录里的文件或
   * 包清单变了的重新导入（同 {@link PluginSourceService.reload}），不在了的把它在册的各实例卸下；名字被别处来的同名插件
   * 占着的不动。resolve 时这一遍的动作都已落定，失败的只记日志、不拒绝。各遍依次做；同一个目录上一次接上的还没撤完的，等它
   * 撤完再对。宿主开始停机之后、`remove()` 之后调的什么都不做
   */
  sync(): Promise<void>;
  /**
   * 撤掉这个来源：之后的发现不再看这个目录，已经导入、还没登记的不再登记；卸下调用之后在册的、定义出自这次接上的目录的
   * 各实例，resolve 时注册表里没有这样的实例，卸不下的只记日志、不拒绝。宿主开始停机之后调的不等，那些实例由停机关掉。
   * 插件接的目录归它那一次激活，关闭时自动撤掉，关闭不等那些实例卸完；提前不要的才自己调
   */
  remove(): Promise<void>;
}

export interface PluginSourceService {
  /**
   * 重新发现插件，登记新出现且尚未注册的插件，以及配置里尚未注册的 `name:suffix` 实例（所属模块早已注册的也登记）。
   * 返回本次新登记的主实例名。resolve 时新登记的各自这一次初始化已落定（内核评估过之后还没起激活的不等，留在 pending，如它
   * required 的服务还没有提供者），
   * 别的插件不等；要判断某个插件是否就位，看 plugins 服务的注册表，不看返回值。
   */
  rescan(): Promise<string[]>;
  /**
   * 以 name 登记的主实例是不是经本来源加载的（插件名即包名，即名为 name 的包加载上了没有）：没有登记或宿主绕过插件来源直接
   * 登记的为 false。名字已登记时本来源不再加载同名的包：判某个包装没装上看这里，不看名字登记了没有
   */
  loaded(name: string): boolean;
  /**
   * 名为 name 的插件包在包清单（package.json 的 `aalis.service.provides`）里声明要提供的服务名，按这个包在册的实例回答：
   * 主实例在册看主实例，不在时看同一个包在册的 `name:suffix` 实例。没有在册的实例、或它是宿主绕过插件来源直接登记的时为
   * undefined，读不到包清单；包没有声明或清单读不出来时为空数组。这是包自己的说法，不看它此刻有没有在跑；它实际在提供什么，
   * 看服务的登记。
   */
  declaredProvides(name: string): string[] | undefined;
  /**
   * 名为 name 的包上一次导入没成的原因，一句给人看的话：包名不能作插件名（带 `:`，是 `root`、空白，或 `__proto__` /
   * `constructor` / `prototype`）、导入时抛出的错误信息、入口没有默认导出插件定义、定义的 name 与包名不同，或登记它、给它
   * 换上新定义时出的错（如按它的 schema 同步不了配置）。宿主自己的话是文字对象，按读者的语言渲染；接住的报错带文字对象的
   * 给它，否则给 message。上一次导入成了、或没有导入过它时为 undefined；同一个包的导入交叠时，「上一次」是后开始的那一次。包发现了却没加载上（`loaded(name)` 为 false）、`reload(name)` 交回 false 时问它
   */
  loadFailure(name: string): string | TextRef | undefined;
  /**
   * 重新导入名为 name 的包的代码，让它在册的各实例（主实例与 `name:suffix` 实例）换上新定义重载：宿主接了配置同步的，各实例的
   * 配置先按新定义的 schema 同步；再各自关掉这一次激活、按新定义再起，与 plugins 服务的 reload 换定义同一语义（停用着的只换不起）。只换经本来源
   * 加载的包。resolve 时各实例这一次重载已落定，全部实例都换上了新定义为 true。false 是没换成或没全换成，原因已记日志：
   * 包不是经本来源加载的、发现不到了、新代码导入失败或交不出同名的插件定义、重新导入途中这个包又开始了一次导入
   * （同一个包的导入交叠时以后开始的那一次为准）、重新导入成功后加载器判定来源已撤掉（那时还没换的实例不换）、
   * 重新导入途中它的各实例已卸掉、重新导入途中宿主开始了停机、某个实例的配置按新定义同步时出错（那个实例不换）、发出某个实例的重载之前
   * 它已不是经本来源登记的（那个实例不换）、新定义没有声明 reusable（在册的 `name:suffix` 实例不换上它），或 core 拒收了新定义；调用方要一个确定的结果就重启。宿主不能重新导入
   * 代码时不提供本方法。
   */
  reload?(name: string): Promise<boolean>;
  /**
   * 把安装集之外的一个目录（本机绝对路径，须已存在）接成插件来源：下面每个真实的子目录是一个插件包，认法与安装集里的
   * 相同，发现时排在安装集之后（同名的包安装集里的优先）。只装真实路径落在这个目录里的模块，符号链接的子目录不收。接上时
   * 不装载，装载与之后的更新都由调用方经交回的 `sync()` 叫宿主做；什么时候调由调用方定（如监听到目录变动之后）。
   * 目录已经接着时抛错。宿主不能从安装集之外装载代码时不提供本方法
   *
   * `shared` 定目录里的模块引哪些包时与宿主共用一份：收到的是包名或包名加子路径（相对路径、Node 内置模块不问）。交回 true
   * 的从宿主的安装集解析，包自己文件夹里另有一份也不用，宿主那里解析不到才照常解析；交回 false 的照常解析，取包自己
   * 文件夹里的。内核与目录里的插件用到的契约包要共用：同一个包在进程里有两份时，两份各认各的身份
   */
  addDirectory?(dir: string, options: { shared(specifier: string): boolean }): PluginDirectory;
}

/** 业务层：调用转发给提供者，addDirectory 接上的目录归本次激活，关闭时撤掉 */
export const pluginSource = defineService<PluginSourceService, PluginSourceService>('plugin-source', port => {
  let seq = 0;
  const directories = port.registrar<{ seq: number; attach(provider: PluginSourceService): () => void }>({
    key: item => `addDirectory#${item.seq}`,
    register: (provider, item) => item.attach(provider),
  });
  const addDirectory: PluginSourceService['addDirectory'] = (dir, options) => {
    // 本激活已被定下要关的不接，directory 一直没有
    let directory: PluginDirectory | undefined;
    const release = directories.add({
      seq: ++seq,
      attach(provider) {
        directory = undefined;
        const attached = provider.addDirectory?.(dir, options);
        // 接的途中提供者就换了人的，换上来的那一家先接好了：留着它的
        directory ??= attached;
        // 不交回撤完的 Promise：目录里的插件可以提供接目录的插件必需的服务，它要等后者关完才关得了，等它就两边互等
        return () => void attached?.remove();
      },
    });
    return {
      sync: async () => directory?.sync(),
      async remove() {
        release();
        await directory?.remove();
      },
    };
  };
  return Object.create(port.provider, { addDirectory: { get: () => port.provider.addDirectory && addDirectory } });
});

/**
 * 包清单（package.json）的 `aalis.service.provides` 里的字符串：这个包声明要提供的服务名；没声明或写法不对时为空。
 * 本地已装的包与安装源上的清单同一读法。
 */
export function declaredProvidesOf(manifest: unknown): string[] {
  const provides = (manifest as { aalis?: { service?: { provides?: unknown } } } | null | undefined)?.aalis?.service
    ?.provides;
  return Array.isArray(provides) ? provides.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * 包是否声明自己是插件：package.json 的 keywords 含 `aalis-plugin`。加载器只收这样的包，包管理据它分开「本就不是插件」与
 * 「声明为插件却没加载上」，两处共用这一份判定。每类包各带自己的类型关键词（契约 aalis-api、客户端 aalis-interface、
 * 工具库 aalis-util、核心 aalis-core、工具链 aalis-runtime），都不带 aalis-plugin，自然不收。
 */
export function declaresPlugin(manifest: unknown): boolean {
  const keywords = (manifest as { keywords?: unknown } | null | undefined)?.keywords;
  return Array.isArray(keywords) && keywords.includes('aalis-plugin');
}

/**
 * 插件包的入口约定：模块的 default 须是 `definePlugin` 的产物（带非空 name 与 apply 的对象）。
 * 对不上返回 null。两个加载器共用这一份判定；包是不是插件先看 {@link declaresPlugin}。
 *
 * default 为函数或类时不算插件定义。它们继承了 `Function.prototype.apply`，只查 `.apply` 会误判。
 * 对普通函数 `fn` 调用 `fn.apply(caps)` 时，能力对象 `caps` 用作 `this`，函数体会执行，但函数收不到任何实参。
 */
export function pluginDefinitionOf(mod: unknown): PluginDefinition | null {
  const candidate = (mod as { default?: unknown } | null)?.default as Partial<PluginDefinition> | null | undefined;
  if (typeof candidate !== 'object' || candidate === null) return null;
  const { name } = candidate;
  const ok = typeof name === 'string' && name !== '' && typeof candidate.apply === 'function';
  return ok ? (candidate as PluginDefinition) : null;
}
