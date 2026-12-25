# plugin-draw — 让纯文本模型画图

**包名**：`@aalis/plugin-draw`  
**源码**：`packages/plugin-draw/src/index.ts`

## 概述

让纯文本模型画图：模型编写 SVG 或 HTML+内联 CSS 标记，插件用硬化的无头浏览器渲染为 PNG；调用 `draw_animation` 时，带声明式动画（SMIL / CSS `@keyframes`）的标记会被逐帧截图，再由 ffmpeg 合成 GIF。产物经会话附件服务存成调用所在会话的附件（[会话附件](../services/media.md#会话附件)，`attachments:/<会话目录>/draw.<内容哈希>.png` 或 `.gif`，动图抽出来给模型核对的帧叫 `draw-frame`，来历记本插件的名字），由 `send_attachment` 投递进聊天；会话 id 为空的调用回工具错误，会话附件服务不在时落盘报错。清理与保留期归会话附件的提供者（见 [plugin-session-manager 的「会话附件」](./plugin-session-manager.md#会话附件)）。会话里已有的图也能用上：加字、拼图、做表情包、裁剪、打码、调色，见[用会话里的图](#用会话里的图)。格式分工：图形、图标、梗图、动画用 SVG；图文卡片、表格、海报用 HTML+内联 CSS。照片、插画那样的图，与改图里的内容（换背景、换画风）标记画不出来，用 [plugin-image-generation](./plugin-image-generation.md)。渲染引擎由 [util-chromium](../utils/util-chromium.md) 的离线渲染提供，使用独立 Chromium 实例（懒启动、空闲关停），每次渲染开独立浏览器上下文，禁用页面 JavaScript。页面只取得到外壳文档与引用的图（都由插件从内存交给它），`data:` / `blob:` 可用；其余请求被拦截，解析规则与代理再把漏过的连接送往本机死端口。是否带 Chromium 沙箱由 `sandbox` 决定：默认不带（以 `--no-sandbox --disable-setuid-sandbox` 启动）；打开后带沙箱启动失败时，工具返回错误并写明可以在配置里关掉 `sandbox`，不回落到不带沙箱，下次渲染照样带沙箱启动。

加载、等字体、量内容高与截图各限时 15 秒，超时会关闭这一代 Chromium，同一代其他在飞任务也会失败，下次渲染重新启动；其余单条浏览器协议调用上限 30 秒。这是卡住检测，与等多久无关。浏览器随插件生命周期关闭，不接管宿主的 SIGINT 退出；关浏览器（停用、超时换代、空闲关停）2 秒内没关完就强杀浏览器进程，停用等这几处发起的关闭都落定；停用时浏览器还在启动的（握手还没完成，或握手之后还在等第一个页面），正在启动的浏览器随即被强杀，不等握手的时限（单条浏览器协议调用的上限 30 秒）或等第一个页面的时限（30 秒）；浏览器启动后随即退出的随即报启动失败，不等满 30 秒。注册工具组 `draw`，含 `draw_image`（PNG）与 `draw_animation`（GIF）两个工具。

两个工具都声明可转后台（让出时限用执行器的默认 30 秒）：排队与渲染久时，在前台等满让出时限还没结束就由 [plugin-tools](plugin-tools.md#转后台与后台任务) 的执行器转到后台，正常结束时通知发起它的会话。渲染请求与动图的两遍 ffmpeg 编码都带上执行器给这次调用的中止信号，编码不另设超时；中止时渲染与编码停住，结果带 `error`。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-draw',
  displayName: '绘图',
  subsystem: 'tools',
  uses: {
    tools: optional(tools),
    storage: optional(storage),
    processService: optional(processService),
    attachments: optional(sessionAttachments),
    sessionManager,
    memory: optional(memory),
    logger,
    lifecycle,
    config,
  },
  apply(caps) { /* 见源码 */ },
});
```

## 用会话里的图

两个工具的 `images` 收附件引用（工具结果里的 `ref`，历史里的 `[图片 | ref:…]`，整段照抄或只取地址都行），至多 10 张；`source` 里按次序写成 `img1`、`img2`，写网址的地方都用得上：`<img src="img1" style="width:100%">`、CSS 的 `url(img1)`、SVG 的 `<image href="img1">`。结果的 `images` 写每张的 `name`、`width`、`height`，按显示出来的方向（手机照片里的旋转标记算在内）。

- **能引用哪些**：与看图、发附件同一个判据（[附件判据](../services/media.md#附件判据)）：本会话收到或产生的能用；别的会话的按读别的会话判，不在范围内时要 owner 确认。网址、本机路径、`data:` 与认不出是哪个会话的都不收。用图不开放网络。两个工具对谁都开放，不碰别的会话的图时不用确认。
- **格式与上限**：收 PNG、JPEG、GIF、WebP，按内容认。一次合计至多 40 MiB、6400 万像素；大小在读之前看，像素按文件里写的宽高算，不解码。
- **不行就不画**：找不到、不是图片、格式不收、被截断、太大的，报错写明是第几张与为什么。`source` 里用了没给的（给了两张却写了 `img3`，或写了别的相对地址、本机文件的 `file:` 网址）同样报错，不交出缺了图的画；给了却没用上的照画，`warnings` 写明是哪几张。`http`、`https` 的外链照旧拦下，不报错。
- **动图**：`draw_image` 画它开头的样子。`draw_animation` 按动画的时间逐帧定格，引用的动图不听这个时间，按渲染实际花的时间走，快慢不定；要动就把动画写在 `source` 里。

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `defaultWidth` | number | `800` | 默认画布宽 (px)：HTML 模式与未声明宽度的 SVG 使用的画布宽度 |
| `maxWidth` | number | `1600` | 画布宽上限 (px)：请求宽与标记声明宽都会被收口到该值 |
| `maxPixels` | number | `4000000` | 画布像素上限：输出图片（动图按每帧）宽×高的像素上限，默认 4MP。静态图按截图缩放倍率缩小画布，放大后仍不超过它。 |
| `maxSourceKB` | number | `256` | 输入标记上限 (KB)：source 参数的大小上限 |
| `scale` | number | `2` | 截图缩放倍率：静态图的截图倍率，2 为高清（宽高各翻倍，文件更大） |
| `headless` | boolean | `true` | 无头模式：调试时可关闭以观察渲染页面 |
| `executablePath` | string | `''` | Chrome 路径：Chrome 的绝对路径。留空时用 puppeteer 配置里的可执行文件，没配置时用 puppeteer 自带的 Chrome。 |
| `sandbox` | boolean | `false` | Chromium 沙箱：打开后 Chromium 带沙箱启动，所画标记即使攻破渲染进程也出不了沙箱。Linux 上以 root 运行、容器里或 Ubuntu 23.10 起的缺省设置下可能没有可用的沙箱，打开后 Chromium 无法启动。 |
| `idleShutdownSec` | number | `300` | 空闲关停（秒）：渲染引擎空闲该时长后关停 Chromium 释放内存；0 = 常驻 |
| `maxConcurrency` | number | `2` | 渲染并发上限：同时进行的渲染任务数上限，超出的排队 |
| `animMaxDurationSec` | number | `8` | 动图时长上限（秒）：draw_animation 的动画时长硬上限 |
| `animDefaultFps` | number | `15` | 动图默认帧率：未显式指定 fps 时使用；上限 25 |
| `animMaxFrames` | number | `160` | 动图帧数上限：时长×帧率超出时按帧数反推有效时长 |
| `animMaxOutputMB` | number | `9` | GIF 体积上限 (MB)：生成的 GIF 超过这个大小即报错，最大 9 |

`maxPixels` 限的是输出图片的像素数：`draw_image` 按 `scale`（即截图的 `deviceScaleFactor`）截图，画布的 CSS 像素预算为 `maxPixels ÷ scale²`，截出的 PNG 不超过 `maxPixels`；`draw_animation` 按 1 倍截帧，每帧不超过 `maxPixels`。SVG 的画布超出时等比缩小，窄边到了 16 像素还超的，长边按余下的像素收。HTML 的高由内容定，最高到像素预算除以宽（默认配置下宽 800 的静态图是 1250 像素），再往下的裁掉，结果的 `warnings` 写明原来多高、画了多高，画面跟着宽度缩放的（如拿图当底）把 `width` 写成多少就画得全；内容比画布宽、右边没画进去的（如没写 `width:100%` 的大图），`warnings` 写明原来多宽、画了多宽、怎么改；自己用 `overflow:hidden` 裁图的不算，动图里每一帧都伸出去的才算。装饰特意伸出右边的、用 `clip-path` 裁图的也会提，不用管。标记把画布撑得比给的宽更宽时，限高按同样的像素预算折低。渲染时的内存随它增长，调高前先估算内存。

`draw_animation` 没给 `duration_seconds` 时录到声明的动画里最晚结束的那个为止，SMIL 与 CSS 同一条规则：有限次的录到它结束，即开始时间加单次时长乘次数，写了 `repeatDur` 的取先到的，从开始算起不满 1 秒的录满 1 秒；无限循环的从开始录一遍；没有单次时长的（没写 `dur` 的 `<set>`，时长为零的 CSS 动画）生效之后录 1 秒。不会自己开始的（如 `begin="click"`）不算。SMIL 写了 `end`、`min`、`max`、几个开始时刻（如 `begin="0s;3s"`），或接在别的动画的事件后面（如 `begin="a.endEvent"`，写 `a.end` 的算得上）的，自动时长没算上这些：录下的可能短了或长了；结果的 `warnings` 写明有几个这样的动画、录了多长，与动画真正的长短对不上时给 `duration_seconds` 重画，给了的不提。首尾相接的循环（`begin="0s;b.end"`）录下的正好是一圈，同样会提。写了 `fill` 停在最后样子的，录到它结束的（给了 `duration_seconds` 的也一样），结束那一刻也有一帧，SMIL 写了 `end`、`min`、`max` 或几个开始时刻的除外：`steps()` 的最后一格到那时才换上；没有单次时长、换上就不再变的，换上那一刻同样有一帧。帧数上限去掉的正好是这一帧时（如 8 秒、`fps` 20），末一帧挪到那一刻。照旧受 `animMaxDurationSec` 与 `animMaxFrames` 限制：动画（或给的 `duration_seconds`）比上限长的只录前面一截，结果的 `warnings` 写明原来多长、录了多长。

`executablePath` 留空时读的 puppeteer 配置来自环境变量 `PUPPETEER_EXECUTABLE_PATH` 或 `.puppeteerrc`。

`maxConcurrency` 超出的排队、不拒绝，避免群里多人同时画图时页面无限增多拖垮机器。`animMaxOutputMB` 最大 9：OneBot 内联投递的上限是 10MB，留出余量。

显式给出无效的 `executablePath`、`headless` 或 `sandbox` 时，插件拒绝激活，不会启动浏览器。画布与动画数值仍按既有规则取整、夹到上限；低于有效下限时取字段默认值。

## 系统依赖

- **中文与 emoji 字体**：外壳文档的字体栈为 PingFang SC / Hiragino Sans GB / Noto Sans CJK SC / Apple Color Emoji，macOS 自带前两者与 Apple Color Emoji。Linux 需自行安装 Noto CJK 与 Noto Color Emoji，否则中文与 emoji 会渲染成方块。Debian / Ubuntu：`apt install fonts-noto-cjk fonts-noto-color-emoji`。
- **ffmpeg**：`draw_animation` 用 ffmpeg 把逐帧截图编码为 GIF，需在 `PATH` 中可用（Debian / Ubuntu：`apt install ffmpeg`）。只用 `draw_image` 时不需要。

## 相关

- 工具服务契约：[api/api-tools.md](../api/api-tools.md)
- 存储服务契约：[api/api-storage.md](../api/api-storage.md)
- 用图像模型画图、改图：[plugin-image-generation.md](./plugin-image-generation.md)
- 浏览器自动化工具（与本插件共用同一份 Chrome 二进制，进程独立）：[plugin-tool-browser.md](./plugin-tool-browser.md)
