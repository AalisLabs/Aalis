# 惰性服务访问

Aalis 的服务图是活的：服务名稳定，名字背后的实例会在运行时被替换——插件热重载、或用户切换偏好 provider，都会换掉某个服务名此刻被选中的那一家。访问服务的基本原则是：**每次调用重新解析**。选择层交出的业务句柄就是按这条原则做的活的转发句柄。

这篇说明这套机制为什么这样设计，以及配套手段：`follow`、登记型业务层、固定同一家与动态查询的边界。挑选规则、缺席时的行为、两种句柄（`use`、`list()` 条目的 `use`）各打到哪一家与句柄的边界，以 [选择层与业务层](../core/context.md#选择层与业务层) 为准，本文不重复。

## 每次访问重新解析

业务句柄不是某个实例的快照：每次读属性、调方法都向容器要本插件此刻选中的那一家。把它存起来，之后 provider 换了人，下一次调用照样打到新的那一家。

```typescript
import { INBOUND_PHASE } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { storage } from '@aalis/api-storage';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: 'example-live-handle',
  uses: { storage, hooks },
  apply({ storage, hooks }) {
    // 业务句柄是活的：存进闭包也会跟着换人
    const store = storage.use;
    hooks.use.middleware(INBOUND_PHASE.COMMAND, async (data, next) => {
      await store.writeFile('data:/log.txt', data.message.content ?? '');
      await next();
    });
  },
});
```

一段操作要落在同一家上（先读后写、多步事务），取选中那一条的句柄。它钉在那一条登记上：途中那一家撤回，后续访问抛错，不会把后半段写到另一家：

```typescript
import { INBOUND_PHASE } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { storage } from '@aalis/api-storage';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: 'example-pinned',
  uses: { storage, hooks },
  apply({ storage, hooks }) {
    hooks.use.middleware(INBOUND_PHASE.COMMAND, async (data, next) => {
      const store = storage.list().find(p => p.selected)?.use; // 固定此刻选中的那一家
      if (store) {
        const old = await store.readFile('data:/log.txt', 'utf8');
        await store.writeFile('data:/log.txt', `${old}${data.message.content ?? ''}\n`);
      }
      await next();
    });
  },
});
```

每次访问都按挑选规则重新挑一次，不缓存选择结果，单次访问的开销在几十纳秒量级。required 依赖丢失到本插件被拿下之间也可能短暂选不到，不要假设「声明了 required 就永远选得到」。

## 提供者换人时会发生什么

选中的那一家换人**不会**重启消费者。业务句柄下一次访问就打到新的那一家；有状态资源用 `follow`，登记用登记型业务层。

一次 `reload` 的流程是：关掉当前激活 → 关完回到 pending → 重新 `apply`；不给 `change` 时定义与配置不变，给了 `config` 或 `definition` 先换上新的，再走同一流程。销毁会把该插件登记的服务一并注销，重新激活时新实例重新 `provide`。服务名没变，实例却是全新的：业务句柄随之打到新实例，经动态查询取出的原始实例则还指着旧对象。

改变「选中哪一家」的信号都经同一个出口通知：选择层的 `watch(fn)`，含义是「可能变了，请重读」：

| 信号 | 触发 |
| --- | --- |
| provider 注册 | `provide.use(desc, impl)` |
| provider 注销 | 激活撤回 |
| 偏好切换 | 管理面的 `services.prefer` / `unprefer` |

偏好切换不改变实例集合，只改变选中哪一家。`follow` 对三种信号都跟随选中的那一家。

## `follow`：有状态资源跟随提供者

业务句柄解决的是「每次调用打到此刻选中的那一家」。还有一类需求它不覆盖：一次性把副作用挂上去（SDK 句柄、订阅、登记在提供者实例上的规则）。hub 可能比你晚上线，或中途被换实例。

`x.follow(attach)` 在选中的那一家上挂副作用，换人时先清理旧的再挂新的，交接规则与约束见 [follow](../core/context.md#follow)。

```typescript
import { sessionManager } from '@aalis/api-session-manager';
import { definePlugin, logger, optional } from '@aalis/core';

export default definePlugin({
  name: 'example-follow',
  uses: { sessionManager: optional(sessionManager), logger },
  apply({ sessionManager, logger }) {
    // 定时器跟着选中的会话管理：上线时排上，换人时先撤旧的再排，下线与本插件关闭时撤掉
    sessionManager.follow(sm => {
      const timer = setInterval(() => logger.use.debug(`会话 ${sm.listSessions().length} 个`), 60_000);
      return () => clearInterval(timer);
    });
  },
});
```

登记型能力（工具、命令、页面）不要手写 `follow`：契约包描述符用 `BindingPort.registrar` 造业务层的登记方法，`tools.use.register` / `commands.use.command` / `webui.use.definePage` 已包含「同键替换、提供者换人整体重挂、被定下要关之后拒收」。

## 多提供者与按条目调度

`storage`、`process` 这类服务直接用业务句柄：`caps.storage.use.writeFile(...)`、`caps.process.use.execFile(...)`。存储根在 `@aalis/plugin-storage-local` 这一个提供者内部按 URI 根名路由，消费方不必关心哪个根由谁提供：

```typescript
import { INBOUND_PHASE } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { processService } from '@aalis/api-process';
import { storage } from '@aalis/api-storage';
import { definePlugin } from '@aalis/core';

export default definePlugin({
  name: 'example-handles',
  uses: { process: processService, storage, hooks },
  apply({ process, storage, hooks }) {
    hooks.use.middleware(INBOUND_PHASE.COMMAND, async (data, next) => {
      await process.use.execFile('echo', ['hi']);
      await storage.use.writeFile('data:/notes/today.md', 'ok');
      await next();
    });
  },
});
```

单实例、只要选中的那一家：用 `use`。多实例且要按模型或条目调度：在 `list()` 上按条目 `id` 找，或用对应 `*-api` 的 `resolveXxx` helper（如 `resolveLLMModel(caps.llm, ref, requiredCaps)`，基于选择层的 `list`），不要自己重抄聚合逻辑。storage 的 URI 文法见 [storage URI 文法](./storage-uri-grammar.md)。

## 动态查询没有依赖边

`services.use.get` / `services.use.all` 是管理、展示面用的动态查询：拿到的是原始实例，按全局口径解析（不看本插件偏好），不享有业务句柄的转发语义。查到的服务**不是**声明依赖，不计入激活条件，不享有重绑与关停顺序保证。需要这些保证就写进 `uses`。关停期动态查询可能拿空，这是预期，调用方按提供者不在场处理。

## 注意事项

- 经 `services.use.get` / `all` 取出的原始实例进类字段或闭包，就是失效引用，关闭的先后也不保护它：提供者自己有失效逻辑则调用会抛，没有则可能静默成功（例如旧的工具表对象照样收下登记，只是没有人再读它）。要长期持有，存业务句柄（`caps.x.use`）。
- 清理副作用走 `lifecycle.use.onDispose`，热重载、卸载与停机都会走到；它执行时还能用什么见下文「关停顺序」。
- `follow` 的 `attach` 执行期间退订或换人：刚拿到的清理器不会丢，会立刻按新目标收敛。
- 要枚举所有并存的 provider（管控或展示），用 `x.list()`（本插件口径，条目带业务句柄）或 `services.use.all(desc)`（全局口径，原始实例），同样每次重新枚举。

## 关停顺序

关闭的先后只看 required。`onDispose` 执行时本激活对外的登记已经撤回，它 required 的依赖都还在：停下在手的活、把数据交给 required 的下层并等它确认、释放自己的资源，都放在这里。optional 依赖可能早已下线，用之前看 `present`。

按依赖形状分三种：

- 插件用别的插件的服务（声明为 required 的，含尚未访问的，按服务名算全部提供者，不只是选中的那一家）：提供者等使用方关完才开始关。optional 不参与，没有依赖关系的插件同时关。
- 插件用根激活登记的服务：根等全部插件激活关完才开始关，插件清理时根仍活着。
- 根激活用插件的服务（宿主经 `app.bind` 绑定）：不让插件等根；根清理时插件都已关完，用不到插件的服务。

required 互相等时的处理见 [插件定义与能力](../core/context.md)。

`App.stop()` 进入停机态，把在跑的插件都定下要关。从进入停机态起，新发起的 `register` / `unload` / `enable` / `disable` / `reload` 一律立即返回 false，不改变状态或配置；关闭由这次停机负责，停机是否完成看 `app.stop()`。

单独 unload / disable / reload 提供者时上述先后同样成立：去掉它之后站不住的插件与它一起被定下要关，先关完，提供者之后；仍站得住的不动，提供者撤回登记之后它的调用打到剩下的那一家。

## 一页速查

| 你想做的事 | 用什么 | 不要 |
| --- | --- | --- |
| 调用某服务此刻选中的那一家 | `x.use.method(...)`，句柄可以存起来 | 可选依赖不先看 `x.present` 就调 |
| 可选依赖选不到就当没有 | `x.present ? x.use : undefined` | 不要接住 `ServiceUnavailableError` 当判空 |
| 一段操作固定同一家 | `x.list().find(p => p.selected)?.use`（钉在那一条登记上） | 不要存 `x.use` 当固定：它随选择换人 |
| 把有状态资源挂到会换人的提供者上 | `x.follow(attach)`，attach 同步返回 cleanup | 不要 `async` attach；不要拿 `watch` 自己跟随 |
| 往 hub 登记工具 / 命令 / 页面 | 业务层的登记方法（`tools.use.register` / `commands.use.command` / `webui.use.definePage`） | 不要拿 `services.use.get` 查到的原始实例直接登记（会丢掉换人重挂） |
| 按模型或条目调度 | `x.list().find(p => p.id === id)?.use`、`*-api` 的 `resolveXxx` helper | 不要自己重抄聚合逻辑 |
| 清理资源（连接、定时器、外部句柄） | `lifecycle.use.onDispose`，交接在手数据也放这里 | 不要在这个回调里 await 管理动作：对自己必需的提供者（直接必需或隔着别的插件）必然互等，对别的插件也可能互等 |
| 动态按名查找（无依赖边） | `services.use.get` / `services.use.all` | 不要指望关停期一定还能拿到 |
