// ============================================================
// 取不可信的网址：按出口策略判协议、端口、主机名与地址，直连时连接只用判过的那次解析，经代理出口时先在本机解析并判；
// 跳转手动跟随、每一跳重判
// ============================================================

import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';
import type { FetchError } from '@aalis/api-network';
import { isTextError, TextError, type TextRef, textOf } from '@aalis/schema-i18n';
import { bareHost, type CidrLists, inCidrs, nonPublicKind } from '@aalis/util-node-net-address';
import { Agent, type Dispatcher } from 'undici';
import { type Egress, type Egresses, notSent, onConnectionError, toward } from './egress.js';
import { t } from './texts.js';

/** 出口策略 */
export interface Policy {
  /** 只放行公网单播地址 */
  readonly blockPrivate: boolean;
  readonly denyCidrs: CidrLists;
  /** 只允许的目标端口；null 为不限 */
  readonly allowedPorts: ReadonlySet<number> | null;
  /** 不判地址的主机，写法同 hostKey */
  readonly trustedHosts: ReadonlySet<string>;
}

/** 写错时只留那句报错：取不可信目标一律抛它 */
export type PolicyState = Policy | { readonly invalid: TextRef };

/** 判过的目标怎么连：way 是走法（目标是本机回环的为直连）；checked 为假的是不判地址的主机，直连时照普通解析连 */
export interface Judged {
  readonly way: Egress;
  readonly checked: boolean;
}

/** 跳转跟随的上限 */
const MAX_REDIRECTS = 5;
const REQUEST_BODY_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type'];
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

/** 判一组地址：有一个不是公网单播（只放行公网地址开着时）或在另外拒绝的网段里就抛，报错点名 host 与那个地址 */
function assertAddresses(policy: Policy, host: string, addresses: readonly string[]): void {
  for (const address of addresses) {
    const kind = policy.blockPrivate ? nonPublicKind(address) : undefined;
    if (kind === 'benchmark') throw new TextError(t('reservedBenchmark', { host, address }));
    if (kind === 'other') throw new TextError(t('notPublic', { host, address }));
    if (inCidrs(policy.denyCidrs, address)) throw new TextError(t('deniedRange', { host, address }));
  }
}

/**
 * 解析 host 的全部地址，与 signal 赛跑：getaddrinfo 取消不了，signal 断开时不再等它，以中止原因拒绝；已经断开的不解析。
 * 解析失败时 viaProxy 的按 resolveFailedViaProxy 抛，直连的抛原来的错误、标上请求没发出去
 */
async function resolve(host: string, viaProxy: boolean, signal: AbortSignal | undefined): Promise<string[]> {
  signal?.throwIfAborted();
  const pending = lookup(host, { all: true }).catch((err: unknown) => {
    if (!viaProxy) throw notSent(err as Error);
    throw new TextError(t('resolveFailedViaProxy', { host, reason: textOf(err) }));
  });
  const records = signal
    ? await new Promise<LookupAddress[]>((done, fail) => {
        const abort = () => fail(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        pending.then(done, fail).finally(() => signal.removeEventListener('abort', abort));
      })
    : await pending;
  return records.map(record => record.address);
}

/**
 * 判过再交回的解析：在同一次解析里判并交回这次的结果，判的与连的是同一份地址，堵住先解析到公网过判定、连接时再解析到
 * 内网的重绑定。回调的形状跟着 options.all 走：Node 的 net 在自动选族（默认开）时带 all 并要地址数组，关掉时不带 all、
 * 要三参的旧形式。目标是 IP 字面量时 Node 不调 lookup，由调用方先判
 */
function pinnedLookup(policy: () => Policy): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true })
      .then(records => {
        assertAddresses(
          policy(),
          hostname,
          records.map(record => record.address),
        );
        if (options.all) callback(null, records);
        else callback(null, records[0].address, records[0].family);
      })
      .catch((err: NodeJS.ErrnoException) => callback(err, '', 0));
  };
}

/**
 * 跟随一跳跳转时发往下一跳的请求，照 fetch 规范的 HTTP-redirect fetch：301、302 的 POST 与 303 的非 GET、HEAD 改成不带正文
 * 的 GET，去掉描述正文的头；跳到别的源（协议、主机、端口任一不同）时去掉凭据头。其余照原样
 */
function redirectInit(init: RequestInit, status: number, from: URL, to: URL): RequestInit {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  const toGet =
    ((status === 301 || status === 302) && method === 'POST') ||
    (status === 303 && method !== 'GET' && method !== 'HEAD');
  if (toGet) for (const name of REQUEST_BODY_HEADERS) headers.delete(name);
  if (from.origin !== to.origin) for (const name of CREDENTIAL_HEADERS) headers.delete(name);
  return toGet ? { ...init, method: 'GET', body: null, headers } : { ...init, headers };
}

