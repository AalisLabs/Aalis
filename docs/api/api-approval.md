# api-approval — 审批契约

**包名**：`@aalis/api-approval`  
**源码**：`packages/api-approval/src/index.ts`  
**实现**：`@aalis/plugin-session-server`

## 概述

模型发起、需要批准的操作以审批对象的形式出现：发起方发起并等结算，审批推给审批面，能批的人应答，结局回给发起方。审批只有一种，发起方给出这一张谁能批（`canAnswer`）、卡上写的要什么人批（`approver`）与调用里写的原因（`reason`）。本包定义服务描述符 `approvals`（服务名 `approvals`）、审批对象与请求的类型、审批面的登记接口，以及各审批面共用的卡片清洗与截断函数 `sanitizeForCard`、`clipForCard`、参数的写法 `paramsForCard`、各结算来源给人看的原因 `SETTLEMENT_REASONS` 与打字应答的识别 `answerWordOf`，不含实现。

三类使用方：

- **发起方**（执行守卫）：`request(req, signal)` 发起一个审批并等它结算。拒绝时结局里带着回给模型的话。
- **审批面**（WebUI、聊天窗口）：经绑定门面 `registerSurface(name, windows?)` 登记，随激活撤回。审计里的审批面取登记身份（审批面名与登记它的插件实例），不取调用方自报。WebUI 的每个客户端（一条连接，浏览器与终端客户端各算一条）`attend` 一次，在场上报与应答都经它；聊天窗口不判在场：登记时给了 `windows` 的审批面收聊天窗口里发起的审批，窗口里的应答经 `respond(who, answer)` 带上回复的人。聊天窗口由 [plugin-chat-approval](../plugins/plugin-chat-approval.md) 登记（审批面 `chat`）。
- **展示方**：`list()` 列出推出、还没结的审批；`approval:created`、`approval:settled` 事件。

目前审批的目标只有工具调用。

## 出不出卡由发起方判

审批服务不判这一轮能不能出卡：发起了就排队、推出，只有一种例外：所在会话是子会话的，子会话里没有人在场批，不出卡，当场按拒绝结算（来源 `subtask`）。第一方的发起方是 plugin-authority 的执行守卫，它按这一轮从哪里来、会话的审批设置、调用里写没写原因判过才发起，判据见 [plugin-authority](../plugins/plugin-authority.md)。请求带这一轮的人（`people`，见 [api-authority](./api-authority.md) 的 `originTurnOf`），记进审计；恰好一个人时他是提请求的人，可以撤掉这张卡（见下文「应答」）。

## 流程

