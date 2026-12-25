# media 服务

`media` 把「媒体 → 文本」的多模态识别（图片描述、音频转写描述、视频抽帧加音轨）抽象成一个统一调度器。上层——输入阶段的中间件、工具、适配器——只需要向 `media` 提问，由它选模型执行：图（含视频与动图的帧）交给配置里选的识图模型，音频在「能识别音频的 LLM」与「独立的 ASR/Whisper backend」组成的处理器池里选。

- **服务注册名**：`'media'`（描述符 `media`，消费方经 `media.use` 调用）。
- **契约包**：`@aalis/api-media`。音频 backend 写成 `asr` provider，看图交给模型服务里登记了看图能力的模型（见 [§4](#_4-写一个-provider)）；写「服务消费」时只用 `MediaService`。
- **参考实现**：`@aalis/plugin-media`，通过 `provide.use(media, svc)` 提供，实现类是 `MediaServiceImpl`。
- **它不是沙箱**：媒体的下载走网络服务的 `fetchUntrusted`（SSRF 守卫），落盘走 `storage`，但 storage 本身不是隔离边界，详见 [§6](#_6-能力-风险-→-影响)。

---

## 1. 契约：核心类型与方法签名

### `MediaService`

```ts
export interface MediaService {
  // 附件识别时限（毫秒）。计时规则见「看图方式与识图模型」，超时处理见 §7。
  readonly recognitionTimeoutMs: number;

  // ----- 转写单条音频 -----
  transcribe(attachment: MessageAttachment, opts?: TranscribeOptions): Promise<string | undefined>;

  // ----- 一站式：处理整条入站消息（输入阶段的中间件、触发插件、存档与 agent 用）-----
  processMessage(msg: IncomingMessage, options?: ProcessMessageOptions): Promise<MediaProcessReport>; // 把每条附件描述写进 msg._attachmentDescriptions；同一条消息（同一个对象与它的展开拷贝）只处理一次，结果写回传进来的对象，按当前附件的 kind 与 data 匹配，两者都相同的按出现次序一一对应，删除或匹配不到的不写；options.turn：等它的一轮，要识图模型描述时开始前台识图，这一轮要等的识别报成这一轮里的一步；出错时拒绝，告警由提供者记一条
  turnImages(msg: IncomingMessage, acceptsImages: boolean): TurnImages;          // 这一轮怎么看这条的图：交原图（都不给）、等描述（wait）或看不了（note 是写给主模型的一行原因）

  // ----- 单图/单视频主动识别 + 描述缓存 -----
  describeImage(imageUrl: string, opts?: DescribeImageOptions): Promise<string>; // 前台用识图模型，background 用后台识图模型；带 30 天缓存；前台用不了与识别出错时抛出
  describeVideo(videoUrl: string, opts?: DescribeVideoOptions): Promise<string>; // 抽帧交给后台识图模型，可选音轨转写。禁用视频识别或识别失败时返回空串
  lookupDescription(imageUrl: string, sessionId?: string): string | null;       // 只查缓存不触发识别
  rememberDescriptionAlias(source: string, landedRef: string): void;    // 落盘方登记「来源 → 落盘 ref」
}
```

取服务：`media.use`；`plugin-media` 未就绪时 `media.present` 为 `false`。

### 看图方式与识图模型

看图方式与两个识图模型是提供者的配置，可以按会话设（会话设置字段，各层覆盖），按消息所在的会话读：

- **看图方式**：自动（默认）是这一轮的主模型在模型服务登记了看图能力（agent 交来的 `acceptsImages`）就把原图交给它，否则交给识图模型写描述；主模型是原图交给主模型，主模型没登记看图能力时看不了；识图模型是由识图模型写描述，主模型只读描述；不识别是这个会话的图都不识别（一到时也不识别），只存引用，看图工具也看不了。
- **识图模型**：前台用。前台是她要回、交给她之前要等描述的那一轮：带 `options.turn` 的 `processMessage`、看图工具、不带 `background` 的 `describeImage`。
- **后台识图模型**（留空跟随识图模型）：后台用。后台是一到就开始的识别、判定与归档等它的那一次、她发出的图补描述、转发里的图与视频的画面：不带 `options.turn` 的 `processMessage`、带 `background` 的 `describeImage`、`describeVideo`。提供者另有后台识图的开关（默认开），关着时后台的图只落盘写引用。
- **能不能看图只看能力标记**：模型服务里登记了看图能力（端点报告，或单模型能力覆盖 `modelCapabilities` 里写了 `vision`）的才算能看，不按模型名猜。识图模型没选、不在模型服务里、没登记看图能力都算用不了；用不了不按优先级另挑，识别运行失败也不换别的模型。
- **看不了时**（看图方式是不识别；看图方式是主模型而这一轮的主模型没登记看图能力；要识图模型描述而识图模型用不了）：这一轮照常回话。`turnImages` 交回写给主模型的一行原因（`[附了 N 张图，看不了：<原因>]`，原因写明怎么改、去哪改），agent 把这一轮的几行合成一块系统消息交给模型，每行前面写是哪一条输入带的（时间与账号），记一条 error，不进聊天记录；这条输入的正文不动，与存进历史的相同；前台识别失败的图描述位写「获取或识别失败（<原因>），内容未知」，提供者记一条 error。后台的模型用不了只记一条告警（同一原因记一次），图只落盘写引用；后台尝试识别后失败或超时，描述位写入[失败说明](#_7-边界与注意事项)，提供者记一条告警。
- **关了生成描述**（`vision.recognizeOnArrival`）：不生成也不存描述，图只落盘写引用。交原图的照样交原图；要识图模型描述的那一轮不等（`turnImages` 不给 `wait`），她看到的是引用，要看用看图工具。
- **后台识图、语音和视频**共用 `recognitionTimeoutMs`（默认 60 秒），从 `processMessage` 开始处理消息时算起。当前回合需要识图时，前台复用同一模型的后台识图。若模型不同或后台未识图，前台从开始识图时单独计时。前台把描述写回当前回合的消息，后台随后写回时不会覆盖它。服务按模型分别缓存描述。

### `MediaCapability`

处理器按两种能力分工。

- `'vision'`：图描述，含动图抽帧整合。
- `'audio'`：音频转文本，同一个 cap 同时覆盖语音转写与音乐/环境音描述。

注意 `MediaCapability` 与 LLM 的 `Capability` 语义不同：前者描述「处理动作」，后者描述「模型能力」。两者不在同一个 DI capability 体系里，见[服务模型的「能力选择在 `*-api` 层」](../concepts/service-model.md#_6-能力选择在-api-层)。

### 输入/输出类型

- **服务层 opts**：`DescribeImageOptions`（含 `detailLevel` 档位，详见 [§6](#_6-能力-风险-→-影响)；`sessionId` 是图片所在的会话，识别按它记账，看图方式与识图模型按它的设置取；`background` 是后台识别，用后台识图模型；`signal` 让网址来源的下载随之停下，并交给识别的模型调用，`analyze_image` 传执行器给这次调用的信号）、`DescribeVideoOptions`（`hint` 提供语境，`sessionId` 指定识图和记账的会话。本地视频在 `videoUrl` 传 `file://` 地址）、`TranscribeOptions`（`language`；`sessionId` 是音频所在的会话，转写按它记账；音频处理器按 `audio.prefer` 选择，`transcribe_audio` 把调用所在的会话和中止信号交给处理器）；三者的 `signal` 都与 media 这次激活的合并，交给下载、抽帧、转写与识图。
- **`TurnImages`**：`turnImages` 的结果，`{ wait?, note? }`。交原图时都不给；`wait` 为真是交给主模型的是识图模型写的描述、还没写回这条消息；`note` 是看不了时写给主模型的一行原因。没有图的都不给。
- **`MediaProcessReport`**：`{ total, successCount, items[] }`，`successCount` 是拿到识别文字的附件数（只留引用的、直通的、没识别出来的不算），`items` 与 `msg.attachments` 等长，每条含 `{kind,cap?,processor?,description?,error?}`。

### 事件（declaration merging）

`'media:processed': [{ sessionId, report }]`。仅当 `processMessage` 处理的消息有附件，且后台报告就绪时插件仍在运行，服务才发送一次后台报告。附件识别失败也发，与是否交给 agent 无关。同一个消息对象与它的展开拷贝算一条。前台另起的识图不另发事件。

### 会话附件

会话里收发与产生的附件（收消息的入口收下的、适配器发出时落下的、媒体识别落下的内联图片、文件读取存下的内联与网址来的文件、绘图与图像生成的产物、发附件拷进来的本机文件、浏览器截图）存在存储根 `attachments` 下，每个会话一个目录，下面不再按平台、场所、种类与写入方分：

```
attachments:/<会话目录>/<原文件名>.<内容哈希>.<扩展名>        一份附件
attachments:/<会话目录>/<原文件名>.<内容哈希>.<扩展名>.json   它的元信息
attachments:/<会话目录>/README.txt                            给人看的说明：这是哪个会话的附件
```

契约包导出布局的几个纯函数与会话附件服务的描述符，media 缺席时也能用：

```ts
const ATTACHMENTS_ROOT = 'attachments';
function sessionDirName(sessionId: string): string;        // 会话 id → 会话目录名
function sessionAttachmentsUri(sessionId: string): string; // 这个会话的附件目录 attachments:/<会话目录>
function isAttachmentName(name: string): boolean;          // 文件名是不是附件的写法（说明与元信息不是）
function contentHashOf(uri: string): string | undefined;   // 会话附件文件名里的内容哈希；别的根、网址没有

const sessionAttachments = defineService<SessionAttachmentsService>('session-attachments');
interface SessionAttachmentsService {
  write(sessionId: string, file: AttachmentInput, origin: AttachmentOrigin): Promise<string>; // 写一份，交回存储地址
  receive(sessionId: string, origin: AttachmentOrigin): AttachmentReceipt; // 收到的一条消息的附件经它存
  list(sessionId: string): Promise<SessionAttachment[]>;     // 这个会话的附件，收到得晚的在前；不含元信息与说明
  get(uri: string): Promise<SessionAttachment | undefined>;  // 一份附件的元信息
  remove(uri: string): Promise<boolean>;                     // 删一份连同元信息，目录为空或仅剩说明、附件配套元信息时一并删除
}
interface AttachmentInput { kind: 'image' | 'audio' | 'video' | 'file'; bytes: Uint8Array; name?: string }
type AttachmentOrigin = Pick<SessionAttachmentMeta, 'from' | 'sender'>;
interface AttachmentReceipt {
  store(file: AttachmentInput): Promise<string>;           // 存一份，交回存储地址
  handOver(message: IncomingMessage): Promise<boolean>;    // 交出这条消息之前调
  dropped(): void;                                         // 不交了
}
```

- **会话目录名**：`sessionDirName` 把会话 id 里的 `:`、`/`、`\`、`..` 与前导点换成 `_`，空 id 抛错（工具调用上下文的 `sessionId` 必填，空的是调用方的缺陷）。换法有损：会话 id 不能只在这几处有区别（`x:a_b` 与 `x:a:b` 落进同一个目录），大小写不敏感的卷上只差大小写的也落进同一个目录。
- **文件名**：「原文件名.内容哈希.扩展名」。原文件名去掉路径与扩展名，控制字符、文件名里不能有的字符与 `]`（正文里附件引用的结束符）换成 `_`，首尾的点与空白去掉，第一个点之前是 Windows 的保留设备名（`con`、`NUL`、`Com1` 等，不分大小写）的在它后面加 `_`，主名过长时按 UTF-8 字节截断，保留完整码点，使主名、内容哈希、扩展名与元信息的 `.json` 连同分隔点合计不超过 255 字节，没有时用种类名（`image`、`audio`、`video`、`file`）；内容哈希是内容 SHA-256 的前 16 位小写十六进制；扩展名按内容判出（认得出的媒体格式、PDF、DOCX），判不出时取原文件名的（1 到 10 位字母数字，转小写），再没有是 `bin`。同一会话里名字与内容都相同的是同一份，再写一次只改写它的元信息。说明与元信息的文件名不是这种写法，与附件不会重名。附件引用（存档的附件清单、正文里的 `[图片 | ref:…]`、发出的附件）一律写完整的存储地址。
- **元信息**：附件旁边同名加 `.json`，字段是原文件名（`name`，发来时带了才有）、字节数（`size`）、种类（`kind`）、按内容判出的格式（`format`：媒体格式名，或 `PDF`、`DOCX`、`OLE`（旧版 Office 文档）、`TEXT`（UTF-8 文本），都判不出时没有）、从哪个入口来（`from`：收到它的平台名，或写下它的插件名）、发来的人（`sender`：平台上的账号；生成的、发出去的没有）与收到的时间（`receivedAt`，毫秒时间戳；同一份再写一次时换成这一次的）。写入先写元信息、再写附件，元信息写不下时附件不落下。列出和清理时都以存储中的当前元信息为准。没有合规元信息的附件（手动放进来的、元信息坏了的）不列出、不按保留期删，按种类清理时只在四种都清时删。
- **写入方**：都经会话附件服务写，不直接往这个根里写文件。收消息的入口（平台适配器、会话协议的服务端）把收到的附件经 `receive` 存；适配器发出时落下的附件、media 落下的内联图片、plugin-file-reader 存下的内联与网址来的文件、绘图与图像生成的产物、plugin-image-sender 拷进来再发的本机文件与浏览器截图经 `write` 写。会话已永久删除时，`write` 拒绝写入。写入期间会话被删除时，服务撤销这一份并报错。同一个会话目录上的写、删、清理与写说明一个接一个做：清理列完目录之后要写进来的等它做完再写，不会写进正在删的目录，也不会被它删掉。
- **还在路上的附件**：`receive` 交回的 `store` 存下的附件，起到这条消息交接完（schema-message 的 `handedOver`：进了 agent 的通道，或网关处理完没进通道）为止还在路上，清理与保留期都不删。`handOver` 在交出这条消息之前调：收到之后这个会话删过（api-session-manager 的 `deletedSince`）的回 `false`，不交出，存下的附件删掉（删会话时的清理可能在存完之前就跑过；同一个地址还有别的消息在路上或新一代已写过的不删）；其余记下这条消息、回 `true`。`dropped` 是不交了，附件不再在路上，留给之后的清理。删会话时删除之前那一代还在路上的附件随删除一并删，删除开始之后收到的是新的一代，留着。清消息历史时已在 agent 通道里的输入由它放掉，它们进通道时就标上了交接完，附件随清理删；还在路上的（写入方还没交出、网关还在相位里、等在 agent 入口的）放不放掉要看清没清成（[api-gateway](../api/api-gateway.md) 的 `clearing`），清理时附件留着，随后放掉的留给之后的清理。
- **说明、清理与保留期**：由服务的提供者做，第一方是会话管理，见 [plugin-session-manager 的「会话附件」](../plugins/plugin-session-manager.md#会话附件)。

### 附件判据

契约包另导出一组纯函数，判一次调用能取哪些会话附件。`send_attachment`、`analyze_image`、`transcribe_audio`、读收到的文件（plugin-file-reader 的 `read_uploaded_file`）、画图（plugin-draw、plugin-image-generation）、取文件与 plugin-image-sender 的出站转换共用它；它不是 `media` 服务的方法，media 缺席时也能判。

```ts
function attachmentScopeOf( // 第一方的判据：交出这次调用判 target 的函数，能取时交还要过的取用判定，不能取时没有
  call: AttachmentScopeCall,
  services: {
    sessionManager: Pick<ServiceSelection<SessionManagerService>, 'present' | 'use'>; // 照插件拿到的服务选择给
    history: AttachmentScopeDeps['history'];
  },
): (target: string) => Promise<readonly AccessVerdict[] | undefined>;
// 工具取会话附件：refs 逐个按上面的判据判，要过的取用判定合起来交一次 approveFor，过了按次序交回规整后的地址。取不了的抛
// refusal(第几个，从 0 起)，没过的抛守卫给的原因；refs 为空时照样交一次空的
function takeAttachments(
  refs: readonly string[],
  call: AttachmentScopeCall & {
    approveFor(judgments: readonly AccessVerdict[]): Promise<{ ok: true } | { ok: false; reason: string | TextRef }>;
  }, // 工具调用上下文就是
  services: Parameters<typeof attachmentScopeOf>[1],
  refusal: (index: number) => string,
): Promise<string[]>;
// 拿会话里的图做事的工具用它读图：refs 照 takeAttachments 判，读齐、核对过才按次序交回（宽高是显示出来的）。至多 MAX_IMAGES（10）张、
// 合计 40 MiB 与 6400 万像素，只收 PNG、JPEG、GIF、WebP；有一张不行就抛错，点名第几张
function readImages(
  refs: readonly string[] | undefined,
  callCtx: Parameters<typeof takeAttachments>[1] & { signal?: AbortSignal },
  services: Parameters<typeof takeAttachments>[2] & { storage: Pick<BoundStorage, 'stat' | 'readFile'> },
): Promise<SourceImage[]>; // SourceImage：{ body, contentType, width, height }
// 工具参数里写的引用：[图片: … | ref:…] 取出其中的，ref: 前缀去掉，其余取原文；takeAttachments 对 refs 逐个做
function attachmentArg(input: string): string;
// 能取时交还还要过取用判定的会话（没有的是空列表），不能取时没有
function attachmentInScope(
  target: string,
  call: AttachmentScopeCall,
  deps: AttachmentScopeDeps,
): Promise<readonly string[] | undefined>;
// owner 在这个会话里能不能取这份会话附件：给 owner 的界面签发下载句柄用，同步、不读历史
function attachmentForOwner(
  target: string,
  sessionId: string,
  sessionManager: Pick<ServiceSelection<SessionManagerService>, 'present' | 'use'>,
): boolean;
function attachmentRef(input: string): string | undefined;          // 网址原样；存储地址规整；相对路径、本机路径等不收

/** 一次调用：所在的会话 */
interface AttachmentScopeCall {
  sessionId: string;
}
/** 由调用方按这一次调用给 */
interface AttachmentScopeDeps {
  sessions?: Pick<SessionManagerService, 'getSession' | 'listSessions'>; // 会话管理在场才给
  history: (sessionId: string) => Promise<readonly Message[]>; // 记忆不在时为空；第一方取最近 200 条
}
```

- **判法**：只认会话附件目录（`attachments:/<会话目录>/`）里的，能取时交还还要过取用判定的会话（没有的是空列表），不能取时没有。会话附件目录里的文件按目录名在本会话树（根会话加它的全部子会话）与会话表里反查会话；目录名按 api-reach 的 `foldPath` 折叠比：只差大小写或折叠后相同（如 `ſ` 与 `s`）的写法在大小写不敏感的卷上是同一个目录，只差组合与分解写法的在 macOS 的卷上是同一个目录。目录名有损，几个会话撞同一个目录时取并集。会话管理不在时会话树只有调用所在会话自己，也没有会话表可查。
  1. 反查出的会话都在本会话树里，或等于调用所在会话历史里系统记下的引用：能取，没有要判的。先比目录，不中再读历史。
  2. 反查出本会话树以外的会话（与本会话树的目录撞名的也算）：交还这些会话，都要过取用判定，本会话树的不交。一个会话都反查不到（会话已删）时不能取。
  3. 不在会话附件目录下的存储地址（工作区、数据目录等）：不能取，调用所在会话历史里记过的也一样。本机文件写真实路径，不经本判据（见下面「本机文件」）。
- **第一方的判据**：发附件、看图、转写、读文件、画图、取文件与出站转换按这一次调用调 `attachmentScopeOf`：交还的会话每个换成会话管理读的判定（api-session-manager 的 `accessOf`，动作是读，当前会话是调用所在会话；规则见 [session-manager 服务](./session-manager.md#_2-8-对别的会话做事)），不看身份。发附件、看图、转写（`touches` 声明 `session:read` 与 `local:read`）、读文件与画图（只声明 `session:read`）的工具经 `takeAttachments` 把交还的判定交给工具调用上下文的 `approveFor`（网址、data URI 与没引用图的交空列表），门槛与出卡由权限守卫判（见 [api-tools](../api/api-tools.md#toolcallcontext)）：要取的别的会话的附件都在范围内时按范围内门槛，否则按普通门槛、要确认，门槛不够与要确认的出卡；过了才读，没过回守卫给的原因。没有可挂审批的调用的（回复里的标记）只认判定全部在范围内（判定的 `inRange`）的，或这一轮的人都是 owner 的。取文件（plugin-tool-system 的 `file_take`）把会话里收到的文件取进本机，比发进群严：别的会话的同样只认在范围内的或这一轮的人都是 owner 的，别的直接拒、不出卡；认了的按普通门槛、要确认（交给 `approveFor` 的判定不算在范围内），与写进本机的位置的判定在一张卡上。自己写取会话附件的工具也用 `takeAttachments`，在 `touches` 里写 `session:read`。
- **界面下载句柄**：`attachmentForOwner` 给会话服务签发下载句柄时判，读者是 owner：按目录名反查出的会话要么在本会话树里，要么经会话管理读的判定（`accessOf`）判得出来历，不看在不在范围内；本会话树以外的每个都要判得出，一个都反查不到时不能；签发是同步的，不读历史；不是会话附件目录下的地址回 `false`。
- **本机文件**：`send_attachment`、`analyze_image` 和 `transcribe_audio` 的 `path` 写真实路径（绝对，或相对会话的当前目录），与文件工具一样按读交触及的判定（api-storage 的 `localCall`，见 [api-storage 的本机文件视图](../api/api-storage.md#本机文件视图)），判定经 `approveFor` 交权限守卫，过了经存储的本机文件视图读。`send_attachment` 先看大小（最多 100 MiB）、读出后按文件头核对（`kind` 为 `file` 的不核，任何格式照原样发），再经会话附件服务拷进调用所在会话的附件目录发出，发出的附件、结果里的 `ref` 与记进历史的是拷贝的存储地址，之后按它重发、看图或转写走本判据；拷贝随会话附件的清理与保留期删。回复里本机路径的标记见下面「出站转换」。
- **历史引用**：判据读历史时只读结构化字段，即入站附件清单（metadata 的 `Attachments` 各项的 `ref`）与发出的附件（`SentRef`），不读正文里的 `[图片 | ref:…]`：群友能打出伪造的占位符。目录按整棵会话树比，历史只取调用所在会话；历史只对会话附件目录里的算能取、没有要判的，不在会话附件目录下的照第 3 条。
- **规整**：`attachmentRef` 消 `.`、`..`，带反斜杠的不收（有的系统按目录分隔解析它），盘符路径（`C:/…`）按本机路径不收，相对路径（`attachments/…`）不是存储地址、不收；网址按 api-storage 的 `isWebUrl` 认（`http://`、`https://`，协议名不分大小写），原样交出。判据先规整 target，调用方读的也应是规整后的那个。
- **出站转换**：plugin-image-sender 在 `outbound:dispatch` 上处理带 `markup` 的正文（她的回复）里的 `<image|video|record url="…"/>`（`url` 的值按配对的引号取，同 onebot 适配器：双引号里可以有撇号，单引号里可以有双引号），把两种地址转成附件。存储地址（`attachmentRef` 规整出存储地址的，`base64://…` 也按根名 base64 的存储地址算）与发附件、看图和转写工具共用判据，只认判定全部在范围内的，或这一轮的人都是 owner 的，判定按出站的目标会话。本机路径（不是网址、存储地址，也不带别的协议名；盘符路径算）按回复所在的那一轮签发触及的凭据、按读判（相对路径接在凭据的当前目录后），出不了卡：判定没有要问的，且这一轮的人都够 `send_attachment` 的范围内门槛（0 级，封禁的不够；不看 owner 对它的覆盖）才读，拷进目标会话的附件目录；权限服务不在时判不了门槛，不转。回复所在的那一轮这样取：在 `agent:turn:before` 按回合 id 记下这一轮输入的引用（插进来的输入会追加上去），回复按它的 `turnId` 取回，用那时的输入经 api-authority 的 `originTurnOf` 拼出这一轮；认不出这一轮的出站（不是回合里的回复）按目标会话里没有人（空名单）判。受众只有 owner 的会话同样过判定。再与 `send_attachment` 一样按文件头核对，都过了的摘出来转成同类附件，送达之后与别的附件一样由 message-archive 记进会话历史。只摘掉转成了附件的标记：没过判定的、读不出的（如 `base64://…`）与不是对应媒体的，和别的写法（网址、`file://`、data URI 等）一样留在正文里交给适配器：onebot 只发网址的，下载、核对文件头后内联，其余去掉并报投递失败（见 [onebot 适配器的「出站正文」](../plugins/plugin-adapter-onebot.md#出站正文)）；WebUI 与终端不解析标记，按原文显示。摘掉标记后两边的文字拼成的新标记同样留给适配器，它在解析出的消息段上判。没装 plugin-image-sender 时她回复里的会话附件与本机文件发不出。
- **会话目录名**：判据与会话附件服务用同一个 `sessionDirName`（见上节），按地址的第一段比对。

判据按目录约定判归属，不是隔离，见 [安全模型的「会话附件的判据」](../concepts/security-model.md#会话附件的判据)。

---

## 2. 谁提供 / 谁消费

### 提供方

| 包 | 角色 |
| --- | --- |
| `@aalis/plugin-media` | 唯一的 `media` 服务提供者兼调度器。内置 LLM-as-Processor adapter，自动把所有在 `capabilities` 里声明了 vision/audio 的 LLM 包成 `MediaProcessor`（name 格式 `llm:${contextId}#${cap}`，cap 为 vision 或 audio），识图只用看图设置里选的那个模型的；同时把核心 `asr` 服务的每个 provider 桥接成 cap=`audio` 的 processor（name 格式 `asr:${contextId}`）。 |
| `@aalis/plugin-asr-whisper-cpp` / `@aalis/plugin-asr-openai` | 不直接 provide `media`，而是 provide 核心 `asr` 服务（`subsystem='media'`）。media 会自动把它们纳入 audio 池。写一个音频 backend 就写成 `asr` provider，见 [§4](#_4-写一个-provider)。 |

### 典型消费点

| 包 | 调用 | 说明 |
| --- | --- | --- |
| `plugin-media`（自身挂在输入阶段的中间件） | 开始这条的处理 | 经 `buildInputMiddleware` 挂到 `agent:input:before`；只等语音、视频，图不在这里等（要识图模型描述的由 agent 带着这一轮等）；agent 停下（钩子数据的 `signal` 断开）时不再等，这一次处理照样做完 |
| `plugin-trigger-laya` 判定前等附件识别 | 先看 `media.present`，再 `media.use.processMessage(msg)` | 模型判定前等识别落定，命中存档一到就开始的那一次（没一到就记的由它开始）；之后输入阶段的中间件与归档不再识别第二遍 |
| `plugin-file-reader` | `media.use.describeImage(uri, { detailLevel: 'detailed', signal: stop })` | 识别 DOCX 内嵌图：先看 `media.present`，在场时才让解析的子进程交回图片 |
| `plugin-image-sender` | `media.use.describeImage(url, { detailLevel: 'casual' })` | 给候选图打描述以挑图 |
| `plugin-adapter-onebot` | `media.use.lookupDescription(url, sessionId)`、`describeImage(ref, { background: true, sessionId })`、`describeVideo(ref, { sessionId })`、`transcribe`、`recognitionTimeoutMs` | 引用消息里的图只复用缓存、不触发识别；合并转发里的媒体先存成这个会话的附件，再按后台识别，渲染时带引用；转发里的媒体识别一次展开共用 `recognitionTimeoutMs`，到时没识别完的按识别失败处理 |
| `plugin-message-archive` | `media.present` → `media.use` | 一到就记下一条入站之后开始识别它的附件（不等）；归档入站时对同一条消息（同一个对象或它的展开拷贝）调 `processMessage`（命中一到就开始的那一次，没开始的从这里开始），不等它，落定之后补上描述；补记漏掉的入站写进历史之后，在后台对带附件的逐条调 `processMessage`（不论哪个会话，一条落定了才开始下一条），落定之后补上描述；她发出的网址图片与视频记进历史之后，在后台调 `describeImage`（带 `background` 与会话）/ `describeVideo`（带会话）补描述（见 [plugin-message-archive](../plugins/plugin-message-archive.md)）；`uses optional:['media']` |
| `plugin-agent` | `media.present` → `media.use.turnImages(msg, acceptsImages)`、`processMessage(msg, options?)` | 探测 media 是否在场：在场时当轮图片原样透传（交不交、什么形态由 media 的 `agent:llm:before` 中间件按看图方式定），缺席时自行兜底；开轮这一批里 `turnImages` 说要等的，归档之前带 `options.turn`（这一轮的回合 id 与主模型能不能看图）等描述写回；插进这一轮的只取不用等的，不在插入点等；看不了的把 `note` 写进另一块系统消息交给模型、记一条 error。这一轮要等的识别由 media 报成这一轮里的一步 |

---

## 3. 服务模型背景

有三条前提对使用 `media` 是必要的：

- DI 按**名字**解析，每个消费方只选中一家 `media`：本插件偏好 > 全局偏好 > priority > 位次。0.5.0 起**没有** capability-based 的服务选择——capability 概念活在 `MediaProcessor.capability`（实例内部池）里，不是 DI 的选择维度。见 [docs/concepts/service-model.md](../concepts/service-model.md)。
- 业务句柄 **`media.use` 是活的**，选择、缺席与固定同一家的规则见 [选择层与业务层](../core/context.md#选择层与业务层)。
- manifest 的双源（`package.json` 里的 `aalis.service` 与模块导出的 `uses`、`provide.use` 发布的服务）需要保持一致。见 [docs/concepts/manifest-metadata.md](../concepts/manifest-metadata.md)。

---

## 4. 写一个 provider

先决定走哪条路：

| 你的 backend 是… | 怎么接入 |
| --- | --- |
| **vision / audio 的 LLM** | 只要你的 LLM provider 在 `capabilities` 里声明了 vision/audio，`plugin-media` 的内置 adapter 会懒扫描并自动把它包成 `MediaProcessor`。看图的要在看图设置里选它做识图模型或后台识图模型才会用到。别的图像识别服务（如自建 OCR）同样写成在 `capabilities` 里声明 vision 的 LLM provider。 |
| **音频转写 backend**（whisper / 云 ASR） | 写成 `asr` provider，实现 `ASRService`（`@aalis/api-asr`，单方法 `transcribe`）。media 会自动把它桥接进 audio 池。可参考 `plugin-asr-whisper-cpp`。这是首选做法——它能同时被「直接消费 `asr`」与「经 media 调度」两条路用到。 |

### 4a. 不要重新 provide `media` 服务

`media` 调度器只应有一个实现（`plugin-media`）。你**不要** `provide.use(media, ...)`——那会和官方调度器争抢同名服务，消费方选中哪一家随之不定。你要做的是写一个能看图或能听的 LLM provider，或者**写一个 `asr` provider**。

### 4b. 写一个 `asr` provider（音频 backend 首选骨架）

```ts
import { asr } from '@aalis/api-asr';
import type { ASRService } from '@aalis/api-asr';
import { definePlugin, provide } from '@aalis/core';

export default definePlugin({
  name: '@aalis/plugin-asr-xxx',
  uses: { provide },
  apply({ provide }) {
    const impl: ASRService = {
      async transcribe(input) {
        return { text: '', language: input.language, meta: { model: 'whisper-xxx' } };
      },
    };
    provide.use(asr, impl, { priority: 0 });
  },
});
```

上例在 `package.json` 中声明以下服务清单。

```jsonc
{
  "aalis": { "service": { "provides": ["asr"], "required": ["provide"] } },
  "keywords": ["aalis", "aalis-plugin"]
}
```

契约包本身（`api-media`）的 `keywords` 是 `["aalis","aalis-api"]`——契约包不打 `aalis-plugin` 词，不会被当作插件加载。

---

## 5. 标准消费写法

```ts
import { media } from '@aalis/api-media';
import { definePlugin, optional } from '@aalis/core';

export default definePlugin({
  name: '@aalis/plugin-my-feature',
  uses: { media: optional(media) },  // media 是可选增强时
  apply({ media }) {
    async function describe(url: string): Promise<string> {
      if (!media.present) return '未启用 media 服务';
      try {
        // 结果为空时返回空串；识图模型用不了与识别出错时抛出
        const desc = await media.use.describeImage(url, { detailLevel: 'casual', hint: '挑出有猫的图' });
        return desc || '（识别失败）';
      } catch {
        return '（识别失败）';
      }
    }
    // …把 describe 接到工具或指令上
  },
});
```

几个要点：

- 消费可选服务时先看 `media.present`。服务在时可直接调用 `media.use.describeImage` 等必需方法。
- **只复用缓存、不触发识别**：对引用消息里的图，OneBot 适配器只调 `lookupDescription(url, sessionId)`（按这个会话的后台识图模型与识图模型查），未命中就保持 `[图片]` 占位，不会主动消耗 vision token。
- **错误边界**：`transcribe`/`describeVideo` 内部做了 try/catch，失败返回 `undefined` 或空串而非抛错，调用方按「空 = 降级」处理即可；例外是中止的转写（调用方给的 `signal` 断开，或 media 停用、停机），`transcribe` 抛中止原因，不当成转不出。`describeImage` 不同：识别结果为空时返回空串，带 `background` 的在关了生成描述或后台识图、看图方式是不识别、后台识图模型用不了时也返回空串（模型用不了的同一原因只告警一次），动图抽不出帧时按整图识别；不带 `background` 的在看图方式是不识别、识图模型用不了时抛出原因；识别过程出错（识别模型调用失败、图取不到等）时直接抛出，调用方需自行 try/catch。
- **顺序识别更稳**：本地视觉模型多为单实例串行，`plugin-image-sender` 显式逐张识别而非并发，避免它们互相排队又同时超时。

---

## 6. 能力 / 风险 → 影响

### detailLevel 四档（`describeImage` 专用）

| `detailLevel` | 语义 | 实现 |
| --- | --- | --- |
| `'casual'` | 简洁日常（≤200 字、识梗、不列点）——聊天截图/表情包 | 直接用 `cfg.vision.prompt \|\| DEFAULT_VISION_PROMPT` |
| `'detailed'` | 详细识别（不限字数、信息密度高的图） | `DEFAULT_VISION_DETAILED_PROMPT` |
| `'professional'` | 专业题目（严格 LaTeX、几何坐标、反幻觉）——数理化题 | `DEFAULT_VISION_PROFESSIONAL_PROMPT` |
| `'auto'`（默认） | 单次推理自路由：模型看图自判类型并按类型给相应详略（拿不准按文字密集图完整识别） | `cfg.vision.prompt \|\| DEFAULT_VISION_AUTO_PROMPT` |

服务按这四档为静图和抽不出帧时退回整图识别的动图选择提示词，每次识别只调用一次模型。`cfg.vision.prompt` 只覆盖 auto 与 casual 两档。动图抽出帧时，服务使用 `video.animatedPrompt`，留空时用内置多图模板。

### 描述缓存

服务用 `@aalis/util-bounded-map` 缓存最多 5000 条描述，满时淘汰最久未用的条目。每条描述从最近一次写入或命中起保留 30 天。快照只保存键和值，服务读回快照时为恢复的条目重新计时。值只存裸描述，ref 标记等包装由各消费点重建。键先按识别它的模型（模型条目 id）分开，前台与后台的识图模型各存各的，换了模型不拿别的模型写的描述；再按来源取：

- **存储地址**：会话附件以文件名里的内容哈希（[`contentHashOf`](#会话附件)）为键，跨会话复用；文件名不带内容哈希的会话附件与别的存储地址，以存储地址为键。只认会话附件的文件名：别的存储根与网址不按文件名认（图床直链也有这种文件名）。
- **带会话语境的描述**（开启 `contextHistory` 后识别出的）：只以识别时那个会话附件目录下的存储地址为键，只在本会话命中；来源（经下文的别名）落不到本会话附件目录下的不记、不查。按网址或 data URI 来的图在别的会话落过盘之后，别名指到那边，回到本会话时再识别一次。
- **网址**按完整来源区分。入站识别、`describeImage` 和 `describeVideo` 读取有别名的图片或视频时，服务优先读别名指向的落盘文件。文件读不到时服务从网址取，网址内容可能变化，本次描述不进缓存。
- **data URI** 按图的内容的摘要（`sha256:<十六进制>`）区分，不把图的内容存进键里（整段 data URI 可达数 MB）。看图工具按 `path` 读的本机图也按 data URI 交给识图，同样按摘要。服务在落盘后登记别名。

**快照与清理**：缓存防抖落盘到 `data:/media/descriptions.json`，启动时只用剩余容量补入内存里尚无的条目，优先保留启动期间写下的描述。清理会话描述后，清理前开始的识别不能再写入该会话所清类型的地址键。本插件这次激活关掉时落盘一次，停用后晚到的识别结果不回写消息和描述缓存，下一次激活灌回时重新开落盘，关掉之前发起的灌回读完时不开（缓存是模块级共享的，不由已关掉的激活写快照）。快照收来源是落盘的两种键的：内容哈希键（不带会话语境的描述，跨会话共享），以及存储地址键（带会话语境的描述；文件名不带内容哈希的会话附件与别的存储地址上的描述）；网址与 data URI 的摘要做键的条目不落盘。灌回时只收带模型的键，别的查不到、不收。本插件参与 `memory:clear`，按所选类型清理，图片、视频各回一行、各标 `type`：`describeVideo` 写入的视频描述归 `video` 类型（只看画面的键带 `#video` 后缀，启用音轨转写、又有能转写的模型或语音识别服务的带 `#videoasr` 后缀），其余描述（静态图、动图）归 `image` 类型；别名按落盘地址的扩展名归类，视频格式的归 `video`。`/clear all` 清空所选类型的内存条目与别名，清理前开始的识别也不能再写回这些类型的缓存，包括先清过会话的共享哈希键，两类都清时删掉快照文件，只清一类时重写快照、另一类留在其中；会话级 `/clear` 与删除会话只删键与别名以这个会话的附件目录 `attachments:/<会话目录>/` 开头的。只要快照还在，服务就重写它，即使要清的描述在内存里已过期。内容哈希键跨会话共享、无法归属到某个会话，会话级清理不删；视频描述不带会话语境、以内容哈希为键，会话级清理删不到。附件文件本身由会话附件的提供者清（见[会话附件](#会话附件)）。启动时读快照失败（文件不存在以外的原因）的那次运行不写快照，此时会话级清理只能清内存，回执报失败；`/clear all` 照样删掉快照文件（只清一类时也整份删掉，读不出旧快照就无从只删一类），此后本次运行的会话级清理不再报失败（磁盘上已没有会在重启时恢复的描述）。描述清理排到时本插件这次激活已开始关闭的（清理途中关掉，或关闭途中才进来的清理）不清，回执报失败并带上原因：关闭要停掉落盘，之后的清理改写不了快照。

**来源 → 落盘 ref 别名**：网址与 data URI 本身不是存储地址，落盘后才有存储地址。落盘方在落盘成功时登记一次「来源 → 落盘 ref」别名——本服务的 `cacheImageRef` 落 base64 data-URI 时自登记，服务外的落盘方（适配器把 QQ 媒体直链落进会话附件）经 `rememberDescriptionAlias(source, landedRef)` 登记。此后服务按落盘地址查找和保存描述——**OneBot 引用消息只拿得到原始 URL**（适配器那条路径只查缓存、不主动触发识别）时经此命中，同一张图换来源进来也不重认，描述还进得了快照（快照不收网址与 data URI 的摘要做键，见上段）。别名按来源相等命中（data URI 按它的摘要）；QQ 直链里的 rkey 是访问密钥，定期轮换但不改变文件，适配器登记时同时登记剥掉 rkey 的键，引用消息查询时也按剥掉 rkey 的键再查一次，轮换后仍命中。带会话语境的描述只在别名指到本会话附件目录时经原始来源命中；适配器按原始来源查（`lookupDescription`）只查不带语境的描述。别名表纯派生、不落盘，重启后由新一轮落盘重新登记；键空间不变，别名只把来源映到落盘地址的键。登记之前已按原始来源串写入的条目不迁移（窄场景，代价只是多识别一次）。

`describeImage` 只在无 hint 时读写缓存——**带 hint 不进缓存**，因为不同意图的结果不同。`describeVideo` 带 `hint` 时也跳过缓存的读取与写入。缓存按详略档分键：`'auto'`（默认）与不带前文的到达识别共用同一条，`casual` / `detailed` / `professional` 各自一条（否则「详细分析」会直接命中到达时写下的简述）；档位后缀加在来源键之后，别名与跨会话共享对各档同样生效，快照也一并落盘。空串不写入；视频取不到、抽不出帧时写进描述位的失败说明也不写入，下次照样重试。视频的画面与音轨里有一段这一次没识别出来时（没抽出帧、识图没返回内容、有音轨但没抽出来、转写出错、听语音的模型没返回内容、轮到转写时处理器已不在），服务照旧交出另一段，这次的描述不写入，下次重新识别；没有音轨的、语音识别服务回了空文字（没有人声）的照样写入。`describeVideo` 要不要转写音轨在查缓存时定一次，识别途中提供者上线、下线都不改。动图抽出了帧、识图没返回内容而退回整图识别的，那次的描述同样不写入；抽不出帧（如缺 ffmpeg）而退回的照样写入。`lookupDescription`/`rememberDescriptionAlias` 则暴露给适配器做手动复用与别名登记；`lookupDescription` 先按这个会话（不给时全局层）的后台识图模型查，没有再按识图模型查。

### storage URI 用法（provider 与调度器都要懂）

服务按以下顺序判断图片来源。

1. `http(s)://` → 原样保留（下载经网络服务的 `fetchUntrusted`，见下）。
2. `isStorageUri(data)` 命中（即 storage 路径，含 `data:/...`，适配器已落盘）→ 原样保留。
3. 否则若是 base64 data-URI（可带 MIME 参数），解码后经会话附件服务写进这条消息所在会话的附件目录（来历记这条消息的平台与发来的人；会话附件服务不在时这一张落盘失败），并登记上节的「来源 → 落盘 ref」描述缓存别名。

落盘后的引用写进描述位；正文里已有这个引用的（适配器落盘后按消息段写下了引用）不再重复写。第 3 种落了盘的，地址另写在附件的 `ref` 上，message-archive 的附件清单按它记（不读描述）。服务把图片描述和视频识别文字（含音轨转写）另写在对应附件的 `description` 上，存档的附件清单照记。只留引用和识别失败时不写这个字段。

::: warning 先问 isStorageUri，再问 startsWith('data:')
`data:/images/x.jpg`（storage 根 `data`）与 `data:image/png;base64,...`（浏览器 data-URI）只靠冒号后是否紧跟 `/` 区分。先判 `startsWith('data:')` 会把存储地址 `data:/images/x.jpg` 误判成 data-URI。完整文法见 [docs/concepts/storage-uri-grammar.md](../concepts/storage-uri-grammar.md)（§3 `data:/` 与 data-URI），它直接以本服务为示例。
:::

临时帧与下载产物经 `proc.makeTempDir` 加 `tmp.uri` 写盘，用完 `cleanup`。

### SSRF：所有远程下载经网络服务的 fetchUntrusted

由 LLM 或用户输入触发的 URL 下载是 SSRF 高危面（`169.254.169.254`、`127.0.0.1`、`10.0.0.0/8`）。`plugin-media` 一律经 [network 服务](network.md) 的 `fetchUntrusted` 下载：目标与每一跳按出口策略判，按本插件实例的出口连出去；插件自己另加 20 MiB 体积上限与 15s 超时。读到图片的字节才交给识别模型或主模型，网址不交给它们的提供方去取。见 [docs/concepts/security-model.md](../concepts/security-model.md)。

::: warning backend 自行下载也必须经 fetchUntrusted
你写 backend 时若要自己下载远程媒体，声明 `network` 并经它的 `fetchUntrusted` 下载，不要裸调 `fetch`。
:::

### authority / 隔离

`media` 服务本身不挂 authority 的权限声明——它是输入预处理链路上的内部增强，调用语境（agent / 工具）由各自的 authority 把关。

不过落盘的图按会话分目录（会话附件 `attachments:/<会话目录>/`），识别时拼的对话上下文也只读当前会话历史。

`analyze_image` 和 `transcribe_audio` 读存储里的文件之前都过[附件判据](#附件判据)，读出后按文件头认格式。看图只接受图片，转写接受音频和视频。转写工具对本机文件与会话附件先查大小，超过 100 MiB 不读。provider 实现新的存储路径时，应延续按 session 隔离，不要跨会话泄漏。

### storage 不是沙箱

media 经 `storage` 写临时/缓存文件，但 storage 只是命名根加权限位，**不是进程级隔离**；ffmpeg 子进程经 `process` 服务运行，同样不是沙箱。详见 [docs/services/storage.md](./storage.md) §6 与 [docs/services/process.md](./process.md)。

---

## 7. 边界与注意事项

- **运行时依赖**：媒体插件在 `apply()` 里调用 `setMediaRuntime({ proc, storage, network })`。进程、存储、网络三项都是必需依赖。其他插件按需在自己的 `uses` 里声明依赖。
- **audio.prefer 下拉打开时现算**：静态的只有「自动」，其余由 `media` 经贡献点 `webui:options` 的来源 `media-audio-processors`（字段的 `dynamicOptions`）交，列此刻的语音识别服务与能听的模型。新装语音识别服务、换了能听的模型，或模型的能力就地改了（模型插件重新发现、换了账号）之后，再打开配置页就是新的。
- **语音没转写出文字时，描述位分开写**：
  - 语音识别服务回了空文字：`[音频] 没有转写出文字，可能没有人声`。
  - 听语音的模型回了空响应：`[音频] 识别失败（识别模型没有返回内容）`。这不等于没有人声，为什么空看日志里的结束原因（`finish=`）与输出用量。
  - 没有能转写的模型或语音识别服务：`[音频] 识别失败（没有能转写音频的模型或语音识别服务）`。
  - 语音没取到：`[音频：获取或识别失败（<原因>），内容未知]`，原因如「音频没取到（<主机名>）：上游返回 404」。
  - 转码、转写出错或到了识别时限：`[音频：获取或识别失败，内容未知]`。
  - 视频没取到的写法与语音相同，画面与声音都没识别出来的同样分开写：转写出错、识图模型回了空响应的写 `[视频：获取或识别失败，内容未知]`，听语音的模型回了空响应的写 `[视频] 识别失败（识别模型没有返回内容）`；没有识别画面、声音里也没有转写出文字的写 `[视频] 画面没有识别，声音里没有转写出文字（可能没有音轨或没有人声）`；帧或音轨没抽出来的写可能缺少 ffmpeg。
  - 存档把这些说明与语音的转写写在附件的引用后面，引用留着，之后按需再听、再看（见 [plugin-message-archive](../plugins/plugin-message-archive.md)）。
  - 识别失败的原因写在 `media:processed` 报告对应项的 `error` 里。没有人声不是出错：不写 `error`，识别的那一步也不报出错。
- **输出上限只防失控**：LLM processor 的识图（`vision.maxTokens`）与转写（`audio.maxTokens`，思考与正文共用）留空时使用模型自己的输出上限。提示词里的字数要求只作引导。模型在上限处停下（模型插件报的结束原因 `finishReason` 是 `length`）时，描述与转写末尾带「（已在长度上限处截断）」；写到一半被服务商的内容审查拦下（`content_filter`）时，末尾带「（已被服务商的内容审查截断）」。两种都不重试、不按字数再截，写进正文与描述缓存的都是带标记的这一句。标记目前按原文语言，与识图提示词一致。
- **图片是「看图方式 + 两个识图模型 + 两个开关」**：看图方式与识图模型见 [§1 的「看图方式与识图模型」](#看图方式与识图模型)；主模型能不能看图按 agent 交来的 `acceptsImages`（`agent:llm:before` 与工具上下文的，agent 按这一轮的模型在模型服务登记的能力填），识图模型能不能看图按模型服务登记的能力，media 不按模型名猜。端点没报告看图能力的模型（如经中转站接入的）要看图，在模型服务的「单模型能力覆盖」（`modelCapabilities`）里给它写上 `vision`。`vision.recognizeOnArrival`（生成描述，默认开）决定生不生成描述——开着时图一到就识别落描述，描述进档案与向量库、可被召回，被吞掉的消息也留记忆；关掉则档案只留指针 `[图片 | ref:…]`，主模型需要时经 `analyze_image` 按需看，代价是图片内容不可被检索召回。`vision.background`（后台识图，默认开）关掉时只识别要她回的那一轮要描述的图，别的只留指针。当轮附件里的图等不等描述：交原图的不等，原图交给主模型，描述落定后由存档补进聊天记录；要识图模型描述的由 agent 在归档输入之前等描述写进正文再交给她。语音、视频由输入阶段的中间件等。音频直通（`audio.mode='passthrough'`）时，消息自己带的语音附件到达后保留原件、不自动转写，仍可用 [`transcribe_audio`](../plugins/plugin-media.md#工具) 按需转写；合并转发里的语音不同：适配器把转发展开成文字，原件到不了主模型，有能转写音频的模型或语音识别服务时照样转写（见 [onebot 适配器的「附件与图片」](../plugins/plugin-adapter-onebot.md#附件与图片)）。
- **识图模型用不了时**，服务只写不带描述的引用，内联图到时还没存好就不写引用。要描述的那一轮交给主模型的正文另接一行原因（见上）。识别失败或返回空串的，引用照留，后台写「获取或识别失败，内容未知」，前台写「获取或识别失败（<原因>），内容未知」。识图模型用不了时 plugin-media 向 doctor 报 `service/media.vision` 警告。
- **识别时限**的计时规则见[看图方式与识图模型](#看图方式与识图模型)，各次时限都包括等待内联图落盘。到时服务不再等待或开始落盘，保留已有引用；缓存命中的描述照用，没取得引用时只写描述。即使没有识图模型也不再等落盘。服务中止还在识别的请求，不再启动后续识别，也不采用迟到的结果，未完成的识别按失败处理：后台在描述位写「获取或识别失败，内容未知」（已有引用的图带引用），在 `media:processed` 报告对应项的 `error` 写「识别超时（N 秒）」，每项记一条告警。`analyze_image` 和 `transcribe_audio` 不受此限。平台适配器展开合并转发时，内部的图、语音和视频也按这个上限计时，到时停止等待并中止识别。
- **交描述时不向主模型交图**：识别是识图模型的职责，结果已作为文字拼进消息正文，交描述（或看不了）时出口把这一轮各条 user 消息的 `images` 清空。再把原图递一份给主模型等于同一张图识别两遍——实测一张 57KB 的图额外多花约 1,090 token、4.7 秒预填充。`analyze_image` 这时返回文字描述（看不了时返回原因）。
- **交原图时动图一律抽帧**：出口（`agent:llm:before` 中间件）把动图抽帧为多张静图（帧数上限 `animatedImage.maxFrames`）再交给主模型——主流视觉 API 对原始 GIF 只读首帧或拒收，抽帧是让「动」被看见的唯一通用形态。是不是动图按来源的字节判：视频容器，或多帧的 GIF、APNG、动态 WebP；单帧 GIF 按静图。网址来源的先下载下来判；静图按读到的字节转成 data URL 交出，类型取判定结果，读不到字节的图不交给模型；抽不出帧的动图整张不交。交不出的在这条消息的正文后面另起一行写明几张、为什么，记一条 error。变换作用于这一轮各条带图的 user 消息（agent 只给这一轮的输入挂图，历史消息不带图）与工具交回的图，同一份 `images` 数组只处理一次（成败皆不重来），dryRun 估算轮跳过。`analyze_image` 交原图时把图随工具结果交出（`ToolExecutionResult.images`，同一出口规范化与抽帧），不经识图模型。
- **交原图必须过形态规范化**：适配器给 `attachment.data` 的是落盘的存储地址（`attachments:/…`），而 provider 只认 data URI / http / `file://` / 绝对路径。存储地址原样交出会被当作 base64 送出去，触发 `illegal base64 data at input byte N`（整轮请求 400）。服务按文件头确定静图类型，用读到的字节生成规范的 base64 data URL。只有已经符合输出格式的 data URL 才会原样交出。服务跳过无法交付的单张图片，按上一条写明原因、记 error。规范化出的静图还要过一道关：按文件头只交 PNG、JPEG、WebP 与 GIF（data URL 写的类型不看），每张解码后至多 20 MiB，文件要完整、任一边至多 8000 像素（截断的与边太长的图服务商照样拒收），过不了的同样不交；动图抽出的帧保持源图的宽高，同样过这道关，一帧不过整张不交。工具结果里的图（主模型能看图时 agent 挂在 tool 消息上）也经这个出口变换一次，固定按交原图，不看看图方式。
- **描述缓存跨会话共享是有条件的**：缓存键取落盘文件名里的内容哈希，同一张表情包跨群只识别一次；但当 `contextHistory` 开启、描述里掺进了本会话的对话语境时，键只取本会话附件目录下的存储地址，只在本会话内复用——否则 A 群的语境会随描述串到 B 群。缓存有快照落盘（`data:/media/descriptions.json`），进程重启不必重认。
- **视频识别**使用后台识图模型描述关键帧，输出上限取 `vision.maxTokens`。服务取完帧和所需的音轨就释放临时源文件，再交给模型识别。只看帧（不转写音轨）却没有能用的后台识图模型时，服务跳过这个视频的物化与抽帧，接着处理后面的附件。
- **视频识别失败**：`processMessage` 在入站消息的描述位保留失败说明。`describeVideo` 记录 warn 并返回空串，调用方不把失败原因当作视频描述。

---

## 8. 交叉链接

- 概念：[service-model](../concepts/service-model.md)（DI 按名仲裁、无 capability 选择）｜[lazy-service-access](../concepts/lazy-service-access.md)（业务句柄是活的）｜[manifest-metadata](../concepts/manifest-metadata.md)（aalis.service 与 definePlugin 双源）｜[storage-uri-grammar](../concepts/storage-uri-grammar.md)（`data:/` 与 data-URI 区分，直接引本服务为例）｜[security-model](../concepts/security-model.md)（SSRF / fetchUntrusted）｜[message-llm-pipeline](../concepts/message-llm-pipeline.md)（附件占位符 `[图片 | ref:…]` 的文法）。
- 服务：[storage](./storage.md)（落盘后端，非沙箱）｜[process](./process.md)（ffmpeg 子进程）｜[llm](./llm.md)（vision/audio LLM 自动成 processor）｜[message](./message.md)（`MessageAttachment` / `IncomingMessage` 类型源）｜[agent](./agent.md)（输入阶段的钩子 `agent:input:before` 由它驱动）。
- 相关契约包：`@aalis/api-asr`（音频 backend 首选契约）。
