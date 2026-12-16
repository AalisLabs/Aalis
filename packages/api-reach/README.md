# @aalis/api-reach

触及契约：一次工具调用最多能触及本机的什么。类型、纯函数与服务描述符，服务由 `@aalis/plugin-reach` 提供。

## 角色

- 档位 `ACCESS_TIERS`（关闭、只读、隔离、工作区、全机）、每一档的属性 `TIER_TRAITS`（`TierTraits`）、判一档是不是每一项都不比另一档宽的 `tierWithin`、「要人批时」`BoundaryPolicy`、会话的审批设置 `SessionBoundary` 与联网的设置 `NetworkSetting`。
- `resolveReach`：按档位、要人批时、联网的设置、场所的主目录、附加目录与两张受保护清单解析出一份触及；`judgeReach` 判一个目标放行、问或拒。
- 受保护清单 `ProtectedLists`：读写都要批的路径（`guardReadWrite`）与只有写要批的路径（`guardWrite`），由服务的提供者按部署算好；路径规则 `PathRule` 按名字认的标 `byName`，其余是具体位置；`withRealRoots` 按调用方取好的真实路径补上链接出去的根；`matchesRule` 判一个路径落不落在某条规则里。工具边界与沙箱用同一份清单。
- `withApproved`：把一次调用批过的目标并进触及，批的是目录时连它下面，受保护的也一样；`sandboxPolicyOf`：按触及生成沙箱策略 `SandboxPolicy`；`commandOnline` 判沙箱里的命令该不该联网，联网时只连得上触及带的公网代理（`CommandProxy`）。
- 触及凭据 `ReachCredential` 的类型与品牌符号 `REACH_CREDENTIAL`、`isReachCredential`：凭据只由触及插件构造，工具经触及服务签发后转交给存储与沙箱。
- 服务描述符 `reach`（`ReachService`）：`forCall` 按一次工具调用签发凭据；`homeOf` 给出场所的主目录；`checkDir` 判人给的一个目录能不能当项目工作区（结果 `DirCheck`），`addDir`、`removeDir` 给场所增删附加目录。这三个收场所（种类与场所键），不收会话 id。

## 安装

```bash
pnpm add @aalis/api-reach
```

## 使用

```ts
import { judgeReach, type ProtectedLists, resolveReach } from '@aalis/api-reach';

const lists: ProtectedLists = {
  platform: process.platform,
  guardReadWrite: [{ path: '/<主目录>/.ssh' }],
  guardWrite: [{ pattern: '/\\.git/hooks(/|$)', byName: true }],
};
const reach = resolveReach({ tier: 'workspace', onBoundary: 'ask', /* … */ lists });
judgeReach(reach, { effect: 'write', path: '/<项目>/src/a.ts' }); // { verdict: 'allow' }
```

规则详见文档站的 api-reach 页。

## 许可

见仓库根目录 LICENSE。
