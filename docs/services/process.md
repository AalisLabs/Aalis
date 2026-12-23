# process 服务

## 1. 定位

把所有 `node:child_process` / `node:os` / `node:fs` 直读用法收口到一个能力插件后面，让业务插件无需直接 import 这些 Node 内置模块，即可**执行子进程、创建临时目录、读取 OS 外部文件**。

- 服务注册名：描述符 `processService`（`name: 'process'`）。契约不给 bind，业务层就是 `ProcessService` 形状的活句柄（`caps.process.use`）。
- 契约包：`@aalis/api-process`（`packages/api-process/src/index.ts`）。
- 默认实现：`@aalis/plugin-process-local`（`packages/plugin-process-local/src/index.ts`）。

> 注意：**process 不是沙箱**。`spawn` 产生的子进程拥有宿主进程的完整 OS 权限（默认继承宿主全量 `process.env`），`readExternalFile` 可读任意 OS 路径。替模型跑的命令要隔离，请看 [sandbox 服务](./sandbox.md) 与第 6 节。

> 路径来自外部时请传 `maxBytes`。典型场景是 OneBot 实现端动作应答里交回的附件路径——不传上限就意味着把对方指定的任意大小文件整份读进堆。`readExternalFile` 在给了 `maxBytes` 时会先 `stat` 再决定读不读。

---

## 2. 契约

### 2.1 `ProcessService`

```ts
interface ProcessService {
  spawn(cmd: string, args: readonly string[], opts?: SpawnOptions): SpawnHandle;
  execFile(cmd: string, args: readonly string[], opts?: SpawnOptions): Promise<ExecResult>;
  makeTempDir(prefix: string): Promise<TempDirHandle>;
  readExternalFile(path: string, maxBytes?: number): Promise<Uint8Array>;
}
```

### 2.2 `SpawnOptions`

```ts
interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  verbatim?: boolean;
  timeout?: number;
  input?: string | Uint8Array;
  detached?: boolean;
  stdio?: 'pipe' | 'ignore' | 'inherit';
  pipes?: number;
  maxBuffer?: number;
  signal?: AbortSignal;
}
```

`env` 的语义是**替换**：给了就是子进程的完整环境（传白名单即只给白名单），不给时继承宿主环境；要在宿主环境上加几项，调用方自己展开 `{ ...process.env, ...extra }`。第三方实现须遵守替换语义。@aalis/plugin-process-local 在 Windows 上载入时给宿主自己的环境设上 `NoDefaultCurrentDirectoryInExePath`，之后起不带目录的程序名（`git`、`cmd.exe`）只从 `PATH` 与系统目录里找，不先找子进程的工作目录。`verbatim` 只在 Windows 上有意义：参数原样用空格接成命令行，不加引号也不转义，`cmd /c` 后面的整条命令要这样交。`input` 是标准输入要写入的内容，写完就关；不给时标准输入接空设备：读它的命令当即读到头，看标准输入是不是管道来定读哪里的程序（如不给路径的搜索程序）也不当成有一路输入。要边跑边往里写的，不经本服务。`pipes` 是标准的三路之外另开几条双向管道，子进程里是从 3 起的文件描述符，这一头是句柄的 `pipes`，按描述符的先后，调用方自己监听它们的 `error`；`stdio` 不是 `'pipe'` 时不开。`maxBuffer` 缺省由实现给安全默认（本地实现 = 10MB）。

`signal` 是中止信号，语义由契约规定，提供方必须遵守（忽略它的实现不合约，调用方的中止会静默失效）：

