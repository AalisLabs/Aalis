# api-commands — 斜杠指令系统契约

**包名**：`@aalis/api-commands`  
**源码**：`packages/api-commands/src/index.ts`  
**实现**：`@aalis/plugin-commands`

## 概述

定义斜杠指令系统：链式 builder、点路径子指令、描述符 `commands` 与绑定接口 `BoundCommands`。所有插件登记的指令汇聚到 `CommandService`。入站消息是不是指令由网关问它（`recognize`），是的由它执行（`execute`）。

## 关键类型

指令层级用 **name 的点路径**表达（`'memory.clear.all'`），位置参数写在 inline DSL 里：`'memory.set <key:string> [value:text]'`。handler 形参是 `(argv, ...positionals)`。

```ts
interface CommandArgv {
  session: {
    sessionId: string;
    platform: string;      // 会话的平台（指令所在的那条消息的平台），回话按它
    userId?: string;       // 物理发言者（注入的指令没有）
    people: TurnPeople;    // 这条指令那一轮的人：人亲手敲的是发言者，注入的是建立它那一轮的人；按人判的（是不是 owner、查谁的等级）读它，要一个具体的人的（查自己）经 schema-message 的 onePerson 取
    sessionType?: string;
    raw: string;
    confirm?(question: string | TextRef): Promise<boolean>; // 向发出者本人当面问一句，见下文
  };
  options: Record<string, unknown>;
}

type CommandHandler = (
  argv: CommandArgv,
  ...positionals: unknown[]
) => Promise<string | TextRef | CommandContinuation | undefined> | string | TextRef | CommandContinuation | undefined;

interface CommandContinuation {
  continueWith: string;    // 这条消息以它为正文接着往下走，见下文「接着走」
}

interface CommandBuilder {
  option(name: string, syntax: string, options?: OptionRegisterOptions): CommandBuilder;
  argument(name: string, description: string | TextRef): CommandBuilder;
  action(handler: CommandHandler): CommandBuilder;
  usage(text: string): CommandBuilder;
  example(line: string): CommandBuilder;
}

interface OptionRegisterOptions {
  description?: string | TextRef;
  default?: unknown;
  required?: boolean;
  choices?: readonly (string | OptionChoice)[] | (() => readonly (string | OptionChoice)[]);
}

interface OptionChoice {
  value: string;
  description?: string | TextRef;
}

type CommandPolicy = Omit<OperationPolicy, 'inScope'>; // { level, confirm }：指令没有范围内门槛

interface CommandMeta {
  policy?: CommandPolicy;  // 权限声明，见下文「权限声明」
  usage?: string;
  examples?: string[];
  immediate?: boolean;     // 不排队，见下文「先后」
}
```

`session.confirm` 向发出者本人当面问一句：`question` 之后由指令服务接上怎么回与时限，回 `y`、`yes` 或审批卡认的批准词（api-approval 的 `answerWordOf`）为确认（`true`），回别的、时限内不回为取消。只有人亲手敲的指令有它（指令服务执行入站的指令时给），注入的没有。声明了 `confirm` 的指令执行前的意图确认由执行守卫问；`session.confirm` 管的是处理函数执行到一半才知道要问的事，如碰本机的指令经判定要问的项。登记这条指令的插件停用、重载（这一层撤回登记）时，在等的这一问当即按取消交回 `false`，之后他的回复不算这一问的；撤回之后才问的不问，直接交回 `false`。

`session.sessionType` 是平台给的类型名，从入站消息原样透传。类型名由平台自定，不能据它判会话是不是多人：要判，按会话 id 找到认领它的适配器（`resolvePlatformBySession`），用 api-platform 的 `sessionTypesOf` 与 `resolveSessionType` 按它声明的 `multiParty` 判，不看类型名是不是 `'private'`，见 [platform 服务](../services/platform.md)。

### 描述、参数与取值

