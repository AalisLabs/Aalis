# asr 语音识别服务

把「单条音频附件 → 文本」抽象成核心可替换服务。消费方经 `asr.use` 调用本插件选中的那一家后端（whisper.cpp / 云 ASR / 兼容 OpenAI 的网关），无需感知具体实现。

- 服务注册名：`'asr'`（消费方经 `asr.use` 调用）
- 契约包：`@aalis/api-asr`（`packages/api-asr/src/index.ts`）
- 参考实现：`@aalis/plugin-asr-openai`、`@aalis/plugin-asr-whisper-cpp`
- 典型消费方：`@aalis/plugin-media`（把每个 asr provider 包成 `cap='audio'` 的 MediaProcessor）

---

## 1. 契约

`@aalis/api-asr` 导出**类型、一个接口、服务描述符 `asr`（`defineService`）与 `inlineAudio`（取内联音频的内容）**，自身不注册任何运行时服务。

服务接口（`packages/api-asr/src/index.ts`）：

```ts
export interface ASRService {
  readonly model: string;                 // 此刻转写用的模型：模型名或模型文件。media 按它存转写结果，换了它的同一段音频重新转写
  transcribe(input: TranscribeInput): Promise<TranscribeResult>;
}
```

入参（`index.ts`）：

```ts
export interface TranscribeInput {
  attachment: MessageAttachment;          // 单条音频，data 是内联数据（base64 的 data URL）
  language?: string;                      // ISO 639-1，如 'zh'/'en'；不填由后端自检
  signal?: AbortSignal;                   // 调用方的中止信号：转码与识别随之停下，以中止原因拒绝；后端的超时照旧
}
```

出参（`index.ts`）：

```ts
export interface TranscribeResult {
  text: string;                                                  // 完整文本
  language?: string;                                             // 检测到的语种
  meta?: { processor?: string; model?: string };
}
```

`attachment.data` 只收内联数据（base64 的 data URL）：网址、存储地址与本机文件由调用方先读出来，provider 不下载、不读文件。provider 用 `inlineAudio(attachment)` 取内容（base64），不是内联数据的它报错。

经 `defineService` 描述符 `asr` 取得强类型（`index.ts`）：契约不给 bind，`asr.use` 就是 `ASRService` 形状的活句柄；无可用后端时 `asr.present` 为 `false`。

---

## 2. 谁提供 / 谁消费

### Provider（两个参考实现）

| 包 | 后端 | uses | priority |
|---|---|---|---|
| `@aalis/plugin-asr-openai` | OpenAI 兼容 `/audio/transcriptions`（OpenAI / Groq / 本地网关） | `required: ['config','lifecycle','logger','network','provide']`（`plugin-asr-openai/src/index.ts`） | 50 |
| `@aalis/plugin-asr-whisper-cpp` | 本地 `whisper-cli` 二进制 + ffmpeg 转码 | `required: ['config','lifecycle','logger','process','provide','storage']`（`plugin-asr-whisper-cpp/src/index.ts`） | 80 |

两者都在 `apply` 内 `caps.provide.use(asr, impl, { priority })` 注册（`plugin-asr-openai/src/index.ts`；`plugin-asr-whisper-cpp/src/index.ts`）。

### Consumer（标准消费点）

唯一的内置消费方是 `@aalis/plugin-media`。它把 `asr` 声明为可选依赖（`plugin-media/src/index.ts` 的 `uses` 里 `asr: optional(asr)`），并在 `MediaServiceImpl.asrProcessors()` 里把**每个** asr provider 包成 `cap='audio'` 的 MediaProcessor，与「具备 audio 能力的 LLM」同池仲裁（`plugin-media/src/service.ts`）：

```ts
private asrProcessors(): AsrProcessor[] {
  return this.caps.asr.list().map(e => {
    const asr = e.use;
    const name = `asr:${e.id}`;
    return {
      name,
      model: asr.model,
      capability: 'audio',
      displayName: t('asrLabel', { label: asText(e.label) ?? e.id }),
      priority: e.priority,
      // data：音频先由 media 读成的 base64 data URL，类型按文件头写，内联的也重写
      transcribe: async ({ attachment, language, signal }) =>
        (await asr.transcribe({ attachment: { ...attachment, data }, language, signal })).text,
    };
  });
}
```

音频由 media 先读好再交（下载按 media 的网络出口，时限 15 秒、上限 20 MiB），provider 收到的 `attachment.data` 是 base64 data URL，类型按文件头写，认不出的写 `application/octet-stream`；没取到的不叫 provider，原因由 media 写进描述位与日志。别的消费方直接用 `asr` 的，同样先读成内联数据。

