# 宿主的装配

**包名**: `@aalis/core`  
**源码**: `packages/core/src/host.ts`

## 概述

`App` 只管插件的装配与启停。配置文档、插件发现、读日志、重启与关机这几项宿主服务怎样接到 `App` 上，这个实例怎样起来、怎样结束，由 `createHost(platform)` 做：先后是固定的，不依赖平台。平台只交来它才知道的那几样（`HostPlatform`）：文档存在哪、日志写到哪、插件从哪里来、怎样换一个新实例、停完之后怎样结束运行。

Node 的那一份是 `@aalis/runtime` 的 `start`（见 [Node 宿主](../architecture/runtime.md)）；为别的环境写宿主，给出自己的 `HostPlatform`。

## 接口

```ts
function createHost(platform: HostPlatform): Host;

interface HostPlatform {
  config: { initial: Partial<ConfigDocument>; provider?: ConfigProvider; secrets?: SecretStoreInit };
  logger(level: LogLevel): Logger;
  loader: PluginLoader;
  configSync?: ConfigSyncOptions;
  logs?: HostLogSource;
  restart?: RestartStrategy;
  exit?(stopped: boolean): void;
  addDirectory?(
    dir: string,
    options: { shared(specifier: string): boolean },
    driver: PluginSourceDriver,
  ): PluginDirectory;
}

interface Host {
  readonly app: App;
  start(): Promise<boolean>;
  shutdown(): Promise<boolean>;
  readonly ending: AbortSignal;
}

interface HostLogSource {
  hub: { onEntry(listener: (entry: LogEntry) => void): () => void };
  readRecent?(limit: number, accept: (entry: LogEntry) => boolean): Promise<LogEntry[]>;
}

interface RestartStrategy {
  restart(opts: {
    stop: () => Promise<boolean>;
    signal: AbortSignal;
    rollback?: RestartRollback;
  }): void | Promise<void>;
}

interface PluginSourceDriver {
  readonly app: App;
  rescan(): Promise<string[]>;
  reload(name: string): Promise<boolean>;
}
```

## 平台交来的各项

- `config`：配置文档。`initial` 是初始内容；`provider` 管落盘与外部变更的监听，不给时文档只在内存里；`secrets` 是密钥存储，不给时密钥以明文留在文档里。三项的规则见 [运行态与配置文档](config.md) 的「宿主的做法」。
- `logger(level)`：造 `App` 的日志器。`level` 是文档里的 `logLevel`，按 `CORE_CONFIG_SCHEMA` 判定：没写的是默认值；写错的也按默认值，并在 `App` 日志器的 `config` 子日志器上记一条告警。只在装配时读一次，改了要重启。
- `loader`：插件加载器 `PluginLoader`（`discover`、`load`，可选的 `reload` 与 `stale`），回答到哪里找插件、怎么导入。
- `configSync`：插件配置同步的政策（`trimUnknownFields: false` 保留 `configSchema` 之外的字段）。
- `logs`：日志的来源，见「读日志」。
- `restart`：重启策略，见「重启」。
- `exit(stopped)`：见「插件请求关机」。
- `addDirectory(dir, options, driver)`：把安装集之外的一个目录接成插件来源，交回 [`PluginDirectory`](plugin-source.md)。`driver` 是接目录用得到的那几项：`app`，与 plugin-source 同义的 `rescan` 与 `reload`（加载器不能重新导入时 `reload` 照常导入一遍）。

## 交回时的状态

`createHost` 返回时还没有登记任何插件，根上已经独占提供：

| 服务 | 什么时候有 |
|---|---|
| [`host-config`](host-config.md) | 总有。文档里的服务偏好已经应用，先于全部提供者 |
| [`plugin-source`](plugin-source.md) | 总有。`reload` 在加载器有 `reload` 时才有，`addDirectory` 在平台给了同名的钩子时才有 |
| [`host-logs`](host-logs.md) | 平台给了 `logs` |
| [`host-restart`](host-restart.md) | 平台给了 `restart` |
| [`host-shutdown`](host-shutdown.md) | 平台给了 `exit` |

对初始化或关闭迟迟不结束的插件的点名也已接上。插件的初始化与关闭没有时限：core 一直等，不因为慢而拿下它。一个条目停在 `activating` 满 30 秒时，宿主记一条 warn 点出它；停在 `deactivating` 满 30 秒时同样记一条，写明它在等谁（对方还没关完，或还没交还挂在它服务上的跟随），或是它自己的初始化、撤回或清理没返回。同一次只记一条。停机期间不记：那时还没关完的由停机的等待上限报（见下面「停机」）。时长从宿主经状态通知看到它进了这个状态算起，不随系统时间的调整变；状态通知是合并过的，两次通知之间离开又回到同一个状态的与前一次算同一次。

平台要在根上另加服务的（如 Node 宿主的 `host-paths`），在调 `start()` 之前经 `host.app.bind({ provide })` 加。

## 冷启动：`Host.start()`

1. 接上配置的热重载：从这里起，文档或密钥存储在外面被改了都读得进来，按新内容同步并重载受影响的实例，不等首批起完；首批登记之前改的，首批按改后的那一份登记。
2. 发现并登记首批插件：经加载器发现、导入，逐个按 `configSchema` 同步它在文档里的配置段，连同禁用标记把配置（解析密钥引用后）交给 `app.plugins.register`；等到没有正在初始化的插件。
3. 发起一次保存，把配置文件对齐到这时各键的说明（生成的文本与盘上相同时不重写）；不等它写完。
4. 点名依赖没满足的插件：仍是 `pending` 的插件，它 required 的服务此刻没有提供者的，各记一条 warn，写明缺的服务。提供者只认 [`liveSeats`](service.md) 给的登记方登记的条目。
5. 让出一个任务（零延时的定时器）：最后激活的插件在初始化里漏接的拒绝，平台到这时才报出，`start()` 在它之后才兑现。

