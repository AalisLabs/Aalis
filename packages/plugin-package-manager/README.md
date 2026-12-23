# 包管理器

插件市场里的安装、卸载和更新由它来做，没有设置。停用后市场只能看，装、卸、更新都用不了。

## 要注意

- 装插件是从 npm 下载别人写的代码，在你的电脑上运行，安装时还会执行包里自带的脚本。第三方的插件先确认来源可信。
- 下载走你电脑上 npm 设的源。连不上时，在终端执行 `npm config set registry <源地址>` 换一个；要走代理，在「网络出口」里给它指定。
- 卸载只删插件的代码。配置默认留着，重装后照旧用，也可以在卸载时勾上「同时删除配置」；插件存在数据目录里的数据一直留着，要自己清。
- 更新之前先核对各个包的版本要求，对不上就整批不动。更新有时要重启 Aalis，回执里会写明；新版的代码加载不了，或重启之后应用起不来，会装回旧版。把 Aalis 做成系统服务（启动命令带 `--service`）的，重启之后起不来时不会装回，要你自己在终端里装回旧版。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-package-manager`，点「安装」。建项目时选了 WebUI 的已经带上了；没带的在市场里还装不了东西，要在项目目录里执行 `npm install @aalis/plugin-package-manager`，再重启 Aalis。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-package-manager.md)
