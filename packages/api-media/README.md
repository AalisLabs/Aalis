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

另导出两组纯函数（不依赖 `media` 服务在场）：

- 会话媒体的目录约定：`MEDIA_KIND_DIRS`、`sessionDirName`、`sessionMediaUri`、`clearSessionMedia`。写入方把会话里收发与产生的媒体写进 `data:/<种类目录>/<会话目录>/<写入方>/`，并挂 `memory:clear` 中间件清自己子目录里的文件（空了的目录一并收掉）。
- 媒体判据：`mediaScopeOf`、`mediaInScope`、`mediaRef`、`historyMediaRefs`。只认会话媒体目录里的：本会话的媒体能取，别的会话的媒体交还调用方去过取用判定，不在会话媒体目录下的存储地址不能取（本机文件写真实路径，经触及判定）。`mediaScopeOf` 按一次调用给出第一方的判据：交还的会话换成会话管理的取用判定（`takeFrom`）；按地址取存储媒体的工具用它，把交还的判定交给工具调用上下文的 `approveFor`。

## 文档

详见 [docs/services/media.md](https://github.com/AalisLabs/Aalis/blob/main/docs/services/media.md)。

## 许可

见仓库根目录 LICENSE。