- **描述的第一句是摘要**：`/help` 概览与子指令列表只显示描述的第一句（按句子切分，分号与换行另算句末），显示宽度超过 48 列（中日韩文字记 2 列）截断加省略号；详情里显示完整描述。所以第一句写成一句短话，细节写在后面，如 `'清空当前会话记忆；用 --type 选择清理类型'`。不另设摘要字段。
- **说明与回复可以是文字对象**：描述、位置参数与选项的说明、取值的说明可以写本包字典的 `t('键')`（`@aalis/schema-i18n`），handler 也可以返回文字对象，都按这条指令所在会话的语言显示；`usage` 与 `example` 是用户照着敲的写法，保持字符串。`example` 照默认前缀写成 `/指令 …`，帮助把行首的 `/` 换成当前的指令前缀。
- **位置参数的说明**：`argument(name, description)` 给 DSL 里声明的位置参数加说明，名字不在 DSL 里时抛错。帮助里位置参数写成 `<名字>`（必填）与 `[名字]`（可选），带说明的另列在「参数」下。
- **位置参数的类型**：`string`、`number`、`boolean` 各取一个词；`text` 收余下的各个词，以空格连起；`raw` 收余下的原文：从它的第一个词起到行尾，照这一行的原文里敲的原样（引号、反斜杠、换行与 `-` 开头的词都不拆、不认，引号开在这一段里没闭合也照收）。`raw` 只能写在最后，带它的指令不收选项，两样都在登记时抛错；它前面的位置参数各取一个词，`-h`、`--help` 只在这几个词里算要帮助。
- **带说明的取值**：`choices` 的每一项可以只写值，也可以写成 `{ value, description }`，帮助里逐项列在选项下面。`string` 选项只收其中之一，取值不在里面时回「只能是」；`string[]` 选项不按它校验，由指令自己核（如 `/clear --type` 按登记的清理类型核）。取值随运行时变化的（如按登记表列出的）把 `choices` 写成返回它们的函数，帮助与取值校验每次调用、现取。注册表交出的 `OptionSpec.choices` 一律是这样的函数（登记时写的数组也包一层），读它的调用一次得到当前的取值。
- **`-h` 与 `--help` 是保留选项**：任何指令后面写 `-h` 或 `--help`（`--` 之前），回的就是 `/help <指令>`，别的参数一概不管、不执行；声明名为 `help`、`h` 或别名为 `-h`、`--help` 的选项时登记抛错。

### 子指令

```
/clear all          → 点路径 clear.all
/clear              → 命中 clear 根节点的 action（若有）
/db migrate up      → db.migrate.up
```

位置参数收完还多出来的词（写错的子指令名、写多了的选项值、带空白没加引号的一个参数）不会被忽略：回「未知子指令或多余参数」并指向 `/help <指令>`（调用者用不了的指令不指过去），不执行，也不进入权限确认；没有处理函数的分组后面写错的子指令名同样这样报；子指令都用不了的分组照旧当作不存在，回「没有指令 <分组>」。父指令要接收自由文本，就声明位置参数，如 `'note [tail:text]'`。子指令按最长前缀匹配，先于位置参数：自由文本的第一个词恰好与某个子指令同名时，整条输入路由到该子指令，不进父指令，只给这个词加引号也一样；把整段自由文本括进一对引号，就作为一个参数交给父指令（整段恰好是子指令名时除外）。

### 权限声明

