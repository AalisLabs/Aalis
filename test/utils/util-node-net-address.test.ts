import { describe, expect, it } from 'vitest';
import {
  cidrLists,
  inCidrs,
  loopbackListen,
  nonPublicKind,
  parseCidr,
} from '../../packages/util-node-net-address/src/index.js';

// ════════════════════════════════════════════════════════════
// 判地址用的表与网段：不是公网单播的地址按数值认（非规范写法、带 zone id 的照认），IPv4 映射与 NAT64 写法按内嵌的
// IPv4 判；另外拒绝的网段按族分表，IPv6 网段不管 IPv4 地址；写错的网段认不出。每个网段一个样本，边界两侧各一个
// ════════════════════════════════════════════════════════════

describe('监听地址是不是本机回环', () => {
  it('回环的 IP 地址与 localhost 算，大小写与方括号不论；别的地址与名字都不算', () => {
    for (const host of ['127.0.0.1', '127.255.0.9', '::1', '[::1]', '::ffff:127.0.0.1', 'localhost', 'LOCALHOST']) {
      expect(loopbackListen(host), host).toBe(true);
    }
    for (const host of ['0.0.0.0', '::', '192.0.2.1', '::ffff:192.0.2.1', 'app.localhost', 'bot.example', '']) {
      expect(loopbackListen(host), host).toBe(false);
    }
  });
});

describe('不是公网单播的地址', () => {
  it('IPv4：私网、回环、链路本地、元数据、CGNAT、协议段与文档段；198.18.0.0/15 单列为基准测试段；不是 IP 的按不是公网', () => {
    for (const ip of [
      '10.0.0.1',
      '127.0.0.1',
      '0.0.0.0',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.1.1',
      '100.64.0.1',
      '100.127.255.255',
      '192.0.0.9',
      '192.0.2.1',
      '198.51.100.1',
      '203.0.113.1',
      'not-an-ip',
    ]) {
      expect(nonPublicKind(ip), ip).toBe('other');
    }
    expect(nonPublicKind('198.18.0.1')).toBe('benchmark');
    expect(nonPublicKind('198.19.255.255')).toBe('benchmark');
    for (const ip of ['100.63.0.1', '198.20.0.1', '8.8.8.8', '1.1.1.1']) {
      expect(nonPublicKind(ip), ip).toBeUndefined();
    }
  });

  it('IPv6：2000::/3 之外全部，加它里面的协议段（含 Teredo）、文档段与 6to4；公网单播放行', () => {
    for (const ip of [
      '::1',
      'fc00::1',
      'fe80::1',
      'febf::1', // 链路本地 fe80::/10 里不以 fe80: 开头的
      'fec0::1', // 站点本地
      'ff02::1', // 组播
      '100::1', // 丢弃段
      '4000::1', // 2000::/3 之外的 4000::/2
      '2001:0:4136:e378::1', // Teredo
      '2001:db8::1', // 文档段
      '3fff::1', // 文档段
      '64:ff9b:1::1', // 本地 NAT64 前缀
      '::7f00:1', // IPv4 兼容写法
      '2002:808:808::1', // 6to4（内嵌的是公网 8.8.8.8，整段照拒）
    ]) {
      expect(nonPublicKind(ip), ip).toBe('other');
    }
    // 2001:200::1 紧挨着 2001::/23 外面
    for (const ip of ['2606:4700:4700::1111', '2001:200::1', '2400:cb00::1']) {
      expect(nonPublicKind(ip), ip).toBeUndefined();
    }
  });

  it('非规范写法与带 zone id 的按数值认', () => {
    // 后三个 % 之前超过 39 个字符：node:net 会把这一段截短，不能原样交给 BlockList
    for (const ip of [
      '0::1',
      '0:0:0:0:0:0:0:1',
      '::1%lo0',
      'fe80::1%en0',
      'fe80:0000:0000:0000:0000:0000:100.200.30.4%en0',
      'fc00:0000:0000:0000:0000:0000:100.200.30.4%en0',
      '0000:0000:0000:0000:0000:ffff:127.0.0.10%lo0',
    ]) {
      expect(nonPublicKind(ip), ip).toBe('other');
    }
  });

  it('IPv4 映射与 NAT64 写法按内嵌的 IPv4 判', () => {
    for (const ip of ['64:ff9b::a00:1', '64:ff9b::10.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:127.0.0.1']) {
      expect(nonPublicKind(ip), ip).toBe('other');
    }
    for (const ip of ['64:ff9b::808:808', '::ffff:808:808', '::ffff:8.8.8.8']) {
      expect(nonPublicKind(ip), ip).toBeUndefined();
    }
  });
});

describe('另外拒绝的网段', () => {
  const lists = (...entries: string[]) => cidrLists(entries.map(entry => parseCidr(entry)!));

  it('认 IPv6 网段，不写前缀长度的是单个地址；IPv6 网段不管 IPv4 地址', () => {
    const v6 = lists('2606:4700::/32', '2400:cb00::1');
    expect(inCidrs(v6, '2606:4700:4700::1111')).toBe(true);
    expect(inCidrs(v6, '2606:4700:0000:0000:0000:0000:100.200.30.4%en0')).toBe(true);
    expect(inCidrs(v6, '2400:cb00::1')).toBe(true);
    expect(inCidrs(v6, '2400:cb00::2')).toBe(false);
    expect(inCidrs(lists('::/0'), '8.8.8.8')).toBe(false);
  });

  it.each([
    '10.0.0.0/33',
    'fd00::/129',
    '10.0.0.0/',
    '10.0.0.0/8/1',
    'not-a-cidr',
    'fe80:0000:0000:0000:0000:0000:100.200.30.4%x/64',
  ])('%s 不是网段', entry => {
    expect(parseCidr(entry)).toBeNull();
  });
});
