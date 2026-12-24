// 本插件自己的原文字典：配置项、配置校验、出站的报错与启动日志。配置项的说明在界面上按纯文本显示，不用 Markdown 记号
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '网络出口',
  egressesLabel: '具名出口',
  egressesDescription:
    '可选的代理出口，每个出口有一个名字和一个代理地址。直连是内置的出口，名字是 direct，不用在这里加。插件实例按名字选出口。',
  egressNameLabel: '名字',
  egressNameDescription: '出口的名字：字母、数字、下划线或连字符，以字母或数字开头，至多 32 个字符，不能叫 direct。',
  egressUrlLabel: '代理地址',
  egressUrlDescription: 'HTTP 代理的地址，写成 http://主机:端口，不带路径。代理要认证时，账号与密码填在下面两项里。',
  egressUsernameLabel: '代理账号',
  egressUsernameDescription: '代理要求认证时填写，不要求时留空。',
  egressPasswordLabel: '代理密码',
  egressPasswordDescription: '代理要求认证时填写，不要求时留空。',
  defaultEgressLabel: '默认出口',
  defaultEgressDescription:
    '没有单独指定出口的插件实例走这个出口，初始是直连。设成按流量计费的代理时，所有没指定的实例都走它，包括聊天里别人能触发的取网址。连本机回环地址的连接一律直连。',
  instanceEgressLabel: '按实例指定出口',
  instanceEgressDescription:
    '给个别插件实例指定出口，覆盖默认出口。局域网里的服务不是本机回环，默认出口设成代理时，连它的实例要在这里指定直连。',
  instanceLabel: '插件实例',
  instanceDescription: '插件实例的 id；多实例的写成「包名:后缀」。',
  instanceEgressValueLabel: '出口',
  instanceEgressValueDescription: '这个实例走的出口：direct 是直连，其余是上面列出的出口名。',
  policyLabel: '出口策略',
  policyDescription: '取模型、用户或外来消息给的网址时按这些规则判目标。连插件配置里写的服务地址不受这些规则约束。',
  blockPrivateLabel: '只放行公网地址',
  blockPrivateDescription:
    '打开时拒绝本机、局域网、链路本地、云主机元数据、保留与文档用的地址，只放行公网单播地址。关掉之后这些地址都取得到，只在完全受信的本地环境里关。',
  denyCidrsLabel: '另外拒绝的网段',
  denyCidrsDescription:
    '另外拒绝这些网段，写成「地址/前缀长度」或单个地址，IPv4 或 IPv6，例如 100.64.0.0/10、fd00::/8。IPv4 网段同样管写成 IPv4 映射或 NAT64 形式的 IPv6 地址。不受上一项开关影响。',
  allowedPortsLabel: '只允许的端口',
  allowedPortsDescription: '不为空时只允许连这些目标端口，写 1 到 65535 的整数，例如 80、443；留空时不限。',
  trustedHostsLabel: '不判地址的主机',
  trustedHostsDescription:
    '这些主机不按上面的规则判地址，本机与局域网里的它们也取得到。写主机名或 IP 地址，不带协议与端口，按字面比对。只写确实要让模型打开的本机或内网服务，例如 localhost。',
  inboundLabel: '入站',
  inboundDescription: '各个监听端口先按这里核对请求的主机名与来源，再做各自的认证。',
  allowedHostsLabel: '主机白名单',
  allowedHostsDescription:
    '经反向代理或域名访问时，浏览器地址栏里的主机名，不带协议与通配符；带了端口的比对时不看端口。IP 地址、localhost 与监听地址不用加。',
  listenBeyondLoopbackLabel: '允许监听本机以外的地址',
  listenBeyondLoopbackDescription:
    '关着时各个监听端口只能绑本机回环地址（127.0.0.1、::1、localhost），把监听地址改成 0.0.0.0 或局域网地址的会被拒绝、不监听。打开之后主机名与来源的核对照旧。',
  badEgressUrl: '代理地址写成 http://主机:端口，不带账号、密码、路径、查询与片段',
  badCidr: '{entry} 不是网段：写成「地址/前缀长度」或单个地址，IPv4 或 IPv6，例如 100.64.0.0/10、fd00::/8',
  badPort: '{entry} 不是端口：写 1 到 65535 的整数，例如 443',
  badTrustedHost: '{entry} 不是主机名或 IP 地址：不带协议、端口、路径与通配符',
  badAllowedHost: '{entry} 不是主机名：只写主机名，不带协议、用户名、路径与通配符',
  invalidUrl: '{url} 不是网址。',
  protocolNotAllowed: '只能取 http 与 https 的网址，收到的是 {protocol}。',
  portNotAllowed: '拒绝访问端口 {port}：不在只允许的端口里。',
  localName: '拒绝访问本机的主机名 {host}。',
  notPublic: '拒绝访问：{host} 解析得到 {address}，不是公网单播地址。',
  reservedBenchmark:
    '拒绝访问：{host} 解析得到 {address}，它在 198.18.0.0/15 里。这一段是网络基准测试保留的地址，本机代理软件的 fake-ip 模式常用它：开着这种模式时本机解析出的都是这一段的地址，取网址会被一律拒绝。',
  deniedRange: '拒绝访问：{host} 解析得到 {address}，在另外拒绝的网段里。',
  resolveFailedViaProxy: '经代理出口取 {host} 之前要先在本机解析它并判一遍，没有解析出来：{reason}',
  tooManyRedirects: '跳转超过 {max} 次。',
  policyInvalid:
    '出口策略有误：{path} {reason}。改对网络出口的「出口策略」之前，取模型、用户或外来消息给的网址一律拒绝。',
  unknownEgress: '插件实例 {instance} 的出口 {egress} 没有定义，它的出站连接一律拒绝。',
  unknownDefaultEgress: '默认出口 {egress} 没有定义，没有单独指定出口的插件实例的出站连接一律拒绝。',
  duplicateEgress: '出口名 {name} 重复，只用第一个。',
  badEgressPassword: '出口 {name} 的密码有误，不用这个出口：{reason}。',
  egressPasswordMissing: '引用的键 {key} 不在密钥存储里',
  duplicateInstance: '插件实例 {instance} 指定了两次出口，只用第一条。',
  tunnelFailed:
    '代理出口 {egress} 没有建立到 {target} 的隧道：{reason}。检查网络出口里它的代理地址（只收 HTTP 代理），以及代理是否在运行。',
  tunnelRefused: '代理出口 {egress} 没有建立到 {target} 的隧道：代理回应 {status}。',
  publicProxyBadTarget: '本机代理只收 CONNECT（主机:端口）与绝对地址形式的 http 请求。',
  publicProxyRefused: '本机代理没有接通 {target}：{reason}',
  publicProxyError: '本机代理出错：{reason}',
  listenRefused: '监听地址 {host} 不是本机回环地址：先在网络出口的「入站」里打开「允许监听本机以外的地址」。',
  hostNotAllowed: '请求的主机名不在认的名单里（经反向代理或域名访问时，把它加进网络出口「入站」里的主机白名单）。',
  crossOrigin: '请求来源与本服务不同源（经反向代理访问时，代理要转发原始的 Host）。',
  envProxyIgnored: '环境变量里的代理设置（{names, list}）不起作用：出站连接只按网络出口的配置走。',
  egressSummary:
    '网络出口：默认 {default}；{count, plural, =0 {没有按实例指定的出口} other {按实例指定 {assignments, list}}}',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-network',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
