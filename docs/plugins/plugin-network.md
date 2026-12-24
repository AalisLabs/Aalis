# plugin-network — 网络出口

**包名**：`@aalis/plugin-network`
**源码**：`packages/plugin-network/src/index.ts`

## 概述

[network 服务](../services/network.md)的实现：按插件实例选出口（直连，或一个具名的 HTTP 代理），连本机回环的一律直连；取模型、用户或外来消息给的网址时按出口策略判目标，给浏览器与沙箱里的命令开只放行公网地址的本机代理；插件开的 HTTP 监听经它先核对主机名与来源。独占登记，不能开第二个实例。

## 插件声明

```ts
export default definePlugin({
  name: '@aalis/plugin-network',
  uses: {
    config,
    lifecycle,
    logger,
    provide,
    contributions: optional(contributions),
    plugins: optional(pluginsService),
  },
  apply(caps) { /* 见源码 */ },
});
```

`contributions` 交两个可选项来源（贡献点 `webui:options`）：`network-egresses` 列 `direct` 与配置里的出口名，`network-instances` 列此刻登记着的插件实例 id。缺席时界面上这两个下拉没有可选项，照样可以手填。

## 配置

```yaml
plugins:
  "@aalis/plugin-network":
    egresses:
      - name: metered
        url: http://127.0.0.1:7890
        username: ""
        password: ""          # 密钥字段，存进宿主的密钥存储
    defaultEgress: direct
    instanceEgress:
      - instance: "@aalis/plugin-llm-openai"
        egress: metered
    policy:
      blockPrivate: true
      denyCidrs: []
      allowedPorts: []
      trustedHosts: []
    inbound:
      allowedHosts: []
      listenBeyondLoopback: false
```

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `egresses` | array | `[]` | 具名出口：可选的代理出口，每个出口有一个名字和一个代理地址。直连是内置的出口，名字是 `direct`，不用在这里加。 |
| `egresses[].name` | string，必填 | — | 字母、数字、下划线或连字符，以字母或数字开头，至多 32 个字符，不能叫 `direct`。 |
| `egresses[].url` | string，必填 | — | HTTP 代理的地址，写成 `http://主机:端口`，不带账号、密码、路径、查询与片段；没写端口的按 80。 |
| `egresses[].username` | string | `''` | 代理要求认证时填写。 |
| `egresses[].password` | string（密钥） | `''` | 代理要求认证时填写。 |
| `defaultEgress` | select | `'direct'` | 没有单独指定出口的插件实例走这个出口。 |
| `instanceEgress` | array | `[]` | 按实例指定出口，覆盖默认出口。 |
| `instanceEgress[].instance` | select，必填 | — | 插件实例的 id；多实例的写成「包名:后缀」。 |
| `instanceEgress[].egress` | select，必填 | — | 这个实例走的出口：`direct` 或上面的出口名。 |
| `policy.blockPrivate` | boolean | `true` | 只放行公网地址：拒绝本机、局域网、链路本地、云主机元数据、保留与文档用的地址。 |
| `policy.denyCidrs` | list | `[]` | 另外拒绝的网段：「地址/前缀长度」或单个地址，IPv4 或 IPv6，如 `100.64.0.0/10`、`fd00::/8`。IPv4 网段同样管 IPv4 映射与 NAT64 写法。不受 `blockPrivate` 影响。 |
| `policy.allowedPorts` | list | `[]` | 只允许的目标端口，1 到 65535 的整数；空表示不限。 |
| `policy.trustedHosts` | list | `[]` | 不判地址的主机：主机名或 IP 地址，不带协议、端口、路径与通配符。 |
| `inbound.allowedHosts` | multiselect（可手填） | `[]` | 主机白名单：经反向代理或域名访问各个监听端口时，浏览器地址栏里的主机名，不带协议与通配符（带 `*` 的不匹配任何请求，校验时标出）；带了端口的比对时不看端口。IP 地址、`localhost` 与监听地址不用加。 |
| `inbound.listenBeyondLoopback` | boolean | `false` | 允许监听本机以外的地址：关着时各个监听端口只能绑本机回环地址（`127.0.0.1` 这类回环 IP、`::1` 或 `localhost`），监听地址改成 `0.0.0.0` 或局域网地址的被拒绝、不监听。打开之后主机名与来源的核对照旧。 |

### 写错时

网络服务不因配置写错而起不来：管理界面靠它，起不来就没法在界面上改回来。写错的按下面处理：

