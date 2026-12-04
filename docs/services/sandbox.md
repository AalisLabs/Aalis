# sandbox 服务 — 系统沙箱

> 面向：要在沙箱里起命令的插件作者（消费方），与要为别的系统写沙箱后端的作者（提供方）。

`sandbox` 在操作系统的隔离里起命令。契约包是 `@aalis/api-sandbox`，服务名 `sandbox`。隔离到哪一步（读写哪些路径、联不联网、连得到哪些本机端口与 unix socket）由触及按会话的档位生成（[api-reach](../api/api-reach.md) 的「沙箱策略」），沙箱照着翻成本系统的规则；命令的环境同样由触及给。调用方不自己拼策略，交出这次工具调用的触及凭据即可。

它不放进通用的 `process` 契约：只有替模型跑命令的一方需要隔离，包管理、定时任务这类自己跑子进程的插件不需要。

参考实现是 [`plugin-sandbox-os`](../plugins/plugin-sandbox-os.md)，这一版只有 macOS 的（`sandbox-exec`）。

---

## 1. 契约

```ts
type SandboxStatus = { readonly available: true } | { readonly available: false; readonly reason: TextRef };

interface SandboxCommand {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly cwd: string;                 // 本机绝对路径
  readonly credential: ReachCredential; // 这次工具调用的触及凭据
  readonly signal?: AbortSignal;
}

interface SandboxService {
  readonly status: SandboxStatus;
  spawn(command: SandboxCommand): Promise<SpawnHandle>;
}

const sandbox: ServiceDescriptor<SandboxService>; // 服务名 'sandbox'
```

- `status`：这台机器上的沙箱能不能用；不能用时 `reason` 是给人看的原因，写明怎么办。
- `spawn`：策略取凭据此刻的 `sandboxPolicy()`（含这次调用批准过的提权），环境取 `processEnv('sandbox')`，在沙箱里起 `cmd`，回 [process 服务](./process.md) 的进程句柄：输出、等待与中止（停掉整个进程组）都同它的 `spawn`。三种情形抛错、不起进程：沙箱不能用；凭据不是触及插件签发的（`isReachCredential` 认不出）；此刻这次调用的命令不在沙箱里执行（档位改了，或没有本地效果，`sandboxPolicy()` 抛错）。

## 2. 消费方

在 `uses` 里声明 `sandbox: optional(sandbox)`，起命令前先看 `present` 与 `status.available`。不能用时不要退回在本机直接跑：命令出不出沙箱由触及判（在本机执行是要人批准的申请），见 [api-reach](../api/api-reach.md) 的「解析与判定」。

```ts
const credential = await caps.reach.use.forCall(callCtx); // 这次调用的凭据
const child = await caps.sandbox.use.spawn({
  cmd: '/bin/sh',
  args: ['-c', command],
  cwd,
  credential,
  signal: callCtx.signal,
});
const result = await child.wait();
```

## 3. 提供方

实现 `SandboxService` 时守住：

1. 只认带品牌的凭据（`isReachCredential`），不认的抛错；不收调用方给的策略或环境。
2. 策略在起进程的同一拍取：取环境要等，等的期间档位可能改了。
3. 按 `SandboxPolicy` 写明的各段先后翻译，后面的压过前面的；读限在根里时另放命令运行少不了的系统目录与工具链目录。
4. 环境只用凭据给的，宿主的环境变量不带进去。
5. 中止信号是调用方的与本插件这次激活的合并：停用、重启时沙箱里的命令同样停下。
6. 启动时的探测接这次激活的中止信号，停用、停机不被它拖住。

提供的服务与 `uses` 在代码与 `package.json` 的 `aalis.service` 里各写一份（见 [清单元数据](../concepts/manifest-metadata.md)），`keywords` 带 `aalis-plugin`。同名多实现时按「本插件偏好 > 全局偏好 > priority > 位次」选一家（[服务模型](../concepts/service-model.md)）。

## 4. 边界

沙箱是操作系统的隔离，不防内核漏洞与沙箱逃逸，不等于虚拟机。各条保护做到哪一步、哪些做不到，见参考实现的文档。

---

- 契约：[api-reach](../api/api-reach.md)（沙箱策略、凭据）· [process 服务](./process.md)（进程句柄与中止）
- 参考实现：[`plugin-sandbox-os`](../plugins/plugin-sandbox-os.md)
- [安全模型](../concepts/security-model.md)
