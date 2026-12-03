// ============================================================
// 地址的写法与判定：网段、公网单播、回环，都只按字面与数值判，不解析域名
// ============================================================

import { BlockList, isIP } from 'node:net';

type Cidr = readonly [address: string, prefix: number, family: 'ipv4' | 'ipv6'];

/**
 * 一条网段：「地址」或「地址/前缀长度」，IPv4 或 IPv6，前缀长度是十进制数字、不超过本族位数；写错的为 null，
 * 带 zone id 的也算写错（网段不带 zone）。IPv6 地址换成规范写法
 */
export function parseCidr(entry: string): Cidr | null {
  const [address, bits, ...rest] = entry.split('/');
  const family = address.includes('%') ? 0 : isIP(address);
  const max = family === 6 ? 128 : 32;
  const prefix = bits === undefined ? max : /^\d+$/.test(bits) ? Number(bits) : Number.NaN;
  if (family === 0 || rest.length > 0 || !(prefix <= max)) return null;
  return family === 6 ? [v6Text(v6Groups(address)), prefix, 'ipv6'] : [address, prefix, 'ipv4'];
}

export interface CidrLists {
  readonly ipv4: BlockList;
  readonly ipv6: BlockList;
}

/** 网段按族分进两张 BlockList：IPv6 规则也会命中 IPv4 地址，故分开、各用本族的地址查。内置表与另外拒绝的网段共用 */
export function cidrLists(cidrs: readonly Cidr[]): CidrLists {
  const lists = { ipv4: new BlockList(), ipv6: new BlockList() };
  for (const [address, prefix, family] of cidrs) lists[family].addSubnet(address, prefix, family);
  return lists;
}

const table = (entries: readonly string[]) => cidrLists(entries.map(entry => parseCidr(entry)!));

/**
 * 不是公网单播的地址。IPv4：IANA 特殊用途地址表里全网不可达的段，加组播与保留段（224.0.0.0/3）。
 * IPv6：2000::/3 之外全部，加它里面的 IETF 协议段（含 Teredo）、两个文档段与 6to4；IPv4 映射与 NAT64 写法不查 IPv6 这张
 */
const NON_PUBLIC = table([
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
  '::/3',
  '4000::/2',
  '8000::/1',
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '3fff::/20',
]);

/** 网络基准测试保留段：本机代理软件的 fake-ip 模式常用它，报错单独说明 */
const BENCHMARK = table(['198.18.0.0/15']);

const LOOPBACK = table(['127.0.0.0/8', '::1/128']);

/** isIP 认过的 IPv6 文字（可带 zone id、末尾可写点分 IPv4）拆成 8 个 16 位段 */
function v6Groups(addr: string): number[] {
  const groups = (part: string): number[] =>
    part === ''
      ? []
      : part.split(':').flatMap(g => {
          if (!g.includes('.')) return [Number.parseInt(g, 16)];
          const [a, b, c, d] = g.split('.').map(Number);
          return [(a << 8) | b, (c << 8) | d];
        });
  const [head, tail] = addr.split('%')[0].split('::');
  if (tail === undefined) return groups(head);
  const front = groups(head);
  const back = groups(tail);
  return [...front, ...new Array<number>(8 - front.length - back.length).fill(0), ...back];
}

/**
 * 8 个 16 位段的规范写法（小写、不补零，最长的一串零段压成 ::），不带 zone id、不超过 39 个字符。交给 node:net 的
 * IPv6 地址都换成它：% 之前超过 39 个字符的写法会被截短，判的就不是原来那个地址
 */
function v6Text(g: readonly number[]): string {
  let start = -1;
  let length = 1; // 只有一段零不压；一样长的取前面那串
  let run = 0;
  for (let i = 0; i < 8; i++) {
    run = g[i] === 0 ? run + 1 : 0;
    if (run > length) [start, length] = [i + 1 - run, run];
  }
  const hex = (part: readonly number[]) => part.map(n => n.toString(16)).join(':');
  return start < 0 ? hex(g) : `${hex(g.slice(0, start))}::${hex(g.slice(start + length))}`;
}

/** IPv6 里内嵌的 IPv4：IPv4 映射 ::ffff:0:0/96 与 NAT64 64:ff9b::/96 取末 32 位；别的为 null */
function embeddedV4(g: readonly number[]): string | null {
  const zeros = g[2] === 0 && g[3] === 0 && g[4] === 0;
  const mapped = g[0] === 0 && g[1] === 0 && zeros && g[5] === 0xffff;
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && zeros && g[5] === 0;
  return mapped || nat64 ? `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}` : null;
}

/**
 * 不是公网单播的地址属于哪一类：基准测试保留段 198.18.0.0/15 为 benchmark，其余为 other；公网单播为 undefined。
 * 按数值认（非规范写法、带 zone id 的照认），IPv4 映射与 NAT64 写法按内嵌的那个 IPv4 判；不是 IP 字面量的按 other
 */
export function nonPublicKind(addr: string): 'benchmark' | 'other' | undefined {
  const family = isIP(addr);
  if (family === 0) return 'other';
  const groups = family === 6 ? v6Groups(addr) : [];
  const v4 = family === 4 ? addr : embeddedV4(groups);
  if (v4 === null) return NON_PUBLIC.ipv6.check(v6Text(groups), 'ipv6') ? 'other' : undefined;
  if (BENCHMARK.ipv4.check(v4, 'ipv4')) return 'benchmark';
  return NON_PUBLIC.ipv4.check(v4, 'ipv4') ? 'other' : undefined;
}

/** 地址命中网段表：查本族那张；IPv6 地址内嵌 IPv4（映射、NAT64）时再拿那个 IPv4 查 IPv4 那张 */
export function inCidrs(lists: CidrLists, addr: string): boolean {
  const family = isIP(addr);
  if (family === 4) return lists.ipv4.check(addr, 'ipv4');
  if (family !== 6) return false;
  const groups = v6Groups(addr);
  const v4 = embeddedV4(groups);
  return lists.ipv6.check(v6Text(groups), 'ipv6') || (v4 !== null && lists.ipv4.check(v4, 'ipv4'));
}

/** 网址里的主机名去掉 IPv6 的方括号、转小写 */
export function bareHost(hostname: string): string {
  return hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
}

/**
 * 目标是不是本机回环：localhost、以 .localhost 结尾，或回环地址的字面量（127.0.0.0/8、::1、映射成 IPv6 的
 * ::ffff:127.x.x.x）。只看字面，不解析域名
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = bareHost(hostname);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const family = isIP(host);
  if (family === 4) return LOOPBACK.ipv4.check(host, 'ipv4');
  if (family !== 6) return false;
  const groups = v6Groups(host);
  const mapped = groups[5] === 0xffff ? embeddedV4(groups) : null;
  return mapped !== null ? LOOPBACK.ipv4.check(mapped, 'ipv4') : LOOPBACK.ipv6.check(v6Text(groups), 'ipv6');
}

/**
 * 配置里写的一个主机名或 IP 地址，换成网址里的写法（小写，国际化域名转成 punycode，IPv6 规范写法、不带方括号），与
 * {@link bareHost} 交出的比对；带协议、端口、路径、通配符或解析不出的为 undefined。首尾空白不算
 */
export function hostKey(entry: string): string | undefined {
  const text = entry.trim();
  const v6 = isIP(text) === 6;
  if (/[/\\?#@*\s]/.test(text) || (!v6 && text.includes(':'))) return undefined;
  const url = `http://${v6 ? `[${text}]` : text}/`;
  return URL.canParse(url) ? bareHost(new URL(url).hostname) : undefined;
}