1. **发起**：`request(req, signal)`。`signal` 是发起方的中止信号（回合中止、工具撤回登记等）；请求上的 `stale` 是发起方撤卡的信号（如这个会话的档位、审批设置或权限变了）。
2. **推给谁**：接入有两种。客户端覆盖全部审批，身份能批这一张（`canAnswer`；不能批的，推给它只会让审批空等）、在场的才推、才算：客户端上报活动，最近一次活动在时限内的算在场，推给它、还没结的审批也让它一直算在场。聊天窗口覆盖聊天窗口的会话里的审批（所在会话是记了聊天窗口的根会话，IM 的群与私聊），推给登记时给了 `windows` 的审批面，不看那里有谁、能不能批，一直算在场。发起时没有覆盖它的在场接入，直接按拒绝结算，发起方立即拿到原因。
3. **排队**：同一会话的审批串行，一次只推出一张卡，不同会话之间并行；等待从卡推出那一刻算起，到期时刻是这张审批自己的事实，记在审批对象的 `expiresAt` 上。轮到推出时没有覆盖它的在场接入的，同样直接按拒绝结算。
4. **推送**：推出时推给覆盖它的在场接入：在场、能批的客户端，与聊天窗口。不在场的客户端变为在场时补推它能批的、还没结的；客户端上报离开时，推给它、还没结的对它算没收到，之后变为在场时同一张再推一次（按 id 收即不重复）。不能批的客户端收不到推送。给了 `windows` 的审批面接上（登记，或提供者换人之后重挂）时补推还没结的聊天窗口里的审批。
5. **应答**：先答先得。已经结算的一律回 `approval-settled`，不论接入覆盖不覆盖它；还在等的，`approvalId` 要是本服务签发的、归这个接入覆盖（否则回 `not-found`），应答人（客户端的身份；聊天窗口里是 `respond` 带上的回复的人）要能批这一张（否则回 `forbidden`），`contentHash` 要一致。这一轮恰好一个人时（请求的 `people`），他应答拒绝是撤掉自己这张，不要求他能批；他不能批却批准（含这一轮都批）的，`contentHash` 一致就当场按拒绝结算（来源 `unqualified`），回 `{ ok: true }`。应答要是审批对象 `options` 里有的一项（否则回 `forbidden`）。
6. **这一轮都批**：请求带回合（`turnId`）、没有转到后台、没有申请的项（`asks`）的卡多一项 `approve-turn`。有人点了它，这张批准；之后同一会话同一回合里同一条登记（`alias`）的请求不出卡、按批准结算（已经排着的当场结算），条件是三条都成立：它没有申请的项；点的人此刻能批它（`canAnswer`）；它的 `people` 里此刻不能批的人，都在点的那一张的 `people` 里。所以后来进到这一轮的人能批的照样免卡，不能批的照常出卡；子代理是别的会话、别的回合，不算在内。回合结束之后，这一回合点的不再算。
7. **结算**：能批的人批准或拒绝、这一轮的那个人撤掉自己这张或批不了却批准，结算记下应答人（`by`）；等满时限按拒绝结算；推出之后不再看在场，覆盖它的在场接入都没了（客户端断开、上报离开，审批面的登记撤回）也等满时限；卡在等时这个会话里来了真人发的、叫到她的别的消息（不是应答词），这个会话里推出的与排着的当场按拒绝结算（来源 `next-message`；转到后台的调用要的除外），那条消息照常往下走。发起它们的工具调用所在的那次模型回复里，之后才轮到、要批的几次（「这一轮都批」罩着的也算）也按同一句话当场拒绝，不出卡；模型在下一次回复里才看得到这句话，那时再叫的照常，要出卡的出卡，罩在「这一轮都批」下的批准；发起方撤卡、发起方的中止信号断开（回合中止等）、审批服务停止时按 cancelled 结算；回合正常结束不算，转到后台的调用要的照样等着。结算推给拿到过这条请求的接入，带上怎样结算的（`ApprovalSettlement`）。
8. **回给模型**：批准只放行这一次，第一方的执行守卫照这一轮的人执行，不换成批的人。拒绝时结局里的 `message` 写明被什么拦下、能不能再申请，不论在哪个会话发起都是这个格式，不指名应答人。
9. **审计**：请求与决定成对记下，不进模型上下文。

