# @aalis/api-authority

权限服务的契约：服务描述符 `authority` 与类型，不含服务实现

## 角色

导出服务描述符（运行时值）与类型；另导出自己实现权限服务或执行守卫时要用的常量与判据：`UNDECLARED_POLICY`、
`DEFAULT_AUTHORITY`、`thresholdRank`、`needsAuthority`、`hashedName`、`withinScope`、`peopleOf`、`originTurnOf`

## 安装

```bash
pnpm add @aalis/api-authority
```

## 使用

```ts
import { authority } from '@aalis/api-authority';

// uses: { authority }
```

## 许可

见仓库根目录 LICENSE。
