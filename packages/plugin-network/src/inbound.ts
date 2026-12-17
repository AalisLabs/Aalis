// ============================================================
// 入站：开监听之前核对监听地址，每个请求先核对主机名与来源，过了才交给调用方的处理函数
// ============================================================

import type { Buffer } from 'node:buffer';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import type { ServeHandlers, ServeOptions } from '@aalis/api-network';
import { TextError, type TextRef } from '@aalis/schema-i18n';
import { bareHost, isLoopbackHost } from './addresses.js';
import { replyAndClose } from './reply.js';
import { t } from './texts.js';

/** Host 头（或配置里同样写法）的主机名：小写，国际化域名转成 punycode，IPv6 带方括号；解析不了的没有 */
function hostnameOf(host: string): string | undefined {
  const url = `http://${host}`;
  return URL.canParse(url) ? new URL(url).hostname : undefined;
}

/**
 * 配置里的一项是不是主机名（主机白名单的写法）：可带端口（比对时去掉端口），不带协议、用户名、路径、查询、片段与通配符，去掉首尾
 * 空白后解析得出。带协议的照 Host 头的写法拼出来会把协议名当主机名（https://x 成了 https），真正要认的主机名照旧被拒；带 * 的
 * 解析得出，却不匹配任何请求
 */
export function isHostName(entry: string): boolean {
  return !/[/\\?#@*]/.test(entry) && hostnameOf(entry.trim()) !== undefined;
}

/**
 * 监听地址是不是本机回环：回环的 IP 地址（127.0.0.0/8、::1 与它们的映射写法）或 localhost。别的名字（含 *.localhost）监听时
 * 要解析，解析到哪里由解析服务定，不算
 */
function loopbackListen(host: string): boolean {
  const bare = bareHost(host);
  return bare === 'localhost' || (isIP(bare) !== 0 && isLoopbackHost(bare));
}

/** 不改状态的请求方法：不核来源 */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * 请求的 Host 能不能收：主机名是 IP 地址、localhost 或 names 里的一个（监听地址与主机白名单）。DNS 重绑定的网页把自己的
 * 域名解析到本机后，借浏览器发来的请求 Origin 与 Host 都是那个域名，同源判定拦不住，靠这一关拦下；IP 地址重绑定不了，
 * 局域网按 IP 访问照常
 */
function hostAllowed(req: IncomingMessage, names: ReadonlySet<string>): boolean {
  const name = req.headers.host === undefined ? undefined : hostnameOf(req.headers.host);
  if (name === undefined) return false;
  return name === 'localhost' || isIP(bareHost(name)) !== 0 || names.has(name);
}

/**
 * 请求的来源能不能收：没有 Origin 的是浏览器之外的客户端，不会被别的网页借浏览器发起，收下交给调用方的认证；有的只收与本服务
 * 同源的，Origin 的主机与端口等于按 Origin 的协议解析的 Host（两边的默认端口都去掉）。同一主机别的端口上的网页与本服务同站，
 * SameSite cookie 会随它的请求发出，靠这一关拦下。IP 形式的 Origin 同样要同源。经反向代理访问时，代理要把原始的 Host 转过来
 */
function originAllowed(req: IncomingMessage): boolean {
  const { origin, host } = req.headers;
  if (origin === undefined) return true;
  if (host === undefined || !URL.canParse(origin)) return false;
  const { protocol, host: originHost } = new URL(origin);
  const target = `${protocol}//${host}`;
  return URL.canParse(target) && new URL(target).host === originHost;
}

/** 核对一个请求：主机名不过 421，来源不过 403；升级请求不论方法都核来源 */
function refusal(
  req: IncomingMessage,
  names: ReadonlySet<string>,
  upgrade: boolean,
): { readonly status: 403 | 421; readonly text: TextRef } | undefined {
  if (!hostAllowed(req, names)) return { status: 421, text: t('hostNotAllowed') };
  if ((upgrade || !SAFE_METHODS.has(req.method ?? '')) && !originAllowed(req)) {
    return { status: 403, text: t('crossOrigin') };
  }
  return undefined;
}

/** 按「入站」配置开监听 */
export class Inbound {
  constructor(
    /** 主机白名单 */
    private readonly allowedHosts: readonly string[],
    /** 允许监听本机以外的地址 */
    private readonly beyondLoopback: boolean,
  ) {}

  /** 契约的 serve：监听地址不是本机回环、又没打开开关的拒绝，不监听 */
  async serve({ host, port }: ServeOptions, handlers: ServeHandlers): Promise<Server> {
    if (!this.beyondLoopback && !loopbackListen(host)) throw new TextError(t('listenRefused', { host }));
    const names = new Set([host, ...this.allowedHosts].flatMap(name => hostnameOf(name.trim()) ?? []));
    const server = createServer((req, res) => {
      const refused = refusal(req, names, false);
      if (!refused) {
        handlers.request(req, res);
        return;
      }
      res.writeHead(refused.status, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(refused.text.source);
    });
    if (handlers.upgrade) {
      server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        const refused = refusal(req, names, true);
        if (refused) replyAndClose(socket, refused.status, refused.text.source);
        else handlers.upgrade?.(req, socket, head);
      });
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    return server;
  }
}