桥接时交 media 收到的信号（media 的 `transcribe` 已把调用方的与本插件这次激活的合并，见 `callSignal`）：调用方中止、media 停用或停机时转写随之停下。它用 `asr.list()` 拿**全部** provider（不只是本插件选中的那一家；条目的 `use` 是那一家的业务句柄，`id` 是条目身份），让用户在 media 的 `audio.prefer` 里按 processor 名挑后端，再回退到按 priority 取最高（`service.ts`）。当 `name === 'asr'` 的 provider 注册/注销时，media 监听服务事件刷新候选（`plugin-media/src/index.ts`）。

---

## 3. 写一个 provider

### 最小骨架（可编译）

最小必须实现：`model` 与一个返回 `{ text }` 的 `transcribe`，加 `apply`。`language`/`meta` 可选。

```ts
import { asr, inlineAudio } from '@aalis/api-asr';
import type { ASRService, TranscribeInput, TranscribeResult } from '@aalis/api-asr';
import { definePlugin, logger, provide } from '@aalis/core';

export default definePlugin({
  name: '@aalis/plugin-asr-mybackend',
  reusable: true,
  uses: { provide, logger },
  apply({ provide, logger }) {
    const impl: ASRService = {
      model: 'my-model',
      async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
        const audio = Buffer.from(inlineAudio(input.attachment), 'base64');
        return { text: `${audio.length} 字节的音频` };
      },
    };
    provide.use(asr, impl, { priority: 50 });
    logger.use.info('asr provider ready');
  },
});
```

### 注册要点

- `provide.use(descriptor, instance, { priority, label, entryId })`（签名 `packages/kernel/src/composition/builtins.ts`）。同名多 provider 共存，消费方选中哪一家按「本插件偏好 > 全局偏好 > 优先级 > 位次」（`docs/concepts/service-model.md`、`docs/core/service.md`）。
- **priority**：普通数字，越大越优先，含义自行记载。写成插件里的常量，只作提供者之间的默认先后：参考实现用 50（云）/ 80（本地，质量更高默认更优先）。不要把 priority 开成插件配置：用户要换转写后端，设 media 的 `audio.prefer`，再开一个优先级配置，同一件事就有了两个入口。服务偏好只决定 `asr.use` 打到哪一家，media 回退时按 priority 排，偏好只在优先级相同时决胜。
- **中止信号**：`input.signal` 与本插件这次激活的信号（`lifecycle.use.signal`）合并后交给请求与子进程：调用方中止、或提供方停用、重启时都停下，以中止原因拒绝；超时照旧，谁先到按谁停。参考实现都这样做。
- **缺必填配置要抛错，不要静默 `return`**：静默返回时插件照样算启动成功，却没有发布 `asr`，用户看不到原因；抛错时插件进入 `error`，失败说明里带着抛出的那句话。参考实现的做法是抛清晰中文错误（`plugin-asr-openai/src/index.ts`、`plugin-asr-whisper-cpp/src/index.ts`）。
- 若你想被 media 的 `audio.prefer` 精确选中，注意 media 生成的 processor 名是 `asr:${contextId}`，可在 `provide.use` 时传 `label` 让 WebUI 列表更可读（media 在 `displayName` 里用了它，`service.ts`）。

### 双源元数据要对齐

manifest 是双源的（`docs/concepts/manifest-metadata.md`）：
- **源 A（运行时 DI，core 读）**：模块导出的 `uses`，与 `apply` 里 `provide.use` 发布的服务。
- **源 B（安装前披露，市场读）**：`package.json` 的 `aalis.service.{provides,required,optional}`。其中 `provides` 另有三处读者：诊断沿依赖链追根时靠它认出没在跑的插件会提供什么，管理界面的插件详情拿它与实际在提供的服务对照，包管理卸载前预判会断谁时靠它认出在启动的插件马上会提供什么。core 不读源 B；市场的依赖图对已加载的插件另读源 A 的 `uses`。两者不互相核对。

两源必须写全同一份信息，否则各自失真。典型陷阱是源 A 发布了 `asr`、源 B 却只写 `required`/`optional`（`optional`/`required`）漏了 `provides`：运行时完全正常（core 只看源 A），但 npm 市场的「装它会引入哪些服务」披露里**不会显示该插件提供 `asr`**；它停用、失败或在等依赖时，诊断认不出它会提供 `asr`，把依赖 `asr` 的插件缺的报成「没有已装的插件提供」；它在运行时，插件详情给 `asr` 标「插件包里没有声明」；在它启动时卸载，卸载前的预判漏掉依赖 `asr` 的插件。两个参考实现的 `package.json` 都已把两源写全：

