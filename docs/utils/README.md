# 工具库（utils）

`@aalis/util-*` 是**零服务、零 DI 的工具库**（以 `aalis-util` 关键词标识）。插件在 `package.json`
里依赖它们、直接 `import` 使用——不经服务容器、不参与 DI。多数提供纯函数；持有浏览器等资源的工具对象需要调用方显式关闭。能复用就别重抄（参见框架的「单一消费者别污染通用契约」原则）。

| 工具库 | 定位 |
|---|---|
| [bounded-map](bounded-map.md) | `createBoundedMap({max, ttlMs, onEvict})` —— 有界 LRU + 滑动 TTL Map，给无界缓存封顶。消费者：media 描述缓存、office 文档会话、prompt-budget。 |
| [json-repair](json-repair.md) | 从脏 LLM 输出里捞出 JSON **对象**（去代码围栏/散文/尾随噪声）：`extractJsonCandidate`/`tryParseJsonObject`/`parseLLMJsonObject`，`hasSeveralJsonObjects` 判断是不是写了不止一个。**仅对象**——顶层数组不解析。 |
| `util-file-signature`（无单独页面） | 按文件内容认定文件类型，不看扩展名、Content-Type 与 data URL 里写的类型：`detectMediaFormat`（按文件头认媒体，返回类型、格式名、扩展名与 MIME）/`checkMediaHead`（按所请求类型核对，给出拒发说明）/`FILE_HEAD_BYTES`（认媒体要读的文件头长度，4 KiB）/`MEDIA_FORMATS`（按格式名查扩展名与 MIME）/`MEDIA_KIND_LABEL`（媒体种类的中文名，给模型看的说明用）/`detectDocumentFormat`（PDF、DOCX 与旧版 Office 的复合文档 OLE；DOCX 按 ZIP 末尾的目录认，装着 DOCX 的压缩包与截断了、没有目录的都不算）/`decodeUtf8Text`（按 UTF-8 解成文本，不合法的 UTF-8 与含 NUL 的回 `null`：GBK 等编码的文本判成不是文本）/`isAnimatedImage`（多帧的 GIF、APNG、动态 WebP；单帧 GIF 不算）/`completeImageSize`（完整的 PNG、JPEG、GIF、WebP 的宽高，与浏览器画出来的一致：JPEG 取第一个帧头，GIF 的第一帧超出逻辑屏幕时取到装得下它。PNG 走到 IEND 块，JPEG 走到结束标记，GIF 走到结尾字节，WebP 不短于 RIFF 头写的长度；缺了结尾、读不出宽高或不是这四种时回 `null`，结尾之后多出的字节不看）/`displayedImageSize`（同上，按显示出来的方向：JPEG、PNG 里的 EXIF 写着转 90 度的，宽高对调）/`displayedOrientation`（显示时照着转的方向，EXIF 的写法 1 到 8；WebP 里写的浏览器不理，是 1）。媒体格式：图片 PNG、JPEG、GIF、WebP、BMP、AVIF、HEIC，音频 MP3、WAV、OGG、FLAC、AMR、SILK、M4A，视频 MP4、MOV、WebM、MKV、AVI。消费者：image-sender 的 `send_attachment`、media（`analyze_image`、判动图、交给主模型的原图是否完整与宽高、交给模型的音频格式）、onebot 适配器的出站分流与入站落盘、WebUI 的媒体路由、图片代理与附件预览、office 插图、OpenAI 兼容的语音识别、文件读取、会话服务的上传附件、`http_request` 的响应正文、工具引用的会话里的图（api-media 的 `readImages`）、图像生成交回的图。 |
| [util-node-chromium](util-node-chromium.md) | 启动 Chromium：`launchChromium` 是浏览器工具与绘图共用的启动器（沙箱开关、信号与管道只写一处）；`BrowserHolder` 是两边共用的浏览器换代管理（单飞启动、判活、停用后拒起、换代与清理）；`OfflineRenderer` 是离线渲染，调用方拥有 renderer，并在退出时等待 `dispose()`。消费者：tool-browser、draw。 |
| [util-node-content-dirs](util-node-content-dirs.md) | 本机内容目录（插件包里与项目 `.aalis/` 下，不在存储根里）：`listFolders`/`listFiles`/`readWithin`（按真实路径限在根内读）/`followDir`（跟着目录的变动重读：递归监听，没有事件的由调用方每回合按快照比对一次，读串行）/`removeWithin`/`moveWithin`/`projectDirs`（按工作区列表取各项目里的目录）。消费者：skills、custom-skills、custom-tools。 |
| `util-node-net-address`（无单独页面） | 网络地址的写法与判定，只按字面与数值判，不解析域名：`loopbackListen`（监听地址是不是本机回环）/`isLoopbackHost`（目标主机是不是本机回环）/`nonPublicKind`（不是公网单播的地址属于哪一类）/`parseCidr`、`cidrLists`、`inCidrs`（网段的写法与命中）/`bareHost`、`hostKey`（主机名换成比对用的写法）。消费者：plugin-network、create-aalis 的模板包。 |
| [util-node-nofollow](util-node-nofollow.md) | 按判过的真实路径碰本机文件，判过之后路径上哪一级被换成链接都不跟过去：`inDir`（在一个目录里做一件事）/`atEntry`（对一项本身做一件事）/`removeTree`（删一棵目录树）。macOS 与 Linux 上有效，别的系统照路径交。消费者：storage-local、reach、util-node-content-dirs、sandbox-os、session-server、memory-files。 |
| [util-openai-compat](util-openai-compat.md) | OpenAI 兼容的对话模型客户端：`provideModels` 在插件的 `apply` 里发现模型、逐个登记 `llm` 条目，请求、流式解析、报错与模型发现两家共用一份，服务之间的写法差异由插件经 `Dialect` 给出。消费者：llm-openai、llm-deepseek；llm-ollama 与 llm-openai-account 用其中管取不到模型列表的一份，image-generation 用其中认额度用完的一份。 |
| [text-normalize](text-normalize.md) | 净化 LLM 助手输出：`stripLeakedSpecialTokens`（拿到完整回复的一方剥泄漏的特殊 token）。 |
| `util-cron`（无单独页面） | Cron 表达式解析与匹配（POSIX 5 字段 + `@` 别名 + `@every` 间隔）：`validateCronExpr`/`matchesCron`/`parseEverySeconds` 等。消费者：cron-engine、scheduler、工作流；`api-cron-engine` 只转发其类型。 |
| `util-dep-spec`（无单独页面） | npm 依赖声明的来源分档、semver 版本序比较与版本号的成熟度：`classifyDepSpec`/`isRegistryDep`/`compareVersions`/`isUpgrade`/`versionMaturity`。消费者：package-manager、webui-server 的市场路由、create-aalis。 |
| `util-node-sandbox-windows`（无单独页面） | 带上微软的 MXC 组件，给出它的启动程序在哪：`launcherPath`。组件约 125 MB，只有 Windows 用得上：本包写明只支持 Windows，用它的包写进 `optionalDependencies`，别的系统上安装时整个跳过。消费者：sandbox-os。 |
| [util-write-chain](util-write-chain.md) | 整份写盘的写链：`createWriteChain({ write, onError })` 交回 `request`（一次一个，写着时再要的并成一次，快照在开始写时取）/`refuse`（读不懂原文件时拒写）/`refused`/`flushed`（拆卸时等写完，不抛）；写失败交给 `onError`，之后照常写。消费者：scheduler、subagent 的工作流、authority、flow-control、tools、media 的描述缓存、vectorstore-flat。 |
| [util-yaml](util-yaml.md) | 解析可能是别人写的 YAML：`parseYaml`（只收普通的键值，会把进程占住的写法先拦下，写坏的写明第几行第几列）/`MAX_YAML_CHARS`（解析之前按它拦长短）/`splitFrontmatter`（拆开带文件头的文本）。消费者：api-skills、custom-skills、custom-tools、subagent。 |

> 其它入口：[概念层](../concepts/README.md)、[服务契约层](../services/README.md)、[脚手架上手](../guide/scaffolding.md)、[插件作者隐式契约指南](../plugin-author-guide.md)
