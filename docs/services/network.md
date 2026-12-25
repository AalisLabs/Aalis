# network 服务

## 1. 定位

插件自己开的出站连接都经网络服务：它按调用方的插件实例选出口（直连，或配置里的一个 HTTP 代理），按出口策略判不可信的目标，给自带网络栈的库与子进程交出连法，给自己不判目标的程序（浏览器、沙箱里的命令）开只放行公网地址的本机代理；插件开的 HTTP 监听也经它，先核对请求的主机名与来源。

- 服务注册名：描述符 `network`（`name: 'network'`）。契约给了 bind：业务层 `Network` 的每个方法由 bind 填上调用方这个插件实例的 id，调用方不传。
- 契约包：`@aalis/api-network`（`packages/api-network/src/index.ts`）。
- 默认实现：`@aalis/plugin-network`（`packages/plugin-network/src/index.ts`），配置见 [plugin-network](../plugins/plugin-network.md)。

---

## 2. 契约

```ts
interface Network {
  fetchFixed(url: string | URL, init?: RequestInit): Promise<Response>;
  fetchUntrusted(url: string, init?: RequestInit): Promise<Response>;
  agentFor(url: string | URL): Agent; // node:http 的 Agent
  routeFor(host: string): Route;
  childEnv(base: Readonly<Record<string, string | undefined>>): Record<string, string | undefined>;
  publicProxy(): Promise<string>; // 本机代理的地址，形如 http://127.0.0.1:端口
  serve(options: ServeOptions, handlers: ServeHandlers): Promise<Server>; // node:http 的 Server
}

interface ServeOptions {
  host: string; // 监听地址，取自调用方自己的配置
  port: number;
}

interface ServeHandlers {
  request(req: IncomingMessage, res: ServerResponse): void;
  upgrade?(req: IncomingMessage, socket: Duplex, head: Buffer): void; // 没有时升级请求按普通请求交给 request
}

type Route =
  | { kind: 'direct' }
  | { kind: 'proxy'; host: string; port: number; username?: string; password?: string }; // 经一个 HTTP 代理

/** 提供者：每个方法多收调用方的实例 id，由 bind 填上 */
type NetworkProvider = {
  [K in keyof Network]: (caller: string, ...args: Parameters<Network[K]>) => ReturnType<Network[K]>;
};
```

### 2.1 出口怎么选

1. 实例的出口：按实例指定的优先，没指定的走默认出口（初始是直连）。出口名是 `direct` 为直连，是配置里写对了的代理出口名为经那个 HTTP 代理。
2. 目标是本机回环的一律直连，不论实例选了哪个出口：主机名是 `localhost`、以 `.localhost` 结尾，或是回环地址的字面量（`127.0.0.0/8`、`::1`、映射成 IPv6 的 `::ffff:127.x.x.x`）。只看字面，不解析域名：解析到回环的域名按实例的出口走。
3. 直连用网络服务自己建的连接器，不落到进程的全局连接器上，所以环境变量里的代理设置（含以 `NODE_USE_ENV_PROXY` 或 `--use-env-proxy` 启动时）不起作用。
4. 实例的出口没有定义（名字拼错，或那一条出口写错被丢掉）时，`fetchFixed`、`fetchUntrusted`、`agentFor`、`routeFor`、`childEnv`、`publicProxy` 一律抛错，报错点出实例与出口名；别的实例照常。

一个实例的流量一律走它的出口：两道 fetch、`agentFor`、`routeFor`、`childEnv` 与 `publicProxy` 都按同一个出口，除回环之外不按目标分路。

### 2.2 两道 fetch

| 方法 | 用在 | 判目标 | 连接器的时限 | 跳转 |
| --- | --- | --- | --- | --- |
| `fetchFixed` | 本实例配置里写的固定服务地址（模型、检索、插件源等） | 不判私网与本机 | 不设等响应头与读响应体的时限，时限由 `init.signal` 给 | 照 fetch 的默认跟随 |
| `fetchUntrusted` | 模型、用户或外来消息给的网址 | 按出口策略判，见 2.3 | 用连接器的默认时限，另由 `init.signal` 给 | 手动跟随，每一跳重判，至多 5 跳 |

`fetchUntrusted` 的 `init` 正文要可重放（字符串、`ArrayBuffer`、视图、`Blob`、`URLSearchParams`、`FormData`）：307、308 跟随时原样重发。