```jsonc
// plugin-asr-openai/package.json
"aalis": { "service": { "provides": ["asr"], "required": ["config", "lifecycle", "logger", "network", "provide"] } }
// plugin-asr-whisper-cpp/package.json
"aalis": { "service": { "provides": ["asr"], "required": ["config", "lifecycle", "logger", "process", "provide", "storage"] } }
```

---

## 4. 标准消费方式

### 业务句柄是活的

```ts
import type { MessageAttachment } from '@aalis/schema-message';
import { asr } from '@aalis/api-asr';
import { definePlugin, optional } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-asr-consumer',
  uses: { asr: optional(asr) },
  apply({ asr }) {
    // att.data 是内联数据（base64 的 data URL）
    async function transcribeOne(att: MessageAttachment) {
      if (!asr.present) return undefined;
      const { text } = await asr.use.transcribe({ attachment: att, language: 'zh' });
      return text;
    }
    void transcribeOne;
  },
});
```

`asr.use` 是活的业务句柄，选择、缺席与固定同一家的规则见 [选择层与业务层](../core/context.md#选择层与业务层)。

### asr 是可选依赖，缺失要降级

`asr` 几乎总该声明为 `uses optional`（像 media 那样），因为单 owner 工程可能未安装任何语音后端。消费方在 `asr.present` 为 `false` 时应静默返回「未识别」占位，而不是抛错——media 的做法是日志 debug 后 `return undefined`（`plugin-media/src/service.ts`），并在最终描述里补占位文本让主 LLM 知情「有音频但没识别」（`service.ts`）。

### 错误边界

`transcribe` 失败会抛（参考实现里 API 非 2xx、ffmpeg/whisper-cli 失败都 throw）。消费方应 try/catch 并降级，不要让单条音频识别失败中断整条消息管线（media `service.ts`）。

---

## 5. 能力与风险

取音频是调用方的事：外部消息里的网址由它经网络服务的 `fetchUntrusted` 下载（按出口策略拦内网地址，见 `docs/concepts/security-model.md`），provider 不碰。

- **联网的后端**：出站经 [network 服务](network.md)，按本插件实例的出口走。asr-openai 向 `cfg.baseUrl/audio/transcriptions` 发起的转写 POST 用 `fetchFixed`（`plugin-asr-openai/src/index.ts`）：`baseUrl` 由 owner 配，不按出口策略判目标；若你的后端地址可能来自不可信源，应改用 `fetchUntrusted`。
- **起子进程的后端**：音频写进 `proc.makeTempDir(prefix)` 建的临时目录（返回 `{ path, uri, cleanup }`，`api-process/src/index.ts`），用完务必 `cleanup()`（whisper-cpp 在 `finally` 里清理）。只把自己写出来的文件路径交给子进程。

### 门槛 / 鉴权

`asr` 接口本身不接触 authority——它是被 media/agent 间接调用的纯转换服务，鉴权发生在更上游（谁能触发媒体处理 / 工具）。provider 无需自行做等级校验；若你的后端要暴露成可被 LLM 直接调用的工具，那条工具才写权限声明（门槛与确认，见 `docs/plugins/plugin-authority.md`、`docs/services/tools.md`）。

---

## 6. 注意事项与边界情形

- **whisper-cpp 是重外部依赖**：需 `brew install whisper-cpp` + ffmpeg + 下载 GGML 模型（`plugin-asr-whisper-cpp/src/index.ts`），缺 `modelPath` 直接抛错。
- **空文本是「没有人声」，不是出错**：静音时返回空串，media 据此在描述位写「没有转写出文字，可能没有人声」（`plugin-media/src/service.ts`）。取不到音频、接口的应答认不出这类要抛错，不要返回空串：返回空串的话，出错的原因谁都看不到。

---

## 7. 交叉链接

- `docs/concepts/service-model.md` —— DI 按名仲裁（偏好 > 优先级 > 位次）、无 capability 选择
- `docs/concepts/lazy-service-access.md` —— 业务句柄为什么是活的、提供者重载
- `docs/concepts/manifest-metadata.md` —— `aalis.service` 与 definePlugin 双源、市场披露
- `docs/concepts/security-model.md` —— 网络服务的 `fetchUntrusted` SSRF 防护
- `docs/concepts/message-llm-pipeline.md` —— asr 在多模态/消息管线中的位置
- `docs/services/process.md` / `docs/services/storage.md` —— 起子进程的后端依赖的两个服务
- `docs/services/llm.md` —— LLM-as-audio 后端（与 asr 同走 media 的 audio cap 池）
