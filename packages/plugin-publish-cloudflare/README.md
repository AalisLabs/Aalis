# Cloudflare Pages 发布

把 Aalis 做的网页发到你的 Cloudflare Pages，每件作品有自己的网址。谁能发、要不要你批准，由「发布审核」插件管，两个要一起装；停用这个、又没装别的发布目的地，「发布审核」会跟着停。

## 要先准备什么

- 一个 Cloudflare 账号，记下账号 ID；
- 在 Cloudflare Pages 里建好的一个 Direct Upload 项目，专给作品用；
- 一个 API 令牌，只给这个账号的 Pages 编辑权限。

装好后把这三样填进插件的配置。要发到几个项目，就给这个插件加几个实例，每个实例填一个项目。

## 要注意

- 发出去的网页谁有网址谁就能打开。
- 项目里的部署超过 100 个时，30 天没更新过的作品可能被 Cloudflare 删掉，网址随之打不开；重新发一次就回来。
- 作品名不能和项目的生产分支同名。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-publish-cloudflare`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-publish-cloudflare.md)
