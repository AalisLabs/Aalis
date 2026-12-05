import { events } from '@aalis/api-events';
import { network } from '@aalis/api-network';
import { type BoundOf, config, definePlugin, type Logger, lifecycle, logger, provide } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import type { Message } from '@aalis/schema-message';
import { DIRECTIVE_KINDS } from '@aalis/schema-message';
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
    description: t('timeoutDescription'),
  },
  temperature: { type: 'number', label: t('temperatureLabel'), default: 0.7, description: t('temperatureDescription') },
  maxTokens: {
    type: 'number',
    label: t('maxTokensLabel'),
    default: 8192,
    min: 1,
    integer: true,
    onInvalid: 'error',
    description: t('maxTokensDescription'),
  },
  contextLength: {
    type: 'number',
    label: t('contextLengthLabel'),
    default: 131072,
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

// ===== 消息角色归一化（前缀缓存关键） =====

/**
 * 把「首个非 system 消息之后」出现的所有 system 消息转为 user 角色，内容一律补一个 `[系统提示]` 标记，让模型知道这不是
 * 用户在说话。头部连续 system 区（人设/技能/摘要）原样保留。
 *
 * 原因：DeepSeek 渲染时把 messages 里**所有** system 消息提升合并到上下文最前部，与数组位置无关。于是刻意排在历史之后的
 * 每轮易变块（当前状态/焦点/检索材料等），渲染后实际落在 append-only 历史**之前**——内容每轮一变，历史整段前缀缓存作废，
 * 跨回合命中恒等于头部大小（实测 ~30%）；历史中段的通知（notice→system）同理，每来一条打断一次。转为 user 后按数组位置
 * 顺序渲染：头部稳定区+历史可跨回合命中，每轮材料真正落在决策点旁（实测同历史换尾块，system 形态命中 10112/62330，user
 * 形态命中 61184/61623）。
 */
export function normalizeSystemPlacement(messages: Message[]): Message[] {
  let leadingEnd = 0;
  while (leadingEnd < messages.length && messages[leadingEnd].role === 'system') leadingEnd++;
  return messages.map((m, i) => {
    if (i < leadingEnd || m.role !== 'system') return m;
    // 本轮指令块（proactive 代发任务、宿主通知、空闲开话题的提示）豁免：它必须以 system 呈现，转 user 模型会把它当成
    // 真实用户在指挥。代价是 DeepSeek 渲染时把它提到上下文最前部、离决策点远；这类回合低频，牺牲该轮缓存可接受。
    // injector 只存在于请求期构造的消息上，不会命中历史记录。
    const injector = m.metadata?.injector;
    if (typeof injector === 'string' && DIRECTIVE_KINDS.includes(injector)) return m;
    const content = m.content ?? '';
    // 空内容块保持原样，不产出「[系统提示] 」空壳 user 消息
    if (!content.trim()) return m;
    // 标记用换行拼接：块首若是 markdown 标题（# 开头），空格拼接会让 # 脱离行首失去语义
    return { ...m, role: 'user', content: `[系统提示]\n${content}` };
  });
}

// ===== 漏进正文的工具调用标记 =====

/**
 * 服务端没解析出工具调用时，模型的工具调用标记（DSML）会漏进正文：只剥离、不当调用执行，工具调用只取服务端给的，并记一条
 * warn。非流式去掉标记块、其余正文照留；流式检测到标记起始之后的正文不再交出
 */
function dsmlGuard(logger: Logger): NonNullable<Dialect['content']> {
  return {
    whole(content, toolCalls) {
      const { sanitized, hadLeak } = stripLeakedSpecialTokens(content);
      if (hadLeak) {
        logger.warn(
          `DeepSeek 正文里漏出了 DSML 工具调用标记，已剥离（原长=${content.length} 净化后=${sanitized.length}）` +
            (toolCalls ? '' : '；服务端没给 tool_calls，这次的工具调用丢了'),
        );
      }
      return sanitized;
    },
    stream(model) {
      let dsmlDetected = false;
      /**
       * 跨 chunk 尾缓冲：当前候选末尾形如未闭合的 special token 起始片段（`<` 或 `<｜...` 等），暂存到下一帧再判定，
       * 避免半截 DSML 起始已经交给下游、等下一帧匹配上完整 DSML 时已经收不回来
       */
      let pendingTail = '';
      return {
        push(delta) {
          // 检测到 DSML 泄漏之后的正文不再交出
          if (dsmlDetected) return '';
          // 合并尾缓冲 + 本次的正文作为本帧候选。可能是标记开头的尾巴都留在尾缓冲里，只在候选上找起始就够
          const candidate = pendingTail + delta;
          // 检测 DSML 起始标记。已知变体：
          //   - 单竖线（标准）：<｜DSML｜tool_calls>
          //   - 双竖线（畸形泄漏）：<｜｜DSML｜｜tool_calls>
          //   - 半角变体：<|DSML|...>
          // 使用 [｜|]+ 兼容任意数量的竖线
          const dsmlIdx = candidate.search(/<[｜|]+\s*DSML/);
          if (dsmlIdx !== -1) {
            dsmlDetected = true;
            pendingTail = '';
            logger.warn(`DeepSeek 检测到 DSML 泄漏：模型 ${model} 把工具调用标记写进了正文，已剥离，之后的正文不交出`);
            // 交出 DSML 之前的部分（如果有）
            return candidate.slice(0, dsmlIdx);
          }
          // 未检测到完整 DSML：候选尾部是「可能的 special token 起始」（`<` 单独，或 `<｜...`、`<|...` 还未闭合 `>`）时
          // 把这段尾部留到下一帧再判，避免漏出半截 `<｜｜DS` 这种碎片
          pendingTail = candidate.match(/<$|<[｜|]+[^<>]{0,20}$/)?.[0] ?? '';
          return candidate.slice(0, candidate.length - pendingTail.length);
        },
        end(rest) {
          // 流结束后尾缓冲已不可能是 DSML 起始（DSML 都没等到下一帧），按合法字符交出；DSML 泄漏之后的正文不交
          const content = dsmlDetected ? '' : pendingTail + rest;
          pendingTail = '';
          return content;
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

const uses = { config, logger, lifecycle, provide, events, network };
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
  const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
  await provideModels(caps, cfg, {
    provider: 'DeepSeek',
    label: 'DeepSeek',
    maxTokensParam: 'max_tokens',
    thinking: THINKING_PARAMS.thinking,
    fields: (level, request, { tools }) => ({
      // 思考模式下 temperature 不生效，只在不思考时带
      ...(level === undefined || level === 'off' ? { temperature: request.temperature ?? cfg.temperature } : {}),
      // 强制 JSON 输出。带 tools 时必须不加 response_format：json_object 与 tool_calls 互斥会破坏工具循环，
      // 与配置说明一致：只对不带工具的请求生效
      ...(cfg.forceJsonOutput && !tools ? { response_format: { type: 'json_object' } } : {}),
    }),
    messages: normalizeSystemPlacement,
    // 工具调用循环中交回思考内容；历史消息（从记忆加载）不含思考
    sendsReasoning: true,
    strictTools: cfg.strictToolCalls,
    // 命中部分按远低于常规输入的价格计费，故必须上报，否则无法评估缓存收益
    cachedTokens: (usage: DeepSeekUsage) => usage.prompt_cache_hit_tokens,
    content: dsmlGuard(caps.logger.use),
    thinkingRejected: sent => t('thinkingRejected', sent),
  });
}