两道 fetch 都不限正文的体积，下载方用契约包导出的 `readCapped(response, maxBytes)` 读：边读边计，读完交回字节（`Uint8Array`），没有正文时是零字节；超过上限就断开，交回 `undefined`，断开失败（对方的流已经坏了）也一样；读的途中出错的原样抛出。它不看 `Content-Length` 与状态码：先报超限的不读、错误状态怎么报由下载方定，不读的正文要取消（`response.body?.cancel()`），不让它占着连接。

经代理出口时，代理连不上、断开、对 `CONNECT` 答的不是 200 的，隧道没建成，当场失败、不再连，报错写明出口、目标与原因：`fetchUntrusted` 的就是报错的话，`fetchFixed` 的在 `cause` 里。

两道 fetch 失败时，请求发没发出去用契约包导出的 `neverSent(err)` 认。连接没建成（域名解析不了、没连上、TLS 握手没完成、证书不对、代理没给建成隧道）的，请求一个字节都没发，网络服务在报错或它的 `cause` 上标 `requestSent: false`（契约的 `FetchError`；`fetchFixed` 跟随了跳转的，说的是最后那一跳），`neverSent` 照这个标答 `true`；没有标的，出口拒绝的文字报错与不带 `cause` 的 `TypeError`（参数不对，请求造不出来）也答 `true`，别的都答 `false`。它只看报错本身：先判 `init.signal` 停没停。

### 2.3 `fetchUntrusted` 的判定次序

每一跳都按这个次序判，有一步不过就抛错（报错写明哪一步、哪个主机与地址），不连：

1. 协议只收 `http:` 与 `https:`。
2. 端口：出口策略的「只允许的端口」不为空时，不在里面的拒。
3. 目标主机在「不判地址的主机」名单里（按网址里的写法：小写，IPv6 不带方括号，与名单项按字面比）时，跳过第 4、5 步：直连时照普通解析连，经代理出口时不在本机预检、直接交给代理。
4. 主机名：「只放行公网地址」开着时，`localhost`、`*.localhost`、`*.local` 拒。
5. 地址：IP 字面量直接判；域名在本机解析出全部地址再判，有一个被拒就整个拒。IPv4 映射与 NAT64 写法按内嵌的 IPv4 判。「只放行公网地址」开着时不是公网单播的拒（落在 `198.18.0.0/15` 的报错单独写明这一段是基准测试保留段、本机代理软件的 fake-ip 模式常用它）；「另外拒绝的网段」命中的拒，不受前一项开关影响。经代理出口时本机解析不出就拒。
6. 连接：目标是本机回环或出口是直连的直连，连接时的解析再判一遍、只连这一次判过的结果（堵住先解析到公网过判定、连接时再解析到内网的重绑定）；经代理出口的把主机名交给代理。

跳转时取消这一跳的正文，下一跳按 fetch 规范改写：301、302 的 POST 与 303 的非 GET、HEAD 改成不带正文的 GET，去掉描述正文的头；跳到别的源时去掉 `authorization`、`cookie`、`proxy-authorization`。超过 5 跳抛错。

已有一跳拿到了应答、在那之后才失败的（下一跳判不过、解析不了、连不上，跳转的地址写坏，超过 5 跳），抛出的错误带 `requestSent: true`：请求已经发出过，改对方状态的，对方可能已经执行，`neverSent` 答 `false`。`init.signal` 断开的以中止原因拒绝，不带这一项。

出口策略写错一项时，`fetchUntrusted` 与 `publicProxy` 一律抛那句报错（点出写错的那项），直到改对；`fetchFixed` 与别的方法不受影响。

### 2.4 给自带网络栈的库与子进程

