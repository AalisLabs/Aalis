/**
 * @aalis/api-network — 网络出口契约
 *
 * 插件自己开的连接都经网络服务：它按调用方的插件实例选出口（直连，或配置里的一个代理），按出口策略判不可信的目标，给自带
 * 网络栈的库与子进程交出连法。调用方的实例 id 由描述符的 bind 填上，调用方不传。提供者独占登记，一个应用里只有一家。
 *
 * 出口的规则：目标是本机回环的一律直连，不论实例选了哪个出口；其余按实例的出口走，没指定的走默认出口。直连用网络服务自己建的
 * 连接器，不读环境变量里的代理设置。实例的出口没有定义时，它的出站连接一律拒绝。
 */

import type { Agent } from 'node:http';
import { defineService } from '@aalis/core';

/** 一个连接怎么走：直连，或经一个 HTTP 代理 */
export type Route =
  | { readonly kind: 'direct' }
  | {
      readonly kind: 'proxy';
      readonly protocol: 'http';
      readonly host: string;
      readonly port: number;
      readonly username?: string;
      readonly password?: string;
    };

/** 业务层：每个方法都按调用方这个插件实例的出口 */
export interface Network {
  /**
   * 连本实例配置里写的固定服务地址（模型、检索、插件源等）：不判私网与本机。连接器不设等响应头与读响应体的时限，
   * 时限由 init.signal 给。
   */
  fetchFixed(url: string | URL, init?: RequestInit): Promise<Response>;
  /**
   * 取不可信的网址（模型、用户或外来消息给的）：只收 http 与 https；按出口策略判端口与地址，不是公网单播的地址拒绝，一个域名
   * 解析出的地址里有一个被拒就整个拒。直连时连接只用判过的那一次解析；经代理时先在本机解析并判，解析不出就拒，再交给代理。
   * 跳转手动跟随，每一跳重判，至多 5 跳，跨源不带凭据头。init 的正文要可重放：307、308 跟随时原样重发。
   */
  fetchUntrusted(url: string, init?: RequestInit): Promise<Response>;
  /** 给认 http.Agent 的库（如 WebSocket 客户端的握手）连 url 用的连接池，口径同 fetchFixed */
  agentFor(url: string | URL): Agent;
  /** 给只认代理参数的驱动（如数据库驱动）：连 host 时怎么走，口径同 fetchFixed */
  routeFor(host: string): Route;
  /**
   * 起子进程用的环境：base 去掉代理变量（见 @aalis/api-process 的 withoutProxyVariables），再按本实例的出口写上代理变量，
   * 本机回环写进 NO_PROXY；直连时不写。
   */
  childEnv(base: Readonly<Record<string, string | undefined>>): Record<string, string | undefined>;
  /**
   * 一个只放行公网单播地址的本机 HTTP 代理的地址（形如 http://127.0.0.1:端口）：经它的连接按 fetchUntrusted 的规则判目标，
   * 再按本实例的出口转出。给自己不判目标的程序用（浏览器、沙箱里的命令）。
   */
  publicProxy(): Promise<string>;
}

/** 提供者：每个方法多收调用方的实例 id，由 bind 填上 */
export type NetworkProvider = {
  [K in keyof Network]: (caller: string, ...args: Parameters<Network[K]>) => ReturnType<Network[K]>;
};

export const network = defineService<NetworkProvider, Network>('network', port => ({
  fetchFixed: (url, init) => port.provider.fetchFixed(port.id, url, init),
  fetchUntrusted: (url, init) => port.provider.fetchUntrusted(port.id, url, init),
  agentFor: url => port.provider.agentFor(port.id, url),
  routeFor: host => port.provider.routeFor(port.id, host),
  childEnv: base => port.provider.childEnv(port.id, base),
  publicProxy: () => port.provider.publicProxy(port.id),
}));
