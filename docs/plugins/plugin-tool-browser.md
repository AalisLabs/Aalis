# plugin-tool-browser — 浏览器自动化

**包名**：`@aalis/plugin-tool-browser`  
**源码**：`packages/plugin-tool-browser/src/index.ts`

## 概述

基于 Puppeteer 的浏览器自动化工具（默认无头模式，可由 `headless` 关闭），为 AI 提供导航、获取页面文本与链接、截图、点击、输入等工具。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-tool-browser',
  displayName: '浏览器工具',
  subsystem: 'tools',
  uses: {
    config,
    document: optional(ownHostConfig),
    logger,
    lifecycle,
    events,
    network,
    tools: optional(tools),
    sessionManager: optional(sessionManager),
    webui: optional(webuiServer),
    proc: optional(processService),
    attachments: optional(sessionAttachments),
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `headless` | boolean | `true` | 无头模式：是否以无头模式运行浏览器（无 GUI 窗口）。 |
| `defaultTimeout` | number | `30000` | 默认超时（ms）：页面导航和操作的默认超时时间，0 为不限。 |
| `viewportWidth` | number | `1280` | 视口宽度 |
| `viewportHeight` | number | `720` | 视口高度 |
| `maxPages` | number | `5` | 最大页面数：同时打开的最大页面数量，不小于 1。到上限时开新页面先关掉最久没访问、没有调用在用的页面；页面都有调用在用时不开新页面（见「页面与登录态的归属」）。 |
| `executablePath` | string | `''` | Chrome 路径：Chrome 的绝对路径。留空时用 puppeteer 配置里的可执行文件，没配置时用 puppeteer 自带的 Chrome。 |
| `sandbox` | boolean | `true` | Chromium 沙箱：打开时 Chromium 带沙箱启动，网页即使攻破渲染进程也出不了沙箱。Linux 上以 root 运行、容器里或 Ubuntu 23.10 起的缺省设置（AppArmor 不许非特权用户命名空间）下可能没有可用的沙箱，浏览器启动不了，要关掉这一项。关掉之后，0 级的人也能叫她打开的网页就没有这一层拦着，宜在 `authorityOverrides` 里把 `tool:browser_navigate` 的门槛调高。 |
| `maxContentLength` | number | `50000` | 最大内容长度：返回给 Agent 的页面文本最大字符数，按 Unicode 码点计。标题截到 300 字。两者都在网页的隔离环境里截断之后才交回宿主，网页给多长都不占宿主的内存。结果里页面的地址最多 2000 字，更长的写明原来多长（截断的打不开）。改了当场生效，下一次取正文按新的。 |
| `allowedProtocols` | multiselect | `["http","https"]` | 只限制传给 `browser_navigate` 的 URL 协议。 |

除最大内容长度外，改哪一项都重启本插件：浏览器关掉，开着的页面与登录态都没了。

## 注册工具

| 工具 | 说明 |
|---|---|
| `browser_navigate` | 打开指定 URL（可用 pageId 复用本会话打开的页面、用 waitFor 等待 CSS 选择器），返回 pageId、标题、URL 和截断后的页面文本；为开新页面关掉了别的页面时带上 `closedPageId`；开了新页面之后出错时这一页随之关掉（见下节） |
| `browser_get_text` | 获取页面文本，可按 CSS 选择器取特定元素，未匹配到元素时返回错误 |
| `browser_click` | 点击页面元素 |
| `browser_type` | 在输入框中输入文本（默认先清空，可选回车提交）。工具只向最初选中的元素发键。目标不支持文字输入、禁用、只读或失焦时，工具停止发键并返回错误 |
| `browser_screenshot` | 对指定页面截图（可截整页或指定元素）。PNG 存为会话附件，存储成功时文本结果带 `ref`；这次调用的主模型能看图时，PNG 同时随工具结果的 `images` 交出。两种情况下文本结果都不含 base64（见下节） |
| `browser_get_links` | 获取页面上的普通链接和 SVG 链接（地址与文本，默认上限 50，最多 1000）。没列全时 `total` 写明有地址的链接一共几个。文本超过 100 字的只给前 100 字，写明已截断。SVG 优先取 `href`，缺省时取 `xlink:href`，相对地址按网页的地址补全，同普通链接。地址超过 2000 字的只给前 2000 字，写明原来多长（截断的打不开） |
| `browser_close_page` | 关闭指定页面 |

## 页面与登录态的归属

页面与登录态都归打开它的根会话，子会话归它的根会话（取法同 api-session-manager 的 `rootSessionOf`）。每个根会话用自己的浏览器上下文（puppeteer 的 `createBrowserContext`），页面开在它里面，cookie、localStorage 与缓存只在这个会话里有效：在一个会话里登录的站点，别的会话打开不带这个登录态。上下文按需建，浏览器崩溃或重启后随之清空、再按需重建，登录态不保留。建上下文时禁止下载（`downloadBehavior` 为 `deny`）：页面触发的下载（附件响应、带 `download` 的链接）一律不落盘，工具里没有要靠浏览器下载的功能。

带 `pageId` 的工具只取得到调用所在的根会话打开的页面：同一根会话里（根会话与它的子会话）能取、能关；别的会话打开的页面与不存在的一样，回「页面不存在」，`browser_navigate` 带别的会话的 `pageId` 时开一个新页面。没有会话管理、或会话不在会话表里（工作流、mcp-server 等）时按调用所在的会话自己算，没有会话的调用（`sessionId` 为空）共用一个上下文，只取得到同样没有会话打开的页面。

会话删除时（`session:deleted`）关掉它的上下文，连同页面与登录态；删子会话不动根会话的。

会话里在场的人共用这个会话的页面与登录态：群聊等多人会话里，谁都能操作别人在这个会话里打开的页面、带着别人在这个会话里登录的身份访问网站，所以动页面的（`browser_click`、`browser_type`、`browser_close_page`）是 1 级、不确认。打开网页（`browser_navigate`）与只读的是 0 级、不确认：带 `pageId` 时把这个会话里开着的那一页导去别处，也是 0 级；聊天平台的会话缺省不开 `browser` 组，开了之后 0 级的人也看得到用这个会话的登录态打开的页面，不想让在场的人看到的网站，别在群里叫她登录；打开「查 IP」这类网页也会让在场的人知道浏览器出口的公网地址。`maxPages` 是进程级的上限，页数含正在打开的页面，已经在关的不算：开新页面时已到上限，先关掉全部页面里没有调用在用的那些当中最久没访问的那个，可能属于别的会话；正在开的页面算在用，几次导航同时开新页面时开出来的页数也不超过上限。有调用正在上面做事（还没返回、也没停下）的页面不关，不论是哪个会话的；开着的页面都有调用在用时一页不关，`browser_navigate` 报错「页数已到上限 N，开着的页面都有调用在用、关不了：…」，不开新页面。`browser_navigate` 为开新页面关掉了一页时，结果里以 `closedPageId` 写明关掉的那一页（成功、停下与出错时都带），这个 `pageId` 随之失效。

开页期间浏览器换代时，插件关闭迟到的页面并报告开页失败，不登记这一页。

`browser_navigate` 开了新页面之后出错（导航失败、超时、等不到 `waitFor` 的选择器等）时，结果里没有新页面的 `pageId`：这一页没有别的调用在用就随之关掉、从页面表里摘掉，不占页数。带 `pageId` 复用的页面出错时照旧开着。网页自行跳转或导航后等待选择器超时，读取正文、链接和截图时都以页面当前地址为准。

## 联网与 SSRF 防护

`browser_navigate` 只校验传入 URL 的协议是否在 `allowedProtocols` 内。点击链接和页面重定向不经过这项校验。目标的主机、地址与端口由网络服务判，不在这里判。

浏览器经 [network 服务](../services/network.md)联网：每次启动浏览器之前向它取本实例的本机代理（`publicProxy`，见 network 服务第 2.5 节），以 `--proxy-server` 把全部连接交给它，并以 `--proxy-bypass-list=<-loopback>` 撤掉 Chrome 让 localhost、回环与链路本地地址默认绕过代理的规则。页面、页面用 `window.open` 打开的窗口，以及 dedicated / shared / service worker 发出的连接都经过它，包括导航、点击与表单提交、重定向的每一跳、子资源、`fetch` 与 WebSocket。目标按网络服务的[出口策略](./plugin-network.md#出口策略)判（只放行公网地址、另外拒绝的网段、只允许的端口、不判地址的主机），判过的按本实例的出口连；直连时连接时的解析再判一遍，DNS 重绑定（判定时解析到公网地址、连接时解析到内网地址）连不上。取不到本机代理（本实例的出口没有定义、出口策略写错）时不启动浏览器，调用报启动失败与网络服务的原话。WebRTC 以 `--webrtc-ip-handling-policy=disable_non_proxied_udp` 启动，不发不经代理的 UDP（以随附的 Chrome 实测；`executablePath` 指向较旧的 Chrome 时未核实）。

判定不过时，`http` 的请求收到本机代理回的 403，正文写明原因：导航停在这一页，`browser_navigate` 交回的页面文本就是这句原因。`https` 与 WebSocket 的隧道建不起来：导航以 `net::ERR_TUNNEL_CONNECTION_FAILED` 失败，`browser_navigate` 原样报这个错误。

要让浏览器打开本机或内网的页面，在网络服务的出口策略里把主机加进「不判地址的主机」（`trustedHosts`），或关掉「只放行公网地址」（`blockPrivate`）；两项都对所有经网络服务取不可信网址的插件生效。

浏览器的全部流量经网络服务所在的进程转发，打开重页面、视频时会多占该进程的 CPU；走代理后 Chrome 不使用 QUIC，也不再使用系统代理设置。

Chrome 自带的本地网络访问限制只对浏览器直连的请求起作用：经本机代理的连接由网络服务解析目标，浏览器无从判断目标属于内网还是公网。本插件的防护不以它为前提。

## 截图的交付形态

`browser_screenshot` 优先通过会话附件服务把 PNG 存到调用所在会话的 `attachments:/{会话目录}/screenshot.{内容哈希}.png`（[会话附件](../services/media.md#会话附件)，来历记本插件的名字），存储成功时文本结果里带 `ref`，附带的说明按两条路分写：这次调用的主模型能看图时（`acceptsImages`，agent 按模型服务登记的能力填），PNG 随结果的 `images` 一并交出，说明是「图已随结果附上；若你看不到图，可把 ref 交给看图工具（如有）或 send_attachment」；主模型不能看图、或调用方只读 `content`（mcp-server、工作流）时拿不到 `images`，说明是「图未随结果附上，可把 ref 交给看图工具（如有）查看或 send_attachment 发送」。

整页（`fullPage`）与按元素（`selector`）的截图任一边最多 8000 像素、一共最多 1600 万像素，超过的只截左上一块，结果的 `warnings` 写明原来多大、截了多大；要看别的，用 `selector` 截其中一块。网页要多高有多高，整张图经浏览器写回宿主，任一边超过 8000 像素的模型也看不到。

base64 任何情况下都不进文本结果：整张 PNG 的 base64 有几十万字符，主模型看不到图，还会灌满上下文并落进历史。落盘失败时（会话附件服务不在也算）才退回「只给 `images`」；若此时调用方也接不住图，工具直接返回错误。

文件名带内容哈希，同一个会话里同一张图反复截图落在同一个文件上（零增量）。截图与别的会话附件一样随 `/clear`、删会话与保留期清理（见 [plugin-session-manager 的「会话附件」](./plugin-session-manager.md#会话附件)）。

## 浏览器实例

Chromium 按需启动，进程级共享一个实例与一张页面表；并发的首次调用共用同一次启动。是否带 Chromium 沙箱由 `sandbox` 决定：默认带；关掉时以 `--no-sandbox --disable-setuid-sandbox` 启动。带沙箱启动失败时，调用报启动失败并写明可以在配置里关掉 `sandbox`，不回落到不带沙箱，下次调用照样带沙箱启动。取实例时检查连接是否存活：崩溃或被杀之后再调工具会重新启动浏览器，并清空页面表（此前的 `pageId` 随之失效，需重新 `browser_navigate`）。启动后等浏览器开出第一个页面最多 30 秒（与 `defaultTimeout` 无关）；浏览器启动后随即退出的（如带沙箱启动、宿主本身又跑在沙箱里）随即报启动失败，不等满 30 秒。插件停用时若浏览器还在启动（握手还没完成，或握手之后还在等第一个页面），正在启动的浏览器随即被强杀，不等到握手或等第一个页面的时限；启动完成（第一个页面开出来）、还没交出的随即关掉，发起启动的调用返回错误；停用开始之后要开新页面的调用同样返回「浏览器工具已停用」，不再用手上的浏览器。关浏览器（插件停用、截图超时换代、启动完成还没交出时被停用）2 秒内没关完就强杀浏览器进程，`defaultTimeout` 为 0 时也不一直挂着；浏览器自己断开的那一代（进程崩溃、被杀）同样照这样收掉。网页让浏览器写回来的一条消息超过 256 MiB 时（如往控制台输出一条几亿字的内容），这个浏览器被强杀、记一条告警，同崩溃一样处理。插件停用等这些关闭都落定，浏览器进程已经退出的等它的用户数据目录删完。做法见 [util-node-chromium](../utils/util-node-chromium.md) 的启动器与浏览器持有者。

`executablePath` 留空时读的 puppeteer 配置来自环境变量 `PUPPETEER_EXECUTABLE_PATH` 或 `.puppeteerrc`。没配 `executablePath`、puppeteer 的配置也没指定别的可执行文件、自带的 Chrome 又没装时，首次启动前经 process 服务跑 puppeteer 包里的命令行下载它，时限 5 分钟。启动的一律是 Chrome，不随 puppeteer 配置里的默认浏览器（代理参数 Firefox 不认）；默认浏览器配成别的时不自动下载，没装时由启动报错，puppeteer 配置里又指定了那个浏览器的可执行文件、而本插件没配 `executablePath` 时不启动它，报错写明原因。下载的输出不写进宿主的终端，全文记在调试日志里；失败时报错带上命令行 stderr 的结尾（命令行失败时先打一整屏用法，报错在最后）与手动安装的命令。浏览器本身启动失败时报它的原话，不附安装命令（自带的 Chrome 没装时原话里已写明安装命令）。插件停用时在途的下载随之中止，在途的调用随之停下：经工具执行器调用时报撤回登记的原因（「工具 browser_navigate 已撤回登记」）。下载先装进 puppeteer 缓存目录下本次新建的临时目录，装完整体改名到位（见 [util-node-chromium](../utils/util-node-chromium.md#启动器)）：下载或解压途中被打断（停用、停机或超时）不在缓存里留下不完整的安装，下次调用照常重新下载。

同页的导航、读取、点击、输入和截图依次执行，不同页面可以并行。每个页面（`pageId`）独占一个浏览器窗口，`headless=false` 时即各自一个系统窗口。页面自己用 `window.open` 或 `target=_blank` 开出的窗口，连同这些窗口再开出的，都随即关掉，不等它们载入。它们不进页面表、不占页数，各记一条 debug 日志写明开它的窗口的地址（已经关掉的不写）。页面弹出的 JS 对话框 `alert`、`confirm`、`prompt` 随即关掉（dismiss），离开页面的确认 `beforeunload` 放行（accept），不让页面停在对话框上、载入与操作等到超时；对话框的文字是网页写的，不进工具结果，截断到 200 个字符记进 debug 日志。`browser_click`、`browser_type` 与 `browser_screenshot` 操作前先把目标页切到前台：页面自己用 `window.open` 或 `target=_blank` 开出的窗口会把原页压到后台，而无头 Chrome 的后台页不做渲染，点击、默认先清空的输入与按选择器截图会一直等不到结果。`browser_click` 点击之后、`browser_type` 按回车提交之后等网络空闲再交回：从这一次点击或按回车起新发出的请求都有了回音、连着 0.5 秒没有新的，最多等 5 秒。之前就没应答的请求（上一页、已拿掉的子框架留下的，或长轮询）不等，浏览器替网页提前取的也不等。

`browser_screenshot`（含切到前台与按选择器找元素）限时 `defaultTimeout`。截图卡住（如页面的渲染进程卡死）时，底层的截图命令一直未返回，并持有这一页所在浏览器上下文（每个根会话一个）的截图锁，同一上下文里开新页、关页面与其它页面的截图都排在它后面；渲染进程卡死时，同一个浏览器里别的上下文（别的根会话）发出的截图命令也不返回（在离线渲染上实测）。所以到时限后工具返回超时错误，并关掉这一代浏览器（不等关闭落定），页面表随之清空，此前的 `pageId` 全部失效，下次调用重新启动浏览器。其余操作里的单条 CDP 命令以 `defaultTimeout` 的两倍为上限（启动时设为 `protocolTimeout`，puppeteer 默认 180 秒），阻塞时返回 puppeteer 的超时错误。`defaultTimeout` 为 0 时两者都不设时限。

## 停下

调用被停下（这一轮被停下，或插件停用、重启撤回了工具）时：

- 在页面上做事的工具（`browser_navigate`、`browser_get_text`、`browser_click`、`browser_type`、`browser_screenshot`、`browser_get_links`）立即返回。还没有步骤发给页面的（仍在排队或 `browser_navigate` 停在开页途中）以停下的原因报错，已经为开新页面关掉了最早页面的除外（见下一条）；已有步骤发给页面的，交回停下的原因（`stopped`）、发出了哪几步（`steps`，如 `goto`、`click`、`type`、`press`；最后一步停下时可能还没做完，之后的没有发出）与这一页是否已关（`pageClosed`），不按一步都没做的失败报：停下的一轮也把工具结果存进历史，报成失败时模型以为没做，下一轮可能再做一遍（如再提交一次表单）。这一页没有别的调用在用时关掉：页面先从页面表里摘掉，未返回的导航、取文本、点击与输入随之失败，此前的 `pageId` 失效。截图期间关页面要等截图做完，调用不等，页面在截图做完后关掉。页面按根会话共用，子会话、MCP 的调用、工作流节点都可以在同一页上排队：同一页上还有别的调用在用时只停止等待、不关页，最后一个用它的调用停下时才关。停下之后，这次调用还没发给页面的步骤不再发出（如输入之后的按回车、点击之后取标题），已经发出的不撤回，页面没有马上关时在途的那一步照样做完；`browser_type` 逐字发键，在途的只是正在敲的那个字，余下的字不再敲。
- `browser_navigate` 开新页面的每一步（关掉超出 `maxPages` 的最早页面、等共用的浏览器启动与会话的浏览器上下文、开页）停下即返回；共用的启动照常做完、交给同时在等的调用，开页途中停下的，页面开好后关掉。已经关掉了最早的页面之后停下的不报错，交回停下的结果并以 `closedPageId` 写明关掉的那一页：还没有步骤发给新页面时 `steps` 为空、`pageClosed` 为真，已有步骤发出的同上一条。
- `browser_close_page` 关页面一直不返回时（同一上下文里有截图在做、浏览器卡住）停下即返回，交回关闭已发出（`steps` 为 `close`，`pageClosed` 为真）：页面已从页面表里摘掉。

## 浏览器页

WebUI 插件详情里的「浏览器」页（`key: 'browser'`）列出打开着的页面（不分会话；ID、标题、地址、最后访问；地址最多 2000 字，更长的以省略号收尾），行动作「关闭」，另有「关闭所有页面」（确认框）。关闭不存在的页面回错误，不当成功。开页、关页、导航或点击改了标题与地址、页面自己跳转、浏览器重启清空页面表时，页面都重取。

## 已知限制

- 浏览器恰好在开新页面的那一刻退出时，这次 `browser_navigate` 等满 30 秒才报失败；恰好在关页面的那一刻退出时，`browser_close_page` 等到被停下才返回，页面已不在页面表里。再调一次就重新启动浏览器。
- 两个 Aalis 进程恰好在同一刻装好自带的 Chrome 时，后一个报下载失败；再调一次就用先装好的那份。

## 配置校验

`allowedProtocols`、`executablePath` 和 `sandbox` 的显式无效值使实例进入错误态，不会注册浏览器工具。协议只接受 `http` 与 `https`。其他错误类型回落默认值并告警。
