import { describe, expect, it } from 'vitest';
import type { PluginDefinition } from '../../packages/core/src/index.js';
import asrOpenai from '../../packages/plugin-asr-openai/src/index.js';
import embeddingOllama from '../../packages/plugin-embedding-ollama/src/index.js';
import embeddingOpenai from '../../packages/plugin-embedding-openai/src/index.js';
import llmAnthropic from '../../packages/plugin-llm-anthropic/src/index.js';
import llmDeepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import llmOllama from '../../packages/plugin-llm-ollama/src/index.js';
import llmOpenai from '../../packages/plugin-llm-openai/src/index.js';
import maimai from '../../packages/plugin-maimai/src/index.js';
import okxTrading from '../../packages/plugin-okx-trading/src/index.js';
import triggerLaya from '../../packages/plugin-trigger-laya/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';

// ════════════════════════════════════════════════════════════
// 插件在后面拼路径发请求的地址声明 format: 'base-url'，由配置校验统一判，插件不再自己判。
// 都是 onInvalid: 'error'：地址写错时拒绝激活，不悄悄回落到默认地址（例如写错了测试网地址却连上正式地址）
// ════════════════════════════════════════════════════════════

const FIELDS: Array<[PluginDefinition, string]> = [
  [asrOpenai, 'baseUrl'],
  [embeddingOllama, 'baseUrl'],
  [embeddingOpenai, 'baseUrl'],
  [llmAnthropic, 'baseUrl'],
  [llmDeepseek, 'baseUrl'],
  [llmOllama, 'baseUrl'],
  [llmOpenai, 'baseUrl'],
  [maimai, 'baseUrl'],
  [okxTrading, 'baseUrl'],
  [triggerLaya, 'endpoint'],
  [webuiServer, 'marketplaceRegistry'],
];

describe("请求基址字段声明 format: 'base-url' 与 onInvalid: 'error'", () => {
  it.each(
    FIELDS.map(([plugin, field]) => ({ name: plugin.name, schema: plugin.configSchema, field })),
  )('$name 的 $field', ({ schema, field }) => {
    expect(schema?.[field]).toMatchObject({ format: 'base-url', onInvalid: 'error' });
  });
});
