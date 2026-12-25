# plugin-webui-server — WebUI 服务端

**包名**：`@aalis/plugin-webui-server`  
**源码**：`packages/plugin-webui-server/src/index.ts`

## 概述

Express + WebSocket 实现的 Web 管理后台，提供 REST API 与 WebSocket 实时通信。WebSocket 端点 `/session` 是会话协议的传输：已认证的连接接到会话服务（`sessionProtocol`），本插件只依赖契约包 `@aalis/api-session-protocol`，不依赖它的实现；端点 `/admin` 推会话之外的管理面事件（日志、插件与页面登记表的变化、页面数据变了、布局记录变了、「需要处理」变了、重启、换前端）。插件经 `webuiServer` 登记的页面（默认声明式，需要自绘时用插件前端）与提示由本插件收下、按质量门槛核过，页面的数据源与动作经本插件的服务端闸门调用，插件前端的文件由本插件在 `/frames/` 下托管（见下文「声明式页面」与「插件前端」）。发往 WebUI 会话的出站消息由本插件认领、经 message-archive 写进会话历史（见下文「WebUI 会话的收件箱」）。

本插件、会话服务（[plugin-session-server](./plugin-session-server.md)）与会话协议（[api-session-protocol](../api/api-session-protocol.md)）只认宿主契约，不认具体插件：源码与注释里不写别的插件的包名与短名；字符串里的词（协议另加字段名）不是别的插件登记的工具名、会话设置键、配置与输入的字段名、页面键、动作名或数据源名。契约包里有的词（服务名、事件名、契约的字段与取值）与字段声明的可选项来源（`dynamicOptions`）不算，由 `test/architecture/webui-client-guards.test.ts` 守住，插件前端的托管与转发也在其中。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-webui-server',
  uses: {
    events: optional(events),
    logger,
    lifecycle,
    config,
    provide,
    services,
    hostConfig: optional(hostConfig),
    logs: optional(hostLogs),
    paths: optional(hostPaths),
    restart: optional(hostRestart),
    plugins: optional(pluginsService),
    source: optional(pluginSource),
    packageManager: optional(packageManager),
    storage,                                // 登录口令存在里面：监听之前读回，不在时本插件不起
    network,                                // 监听经它开；插件市场与图片代理的出站经它
    commands: optional(commands),
    platform: optional(platform),
    process: optional(processService),
    sessionProtocol: optional(sessionProtocol),
    approvals: optional(approvals),
    sessions: optional(sessionManager),
    tools: optional(tools),
    llm: optional(llm),
    contributions: optional(contributions),
    archive: optional(messageArchive),
    i18n: optional(i18n),
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `port` | number | `3000` | 端口：Web 管理界面的 HTTP 端口，0–65535 的整数 |
| `host` | string | `'127.0.0.1'` | 监听地址：绑定的 IP 地址，0.0.0.0 可对外访问，不能为空。本机回环以外的地址要先在网络服务的「入站」里打开「允许监听本机以外的地址」（见下文「监听」）。**改绑非回环地址前先读下文「登录身份与权限」**——持有登录口令的人等同 owner |
| `autoOpen` | boolean | `true` | 启动时自动打开浏览器：每次应用启动时打开默认浏览器并登录。SSH 或无图形界面的环境建议关闭（见下文「自动打开浏览器」） |
| `tokenMode` | select | `'persist'` | 登录口令模式：登录口令怎么生成。各模式都会把访问地址与登录口令写进数据目录的 `state/webui/access.txt`（见下文「tokenMode 三种模式」「登录口令文件」） |
| `fixedToken` | string | `''` | 固定口令：「登录口令模式」选「使用下方固定口令」时生效。至少 32 个字符的随机字符串，短了插件不启动；留空时按「首次生成后持久化」处理。 |
| `marketplaceRegistry` | string | `'https://registry.npmjs.org'` | 插件市场 npm 源：插件市场检索用的 npm registry 地址。不是所有镜像都支持 npm 的搜索接口，国内可填支持搜索的镜像或代理。 |

`marketplaceRegistry` 只管检索，默认官方源是因为淘宝等国内源不支持搜索接口；安装走 package-manager，用本机 npm 配置的源，见下文 `/api/marketplace`。它声明 `format: 'base-url'`：不是 http 或 https 的完整地址、带查询串或片段（`?` 或 `#` 之后的部分）或带用户名或密码时由配置校验报错，插件激活失败。

经反向代理或域名访问时认的主机名不在本插件的配置里，在网络服务的「入站」里（`inbound.allowedHosts`，见 [plugin-network](./plugin-network.md)）。

## 监听

HTTP 与 WebSocket 同一个监听，经网络服务的 `serve` 开（见 [network 服务](../services/network.md)）：每个请求先由网络服务核对主机名与来源，过了才交给本插件，WebSocket 的升级请求也一样（见下文「主机名与来源核对」）。网络服务是必需依赖：它不在时本插件不起；在管理页停用网络服务，本插件随之下线、网页连不上，要在配置文件里改回。

监听失败时记一条 error「WebUI 监听 \<host>:\<port> 失败: <原因>；WebUI 不可用，其余功能照常运行」，插件照常激活，不换地址再试：端口被占时原因是系统的报错（如 `EADDRINUSE`）；监听地址不是本机回环、网络服务又没打开「允许监听本机以外的地址」时，原因是网络服务的原话「监听地址 \<host> 不是本机回环地址：先在网络出口的「入站」里打开「允许监听本机以外的地址」。」。开始监听之后服务端的错误（如接受连接时文件描述符用尽）记同一句。

## 认证 / 登录口令

WebUI 使用单个登录口令 + HttpOnly cookie 认证。HTTP 请求与 WebSocket 升级请求的登录判定相同：Cookie 头里登录 cookie（见下文「Cookie」）的每一项都与本进程的登录口令做定时安全比较（两边先取 SHA-256 摘要再逐字节比，耗时与登录口令的内容和长度都无关），有一项相等就算已登录，没有「一次性」语义——**同一进程内任意多个用户/浏览器都可以反复用同一个登录口令登录**。`?token=` 与登录接口的比较方式相同。

### tokenMode 三种模式

| 模式 | 登录口令生命周期 | 文件 |
|---|---|---|
| `ephemeral` | 每次激活随机生成：进程重启、插件重载都换新的，旧口令与带着它的 cookie 随之失效 | 不存 `token` 文件，口令写进 `data:/webui/access.txt` 与运行文件 |
| `persist`（默认） | 首次生成后写入 `data:/webui/token`，重启沿用 | 同时写出 `data:/webui/access.txt` |
| `fixed` | 来自配置 `fixedToken`，不变；至少 32 个字符（去掉首尾空白后计），短了插件激活失败并写明原因；空则降级 persist。`fixedToken` 是密钥字段，值存进 `secrets.yaml`，WebUI 不回显；配置文件不支持环境变量插值，写 `${VAR}` 会被当作字面量 | 同上 |

storage 是必需依赖：它不在时本插件不起，提供它的插件重载时本插件跟着重起，连接断开，网页自动重连。persist 模式在监听、自动打开浏览器、写 `access.txt` 与第一个请求的认证之前读回 `data:/webui/token`，没有 `token` 文件时把这次生成的写进去。`token` 文件只在一直是 `persist` 时沿用：`ephemeral` 与 `fixed` 模式（含经「改成固定」改来的）激活时把它删掉，之后回到 `persist`（含 `fixed` 而 `fixedToken` 留空）重新生成口令，离开之前的口令与带着它的 cookie 不再能登录。删不掉（不存在的不算）时插件激活失败并写明原因，`token` 文件原样留着：这次离开没有生效，回到 `persist` 读回的仍是它，要先删掉它或修好数据目录的写权限。

`token` 与 `access.txt` 都按凭据写（存储的 `secret` 写法）：只给运行 Aalis 的系统用户读（0600），数据目录在别人也进得去的位置时同样读不到；读回的 `token` 文件按凭据重写一遍，原先权限更宽的一并收紧。

### 登录口令文件

- **URI**: `data:/webui/access.txt`
- **物理路径**：`data` 存储根对应目录下的 `webui/access.txt`，即数据目录的 `state/webui/access.txt`；启动日志 `登录口令已写入: ... （绝对路径: ...）` 直接给出
- **内容**：注释 + `URL:` + `登录口令：` + `一键登录：`（带 `?token=` 的完整 URL，口令按 URL 编码，含 `+`、`#`、`&`、`%` 的固定口令照样登录得了；`autoOpen` 打开的也是这个地址）
- **写不进去时**：启动日志写「登录口令未能写入」与两种修法：修好数据目录 `state/webui/` 的写权限后重启；或改用 `tokenMode: fixed`，在 `fixedToken` 里填一个至少 32 个字符的登录口令，用它登录。`ephemeral` 模式的登录口令只写在这个文件里，文件写不成就没有别处可查

登录口令文件、启动日志与运行文件里的地址是同一个：端口取实际监听的（`port` 配 0 时由系统挑），监听地址是通配的 `0.0.0.0` 或 `::` 时写回环地址 `127.0.0.1`，IPv6 地址带方括号。

### 运行文件

本机的客户端据它找到这个实例并通过认证。它不经存储，也不是给人看的。

- **路径**：数据目录的 `run/webui.json`（host-paths 的 `run`）。宿主不提供 host-paths 时不写
- **内容**：一行 JSON，`{"url":"http://127.0.0.1:3000/","cookie":"aalis_webui_token_3000=<TOKEN>"}`。`url` 是上面那个地址；`cookie` 是 Cookie 请求头的值，带着它的 HTTP 请求与 `/session` 的 WebSocket 升级都算已登录，cookie 名按应用名与端口（见下文「Cookie」）
- **写法**：开始监听时写，换新口令时重写；按凭据写（0600）：先写随机名的临时文件，再改名盖过去，读的一方读不到写了一半的文件；`run/` 不在时按 0700 建出
- **删除**：停机、停用或重载时，等在换的口令落定之后删掉（见下文「看口令、换新与改成固定」），之后这个实例不再写它；那时文件内容已不是这次写的（别的实例后来写了它）就留着。进程被强杀时文件会留下，客户端连不上它写的地址，按实例没在运行处理
- **写不进去时**：启动日志写一条告警，WebUI 照常运行，只是本机的客户端找不到这个实例

### 登录方式

1. **一键登录 URL**：浏览器打开 `http://host:port/?token=<TOKEN>` → 服务端校验后 `Set-Cookie` 并 302 到同一路径，只去掉 `token`，其余查询串（如日志的筛选）照留。已登录（带着有效 cookie）时不校验 URL 里的 `token`，同样 302 去掉它。302 的去处一律是本服务自己的路径：路径开头连着的斜杠与反斜杠并成一个（`//evil.example/?token=…` 跳到 `/evil.example/`），浏览器不会把它当成别的站点的地址。
2. **手动登录**：访问 `http://host:port/`，在登录页粘贴登录口令 → POST `/api/auth/login` `{ token }`，请求体至多 16 KB（登录之后每个请求都在 Cookie 头里带着登录口令，Node 的 HTTP 服务默认请求头合计不过 16 KB），超过的回 413。登录页写明登录口令在哪：数据目录的 `state/webui/access.txt`（启动日志「登录口令已写入」那行给出完整路径；日志本身不打印登录口令），用固定口令时值在数据目录的 `secrets.yaml` 里（`fixed` 模式的配置项 `fixedToken` 是密钥字段，启动后值移进 `secrets.yaml`，配置文件里是引用）。登录页不带内联脚本，脚本由不需登录的 `GET /api/auth/login.js` 给出（见下文「文档级 CSP」）。登录页的颜色取默认主题（偏中性深色与浅色，`@aalis/api-webui` 的 `DEFAULT_THEMES`）的令牌，深浅跟随系统，与前端同一套写法：不用卡片、不加阴影，圆角用小档。
3. **登出**：POST `/api/auth/logout` 清除 cookie。

### 看口令、换新与改成固定

已登录的页面可以看口令、换新或改成固定口令（前端在设置「系统」的「登录口令」），路由见下文「REST API」。口令泄露时换新。

- **看**：`GET /api/auth/token` 回此刻的口令与实际的口令模式，配置是 `fixed` 而 `fixedToken` 为空的报 `persist`。
- **换新**：`ephemeral` 与 `persist` 模式当场换成新的随机口令（24 字节）；`persist` 的先存进 `data:/webui/token`，存不进去回 500，口令不变。`fixed` 模式的口令在配置里，回 409，要换就再改一个固定口令。
- **改成固定**：请求体 `{ token }`，去掉两头的空白后至少 32 个字符，不够回 400。写进本实例的配置（`tokenMode` 为 `fixed`、`fixedToken` 为它，别的配置项照旧），经 `host-config` 的 `applyPluginConfig` 按新配置重载本插件；`fixedToken` 是密钥字段，值存进 `secrets.yaml`。宿主受理了就回执，不等重载做完；回执之前本实例换成新口令与 `fixed` 模式，它关掉之前新口令同样能用。宿主不提供 `host-config` 时回 503；被拒与落盘失败的回法与改插件配置相同（见下文「REST API」末段）。
- **一次一个**：换新与改成固定排进同一条队，上一次做完、回执写好（成没成）才开始下一次。轮到时先核发起的请求带的口令此刻还认不认：已被排在前面的换掉的回 401 `未登录`，不做；排在把此刻的口令改成固定之后的换新，口令照样认，模式已是 `fixed`，回 409。
- **换了之后**：旧口令立即失效，cookie 与 `?token=` 都只认新的。换之前已过访问闸、还在等请求体的请求，请求体解析完再过一次访问闸，带的是旧口令就回 401，不执行。开着的 WebSocket 连接全部断开（换新以 1008 `登录口令换了` 关闭，改成固定随重载以 1001 关闭），页面重连时握手回 401，查到没登录就回到登录页。换新时 `access.txt` 与运行文件改写成新口令，改成固定时由重载后的这一次激活重写。两种的回执都带上新口令的登录 cookie，发起的那个页面不用再登录。
- 停用、重载或停机时，等开始关之前已轮到的那一次落定再关，接手的实例写下的 `token` 文件、`access.txt` 与运行文件不会被它晚到的一次盖掉。开始关之后才轮到的（例如开始关之前已过访问闸、还在等请求体的）不做，回 503 `网页服务正在停下，这次没换`。

### 登录失败限速

`?token=` 与 POST `/api/auth/login` 按来源地址（TCP 连接的对端地址）记失败次数：从这个地址第一次失败算起的 10 分钟内失败满 10 次，到这 10 分钟结束前它的这两种登录一律回 429，带 `Retry-After`（秒），正确的登录口令也不收；窗口结束后自动解除，计数从零重来。登录成功时这个地址的计数清零。

- **别的网页发起的登录不比对、不计数。** 带 `Origin` 而与本服务不同源的 POST `/api/auth/login` 在入站时就回 403（与所有改状态的请求一样，见下文「主机名与来源核对」），不带 `Origin` 的（脚本、命令行）照常比对。`Sec-Fetch-Site` 为 `cross-site` 或 `same-site` 的 `?token=`，即别的网页里的链接或图片，不认 URL 里的登录口令，按没带登录口令处理：已登录的照常放行，没登录的回登录页。粘贴链接、书签与启动时自动打开的一键登录链接是 `none`，照常登录。这样同一台机器其他端口上的网页，或 owner 打开的任意网页，都无法借她的浏览器替她把来源地址锁住。DNS 重绑定的网页发来的登录在入站核对主机名时就回 421，同样不比对、不计数。
- **按 cookie 认证不计数，也不受锁定。** 已登录的页面照常使用；带着有效 cookie 打开一键登录链接（书签、地址栏历史里留着的）时，URL 里的 `token` 不比对、不计数，来源地址被锁着也照常进得去，只从地址里去掉。登录接口不看 cookie：带着有效 cookie 提交的登录照样计数、照样受锁定。按 cookie 逐个猜登录口令不现实：自动生成的登录口令是 24 字节随机数，`fixedToken` 至少 32 个字符。反过来，对 cookie 也锁定的话，共用一个来源地址（同一个反向代理）的已登录页面会被别人一起锁住。所以防猜靠登录口令的长度，限速只是登录入口的又一道关。
- **本机回环地址同样计数。** 经同一台机器上的反向代理来的请求，对端地址都是回环地址，豁免回环就等于不限速。owner 在本机输错满额，等到窗口结束即可，不会被一直锁住。
- **经反向代理时所有访问者共用代理的地址。** 本插件不读 `X-Forwarded-For`：没有反向代理时这个头由访问者任意填写，按它计数等于让人自报地址。代价是一个人连续输错，会让经同一代理登录的其他人也等到窗口结束。
- **失败计数最多记 10000 个地址。** 满了再记新地址时丢掉最早的那条，内存不随来源地址的数量增长。

### 登录身份与权限

通过登录口令登录后，请求身份被判定为 `webui:console`，它在 authority 里直接视为 **owner（最高等级）**——可以驱动 exec 等只有 owner 能用的工具、改配置、装卸插件。也就是说：

> **谁拿到这个登录口令，谁就等同于这台机器的 owner。**

而默认 `tokenMode=persist` 下登录口令长期不变、且明文写在 `data:/webui/access.txt` 里。因此把 `host` 改成 `0.0.0.0`（或经反代暴露到公网）之前：

- 确认处在可信网络，或在前面加一层独立鉴权（反代 Basic Auth / mTLS / 只对内网开放）；
- 经反向代理访问时，代理要把原始的 `Host` 转给本插件，来源按它比对，并把这个主机名加进网络服务的 `inbound.allowedHosts`（见下文「主机名与来源核对」）；
- 改用 `tokenMode=fixed` 配一个至少 32 个字符的随机登录口令，并妥善保管 `access.txt`；
- 权限语义详见 [plugin-authority](./plugin-authority.md)。

### 主机名与来源核对

每个请求先由网络服务在入站时核对主机名与来源，规则见 [network 服务的「监听 `serve`」](../services/network.md#_2-6-监听-serve)：主机名不认的回 421；改状态的请求（方法不是 GET、HEAD、OPTIONS：页面动作、配置写入、插件启停与安装、登录与注销等）与 WebSocket 的升级请求带 `Origin` 而与本服务不同源的回 403。正文是网络服务给的纯文本，不进登录的比对与计数，带着有效的 cookie 也不放行；插件前端的文件（`/frames/`，不需登录）同样经这一关。来源要核，是因为 `SameSite=Strict` 按站判、不分端口：同一主机别的端口上的网页发一个 `text/plain` 的简单 POST 或发起握手，浏览器都会带上 cookie。

### 文档级 CSP

每个响应都带文档级 CSP，前端的 HTML（首页与任意地址上的刷新）、登录页与切换恢复页都在其中：

```text
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'
```

- 脚本只许同源：本插件直出的登录页与恢复页不内联脚本，脚本分别由 `GET /api/auth/login.js`（不需登录）与 `GET /__clients.js` 给出。
- 样式放开内联：Mermaid 画图时带内联样式，画图的框架沿用这份策略（见 [plugin-webui-client](./plugin-webui-client.md) 的「Markdown」）。
- 图片只认同源、`blob:` 与 `data:`：外站图片不加载，前端把它们显示成链接。
- 不许被别的页面嵌入（`frame-ancestors 'none'`）。
- `/api/media` 另设更严的 `sandbox; default-src 'none'`；`/frames/` 下插件前端的文件另设框架 CSP，见下文「插件前端」；`/webpages/` 下网页组件的文件另设不许联网的一份，见下文「网页组件」。没写 `frame-src`，框架按 `default-src` 只到得了本服务，框架自己跳去外站也在此列。

### Cookie

- 名称：`<应用名>_webui_token_<端口>`，应用名取 host-paths 的 `name`（宿主不提供时是 `aalis`），端口是实际监听的（配成 0 时是系统挑的那个）。cookie 不分端口，名字里并进端口，同一台机器上的实例只要应用名或端口有一样不同，登录就互不顶掉。改了端口（含配成 0 时重载挑到另一个）之后，原先的 cookie 不再认，要重新登录一次
- 属性：`HttpOnly; SameSite=Strict; Path=/; Max-Age=30d`
- 同名的几项都比：同一主机别的端口上的网页能用脚本种下同名而路径更长的 cookie（cookie 不分端口，`HttpOnly` 只挡同名同路径的覆盖），浏览器把路径长的排在前面。请求头里这个名字有几项时逐项比，有一项是当前登录口令就算已登录，解不开的那项跳过：种下的那一项挡不住带着登录 cookie 的请求。
- 跨站的请求不认：`Sec-Fetch-Site` 为 `cross-site` 的请求与 WebSocket 升级带着它也按没登录处理（回 401）。`SameSite=Strict` 本就不让它随跨站请求发出，WebKit 上插件前端的框架（不透明来源）发往宿主的请求却照样带着；`same-site`、`same-origin`、`none` 与不带这个头的照常认。
- tokenMode=ephemeral 时每次激活换新口令（进程重启、插件重载都算），原先的 cookie 随之失效。

### 自动打开浏览器

`autoOpen=true` 时在监听成功后经 process 服务以 detached、`stdio:'ignore'` 方式启动系统默认浏览器（macOS `open`、Windows `cmd /c start ""`、其它平台 `xdg-open`），参数为带登录口令的访问 URL，随后 `unref()`；process 服务缺失或启动失败时静默忽略。

每次应用启动都打开一次，包括 persist 读回已有登录口令和 fixed 使用配置里登录口令的情况。同一应用内插件重载沿用登录口令时不重复打开；ephemeral 每次激活生成新登录口令，旧页面失效，因此重载也会打开。persist 写入登录口令失败、下次激活重新生成时同样再次打开。去重按 App 身份独立记录。`autoOpen=false` 时全部不打开。

## REST API

除 `/api/auth/login`、`/api/auth/status`、`/api/auth/logout` 与登录页的脚本 `/api/auth/login.js` 外，所有 `/api/*` 都需登录（cookie），未登录返回 401，不读请求体；未命中的 `/api/*` 路径返回 404 JSON（不落到 SPA 后备路由）。改状态的请求另校验来源，见上文。失败一律回 4xx 或 5xx 与 `{ error, issues?, applied? }`（入站核对回的 421、403 除外，那两种是纯文本；带 `?token=` 的 GET 走一键登录，口令不对或来源地址被锁时回登录页，即 HTML 的 401、429）；请求体不是 JSON、路径参数解不开与处理函数出错也是，回应不带堆栈，原因记在日志里。

每条路由的请求与返回的类型见 [api-webui](../api/api-webui.md) 的「管理面 REST」。本插件的路由一律经 `route()`（`src/route.ts`）按那张路由表登记，回 JSON 的处理函数只能回表里的回应或失败，编译期就核；都经 `route()` 登记由 `test/architecture/webui-routes.test.ts` 守住；`test/plugins/webui-rest-contract.test.ts` 启动时记下 express 上实际登记的路由与表逐条对上，并核各路由实际的回应与类型对得上。下表写各路由的行为。

| 端点 | 方法 | 说明 |
|---|---|---|
| `/api/auth/login`、`/api/auth/logout`、`/api/auth/status`、`/api/auth/login.js` | POST、POST、GET、GET | 登录换 cookie / 登出 / 登录状态 / 登录页的脚本 |
| `/api/auth/token`、`/api/auth/token/regenerate`、`/api/auth/token/fixed` | GET、POST、POST | 看口令 / 换新 / 改成固定，见上文「看口令、换新与改成固定」 |
| `/api/plugins` | GET | 插件列表（含状态、配置、Schema、错误信息）。每项另给插件声明的 `subsystem`（没声明的不给，分组与组名由界面按 api-webui 的 `DEFAULT_SUBSYSTEM_METADATA` 定）、已装的包的 `version`（本地查不到的不给）、包清单声明要提供的服务 `declaredProvides`（读不到包清单时不给：宿主没有插件来源，或它不是经插件来源加载的）与此刻在提供的服务 `providing`（服务名 → 它在服务登记里的条数；只数在运行、在激活的实例，与判缺同一条，被拿下之后、条目撤回之前为空）、未启动的原因 `lacking`、`waiting`、`unconfigured` 与配置里不合法的值 `invalid`（见下文「需要处理」），正在关的（`deactivating`）另给它在等的别的插件的实例 id `waitingFor`（core 插件状态的同名字段，不在等别的插件时为空数组），提供这个界面的实例（本插件）带 `self: true`；配置取配置文档里的形态：宿主提供密钥存储、插件经插件来源登记时，`secret` 字段上是引用 `{ $secret: '<键>' }`，不回原值；自组装宿主没有密钥存储，或绕过插件来源直接登记插件时，文档里还是明文，接口原样返回（表单只遮蔽显示）。顶层另给 `secretRefCounts`（键 → 配置文档里引用它的处数），表单据此提示替换会影响几处；`leftovers` 是配置文档里没有装载的插件留下的段（实例与它的模块都没登记，插件来源也没说这个包装着却加载失败；装着却加载失败的段等包修好还用得上，不列），每项 `{ instanceId, config }`，`config` 同样是文档形态；`unreferencedSecrets` 是密钥存储里没被任何配置段引用的键（只有键名，留下的段引用的照算被引用）。宿主不提供 `host-config` 时给运行态配置并去掉 `secret` 字段 |
| `/api/plugins/:name/config` | PUT | 改单个插件的配置（要读配置，取 `GET /api/plugins` 里那一项的 `config`）。体为 `{ config }`，经 `host-config` 的 `applyPluginConfig` 热重载该插件、写回配置文档并落盘。`secret` 字段上原样回传引用表示保持原值，写新值表示替换：新值存进宿主的密钥存储（Node 宿主是 `secrets.yaml`），配置文档里只留引用（写入规则见 [宿主配置文档契约](../core/host-config.md#改插件配置)）。提交里新引入的悬空引用（键在密钥存储里没有值，也不是这次写入的）返回 400，运行态与文档都不动。PUT 是部分更新：提交的顶层键整键替换原值（分组、数组整块替换），没提交的保持原值，值为 `null` 的顶层键是清空。补默认值与裁剪由宿主按它的配置政策做（`applyPluginConfig`）：按 schema 默认值深合并补齐缺的键，清空的键有默认值时原地回到默认值（`secret` 字段的默认值不写进文档，清空后由插件解析时补上），必填的 `string`、`textarea` 是密钥或没有默认值时回到空串占位；插件有 `configSchema`、且宿主裁剪（Node 宿主缺省裁剪，`start({ configSync: { trimUnknownFields: false } })` 保留）时裁掉未声明的字段，宿主保留未知字段时不附下述点名：本次提交里的在响应 `ignored` 里点名；配置文档里原有、本次没有提交的随写回从配置文件删除，在响应 `removed` 里点名；两者都附在 `message` 末尾。插件运行中、且解析出的配置与运行态相同时，不重载插件，仍把配置文档写回文件（此前保存写文件失败时，原样重试即可补写）；配置文档也没有变化时回复「配置无改动，已写回配置文件」。重载受理了就写回配置文档并落盘，不等重载做完，回执见下文；按新配置重新激活失败、插件转为 `error` 态的，配置同样已写回，仍返回 200 与 `{ ok: true }`：这个接口回 2xx 即表示配置已写进配置文件，WebUI 据此收起表单、刷新状态，非 2xx 时表单留着供改正。插件处于停用态时照样换上新配置并写回，插件保持停用，启用时按新配置激活，回执说明这一点。插件不存在时返回 404（没登记的实例不在这里新建，新建走 `POST /api/plugins/:name/instances`）；插件还在但停机中或正在卸载、拒绝了这次更新时返回 409，配置文件不变 |
| `/api/plugins/:name/enable`、`/api/plugins/:name/disable` | POST | 热启用 / 热停用，内核受理即写回 `disabledPlugins`，不等初始化或清理做完，见下文。本插件拒绝停用自己，返回 409，见下文「界面自我保护」。插件不存在时返回 404；停机中、插件正在卸载或后缀实例已移除配置段等候卸载时返回 409，配置文件不变 |
| `/api/plugins/:name/reload` | POST | 重载：关掉当前激活、关完按原配置重新激活（core 的 `reload`），不写配置文件；失败的插件重载即重试。`reload` 返回时这一次激活的结局已定，按实例状态写回执：重新激活失败、转为 `error` 态时仍返回 200，`message` 说明原因。已停用的插件返回 409（启用后才能重载）；插件不存在返回 404；停机中或正在卸载返回 409 |
| `/api/plugins/scan` | POST | 经宿主的 `plugin-source` 服务重新扫描插件源（范围由宿主的加载器决定），加载新发现且尚未注册的插件，手动放进插件目录的包靠它加载（界面在插件区左栏头部的「重新扫描插件目录」）；宿主未提供插件来源时返回 503 |
| `/api/plugins/:name/instances`、`/api/plugins/:instanceId/instance` | POST、DELETE | 多实例插件的创建 / 移除。创建的请求体为 `{ suffix, config? }`，`config` 与 PUT 插件配置同一套处理：由宿主按 schema 默认值深合并、按它的裁剪政策裁掉未声明的字段（在响应 `ignored` 里点名，附在 `message` 末尾）；有类型不符的值时不创建，返回 400。创建同样经 `applyPluginConfig`：`secret` 字段上的值拆进密钥存储、写进配置文档，再登记，受理了就落盘，不等实例初始化做完，回执见下文。停机进行中创建会被拒绝登记，返回 409，配置文档与密钥都与创建之前相同；激活失败、实例转为 `error` 态的，实例与配置同样保留在配置文件里，仍返回 200 与 `{ ok: true, instanceId }`：创建回 2xx 即表示实例已登记、配置已写进配置文件，WebUI 据此收起建实例表单、刷新列表；落盘失败的回执带 `applied: true`（见下文），实例同样已在运行态登记，表单也收起；其余非 2xx 时表单留着；配置文件的 `disabledPlugins` 里已有该实例（手改配置文件留下）时以停用态登记，回执说明这一点。已登记的后缀实例没有配置段时，服务端按等待卸载处理，拒绝再次删除并返回 409。移除时先从配置文件删掉该实例的配置段与停用标记（同名重建以启用态登记；不再被任何配置引用的密钥随这次保存从 `secrets.yaml` 删除），落盘成功后再发起卸载，不等实例关完就返回 200：已关完的写「已删除」，还在关的注明正在卸载，关完之后从插件列表消失；停机进行中删除时内核不受理卸载，配置段照样删掉，返回 200，`message` 注明停机中、未卸载运行中的实例 |
| `/api/plugins/:instanceId/leftover`、`/api/secrets/:key` | DELETE | 删掉没有装载的插件留下的段 / 密钥存储里没人引用的键。删段只收 `leftovers` 里的一项，连同它的停用标记（同名插件装回来时以启用态登记）从配置文档去掉再落盘，落盘之后只有它引用、别处没再引用的密钥随之删掉；落盘失败时段与停用标记放回文档，被拒回 409、写盘失败回 500。删密钥只收 `unreferencedSecrets` 里的键，宿主在落盘之后删；落盘失败同样回 409 或 500；配置写成了、密钥存储没写成（保存照常成功，键还列在 `unreferencedSecrets` 里）时回 500。没删成的可以再删一次。不收的一律 400，什么都不动 |
| `/api/pages`、`/api/session-pages` | GET | 登记着的页面（声明式页面的声明去掉函数，插件前端页面只有框架地址、申请的能力与 actions；都带上实例与位置）/ 这个会话（`?sessionId=`）适用的会话面板页面。见下文「声明式页面」「插件前端」 |
| `/api/pages/:instance/:pageKey/texts` | GET | 这一页所属插件的字典（服务进程目录里 ns 为插件名的条目）与语言包按全局层的语言链给它补的译文，原样交出、不渲染；插件前端的宿主随 `init` 交给框架。页面不在回 404 |
| `/api/pages/:instance/:pageKey/data/:componentId`、`/api/pages/:instance/:pageKey/actions/:action` | GET、POST | 页面组件或插件前端数据源的数据 / 页面动作，经服务端闸门调用，见下文「声明式页面」「插件前端」 |
| `/api/pages/:instance/:pageKey/webpages/:componentId`、`/api/webpages/:token` | POST、DELETE | 点开一个网页组件，发一个随机地址 / 关掉它，见下文「网页组件」 |
| `/api/page-file` | GET | 页面单元格里的文件按句柄下载（`?handle=<文件单元格的 handle>`），句柄由本插件签发；下发方式与错误同 `/api/session-file` |
| `/api/layout` | GET、POST | owner 的布局记录（图标栏上固定的页面、会话面板的标签）/ 按一个操作改它，见下文「布局记录」 |
| `/api/attention` | GET | 「需要处理」：`{ items: AttentionItem[] }`，插件故障（失败、缺服务与配置里有不合法的值的实例，只在等别的插件启动的不算）在前，其后是插件的提示，每项计 1。见下文「需要处理」 |
| `/api/config` | GET / PUT | 宿主配置：GET 回 `{ config, schema, restartKeys, dataDir? }`：`config` 是配置文档里写了的核心键（`CORE_CONFIG_SCHEMA` 的键，不带插件配置等其余部分），`schema` 是 `CORE_CONFIG_SCHEMA`，`restartKeys` 是要重启才生效的键（取自 `@aalis/core` 的 `CORE_RESTART_KEYS`，现在是 `logLevel`），`dataDir` 是宿主路径的数据目录（宿主不提供路径时没有）；有保存还没落定时等它落定再答。PUT 的请求体必须是只包含核心键的键值对象。请求体不是对象或包含别的顶层键（插件配置、停用名单等各有自己的路由）时回 400，不写入，遇到多余的键还会列出键名。文档里没写的核心键按 schema 默认值比较（回传的默认值不算改动、不写进文件）；提交 `null` 删除文档里已有的键，即使值等于默认值也算改动。服务端按请求顺序修改并保存，前一次保存成功或回滚完成后才处理下一次。PUT 只保存、不重启，回执 `restartNeeded` 写明改了的键里有没有要重启的（界面据此出「重启以生效」）；落盘被拒回 409、写入失败回 500，两种都撤回文档里的改动 |
| `/api/restart` | POST | 重启应用（经 `host-restart` 服务）：发起之后回复，停机是异步的；宿主不提供重启或应用已开始停机时回 500，写明改动在下次启动时生效，并记一条错误日志 |
| `/api/services`、`/api/services/:name/prefer` | GET、POST / DELETE | 服务列表 / 设置或清除全局偏好的提供者（持久化到 `servicePreferences`）。POST 的 `contextId` 必须是去掉首尾空白后非空的字符串，否则回 400 |
| `/api/plugins/:instanceId/services/:name/prefer` | POST / DELETE | 设置或清除这个插件实例的本插件偏好（只对它生效，持久化到 `pluginServicePreferences`）；体与校验同全局偏好的那两条，插件实例不在时 POST 回 404。插件列表每项的 `servicePreferences` 是它声明的服务里设了的本插件偏好，`serviceSelections` 是这些服务此刻各落到的那一家与依据（`services.inspect(name, { for })` 选中的那一条） |
| `/api/themes` | GET | 插件经贡献点 `webui:theme` 提供的主题（[api-webui](../api/api-webui.md) 的「主题」一节）：`{ themes: [{ id, instance, theme }] }`，`id` 是贡献点的全局键，`theme` 是过了 `parseTheme` 的主题（缺的令牌按同种类的偏中性补齐）。不合格式的不列出，每份记一条告警；插件停用时它的贡献随之撤回，界面收到 `plugins.changed` 后重取。贡献点服务不在时为空 |
| `/api/platforms` | GET | 平台连接状态。`webui` 平台的连接数是打开着的 `/session` 连接数 |
| `/api/models/:service` | GET | 按服务取可选项：`llm` 回 `{ providers }`，每项是一个模型（`model`、显示名 `provider`、`contextId`、`capabilities`），`contextId` 是提供它的插件实例 id（`llm-ref` 的取值 `{ provider, model }` 认的就是它）；`llm-thinking` 是深度思考的档位，按查询参数 `dependency`（条目 id `<提供者实例 id>/<模型 id>`，没带时没有可选项，不替调用方挑模型）取那个模型声明的档位，回 `{ models, details: [{ value, label, default? }], labels }`，默认档带 `default: true`（会话没设这一项时界面据它写生效的档位，名字后的「（默认）」由界面加），`labels` 是全部模型声明过的档位 id → 名字（同一个 id 取提供者列表里排在前面的那一家的，换了模型以后存着的档位不在可选项里，界面按它写名字），模型不能调时 `models` 与 `details` 为空，`dependency` 写法不对时回 400；工具分组（`toolGroups`）回 `{ models, details }`：已登记的分组与工具上出现过的分组的并集，`'*'` 在最前、标 `all`、说明写「包括以后新装插件的分组」，有工具的分组带组内工具的名字（`members`，按名字排）；其余服务合并各提供者的 `listModels()`，回 `{ models }`；某个提供者取不到时跳过它、记一条 warn 写明是哪个提供者与原因 |
| `/api/llm-providers/:contextId/refresh` | POST | 触发该 provider 重新探测模型列表（仅对支持运行时刷新的 provider 有效）。`:contextId` 是提供者的插件实例 id，与 `/api/models/llm` 给的 `contextId` 相同。名下的模型都不提供运行时刷新（如关闭了 `discoverModels`）、或名下没有已注册的模型时返回 404，分别说明 |
| `/api/marketplace/versions` | GET | 按 `name` 查询安装源版本表里这一档收的版本及本地已装版本：查询参数 `channel` 是市场的渠道，取值、缺省与各档收哪些版本同下面市场搜索的 `channel`。每一版带成熟度 `maturity`：`stable`、`rc`、`beta` 或 `alpha`，按版本号后的首个预发布标记分，认不出的是 `other`（只有 `stable` 档在 `latest` 指着它时列出）。另带发布日期（源上有记录时）、npm 依赖范围与服务声明。源上没有这个包时回 404，查不到安装源、安装源回错误码或连不上时回 503，都写明原因。 |
| `/api/marketplace/readme` | GET | 按 `name` 取包里带的 README，回 `{ markdown?, truncated? }`，包里没有时两样都没有。只认包根目录里名为 `README.md`、`README.markdown` 或 `README` 的普通文件（不分大小写，几个都有时按这个次序取一个）。不带 `version`，或 `version` 就是本机装着的那一版时，读本机包目录里的，不联网；安装目录里没有这个包又不带 `version` 时回 404：数据目录里她写的插件就是这样，README 要到它自己的文件夹里看。别的 `version` 从安装源的版本表取压缩包地址，边下载边解压，读到 README 就断开，不落盘、不缓存；源上没有这个包或这一版时回 404，安装源查不了，压缩包取不到、没有在时限内下载完、下载中断、已损坏或太大时回 503，都写明原因。压缩包与安装源同源时经网络服务的 `fetchFixed` 取，别的地址按不可信的网址经 `fetchUntrusted` 取，连同查版本表各有 8 秒时限，客户端断开时随之中止。下载超过 32 MiB 或解压超过 128 MiB 时放弃，这之前已经读到 `README.markdown` 或 `README` 的给这一份。README 超过 256 KiB 时只回开头的整行，`truncated` 为 `true` |
| `/api/marketplace`、`/api/marketplace/depgraph` | GET | 市场搜索 / 依赖图。市场搜索的查询参数：`q` 搜索词；`channel` 渠道，`stable`（默认，缺省：`latest` 标签指的那一版，带不带预发布号都算；收正式版与这一版）、`beta`（收正式版与 rc、beta 版）或 `prerelease`（再收 alpha 版），别的值按 `stable`。预发布版归哪一档只看版本号后的首个预发布标记（不分大小写），认不出的不进 `beta` 与 `prerelease`，例如 `2.0.0-next.1-beta.2` 的首个标记是 `next`；`kind` 类型，`all`（缺省）、`plugin`、`interface`、`api`、`schema`、`util` 或 `system`（系统组件，插件与客户端以外的）；`status` 安装状态，`all`（缺省）、`installed` 或 `available`（没装的）；`publisher=all|official|third-party` 按 npm 作用域筛选，`@aalis/` 归为官方；`page` 页码，给了按每页 10 条分页，不给交回全部，回执都带 `total`、`page` 与 `pageSize`；`fresh=1` 不用缓存，重新检索类型目录、重取各包选出的那一版的清单。来源、类型和安装状态在分页前生效。`kind` 是 `all` 或 `system` 时，安装集里装着、检索源上没有的系统组件（内核、工具链、契约、规范与工具库）接在检索结果后面一并列出，内核与工具链在前，同样筛选、搜索与分页；`category` 是 `core`（内核）与 `runtime`（工具链）的只有本地装着的：检索源上谁都能写这两个关键词，照本地清单的认。服务端逐条检查检索结果，跳过格式错误的条目，每条记一次告警。部分关键词索引读取失败时结果带警告。检索走 `marketplaceRegistry`，结果再按搜索词在包名、显示名、描述、发布者、关键词与提供的服务上过滤（不区分大小写，空格分隔的每个词都要命中）。类型目录与版本清单各缓存 60 秒。打开插件列表只查插件目录，翻页与搜索复用该目录。手动刷新会重新检索；收到 429 后遵守 `Retry-After`（未提供有效值时等 30 秒）。有上次成功的目录时返回快照并提示可能过期，本次运行尚无可用目录时显示本地已装的包，响应带 `warning`，这时只有内核与工具链仍向安装源查最新版、照常能更新。卡片上的版本（`version`，安装源上按渠道选出的那一版）、`updatable` 与没装的包提供的服务（`provides`）、依赖图里未安装包的依赖与服务，都按包名向安装实际使用的源（`package-manager` 报告的 npm registry）查：默认渠道每包取 `/{包}/latest`，回 404（源上没有这个标签）或它的版本号不是精确版本号时再取整份 packument，照同一判据选（没有 `latest` 时取最高的正式版）；`beta` 与 `prerelease` 渠道取整份 packument、选渠道收的版本里最高的；依赖图另收 `version`：给了按安装源上那一版的依赖与服务（已装的包也是），不给时未安装的包按 `latest` 标签的那一版。依赖图合并普通、同伴与可选依赖，给两份名单：它依赖的、本机还没有的 `@aalis/` 包（`missing`），与依赖它的已装包（`dependents`），都沿依赖找下去，本机没有的包不再往下找。扫描目录里的包、从安装集逐级向上在 `node_modules` 中找到并读出清单的包都算已装，不限作用域。`package-manager` 缺席时退回检索源；安装源查不到时不给最新版与可更新，响应带 `warning` 说明原因。已装的包提供的服务取本地 package.json 的 `aalis.service.provides`，与卡片上的本地版本对得上。卡片的显示名（`displayName`）取 package.json 顶层的 `displayName`，同样是已装的取本地这份、没装的取卡片上 `version` 那一版。到检索源与安装源的请求经网络服务的 `fetchFixed`、按本实例的出口走，各有 8 秒时限，客户端断开（换页、刷新）时随之中止 |
| `/api/marketplace/install`、`/api/marketplace/uninstall` | POST | 体为 `{ name }`，卸载另收 `removeConfig`（布尔值，不给为 `false`，别的类型回 400）；需 `package-manager` 服务（缺失时 503）。安装另收 `version` 与 `channel`：带 `version` 时装这一版，`channel`（`stable`、`beta` 或 `prerelease`）必填，包名、版本号或渠道不合法回 400 并写明是哪一项；装之前向安装源核对，这一版在源上不存在、不属于所选渠道，或不比已装的版本新时回 409，不装；安装源查不了（查不到安装源、非 2xx、连不上、版本表或所选版本的清单格式错误）时回 502「无法查询 <包名> 的可用版本」，不装。安装后热加载，卸载后热卸载（发起卸下各实例，不等它们关完就整理配置并回执）；卸载默认留着配置段与密钥，`removeConfig` 为 `true` 时一并删掉配置段与只有它用的密钥，停用标记都清掉；插件装上但激活失败、转为 `error` 态时仍返回 `{ ok: true }`，`message` 说明激活失败及原因；还在激活、或在等 required 依赖时同样返回 `{ ok: true }`，`message` 说明尚未激活；处于停用状态、或包管理正在停用而没等到它加载时也返回 `{ ok: true }`，`message` 各自说明。装卸只接受插件与客户端包；若有其它插件依赖该包正在提供的服务，且没有别的插件正在提供该服务，卸载被拒绝（该包自己激活失败、待配置或已停用时没在提供，卸掉它断不了谁，不拦）；正在提供这个界面（WebUI 服务端、前端、包管理）的包也不能卸。这些拒绝来自 `package-manager` 服务层，以 HTTP 200 返回 `{ ok: false, message }`。装上的是插件且已登记时，回执另带 `plugin`（它的主实例 id），界面据此打开它的详情 |
| `/api/marketplace/updates` | GET | 按 `channel` 预览根项目已直接安装、可由包管理器独立升级的市场包与系统组件。返回 `targets: [{name, from, version, category}]`，按包名排序。`category` 是类别，与市场列表上的一致。已是最新版或仅在其他渠道有版本的包跳过，安装集或版本源读取失败时报错。 |
| `/api/marketplace/update` | POST | 体为 `{ targets: [{ name, version }], channel? }`，整批更新，回执的 `restarting` 指明进程是否重启（原地换上新代码的不重启，见 api-package-manager 的 `update`）；需 `package-manager` 服务（缺失时 503）。给了 `channel`（`stable`、`beta` 或 `prerelease`，别的值回 400）时，更新之前向安装源核对每个目标，有一个版本已不在源上或不属于这个渠道就回 409，有一个的包信息取不到（查不到安装源、包名不合法、非 2xx、连不上、版本表或所选版本的清单格式错误）就回 502「无法查询 <包名> 的可用版本」，整批都不更新 |
| `/api/logs/tail`、`/api/logs/range` | GET | 日志的历史，经宿主的 `host-logs`（[宿主日志契约](../core/host-logs.md)）读：最后 N 条（`?limit=`，默认 200，上限 5000）/ 往前翻（`?before=<seq>&limit=`，seq 小于 before 的最后 N 条）。两条都收筛选 `level`、`plugin`、`text`（api-webui 的 `LogFilter`，见下文「日志的筛选」），回的是符合筛选的最后 N 条；筛选写法不对（级别不是四种之一、同一项给了几次）回 400；宿主不提供 `host-logs` 时回 503。Node 宿主从 `logs/latest.log` 末尾往前最多扫 16 MiB，更早的去看文件本体。实时日志在 `/admin` 上订阅 |
| `/api/proxy/image` | GET | 图片代理，只答应前端代码发的请求：要带请求头 `x-aalis-image-proxy`（值不限），不带的回 403，写在内容里的图片地址、样式与同一台机器别的端口上的网页都带不上。网址经网络服务的 `fetchUntrusted` 取，目标按网络服务的出口策略判、跳转逐跳重判、按本实例的出口走，被拒或连不上时回 502。先读够文件头按内容认图，放行与 `/api/media` 同一份图片格式（PNG、JPEG、GIF、WebP），类型取判定结果，不看上游的 Content-Type；SVG 与不是图片的回 415。到上游连接加读完共 15 秒时限；客户端断开时连上游、读文件头与转发都随之中止，不记告警 |
| `/api/media` | GET | 聊天里的图片、视频、音频按存储地址取（`?uri=attachments:/<会话目录>/x.<内容哈希>.png` 这类）：按文件头判定类型，只提供 PNG、JPEG、GIF、WebP、MP4、WebM 与 MP3、WAV、OGG、M4A，其余（含 HTML、SVG、JSON）回 415；响应带 `nosniff` 与 `sandbox` CSP。文件不存在回 404；其余读不出的（含存储拒绝的越界路径）回 500 并记告警。客户端把消息与会话历史里的存储地址换成这条路由 |
| `/api/session-file` | GET | 会话条目里的文件按句柄下载（`?sessionId=<会话>&handle=<附件的 src>`）。句柄由会话服务签发，先经 `sessionProtocol.resolveFile` 核验，再按核验出的存储地址读出，一律以 `application/octet-stream`、`Content-Disposition: attachment`（文件名取句柄里的名字，`filename*` 按 RFC 8187 编码，另带 ASCII 的 `filename` 退路）与 `nosniff` 下发。句柄核验不过（伪造、改动过、别的会话的、会话服务重启之前签发的，或会话服务不在）回 403，文件已不在回 404，其余读不出的回 500 并记告警。这条路由不接受存储地址，哪些文件不签发见 [plugin-session-server](./plugin-session-server.md#文件句柄) |

`/frames/:token/*` 与 `/frames/_base/*`（GET、HEAD）托管插件前端的文件与宿主给框架的公用文件，不要登录，见下文「插件前端」。`/webpages/:token/*`（GET、HEAD）托管点开的网页组件的文件，不要登录，见下文「网页组件」。

core 的插件管理动作与 `services.use.prefer` 只改运行态；启停、删除实例与服务偏好要跨重启保留，由对应路由另经 `host-config` 写配置文档并落盘；改插件配置与新建实例经 `host-config` 的 `applyPluginConfig`，运行态、文档、密钥与落盘一步完成。宿主未提供 `host-config` 时，读写配置文档的路由（`/api/config`、`PUT /api/plugins/:name/config`、启停、实例增删）与服务偏好的设置 / 清除路由返回 503。运行态已改、随后落盘被拒（如配置文件有尚未生效的外部修改）时，启停、改插件配置、新建实例与服务偏好路由返回 409 与 `{ error, applied: true }`：改动已在运行态生效，但没有写入配置文件。修好被拒写的文件后，插件配置随热重载回到文件里的值，新建而未写入文件的实例随热重载卸载；服务偏好随热重载按文件核对，启停在重启时以文件为准。修好文件的方式不限，原样改回也会触发这次核对。落盘因其它原因失败（如没有写权限、磁盘写满）时，这些路由返回 500 与 `{ error, applied: true }`：文件没有变化，也不会触发重载，改动保留在配置文档里，下一次保存成功时一并写入。这两种情形下，插件在动作之后没有进入预期状态（激活失败、在等依赖或保持停用）时，`error` 开头先说明这一点。删除实例先落盘、后卸载：后缀实例由配置段定义，热重载也按文件登记，先卸载后落盘时卸载途中的热重载会按仍带配置段的文件把实例重新登记。落盘被拒返回 409、其它失败返回 500，实例不删除，文档里的配置段与停用标记还原。全局配置（`PUT /api/config`）落盘失败时撤回文档里的改动，被拒返回 409、其它失败返回 500：撤回后 `logLevel` 回到修改前。删除实例、删留下的段与全局配置落盘失败时，放回的是改动之前记下的值（删除时保存期间配置段又被写进来的，留着新写的段）：落盘的那一小段时间里别处改了同一实例的启停或同一个全局字段（网页上点启停、手改配置文件后的热重载、卸载插件包时清理它的配置），放回会把那次改动盖掉，配置文档与运行态对不上，下一次保存把放回的值写进文件；碰上时按想要的状态再改一次即可。

**界面自我保护**：本插件经自己的接口停用自己就回不来了，所以停用自己返回 409，插件列表给它标 `self: true`，界面上停用与卸载不可点并写明原因；卸载由 `package-manager` 拒绝（它不卸正在提供这个界面的包）。重载与改配置会重建本插件，照常受理；会让它无法启动的端口（不是 0–65535 的整数）与监听地址（空白）在配置的 schema 里就是无效值，保存时回 400、不重建。只保护本插件自身，不按依赖闭包推导：停掉会话服务、记忆后端这类插件后，插件区仍能把它们重新启用。

重载在管理动作返回之后按实例状态写回执：重载等这个实例这一次激活的结局定下才返回，required 依赖没满足的当场返回、留在 pending。激活失败按失败说明认，不看状态：失败的结局定下时它可能还没关完、显示 `deactivating`，关完才是 `error`。插件的 `apply` 不返回时这次请求一直等着，直到它被拿下（停用、卸载、重启、停机、失去 required 服务或它所靠的提供者初始化失败）；重载要等旧实例的拆卸返回，清理不返回时这次请求同样一直等着；required 依赖没满足的写「尚未激活：」加缺什么、在等谁（api-doctor 的 `describeUnmet`，例如「尚未激活：缺少服务 llm（模型插件 失败：缺少配置项 apiKey…）」「尚未激活：等待 <实例> 启动」）；这几种都返回 200。

改插件配置与新建实例不等重载或登记做完：宿主受理了就写配置文档并落盘，回执按落盘完成那一刻的实例状态写。已经激活失败的说明失败及原因（同样按失败说明认），还在关或还在初始化的写「尚未激活，结果以插件列表为准」，在等 required 依赖的写缺什么、在等谁，同上；插件的 `apply` 或清理不返回时请求照样回执。之后的结果看插件列表。

启用与停用不等动作做完：内核受理与否在调用当场定下，被拒的当场返回 `false`，按上表回 404 或 409，配置文件不变；受理了的当场写回 `disabledPlugins` 并落盘再回执，回执按受理那一刻的实例状态写。启用时已在运行的写「已启用」，其余写「正在启用」，在等 required 依赖的另说明缺什么、在等谁；停用时没有激活要关的（已停用，或还没起来）写「已停用」，其余写「正在停用」。初始化与清理的结果（含激活失败及原因）看插件列表，它照状态推送更新。插件的 `apply` 或清理不返回时请求照样回执，强制退出后重启按记下的启停登记。市场安装由 `package-manager` 按它自己的口径回执。

## WebSocket

WebSocket 与 HTTP 同端口，两个端点：`/session` 是会话协议，`/admin` 是管理面推送。升级请求先由网络服务核对主机名与来源（不过的回 421、403），再认证，最后认路径，两个端点都一样：

- **来源**：跨源的握手由网络服务拦下，见上文「主机名与来源核对」；不带 `Origin` 的是脚本、命令行等浏览器之外的客户端，只按登录口令认证。没有额外放行来源的配置项：WebUI 的页面由本服务提供，或经转发原始 `Host` 的代理访问（前端开发时的开发服务器代理也是这样），握手都是同源的。
- **认证**：与 HTTP 相同（cookie 里的登录口令），没登录或登录口令不对回 401。认证过的连接身份一律是 owner 的控制台身份 `webui:console`（见上文「登录身份与权限」）。
- **路径**：只认这两个路径（可以带查询串），其他路径回 404。

每条连接都有心跳：每 30 秒 ping 一次，30 到 60 秒内没回 pong 的半开连接被踢掉。插件卸载时各端点的连接以 1001「webui 正在卸载」关闭，换新口令时以 1008「登录口令换了」关闭。

### `/session`：会话协议

协议本身（帧、握手、方法、推送、错误码、条目种类）见 [api-session-protocol](../api/api-session-protocol.md)，实现见 [plugin-session-server](./plugin-session-server.md)。本插件只做传输：

- 一条连接接到会话服务的一次 `sessionProtocol.connect`。对端身份取自认证，即 `{ platform: 'webui', userId: 'console' }`。
- 本插件启动时经 `approvals.use.registerSurface('webui')` 登记 `webui` 审批面（见 [api-approval](../api/api-approval.md)），每条连接的对端都带着这个登记句柄：连接上的在场上报与审批应答记在 `webui` 与本插件实例名下，连接自己报不了别的面。握手结果里的审批面是登记名 `webui`。审批服务晚于本插件上线也不用重启本插件。
- 每个文本帧是一个 JSON-RPC 帧，原文转交会话服务；服务端发出的帧原样发回。连接关闭时撤掉会话服务那头的连接。
- 会话服务在每条连接到达时现取，会话服务晚于本插件上线、停用后重新启用，都不用重启本插件。
- 条目里图片、音频、视频的 `src` 是存储地址或网址，经 `/api/media` 取；其他文件的 `src` 是会话服务签发的句柄，经 `/api/session-file` 下载（见上文 REST API）。

关闭码：

| 码 | 原因 | 客户端怎么办 |
|---|---|---|
| 1000 | 会话服务断开这条连接，原因由它给出：握手时协议版本不兼容（之前已回 `unsupported` 错误帧），或「会话服务已停止」（停用、重载） | 版本不兼容时不重连；其余稍后重连，接到新的提供者 |
| 1001 | `webui 正在卸载` | 稍后重连 |
| 1008 | `登录口令换了`：换新口令之后断开各处的连接 | 重连；握手回 401 时查登录状态，没登录就回到登录页 |
| 4013 | `会话服务不在`：会话服务没装、停用或没激活成功。用 4000–4999 段的应用关闭码，不用标准的 1013：WebKit 把 1012–1014 报成 1005 | 稍后重连 |

关闭帧的原因最多 123 字节，会话服务给的原因更长时按整字截短（例如握手时客户端报的版本号很长）。帧本身不合规时按 WebSocket 标准的关闭码关闭，例如文本帧里不是合法的 UTF-8 为 1007。

浏览器里的客户端：

```ts
import { SESSION_PROTOCOL_VERSION } from '@aalis/api-session-protocol';

const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/session`); // 同源，cookie 自动带上
socket.onopen = () =>
  socket.send(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: SESSION_PROTOCOL_VERSION, client: { name: 'my-client', version: '0.1.0' } },
  }));
