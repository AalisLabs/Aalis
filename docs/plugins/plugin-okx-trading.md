# plugin-okx-trading — OKX 交易所接口

**包名**：`@aalis/plugin-okx-trading`  
**源码**：`packages/plugin-okx-trading/src/index.ts`

## 概述

OKX 加密货币交易所 API 集成，支持模拟盘和实盘，包含行情查询、账户管理、下单交易和策略委托功能。默认模拟盘；实盘动用真实资金需显式确认风险（详见下文实盘安全闸）。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-okx-trading',
  subsystem: 'external',
  uses: {
    tools: optional(tools),
    network,                        // 连交易所接口按本实例的出口走：不在时本插件停在等待
    logger,
    config,
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `apiKey` | string | 必填 | API Key：在 OKX 设置中创建的 API Key（secret） |
| `secretKey` | string | 必填 | Secret Key（secret） |
| `passphrase` | string | 必填 | Passphrase：创建 API 时设定的口令（secret） |
| `baseUrl` | string | `'https://www.okx.com'` | API 地址：默认实盘地址，可改为自定义域名；经 [network 服务](../services/network.md)按本实例的出口连。声明 `format: 'base-url'`：不是 http 或 https 的完整地址、带查询串或片段（`?` 或 `#` 之后的部分：插件在它后面拼路径）或带用户名或密码时，由配置校验报错，激活报配置错误，不回落到默认地址 |
| `demo` | boolean | `true` | 模拟盘：启用后将使用模拟交易环境，强烈建议先在模拟盘测试 |
| `confirmRealMoney` | boolean | `false` | 确认实盘风险：关闭模拟盘、用真实资金交易时须打开以确认风险；不打开时只保留查询，不提供下单、策略与划转等交易工具。 |
| `timeoutMs` | number | `15000` | 请求超时 (ms)，不小于 1000 |
| `enableTrading` | boolean | `true` | 启用交易工具：关闭后仅保留查询类工具，不暴露下单/撤单操作 |
| `enableAlgo` | boolean | `false` | 启用策略委托：启用止盈止损 / 计划委托工具 |
| `enableTransfer` | boolean | `false` | 启用资金划转：启用资金账户划转工具 |
| `defaultPageLimit` | number | `20` | 分页查询默认条数：查询订单/账单/成交明细等接口，模型未传 limit 时使用。 |
| `maxPageLimit` | number | `100` | 分页查询最大条数：分页查询一次最多返回的条数，模型要的更多时按这个值算。调大会让单次工具结果变大。 |

分页查询查到的条目整份交给模型；OKX API 本身单页一般最多 100 条（个别接口 300）。

`apiKey`、`secretKey`、`passphrase` 缺一个插件就激活失败，报缺的那一项，WebUI 把它标成待配置。

## 实盘安全闸

三道闸：权限声明、实盘显式确认、启动告警。`demo` 默认 `true`：交易工具默认可用，但走的是模拟环境。

1. **权限声明**：涉及资金或仓位变更的工具（源码 `MUTATING_OKX_TOOLS`）只有 owner 能用，每次调用要 owner 确认（出审批卡）。审批卡只在人亲手发起的一轮里出得了，定时任务等自主的一轮里调不成。其余查询类工具分两档，都不确认：读取账户、订单、资金流水、充值地址等私有数据的查询工具（源码 `ACCOUNT_READ_OKX_TOOLS`）声明 1 级，挡住等级 0 用户经 LLM 读取 owner 的账户数据；行情与 Rubik 指标等公开数据工具是 0 级。owner 可经权限插件的 `authorityOverrides` 逐个改，如 `"tool:okx_place_order": { level: 2, confirm: false }` 让 2 级起的人能用、不再确认。查询类工具声明 `parallel`，同一步里的几次同时查；变更类的不声明，按叫的先后做（见 [api-tools](../api/api-tools.md#同一步里的先后)）：模型在同一步里先调杠杆再下单、先撤单再查挂单的，前一次批过、OKX 回了结果才做后一次。
2. **实盘显式确认**：当 `demo:false`（真实资金）时，必须同时设 `confirmRealMoney:true`，否则插件不注册下单、策略委托、资金划转三组工具（含这三组里的查询工具），只保留行情、指标、账户、订单查询四组。即这三组工具是否注册取决于 `demo || confirmRealMoney`。
3. **启动告警**：实盘启动时打告警日志：开启 `confirmRealMoney` 提示模型可用真实资金下单、撤单、策略委托与资金划转；未开启则提示已禁用交易工具仅保留查询。

只有 owner、要确认的变更类工具：

```
okx_place_order        okx_cancel_order        okx_amend_order
okx_set_leverage       okx_set_position_mode   okx_adjust_margin
okx_batch_place_orders okx_batch_cancel_orders okx_close_position
okx_place_algo_order   okx_cancel_algo_order   okx_transfer
```

## 注册工具

工具通过 `tools` 服务注册到 `okx` 分组（label「OKX 交易」），门槛在注册处按名单统一给出：

- **行情** (`registerMarketTools`)：查询交易对行情、K线、深度
- **指标** (`registerRubikTools`)：Rubik 大数据指标
- **账户** (`registerAccountTools`)：查询余额、持仓、账户信息、账单（带分页）
- **订单查询** (`registerOrderQueryTools`)：历史 / 当前订单、成交明细（带分页）
- **下单** (`registerTradeTools`)：现货/合约下单、撤单、改单、批量、平仓、杠杆/仓位/保证金设置，以及订单详情、近 3 个月成交明细查询 —— 需 `enableTrading` 且实盘安全闸放行
- **策略** (`registerAlgoTools`)：止盈止损（含 oco）/ 计划委托的下单、撤单与查询 —— 需 `enableAlgo` 且实盘安全闸放行
- **资金** (`registerTransferTools`)：资金账户划转，以及划转状态、资金账单、充值地址、充提记录查询 —— 需 `enableTransfer` 且实盘安全闸放行

各组内的查询工具随所在组一起受开关和实盘安全闸控制。

## 只减仓

仓位先平掉了、止损单还挂着的，触发时 OKX 照原数量下单，反向开出一个新仓。所以单向持仓（`posSide` 不写或写 `net`）的永续与交割合约上，`okx_place_algo_order` 的止盈止损（`conditional`、`oco`）没写 `reduceOnly` 时按 `true` 发，触发时只减少已有的仓位；拿它们开仓（如突破买入）要写 `reduceOnly: false`。别的都照 OKX 的默认 `false`、不代填：双向持仓的平仓单本来就只减仓，现货、杠杆与期权不代填，计划委托（`trigger`）本来就用来开仓、不收这个参数，写了 `true` 时不下单、回该改用哪种。

- `cxlOnClosePos: true` 让 OKX 在仓位全部平掉时撤掉这张止盈止损单，须同时是只减仓。默认 `false`：单子留着，之后同方向又开了仓时照样会触发。
- `okx_place_order` 与 `okx_batch_place_orders` 也收 `reduceOnly`，不写按 `false`。
- 只减仓适用于合约模式与跨币种保证金模式的账户。组合保证金模式的账户挂合约的止盈止损，OKX 因它拒单时写 `reduceOnly: false`。
- 数量超过触发时剩下的仓位，OKX 可能整单拒绝：减过仓的，撤掉按剩下的数量重挂。

默认值与适用范围依据 OKX 接口文档的 [策略委托下单](https://www.okx.com/docs-v5/zh/#order-book-trading-algo-trading-post-place-algo-order)与[下单](https://www.okx.com/docs-v5/zh/#order-book-trading-trade-post-place-order)两节。

## 缺条件必填的参数

有的参数在接口那边是有条件才必填的，参数表的 `required` 写不出来。看参数就定得了的，缺了不发请求，回缺哪个：

- `okx_get_instruments`、`okx_get_open_interest`：`instType` 为 `OPTION` 时要给 `instFamily`；
- `okx_get_index_tickers`：`instId` 与 `quoteCcy` 给一个；`okx_get_algo_order_history`：`state` 与 `algoId` 给一个；
- `okx_get_order_detail`、`okx_cancel_order`、`okx_amend_order` 与批量撤单的每一笔：`ordId` 与 `clOrdId` 给一个；改单的 `newSz` 与 `newPx` 至少给一个；
- `okx_place_order` 与批量下单的每一笔：`ordType` 为 `limit`、`post_only`、`fok`、`ioc` 时要给 `px`；
- `okx_place_algo_order`：`trigger` 要给 `triggerPx` 与 `orderPx`，不能附带止盈止损（四项里给了哪一项都不下单）：OKX 计划委托附带的止盈止损放在 `attachAlgoOrds` 数组里（[更新日志](https://www.okx.com/docs-v5/log_en/) 2023-09-20 一条），本工具不收它，要止损的在成交之后用 `conditional` 或 `oco` 另挂；`conditional` 与 `oco` 要给止盈或止损，触发价与委托价一起给；`conditional` 只能给一边（两边都给时 OKX 只执行止损、忽略止盈，不报错），两边都要用 `oco`；`cxlOnClosePos: true` 要同时是只减仓。

批量的有一笔缺，整批都不发，写明是第几笔。要看账户设置才知道的（如双向持仓时的 `posSide`，`okx_get_max_size` 与 `okx_get_max_avail_size` 查杠杆时的保证金币种 `ccy`）照发，由接口报。

## 请求的超时与中止

每个请求带 `timeoutMs` 超时，另接执行器给这次工具调用的中止信号（回合中止时停下），谁先到按谁停。查询类请求中止或超时了就是没查到，回中止原因或超时。改变状态的请求（POST：下单、撤单、改单、平仓、杠杆与仓位模式、保证金、策略委托、划转）发出之后被中止或超时的，OKX 可能已经执行，回「请求已发出后中止，OKX 是否已执行未知：先查询订单、持仓或资金状态，确认之后再决定是否重试」，不报成失败；发出之前已中止的不发请求，回中止原因。改变状态的请求没拿到确切结果的（连接出错、读到一半断开、2xx 而响应体不是 OKX 的回执（截断的 JSON、中转或代理回的网页等）、网关或服务端报 5xx、OKX 的业务码 50004 即它那边的接口超时）同样可能已经执行，回「请求没拿到 OKX 的确切结果（出错原因），是否已执行未知」并提示先查询，连接出错时出错原因带上连接层的错误码（如 `fetch failed: ECONNRESET`）；别的照常报失败。不按连接错误的错误码猜请求发没发出：误报结果未知只多一次查询，误报失败可能让模型重下一单。

## 逐项的结果

下单、撤单、改单的回执逐项带结果（`sCode` 为 0 即这一项成功，否则 `sMsg` 是原因）。批量操作部分成功（OKX 的业务码 2）时照常交回逐项的结果，不报整体失败，否则模型照着整批重下，已经下成的那几单又下一遍。别的业务码报失败时把各项的结果带进报错（单笔下单失败回 1，原因只在逐项结果里）。

## 配置校验

凭证没填全时激活失败（见上）。凭证、地址、模拟盘与实盘确认开关、交易功能开关的显式无效值会报配置错误；地址格式在工具注册前校验。分页上限仍夹在 1–1000，默认条数取整、至少 1 且不超过上限。
