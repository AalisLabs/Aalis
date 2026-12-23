# OpenAI Whisper ASR

把收到的语音和录音转成文字，让 Aalis 听得懂。转写由 OpenAI 的 Whisper 接口做。

它只管转写，要和「多模态媒体识别」插件一起装才有用。

## 要先准备什么

一把 OpenAI 的 API key，填进「API Key」。改用别家提供同样接口的转写服务时，填那一家的 key。

## 常改的设置

- 「Base URL」：用中转站或别家的转写服务时，改成它的地址，写到版本段为止，比如 `https://api.openai.com/v1`。
- 「模型」：转写用的模型，默认是 `whisper-1`。

## 要注意

- 语音会发给 OpenAI，或你填的那家服务，由它计费。
- 只收 MP3、WAV、OGG、FLAC、M4A、MP4、WebM 这几种格式，别的格式转写不了。
- 同时装了「Whisper.cpp 本地转写」时，默认用本地的那个。想用这个，去「多模态媒体识别」的「音频识别」里改「处理后端」。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-asr-openai`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-asr-openai.md)