- `agentFor(url)`：给认 `http.Agent` 的库（如 WebSocket 客户端的握手）连 `url` 用的连接池，口径同 `fetchFixed`。`https:`、`wss:` 交 `https.Agent`，其余交 `http.Agent`。经代理出口时每个连接先向代理发 `CONNECT 主机:端口` 建隧道，安全连接在隧道上再做 TLS，`ws:` 与 `wss:` 一个走法；代理不答 200 时连接失败，报错写明出口、目标与代理的回应。
- `routeFor(host)`：给只认代理参数的驱动（如数据库驱动）：连 `host` 时怎么走，口径同 `fetchFixed`。经代理时交出代理的主机、端口与账号密码；驱动不支持 HTTP 代理时由调用方报错，不要绕开出口直连。
- `childEnv(base)`：起子进程用的环境。先按 `@aalis/api-process` 的 `withoutProxyVariables` 去掉 `base` 里的代理变量一族（名字不分大小写为 `http_proxy`、`https_proxy`、`all_proxy`、`ftp_proxy`、`no_proxy`、`npm_config_proxy`、`npm_config_https_proxy`、`npm_config_noproxy`）；经代理出口时再写上 `HTTP_PROXY`、`HTTPS_PROXY`、`http_proxy`、`https_proxy`、`npm_config_proxy`、`npm_config_https_proxy` 为代理地址（账号密码按 URL 编码写进去），`NODE_USE_ENV_PROXY` 为 `1`（Node 自带的 fetch 与 http 才认代理变量），`NO_PROXY`、`no_proxy` 为 `localhost,127.0.0.1,::1`；直连时只去掉、不写。

### 2.5 本机代理 `publicProxy`

给自己不判目标的程序用：浏览器、沙箱里联网的命令把它当 HTTP 代理，连接的目标由网络服务判。沙箱里的命令联网时出网只连得上触及服务的提供者那个实例的这个代理（代理变量指向它，别的连接沙箱一律拒，见 [plugin-reach](../plugins/plugin-reach.md)），所以只通得到判得过的目标。

- 每个出口一个本机代理，在 `127.0.0.1` 的随机端口上，第一次要时才开：同一个出口的调用方拿到同一个地址。网络服务关闭（含改配置引起的重载）时代理随之关闭，开着的连接断开；之后要重新取地址。
- 只收 `CONNECT 主机:端口` 与绝对地址形式的 `http` 请求（`GET http://主机/路径`），别的回 400。目标按 2.3 的第 2 到 5 步判（端口、不判地址的主机、主机名、地址），判不过的回 403，正文写明原因；判过的按调用方实例的出口连：经代理出口的向它发 `CONNECT` 建隧道（绝对地址形式的请求也是），目标是本机回环或出口是直连的直连，连接时的解析再判一遍、只连判过的结果。接不上的回 502。没接通的每一次记一条 debug。
- 绝对地址形式的请求转给目标时去掉逐跳的头（`Connection` 与它列出的头、`Keep-Alive`、`TE`、`Trailer`、`Upgrade`）与客户端的代理凭据（`Proxy-Authorization`、`Proxy-Connection`），到目标的连接回完即关；目标中途断开时客户端随之断开。隧道一端正常结束时，另一端把已收下的写完再结束，之后它再发来的照读丢掉，等它也结束才关；出错或被强行断开时立即拆掉两端。网络服务关闭时，客户端与目标两侧的连接一起断开。
- 不认证：本机任何进程都能连它当代理用，目标限于判得过的，经代理出口时用的是那个出口（可能按流量计费）。

### 2.6 监听 `serve`

插件开的 HTTP 监听（管理界面、给外部程序调的服务端）经它开。不看出口，实例的出口没有定义时照常能开。

1. 开监听之前：监听地址是本机回环（回环的 IP 地址 `127.0.0.0/8`、`::1`，或 `localhost`）时照开；别的名字（含 `*.localhost`）监听时要解析，不算回环。不是回环的，要网络服务的配置打开「允许监听本机以外的地址」，否则 `serve` 抛错（报错写明要打开哪一项），不监听。
2. 每个请求先核对主机名：`Host` 解析出的主机名是 IP 地址、`localhost`、监听地址或「主机白名单」里的一个才收，否则回 421，不交给 `handlers`。DNS 重绑定的网页把自己的域名解析到本机之后，借浏览器发来的请求 `Origin` 与 `Host` 都是那个域名，同源判定拦不住，靠这一关拦下；IP 地址重绑定不了，局域网按 IP 访问照常。
3. 再核对来源：改状态的请求（方法不是 `GET`、`HEAD`、`OPTIONS`）与升级请求带了 `Origin` 的，`Origin` 的主机与端口要等于按 `Origin` 的协议解析的 `Host`（两边的默认端口都去掉），否则回 403，不交给 `handlers`。IP 形式的 `Origin` 同样要同源。没有 `Origin` 的是浏览器之外的客户端，收下交给调用方自己的认证。
4. 都过了才交给 `handlers.request` 或 `handlers.upgrade`。回 421、403 时正文是写明原因的纯文本。