- 调用 `spawn` 时已中止：不创建子进程，同步抛出 `signal.reason`；`execFile` 随之 reject。
- POSIX：中止时对整个进程组先发 `SIGTERM`，宽限后组里还有成员就整组 `SIGKILL`。宽限由实现定，本地实现为 2000ms（导出常量 `ABORT_KILL_GRACE_MS`）。升级定时器不因直接子进程退出而取消，孙进程可能还在。`wait()` 照常以 `ExecResult` 落定，`signal` 为终止信号；`execFile` 按非零退出 reject，错误对象上挂 `result`。
- Windows：没有进程组，也没有优雅终止。中止时趁根进程还活着立即结束整棵进程树（本地实现为 `taskkill /PID <pid> /T /F`），不设升级定时器：根进程一死，孙进程就不在它的树上，之后再按树结束找不到它们，pid 被复用时还会误杀无关的进程树。`wait()` 照常落定，但 `signal` 不保证有值（强制结束通常是退出码 1、`signal` 为 `null`）。
- 子进程创建失败（没有 pid）时不登记监听。POSIX 上中止管到进程组空了为止：直接子进程先退出、组里还有成员（`cmd &` 留下的后台进程）时照样整组停；组空了之后必须摘掉监听，之后再中止不对任何进程发信号，以免打到被复用的进程组。Windows 上与以 `detached: true` 起的，子进程退出后摘。
- POSIX 下中止与超时一样只打原进程组：主动脱离进程组的后代（`setsid`、以 `detached: true` 另行启动的进程等守护化写法）不受影响。

### 2.3 句柄

```ts
interface ExecResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  truncated?: boolean;
}

interface SpawnHandle {
  pid: number | undefined;
  stdout: Readable | null;
  stderr: Readable | null;
  pipes: readonly Duplex[];
  wait(): Promise<ExecResult>;
  kill(signal?: NodeJS.Signals): boolean;
  unref(): void;
}

interface TempDirHandle {
  path: string;
  uri: string;
  cleanup(): Promise<void>;
}
```

### 2.4 导出的工具函数

- `makeTempDirViaStorage(storage, prefix): Promise<TempDirHandle>` ——**供 provider 使用的辅助**。基于一个支持 `resolveLocalPath` 的 `StorageService`（传 `caps.storage.use` 即可）。`cleanup()` 删不掉时不抛。

消费方没有单独的入口函数，直接经业务句柄 `caps.process.use` 调用（见 §5）。

---

## 3. 谁提供 / 谁消费

### 提供方

`@aalis/plugin-process-local`——`provide.use(processService, service)`。

### 典型消费点（均经业务句柄 `use` 调用）

`plugin-tool-system`、`plugin-sandbox-os`、`plugin-media`、`plugin-office`、`plugin-adapter-onebot`、`plugin-asr-*`、`plugin-llm-ollama`、`plugin-package-manager`、`plugin-tool-browser`、`plugin-webui-server`、`plugin-file-reader`、`plugin-tool-math`。