socket.onmessage = event => {
  const frame = JSON.parse(event.data); // 带 id 的是回应，不带 id 的是推送
};
```

### `/admin`：管理面推送

事件与消息的类型、前端怎么处理见 [api-webui](../api/api-webui.md) 的「管理面推送」一节。本插件的推送来源：

| 事件 | 来源 | 推给谁 |
|---|---|---|
| `log` | `host-logs` 送来的每条新日志（本插件激活时订阅，随激活撤回；Node 宿主送的与写进 `logs/latest.log` 的是同一份） | 发过 `log.subscribe`、还没退订的连接，只推符合它订阅时的筛选的 |
| `plugins.changed` | 插件状态可能变了时（`plugins.watch`）；宿主配置文档变了时（`hostConfig.watch`）；页面登记表的每次登记与撤回。合并推：最后一次之后静 50 毫秒推一条，一直静不下来时从压着的第一次起最多 500 毫秒推一条；关闭时压着的不推 | 全部 `/admin` 连接 |
| `page.invalidate` | 插件调页面的 `invalidate`，以及页面登记时（插件重载后打开着的页面换成新一次激活的数据）；按实例、页面、组件与会话合并：同一组第一次立即推，一秒内再来的并成窗口结束时的一次 | 全部 `/admin` 连接 |
| `layout.changed` | `POST /api/layout` 改动了记录（没有变化的操作不推） | 全部 `/admin` 连接 |
| `attention.changed` | 提示的登记、替换与撤回（撤回已被替换的那次登记不算）；插件状态可能变了时（`plugins.watch`）与配置文档改了时（host-config 的 `watch`），插件故障与上一次推送时不同（别的插件启停这类与故障无关的变化不推） | 全部 `/admin` 连接 |
| `server.closing` | 本插件关闭时、关掉连接之前（应用停机、重启，或本插件单独停用、重启） | 全部 `/admin` 连接 |
| `client.reload` | 改或清除 `webui-client` 的服务偏好之后；装卸包后重新发现前端、摘掉了已不在的前端包之后；主动提供前端的插件上线或下线、活跃前端换了目录之后 | 全部 `/admin` 连接 |

前端发来的只有 `log.subscribe`（可带 `filter`，再订阅一次换掉筛选）与 `log.unsubscribe`；认不出的消息（含写法不对的筛选）记一行告警「WebUI /admin 收到认不出的消息，已忽略」，连接与之前的订阅照常。连接关闭时它的日志订阅随之撤掉。本插件只在卸载（1001）与换新口令（1008）时主动关闭连接，客户端稍后重连。

## 日志的筛选

历史与实时推送用同一个判定（`logs.ts`）：`level` 是这一级及以上；`text` 是正文里含有这段文字，不分大小写；`plugin` 是插件实例 id，认这个实例与它分出的子作用域的日志。日志的作用域是根作用域、实例 id、插件自己分出的子作用域依次用「:」接起来（core 给每个插件激活的 logger 是根 logger 的 child），后缀实例（`name:suffix`）与主实例的子作用域同形，按此刻登记着的最长的实例 id 认：`onebot:2` 登记着时，作用域 `aalis:onebot:2:conn` 归它、不归 `onebot`。筛的那个实例本身总认得，卸掉了的插件照样能按名字筛它留下的日志。几项一起给时都要满足，空字符串当没给。

## 声明式页面

插件经 `webuiServer` 的 `definePage` 与 `notify` 登记页面与提示（契约见 [api-webui](../api/api-webui.md#声明式页面)），本插件按插件实例收下，插件开始关时撤回。提示进「需要处理」（见下文）。

- **登记时的质量门槛**（`page-check.ts`）：嵌套、一屏组件数与标签数、组件 id、动作的引用与放置、不认识的字段，不过就不登记，记一条错误日志「页面 \<key>（<实例>）没过登记校验，未登记：…」，列出每个问题与位置。表格的 `rowKey` 不能指向 `kind` 为 `file` 或 `image` 的列，服务端下发时会改写这些列的值。提示的 `open` 要指向本实例已登记、位置为 `plugin` 或 `settings` 的页面，否则同样不登记、记错误日志。
- **服务端闸门**（`pages.ts`）：数据源与动作按实例、页面与组件或动作分派，只许调声明过的；参数只收用得上的键（`sessionId` 给会话面板，`rowKey` 给详情里的组件与行动作，`input` 给声明了输入的动作），多传参数或缺少所需的 `sessionId`、`rowKey` 时回 400。动作声明了输入时，省略整个 `input` 等同于传 `{}`，服务端按字段声明校验并补上默认值。显式传 `input: null` 时，服务端回 400。缺少没有默认值的必填字段或字段值未通过校验时，服务端回 400，并在 `issues` 中列出具体问题。服务端只在校验通过后执行动作。会话面板的 `sessionId` 经会话管理（`session-manager`，可选使用）核过存在，把规范化后的 id 交给插件；会话不存在回 404，会话管理不在回 503。页面的数据源与动作交给插件的调用者是 owner 的身份（`webui:console`）：能到这两条路由的请求都已登录，单一登录口令下登录了就是 owner。
- **审计**：`write` 与 `destructive` 的动作每次调用记一行 info 日志「页面动作 <名>（<效果>）：<实例> 的页面 \<key>，来自 <来源地址>」。结构化审计随设备分级另做。
- **调用的结果**：数据源或动作处理函数抛错时，服务端返回原因，默认状态码为 500。带可渲染文字的错误（如 `TextError`）指定了 400 至 599 的 `status` 时，服务端采用该状态码。两种情况都记一行告警「页面 \<key>（<实例>）的数据源 <名> 没取到：<原因>」或「页面 \<key>（<实例>）的动作 <名> 没做成：<原因>」（声明式页面的组件与插件前端的数据源一样）。数据源返回的形状不对（表格行缺 `rowKey` 或重复、`visibleWhen` 指名的字段不是布尔值、图片与文件列不是存储地址、文字不是字符串等）、处理函数返回的不是一句话，回 500 并记告警。
- **单元格里的图片与文件**：图片列的存储地址换成 `/api/media?uri=…`；文件列换成本插件签发的句柄（`page-files.ts`），经 `/api/page-file` 下载。句柄是「载荷.签名」：载荷是存储地址与文件名，签名是每次激活随机生成的密钥对载荷的 HMAC-SHA256，本插件重载后旧句柄失效，界面重新取数就拿到新的。哪些文件不签发按存储根判，与会话条目的句柄同一条规则（api-storage 的 `canIssueFileHandle`）：`data`、`pluginData`、`logs` 三类根里的不签发，只给名字；会话附件（`attachments` 根）照签，不按会话判。会话条目的句柄由会话服务签发、绑定会话；页面的文件不属于哪个会话，会话服务也可能没启用，所以页面的句柄由本插件另设签发器。
- **会话面板**：`GET /api/session-pages` 按会话一次算完，`applies` 并行地问，抛错、超过 2 秒或没回布尔值按不适用处理，记一条告警。全部判定结束后，服务端只列出仍在登记的那份页面，期间撤回或同名替换的页面不沿用判定结果。
- **invalidate**：按实例、页面、组件与会话合并，同一组一秒内最多推一次 `page.invalidate`；本插件卸载时清掉合并窗口。

### 网页组件

`webpage` 组件画的是插件交来的、别人写的静态网页，一律当不可信；契约、响应头与隔离见 [api-webui 的「网页组件的托管与隔离」](../api/api-webui.md#网页组件的托管与隔离)。

- **点开与关掉**（`pages.ts`）：点开过与取数同一道闸门（组件要声明过，`rowKey` 只给详情里的，`sessionId` 只给会话面板），随机发一个 128 位的 `token`（base64url），连同取文件的函数记在页面的登记条目里，每个组件至多一个：再点开就换掉，页面撤回时随条目一起没了，所以不另设时限与上限。
- **托管**（`routes/webpages.ts`）：`GET /webpages/:token/<路径>` 注册在认证之前，按 `token` 找到组件，把解码后的相对路径交给插件的 `file`，不碰磁盘。方法与 Host 的核对和插件前端同一段代码；`token` 不认、插件回 `undefined`、单独在标签页里打开的（`Sec-Fetch-Dest: document`）一律 404，插件抛错回 500，记告警「页面 \<key>（<实例>）的网页 <组件> 的文件 <路径> 没取到：<原因>」。

### 插件前端

插件前端页面（契约见 [api-webui](../api/api-webui.md#插件前端)）与声明式页面同一张登记表、同一道闸门，另有：

- **登记时找包根**（`pages.ts`）：`frame.module` 要是 `file:` 地址；从它所在目录往上找最近一个带 `name` 的 `package.json`（只写 `type` 的跳过），`name` 要等于插件名（实例 id 第一个「:」之前的部分）；包根下的 `webui/` 要是目录，入口要是按 realpath 落在 `webui/` 之内的文件。不过就不登记，错误日志写明是哪一条、在哪个目录。包根在登记时解析一次，`webui/` 的 realpath 记进登记条目，另随机一个 128 位的 `token`（base64url）。
- **托管**（`routes/frames.ts`）：`GET /frames/:token/<路径>` 按 `token` 找到这一次登记的 `webui/`，`GET /frames/_base/<路径>` 给出 `@aalis/api-webui` 包里 `dist/frame/` 的公用文件（助手 `frame.js`、样式基线 `frame.css` 与助手导入的 `schema-i18n/`）。注册在认证之前，不看 cookie。用 `express.static` 托管（关掉目录索引与目录重定向，点开头的段不给），前面另加两道：扩展名白名单（`html`、`js`、`mjs`、`wasm`、`css`、`svg`、`png`、`jpg`、`jpeg`、`gif`、`webp`、`woff2`）与 realpath 落在目录之内。不合的一律 404，不发 3xx；只收 GET 与 HEAD，别的方法回 405。页面撤回或重新登记后旧的 `token` 回 404。
- **响应头**：框架 CSP（盖过全局的文档级 CSP）与其余响应头见 [api-webui 的「托管与隔离」](../api/api-webui.md#托管与隔离)；脚本的来源按请求的 Host 写成带路径、不带协议的来源，Host 去掉默认端口 `:80`、`:443`。Host 在本插件按「主机名或 IPv4 地址，加可选端口」核对，IPv6 字面地址与带分号、空白、斜杠等的回 400。
- **数据源**：`componentId` 是数据源名，没声明的回 404；查询参数只收 `sessionId`（会话面板）与 `input`（声明了输入的数据源），`input` 是 JSON 字符串，解不开、不是对象、类型不对、缺必填、带多余的键都回 400。返回不能转成 JSON 的值时回 500，记告警「页面 \<key>（<实例>）的数据源 <名> 返回的数据不对：不能转成 JSON…」。动作的请求体不收 `rowKey`。
- **`GET /api/pages`**：插件前端页面按字段组装，只给 `frame: { src, host }` 与 `actions`；不下发插件包的本机路径（`module`）与单独的 `entry` 字段，入口已含在 `src` 里；数据源也不下发。

### 布局记录

图标栏上固定的页面与会话面板的标签存在本插件的插件数据里（`pluginData:/webui-server/layout.json`，Node 宿主在数据目录的 `state/plugins/webui-server/`），跟着 owner 走，换设备、换浏览器一致。不放进插件配置：保存配置会重载本插件、断开会话连接。

- 按操作写（`POST /api/layout`）：固定、取消、上移、下移带 `page`（`{ op, page }`），会话面板标签的打开、关闭、上移、下移带 `tab`（`{ op, tab }`，`tab` 是宿主标签 `{ host }` 或页面），移出（`remove-tab`）只带插件标签。操作排队逐个应用，每个操作落盘成功才算数，两台设备同时改各自生效；落盘失败回 500，记录不变。网页服务停用时等待已排队的布局写入结束，重载后按落盘结果继续处理。
- 固定只收此刻登记着、位置为 `plugin` 的页面，打开插件标签只收位置为 `session` 的页面；其余只动记录，所属插件停用时也能改。关闭只把标签标为关、位置不动，插件标签第一次打开时追加在末尾；移出把插件标签从表里删掉，再打开时追加在末尾，宿主标签只能关、不能移出（回 400）。每个列表最多 50 条（会话面板的标签连同宿主标签算），满了回 409，移出用不着的插件标签之后才能打开新的。
- 文件读出时只留形状对的、不重复的条目，认不出的宿主标签一并丢掉；缺的宿主标签按宿主的顺序补在末尾、开着。内容坏了记告警，按没有记录起步，下次改动时覆盖；读不出来（权限、存储不可用）回 500，下次再读。
- 记录变了推 `layout.changed`。只有 owner 能读写：只有 owner 能登录 WebUI，在线用户能进 WebUI 时再按身份分开存。

## 需要处理

`GET /api/attention` 把两样汇总成一个列表，每项计 1，界面的首页摘要、插件详情、运行状况与标签页标题都读它（`src/attention.ts`）：

- **插件故障**：状态为失败（`error`，带原因与必填却没填的配置项 `unconfigured`）、缺服务（`pending` 且 `lacking` 不空）或配置里有不合法的值（`invalid` 不空，插件可以照常在运行）的插件实例，每个实例计 1，几样都有时写在同一项里。缺与在等按 api-doctor 的共享判据 `unmetDependencies` 算（与 plugin-doctor 同一份，见 [缺与在等的共享判据](../services/doctor.md#缺与在等的共享判据-unmetdependencies)）。只在等的插件不进这个列表、不计数，插件列表里照样带着 `waiting`。没停用的插件按 `validateConfig` 校验配置文档（宿主不提供时校验运行态配置）：`unconfigured` 是报的 `missing` 路径，只对失败的插件算；`invalid` 是报的 `invalid`（路径、种类、代码与说明，同保存被拒时的 `issues`），密钥引用算合法。插件列表与这里共用同一份计算（`blockedStatus`）。
- **提示**：登记着的提示，带发出它的插件实例。

变了就经 `/admin` 推 `attention.changed`，前端重取；`plugins.watch` 每次通知时、配置文档改了（host-config 的 `watch`）时各比一次故障，连同链与根比较（链上的提供者换了状态、被卸掉都算变化）；只改配置文档、插件没有重载时（如会话设置写全局层），不合法的值也跟着重算。推送的来源见上文 `/admin` 一节。

## WebUI 会话的收件箱

发往 WebUI 自己会话的出站消息（`outbound:message` 的 `platform` 为 `webui`，会话不是 IM 房间也不是子会话）由本插件认领投递回执：会话历史就是 WebUI 的收件箱，页面只是查看器，打开着的页面由会话服务推送。投递时会话已不存在，本插件回报未送达，不写入历史。回执成功表示这条消息已经由 message-archive 的 `recordOutbound` 记进会话历史，不看有没有页面在线；送达本身就是写进历史，本插件不发 `outbound:delivered`。owner 从 WebUI 驱动的 IM 房间（根会话有 session-manager 记下的出生平台，按会话字段判、不看会话 id 的写法）由那个平台的适配器认领；子会话（会话记录有 `parentId`）没有窗口，由 message-archive 认领；这两样都要查会话表，session-manager 不在时本插件不认领；不带 `platform` 的出站消息本插件不认领；已有回执的消息不覆盖。

记法与别的平台相同，见 [plugin-message-archive](./plugin-message-archive.md)：她的文字回复由 agent 存档；不是她说的文字记成事件标记；附件按有没有地址分，有地址的按 `outboundMediaMessage` 记（她发的是她的消息，插件发的是带附件的通知），没有地址的（data URL 等）记成事件标记 `[文件] 名称` 一类，内容不进历史；她发的网址图片与视频发出即记、回执不等识图，描述在后台补上。

存档服务不在场时回执失败（文字对象，按读者语言显示）；记录写入失败时回执失败、带原因。一条消息要写多条记录（如正文加几个文件）时逐条写入，中途失败时回执失败，已写成的几条不撤回，发起方重发后这几条会重复。

本插件仍以 `webui` 平台名登记一个平台适配器，平台档、会话范围的候选与用户关系认的平台名里才有它；连接状态数的是打开着的 `/session` 连接。WebUI 的会话不经这个适配器收发，它的 `sendMessage` 一律拒绝并写明原因。

## 前端挂载与切换

前端不内置在 server 里——它是 `webui-client` 服务的 **provider**：每个前端包用 `package.json` 标 `aalis.client: true` + 构建出 `dist/index.html`，server 激活时就发现前端、开始监听，不等别的插件（主动提供前端的插件之后才上线的，按下面的规则换成它）：由 `client-discovery.ts` 按标记**动态发现**并各注册一个 provider（无硬编码包名，第三方可自带前端）。

扫描的目录是安装集（`host-paths` 的 `app`）下的 `packages/` 与 `node_modules/@aalis`，另按安装集 `package.json` 的依赖解析前端包。宿主不提供 `host-paths` 时，服务端无法从安装集发现前端。如果也没有插件直接提供前端，页面路径回 404「前端未就绪」。缺少安装集目录时，市场列表（`/api/marketplace`）与更新预览（`/api/marketplace/updates`）判断不了已装的包，返回 503；版本查询、依赖图与装包接口不要它。Node 宿主 `@aalis/runtime` 总会提供 `host-paths`。

**挂载哪个**：`servicePreferences['webui-client']` > provider 优先级 > 位次。扫描到的前端由本插件以优先级 -1 代登记，插件主动提供的（缺省 0）默认胜出。改偏好（`POST /api/services/webui-client/prefer` `{contextId}`；默认前端在设置「系统」的服务偏好里改）后**实时重挂静态目录，向 `/admin` 推 `client.reload`**，无需重启进程；主动提供前端的插件运行中上线或下线、胜者换了目录时同样重挂。运行中提供者一家不剩时照旧托管最后挂上的目录、不重挂，刚变成这样时告警一次：`已没有前端提供者（webui-client），仍在托管最后挂上的前端目录: <目录>`。

**前端的字典**：挂载一个前端时，读它静态目录下的 `aalis-texts.json`（api-webui 的 `CLIENT_TEXTS_FILE`，随前端打包的字典的目录条目），逐条登记进服务进程的目录（schema-i18n 的 `registerCatalogEntry`），「翻译」页因此列得出外壳的字典。没有这个文件照常挂载；读不出、不是数组时不登记，有条目不合格时合格的照登，都记告警。目录没有删除，换掉的前端的字典留着。

**应用的显示名**（host-paths 的 `displayName`，宿主不提供时是 `Aalis`）写在登录页与恢复页的标题、登录口令文件的第一行，以及回给浏览器的前端 `index.html` 的 `<meta name="application-name">` 里（入口文件里没有这个 meta 的不写），前端从这个 meta 读；`<title>` 是前端自己的，不改。

**SPA 后备路由**：`/` 和 `/index.html` 共用入口处理，服务端写入页面语言、界面语言块与应用显示名。活跃前端的目录里没有的路径（不在 `/api/` 下）一律回它的 `index.html`，在 `/s/:id` 这类地址上刷新也能加载；`/assets/` 下缺失的文件回 404，不回 `index.html`，免得旧页面引用的、换了构建就不在的脚本被当成 HTML 执行。页面只在源的根上提供，不支持挂在反向代理的子路径下。

<a id="clients-page"></a>

### 切换逃生页 `/__clients`

前端切换的下拉框位于前端界面内；一旦切到不含该 UI 的极简前端，就没有切回去的入口。为此 server 在 `GET /__clients` 直出一个独立恢复页（源码 `client-switch-page.ts`），它不依赖当前前端，切到任何前端后都可访问。

- 须先登录（同源 cookie 自动鉴权，没登录回登录页）；脚本是同源的 `GET /__clients.js`；列表走 `GET /api/services`、切换走 `POST /api/services/webui-client/prefer`，**零新增后端逻辑**。
- **用法**：浏览器开 `http://<host>:<port>/__clients` → 选目标前端 → 点「切换并刷新」→ 成功后自动跳回 `/`。检测到多个前端时，启动日志也会打印此 URL。
- **手动恢复**：直接改 `aalis.config.yaml` 的 `servicePreferences.webui-client`（或删该项回退默认）后重启。
