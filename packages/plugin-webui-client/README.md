# Aalis WebUI

Aalis 的网页界面，电脑和手机的浏览器都能用：和她聊天，看她用了哪些工具，批准她要做的事，装插件、改设置。它只有网页，要配「WebUI 服务端」才打得开。

## 怎么用

左边一列图标是入口：

- 「会话」：你和她的会话，还有她所在的群和私聊。点开一个群能看到聊天内容，也能在里面跟她说话，她的回复会发到群里。
- 「插件」：改插件的配置、启用和停用；上面的「市场」用来装新的、更新旧的。
- 「运行状况」：有没有要你处理的问题，各个平台连上没有，还有日志。
- 「设置」：各个会话的默认设置、外观、权限、登录口令。

按 `Ctrl+K`（Mac 上是 `⌘K`）可以搜会话、页面和插件。

主题和界面大小在设置的「外观」里换，只对当前浏览器有效。

## 要注意

装了别的界面，可以在设置的「系统」里，用「服务偏好」切换。换过去之后用不了的话，在网址后面加 `/__clients` 打开切换页，再换回来。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-webui-client`，点「安装」。建项目时选了 WebUI 的已经带上了；没带的还没有市场，要在项目目录里执行 `npm install @aalis/plugin-webui-server @aalis/plugin-webui-client @aalis/plugin-package-manager`，再重启 Aalis。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-webui-client.md)
