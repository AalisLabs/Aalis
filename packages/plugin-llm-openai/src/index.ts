import { events } from '@aalis/api-events';
import { network } from '@aalis/api-network';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, lifecycle, logger, provide } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { type APIUsage, provideModels, THINKING_PARAMS } from '@aalis/util-openai-compat';
import { t } from './texts.js';

// ===== 配置 schema =====

const configSchema = defineConfig({
  apiKey: {
    type: 'string',
    label: 'API Key',
    secret: true,
    onInvalid: 'error',
    description: t('apiKeyDescription'),
  },
  baseUrl: {
    type: 'string',
    label: t('baseUrlLabel'),
    default: 'https://api.openai.com/v1',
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
    description: t('timeoutDescription'),
  },
  temperature: { type: 'number', label: t('temperatureLabel'), description: t('temperatureDescription') },
  maxTokens: {
    type: 'number',
    label: t('maxTokensLabel'),
    default: 4096,
    min: 1,
    integer: true,
    onInvalid: 'error',
    description: t('maxTokensDescription'),
  },
  maxTokensParam: {
    type: 'select',
    label: t('maxTokensParamLabel'),
    default: 'max_tokens',
    options: [
      { label: 'max_tokens', value: 'max_tokens' },
      { label: 'max_completion_tokens', value: 'max_completion_tokens' },
    ],
    description: t('maxTokensParamDescription'),
  },
  contextLength: {
    type: 'number',
    label: t('contextLengthLabel'),
    default: 128000,
    description: t('contextLengthDescription'),
  },
  thinkingParam: {
    type: 'select',
    label: t('thinkingParamLabel'),
    default: 'reasoning_effort',
    options: [
      { label: t('thinkingParamEffort'), value: 'reasoning_effort' },
      { label: t('thinkingParamThinking'), value: 'thinking' },
    ],
    description: t('thinkingParamDescription'),
  },
  thinkingLevels: {
    type: 'string',
    label: t('thinkingLevelsLabel'),
    default: 'low, medium, high',
    description: t('thinkingLevelsDescription'),
  },
  thinkingDefault: {
    type: 'string',
    label: t('thinkingDefaultLabel'),
    default: 'medium',
    description: t('thinkingDefaultDescription'),
  },
  thinkingBackground: {
    type: 'string',
    label: t('thinkingBackgroundLabel'),
    default: 'low',
    description: t('thinkingBackgroundDescription'),
  },
});

/**
 * 应答的 usage：OpenAI 自动前缀缓存（≥1024 token 的相同前缀自动生效，无需请求侧声明）的命中量写在
 * prompt_tokens_details.cached_tokens，兼容代理端点可能不返回
 */
interface OpenAIUsage extends APIUsage {
  prompt_tokens_details?: { cached_tokens?: number };
}

// ===== 插件定义 =====

const uses = { config, logger, lifecycle, provide, events, network };
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-llm-openai',
  displayName: 'OpenAI',
  subsystem: 'llm',
  configSchema,
  reusable: true,
  uses,
  apply: registerModels,
});

async function registerModels(caps: Caps): Promise<void> {
  const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
  await provideModels(caps, cfg, {
    // 兼容端点不一定是 OpenAI，日志与报错里称 LLM
    provider: 'LLM',
    label: 'OpenAI',
    // 输出上限写进实例选的字段：OpenAI 官方的推理模型只认 max_completion_tokens
    maxTokensParam: cfg.maxTokensParam,
    thinking: THINKING_PARAMS[cfg.thinkingParam],
    fields: (_level, request, { stream }) => ({
      // 温度只在实例填了时发，请求带的优先：不填时请求带了也不发，端点收不收温度（官方的推理模型只收默认温度）由实例配置定
      ...(cfg.temperature === undefined ? {} : { temperature: request.temperature ?? cfg.temperature }),
      // 流式必须显式声明才会在收尾帧返回 usage（真 OpenAI 端点无此开关则整条流不含 usage）
      ...(stream ? { stream_options: { include_usage: true } } : {}),
    }),
    // 命中部分按折扣价计费，故上报以便评估缓存收益
    cachedTokens: (usage: OpenAIUsage) => usage.prompt_tokens_details?.cached_tokens,
    thinkingRejected: sent => t('thinkingRejected', sent),
    refreshable: true,
  });
}
