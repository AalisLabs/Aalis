# sandbox 服务 — 系统沙箱

> 面向：要在沙箱里起命令的插件作者（消费方），与要为别的系统写沙箱后端的作者（提供方）。

`sandbox` 在操作系统的隔离里起命令。契约包是 `@aalis/api-sandbox`，服务名 `sandbox`。隔离到哪一步（读写哪些路径、联不联网、联网时连的公网代理、连得到哪些 unix socket）由触及按会话的档位生成（[api-reach](../api/api-reach.md) 的「沙箱策略」），沙箱照着翻成本系统的规则；命令的环境同样由触及给。调用方不自己拼策略，交出这次工具调用的触及凭据即可。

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
  readonly env?: Readonly<Record<string, string | undefined>>; // 另加的环境变量，叠在凭据给的环境上（同名的以它为准，值为 undefined 的不设）
  readonly credential: ReachCredential; // 这次工具调用的触及凭据
  readonly signal?: AbortSignal;
}

interface SandboxService {
  readonly status: SandboxStatus;
  spawn(command: SandboxCommand): Promise<SpawnHandle>;
}

const sandbox: ServiceDescriptor<SandboxService>; // 服务名 'sandbox'

function prepareCommand(
  services: { sandbox: Pick<ServiceSelection<SandboxService>, 'present' | 'use'>; proc: Pick<ProcessService, 'spawn'> },
  call: {
    credential: ReachCredential;
    approve?: ApproveFor;              // 这次调用的 approveFor
    escape?: SandboxEscape;            // 这次调用的出沙箱申请（调用上下文的 escape，见 api-tools）
    requests?: readonly ReachRequest[]; // 工具自己要碰的目标
  },
): Promise<(command: Omit<SandboxCommand, 'credential'>) => Promise<SpawnHandle>>;

