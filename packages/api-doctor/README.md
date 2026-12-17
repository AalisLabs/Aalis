# @aalis/api-doctor

诊断子系统契约：检查项注册、报告类型与 `doctor` 描述符，以及插件未启动时「缺」与「在等」的共享判据 `unmetDependencies`（沿依赖链追到根，诊断、WebUI 与市场的卸载闸共用）。

判据的入口是 `unmetDependencies(status, bySeat, declared)`：`status` 是插件状态快照，`bySeat` 是 `servicesBySeat(services)` 把服务登记按登记方聚起来的一份（登记方 → 服务 → 条数，数各实例在提供什么也用它），`declared` 按插件名问包清单声明的服务（宿主的插件来源给出）。有没有提供者只认 `@aalis/core` 的 `liveSeats(status)` 给的登记方（宿主的根与在运行、在激活的插件）的条目，市场卸载前算谁会断服务也按它认目标与别家在提供什么；往下追根时每个实例提供的服务取它此刻登记着的并上它的包清单声明的。

插件失败给人看的说明：`failureText(entry)` 挂了文字对象的错误取它，其次按 core 自己的失败 code 给本包字典的说明，再其次给失败原值的摘要（`@aalis/schema-log` 的 `summarizeError`：错误消息原样保留，多行消息照样多行，后接 cause 链各层消息的首行），没有失败时为 `undefined`。出口只交出这里给的说明，不下发失败的原值。

检查结果的 `message`、`detail`，以及 `describeUnmet`、`failureText` 给的说法可以是 `@aalis/schema-i18n` 的文字对象（本包字典的 ns 是 `@aalis/api-doctor`），出口按读者语言渲染，日志取原文（`toSource`）。

## 安装

```bash
pnpm add @aalis/api-doctor
```

## 提供

服务描述符：`doctor`（服务名 `doctor`）。

```ts
import { doctor } from '@aalis/api-doctor';
```

实现见 `@aalis/plugin-doctor`。

## 文档

详见 [docs/services/doctor.md](https://github.com/AalisLabs/Aalis/blob/main/docs/services/doctor.md)。

## 许可

见仓库根目录 LICENSE。
