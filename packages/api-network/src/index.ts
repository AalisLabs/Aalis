/**
 * @aalis/api-network — 网络出口契约
 *
 * 插件自己开的连接都经网络服务：它按调用方的插件实例选出口（直连，或配置里的一个代理），按出口策略判不可信的目标，给自带
 * 网络栈的库与子进程交出连法；插件开的 HTTP 监听也经它，先核对请求的主机名与来源。调用方的实例 id 由描述符的 bind 填上，
 * 调用方不传。提供者独占登记，一个应用里只有一家。
 *
 * 出口的规则：目标是本机回环的一律直连，不论实例选了哪个出口；其余按实例的出口走，没指定的走默认出口。直连用网络服务自己建的
 * 连接器，不读环境变量里的代理设置。实例的出口没有定义时，它的出站连接一律拒绝。
 */

import { Buffer } from 'node:buffer';
import type { Agent, IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { defineService } from '@aalis/core';

/** 一个连接怎么走：直连，或经一个 HTTP 代理 */
export type Route =
  | { readonly kind: 'direct' }
  | {
      readonly kind: 'proxy';
      readonly host: string;
      readonly port: number;
      readonly username?: string;
      readonly password?: string;
    };

/** 开监听的地址与端口，取自调用方自己的配置 */
export interface ServeOptions {
  readonly host: string;
  readonly port: number;
}

/** 核对通过之后的请求与升级请求交给这里；没有 upgrade 时升级请求按普通请求交给 request */
export interface ServeHandlers {
  request(req: IncomingMessage, res: ServerResponse): void;
  upgrade?(req: IncomingMessage, socket: Duplex, head: Buffer): void;
}

/**
 * fetchUntrusted 拒绝时的错误。requestSent 为 true 是已有一跳拿到了应答（跳转）、在那之后才失败：请求已经发出过，对方可能已经
 * 执行。没有这一项的是第一跳失败，发没发出看错误本身；init.signal 断开的以中止原因拒绝，同样没有
 */
export interface FetchUntrustedError extends Error {
  readonly requestSent?: true;
}

/** 业务层：除 serve 外，每个方法都按调用方这个插件实例的出口 */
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
   * 失败时抛 {@link FetchUntrustedError}。
   */
  fetchUntrusted(url: string, init?: RequestInit): Promise<Response>;
  /** 给认 http.Agent 的库（如 WebSocket 客户端的握手）连 url 用的连接池，口径同 fetchFixed */
  agentFor(url: string | URL): Agent;
  /** 给只认代理参数的驱动（如数据库驱动）：连 host 时怎么走，口径同 fetchFixed */
  routeFor(host: string): Route;
  /**
   * 起子进程用的环境：base 去掉代理变量（见 @aalis/api-process 的 withoutProxyVariables），再按本实例的出口写上代理变量与
   * NODE_USE_ENV_PROXY（Node 自带的 fetch 与 http 才认代理变量），本机回环写进 NO_PROXY；直连时不写。
   */
  childEnv(base: Readonly<Record<string, string | undefined>>): Record<string, string | undefined>;
  /**
   * 一个只放行公网单播地址的本机 HTTP 代理的地址（形如 http://127.0.0.1:端口）：经它的连接按 fetchUntrusted 的规则判目标，
   * 再按本实例的出口转出。给自己不判目标的程序用（浏览器、沙箱里的命令）。
   */
  publicProxy(): Promise<string>;
  /**
   * 开一个 HTTP 监听。每个请求先核对：主机名要是 IP 地址、localhost、监听地址或配置里允许的主机名，不是的回 421；改状态的请求与
   * 升级请求带了 Origin 的，要与 Host 同源，不是的回 403；不过的不交给 handlers。host 不是本机回环地址时，要网络服务的配置
   * 允许监听本机以外的地址，否则拒绝、不监听。交回已在监听的 Server，关闭由调用方做。不看出口。
   */
  serve(options: ServeOptions, handlers: ServeHandlers): Promise<Server>;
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
  serve: (options, handlers) => port.provider.serve(port.id, options, handlers),
}));

/**
 * 边读边计地读完应答的正文，交回字节，没有正文时是零字节；超过 maxBytes 就断开，交回 undefined。两道 fetch 都不限正文的体积，
 * 下载方用它限。断开失败（对方的流已经坏了）不抛，照样交回 undefined：超限的结论不因此改变。读的途中出错的原样抛出。
 * 不看 Content-Length，也不看状态码
 */
export async function readCapped(response: Response, maxBytes: number): Promise<Buffer<ArrayBuffer> | undefined> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return Buffer.concat(chunks);
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
}
