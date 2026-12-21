# @aalis/schema-log

日志的接口、实现、记录类型与日志行格式，不执行 I/O，不依赖别的包。`@aalis/core` 带出 `Logger` 的类型、不带实现，宿主造好 logger 经 `AppOptions.logger` 交给它。

- `Logger`：日志器的接口：`debug` / `info` / `warn` / `error`（消息与附加参数）与 `child(name)`。实现须保证这五个方法不抛错、日志方法不返回 thenable；`child` 不记状态、调多少次都行，交回的也是这样的 Logger。
- `LogEntry`、`LogLevel`：日志中枢、宿主与前端共享的记录类型。
- `LogHub`：日志中枢。logger 把记录推给它，要读日志的（终端、文件、日志页）经 `onEntry` 订阅；`seq` 由它按先后分配。单个监听器抛错（含返回被拒的 Promise）不影响其余监听器，也不让日志调用抛出；监听器本身就是日志的去处，它的错误不再上报。没有进程级的缺省中枢：宿主自己 `new LogHub()`，要隔离就各用各的。
- `DefaultLogger`：`new DefaultLogger(scope, minLevel, hub, now?)`，实现 `Logger`。低于 `minLevel` 的丢弃；`child(name)` 的 scope 是 `scope:name`，级别、中枢与时钟随父（拼出来超过引擎的字符串上限时交回父日志器自己，记录写在父的 scope 下）；时间戳取 `now()`（不给时是当前时间），写成带本地时区偏移的 ISO-8601。附加参数渲染到消息末尾：错误对象输出 stack，其后沿 `cause` 逐层另起一行、以 `[cause] 名称: 消息` 开头（至多 5 层，循环引用与超出层数时末行写明），`AggregateError` 另列 `[errors] N 项` 并逐项缩进列出（至多 10 条），多行消息原样续行；只有最外层带 stack，不展开错误对象的其它属性。渲染绝不抛；消息与附加参数拼出来超过引擎的字符串上限时只记消息。
- `formatLocalIso(date)`：`LogEntry.timestamp` 的写法，带本地时区偏移的 ISO-8601（偏移为 0 时写 `Z`）。不经 `DefaultLogger` 自己造记录的一方用它出时间戳。
- `summarizeError(value)`：抛出值的说明，给展示方用（如插件激活失败的原因 `PluginEntry.failure`）。Error 是消息原样保留（多行消息照样多行），后接 cause 链各层消息的首行，以 ` ← ` 相连（层数上限与循环保护同上；上一层首行已以本层首行结尾的省略本层）；`AggregateError` 之后接子错误的首行（至多 3 条）；别的值取渲染结果的首行并限 200 字符。绝不抛。
- `formatLogLine`、`parseLogLine`：宿主写入、CLI 和 WebUI 读取日志文件时共用的编解码函数。

文件写入、终端显示、历史分页由各消费者负责。

新写入使用带版本的 JSON 行，每条以 LF 结束：

```text
@aalis/log:1 {"seq":42,"timestamp":"2026-09-21T10:20:30.000+08:00","level":"info","scope":"worker","message":"hello"}
```

`formatLogLine` 只写入五个契约字段。字符串中的反斜杠、真实换行、CRLF、控制字符、分隔符和尾部空白可无损恢复；Unicode 行分隔符也会转义，确保一条记录只占一条物理行。时间戳保留原字符串，不重新解释或规范化。

`parseLogLine` 可接收带或不带行尾的记录，要求 `seq` 是有限数字，`level` 是 `debug`、`info`、`warn` 或 `error`，其余三个字段是字符串。缺少版本前缀的行（包括旧的 `seq|timestamp|level|scope|message` 行）、未知版本、损坏 JSON、缺失或非法字段返回 `null`；额外字段不进入返回对象。