做完兑现 `true`。只做一次，再调交回同一个 Promise。兑现之前开始了停机或受理了重启的，这次启动不算完成，等那一次结束落定后兑现 `false`：第 2 步落定之前开始的，第 2 步落定后不再往下做；第 3 步起才开始的，这几步照做完。停机开始或重启受理之后才调的不接热重载、不发现插件，同样兑现 `false`。第 2 步里开始停机的分两种：还在等首批插件各自这一次初始化的，等它们返回（停机已取消这些初始化）就不再往下做，`start()` 在 `shutdown()` 落定后兑现 `false`；已经在等此后才起的插件（靠别的插件在初始化里发布的服务才起的）的，要到停机关到宿主的根时才落定（那时插件都已关完）：有插件的清理不返回，`start()` 就一直不落定，`shutdown()` 到时照常兑现 `false`。

## 停机：`Host.shutdown()`

只做一次，再调交回同一个 Promise。受理当场记下：此后还没受理过的重启请求被拒，`Host.ending` 随即断开。下一个微任务里开始停 `App`，至多等配置文档的 `stopTimeoutSeconds`（秒，默认 30，停的时候现读、改了不用重启，0 表示一直等；写错的按默认值并告警）。内核与 `App` 不计时，这个上限由 `createHost` 计。到时还没停完的记一条 error，点出还在关的插件与各自在等谁（`getStatus()` 的 `waitingFor`）。停完或到时，再等在途的重启落定，兑现停完了没有。

停完之后做什么由调用方接在这个 Promise 上：Node 宿主的信号处理在这里写完日志、退出进程。

平台发起的停机与插件经 `host-shutdown` 请求的都断开 `Host.ending`，只是重启的不断开；交给重启策略的 `signal` 也是它。Node 宿主据此认出停的途中出错的退出仍是有意的停机。

平台要停就调 `Host.shutdown()`，不直接调 `host.app.stop()`：宿主管结束的那一套（断开交给重启策略的信号、带上限的等、`exit`）都接在它上面，直接停 `App` 的，`start()` 也不知道停机已经开始。

## 重启

平台给了 `restart` 才提供 [`host-restart`](host-restart.md)。插件请求重启时：

- 只受理一次：已受理过的再调记一条 debug 后返回。
- 还没受理过而停机已经开始（`Host.shutdown()` 已受理，或 `App` 已在停）的抛错。
- 受理后在下一个微任务里把控制交给策略的 `restart({ stop, signal, rollback })`：何时停、何时起下一个实例、新实例没接管怎么办都由策略定。策略抛错或交回被拒的 Promise 只记一条 error。
- `stop()` 停掉 `App`，交回停完了没有。它与 `Host.shutdown()` 共用同一次带上限的停：哪边先调都只停一次、只计一次时。
- `signal` 在 `Host.shutdown()` 受理时断开：重启途中断开了，要的是停下，还没起新实例的不再起。`Host.shutdown()` 等策略返回才兑现，所以策略里不要等 `Host.shutdown()`（两边互等），要停就调交来的 `stop()`。
- `rollback` 是发起方给的回滚凭据，原样交给策略。

## 插件请求关机

平台给了 `exit` 才提供 [`host-shutdown`](host-shutdown.md)。插件请求关机时走 `Host.shutdown()` 的那一次停机，停机落定之后调一次 `exit(stopped)`，平台在这里结束运行；请求几次也只调一次。平台自己发起的停机不经 `exit`。两边交叠时，各自接在停机之后的动作按请求的先后做。

## 读日志

平台给了 `logs` 才提供 [`host-logs`](host-logs.md)：

- `hub.onEntry` 是日志中枢的订阅口：每记一条按序调一次，记下的当场分发（记这一条的调用返回之前调完各 listener），回调里再记的排在当前这一条之后、同一轮里分发完。带历史的订阅靠这一点交接：`readRecent` 读得到的记录不是已经分发过、就是正在这一轮里分发。listener 抛错（含交回被拒的 Promise）由中枢接住、只丢掉这一次，不影响别的订阅者；分发一条的途中退订的，这一条不再调它。
- `readRecent(limit, accept)` 交回本轮启动以来最后 `limit` 条符合 `accept` 的日志，按 `seq` 升序。调用那一刻已经记下的都要读得到：把日志写成文件的宿主先把还没写的写完再读。不给时没有历史：`recent()` 交回空数组，带历史的订阅只收此后的。

带历史的订阅由 core 交接：先在中枢上订阅、把到的实时记录排着，历史只取排着的第一条之前的，补发完按序送排着的（历史里已经送过的不再送，订阅者在回调里同步记的也排在后面），都送完才直通，按 `seq` 不重不漏。读历史失败时记一条 warn，只送此后的。

## 最小的宿主

```ts
import { createHost, definePlugin, type Logger, type PluginLoader } from '@aalis/core';

const logger: Logger = {
  debug() {},
  info: console.log,
  warn: console.warn,
  error: console.error,
  child: () => logger,
};
const plugins = [definePlugin({ name: 'hello', apply() {} })];
// 插件从一张表里来
const loader: PluginLoader = {
  discover: async () => plugins.map(({ name }) => ({ name, source: name })),
  load: async descriptor => plugins.find(({ name }) => name === descriptor.source) ?? null,
};

const host = createHost({ config: { initial: {} }, logger: () => logger, loader });
await host.start();
// ……
await host.shutdown();
```

文档只在内存里，上表的宿主服务只有 `host-config` 与 `plugin-source`；要落盘、读日志、重启、由插件关机，各给对应的平台项。
