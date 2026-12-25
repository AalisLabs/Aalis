# commands 服务

斜杠指令（`/command`）的注册与分发。第三方插件用它把斜杠指令挂进所有平台共享的入站管道。

- **服务注册名**：描述符 `commands`（`name: 'commands'`），绑定接口 `BoundCommands`。
- **契约包**：`@aalis/api-commands`（类型 + 按激活绑定的 `command` builder）。
- **参考实现**：`@aalis/plugin-commands`，核心类是 `CommandRegistry`。
- **内核视角文档**：`docs/plugins/plugin-commands.md`。

> 绝大多数插件作者只需要登记指令。登记一律走 `commands.use.command(...)`，详见第 4 节。第 3 节只为想替换整个指令引擎的高级作者准备。

---

## 1. 契约（`@aalis/api-commands`）

类型、服务接口 `CommandService`、绑定门面与 builder 见 [api-commands](../api/api-commands.md)，本篇不再重列。

---

## 2. 谁提供 / 谁消费

**唯一参考实现**：`@aalis/plugin-commands`。`uses` 含 `gateway` required，`provide.use(commands, registry)`。入站由网关在 `INBOUND_PHASE.COMMAND` 的默认动作里问 `recognize`、调 `execute`，只有不带 `source` 的真人入站与声明了 `ownerApproved` 的注入当指令解析（判据见 [security-model](../concepts/security-model.md#注入的文字不执行指令)），替换指令引擎的实现要照此判。

**典型消费点**：`plugin-authority`、`plugin-agent`、`plugin-doctor`、`plugin-tool-system`、`plugin-user-profile`、`plugin-user-relation`、`plugin-maimai` 等。`commands` 几乎总是 optional。`plugin-authority` 用 `commands.follow(svc => { svc.setExecutionGuard(guard); ... })` 注入守卫，follow 返回的清理调 `setExecutionGuard(undefined)` 摘掉。

---

## 3. 写一个 provider（替换指令引擎，高级）

**最小必须实现**：`CommandService` 全部方法（列在 [api-commands](../api/api-commands.md) 的「服务接口」，含给输入框指令菜单的 `listFor`）。

- `command()` 返回可用的 builder，`unregister(name, contextId)` 只摘这一个 `contextId` 那一层。记下 builder 调用、提供者在场时同步转发、换人时重放到新提供者的是绑定门面（经资源口的 `registrar`），provider 不必自己记录；provider 拒收登记时抛错，提供者在场时这个错误原样交给调用方（规则见 [api-commands](../api/api-commands.md)）。
- `recognize(message)` 不能有后果：网关等的时候反复问。要分清带前缀但没人登记的（`unknown`，网关在宿主还没落定时等登记方回来）与普通的话（`talk`，不等）；要排队的交 `queued`，由网关先等前面的处理完。
- `execute(message)` 调用 handler 之前必须先执行已注入的 `ExecutionGuard`；handler 交回接着走的，照 [plugin-commands 的「接着走」](../plugins/plugin-commands.md#接着走) 就地换正文，交回 `false`。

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

## 4. 标准消费方式：登记指令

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
- **示例**用 `example(line)`，照默认前缀写成 `/指令 …`：帮助把行首的 `/` 换成当前的指令前缀，行里别处的 `/` 照写。
- **取值清单**用 `choices`，每项可带说明，帮助里逐项列在选项下面。`string` 选项按它校验取值，`string[]` 不校验。取值随运行时变化的写成返回它们的函数，帮助与校验每次现取。
- **`-h` 与 `--help` 是保留选项**，回这条指令的用法；不能声明名为 `help`、`h` 或别名为 `-h`、`--help` 的选项。
- 有子指令、自身不执行的父指令只登记描述、不写 `action`：裸敲它回的就是 `/help <它>`，不要手写一份帮助。
- 帮助只列调用者能用的指令，判据与执行同一份，见 [plugin-commands](../plugins/plugin-commands.md) 的「帮助」一节。帮助按各平台通用的纯文本输出，`usage` 写的整段帮助也应如此。

**错误边界**：handler 抛错会被指令服务捕获，回 `指令执行失败：<msg>`。

---

## 5. 能力 / 风险 → 影响

指令权限走两轴正交闸，与工具共用同一套 `ExecutionGuard`。

- **权限声明**：`policy: { level, confirm }`（`CommandPolicy`）。`level` 是门槛（整数，或 `'owner'` 即只有 owner），`confirm` 是要不要向发出者本人核对意图；指令没有范围内门槛
- **点路径上取最严**：按原名执行时路径上各层（含同名的几层）写了的声明里门槛取高、要确认的取要；按 alias 执行时取祖先各层与那一层的；一路都没写的按 `UNDECLARED_POLICY`（只有 owner、要确认）
- **`skipConfirm` 只免确认，授权仍评估**：守卫上下文（api-authority 的 `ExecutionGuardContext`）的字段，plugin-commands 给带 `ownerApproved` 的注入（定时任务触发的指令，没人可问）填上；只在这一轮的人都是 owner 的账号时免确认，硬禁、封禁与门槛照判

声明写在 `commands.use.command` 的第三参 `meta` 上：

```ts
// 2 级起能用，执行前向发出者本人核对
commands.use.command('weather.reset', '清空天气缓存', { policy: { level: 2, confirm: true } }).action(async () => '已清空');
// 只有 owner，执行前核对
commands.use.command('weather.purge', '删除全部天气数据', { policy: { level: 'owner', confirm: true } }).action(async () => '已删除');
// 抬门槛、不要确认；子指令（weather.admin.*）写得更低也按这一层的门槛
commands.use.command('weather.admin', '天气管理', { policy: { level: 2, confirm: false } });
```

handler 内对外抓取须走网络服务的 `fetchUntrusted`；文件读写走 storage URI。storage 不是沙盒。

---

## 6. 边界与注意事项

1. **没有守卫时 fail-closed**：`plugin-authority` 未加载时，等同所有人都是默认等级、没人能确认——门槛高于默认等级或要确认的指令一律拒绝并提示缺少权限插件，其余照常执行。
2. **守卫随 follow 重挂期间存在窗口**：守卫由 plugin-authority 经 `commands.follow` 注入，与指令执行独立；provider 换人瞬间新实例尚未注入守卫，这段时间内需要鉴权或确认的指令按上一条被拒。
3. **同名指令分层覆盖**：不同激活登记同名指令时，plugin-commands 记一条 warn、各占一层，原名执行位次靠前那层的实现（宿主的根最前，插件按实例 id 的码元序，不看登记的先后），安全轴取各层里最严的；被压住的层以 `名字_hash`（alias）露出，按它执行那一层、权限取那一层与祖先的，两层的 alias 撞上时只找得到靠上的那层（见 [api-commands 的「同名」](../api/api-commands.md#同名)）。生效的那层撤回后下一层顶上。同一激活再登记同名指令是替换：先撤回自己原来那层。第三方应加领域前缀。
4. **位置参数都是 `unknown`**。
5. **`text` 类型贪婪**，必须放在最后。
6. **纯关键词模式（prefix=''）需命中首段**。
7. **指令命中即终止入站管道**；带前缀却无人注册的在宿主都落定后放行到下游，带 `source` 又没声明 `ownerApproved` 的注入不解析、同样放行。

---

## 7. 交叉链接

- 概念：`docs/concepts/service-model.md`、`docs/concepts/lazy-service-access.md`、`docs/concepts/manifest-metadata.md`、`docs/concepts/security-model.md`、`docs/concepts/message-llm-pipeline.md`、`docs/concepts/storage-uri-grammar.md`。
- 内核文档：`docs/plugins/plugin-commands.md`、`docs/plugins/plugin-authority.md`、`docs/plugins/plugin-tools.md`、`docs/core/service.md`、`docs/core/context.md`。