- 出口名不合规、代理地址写错、必填项没填的那一条出口或那一条按实例指定被丢掉，记一条警告。
- 密码填坏的那一条出口不用，记一条 error，写明是哪个出口、为什么，不写出值：写成布尔、映射、列表的（花括号、方括号开头的密码没加引号就成了后两种），中间夹着换行或别的控制字符（制表符除外）的，引用的键不在密钥存储里的（如只拷了 `aalis.config.yaml`、没拷 `secrets.yaml`）。
- 出口名重复的只用第一个，同一个实例指定了两次的只用第一条，各记一条 error。
- 默认出口或某个实例指定的出口没有定义（拼错，或那一条出口被丢掉、不用）时，激活时各记一条 error；那些实例的出站连接一律拒绝，别的实例照常。
- 出口策略的三个列表里有一项写错时，整份策略记成有误，激活时记一条 error 点出那一项：取模型、用户或外来消息给的网址一律拒绝，本机代理也不交出地址，直到改对（回落成空的网段表与端口表会比写的更宽）。连固定服务地址的连接不受影响。

- 主机白名单里有一项写错时，整个名单回落成空的，记一条警告：只认 IP 地址、`localhost` 与监听地址，比写的更严。

在管理界面里保存时，写错的项当场标出。

## 出口

- **默认出口的代价**：默认出口设成按流量计费的代理时，所有没指定出口的实例都走它，包括聊天里别人能触发的取网址。只想让个别实例走代理时，默认出口留直连，在「按实例指定出口」里指给它们。
- **局域网里的服务**：局域网地址不是本机回环。默认出口设成代理时，连局域网服务（如局域网里的模型服务、数据库）的实例要指定 `direct`。
- **本机回环一律直连**：目标是 `localhost`、`*.localhost` 或回环地址的字面量时不经代理。只看字面：解析到回环的域名按实例的出口走，本机服务写 `localhost` 或 `127.0.0.1`。
- **环境变量里的代理设置不起作用**：`HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY` 等不影响出站连接，以 `NODE_USE_ENV_PROXY` 或 `--use-env-proxy` 启动也一样；要经代理就在这里建出口。
- **本机代理软件的 TUN 模式**：TUN 模式接管整机的流量，直连出口的连接也会进代理软件。要让直连真的直连，在代理软件里给运行 Aalis 的进程设直连规则。
- **fake-ip 模式**：代理软件开着 fake-ip 模式、系统的解析也交给它时，本机解析出的都是 `198.18.0.0/15` 的地址。「只放行公网地址」开着时取网址会被一律拒绝，经代理出口也一样（要先在本机解析并判），报错写明这一段是基准测试保留段。在代理软件里让 Aalis 用真实解析，或关掉 fake-ip。

## 出口策略

只管取模型、用户或外来消息给的网址（`fetchUntrusted`）与经本机代理（`publicProxy`）的连接；连插件配置里写的服务地址不受约束。判定次序见 [network 服务](../services/network.md) 第 2.3 节，本机代理见第 2.5 节。

**不判地址的主机**按字面比对：目标网址里的主机（小写，IPv6 不带方括号）与名单里的一项写法相同才算。名单里写 `localhost` 不等于放行 `127.0.0.1`，两个都要取到的两个都写。名单里的主机不判主机名与地址，本机与局域网里的它们也取得到；「只允许的端口」对它们照样生效。经代理出口时不在本机预检，直接交给代理。只写确实要让模型打开的本机或内网服务。

## 启动日志

激活时记两条 info：

- 环境变量里有代理变量一族的任何一个时：`环境变量里的代理设置（HTTPS_PROXY、no_proxy）不起作用：出站连接只按网络出口的配置走。`，只列变量名、不列值。
- 出口的对照：`网络出口：默认 direct；按实例指定 @aalis/plugin-llm-openai → metered (127.0.0.1:7890)`。代理出口只写名字与 `主机:端口`，不写账号密码；没有按实例指定的出口时写明。

## 注意事项

- 改出口或出口策略会重载网络服务，把它声明成必需的插件随之重启。
- 代理出口只有 HTTP 代理。
- 入站的核对见 [network 服务](../services/network.md) 第 2.6 节；它只管主机名与来源，认证由各个监听端口自己做。
- 本机代理不认证：本机任何进程都能经它连判得过的目标，并用上它所属的出口。它拒绝或接不上的连接记 debug 日志。
