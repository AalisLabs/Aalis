# 本地进程

给别的插件打底的：插件要在你的电脑上启动别的程序时（跑命令、装插件、转换音视频），大多经过它。没有设置，不用管它。

停用后，「OneBot 适配器」「多模态媒体识别」「包管理器」「系统沙箱」「用户工具」和「Whisper.cpp 本地转写」会跟着停，「系统工具」也跑不了命令。「MCP 客户端」接的服务器，「浏览器工具」和「绘图」用的 Chrome，是这几个插件自己启动的，不受影响。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-process-local`，点「安装」。用默认模板建的项目已经带上了。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-process-local.md)
