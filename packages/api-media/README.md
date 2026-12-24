# @aalis/api-media

多模态媒体识别契约：图像 / 音频 / 视频处理为文本。

## 安装

```bash
pnpm add @aalis/api-media
```

## 提供

服务描述符：`media`（服务名 `media`）。

```ts
import { media } from '@aalis/api-media';
```

实现见 `@aalis/plugin-media`。

另导出（不依赖 `media` 服务在场）：

- 会话附件：服务描述符 `sessionAttachments`（服务名 `session-attachments`）与布局的纯函数 `sessionDirName`、`sessionAttachmentsUri`、`isAttachmentName`、`contentHashOf`。会话收发与产生的附件存在 `attachments:/<会话目录>/`，文件名是「原文件名.内容哈希.扩展名」，旁边一份同名加 `.json` 的元信息；写入方经服务写，说明、清理与保留期归服务的提供者。
- 附件判据：`takeAttachments`、`attachmentScopeOf`、`attachmentInScope`、`attachmentForOwner`、`attachmentRef`、`attachmentArg`。只认会话附件目录里的：本会话的附件能取，别的会话的附件交还调用方去过取用判定，不在会话附件目录下的存储地址不能取（本机文件写真实路径，经触及判定）。`attachmentScopeOf` 按一次调用给出第一方的判据：交还的会话换成会话管理读的判定（`accessOf`）；按地址取会话附件的工具用 `takeAttachments`：从参数里认出引用、照这个判据判，把交还的判定合起来交一次工具调用上下文的 `approveFor`，过了交回规整后的地址。`attachmentForOwner` 给 owner 的界面签发下载句柄时同步判：别的会话的附件判得出来历就签，不看在不在范围内。
- 读图：`readImages`，拿会话里的图做事的工具用它把参数里引用的图判过、读齐、核对过才交回（内容、类型与显示出来的宽高），有一张不行就抛错、点名第几张；一次至多 `MAX_IMAGES` 张，合计的字节与像素也有上限。

## 文档

详见 [docs/services/media.md](https://github.com/AalisLabs/Aalis/blob/main/docs/services/media.md)。

## 许可

见仓库根目录 LICENSE。
