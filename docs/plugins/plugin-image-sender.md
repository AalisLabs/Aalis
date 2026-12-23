# plugin-image-sender — 图片发送

**包名**：`@aalis/plugin-image-sender`  
**源码**：`packages/plugin-image-sender/src/index.ts`

## 概述

将生成的、本地的图片经平台发出，也能发语音、视频与任意格式的文件。登记两个工具，都在 `send-files` 分组里（默认开：聊天平台的会话没设工具分组时也给），没有配置项；另在 `outbound:dispatch` 上把回复正文里的媒体标记转成附件。

## send_attachment

`send_attachment` 等待目标适配器确认后才返回 `ok: true`；下载、连接或平台发送失败返回 `error`。图源失效时可重新选图，不能把调用工具当成已送达。模型在同一步里先改文件再发它的，发出去的是改过的；同一步里发几个的，前一个有了结果才发下一个（见 [api-tools](../api/api-tools.md#同一步里的先后)）。

OneBot 的成功表示平台接口已确认接受；WebUI 表示已经记进会话历史，不代表用户已阅读或浏览器已加载外部图片。未提供确认的第三方适配器不能返回成功。

发出的附件（按 `ref` 重发的、拷进会话附件再发的本机文件、回复里转出的也一样）不由本插件记进会话历史：送达之后由 message-archive 的 `recordOutbound` 记，网址的图片与视频在后台补识图描述（见 [plugin-message-archive](./plugin-message-archive.md)）。出站消息带这次调用的回合 id 与 `callId`，经网关的出站派发发出、过 `outbound:dispatch` 钩子链；网关不在时直接发出。

### 来源

来源三选一：

- `url`（网址）：由插件直接交给适配器，不核对文件头。
- `ref`（会话附件的存储地址或网址）：存储地址形式的先过附件判据（`@aalis/api-media` 的 `attachmentScopeOf`，见 [media 服务的「附件判据」](../services/media.md#附件判据)）：本会话收到或产生的能发；别的会话的附件换成会话管理的取用判定；不在会话附件目录下的存储地址不能发。网址形式的与 `url` 一样，直接交给适配器，不核对文件头。
- `path`（本机文件）：写绝对路径或相对当前目录的路径，按读交触及的判定，过了读出（最多 100 MiB），经会话附件服务拷进调用所在会话的附件目录再发；拷贝随会话附件的清理与保留期删。

对 `image`、`audio`、`video`，插件按文件头核对存储地址形式的 `ref` 和本机 `path` 的格式，不符就拒发。`kind` 为 `file` 时允许任意文件格式，存储地址必须能由会话附件服务查到对应的附件记录。

发出的附件带原文件名（QQ 上收到的文件叫这个名字）：本机文件取文件名，会话附件取元信息里记的原文件名，网址不带。

### 权限

`send_attachment` 在 `touches` 里声明碰 `session:read` 与 `local:read`：判定交给工具调用上下文的 `approveFor`（网址交空列表），门槛与出卡由权限守卫判，过了才读。

## preview_image

选图之前先看清候选图：收一组网址（最多 8 张）与可选的关注点 `hint`，用 `media.describeImage` 逐张识别，每张最多等 25 秒，只返回描述、不发消息。有一张看成就返回 `ok: true`，没看成的在各自的结果里写原因；一张都没看成返回 `error`。0 级可用、不要确认。

识别全靠 `media` 服务：它在场才登记这个工具，离场就撤下。

## 出站转换

带 `markup` 的正文（她的回复）里存储地址与本机路径的媒体标记由本插件在出站前转成附件：存储地址过同一份判据，只认在范围内的，或这一轮的人都是 owner 的；本机路径按回复所在那一轮判，不出审批，判定要问的与门槛不够的不转。不装本插件时发不出，规则见 [media 服务的「附件判据」](../services/media.md#附件判据)里的「出站转换」。

## 提供与依赖

- 提供：无
- 必需：`events`、`logger`、`sessionManager`（`session-manager`）
- 可选：`tools`、`hooks`、`gateway`、`storage`、`media`、`memory`、`authority`、`reach`、`attachments`（`session-attachments`）

`path` 要 `reach` 与 `attachments` 都在才用得了。
