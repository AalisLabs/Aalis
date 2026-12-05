# @aalis/api-checkpoint

回合检查点契约：`checkpoint` 服务描述符与对外类型。不含服务实现，默认实现是 `@aalis/plugin-checkpoint`。

## 角色

- `checkpoint`：服务描述符。存储的本机文件视图在每次改动前探测它，在场就调 `beforeMutate` 留一次快照机会（路径是真实路径）；会话服务经它读能回滚的回合（`turns`，变了时发 `checkpoint:changed` 事件）、按回合回滚与撤销回滚，写回经回滚方的触及凭据。
- `CheckpointService`、`CheckpointTurn`、`RollbackScope`、`RollbackResult`：服务接口、一轮能回滚什么、回滚的范围与回滚结果的类型。

回合 id 与 agent 的回合 id 相同。一次改动记进它所在的那一轮，同一会话里同时有几轮在跑时按写入发生在哪一轮里归属；回滚时这一轮之后又被改过的文件不动，列在 `conflicts` 里；回滚过的一轮可以撤销一次。

## 安装

```bash
pnpm add @aalis/api-checkpoint
```

## 使用

```ts
import { checkpoint } from '@aalis/api-checkpoint';

// uses: { checkpoint: optional(checkpoint) }；credential 是回滚方经触及服务签发的凭据
const result = await caps.checkpoint.use.rollback(sessionId, turnId, 'code', credential);
```

详见 [docs/api/api-checkpoint.md](https://github.com/AalisLabs/Aalis/blob/main/docs/api/api-checkpoint.md)。
