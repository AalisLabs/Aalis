import { doctor } from '@aalis/api-doctor';
import { events } from '@aalis/api-events';
import { network } from '@aalis/api-network';
import { webuiServer } from '@aalis/api-webui';
import {
  type BoundOf,
  config,
  definePlugin,
  type Logger,
  lifecycle,
  liveConfig,
  logger,
  optional,
  ownHostConfig,
  provide,
} from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { type APIUsage, type Dialect, provideModels, THINKING_PARAMS } from '@aalis/util-openai-compat';
import { stripLeakedSpecialTokens } from '@aalis/util-text-normalize';
import { t } from './texts.js';

// ===== 配置 schema =====

const configSchema = defineConfig({
  apiKey: {
    type: 'string',
    label: 'API Key',
    required: true,
    secret: true,
    onInvalid: 'error',
    description: t('apiKeyDescription'),
  },
  baseUrl: {
    type: 'string',
    label: t('baseUrlLabel'),
    default: 'https://api.deepseek.com',
    format: 'base-url',
    onInvalid: 'error',
    description: t('baseUrlDescription'),
  },
  customModels: {
    type: 'textarea',
    label: t('customModelsLabel'),
    default: '',
    description: t('customModelsDescription'),
  },
  discoverModels: {
    type: 'boolean',
    label: t('discoverModelsLabel'),
    default: true,
    description: t('discoverModelsDescription'),
  },
  modelCapabilities: {
    type: 'textarea',
    label: t('modelCapabilitiesLabel'),
    default: '',
    description: t('modelCapabilitiesDescription'),
  },
  providerCapabilities: {
    type: 'string',
    label: t('providerCapabilitiesLabel'),
    default: '',
    description: t('providerCapabilitiesDescription'),
  },
  timeout: {
    type: 'number',
    label: t('timeoutLabel'),
    default: 120,
    live: true,
    description: t('timeoutDescription'),
  },
  temperature: {
    type: 'number',
    label: t('temperatureLabel'),
    default: 0.7,
    live: true,
    description: t('temperatureDescription'),
  },
  maxTokens: {
    type: 'number',
    label: t('maxTokensLabel'),
    default: 131072,
    min: 1,
    integer: true,
    onInvalid: 'error',
    description: t('maxTokensDescription'),
  },
  contextLength: {
    type: 'number',
    label: t('contextLengthLabel'),
    default: 1_000_000,
    description: t('contextLengthDescription'),
  },
  strictToolCalls: {
    type: 'boolean',
    label: t('strictToolCallsLabel'),
    default: false,
    description: t('strictToolCallsDescription'),
  },
  forceJsonOutput: {
    type: 'boolean',
    label: t('forceJsonOutputLabel'),
    default: false,
    description: t('forceJsonOutputDescription'),
  },
  thinkingLevels: {
    type: 'string',
    label: t('thinkingLevelsLabel'),
    default: 'off, low, high, max',
    description: t('thinkingLevelsDescription'),
  },
  thinkingDefault: {
    type: 'string',
    label: t('thinkingDefaultLabel'),
    default: 'high',
    description: t('thinkingDefaultDescription'),
  },
  thinkingBackground: {
    type: 'string',
    label: t('thinkingBackgroundLabel'),
    default: 'off',
    description: t('thinkingBackgroundDescription'),
  },
});

// ===== 漏进正文的工具调用标记 =====

const DSML_START = /<[｜|]+\s*DSML/;
// 只认同名的闭合标签，内层参数结束不代表整个工具块结束。找不到闭合标签时一直剥到文末。
const DSML_BLOCK = new RegExp(
  String.raw`${DSML_START.source}[｜|]+\s*(\w+)\b[^<>]*>[\s\S]*?(?:<\/[｜|]+\s*DSML[｜|]+\s*\1\s*>|$)`,
  'g',
);

/**
 * 服务端没解析出工具调用时，模型的工具调用标记（DSML）会漏进正文：只剥离、不当调用执行，工具调用只取服务端给的，并记一条
 * warn。非流式去掉标记块、其余正文照留；流式检测到标记起始之后的正文不再交出
 */
