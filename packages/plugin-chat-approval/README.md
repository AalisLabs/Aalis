# @aalis/plugin-chat-approval

聊天审批：IM 的聊天窗口作审批面（契约见 `@aalis/api-approval`），群与私聊同一条规则。每个（聊天窗口，发言者）一份接入：他在这个窗口里亲手说话即在场；这个窗口发起的审批发在这个窗口里，发起方认可的人都能批，别的窗口与 WebUI、终端发起的不转过来。引用审批消息回复「同意」或「拒绝 原因」即结，只认本人，回复不交给 agent；这一轮的那个人回「拒绝」撤掉自己这张。

## 角色

运行时插件，登记审批面 `chat`。

## 安装

```bash
pnpm add @aalis/plugin-chat-approval
```

## 使用

参考 [docs/plugins/plugin-chat-approval.md](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-chat-approval.md) 与 [docs/api/api-approval.md](https://github.com/AalisLabs/Aalis/blob/main/docs/api/api-approval.md)。

## 许可

MIT，见本目录 LICENSE。
