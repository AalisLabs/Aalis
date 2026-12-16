# commands 服务

斜杠指令（`/command`）的注册与分发。第三方插件用它把斜杠命令挂进所有平台共享的入站管道。

- **服务注册名**：描述符 `commands`（`name: 'commands'`），绑定接口 `BoundCommands`。
- **契约包**：`@aalis/api-commands`（类型 + 按激活绑定的 `command` builder）。
- **参考实现**：`@aalis/plugin-commands`，核心类是 `CommandRegistry`。
- **内核视角文档**：`docs/plugins/plugin-commands.md`。

> 绝大多数插件作者只需要登记命令。登记一律走 `commands.use.command(...)`，详见第 4 节。第 3 节只为想替换整个指令引擎的高级作者准备。

---

## 1. 契约：CommandService 接口

```ts
export interface CommandService {
  prefix: string;
  command(name: string, description?: string | TextRef, meta?: InternalCommandMeta): CommandBuilder;
  unregister(name: string, contextId?: string): void;
  execute(name: string, ctx: ExecutionInput): Promise<string | undefined>;
  parseCommand(input: string): { name: string; args: string[]; raw: string } | null;
  hasMatch(head: string, tokens?: string[]): boolean;
  has(name: string): boolean;
  get(name: string): Command | undefined;
  getNode(name: string | string[]): Command | undefined;
  getAll(): Command[];
  aliasesOf(name: string): string[]; // 这个节点各层的 alias，次序同 getAll；分组节点与没有的名字为空
  setExecutionGuard(guard: ExecutionGuard | undefined): void; // 传 undefined 摘掉，退回 fail-closed
}

export interface BoundCommands extends CommandService {
  command(name: string, description?: string | TextRef, meta?: CommandMeta): CommandBuilder;
}
```

Builder 链式追加 `option / argument / action / usage / example`。`commands.use.command` 把 `pluginName` 填成本次激活 id；撤回时只摘自己那一层。不要自己调不带 `contextId` 的 `unregister`。

重要类型：

- **命令名 = 完整点路径**（`'memory.clear.all'`）。名字段必须匹配 `^[a-z][a-z0-9-]*$`。
- **inline DSL**：`<name:type>` 或 `[name:type]`，`type ∈ string|number|boolean|text|raw`。`text` 会吞掉剩余 token、以空格连起；`raw` 收余下的原文，照敲的原样，只能写在最后、带它的指令不收选项（见 [api-commands](../api/api-commands.md) 的「描述、参数与取值」）。位置参数收完还多出来的 token 不被忽略，回「未知子指令或多余参数」、不执行（见 [api-commands](../api/api-commands.md) 的「子指令」一节）。
- **CommandHandler**：`(argv: CommandArgv, ...positionals: unknown[]) => ...`。返回字符串或文字对象即回复，`undefined` 则静默；交回 `{ continueWith }` 时这条消息以那段话为正文接着往下走，只对 `immediate` 的指令生效（见 [api-commands](../api/api-commands.md) 的「接着走」）。
- **ExecutionInput.people**：这条指令那一轮的人（api-authority 的 `peopleOf`：人亲手敲的是发言者，注入的是建立它那一轮的人），守卫按它裁决，帮助按它过滤；`platform` 与 `userId` 是会话的平台与物理发言者。处理函数里按人判的读 `argv.session.people`，要一个具体的人的经 schema-message 的 `onePerson` 取。
- **ExecutionInput.skipConfirm**：供 scheduler 触发的指令免确认，只对这一轮的人都是 owner 的账号的执行生效，不绕过授权。
- **ExecutionInput.confirmIntent**：人亲手输入的指令由入站相位带上，执行守卫需要确认时调它向发出者本人核对意图；没有就按无从确认拒绝。
- **CommandArgv.session.confirm**：同一个当面问的入口交给处理函数，问它自己执行到一半才知道要问的事（问句由处理函数给，怎么回与时限由指令服务接上）；只有人亲手输入的指令有。

---

## 2. 谁提供 / 谁消费

