# 参与 Aalis 开发

欢迎贡献！本文档约定开发环境、构建/校验流程、提交规范与分支策略。

## 0. 贡献授权 (CLA)

> 提交 PR 即视为同意以下条款。这是为了让 Aalis 能在**单一版权主体**下长期演进
> （含未来放宽许可证、双授权、商业化的可能）——这些只有在维护者持有完整再授权
> 权利时才可行。条款一次性、对所有贡献生效。

向本仓库提交贡献（PR / patch / 代码 / 文档），即表示你声明并同意：

1. **原创与有权贡献**：该贡献是你的原创，或你已获得合法授权提交它；不侵犯任何
   第三方权利（参照 [DCO](https://developercertificate.org/) 精神）。
2. **inbound = outbound**：你的贡献按其所在包当前的许可证授权他人使用
   （MIT 层即 MIT，AGPL 层即 AGPL-3.0）。
3. **再授权授予**：你额外授予版权持有人 **Ace Nyan** 一份永久、全球、不可撤销、
   免版税、可转授的许可，可**以任何条款（含专有 / 商业 / 重新许可）使用、复制、
   修改、分发、再授权你的贡献**，并将其纳入未来任意许可证版本的 Aalis（含其
   衍生与双授权版本）。你保留对自己贡献的著作权。

如不同意第 3 条，请勿提交 PR（可改为开 Issue 描述方案）。

## 1. 环境

| 工具 | 版本 |
|---|---|
| Node.js | ≥ 24.15.0（CI 跑 24 LTS；升级步骤见 [第一次运行](docs/guide/first-run.md#upgrade-node)） |
| pnpm | ≥ 10.0 |
| TypeScript | 5.7+ |

```sh
corepack enable                # 启用 pnpm 版本管理
pnpm install --frozen-lockfile  # 安装依赖
pnpm build                      # 全仓构建，含仓库根的入口（终端客户端要用）
pnpm dev --init                 # 第一次：初始化数据目录 data/
pnpm dev                        # 运行 tsx src/index.ts
pnpm aalis                      # 另开一个终端：终端客户端连上正在跑的实例（先构建）
```

`pnpm dev` 与 `pnpm start` 的数据目录都是仓库里的 `data/`（已在 `.gitignore` 里），配置、数据与日志都在里面；每个工作树各有一份。另开一个实例用 `pnpm dev --profile <名>`，数据目录是 `data-<名>/`，终端客户端连它用 `pnpm aalis --profile <名>`；`--data` 或 `AALIS_DATA` 可以换到别处，它们与 profile 同时给出会报错退出，不会静默忽略 profile。`data/` 在 git 工作树里，`git clean -x` 会把它删掉。

`pnpm dev` 会发现并默认启用仓库内的私有插件 `@aalis/plugin-trigger-laya`，但它默认不生效，群聊判定仍由 trigger-policy 负责；想用它，在配置文件的 `servicePreferences` 写 `trigger: "@aalis/plugin-trigger-laya"`，或在 WebUI 设置「系统」的服务偏好里切换 `trigger`，它生效而本机没有侧车时群里只回点名（见 `packages/plugin-trigger-laya/README.md`）。

## 2. 校验

| 时机 | 跑什么 | 怎么跑 |
|---|---|---|
| 每次 `git push` | 构建、Biome、Knip、快测试 | pre-push hook 自动跑 |
| 合进 dev 之前、发布之前 | 全量（clean、构建、全部测试、内核覆盖率、Biome、Knip） | **手动** `pnpm preflight` |
| 推到 dev、main 之后 | 构建、全部测试、内核覆盖率、Biome、Knip | 远端 CI 自动跑，也可在 Actions 页面手动运行 |

远端 CI（`.github/workflows/ci.yml`）在推送之后才跑，推送前的 hook 只跑快测试，所以**合进 dev 与发布之前必须自己跑通 `pnpm preflight`**，不能拿「能推上去」或「远端会跑」代替。

### 2.1 pre-push 自动守门

仓库装了 husky，`pnpm install` 时会自动启用 `.husky/pre-push` hook：

```
git push   →   build → biome → knip → 快测试   全过才放行
```

快测试不跑重测试：启动真浏览器、执行构建、中止真实子进程并断言时限的测试，以及启动真实子进程与联网的集成测试，名单在 `test/heavy-tests.ts`。快测试的范围：

- 架构守卫 `test/architecture`，每次都跑；
- 与这次改动相关的测试：基准是远端上要推的那个分支现在的提交，由 `vitest --changed` 按依赖图找出受影响的测试；
- 改到 `packages/kernel` 时另跑内核覆盖率（四项 100%）；
- 远端还没有这个分支，或改到了依赖图判不准的公共件（`package.json`、锁文件、`vitest*.ts`、`tsconfig*.json`、`test/setup`、`test/helpers`、`test/fixtures`）时，改为跑全部快测试与内核覆盖率。

依赖图找不到所有关联：靠读文件、启动子进程或文件名约定关联的测试会被漏掉，这些问题要等手动跑全量才暴露，所以全量那一步不能省。手动跑全部快测试：

```sh
AALIS_TEST_SCOPE=quick pnpm exec vitest run
```

期限按负载下的机器定，不按空载：测试最多用一半的 CPU 核，单例与钩子时限 30 秒，`vi.waitFor`、`expect.poll` 与 Testing Library 的等待默认 5 秒（`test/setup/timing.ts`）。写测试时不要用墙钟期限判断「做完没有」，要等就等条件成立。不要用 `git push --no-verify` 绕过 hook。

### 2.2 编写测试的纪律

- **不要硬编码内部常量**（如 `expect(buf.length).toBe(2000)`）。改成引用导出的常量或断言性质（`toBeGreaterThan` 等），避免改默认值时连锁断 N 个测试。
- 新增 export 后请在本地 `pnpm exec knip` 验证无 unused，pre-push 会卡这个。
- 改 `*.tsx`/前端样式后即使本地能跑也要 `pnpm exec biome check .`，因为 biome 还做 lint 不只是 format。

## 3. 代码风格

- 由 [Biome](https://biomejs.dev) 自动管理：`pnpm format` 写格式，`pnpm lint:fix` 自动修复可修项。
- 命名遵循驼峰 + PascalCase 类；接口与类型不加 `I` 前缀。
- 不写废注释；只保留**讲清"为什么"**的注释。
- 公共 API 必须导出类型。优先用 `api-*` 契约包持有类型而非实现包。

## 4. 包结构

```
packages/
  kernel/                       # 内核：IoC + 生命周期，不依赖任何包
  core/                         # 通用运行层：带出内核的接口，插件从这里引入
  api-<name>/                   # 契约：服务描述符（defineService）+ 类型，不含实现
  plugin-<name>/                # 实现：export default definePlugin({...})，依赖所需的 api-*
```

包类型由 `package.json` 的 `keywords` 标识：契约包打 `aalis-api`，插件打 `aalis-plugin`（完整词表见 [manifest-metadata](docs/concepts/manifest-metadata.md)）。插件的 `subsystem` 写在 `definePlugin({ subsystem })` 上，不写进 `package.json`。

包间 `dependencies` 写 `workspace:>=<被依赖包当前版本> <1.0.0`，不用 `workspace:^`（发布成 `^0.x.y`，跨次版本即断）与 `workspace:*`（发布成精确版本）；`devDependencies` 不受这条约束。第一方包由根目录的 `pnpm publish:all` 批量发布：先构建，再按拓扑序逐包发布，跳过 private 包，workspace 协议在发布时换成实际范围。升哪一档按源码与 npm 上已发布内容的差异逐包判定，包间依赖范围与 core 的 peer 下限由 `test/architecture/dep-ranges.test.ts`、`test/architecture/release-claims.test.ts` 守着。

## 5. 提交规范（Conventional Commits）

```
<type>(<scope>): <subject>

[body]

[footer]
```

`type` 取值：

| 类型 | 含义 |
|---|---|
| `feat` | 新功能 |
| `fix` | 缺陷修复 |
| `refactor` | 不改语义的重构 |
| `perf` | 性能 |
| `docs` | 文档 |
| `test` | 测试 |
| `chore` | 构建/工具链 |
| `style` | 仅样式 |
| `revert` | 回退 |

`scope` 一般是包名去前缀：`kernel`、`agent`、`webui-server`、`tool-system` 等。

**示例**：

```
fix(webui-server): 插件列表按实例归属工具与指令
refactor(agent): 拆出 prompt-assembly（提示词贡献组装）
test(kernel): follow 换人时先清理再重挂
```

破坏性变更在 footer 加：

```
BREAKING CHANGE: StorageService.move / mkdir 改为必填
```

## 6. 分支策略

| 分支 | 用途 |
|---|---|
| `master` / `main` | 稳定 |
| `dev` | 日常集成 |
| `feat/<topic>` | 功能分支，长期可 rebase |
| `fix/<topic>` | 缺陷分支，短周期 |

PR 默认目标分支：`dev`。`master` 由 `dev` 通过 release PR 合并。

## 7. 编写插件

新插件 = 一个 `@aalis/plugin-<name>` 包，入口必须是 `export default definePlugin({ … })`：

```ts
import { definePlugin, defineService, logger, provide } from '@aalis/core';

const myService = defineService<{ ping(): string }>('my-service');

export default definePlugin({
  name: '@aalis/plugin-example',
  uses: { logger, provide },
  apply({ logger, provide }) {
    logger.use.info('my-plugin 已加载');
    provide.use(myService, { ping: () => 'ok' });
  },
});
```

- 没有默认注入：`uses` 写了什么，`apply` 就只能碰到什么。`@aalis/core` 带出的五项基础能力（内核的 `provide` / `lifecycle` / `services`，`App` 提供的 `config` / `logger`）同样须声明；事件、钩子与贡献点分别来自 `@aalis/api-events`、`@aalis/api-hooks` 与 `@aalis/api-contributions`，配置文档的 `hostConfig` 也从 `@aalis/core` 引入，都经 `uses` 声明。
- 经这次激活登记的副作用（事件、服务、钩子、`follow` 返回的 cleanup、`onDispose`）在该激活关闭后撤回，不必另维护清理列表。
- 不要把状态挂在 `globalThis`、模块级单例或不可清理的 `setInterval`。

详见 [docs/architecture.md](docs/architecture.md) 与 [docs/plugin-author-guide.md](docs/plugin-author-guide.md)。

## 8. 反馈

- Bug：GitHub Issues
- 设计讨论：GitHub Discussions / Issues with `discussion` label
- 安全问题：私下邮件维护者（不要开公开 Issue）

谢谢！
