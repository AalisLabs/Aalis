# util-openai-compat（OpenAI 兼容的对话模型）

> 这是一个 **util 包**：零服务、不进 DI 容器。在 `package.json` 里依赖它，然后直接 `import` 使用。util 包的统一约定见 [清单元数据 → util 关键词](../concepts/manifest-metadata.md)。

## 概述

`@aalis/util-openai-compat` 是走 OpenAI Chat Completions 写法的模型插件共用的那一份客户端：`/chat/completions` 的请求体、非流式应答与 SSE 流式解析（思考的拆分、工具调用按位次缓冲与进度、usage 与结束原因）、停顿超时、报错（状态码提示、上游说明、超时、连不上、读应答途中断开、插件已停用或重载）、消息里网址形式的图片取回内联，以及 `/models` 的模型发现、并上 `customModels`、每个模型登记一个 `llm` 条目（套上 `metered` 与 `retrying`）与 `refresh`。服务之间的写法差异由使用方经 `Dialect` 给出，同一类缺陷只修这一处。

源码 `packages/util-openai-compat/src/`（`client.ts` 是请求、解析与报错，`index.ts` 是模型发现与登记）。给人看的报错在本包的字典里，服务的叫法（`Dialect.provider`）作参数。消费者：[plugin-llm-openai](../plugins/plugin-llm-openai.md)、[plugin-llm-deepseek](../plugins/plugin-llm-deepseek.md)；[plugin-llm-ollama](../plugins/plugin-llm-ollama.md) 只用 `withCustomModels` 与 `modelListKeeper`，[plugin-llm-openai-account](../plugins/plugin-llm-openai-account.md) 只用 `modelListKeeper`，[plugin-image-generation](../plugins/plugin-image-generation.md) 只用 `errorIn` 与 `quotaExhausted`。

流式请求收到 `Content-Type: application/json` 时，客户端读完整份应答后按非流式规则解析。错误体保留上游说明，完整回复用一个带 `done` 的块交出。