**唯一参考实现**：`@aalis/plugin-commands`。`uses` 含 `gateway` required，`provide.use(commands, registry)`。入站分发发生在 `INBOUND_PHASE.COMMAND`，只解析不带 `source` 的真人入站与声明了 `ownerApproved` 的注入（判据见 [security-model](../concepts/security-model.md#注入的文字不执行指令)），替换指令引擎的实现要照此判。运行时依赖 `@aalis/api-authority` 的 `UNDECLARED_POLICY`、`thresholdRank` 与 `peopleOf`。

**典型消费点**：`plugin-authority`、`plugin-agent`、`plugin-doctor`、`plugin-tool-system`、`plugin-user-profile`、`plugin-user-relation`、`plugin-maimai` 等。`commands` 几乎总是 optional。`plugin-authority` 用 `commands.follow(svc => { svc.setExecutionGuard(guard); ... })` 注入守卫，follow 返回的清理调 `setExecutionGuard(undefined)` 摘掉。

---

## 3. 写一个 provider（替换指令引擎，高级）

**最小必须实现**：`CommandService` 全部方法。

- `command()` 返回可用的 builder，`unregister(name, contextId)` 只摘这一个 `contextId` 那一层。记下 builder 调用、提供者在场时同步转发、换人时重放到新提供者的是绑定门面（经资源口的 `registrar`），provider 不必自己记录；provider 拒收登记时抛错，提供者在场时这个错误原样交给调用方（规则见 [api-commands](../api/api-commands.md)）。
- `execute()` 在调用 handler 之前必须先执行已注入的 `ExecutionGuard`；handler 交回接着走的回复为空。
- 入站相位里 handler 交回接着走的，照 [plugin-commands 的「接着走」](../plugins/plugin-commands.md#接着走) 换正文、接着走后面的相位。
- `parseCommand` / `hasMatch` 要能区分「带前缀但无人注册」与「已命中」。

```ts
import { commands, type CommandService } from '@aalis/api-commands';
import { gateway } from '@aalis/api-gateway';
import { definePlugin, provide } from '@aalis/core';

export default definePlugin({
  name: '@aalis/plugin-my-commands',
  uses: { provide, gateway },
  apply({ provide }) {
    const svc = {} as CommandService;
    provide.use(commands, svc);
  },
});
```

同名 provider 中，消费方选中哪一家按本插件偏好 > 全局偏好 > priority > 位次。

---

## 4. 标准消费方式：登记命令

```ts
import { commands } from '@aalis/api-commands';
import { definePlugin, optional } from '@aalis/core';

export default definePlugin({
  name: '@aalis/plugin-weather',
  uses: { commands: optional(commands) },
  apply({ commands }) {
    commands.use
      .command('weather <city:string> [day:number]', '查询天气。默认查今天，day 写几就查几天后', {
        policy: { level: 0, confirm: false },
      })
      .argument('city', '城市名')
      .argument('day', '几天后，0 是今天')
      .option('unit', '-u <unit:string>', {
        description: '温度单位',
        choices: [
          { value: 'c', description: '摄氏度' },
          { value: 'f', description: '华氏度' },
        ],
        default: 'c',
      })
      .example('/weather 北京')
      .action(async (argv, city, day) => {
        const unit = argv.options.unit as string;
        return `${String(city)} 天气（${String(day ?? 0)} 天后, ${unit}）…`;
      });
  },
});
```

option syntax 速查：

| syntax | 含义 |
| --- | --- |
| `'-v'` | boolean flag，别名 `v`。 |
| `'-p <page:number>'` | number 选项，别名 `p`，必带值。 |
| `'-p [page:number]'` | 值可选。 |
| `'<page:number>'` | 仅长名 `--page`，必带值。 |
| `'-t <type:string[]>'` | `string[]`。 |
| `''`（空） | 纯 boolean flag。 |

登记侧不用判断 `commands` 是否存在：builder 在提供者未就绪时缓存调用、上线后重放。若要读 `getAll()`，先看 `commands.present`，再调 `commands.use.getAll()`；业务句柄的规则见 [选择层与业务层](../core/context.md#选择层与业务层)。

写给 `/help` 看的几条：

- **描述的第一句是摘要**：概览与子指令列表只显示第一句（按句子切分，分号与换行另算句末），显示宽度超过 48 列（中日韩文字记 2 列）会被截断。第一句写成一句短话，细节写在后面；不要把用法写进描述，用位置参数的说明与 `example` 写。
- **位置参数**用 `argument(name, description)` 加说明，帮助里写成 `<名字>` 与 `[名字]`。
- **取值清单**用 `choices`，每项可带说明，帮助里逐项列在选项下面。`string` 选项按它校验取值，`string[]` 不校验。取值随运行时变化的写成返回它们的函数，帮助与校验每次现取。
- **`-h` 与 `--help` 是保留选项**，回这条指令的用法；不能声明名为 `help`、`h` 或别名为 `-h`、`--help` 的选项。
- 有子指令、自身不执行的父指令只登记描述、不写 `action`：裸敲它回的就是 `/help <它>`，不要手写一份帮助。
- 帮助只列调用者能用的指令，判据与执行同一份，见 [plugin-commands](../plugins/plugin-commands.md) 的「帮助」一节。帮助按各平台通用的纯文本输出，`usage` 写的整段帮助也应如此。

**错误边界**：handler 抛错会被 `execute` 捕获，转成 `指令执行失败：<msg>`。

---

## 5. 能力 / 风险 → 影响

指令权限走两轴正交闸，与工具共用同一套 `ExecutionGuard`。

- **权限声明**：`policy: { level, confirm }`（`CommandPolicy`）。`level` 是门槛（整数，或 `'owner'` 即只有 owner），`confirm` 是要不要向发出者本人核对意图；指令没有范围内门槛
- **点路径上取最严**：按原名执行时路径上各层（含同名的几层）写了的声明里门槛取高、要确认的取要；按 alias 执行时取祖先各层与那一层的；一路都没写的按 `UNDECLARED_POLICY`（只有 owner、要确认）
- **`skipConfirm: true` 只免确认，授权仍评估**

声明写在 `commands.use.command` 的第三参 `meta` 上：

```ts
// 2 级起能用，执行前向发出者本人核对
commands.use.command('weather.reset', '清空天气缓存', { policy: { level: 2, confirm: true } }).action(async () => '已清空');
// 只有 owner，执行前核对
commands.use.command('weather.purge', '删除全部天气数据', { policy: { level: 'owner', confirm: true } }).action(async () => '已删除');
// 抬门槛、不要确认；子命令（weather.admin.*）写得更低也按这一层的门槛
commands.use.command('weather.admin', '天气管理', { policy: { level: 2, confirm: false } });
```

handler 内对外抓取须走网络服务的 `fetchUntrusted`；文件读写走 storage URI。storage 不是沙盒。

---

## 6. 边界与注意事项

1. **没有守卫时 fail-closed**：`plugin-authority` 未加载时，等同所有人都是默认等级、没人能确认——门槛高于默认等级或要确认的命令一律拒绝并提示缺少权限插件，其余照常执行。
2. **守卫随 follow 重挂期间存在窗口**：守卫由 plugin-authority 经 `commands.follow` 注入，与命令执行独立；provider 换人瞬间新实例尚未注入守卫，这段时间内需要鉴权或确认的命令按上一条被拒。
3. **同名命令分层覆盖**：不同激活登记同名命令时，plugin-commands 记一条 warn、各占一层，原名执行位次靠前那层的实现（宿主的根最前，插件按实例 id 的码元序，不看登记的先后），安全轴取各层里最严的；被压住的层以 `名字_hash`（alias）露出，按它执行那一层、权限取那一层与祖先的（见 [api-commands 的「同名」](../api/api-commands.md#同名)）。生效的那层撤回后下一层顶上。同一激活再登记同名命令是替换：先撤回自己原来那层。第三方应加领域前缀。
4. **位置参数都是 `unknown`**。
5. **`text` 类型贪婪**，必须放在最后。
6. **纯关键词模式（prefix=''）需命中首段**。
7. **命令命中即终止入站管道**；带前缀却无人注册会放行到下游，带 `source` 又没声明 `ownerApproved` 的注入不解析、同样放行。

---

## 7. 交叉链接

- 概念：`docs/concepts/service-model.md`、`docs/concepts/lazy-service-access.md`、`docs/concepts/manifest-metadata.md`、`docs/concepts/security-model.md`、`docs/concepts/message-llm-pipeline.md`、`docs/concepts/storage-uri-grammar.md`。
- 内核文档：`docs/plugins/plugin-commands.md`、`docs/plugins/plugin-authority.md`、`docs/plugins/plugin-tools.md`、`docs/core/service.md`、`docs/core/context.md`。