/** 判不可信的目标：取不可信网址与本机代理共用；直连用的两个连接器归它，随网络服务关闭 */
export class Untrusted {
  /** 直连判过地址的目标时连接用的解析：在同一次解析里再判，只交回判过的结果 */
  readonly lookup: LookupFunction = pinnedLookup(() => this.policy());
  /** 直连判过地址的目标：连接时的解析经 lookup；undici 的默认时限 */
  readonly #pinned = new Agent({ connect: { lookup: this.lookup } }).on('connectionError', onConnectionError);
  /** 直连不判地址的主机：照普通解析连 */
  readonly #plain = new Agent().on('connectionError', onConnectionError);

  constructor(
    private readonly state: PolicyState,
    private readonly egresses: Egresses,
  ) {}

  /** 出口策略；写错时抛那句报错 */
  policy(): Policy {
    if ('invalid' in this.state) throw new TextError(this.state.invalid);
    return this.state;
  }

  /**
   * 判一个目标的端口、主机名与地址（协议由调用方判），交回怎么连。次序：端口、不判地址的主机（只判到端口为止）、本机的
   * 主机名、地址。走法：目标是本机回环的直连，其余按 egress；经代理出口时本机解析不出就拒
   */
  async judge(egress: Egress, host: string, port: number, signal?: AbortSignal): Promise<Judged> {
    const policy = this.policy();
    if (policy.allowedPorts && !policy.allowedPorts.has(port)) {
      throw new TextError(t('portNotAllowed', { port: String(port) }));
    }
    const way = toward(egress, host);
    if (policy.trustedHosts.has(host)) return { way, checked: false };
    if (policy.blockPrivate && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local'))) {
      throw new TextError(t('localName', { host }));
    }
    assertAddresses(policy, host, isIP(host) ? [host] : await resolve(host, way.kind === 'proxy', signal));
    return { way, checked: true };
  }

  /** 判一跳并选出它的连接器：协议只收 http 与 https，其余按 judge；经代理出口的交给它的连接器 */
  async #hop(target: URL, egress: Egress, signal: AbortSignal | undefined): Promise<Dispatcher> {
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new TextError(t('protocolNotAllowed', { protocol: target.protocol }));
    }
    const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
    const { way, checked } = await this.judge(egress, bareHost(target.hostname), port, signal);
    if (way.kind === 'proxy') return way.untrusted;
    return checked ? this.#pinned : this.#plain;
  }

  async fetchUntrusted(caller: string, url: string, init: RequestInit = {}): Promise<Response> {
    // 实例的出口没有定义时一律拒绝，先于别的判定
    const egress = this.egresses.of(caller);

    if (!URL.canParse(url)) throw new TextError(t('invalidUrl', { url }));
    const signal = init.signal ?? undefined;
    let current = new URL(url);
    let request = init;
    let answered = false;
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const dispatcher = await this.#hop(current, egress, signal);
        // dispatcher 是 Node 自带 fetch 认的扩展字段，DOM 的 RequestInit 里没有，带它的选项按 RequestInit 断言
        const res = await fetch(current.href, { ...request, redirect: 'manual', dispatcher } as RequestInit);
        answered = true;
        const location = [301, 302, 303, 307, 308].includes(res.status) ? res.headers.get('location') : null;
        if (location === null) return res;
        await res.body?.cancel().catch(() => {}); // 跳转的正文不读：取消掉，不占着连接；取消不成照去下一跳
        const next = new URL(location, current);
        request = redirectInit(request, res.status, current, next);
        current = next;
      }
      throw new TextError(t('tooManyRedirects', { max: String(MAX_REDIRECTS) }));
    } catch (err) {
      // 中止原因是调用方的对象，原样抛出、不往上写：调用方自己知道停了
      if (signal?.aborted) throw err;
      // 连接时出的文字报错（目标判不过、隧道没建成）裹在自带 fetch 的 fetch failed 里，只读 message 的看不到，换成它抛出
      const { cause } = err as Error;
      const failure = isTextError(cause) ? cause : (err as Error);
      if (answered) Object.assign(failure, { requestSent: true } satisfies Partial<FetchError>);
      throw failure;
    }
  }

  async close(): Promise<void> {
    await Promise.all([this.#pinned.destroy(), this.#plain.destroy()]);
  }
}
