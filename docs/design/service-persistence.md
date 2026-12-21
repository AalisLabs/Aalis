# 服务持久化与重载语义参考

本文档梳理 Aalis 内置 / 一方插件提供的关键服务在 `plugins.reload(id)`、
依赖变化引起的关闭与重新激活、整进程重启三种生命周期事件下的状态保持情况，供
插件作者与运维人员判断"我能不能热重载这个插件"。

## 概念

- **进程内态（in-memory）**：仅存于运行时内存，重启即丢。重载时若服务
  归属的插件被重新 apply，其内存态会重建为空。
- **磁盘 / DB 态（persistent）**：通过 storage 服务、SQLite / MongoDB / 文件
  落盘，重建后会从磁盘读回。
- **reload-safe**：服务所属插件被 `app.plugins.reload` 重新激活后，对外可见的
  状态能在合理时间内恢复（要么数据从磁盘 / 上游回流，要么内存重建后下游会
  自然重新填充）。

## 服务状态对照表

| 服务名 | 提供方插件 | 内存态内容 | 持久化来源 | 重载是否保留 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `plugins` | `@aalis/kernel`（内核） | PluginManager | n/a | n/a | 由内核在根激活上提供，永不重载 |
| `host-config` | 宿主（`@aalis/core` 的 `createHost`，Node 宿主由 `@aalis/runtime` 的 `start` 交来文件的读写） | 配置文档与密钥存储 | `aalis.config.yaml`、`secrets.yaml` | n/a | 由宿主在根上提供，永不重载；改插件配置用 `applyPluginConfig`（运行态、文档、密钥与落盘一步完成）；启停等管理动作不写文档，要跨重启保留由调用方写文档后 `save()` |
| `events` | `@aalis/plugin-events` | 监听器表 | n/a | 否（由登记方重建） | 没有别的站得住的提供者时，重载时必选依赖它的插件先关完，它重新发布服务之后各自重新激活并重新登记；每条登记按登记方的位次落回原处，次序与冷启动相同 |
| `hooks` | `@aalis/plugin-hooks` | 钩子链 | n/a | 否（由登记方重建） | 没有别的站得住的提供者时，重载时必选依赖它的插件先关完，它重新发布服务之后各自重新激活并重新登记；每条登记按登记方的位次落回原处，次序与冷启动相同 |
| `contributions` | `@aalis/plugin-contributions` | 贡献登记表 | n/a | 否（由登记方重建） | 同上；`collect` 顺序只由全局键决定，重建后不变 |
| `commands` | `@aalis/plugin-commands` | 命令注册表（Map） | n/a | 否（由登记方重建） | 必选依赖它的插件随它重启、重新登记；optional 依赖它的不重启，登记由 `registrar` 重挂 |
| `tools` | `@aalis/plugin-tools` | tool 定义 Map | n/a | 否（由登记方重建） | 同上 |
| `webui-server` | `@aalis/plugin-webui-server` | 页面与提示的登记表 | n/a | 否 | 重载后下游插件经业务层的 `definePage` / `notify` 由 registrar 跟随重挂；owner 的布局记录在插件数据里，不随之丢失 |
| `doctor` | `@aalis/plugin-doctor` | 检查项、最近一次报告 | n/a | 否 | 重载后检查项由 `registrar` 重挂；报告丢失，需重新 `runChecks` |
| `scheduler` | `@aalis/plugin-scheduler` | 任务调度状态 | `data:/scheduler-jobs.json` | 是（持久部分） | 重载后从 JSON 读回；运行中的 timer 会重建 |
| `authority` | `@aalis/plugin-authority` | 用户等级、所属权限组与备注 | `data:/users.json`；owner 名单、封禁的能力、门槛覆盖与权限组的定义在配置文件 | 是 | 重载后从 `data:/users.json` 读回；配置文件里的几项不留副本，每次判定现读 |
| `session-manager` | `@aalis/plugin-session-manager` | 活跃 session Map | 视下游 memory 插件 | 部分 | 历史走 memory 服务，活跃句柄丢失需重建；会话表跟随 memory 选中的那一家，换后端时先把未落盘的变更写回旧后端，再从新后端读表整体替换（不跨后端合并） |
| `memory` | `@aalis/plugin-memory-sqlite` / `-mongodb` / `-files` / `-inmemory` | sqlite、mongodb 是连接，files 是各会话的位置表，inmemory 是全部数据 | SQLite / MongoDB / 明文文件（内存版除外） | 是（持久驱动）/ 否（inmemory） | inmemory 驱动重载即清空 |
| `vectorstore` | `@aalis/plugin-vectorstore-lancedb` / `-flat` | lancedb 是库与表的句柄，flat 是全部向量 | `data:/lancedb` / `data:/vectorstore/vectors.json` | 是 | 重建后数据可用 |
| `embedding` | `@aalis/plugin-embedding-*` | HTTP client | n/a | n/a（无状态） | 重建即可用 |
| `llm` | 各 LLM provider 插件 | HTTP client | n/a | n/a | 同上 |
| `storage` | `@aalis/plugin-storage-local` | 各根的路径、文件监听 | 磁盘 | 是 | 文件系统抽象，重载安全；文件监听随重载关闭，订阅的一方用 `follow` 重挂 |
| 无（登记工具） | `@aalis/plugin-tool-search` | 各会话搜出过的工具 | n/a | 部分 | 重建即可用；搜出过的工具从还在上下文里的调用记录重新得出，得不出的要再搜 |
| 无（登记工具） | `@aalis/plugin-tool-browser` | Puppeteer 会话 | n/a | 否 | 重建会断开当前浏览器会话 |
| `todo-list` | `@aalis/plugin-todo-list` | 无 | memory 服务 | 是 | 清单按会话存进 memory 服务，memory 是必需依赖 |
| 无（登记工具与提示词） | `@aalis/plugin-user-profile` | 还没提取的发言的计数 | memory 服务 | 部分 | 档案走 memory 服务持久化；计数丢失，从重载之后的发言重新数 |

