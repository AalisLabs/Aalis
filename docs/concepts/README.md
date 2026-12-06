# 概念层（concepts）

跨子系统的核心心智模型——**第一次写 Aalis 插件前应通读**。这一层定义了服务层、消息管线、
存储文法、安全模型等贯穿全框架的词汇；[服务契约层](../services/README.md)的每篇文档都建立在它们之上。

| 文档 | 讲什么 |
|---|---|
| [service-model](service-model.md) | 服务描述符、按名仲裁（`本插件偏好 > 全局偏好 > 优先级 > 位次`）、`provide` / 选择层与业务层 / `services.prefer`、per-entry 与 `entryId`。领域能力挂在实例/句柄上，由各 `-api` helper 过滤。 |
| [lazy-service-access](lazy-service-access.md) | 业务句柄 `use` 是活的，每次访问重新解析、存起来也跟着换人；一段操作固定同一家取 `list()` 里选中那一条。有状态资源用 `follow`；登记型业务层由描述符随提供者换人重挂。动态查询拿到的原始实例不受关闭先后的保护。 |
| [manifest-metadata](manifest-metadata.md) | 两套独立元数据源——`package.json` 的 `aalis.service`（市场装前披露、诊断）vs `definePlugin` 的 `uses` 与实际发布的服务（运行时真相）——须对齐。核对守卫读 default 定义。 |
| [storage-uri-grammar](storage-uri-grammar.md) | `<root>:/path` 存储 URI 文法；保留 scheme（http/https/file）；`data:/`（storage）vs `data:<mime>;base64,`（data-URI）；权威 helper `isStorageUri`/`storageRootOf`/`toStorageUri`；存储**不是沙箱**。 |
| [security-model](security-model.md) | 一个实例一个 owner 的威胁模型：门槛按人、档位按会话、受保护的路径与留下的风险；authority 数字双轴（等级 + 确认）；网络服务的 `fetchUntrusted` 作为 SSRF 防护出口；系统沙箱的边界；`readExternalFile` confused-deputy 面。插件作者的安全清单。 |
| [message-llm-pipeline](message-llm-pipeline.md) | 一条聊天消息如何流向 LLM：role × kind 正交、出口必调 `prepareLLMMessages`、attachment-ref 占位符、`<at id="X">` 提及文法。写 LLM provider 或发消息的插件必读。 |

> 其它入口：[插件作者隐式契约指南](../plugin-author-guide.md) · [服务契约层](../services/README.md) · [工具库（utils）](../utils/README.md) · [脚手架上手](../guide/scaffolding.md)
