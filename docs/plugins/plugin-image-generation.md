# plugin-image-generation — 用图像模型画图、改图

**包名**：`@aalis/plugin-image-generation`  
**源码**：`packages/plugin-image-generation/src/index.ts`

## 概述

登记一个工具 `generate_image`（工具组 `image-generation`）：给了会话里的图就照要求改，没给就从零画。请求发给配置里写的图像服务，走 OpenAI 的图像接口：改图是 `POST <baseUrl>/images/edits`（表单），从零画是 `POST <baseUrl>/images/generations`（JSON）；接口写法相同的中转站照样能用。画好的图经会话附件服务存成调用所在会话的附件（[会话附件](../services/media.md#会话附件)，来历记本插件的名字），由 `send_attachment` 投递进聊天。

与 [plugin-draw](./plugin-draw.md) 的分工：照片、插画、换背景、换画风、加减图里的东西用本插件；排字、图表、拼图、加字幕、打码用 `draw_image`，它在本机渲染、不花钱，字也不会写错。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-image-generation',
  displayName: '图像生成',
  subsystem: 'media',
  uses: {
    tools: optional(tools),
    network,
    storage,
    attachments: sessionAttachments,
    sessionManager,
    events,
    processService: optional(processService), // 只有改图要用（ffmpeg）
    memory: optional(memory),
    logger,
    lifecycle,
    config,
  },
  apply(caps) { /* 见源码 */ },
});
```

出站都经 [network 服务](../services/network.md)、按本实例的出口走：连 `baseUrl` 用 `fetchFixed`，应答里的图写成网址时用 `fetchUntrusted` 取。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `apiKey` | string | 必填 | API Key（secret） |
| `baseUrl` | string | `'https://api.openai.com/v1'` | Base URL：写到版本前缀为止，插件在后面拼 `/images/edits` 与 `/images/generations` |
| `model` | string | `'gpt-image-2.6-flare'` | 模型：图像模型的名字，要支持 OpenAI 的图像接口 |
| `quality` | string | `'low'` | 画质：原样传给服务商，如 `low`、`medium`、`high`，越高越贵、越慢。留空时不传，由服务商定 |

`apiKey` 没填时插件激活失败，报「缺少配置项 apiKey」，WebUI 把它标成待配置，工具不登记，模型看不到它。`baseUrl` 要是 http 或 https 的完整地址，不带查询串、片段与用户名密码。

## 工具

`generate_image({ prompt, images?, size? })`，回 `ref`（画好的图）、`width`、`height`；没成时回 `error`。

- `prompt`：要画什么，或要怎么改。
- `images`：要改或要参考的图的附件引用（工具结果里的 `ref`，历史里的 `[图片 | ref:…]`）。能引用哪些、收哪些格式、至多多少张与多大，与 `draw_image` 相同（[plugin-draw 的「用会话里的图」](./plugin-draw.md#用会话里的图)）：本会话的人人能用，别的会话的不在范围内时要 owner 确认，网址与本机路径不收。
- `size`：`宽x高`，原样交给服务商。不写就不传：改图时跟着原图的比例，从零画时由模型定。

工具声明可转后台（[转后台与后台任务](plugin-tools.md#转后台与后台任务)）：画得久时先转到后台，画好了通知发起它的会话。停下这次调用、停用插件，在途的请求随之停下。

**真人照片**：工具说明写明可以换背景、调光、修旧，不改他们的脸、身体、衣着与动作，不恶搞，不画成色情；改图时同样的话接在 `prompt` 后面，随请求交给图像模型。

## 交出去的图

改图时，每张图先在本机经 ffmpeg 重编码再交给服务商：带旋转标记的转成显示出来的样子（手机照片多半带着；WebP 的浏览器不理，照原样），拍摄地点这类附带的信息去掉，动图取第一帧，长边超过 2048 的缩到 2048；JPEG 出 JPEG，别的出 8 位的 PNG，透明留着。有一张转不了就不发，报错写明是第几张；动态 WebP 有的 ffmpeg 解不了，也报在这里。

## 花费与没成的时候

服务商按张或按 token 收费。一次调用只发一次请求，不自动重发：对方断线照样计费，5xx 也可能是画完了、回来的路上断的。`error` 写明是哪一种，模型照它决定怎么办：

| 情形 | 说法 |
|---|---|
| 没连上（证书不对、代理没给建成隧道的也算），或服务说忙（429） | 没有生成，过一会儿可以再试 |
| 网络服务拒绝：给这个插件实例指的出口没有定义 | 没有生成，要 owner 检查网络插件的设置 |
| 请求造不出来：`apiKey` 里有写不进请求头的字（如零宽空格、没换掉的中文占位） | 没有生成，要 owner 检查图像生成插件的 API Key |
| 额度用完：402，或应答写明是额度用完（不看状态码，[认的写法](../utils/util-openai-compat.md#概述)） | 没有生成，要 owner 去充值，再试没有用 |
| 密钥、地址或模型不对（401、404） | 没有生成，要 owner 检查配置 |
| 别的 403，或报错的 `code` 写着内容审核 | 多半是内容审核，原样再试没有用 |
| 别的 4xx（408 除外） | 没有生成，照它说的改了再试 |
| 5xx、408，发出去之后断线、超过 10 分钟没等到、被停下，应答里没有图，图取不回来或存不下 | 可能已经收费，不要自己再试，先告诉对方 |

认不出请求发没发出去的，按发出去了说。服务商的原话（至多 500 字）写在括号里。

服务商报了用量（应答顶层的 `usage`）时，每次发一条 [`llm:usage`](../api/api-llm.md#记账)，用途是「生成图片」：进[用量统计](./plugin-usage-stats.md)，算进会话的 token 数与子代理的预算，没有图、图取不回来的也算。另写一行日志：改图还是从零画、给了几张、输入与输出 token、存到哪；服务商没报用量的，日志里写明。用量统计的单价一个模型只有一个输入价，图像模型的文字与图片输入价格不同时，算出的费用是估的。

## 系统依赖

- **ffmpeg**：改图时重编码用，需在 `PATH` 中可用（Debian / Ubuntu：`apt install ffmpeg`）。没装时改图报错，从零画不受影响。

## 相关

- 工具服务契约：[api/api-tools.md](../api/api-tools.md)
- 附件判据与会话附件：[services/media.md](../services/media.md)
