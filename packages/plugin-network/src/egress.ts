// ============================================================
// 出口：按调用方实例选出口，目标是本机回环的一律直连；固定服务的连接器、给认 http.Agent 的库的连接池、给驱动的路由、
// 子进程的代理变量
// ============================================================

import { Buffer } from 'node:buffer';
import { Agent as HttpAgent, request } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { type ConnectionOptions, connect as tlsConnect } from 'node:tls';
import type { FetchError, Route } from '@aalis/api-network';
import { proxyVariables, withoutProxyVariables } from '@aalis/api-process';
import { TextError, textOf } from '@aalis/schema-i18n';
import { bareHost, isLoopbackHost } from '@aalis/util-node-net-address';
import { Agent, type Dispatcher, Pool, ProxyAgent } from 'undici';
import { t } from './texts.js';

/** 配置里写对了的一个代理出口：地址已核过是 http://主机:端口 */
export interface ProxySpec {
  readonly address: URL;
  readonly username: string;
  readonly password: string;
}

/** 一个代理出口的连法 */
interface ProxyEgress {
  readonly kind: 'proxy';
  readonly name: string;
  /** 代理地址，账号密码按 URL 编码写在里面：http://[账号:密码@]主机:端口 */
  readonly url: string;
  readonly route: Extract<Route, { kind: 'proxy' }>;
  /** 固定服务的连接器：不设等响应头与读响应体的时限 */
  readonly fixed: ProxyAgent;
  /** 不可信目标的连接器：undici 的默认时限 */
  readonly untrusted: ProxyAgent;
}

export type Egress = { readonly kind: 'direct' } | ProxyEgress;

const DIRECT: Egress = { kind: 'direct' };

/** 经代理出口的子进程不经代理连的主机：本机回环 */
const NO_PROXY = 'localhost,127.0.0.1,::1';

/** 标上请求没发出去（契约 FetchError 的 requestSent），交回同一个错误 */
export function notSent<E extends Error>(err: E): E {
  return Object.assign(err, { requestSent: false } satisfies Partial<FetchError>);
}

/** 连接器的 connectionError 事件：连接没建成，等在它上面的请求都以这个错误失败，事件先于它们的拒绝发出 */
export const onConnectionError = (_origin: unknown, _targets: unknown, err: Error) => void notSent(err);

/**
 * 到代理的连接池：隧道没建成的一律以文字报错失败。undici 自己造的套接字错误（对端正常断开、应答不对）到了连接器那一层被当成
 * 能恢复的，原样交上去会不停地重连，直到请求被停下
 */
class TunnelPool extends Pool {
  constructor(
    private readonly egress: string,
    ...args: ConstructorParameters<typeof Pool>
  ) {
    super(...args);
  }

  override async connect(options: Dispatcher.ConnectOptions): Promise<Dispatcher.ConnectData> {
    const target = options.path;
    const tunnel = await super.connect(options).catch((err: Error & { code?: string }) => {
      // 代理地址解析出几个、都没连上的，message 是空的
      throw new TextError(t('tunnelFailed', { egress: this.egress, target, reason: textOf(err) || String(err.code) }));
    });
    if (tunnel.statusCode === 200) return tunnel;
    tunnel.socket.on('error', () => {}).destroy();
    throw new TextError(t('tunnelRefused', { egress: this.egress, target, status: String(tunnel.statusCode) }));
  }
}

function proxyAgent(name: string, uri: string, options?: Agent.Options): ProxyAgent {
  return new ProxyAgent({
    ...options,
    uri,
    clientFactory: (origin, opts) => new TunnelPool(name, origin, opts),
    // ProxyAgent 不往外转 connectionError，从它里面到目标的连接池上取
    factory: (origin, opts) => new Pool(origin, opts).on('connectionError', onConnectionError),
  });
}

function proxyEgress(name: string, { address, username, password }: ProxySpec): ProxyEgress {
  const port = Number(address.port || 80);
  const auth = username || password ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@` : '';
  const url = `http://${auth}${address.hostname}:${port}`;
  return {
    kind: 'proxy',
    name,
    url,
    route: {
      kind: 'proxy',
      host: bareHost(address.hostname),
      port,
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
    },
    fixed: proxyAgent(name, url, { headersTimeout: 0, bodyTimeout: 0 }),
    untrusted: proxyAgent(name, url),
  };
}

/**
 * 经代理出口的 CONNECT 隧道：代理答 200 之后的套接字交给 done，别的回应按 tunnelRefused 失败。目标是 IPv6 地址时写成
 * [地址]:端口
 */
