# Cron 调度引擎

给别的插件报时的底层件，到了设定的时间就叫它们动手。没有设置，不用管它。

停用后，「定时任务」和「子代理与工作流」会跟着停：定时任务不再触发，也派不了子代理、跑不了工作流。

每天几点、每周几这样的重复任务，Aalis 没在运行时错过的不补；电脑睡眠时错过的，醒来只补最近 5 分钟里的。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-cron-engine`，点「安装」。用默认模板建的项目已经带上了。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-cron-engine.md)