## 重载注意事项

provider 重载时，去掉它之后站不住的插件随之重启：与它一起被定下要关、先关完，provider 重新发布服务之后各自重新激活。仍站得住的插件不重启：消费者的业务句柄每次访问都重新解析到选中的那一家，空档里打到剩下的那一家；有状态接线（SDK 句柄、订阅）用 `follow` 跟随重建。登记型能力（工具、页面、命令）由描述符的 `registrar` 在提供者换人时整体重挂。

1. **重载连带重启站不住的插件**：`reload(target)` 关掉 target 的激活，其 provided 服务从容器移除；去掉它之后站不住的插件同批重启，其进程内态随重启丢失。仍站得住的插件目标态不变（optional 上下线、换人都不改变它们的目标态），业务句柄下一次访问打到新选中的那一家；`follow` / `registrar` 负责交接。

2. **避免重载持有外部连接的插件**：上表中标注 "重建即可用" 的插件可以
   安全重载；标注 "进程池 / 浏览器会话" 的服务重载会断开外部资源，
   建议先停止依赖工作流再重载。

3. **配置变更走 host-config 的 `applyPluginConfig`**：宿主换上新配置后重启，同时写文档、拆出密钥并落盘（宿主自己只改运行态时用 `app.plugins.reload(id, { config })`）；换代码走 `reload(id, { definition })`（宿主热加载见加载器的 `PluginLoader.reload`（类型在 `@aalis/core`，Node 的实现在 `@aalis/runtime`）与 `plugin-source` 的 `rescan()`）。

4. **多实例插件 (`name:suffix`) 仅作用于指定 instanceId**：同 module 的其
   他实例不受影响，需各自调用 `reload(instanceId)`。

5. **integration / e2e 里 await reload 之后再 assert**：不等 reload 就立即 assert 服务可用会读到关闭途中的状态。
   reload 返回时目标插件已关完、这一次激活的结局已定；同批重启的下游各自再起，要等它们都起来，订阅
   `plugins.watch`，读到既没有 `activating` 也没有 `deactivating` 的条目。

## 整份快照的加载失败

激活时整份读入、之后整份回写的插件（scheduler 动态任务、workflow 运行历史与 once 记录、flow-control 禁言表、authority 用户等级、vectorstore-flat 向量库），加载结果只分三种：

- **不存在**：`@aalis/api-storage` 的 `isStorageNotFound(err)` 为真，按全新处理，照常写入。
- **读取成功**：读取、解析、结构校验都通过，照常写入。
- **读不懂**：其余一切情况，包括其它读取错误（含存储提供者的「未知存储根」）、解析失败、合法 JSON 但结构不对。本次运行拒绝整份写入并记一条告警日志，改动只在内存生效，原文件保持原样；scheduler、authority、workflow、flow-control 与 vectorstore-flat 另发一条「需要处理」，写明文件与怎么修，重新读成或重载后撤回；重新读取（storage 换人时经 `follow` 重读，或重启）时重新判定。

实现上：读取与解析分两段，解析报错不进入「不存在」判据；结构不对抛错归入「读不懂」，不当空处理；整份写入经 `@aalis/util-write-chain` 的写链（一次一个，开始写时取快照，拆卸时等写完），「读不懂」时调它的 `refuse()`，此后不再开始写；authority 的拒写随重读成功解除，推迟与拒写在开始写、取快照时判，等进行中的读取完成后再判；从记录派生的行为（workflow 的 once）在「读不懂」时不据空状态执行。

## 增量重载的 API 速查

```ts
// dispose + 重新 apply（不重新 import：从磁盘重载代码是宿主的事，见宿主加载器的 PluginLoader.reload）
await plugins.use.reload('@aalis/plugin-foo');

// 配置变化后的标准入口：宿主换上新配置再重启，并写进配置文档
await hostConfig.use.applyPluginConfig(instanceId, newConfig);
```

谁该拿下、谁该起的评估由 `PluginManager` 内部驱动，不在 `PluginManagerService` 接口上；宿主的 `app.plugins` 在这个接口之上多经手配置。管理类插件在 `uses` 里声明 `pluginsService`。