交回的是已在监听的 `Server`，调用方自己关；监听之后的服务器错误也由调用方接。经反向代理访问时，代理要把原始的 `Host` 转过来，域名要加进「主机白名单」。

---

## 3. 谁提供 / 谁消费

### 提供方

`@aalis/plugin-network`——`provide.use(network, impl, { exclusive: true })`。独占登记：一个应用里只有一家提供者，另一家再提供 `network` 时报独占冲突；插件定义不声明 `reusable`，不能开第二个实例。

### 消费方

自己开连接的插件在 `uses` 里把 `network` 声明成必需：连固定服务的、取不可信网址的、用自带网络栈的库的、起要联网的子进程的、让浏览器经本机代理联网的、开监听的。触及服务的提供者只为沙箱里的命令取本机代理，声明成可选：网络服务缺席或取不到代理时，该联网的命令按断网跑，回给模型的结果写明原因，不退回直连。

---

## 4. 写一个 provider

实现 `NetworkProvider`：每个方法第一个参数是调用方的实例 id，按它选出口；两道 fetch 的报错按 2.2、2.3 标 `requestSent`。用 `exclusive: true` 登记，包清单的 `aalis.service.provides` 写 `network`。

```ts
import { type NetworkProvider, network } from '@aalis/api-network';
import { definePlugin, provide } from '@aalis/core';

const impl: NetworkProvider = {
  fetchFixed: (caller, url, init) => { /* 按 caller 的出口选连接器 */ },
  fetchUntrusted: (caller, url, init) => { /* 判目标，再按 caller 的出口连 */ },
  agentFor: (caller, url) => { /* … */ },
  routeFor: (caller, host) => { /* … */ },
  childEnv: (caller, base) => { /* … */ },
  publicProxy: caller => { /* 判目标、按 caller 的出口转出的本机代理 */ },
  serve: (caller, options, handlers) => { /* 核对监听地址，每个请求先核对主机名与来源 */ },
};

export default definePlugin({
  name: '@example/plugin-network-alt',
  uses: { provide },
  apply({ provide }) {
    provide.use(network, impl, { exclusive: true });
  },
});
```

---

## 5. 标准消费方式

```ts
import { network, readCapped } from '@aalis/api-network';

// uses: { network }
const res = await network.use.fetchFixed(`${baseUrl}/models`, { signal });
const page = await network.use.fetchUntrusted(urlFromModel, { signal });
const bytes = await readCapped(page, 20 * 1024 * 1024); // 超过上限时是 undefined
const socket = new WebSocket(url, { agent: network.use.agentFor(url) }); // 认 http.Agent 的 WebSocket 客户端库
const env = network.use.childEnv(process.env);
const proxy = await network.use.publicProxy(); // 交给浏览器的代理参数、沙箱里命令的 HTTP_PROXY
const server = await network.use.serve({ host, port }, { request: handle, upgrade: onUpgrade });
```

---

## 6. 边界与注意事项

- 代理出口只有 HTTP 代理（`http://主机:端口`），没有 SOCKS。只认 SOCKS 的驱动经代理出口时连不上。
- 经代理出口时，本机判过的主机名交给代理后由代理再解析一次：代理那一侧的解析结果不在本机的判定之内，残余的重绑定风险由代理所在的网络承担。
- 本机代理软件开着 fake-ip 模式、系统的解析也交给它时，本机解析出的都是 `198.18.0.0/15` 的地址，`fetchUntrusted` 不论出口是不是代理都会被拒（经代理出口时也要先在本机解析并判）。要在代理软件里让这个进程用真实解析，或关掉 fake-ip。
- 解析到回环的域名不算回环（只看字面）：本机服务写 `localhost` 或回环地址。
- 本机代理不认证，本机任何进程都能经它连判得过的目标，并用上它所属的出口。
- `serve` 的核对只管主机名与来源，认证由调用方自己做。
- 局域网里的服务不是本机回环：默认出口设成代理时，连它的实例要指定直连。

---

## 7. 交叉链接

- [plugin-network](../plugins/plugin-network.md)：配置项、启动日志。
- [process 服务](./process.md)：子进程的环境。