export function tunnel(
  egress: ProxyEgress,
  host: string,
  port: number,
  done: (err: Error | null, socket?: Socket) => void,
) {
  const target = `${host.includes(':') ? `[${host}]` : host}:${port}`;
  const { route } = egress;
  const credentials = route.username || route.password ? `${route.username ?? ''}:${route.password ?? ''}` : undefined;
  const req = request({
    host: route.host,
    port: route.port,
    method: 'CONNECT',
    path: target,
    agent: false,
    headers: {
      host: target,
      ...(credentials ? { 'proxy-authorization': `Basic ${Buffer.from(credentials).toString('base64')}` } : {}),
    },
  });
  req.once('connect', (res, socket, head) => {
    if (res.statusCode !== 200) {
      socket.destroy();
      done(new TextError(t('tunnelRefused', { egress: egress.name, target, status: String(res.statusCode) })));
      return;
    }
    if (head.length > 0) socket.unshift(head);
    done(null, socket);
  });
  req.once('error', done);
  req.end();
}

/** 经代理出口的连接池：每个连接先建 CONNECT 隧道，secure 的在隧道上再做 TLS。ws 与 wss 同一个走法 */
function tunnelAgent(egress: ProxyEgress, secure: boolean): HttpAgent {
  const agent = secure ? new HttpsAgent() : new HttpAgent();
  agent.createConnection = (options, callback) => {
    tunnel(egress, String(options.host), Number(options.port), (err, socket) => {
      if (!socket) {
        callback?.(err, undefined as unknown as Duplex);
        return;
      }
      callback?.(null, secure ? tlsConnect({ ...(options as ConnectionOptions), socket }) : socket);
    });
    return undefined;
  };
  return agent;
}

/** 连 hostname 时的走法：目标是本机回环的一律直连，其余按 egress */
export function toward(egress: Egress, hostname: string): Egress {
  return isLoopbackHost(hostname) ? DIRECT : egress;
}

/**
 * 实例到出口的对照与各出口的连法。出口按调用方实例选：instanceEgress 里的优先，没有的走默认出口；名字是 direct 为直连，
 * 是 proxies 里的为那个代理，都不是的出口没有定义，出站一律拒绝
 */
export class Egresses {
  readonly #proxies: ReadonlyMap<string, ProxyEgress>;
  /** 固定服务直连用的连接器：不带 lookup，不设等响应头与读响应体的时限；不落到全局连接器上，不读环境变量里的代理设置 */
  readonly #direct = new Agent({ headersTimeout: 0, bodyTimeout: 0 }).on('connectionError', onConnectionError);

  constructor(
    proxies: ReadonlyMap<string, ProxySpec>,
    private readonly assigned: ReadonlyMap<string, string>,
    private readonly fallback: string,
  ) {
    this.#proxies = new Map([...proxies].map(([name, spec]) => [name, proxyEgress(name, spec)]));
  }

  /** 出口名对得上：direct 或配置里写对了的代理出口 */
  defines(name: string): boolean {
    return name === 'direct' || this.#proxies.has(name);
  }

  /** 出口的名字与地址，给启动日志：代理写成「名字 (主机:端口)」，不带账号密码 */
  describe(name: string): string {
    const route = this.#proxies.get(name)?.route;
    return route ? `${name} (${route.host.includes(':') ? `[${route.host}]` : route.host}:${route.port})` : name;
  }

  /** 调用方实例的出口；没有定义的抛 unknownEgress */
  of(caller: string): Egress {
    const name = this.assigned.get(caller) ?? this.fallback;
    if (name === 'direct') return DIRECT;
    const egress = this.#proxies.get(name);
    if (!egress) throw new TextError(t('unknownEgress', { instance: caller, egress: name }));
    return egress;
  }

  async fetchFixed(caller: string, url: string | URL, init?: RequestInit): Promise<Response> {
    const egress = toward(this.of(caller), new URL(url).hostname);
    // dispatcher 是 Node 自带 fetch 认的扩展字段，DOM 的 RequestInit 里没有，带它的选项按 RequestInit 断言
    return fetch(url, { ...init, dispatcher: egress.kind === 'direct' ? this.#direct : egress.fixed } as RequestInit);
  }

  agentFor(caller: string, url: string | URL): HttpAgent {
    const { protocol, hostname } = new URL(url);
    const secure = protocol === 'https:' || protocol === 'wss:';
    const egress = toward(this.of(caller), hostname);
    if (egress.kind === 'proxy') return tunnelAgent(egress, secure);
    return secure ? new HttpsAgent() : new HttpAgent();
  }

  routeFor(caller: string, host: string): Route {
    const egress = toward(this.of(caller), host);
    return egress.kind === 'direct' ? egress : egress.route;
  }

  childEnv(caller: string, base: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
    const egress = this.of(caller);
    const env = withoutProxyVariables(base);
    if (egress.kind === 'direct') return env;
    const { url } = egress;
    return { ...env, ...proxyVariables(url), NO_PROXY, no_proxy: NO_PROXY };
  }

  /** 关掉各出口的连接器，在途的请求随之失败 */
  async close(): Promise<void> {
    await Promise.all([
      this.#direct.destroy(),
      ...[...this.#proxies.values()].flatMap(egress => [egress.fixed.destroy(), egress.untrusted.destroy()]),
    ]);
  }
}
