# @aalis/plugin-network

`network` 服务的默认提供者：按插件实例选出口（直连，或一个具名的 HTTP 代理），连本机回环的一律直连；取模型、用户或外来消息给的网址与经本机代理的连接按出口策略判目标；替插件开 HTTP 监听，先核对请求的主机名与来源。契约见 `@aalis/api-network`。

- 提供：`network`（独占登记，不能开第二个实例）
- uses：`config`、`lifecycle`、`logger`、`provide`，可选 `contributions`、`plugins`
- 环境变量里的代理设置不起作用，出站连接只按这里配的出口走；激活时日志写明各实例的出口。

配置项、出口与出口策略见 [docs/plugins/plugin-network.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-network.md)。