function dsmlGuard(logger: Logger): NonNullable<Dialect['content']> {
  return {
    whole(content, toolCalls) {
      const rest = content.replace(DSML_BLOCK, '');
      const removed = rest !== content;
      const { sanitized, hadLeak } = stripLeakedSpecialTokens(removed ? rest.trim() : rest);
      if (removed || hadLeak) {
        logger.warn(
          `DeepSeek 正文里漏出了 DSML 工具调用标记，已剥离（原长=${content.length} 净化后=${sanitized.length}）` +
            (toolCalls ? '' : '；服务端没给 tool_calls，这次的工具调用丢了'),
        );
      }
      return sanitized;
    },
    stream(model) {
      /**
       * 跨 chunk 尾缓冲：当前候选末尾形如未闭合的 special token 起始片段（`<` 或 `<｜...` 等），暂存到下一帧再判定，
       * 避免半截 DSML 起始已经交给下游、等下一帧匹配上完整 DSML 时已经收不回来
       */
      let pendingTail: string | undefined = '';
      return {
        push(delta) {
          // 检测到 DSML 泄漏之后的正文不再交出
          if (pendingTail === undefined) return '';
          // 合并尾缓冲 + 本次的正文作为本帧候选。可能是标记开头的尾巴都留在尾缓冲里，只在候选上找起始就够
          const candidate = pendingTail + delta;
          const dsmlIdx = candidate.search(DSML_START);
          if (dsmlIdx !== -1) {
            pendingTail = undefined;
            logger.warn(`DeepSeek 检测到 DSML 泄漏：模型 ${model} 把工具调用标记写进了正文，已剥离，之后的正文不交出`);
            // 交出 DSML 之前的部分（如果有）
            return candidate.slice(0, dsmlIdx);
          }
          // 未检测到完整 DSML：候选尾部是「可能的 special token 起始」（`<` 单独，或 `<｜...`、`<|...` 还未闭合 `>`）时
          // 把这段尾部留到下一帧再判，避免漏出半截 `<｜｜DS` 这种碎片
          pendingTail = candidate.match(/<$|<[｜|]+\s*(?:D(?:S(?:M)?)?)?$/)?.[0] ?? '';
          return candidate.slice(0, candidate.length - pendingTail.length);
        },
        end(rest) {
          // 流结束后尾缓冲已不可能是 DSML 起始（DSML 都没等到下一帧），按合法字符交出；DSML 泄漏之后的正文不交
          return pendingTail === undefined ? '' : pendingTail + rest;
        },
      };
    },
  };
}

/** 应答的 usage：DeepSeek 自动硬盘缓存（无需请求侧声明）命中的输入 token 数写在 prompt_cache_hit_tokens */
interface DeepSeekUsage extends APIUsage {
  prompt_cache_hit_tokens?: number;
}

// ===== 插件定义 =====

const uses = {
  config,
  document: optional(ownHostConfig),
  logger,
  lifecycle,
  provide,
  events,
  network,
  doctor: optional(doctor),
  webui: optional(webuiServer),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-llm-deepseek',
  displayName: 'DeepSeek',
  subsystem: 'llm',
  configSchema,
  reusable: true,
  uses,
  apply: registerModels,
});

async function registerModels(caps: Caps): Promise<void> {
  const cfg = {
    ...parseConfig(configSchema, caps.config.use, caps.logger.use),
    live: liveConfig(configSchema, caps),
  };
  await provideModels(caps, cfg, {
    provider: 'DeepSeek',
    label: 'DeepSeek',
    maxTokensParam: 'max_tokens',
    thinking: THINKING_PARAMS.thinking,
    fields: (level, request, { tools, temperature }) => ({
      // 思考模式下 temperature 不生效，只在不思考时带
      ...(level === undefined || level === 'off' ? { temperature: request.temperature ?? temperature } : {}),
      // 强制 JSON 输出。带 tools 时必须不加 response_format：json_object 与 tool_calls 互斥会破坏工具循环，
      // 与配置说明一致：只对不带工具的请求生效
      ...(cfg.forceJsonOutput && !tools ? { response_format: { type: 'json_object' } } : {}),
    }),
    // 工具调用循环中交回思考内容
    sendsReasoning: true,
    strictTools: cfg.strictToolCalls,
    // 命中部分按远低于常规输入的价格计费，故必须上报，否则无法评估缓存收益
    cachedTokens: (usage: DeepSeekUsage) => usage.prompt_cache_hit_tokens,
    content: dsmlGuard(caps.logger.use),
    thinkingRejected: sent => t('thinkingRejected', sent),
  });
}
