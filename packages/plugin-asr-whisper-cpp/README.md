# Whisper.cpp 本地转写

在本机把收到的语音和录音转成文字，让 Aalis 听得懂。不用 API key，语音不会发到外面。

它只管转写，要和「多模态媒体识别」插件一起装才有用。

## 要先准备什么

- whisper.cpp：装好后，终端里能运行 `whisper-cli`。
- ffmpeg：转写之前要用它转换音频格式。
- 一个 whisper.cpp 的模型文件，比如 `ggml-base.bin`。下载好后，把它的绝对路径填进「模型文件路径 (.bin)」。

macOS 上，前两样可以用 Homebrew 装，名字是 `whisper-cpp` 和 `ffmpeg`。

## 常改的设置

- 「whisper-cli 路径」：终端里能运行、Aalis 却找不到它时，填它的绝对路径。
- 「默认语种」：默认 `auto`，自动判断。总是同一种语言时可以写明，比如 `zh`。
- 「线程数」：转写时用几个 CPU 线程，默认 4。
- 「子进程超时 (ms)」：转写最多跑多久，默认 10 分钟。机器慢、录音又长时调大。

## 要注意

转写用的是这台机器的算力，录音越长、模型越大越慢。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-asr-whisper-cpp`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-asr-whisper-cpp.md)
