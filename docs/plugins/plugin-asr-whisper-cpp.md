# plugin-asr-whisper-cpp — 本地 whisper.cpp 语音识别

**包名**：`@aalis/plugin-asr-whisper-cpp`  
**源码**：`packages/plugin-asr-whisper-cpp/src/index.ts`

## 概述

语音识别（ASR）的本地 whisper.cpp 提供者：调用 whisper.cpp 提供的 `whisper-cli` 二进制完成转写，以 `asr` 服务注册。使用前需安装 whisper.cpp（如 `brew install whisper-cpp`）并下载模型文件（如 `ggml-base.bin`）。输入音频先经 ffmpeg 转为 16kHz 单声道 WAV，再交给 `whisper-cli`；ffmpeg 按内容探测输入格式，解码出的临时文件一律叫 `audio.bin`。音频只收内联数据（base64 的 data URL），网址、存储地址与本机文件由调用方先读出来；别的来源直接抛错。转码与识别在本机跑子进程，不联网。

## 插件声明

```ts
definePlugin({
  name: '@aalis/plugin-asr-whisper-cpp',
  displayName: 'Whisper.cpp 本地转写',
  subsystem: 'media',
  uses: {
    logger,
    config,
    lifecycle,
    provide,
    proc: processService,
    storage,
  },
  apply(caps) { /* 见源码 */ },
})
```

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `binaryPath` | string | `'whisper-cli'` | whisper-cli 路径：绝对路径，或 PATH 里能找到的命令名；留空时用默认值 |
| `modelPath` | string | 必填 | 模型文件路径 (.bin)：GGML 模型文件（.bin）的绝对路径 |
| `language` | string | `'auto'` | 默认语种 |
| `threads` | number | `4` | 线程数 |
| `timeoutMs` | number | `600000` | 子进程超时 (ms)：转码与识别子进程各自的最长运行时间，超时即结束，默认 10 分钟。设 0 不限时，卡死的子进程会让整轮对话一直阻塞。 |

`modelPath` 为必填：没填时插件激活失败，报「缺少配置项 modelPath」，WebUI 把它标成待配置，不注册 `asr` 服务。`binaryPath` 声明为必填并带默认值，留空时回到默认的 `whisper-cli`，不会以空命令运行。两个路径字段都不收相对路径（宿主进程的 cwd 不带语义），写了相对路径时插件拒绝激活。登记 `asr` 服务时的优先级是插件里的常量 80（云端接口 plugin-asr-openai 为 50），只作第一方提供者之间的默认先后，不可配置。转写由 media 调用，用哪个音频后端由 media 的 `audio.prefer` 定（处理器名为 `asr:<插件实例 id>`），没指定时取统一音频池里优先级最高的；服务偏好 `servicePreferences.asr` 在那里只在优先级相同时决胜。

## 相关

- `asr` 服务契约与参考实现对照：[services/asr.md](../services/asr.md)
- 消费方 media 服务（把 asr provider 纳入 audio 池）：[services/media.md](../services/media.md)
- 依赖的 `process` / `storage` 服务：[services/process.md](../services/process.md)、[services/storage.md](../services/storage.md)

## 子进程超时

ffmpeg 转码与 whisper-cli 识别各最多 `timeoutMs`：到时由 process 服务按进程组停掉正在跑的那个，报错写明超过了多少秒、要更久改 `timeoutMs`。自己失败的带上它 stderr 的末尾，stderr 是空的（如被信号停掉）写进程服务的报错。原因里的文件只写名字，不写在本机哪个目录，临时音频写不进盘时也一样。调用方经 `TranscribeInput.signal` 中止、或本插件停用、重启时，两段子进程随之停下，以中止原因拒绝，不按转码或识别失败报。

默认值取 10 分钟而非更紧的数值：这道闸的目的是掐断**真正卡死**的子进程，不是给识别限速。CPU 上跑长语音本来就可能要几分钟，闸设得太紧会把本来能用的识别切掉——那是把一个一直阻塞的问题换成一个功能问题。

设成 0 不限时：子进程不退，那一轮对话就一直阻塞，每条音频还会再堆一个进程。

## 配置校验

可执行文件、模型路径、语言、线程数与进程超时的显式无效值会在注册服务前报配置错误。未填模型路径仍报缺失；`timeoutMs` 为 0 或负数时仍按不限时处理。