`policy` 写门槛（`level`：整数，或 `'owner'` 即只有 owner）与要不要确认（`confirm`：向发出者本人核对意图），含义同 [api-authority 的「权限声明」](./api-authority.md#权限声明)。按原名执行时点路径上各层（含同名的几层）写了的声明取最严：门槛取高、要确认的取要，子节点写低了也放不宽父分组的；按 alias 执行时取祖先各层与那一层的（见下文「同名」）。一路都没写的按 `UNDECLARED_POLICY`（只有 owner、要确认）。`Command.policy` 是取最严之后的结果。owner 可在 authority 配置的 `authorityOverrides` 里按能力键改（键形如 `command:clear.all`，值形如 `{ level: 1, confirm: false }`；写 alias 的只管那一层，见 [api-authority 的「两种写法」](./api-authority.md#两种写法)）。

### 同名

不同激活登记同名指令时各占一层，按位次叠放：位次靠前的在栈顶（宿主的根最前，插件按实例 id 的码元序），不看登记的先后。栈顶那层用原名；每一层另有一个只指它的写法 alias，是 api-authority 的 `hashedName(完整点路径名, 这一层的登记方实例 id)`，点路径的 hash 落在末段（`/session set_3fa2c41d`）。

- 被压住的层以 alias 露出：能敲，帮助的概览与分组详情里另列一行，说明照它这一层的；栈顶那层的 alias 也能敲。
- 解析时每一段先认节点名，再认写成 alias 的那一层；认到 alias 就停，后面的都是参数（按 alias 敲的是那一层，不往下找子指令）。
- 权限：按原名执行取同一节点各层与祖先各层里最严的（多压一层只能收紧，注册一个同名指令放不宽门槛）；按 alias 执行取那一层与祖先各层里最严的。`getAll` 的每项两份都带：`policy` 是按露出的写法执行时的，`aliasPolicy` 是按 alias 执行时的。守卫上下文的 `name` 是原名，`alias` 是跑的那一层的。
- 栈顶那层撤回后下一层顶上，用回原名；它的 alias 照旧能敲。重名只记一条 warn，点名两方与露出的写法。
- 两层的 alias 相同（两个登记方实例 id 的 hash 撞上）时，按这个写法只找得到其中靠上的那层：`getAll`、`aliasesOf`、帮助与 `listFor` 里这个 alias 只出一行，是靠上的那层。注册表登记时另记一条 warn，点名两方。

帮助怎么按调用者过滤、怎么排版，见 [plugin-commands 的「帮助」](../plugins/plugin-commands.md#帮助)。

### 接着走

处理函数交回 `CommandContinuation` 时，这条指令所在的入站消息以 `continueWith` 为正文接着往下走（触发判定、流量控制、交给 agent），这一轮的人、发言者、来源与平台不变；指令那一截同别的指令一样不记进聊天记录，记下、交给她的是这段话，指令服务不回话。真人敲的（不带 `source`）预设 `triggerType = 'immediate'`：这个人敲了指令、要她答，按点名她算，群里不点名敲的照样开口（触发插件不再判要不要开口，禁言期与禁言关键词照查，流控对它不查冷却与限速，见 [trigger 服务](../services/trigger.md)）；注入的保持注入方自带的触发类型。只对声明了 `immediate` 的指令生效（见下文「先后」）：排队的指令执行前已在会话的先后里定了位置，交回它时不往下走，记一条错误。怎么接着走见 [plugin-commands 的「接着走」](../plugins/plugin-commands.md#接着走)。

### 先后

入站消息里的指令默认排队：等这个会话里排在它前面的消息与指令都处理完（在跑的一轮与排着的输入开的几轮都结束）才执行，它执行完之前后到的不交给 agent；等的期间会话被删了的不执行、不回话。`immediate: true` 的不排队、当场执行，给要停下前面的那一类与要接着走的用（第一方有 `/stop`、`/bg` 与 `/skills`）。同名的几层按栈顶（跑的那一份实现）的声明，只管先后，不管授权。agent 登记的指令在它重载时敲的，等它回来再执行（见 [plugin-commands 的「先后」](../plugins/plugin-commands.md#先后)）。

## 绑定门面

```ts
interface BoundCommands extends CommandService {
  command(name: string, description?: string | TextRef, meta?: CommandMeta): CommandBuilder;
}
```

`commands.use.command(...)` 把 `pluginName` 填成本次激活 id，登记记在资源口的 `registrar` 上，按点路径名（去掉 inline 位置参数）为键：

- 提供者在场时 builder 的 `option` / `action` 等调用同步转发；缺席时记下，上线后按序重放。
- 提供者换人时整体重挂到新提供者；本次激活关闭时与原语同一拍撤回，不等它所提供服务的下游交接。
- 同一激活再登记同名指令，替换先前那次（只留一层）；不同激活的同名指令照旧各占一层（见上文「同名」）。
- 提供者在场时它拒收的登记（如指令名不合法）原样抛给调用方；缺席时登记照收，上线时再登记失败只记 warn（重放到一半压上的那一层随之撤掉）、留待下次换人重试。
- 撤回时调 `unregister(registryKey, pluginName)`，只摘自己那一层声明。

## 服务接口（节选）

```ts
interface Command {
  name: string;          // 完整点路径名（原名）
  alias: string;         // 只指这一层的写法；原名的节点是栈顶那层的，自动分组节点与 name 相同
  exposed: string;       // 露出的写法：原名的节点与分组是 name，被压住的层是 alias
  pluginName: string;
  description: string | TextRef;
  policy: CommandPolicy; // 按露出的写法执行时的
  aliasPolicy: CommandPolicy; // 按 alias 执行时的（这一层与祖先的）；原名的节点上可能比 policy 宽，被压住的层与分组节点同 policy
  positionalArgs: PositionalArgSpec[];
  options: OptionSpec[];
  usage?: string;
  examples?: string[];
  handler?: CommandHandler;
  isGroup: boolean;
}

type Recognition = 'talk' | 'immediate' | 'queued' | 'unknown';

interface CommandService {
  prefix: string;
  recognize(message: IncomingMessage): Recognition;     // 一条入站此刻是什么，没有后果
  execute(message: IncomingMessage): Promise<boolean>;  // 执行刚认出的一条，交回处理掉了没有
  command(name: string, description?: string | TextRef, meta?: InternalCommandMeta): CommandBuilder;
  unregister(name: string, contextId: string): void;
  getAll(): Command[];                          // 按名字排的每个节点，各自之后跟着它被压住的层（alias 与上面的层相同的不另列）
  aliasesOf(name: string): string[];            // 这个节点各层的 alias（相同的只出一个），次序同 getAll；分组节点与没有的名字为空
  listFor(caller: CommandCaller): CommandListing[];
  setExecutionGuard(guard: ExecutionGuard | undefined): void;
}

interface CommandCaller { sessionId: string; platform: string; people: TurnPeople }
interface CommandListing { name: string; summary: string }
```

`recognize` 与 `execute` 由网关在指令相位里调（见 [api-gateway 的「指令相位」](./api-gateway.md#指令相位)）。`recognize` 不执行、不回话，也不结算在等的意图确认，等的时候可以反复问：

| 交回 | 是什么 |
|---|---|
| `talk` | 普通的话：没有指令前缀的、没有文字的，与不是人亲手写的注入（带 `source` 而没有声明 `ownerApproved`） |
| `immediate` | 认得，不排队：声明了 `immediate` 的指令，与发出者对意图确认的回复 |
| `queued` | 认得，等这个会话里排在它前面的都处理完再执行（见上文「先后」） |
| `unknown` | 带指令前缀而此刻没有登记。登记方随重载撤回登记，此刻没有不等于没有这条指令 |

`execute` 只对在同一拍里认出是 `immediate` 或 `queued` 的调：排不排队由调用方先等好，中间隔了等待的要重新问。回话由指令服务发进这个会话，出错的它自己告警、算处理掉了。处理函数交回接着走的，`message` 就地换成那段话与预设的触发类型，交回 `false`，由调用方当普通的话接着往下走；排队的交回它不生效，记一条错误，算处理掉了。

指令按这一行的原文（含前缀）拆出参数：引号没闭合按它判，`raw` 类型的位置参数从它里面取。

`listFor` 列出调用者能用的指令，供输入框的指令菜单用：与 `/help` 列同一批，过滤也相同（有处理函数、调用者的等级够得着；没有权限服务时按执行时的 fail-closed），分组节点不列，按点路径排；被压住的层跟在它的节点之后，看不看得见按它这一层的权限判。`name` 是敲得出、能执行的写法：完整点路径名，被压住的层写它的 alias（即 `exposed`）。`summary` 是说明的第一句（同 `/help` 的摘要），按调用者所在会话（`{ sessionId, platform }`）的语言渲染好。

`setExecutionGuard` 注入执行守卫；传 `undefined` 摘掉，需要更高等级或确认的指令退回 fail-closed。plugin-authority 激活时注入、停用时摘掉。守卫上下文的 `people` 是这条指令那一轮的人（同 `CommandArgv.session.people`），守卫拦截时回 `{ ok: false, reason }`，原因作为回复交给发出者。

`unregister` 只摘 `contextId`（登记者的激活 id）在这个名字上的那一层，绑定门面的退订代传。注销键是点路径（inline DSL 在注册时被切掉），传 `'memory.clear <key:string>'` 会键不匹配、静默 no-op。

## 典型用法

```ts
import { commands } from '@aalis/api-commands';
import { definePlugin, optional } from '@aalis/core';

export default definePlugin({
  name: '@acme/plugin-example-commands',
  uses: { commands: optional(commands) },
  apply({ commands }) {
    commands.use
      .command('persona [persona:string]', '查看或切换人格', { policy: { level: 2, confirm: false } })
      .argument('persona', '要切换到的人格；不写时查看当前人格')
      .action(async (argv, persona) => {
        if (typeof persona !== 'string' || persona.length === 0) return '当前人格：…';
        return `已切换到 ${persona}`;
      });
  },
});
```

## 实现者

- [@aalis/plugin-commands](../plugins/plugin-commands.md)

## 相关

- `ExecutionGuard` 见 [api-authority](./api-authority.md)
- 守卫上下文的 `skipConfirm` 用于没人可问的受信来源（scheduler 触发的指令）免确认，只对这一轮的人都是 owner 的账号的执行生效；硬禁、封禁与门槛照判
- 守卫上下文的 `confirmIntent` 由 plugin-commands 执行入站的指令、能当面问到发出者时提供，执行守卫用它做意图确认
- 守卫上下文的 `signal` 是跑的那一层撤回登记的信号（登记它的插件停用、重载时断开）：守卫等发出者确认期间断开的，在等的确认作废；守卫放行了、处理函数还没调到时撤回的不再调
