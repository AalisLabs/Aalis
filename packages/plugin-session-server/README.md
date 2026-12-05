# @aalis/plugin-session-server

会话服务：会话协议（`@aalis/api-session-protocol`）的服务端，另提供审批服务（`@aalis/api-approval`）。把 session-manager 里的会话投影成会话列表（「我的」与房间两区、房间按适配器实例分组、出错、完成未读、运行中），按会话事件推增量，列出各个工作区，登记项目工作区（目录经可选的触及服务判，它不在时不能登记）与取消登记，给界面逐层列本机文件夹，在工作区的各组里带上主目录与附加目录、把工作区附加目录的增删转给触及服务，转发会话的建（可建在某个工作区里）、改名、归档与恢复、删除与会话设置（转给会话设置插件的管理面：会话自己那一层，以及全局（插件配置）、平台档、平台类型档与场所的按层读写），另记「我的」区的已读时间；订阅一个会话时给出快照（存档归并的历史与在途回合的条目），之后把 agent、工具与存档的事件拼成条目推送；回合控制（发消息、继续、停止、压缩、回滚、清空待办）转给 agent、网关、压缩服务（`compression`）、检查点与待办。审批推给在场的客户端与发起它的聊天窗口，同一会话排队，先答先得并核应答人与内容哈希，请求与决定成对记进数据目录的审计文件。帧里给人看的文字按全局层的语言渲染（读者是 owner 自己），日期与时间按服务进程的时区，`i18n` 服务缺席或渲染出错时按原文；时间线里不是她回复的外发消息推成通知（纯文本），插件发出的消息、存档的通知与分隔线带文字对象时（`@aalis/schema-message` 的 `OutgoingMessage.text` 与元数据键 `Text`）显示它，实时与历史一致；工具调用的参数与结果、审批的逐字参数、用户消息正文、设置项的取值与默认值原样发出。

## 角色

运行时插件，提供 `session-protocol` 与 `approvals` 服务。

## 安装

```bash
pnpm add @aalis/plugin-session-server
```

## 使用

参考 [docs/plugins/plugin-session-server.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-session-server.md)、[docs/api/api-session-protocol.md](https://github.com/AalisLabs/Aalis/blob/main/docs/api/api-session-protocol.md) 与 [docs/api/api-approval.md](https://github.com/AalisLabs/Aalis/blob/main/docs/api/api-approval.md)。

## 许可

MIT，见本目录 LICENSE。
