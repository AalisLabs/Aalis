# @aalis/api-tools

工具服务的契约：服务描述符 `tools`、`backgroundTasks` 与类型，不含服务实现

## 角色

导出服务描述符（运行时值）与类型；另导出契约里约定的判据与写法：`wrapUntrustedContent`、`integerIn`、`exitCodeOf`、
`toolFailed`、`takenBackgroundParams`、`withToolGroups`、`APPROVAL_PARAM`、`BACKGROUND_TASK_NOTICE`

## 安装

```bash
pnpm add @aalis/api-tools
```

## 使用

```ts
import { tools } from '@aalis/api-tools';

// uses: { tools }
```

## 许可

见仓库根目录 LICENSE。
