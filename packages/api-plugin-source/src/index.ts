/**
 * @aalis/api-plugin-source — 插件来源契约
 *
 * 插件从哪里来是宿主的事（core 只接收定义好的插件）。本包另有两份共用判定：包是不是插件（declaresPlugin）与插件包的入口
 * 约定（pluginDefinitionOf）。宿主若能在运行中重新发现插件
 * （Node 宿主扫 node_modules 或 packages/），就在根上提供本服务；打包进来的静态插件表没有
 * 可重扫的来源，不提供即可，消费方以 optional 声明。
 */

import { defineService, type PluginDefinition } from '@aalis/core';

export interface PluginSourceService {
  /**
   * 重新发现插件，登记新出现且尚未注册的插件，以及配置里尚未注册的 `name:suffix` 实例（所属模块早已注册的也登记）。
   * 返回本次新登记的主实例名。resolve 时新登记的各自这一次初始化已落定（登记时 required 服务还没有提供者的不等，留在 pending），
   * 别的插件不等；要判断某个插件是否就位，看 plugins 服务的注册表，不看返回值。
   */
  rescan(): Promise<string[]>;
  /**
   * 以 name 登记的主实例是不是经本来源加载的（插件名即包名，即名为 name 的包加载上了没有）：没有登记或宿主绕过插件来源直接
   * 登记的为 false。名字已登记时本来源不再加载同名的包，名字已登记不等于这个包加载上了，判某个包装没装上看这里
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
   * 名为 name 的包上一次导入没成的原因，一句给人看的话：导入时抛出的错误信息、入口没有默认导出插件定义、定义的 name 与
   * 包名不同，或备它的登记项时出的错。上一次导入成了、或没有导入过它时为 undefined。包发现了却没加载上（`loaded(name)`
   * 为 false）、`reload(name)` 交回 false 时问它
   */
  loadFailure(name: string): string | undefined;
  /**
   * 重新导入名为 name 的包的代码，让它在册的各实例（主实例与 `name:suffix` 实例）换上新定义重载：配置先按新定义的 schema
   * 同步，再各自关掉这一次激活、按新定义再起，与 plugins 服务的 reload 换定义同一语义（停用着的只换不起）。只换经本来源
   * 加载的包。resolve 时各实例这一次重载已落定，全部实例都换上了新定义为 true。false 是没换成或没全换成，原因已记日志：
   * 包不是经本来源加载的、发现不到了、新代码导入失败或交不出同名的插件定义，或 core 拒收了新定义；调用方要一个确定的结果
   * 就重启。宿主不能重新导入代码时不提供本方法。
   */
  reload?(name: string): Promise<boolean>;
}

export const pluginSource = defineService<PluginSourceService>('plugin-source');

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
 * 「声明为插件却没加载上」，两处共用这一份判定。每类包各带自己的类型关键词（契约 aalis-api、前端 aalis-interface、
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
 * default 为函数或类不算：它们天然继承 Function.prototype.apply，只查 `.apply` 会把
 * `export default function` 误当插件，随后被调用的是 Function.prototype.apply——插件体空跑却被标记已激活。
 */
export function pluginDefinitionOf(mod: unknown): PluginDefinition | null {
  const candidate = (mod as { default?: unknown } | null)?.default as Partial<PluginDefinition> | null | undefined;
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    typeof candidate.name !== 'string' ||
    candidate.name === '' ||
    typeof candidate.apply !== 'function'
  ) {
    return null;
  }
  return candidate as PluginDefinition;
}
