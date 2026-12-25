# 入门

从零启动一个 Aalis 实例，或写一个可发布的插件。

| 篇目 | 讲什么 |
|---|---|
| [脚手架上手指南](./scaffolding.md) | `npm create aalis` 建项目：问什么、`--advanced` 与模板档、Ollama 探测、生成了什么、配置约定；以及 `create-aalis-plugin` 建插件骨架（依赖写法、工具的权限声明、可按会话设的配置项） |
| [第一次运行](./first-run.md) | 启动之后：要准备什么、零 key 怎么启动、终端里看日志、浏览器里登录 WebUI、「开始使用」与「需要处理」、发第一条消息、换模型、停止与数据位置 |
| [用 Docker 运行](./docker.md) | 不装 Node，用 `docker compose` 启动：登录、改设置、连本机的 Ollama、容器与命令沙箱各管什么、更新与备份 |
| [安装与启动排障](./troubleshooting.md) | Node 版本、`npm install` 失败的各类原因与修法、端口被占、登录口令在哪、`/doctor` 与日志、卸载后留下的配置段、Intel Mac 与 LanceDB |
| [记忆由哪些插件组成](./memory.md) | 消息存储、摘要与画像、语义记忆三层各要什么，服务是什么，缺一环时界面怎么显示 |
| [第三方插件开发者指南](./third-party-plugin.md) | 从零到发布：`definePlugin`、消费/提供服务、扩展点、两套元数据、发布到插件市场 |
| [多语言：给人看的文字](./i18n.md) | 哪些文字要翻、字典的布局、声明与运行中的句子怎么写、报错与落盘、写语言包、读别的插件交来的文字 |

## 接着读

- 写插件前应通读的心智模型：[概念](../concepts/README.md)
- 内核 API：[核心](../core/README.md)
- 部署与运行时（能不能用 pnpm、非 TTY 行为）：[@aalis/runtime](../architecture/runtime.md)