时限、在场的判据、怎样认出「叫到她的别的消息」与审计的落点由实现定，默认实现的取值见 [plugin-session-server](../plugins/plugin-session-server.md#审批)。

## 类型

```ts
interface ApprovalRequest {
  sessionId: string;
  turnId?: string;            // 发起它的回合；没有回合的卡不能「这一轮都批」
  callId?: string;            // 客户端据它把审批卡挂到工具卡上
  people: readonly ApprovalIdentity[]; // 这一轮的人（平台与账号），记进审计；恰好一个人时他是提请求的人
  tool: string;               // 名字（原名），写在卡上
  alias: string;              // 只指这一条登记的写法（api-authority 的 hashedName）：同名的登记有几条时，卡上的事实按它取要执行的那一条的展示种类
  args: Record<string, unknown>;
  rule: string;               // 命中的规则，记进审计
  approver: number | 'owner'; // 要什么人批：几级以上，或只有 owner
  reason: string;             // 调用里写的原因
  asks?: string[];            // 申请的项：判定要问的各项与原因（如读围栏外的某个路径），写在卡上
  canAnswer: (who: ApprovalIdentity) => boolean; // 这个人能不能批，由发起方给，按应答的那一刻判
  stale?: AbortSignal;        // 发起方撤卡：断开时没结的这张按 cancelled 结算
}

interface Approval {
  id: string;                 // 由审批服务签发
  sessionId: string;
  turnId?: string;
  callId?: string;
  tool: string;
  facts: ApprovalFacts;
  approver: number | 'owner';
  reason: string;
  asks?: string[];            // 申请的项
  options: Array<'approve' | 'approve-turn' | 'deny'>; // approve-turn 是「这一轮都批」，请求带回合、没有 asks 时才有
  contentHash: string;        // 会话、回合、调用、工具与参数的哈希，应答时原样带回
  expiresAt: number;          // 到期的时刻（毫秒时间戳），审批服务推出时按它的等待时限填
  state: ApprovalState;
}

type ApprovalState = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
type SettledState = Exclude<ApprovalState, 'pending'>;   // 结算之后的四种结局

interface ApprovalSettlement {
  state: SettledState;
  source: ApprovalSource;
  at: number;                 // 结算的时刻
  by?: ApprovalIdentity;      // 应答人，有人应答时才有
  forTurn?: true;             // 按「这一轮都批」批准的：点的那一张，与之后因它免卡的
}

type ApprovalOutcome =
  | { approvalId: string; approved: true }
  | { approvalId: string; approved: false; source: ApprovalSource; message: string };
```

`canAnswer` 与 `stale` 只在进程内交给提供者，不进推给审批面的审批对象：审批面不判谁能批，卡上照 `approver` 写要什么人批；带 `asks` 的在原因之后写申请的项。

`state` 的结局：批准为 `approved`；拒绝（含这一轮的那个人撤掉自己这张、批不了却批准，子会话里不出卡，卡在等时来了别的消息）为 `denied`；没人应答（没人在场、等满时限）为 `expired`；发起方撤卡、中止信号断开、服务停止为 `cancelled`。

`ApprovalSource` 是结算从哪里来：`answer`（有人应答；因「这一轮都批」免卡批准的也是它，`by` 是点的人，带 `forTurn`）、`unqualified`（这一轮的那个人不能批却批准，按拒绝结算，`by` 是他）、`absent`（发起时没有覆盖它的在场接入，或排在同一会话后面的、轮到它推出时没有了；聊天窗口里的审批在给了 `windows` 的审批面登记着时不会这样结算）、`subtask`（所在会话是子会话，子会话里不出卡，发起时当场结算）、`timeout`、`next-message`（卡在等时这个会话里来了真人发的、叫到她的别的消息，不是应答词，按拒绝结算；同一次模型回复里叫出、之后才要批的随它）、`settings-changed`（发起方撤卡，如这个会话的档位、审批设置或权限变了）、`turn-ended`（发起方的中止信号断开，如回合中止）、`shutdown`。

`SETTLEMENT_REASONS` 按来源给出 `answer` 之外的结算给人看的原因，是文字对象，如 `timeout` 是「等待超时」：WebUI 的工具卡与终端都用它写「已按拒绝，<原因>」「已撤销，<原因>」。

### 事实

卡片上的事实按工具定义上声明的展示种类（[api-tools](./api-tools.md) 的 `display`）从参数里取，各项逐字、与执行的参数一致：

```ts
interface ApprovalFacts {
  command?: string;                         // 命令类工具声明的命令（命令写在定义里的是定义里的原文，参数全在 params）
  cwd?: string;                             // 命令类工具声明的工作目录
  diff?: { path: string; patch: string };   // 改文件类工具声明的路径，与删、加两侧的统一差异
  params: Record<string, unknown>;          // 其余参数，逐字
}
```

`diff.patch` 是删、加两侧按行求出的统一差异：两侧共有的行以空格开头、删的行以 `-` 开头、加的行以 `+` 开头，行间用 `\n` 隔开；去掉行首，上下文行与删的行依次用 `\n` 接起来是删的一侧，上下文行与加的行接起来是加的一侧。例如 `file_edit` 声明 `oldText` 为删的一侧、`newText` 为加的一侧，`file_write` 与 `file_append` 只有加的一侧 `content`（不读原文件）。用掉的参数不在 `params` 里重复。展示种类按请求的 `alias` 取要执行的那一条登记上的，同名的别的登记不算。没声明展示种类的工具（参数名叫 `command`、`path` 也一样）全部参数都在 `params` 里。

## 审批面

```ts
interface ApprovalSurface {
  readonly name: string;      // 登记名（如 webui、chat）
  attend(who: { platform: string; userId: string }, sink: ApprovalSink): ApprovalAttendance;
  respond(who: { platform: string; userId: string }, answer: ApprovalAnswer): ApprovalResponse;
}

interface ApprovalSink {
  requested(approval: Approval): void;
  settled(approvalId: string, settlement: ApprovalSettlement): void;
}

interface ApprovalAttendance {
  presence(active: boolean): void;
  respond(answer: ApprovalAnswer): ApprovalResponse;
  leave(): void;
}
```

- `registerSurface(name, windows?)` 经绑定门面登记：同一激活同名再登记替换旧的，提供者换人自动重挂，随激活撤回。审计记的审批面是登记名加登记它的插件实例。
- 给了 `windows` 的审批面接着聊天窗口：聊天窗口的会话里的审批一推出就经 `windows.requested` 推来，不看那里有谁、谁最近说过话、能不能批，接上时补推还没结的，结算经 `windows.settled` 推来。这些审批因此一直有覆盖，没人批时等满时限按超时结算。别的会话（WebUI 与终端里建的）发起的不推给它。卡发到哪个窗口、怎么认窗口里的回复由审批面定。
- `respond(who, answer)`：聊天窗口里的应答，`who` 是回复的人，应答人就是他；只认还在等、在聊天窗口的会话里的审批，登记时没给 `windows` 的审批面一律不认（回 `not-found`，已经结算的回 `approval-settled`）。其余同下面的 `respond(answer)`。
- `attend(who, sink)`：接入一个客户端，`who` 是它经认证得出的身份，应答人就是它；覆盖全部审批，只给 owner 的面（WebUI 的连接，含终端客户端的）：别的身份接入会收到各会话里它能批的审批、看到别的会话的工具与参数。审批推送与结算推送经 `sink` 到达。一张审批只推给能批它的客户端，只因这样的审批算在场；不能批的应答回 `forbidden`。
- `presence(true)` 表示刚有活动（WebUI 另要页面可见），`presence(false)` 表示离开、即刻不在场，推给它、还没结的审批对它算没收到，变为在场时补推。推给它、还没结的审批让它一直算在场，不随最近一次活动满时限失效。从没上报过的客户端不算在场。撤掉（`leave()`）的接入收不到推给过它、还没结的审批的结算。
- `respond(answer)` 回 `{ ok: true }` 或 `{ ok: false, refusal, message }`，`refusal` 取 `forbidden`（应答人不能批这一张，也不是这一轮的那个人；或这张没有所选的一项）、`not-found`（不是本服务签发的 id，或还在等的审批不归这个接入覆盖）、`approval-settled`（已经结算，不论接入覆盖不覆盖它）、`hash-mismatch`、`unavailable`（审批服务不在）。被拒时的 `message` 是给应答人看的原因，可以是文字对象（`string | TextRef`）。
- 审批服务不在场时，接入的客户端照样拿到句柄：在场上报不生效，应答回 `unavailable`（`respond(who, answer)` 也是）。服务上线或换了提供者之后，客户端在下一次上报或应答时在新的登记上重新接入；`windows` 随登记重挂即接上。
- 登记撤回（登记它的插件停用）时，它的客户端都不再算在场，`windows` 也不再覆盖聊天窗口里的审批：推出的照样等满时限，排着的轮到时没有别的在场接入就按没人在场结算。

### 卡片清洗

```ts
function sanitizeForCard(text: string): string;
function clipForCard(text: string, limit: number): { head: string; omitted: number; tail: string };
function paramsForCard(params: Readonly<Record<string, unknown>>): string;
function answerWordOf(text: string): 'approve' | 'approve-turn' | undefined;
```

事实是逐字的参数，可能带控制符、双向控制符与零宽字符，显示之前一律经 `sanitizeForCard` 清洗，各审批面共用：

- C0 与 C1 控制符、DEL 转义成 `\x1B` 的样子显示，ANSI 转义序列因此整段看得见；换行与制表符保留。
- 双向控制符、零宽字符等看不见的字符（Unicode 格式符、行与段分隔符、落单的代理项）换成 `⟨U+202E⟩` 的样子。

原文的每个字符都显示出来，不隐藏、不改变顺序。

`clipForCard` 同样清洗，原文超过 `limit` 个字符时只保留开头与结尾共 `limit` 个字符：交出清洗过的两段与中间省略的字数（没有截断时 `omitted` 为 0、整段在 `head`），由显示方在两段之间按读者语言写明省略了多少。截断按原文的码点算，不切开代理对、转义或占位符；由多个码点组成的表情（国旗、键帽、肤色修饰等）可能被切开。

`answerWordOf(text)` 认打字回的应答词，让人打字应答的审批面（聊天窗口与 WebUI 的输入框）共用：去掉首尾的空白（含全角空格）与常见标点（`。！!.~，,？?：:`）之后，整条恰为「同意」或 `approve` 是批准，恰为「这一轮都同意」或 `approve turn` 是这一轮都批，英文不分大小写；别的（「同意吗」「同意不了」）交出 `undefined`。哪张卡、谁的应答由审批面定。

`paramsForCard` 把参数写成卡上的文字：一项一行「名字: 值」，字符串的值照原文（多行的按原文换行），其余的值写成缩进两格的 JSON；续行一律再缩进两格，顶格的行总是一项的开头，值里的换行冒充不了另一项。交出的是原文，显示前照旧经 `sanitizeForCard` 或 `clipForCard`。WebUI 的审批卡与工具卡、聊天审批的「参数」都用它。

## 服务接口

```ts
interface ApprovalService {
  request(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome>;
  list(filter?: { sessionId?: string }): Approval[];
  attachSurface(name: string, registrant: string, windows?: ApprovalSink): SurfaceBinding;   // 经绑定门面调用
}

interface BoundApprovals extends ApprovalService {
  registerSurface(name: string, windows?: ApprovalSink): ApprovalSurface;
}
```

事件：

| 事件 | 参数 | 时机 |
|---|---|---|
| `approval:created` | `Approval` | 一个审批推给了审批面 |
| `approval:settled` | `Approval`（`state` 是结局） | 一个推出过的审批结算了 |

发起时就被拒绝、或排队期间就结算的请求没有推出过，不发这两个事件，只记审计。

## 使用

发起方：

```ts
import { approvals } from '@aalis/api-approval';

// uses: { approvals: optional(approvals) }
if (!caps.approvals.present) return '需要批准，但没有审批服务，操作没有执行';
const service = caps.approvals.use;
const outcome = await service.request(
  {
    sessionId,
    turnId,
    callId,
    people, // 这一轮的人
    tool: name,
    alias, // 只指这一条登记的写法（守卫上下文的 alias）
    args,
    rule: `${capability} 声明需确认`,
    approver: 'owner', // 门槛是 owner 的，或判定要问的：只有 owner 能批
    reason, // 调用里写的原因
    canAnswer: who => authority.isOwner(who.platform, who.userId),
  },
  signal,
);
if (!outcome.approved) return outcome.message;
```

进程内的审批面：

```ts
import { approvals, clipForCard } from '@aalis/api-approval';

// uses: { approvals: optional(approvals) }
const surface = caps.approvals.use.registerSurface('<审批面名>');
const attendance = surface.attend({ platform: '<平台>', userId: '<账号>' }, {
  requested: approval => {
    const { head, omitted, tail } = clipForCard(approval.facts.command ?? approval.tool, 400);
    showCard(omitted === 0 ? head : `${head}…（省略 ${omitted} 字）…${tail}`);
  },
  settled: (approvalId, { state }) => closeCard(approvalId, state),
});
attendance.presence(true);   // 有输入时
const reply = attendance.respond({ approvalId, decision: 'approve', contentHash });

// 接着聊天窗口：聊天窗口的会话里的审批一推出就推来，窗口里的应答带上回复的人
const chat = caps.approvals.use.registerSurface('<审批面名>', {
  requested: approval => postToWindow(approval),
  settled: (approvalId, { state }) => closeCard(approvalId, state),
});
const answered = chat.respond({ platform: '<平台>', userId: '<回复的人>' }, { approvalId, decision: 'approve', contentHash });
```

经会话协议接入的客户端由传输层把登记得到的审批面交给 `sessionProtocol.connect`，见 [api-session-protocol](./api-session-protocol.md#在场与审批)。

## 实现者列表

- [@aalis/plugin-session-server](../plugins/plugin-session-server.md#审批)