传 `signal` 的消费点：`plugin-tool-system` 的 `exec`、`plugin-office` 的 `pdf_convert` 与 `plugin-draw` 的动图编码传工具执行器给这次调用的中止信号（这些工具都声明可转后台：在前台时随回合中止，停止键即停掉命令；转到后台之后随停止、工具撤回登记与执行器停用中止，见 [plugin-tools](../plugins/plugin-tools.md#转后台与后台任务)），不另设超时（隔离档里的 `exec` 与 `pdf_convert` 另有触及给的时长上限，经 sandbox 服务的 `prepareCommand` 合进信号）；`plugin-sandbox-os` 的 `spawn` 交调用方的信号与本次激活的 `lifecycle.use.signal` 合成的那个（调用方不给时只交后者）、启动探测传本次激活的；`plugin-file-reader` 取 PDF 文字、取 DOCX 正文与图片与 `plugin-tool-math` 的 `math_symbolic` 起的 node 子进程同样交这两个合成的（调用方不给时只交后者）；`plugin-image-generation` 改图之前的 ffmpeg 重编码也交这两个合成的，每张另设 60 秒超时。

---

## 4. 写一个 provider

接口四个方法**都必须实现**，`SpawnOptions.signal` 的中止语义（§2.2）同样要实现，否则停止键无法停止 exec 与用户工具起的命令。`makeTempDir` 可转发 `makeTempDirViaStorage`。替换默认实现时用 `priority` 抬高。

```ts
import { makeTempDirViaStorage, processService, type ExecResult, type ProcessService, type SpawnHandle, type SpawnOptions, type TempDirHandle } from '@aalis/api-process';
import { type StorageService, storage } from '@aalis/api-storage';
import { definePlugin, provide } from '@aalis/core';

class RemoteProcessService implements ProcessService {
  files!: StorageService;
  spawn(_cmd: string, _args: readonly string[], _opts?: SpawnOptions): SpawnHandle {
    throw new Error('未实现');
  }
  execFile(_cmd: string, _args: readonly string[], _opts?: SpawnOptions): Promise<ExecResult> {
    throw new Error('未实现');
  }
  makeTempDir(prefix: string): Promise<TempDirHandle> {
    return makeTempDirViaStorage(this.files, prefix);
  }
  readExternalFile(_path: string, _maxBytes?: number): Promise<Uint8Array> {
    throw new Error('未实现');
  }
}

export default definePlugin({
  name: '@aalis/plugin-process-remote',
  uses: { provide, storage },
  apply({ provide, storage }) {
    const svc = new RemoteProcessService();
    svc.files = storage.use;
    provide.use(processService, svc, {
      priority: 50,
      label: 'Process / remote',
    });
  },
});
```

---

## 5. 标准消费方式

直接经业务句柄 `process.use` 调用。它是活的，选择、缺席与固定同一家的规则见 [选择层与业务层](../core/context.md#选择层与业务层)。

```ts
import { processService } from '@aalis/api-process';
import { definePlugin, logger } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-process',
  uses: { process: processService, logger },
  apply({ process, logger }) {
    const proc = process.use;
    void proc.execFile('git', ['rev-parse', 'HEAD'], { timeout: 5000 }).then(result => {
      logger.use.info(result.stdout.trim());
    });
  },
});
```

### 临时目录：try/finally cleanup

`makeTempDir` 拿到的目录**必须在 finally 里 cleanup**。

### 服务缺失 / 可选依赖

- **硬依赖**：`uses: { process: processService }`。
- **可选依赖**：`optional(processService)`，先看 `process.present` 再调用。

### 错误边界

- `execFile` 非零退出会 **reject**，错误对象上挂 `result: ExecResult`。
- `spawn().wait()` **不会**因非零退出 reject，只在子进程 `'error'` 时 reject；超时与中止都是正常 resolve。
- `signal` 已中止时 `spawn` 同步抛出 `signal.reason`，调用方要把 `spawn` 放进 try。
- `wait()` 兑现时，子进程写出的都已经送到此前挂在 `stdout`、`stderr` 上的监听；它退出之后管道一直没读完的（孙进程占着、有人暂停了读），等到实现的宽限为止。实现方须遵守：边跑边收的一方等到它兑现就留下全文。

---

## 6. 能力 / 风险 → 影响

process 是框架里**权限最高的能力**之一。约束分两层：

### Provider 侧

- **maxBuffer 边读边计数**：超限即停止累积并标 `truncated`，**不杀进程**。
- **stdin error 必须挂监听**：否则 EPIPE 会 `uncaughtException` 崩整个宿主。

### Consumer 侧

process 本身**没有内核级鉴权门**——风险控制落在**调用它的工具**上。`plugin-tool-system` 的 `exec` 与 `plugin-office` 的 `pdf_convert` 经 [sandbox 服务](./sandbox.md) 的 `prepareCommand` 起命令：按会话的档位与调用里的出沙箱申请在沙箱里或本机跑，在本机执行要过触及的判定，环境取触及凭据给的（不继承宿主进程的环境）；转到后台的 `exec` 由执行器的 `background_stop` 按中止契约停掉，只停得了同一会话里的任务，0 级、不确认。

### 不是沙箱

`readExternalFile` 显式**绕过 storage root** 读任意 OS 路径——只用于「外部推来的本地路径」。路径必须是绝对路径或 `file://` 加绝对路径，相对路径直接拒绝：宿主进程的 cwd 不带语义，按它解析会因启动目录不同读到不同的文件。受沙箱约束的读写请走 [storage 服务](./storage.md)。

### detached fire-and-forget

启动不需要等待的进程：`detached: true` + `stdio: 'ignore'` + `.unref()` 三者缺一不可。

本地实现在 POSIX 下**对所有子进程都设 `detached`**，目的是让子进程自成进程组组长，超时、中止与 `kill()` 才能打到孙进程。

本地实现的补杀放在本插件的 `lifecycle.use.onDispose` 里：把 process 声明成必需的插件整个关完本插件才开始关（required 互相等的几个除外），它们先在自己的清理里按自己的方式停下各自的子进程（随中止信号停、发退出命令、等它写完），剩下的再收；可选地用 process 的插件与本插件不排先后，它们的子进程可能先被这里收掉。未显式 `detached: true` 的进程组在登记表里。登记表在模块级、与看门进程同寿，一个进程一份：同一进程里启动了几个 App 的也共用，其中一个的本插件关闭就收表里全部的组。停机时对表里仍有成员的组先整组 `SIGTERM`，宽限（`ABORT_KILL_GRACE_MS`）后还有成员的补 `SIGKILL`，停机等到收完，维持「Aalis 退出，工具子进程一起退出」；显式 `detached: true` 的 fire-and-forget 不登记。单独停用、重启、卸载本提供者时同样收：去掉它之后站不住的插件与它一起被定下要关、先关完；可选依赖它的插件不随之关闭，它们的子进程被收掉，`wait()` 以被信号结束的结果落定。直接子进程退出后组里的进程也都退了的，随即撤销登记；组里还有成员的，每秒探一次，空了撤销：空出来的组号可能被别的进程复用，停机与中止都不再对它发信号（撤销时摘掉中止的监听）。

宿主进程退出时还没收掉的进程组由看门进程收尾（仅 POSIX）：宿主没走完停机就退出（崩溃、被 `SIGKILL`、未捕获异常）时的全部进程组。第一个进程组登记时启动一个自成进程组的 `sh`，登记与撤销逐条经管道告诉它；宿主不论怎么退出，内核都会关掉这条管道，它读到结尾就对仍登记的组照停机的规矩先 `SIGTERM`、宽限后 `SIGKILL`。

---

## 7. 边界与注意事项

1. **工具层 `maxOutputSize` 只管给模型多少**。`wait()` 累积多少由 provider 的 `maxBuffer` 管，超过的部分不再累积、`truncated` 为 true，要末尾的边跑边从 `stdout`、`stderr` 收。自写工具切勿在 process 之上再叠一个无上限累加器。
2. **`readExternalFile` = confused-deputy**。不要把用户/LLM 可控字符串直接喂进去。给了 `maxBytes` 才先 stat。
3. **`timeout` 走 SIGKILL，无优雅期，打的是整个进程组。** 中止（`signal`）在 POSIX 下先 SIGTERM、宽限后才 SIGKILL（§2.2）。
4. **`wait()` 在 `'exit'` 后只等一个短宽限（200ms）就返回。** 子进程退出后孙进程的输出会被丢弃。
5. **`spawn` 不接 shell 字符串。** 要 shell 特性须显式 `spawn('/bin/sh', ['-c', cmd])`。

---

## 8. 交叉链接

- [服务模型](../concepts/service-model.md)
- [懒服务访问](../concepts/lazy-service-access.md)
- [清单元数据](../concepts/manifest-metadata.md)
- [存储 URI 文法](../concepts/storage-uri-grammar.md)
- [安全模型](../concepts/security-model.md) / [authority](../plugins/plugin-authority.md)
- [storage 服务](./storage.md)
- [sandbox 服务](./sandbox.md)
- [tools](../plugins/plugin-tools.md) / [context](../core/context.md)