应答头已是 200、错误写在应答流的一帧或正文里的（中转站常这样报），当上游报错，不当说完了：`error` 写在最外层或 `choices[0]` 里都认；哪里都没有 `error`、`choices[0].finish_reason` 写明生成半路断开的也算：`error`，以及[智谱](https://docs.bigmodel.cn/api-reference/%E6%A8%A1%E5%9E%8B-api/%E5%AF%B9%E8%AF%9D%E8%A1%A5%E5%85%A8)的 `network_error`（推理异常）、[DeepSeek](https://api-docs.deepseek.com/api/create-chat-completion) 的 `insufficient_system_resource`（推理资源不足）与 `aborted`（生成被打断）、vLLM 的 `abort`（请求被服务端停下，[交回写了一半的](https://docs.vllm.ai/en/stable/api/vllm/engine/protocol/)），报错写明是怎么断的、过一会儿再试。流里已经交出的内容不收回。应答流里报错的那一帧带着用量的照常[记账](../api/api-llm.md#记账)。其中限速、服务端出错与只写了半路断开的，和按状态码报的一样报成 [`TransientError`](../api/api-llm.md#瞬时失败的重试)，还没交出内容就等着重发。认的是 `error.code` 写成的 429 与 5xx，以及 `error.code` 或 `error.type` 里的 `rate_limit_exceeded`、`rate_limit_error`、`slow_down`、`server_error`、`service_unavailable_error`、`server_is_overloaded`；别的当场报错。

应答头已是 200、错误写在应答里的没有状态码可看：`error.code` 是数字的当状态码。额度用完（余额、花费或用量到顶）与限速都回 429，应答里写明是前者的当场报错，不等不重发：`error.code` 或 `error.type` 是 `insufficient_quota`、`credit_balance_exhausted`、`project_spend_limit_exceeded`、`api_key_spend_limit_exceeded`、`organization_spend_limit_exceeded` 或 `organization_usage_limit_exceeded`（[OpenAI 的错误码](https://developers.openai.com/api/docs/guides/error-codes)），或 `billing_not_active`（账号没有生效的付费，那一页没列，[使用者贴出过应答](https://community.openai.com/t/billing-error-billing-not-active/803776)）。没写明的照限速等着重发。另认三种不按 429 报的，本来就不重发，`quotaExhausted` 靠它们认：图像接口花费到顶的 `billing_hard_limit_reached`（400，那一页也没列，[使用者贴出过应答](https://community.openai.com/t/error-message-billing-hard-limit-reached-when-curling-https-api-openai-com-v1-images-generations/74856)），中转站的 `insufficient_user_quota`（403，余额不足）与 `pre_consume_token_quota_failed`（403，密钥的额度不足）。

发给服务商的函数名只含字母、数字、`_` 与 `-`，至多 64 个字符（OpenAI 写明的要求，不合的整份请求按 400 拒）：工具声明与历史里助手的工具调用，名字超过 64 个字符、为空或含别的字符的按 [schema-message 的 `wireFunctionName`](../api/schema-message.md#工具函数-runtime-exports) 发成别的字符换成 `_` 之后的前 55 个字符接 `_` 与整个原名的指纹（与 api-authority 的 `hashedName` 同一种散列），别的原样发；应答里的工具调用（非流式的、流式拼好的）与流式进度里的名字按这一次请求发出的名字（工具声明与历史里助手的工具调用）换回原名，没有发出的名字原样交回。同一次请求里两个不同的名字发出去是同一个写法时不发请求，报错写明这两个原名。

正文是空的或只有空白、没有工具调用、也没有图（一张都没取到的同样算没有）的 user、assistant 与 system 消息不发：有的中转站把请求转给 Claude 模型时，为一条空消息拒掉整份请求，历史里留着一条，这个会话之后的每次请求都被拒。工具结果与带工具调用的消息空着照发。

## 导出 API

| 导出 | 说明 |
|---|---|
| `provideModels(caps, config, dialect)` | 在插件的 `apply` 里调，`caps` 是插件绑定的 `logger`、`lifecycle`、`provide`、`events`、`network`，与声明成可选的 `doctor`、`webui`（插件的 `uses` 要声明这几项）。先读档位（`thinkingLevelsOf`）、连 `api.openai.com` 而没填 `apiKey` 时报缺 `apiKey`、关了模型发现又没写 `customModels` 时报缺 `customModels`；再发现模型（停用或停机时中止；失败时记 warn、只登记 `customModels`，临时失败的在后台再取，见[取不到模型列表时](#取不到模型列表时)），模型列表里重复的 id 只留一个，并上 `customModels`（与发现的重复时告警），一个都没有、又不是临时失败时抛配置错误；每个模型登记一个条目，条目 id 为 `<实例 id>/<模型 id>`，显示名为 `<label> (<baseUrl 去掉协议>) / <模型 id>` |
| `withCustomModels(remoteIds, customModels, logger)` | 发现的模型（重复的 id 只留一个）并上 `customModels`，与发现的重复的记一条 warn；交回 `Set`，发现的在前。`provideModels` 初次登记与刷新都用它 |
| `modelListKeeper(caps, load, hasModels)` | 自己取模型列表的插件用它管取不到的时候（见下文），`caps` 是 `logger`、`lifecycle` 与声明成可选的 `doctor`、`webui`，`load` 重取一次并登记，别的信息（如模型的能力）临时没取到时同样抛出就会再取，`hasModels` 答现在有没有登记着的模型。交回一个函数，插件每次自己取完之后调：没取到的带上报错，取到的不带 |
| `errorIn(body)`、`quotaExhausted(error)` | 走 OpenAI 报错写法的别的接口用：从应答体里取出 `error`（不是 JSON 时没有），判它写明的是不是额度用完（认的名字见[概述](#概述)） |
| `CompatConfig` | 两家共有的配置项：`apiKey?`（不填时不发 `Authorization`）、`baseUrl`、`customModels`、`discoverModels`、`modelCapabilities`、`providerCapabilities`、`live()`（改了当场生效的停顿超时 `timeout`（秒）与温度 `temperature?`，每次发请求在开头读一次）、`maxTokens`、`contextLength`、`thinkingLevels`、`thinkingDefault`、`thinkingBackground` |
| `Dialect` | 一家服务的写法：`provider`（日志与报错里的叫法）、`label`（条目显示名的开头）、`maxTokensParam`（输出上限写进的字段，值为请求带的 `maxTokens`，没带时为配置的，至多上下文长度的四分之一）、`thinking(level)`（档位写成的字段，模型有档位时才写）、`fields(level, request, { stream, tools, temperature })`（其余由服务定的字段，如温度；`temperature` 是 `live()` 读到的）、`sendsReasoning?`（消息里的思考写成 `reasoning_content` 交回）、`strictTools?`（工具定义一律 `strict`）、`cachedTokens?(usage)`（usage 里前缀缓存的命中量；不给时读 `prompt_tokens_details.cached_tokens`）、`content?`（拆出思考之后的正文的后处理：非流式 `whole(content, toolCalls)`，流式每次请求 `stream(model)` 取一份 `StreamFilter`）、`thinkingRejected(sent)`（写了思考字段、端点回 400 或 422 时接在报错末尾的一句，不看上游说的是不是思考字段，写成有条件的）、`refreshable?`（开着模型发现时条目带 `refresh`） |
| `StreamFilter` | 流式正文的后处理：`push(delta)` 交回这一段要交出的，`end(rest)` 收尾时连同自己留着的一起交出 |
| `APIUsage` | 应答里 usage 的共有字段（`prompt_tokens`、`completion_tokens`、`total_tokens`、`prompt_tokens_details.cached_tokens`、`completion_tokens_details.reasoning_tokens`）；服务自有的字段由使用方在扩展的类型里写 |
| `THINKING_PARAMS` | 思考档位的两种写法：`reasoning_effort` 原样发；`thinking`（DeepSeek 风格）`off` 发 `thinking: {type: disabled}`，`on` 发 `thinking: {type: enabled}`，其余值发 `thinking: {type: enabled}` 并把这个值写成 `reasoning_effort` |

## 取不到模型列表时

三种情形，`provideModels` 与 `modelListKeeper` 的使用方都照这一套：

- **临时失败**（连不上、超时、应答读到一半断开、429、5xx，报成 [`TransientError`](../api/api-llm.md#瞬时失败的重试)）：插件照常激活，在后台再取。每次再取之前先等，依次是 2、4、8、16、32 秒，之后都是 60 秒；取到就登记、停止再取。只在第一次没取到时记一条 warn，再取时照旧是临时失败的不记。停用、重载或停机时随激活中止。
- **别的失败**（401、403、404，应答不是模型列表，列表是空的）：不再自动取。启动时就碰上、又一个模型都没有的，`provideModels` 抛配置错误、实例转为出错；后台再取时碰上的停下，再记一条 warn，插件留在运行。
- **已经登记着模型**（配了 `customModels`，或换账号之后原来的条目还在）：照样再取，先用登记着的。

一个模型都没登记着期间，「需要处理」里有一条「还没取到模型列表」，诊断报告（`/doctor`）里同样有一项，写明最近一次的原因与还会不会再取；取到之后撤回。必需 `llm` 的插件这时停在等待依赖，模型登记上之后自动激活。

## 用法

```ts
import { doctor } from '@aalis/api-doctor';
import { events } from '@aalis/api-events';
import { network } from '@aalis/api-network';
import { webuiServer } from '@aalis/api-webui';
import { config, definePlugin, lifecycle, liveConfig, logger, optional, ownHostConfig, provide } from '@aalis/core';
import { parseConfig } from '@aalis/schema-config';
import { type APIUsage, provideModels, THINKING_PARAMS } from '@aalis/util-openai-compat';

/** 这家把缓存命中量写在 prompt_cache_hit_tokens，不在缺省读的 prompt_tokens_details.cached_tokens */
interface ZzUsage extends APIUsage {
  prompt_cache_hit_tokens?: number;
}

export default definePlugin({
  name: '@scope/plugin-llm-zz',
  subsystem: 'llm',
  configSchema,
  reusable: true,
  uses: {
    config,
    document: optional(ownHostConfig),
    logger,
    lifecycle,
    provide,
    events,
    network,
    doctor: optional(doctor),
    webui: optional(webuiServer),
  },
  async apply(caps) {
    const cfg = {
      ...parseConfig(configSchema, caps.config.use, caps.logger.use),
      // configSchema 里 timeout 与 temperature 写了 live
      live: liveConfig(configSchema, caps),
    };
    await provideModels(caps, cfg, {
      provider: 'Zz',
      label: 'Zz',
      maxTokensParam: 'max_tokens',
      thinking: THINKING_PARAMS.reasoning_effort,
      fields: (_level, request, { temperature }) => ({ temperature: request.temperature ?? temperature }),
      cachedTokens: (usage: ZzUsage) => usage.prompt_cache_hit_tokens,
      thinkingRejected: sent => t('thinkingRejected', sent),
    });
  },
});
```
