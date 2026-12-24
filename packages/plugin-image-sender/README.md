# @aalis/plugin-image-sender

图片发送：将生成/本地图片经平台发出，也能发语音、视频与任意格式的文件

`send_attachment` 等待目标适配器确认后才返回 `ok: true`；下载、连接或平台发送失败返回 `error`。图源失效时可重新选图，不能把调用工具当成已送达。它声明 `inOrder`（见 [api-tools](https://github.com/AalisLabs/Aalis/blob/main/docs/api/api-tools.md#按叫的先后做)）：模型在同一步里先改文件再发它的，发出去的是改过的；同一步里发几个的，前一个有了结果才发下一个。发出的附件（按 `ref` 重发的、拷进会话附件再发的本机文件、回复里转出的也一样）不由本插件记进会话历史：送达之后由 message-archive 的 `recordOutbound` 记，网址的图片与视频在后台补识图描述（见 [plugin-message-archive](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-message-archive.md)）。出站消息带这次调用的回合 id 与 `callId`，经网关的出站派发发出、过 `outbound:dispatch` 钩子链；网关不在时直接发出。

`send_attachment` 的来源三选一：`url`（网址）、`ref`（会话附件的存储地址或网址）、`path`（本机文件）。存储地址形式的 `ref` 先过附件判据（`@aalis/api-media` 的 `attachmentScopeOf`）：本会话收到或产生的能发；别的会话的附件换成会话管理的取用判定；不在会话附件目录下的存储地址不能发。对 `image`、`audio`、`video`，插件按文件头核对存储地址形式的 `ref` 和本机 `path` 的格式，不符就拒发。网址形式的 `ref` 和 `url` 都由插件直接交给适配器，插件不核对文件头。`kind` 为 `file` 时允许任意文件格式，存储地址必须能由会话附件服务查到对应的附件记录。发出的附件带原文件名（QQ 上收到的文件叫这个名字）：本机文件取文件名，会话附件取元信息里记的原文件名，网址不带。`path` 写绝对路径或相对当前目录的路径，按读交触及的判定，过了读出（最多 100 MiB），经会话附件服务拷进调用所在会话的附件目录再发；拷贝随会话附件的清理与保留期删。`send_attachment` 在 `touches` 里声明碰 `session:read` 与 `local:read`：判定交给工具调用上下文的 `approveFor`（网址交空列表），门槛与出卡由权限守卫判，过了才读。带 markup 的正文（她的回复）里存储地址与本机路径的媒体标记由本插件在出站前转成附件：存储地址过同一份判据，只认在范围内的，或这一轮的人都是 owner 的；本机路径按回复所在那一轮判，不出审批，判定要问的与门槛不够的不转；不装本插件时发不出，规则见[文档](https://github.com/AalisLabs/Aalis/blob/main/docs/services/media.md#附件判据)的「出站转换」。

OneBot 的成功表示平台接口已确认接受；WebUI 表示已经记进会话历史，不代表用户已阅读或浏览器已加载外部图片。未提供确认的第三方适配器不能返回成功。

## 安装

```bash
pnpm add @aalis/plugin-image-sender
```

## 提供 / 依赖

`definePlugin` 默认导出：

- 提供：无
- uses：`events`、`logger`、`sessionManager`（`session-manager`）；可选 `tools`、`hooks`、`gateway`、`storage`、`media`、`memory`、`authority`、`reach`、`attachments`（`session-attachments`）

## 文档

详见 [docs/services/media.md](https://github.com/AalisLabs/Aalis/blob/main/docs/services/media.md)。

## 许可

见仓库根目录 LICENSE。