function commandResult(
  launch: () => Promise<SpawnHandle>,
  options: Pick<ToolCallContext, 'signal' | 'output' | 'resultMaxTokens' | 'keep'> & { maxOutputSize: number },
): Promise<string>;
```

- `status`：这台机器上的沙箱能不能用；不能用时 `reason` 是给人看的原因，写明怎么办。
- `spawn`：策略取凭据此刻的 `sandboxPolicy()`（含这次调用批过的目标），环境取 `processEnv('sandbox')` 再叠上命令的 `env`，在沙箱里起 `cmd`，回 [process 服务](./process.md) 的进程句柄：输出、等待与中止（停掉整个进程组）都同它的 `spawn`。三种情形抛错、不起进程：沙箱不能用；凭据不是触及插件签发的（`isReachCredential` 认不出）；此刻这次调用的命令不在沙箱里执行（档位改了，或没有本地效果，`sandboxPolicy()` 抛错）。
- `prepareCommand`：起命令的工具共用的一步，先交判定，准了回 `start` 再起。交什么判定按凭据此刻在哪执行、沙箱在不在且能用、申请了 `host` 没有：
  - 凭据的 `exec` 是 `sandbox`、沙箱在且能用、没申请 `host`：交「在沙箱里执行」（`{ effect: 'exec', host: false }`）与申请的读写（路径经凭据的 `at` 取绝对路径）、联网，批过的读写与联网由凭据并进这条命令的沙箱策略；
  - `exec` 是 `host`（全机档），沙箱不在、不能用，或申请了 `host`：交「在沙箱外执行」（`host: true`，沙箱档里要问），申请的读写与联网不交（本机执行不受沙箱限制）；
  - `start` 起每条命令时按凭据那一刻的 `exec` 定在哪起，判定之后改了档的不再判（一次调用依次起几条命令时，中途换档的照此刻的起）：此刻是 `sandbox`、这次调用没在沙箱档里批过在本机执行的，经沙箱起，该联网却没有公网代理可连（凭据的 `networkUnavailable`）时照起、按断网跑，等待的结果在错误输出末尾写明「这条命令没联网」与原因，不退回直连；别的经进程服务在本机起，环境取凭据那一刻的 `processEnv('host')` 再叠上命令的 `env`（Windows 上变量名不分大小写，宿主环境里与命令的 `env` 只差大小写的变量同样让给命令的），此刻没有本地效果（关掉了本机读写）的取环境抛错、什么都不起。在沙箱档里批过在本机执行的（申请了 `host`，或判定时沙箱不在、不能用），之后仍是沙箱档时照批过的在本机起；
  - 上面两种判定与工具自己的 `requests` 一起交一次，不准时抛出它回的话（`require` 的 `message`），什么都不起。判定连同 `approve` 一起交：别人的一轮、范围外与要问的由权限守卫按门槛与档位判（见 [plugin-authority](../plugins/plugin-authority.md)）。准了之后工具可以先经存储做别的（存储认这次批过的目标，如建输出目录），再调 `start`。
  - 凭据此刻带命令的上限（api-reach 的 `limits`，现在只有隔离档）时，`start` 起的命令到了 `seconds` 按中止停下（进程组整组停：命令先退出、留下的同组后台进程也到时停下；Windows 上没有进程组，根进程先退出时留下的进程不在管内），等待的结果在错误输出末尾写明超过了时长上限；Windows 之外经 `/bin/sh` 先设 `ulimit` 再换成命令：每个进程的 CPU 秒数（`cpuSeconds`），单个文件的大小（`bytes` 按 1024 字节一块取整：macOS 的 sh 这样算；按 POSIX 的 512 字节一块算的 sh 上，单个文件的上限是一半）。内存与进程数 macOS 上限不住，不设。文件夹合计在判定里量（见 api-reach 的 `require`）。

- `commandResult`：跑一条命令、收它的结果，交回给模型的 JSON 文本，跑命令的工具共用（`exec` 与用户工具用它）。`launch` 起命令（含它之前的取目录、`prepareCommand`）；它抛出的回 `{ error, exitCode: -1 }`，`signal` 已断开的回 `{ aborted: true, message, exitCode: -1 }`：`message` 是它抛出的话（等判定时中止的，判定写明是回合停下了还是工具撤回了登记、没有执行），起进程时才发现已中止的写「命令已中止，未执行」。起了的输出边跑边写进 `output`（给了的话），结束后回 `{ exitCode, stdout, stderr }`。有一路超过 `maxOutputSize` 个字，或整份放不进 `resultMaxTokens` 时，两路各给同样多的字，尽量多给：短的给全，长的给开头与末尾，中间写明略去多少字；全文先经 `keep` 留下，怎么取写在 `hint` 里（见 [plugin-tools 的「留下全文」](../plugins/plugin-tools.md#留下全文)）。结果取自进程服务 `wait()` 的累积，它没收全的带 `truncated` 写明这里的末尾不是真的末尾。`signal` 断开时被信号结束的另带 `aborted: true` 与 `message`，中止前已正常退出的按实际退出回报、另带 `note: '调用已中止'`；没中止而被信号结束的 `note` 写明是哪个信号。

## 2. 消费方

在 `uses` 里声明 `sandbox: optional(sandbox)` 与 `process: optional(processService)`，经 `prepareCommand` 起命令，不自己判在哪跑：沙箱不能用时不要退回在本机直接跑，在本机执行是要人批准的申请，由触及判（见 [api-reach](../api/api-reach.md) 的「解析与判定」）。工具声明 `touches`（第一方起命令的工具写 `local:exec`、`local:read`、`local:write` 与 `local:network`）与 `sandboxed`（模型可以在调用里申请出沙箱，见 [api-tools](../api/api-tools.md#申请参数)），把调用上下文的 `approveFor` 与 `escape` 交过去。

```ts
const credential = await caps.reach.use.forCall(callCtx); // 这次调用的凭据
const start = await prepareCommand(
  { sandbox: caps.sandbox, proc: caps.process.use },
  { credential, approve: callCtx.approveFor, escape: callCtx.escape },
);
const child = await start({ cmd: '/bin/sh', args: ['-c', command], cwd, signal: callCtx.signal });
const result = await child.wait();
```

给模型的结果要与 `exec` 同一个形状时，把起命令的几步与调用上下文交给 `commandResult`：

```ts
return commandResult(
  async () => {
    const credential = await caps.reach.use.forCall(callCtx);
    const start = await prepareCommand({ sandbox: caps.sandbox, proc: caps.process.use }, { credential, approve: callCtx.approveFor });
    return start({ cmd, args, cwd, env: { ZZ_INPUT: value }, signal: callCtx.signal });
  },
  { ...callCtx, maxOutputSize: 65536 },
);
```

## 3. 提供方

实现 `SandboxService` 时守住：

1. 只认带品牌的凭据（`isReachCredential`），不认的抛错；不收调用方给的策略，调用方给的环境变量只叠在凭据给的环境上。
2. 策略在起进程的同一拍取：取环境要等，等的期间档位可能改了。
3. 按 `SandboxPolicy` 写明的各段先后翻译，后面的压过前面的；读限在根里时另放命令运行少不了的系统目录与工具链目录。
4. 环境用凭据给的加命令的 `env`，宿主的环境变量不带进去；读限里放的工具链目录只按凭据给的 `PATH` 算，命令的 `env` 不放宽它。
5. 中止信号是调用方的与本插件这次激活的合并：停用、重启时沙箱里的命令同样停下。
6. 启动时的探测接这次激活的中止信号，停用、停机不被它拖住。

提供的服务与 `uses` 在代码与 `package.json` 的 `aalis.service` 里各写一份（见 [清单元数据](../concepts/manifest-metadata.md)），`keywords` 带 `aalis-plugin`。同名多实现时按「本插件偏好 > 全局偏好 > priority > 位次」选一家（[服务模型](../concepts/service-model.md)）。

## 4. 边界

沙箱是操作系统的隔离，不防内核漏洞与沙箱逃逸，不等于虚拟机。各条保护做到哪一步、哪些做不到，见参考实现的文档。

---

- 契约：[api-reach](../api/api-reach.md)（沙箱策略、凭据）、[process 服务](./process.md)（进程句柄与中止）
- 参考实现：[`plugin-sandbox-os`](../plugins/plugin-sandbox-os.md)
- [安全模型](../concepts/security-model.md)
