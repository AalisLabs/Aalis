# @aalis/plugin-chat-approval

聊天审批：IM 的聊天窗口作审批面（契约见 `@aalis/api-approval`），群与私聊同一条规则：这个窗口发起的审批一推出就发在这个窗口里，不看那里有谁、谁最近说过话，发起方认可的人都能批，没人批就等满时限过期，别的窗口与 WebUI、终端发起的不转过来。亲手回「同意」即批：引用审批消息的批那一张，不引用的批这个窗口里在等的那张（私聊直接回，群里要 @ 她），回复不交给 agent；卡在等时叫到她的别的话按拒绝结算。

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
