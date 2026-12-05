// OpenAI 兼容的对话模型：按配置发现模型、逐个登记成 llm 服务条目。两家模型插件共用，各自的差异经 Dialect 交进来
import type { events } from '@aalis/api-events';
import type {
  ChatModelRequest,
  ChatResponse,
  ChatStreamChunk,
  LLMCapability,
  LLMModel,
  ThinkingLevels,
} from '@aalis/api-llm';
import { LLMCapabilities, llm, metered, requestedThinking, retrying, thinkingLevelsOf } from '@aalis/api-llm';
import type { network } from '@aalis/api-network';
import type { BoundOf, lifecycle, logger, provide } from '@aalis/core';
import { configError, missingConfigError } from '@aalis/schema-config';
import { type TextRef, textOf, toSource } from '@aalis/schema-i18n';
import { CompatClient, type CompatConfig, type Dialect } from './client.js';
import { t } from './texts.js';

export type { APIUsage, CompatConfig, Dialect, StreamFilter } from './client.js';

/**
 * 思考档位的两种写法：一个档位写成的请求体字段。reasoning_effort 写法原样发；thinking 写法（DeepSeek 风格的端点）off 关思考，
 * on 开思考、不指定强度，其余值开思考并作为强度（reasoning_effort）发。DeepSeek 的 v4 系列不发 thinking 会保持开启，所以关
 * 也要明说
 */
export const THINKING_PARAMS: Record<'reasoning_effort' | 'thinking', (level: string) => Record<string, unknown>> = {
  reasoning_effort: level => ({ reasoning_effort: level }),
  thinking: level => {
    if (level === 'off') return { thinking: { type: 'disabled' } };
    if (level === 'on') return { thinking: { type: 'enabled' } };
    return { thinking: { type: 'enabled' }, reasoning_effort: level };
  },
};

// ===== 模型能力 =====

const { Chat, ToolCalling, Streaming, Thinking } = LLMCapabilities;

/**
 * 单模型能力覆盖里没写的模型的能力：不按模型名猜。不收思考字段的模型在覆盖里写成不含 thinking 的，能看图的写上 vision
 */
const DEFAULT_CAPABILITIES: LLMCapability[] = [Chat, ToolCalling, Streaming, Thinking];

// ===== 配置解析 =====

/** 解析自定义模型列表：支持逗号分隔和换行分隔；重复的 id 只留第一次出现的那个，登记与计数都按它 */
function parseCustomModels(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,\n]/)
        .map(s => s.trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * 解析单模型能力覆盖（textarea）。格式：每行 `<modelId>: cap1,cap2,...`。
 * 返回 Map，写了的模型用这里的能力（覆盖而非叠加）。
 *
 * 按**最后一个**冒号切分：兼容端点的模型 id 可能自带冒号（Ollama /v1 的 `qwen3:8b`、
 * OpenRouter 的 `xxx:free`、OpenAI 微调模型 `ft:gpt-4o-mini:org::id`），按首个冒号切会把 id
 * 截断、能力段变成 `8b: chat`，这行覆盖永远不命中。能力名本身不含冒号，故末位冒号即分隔符。
 */
function parseModelCapabilities(raw: string): Map<string, LLMCapability[]> {
  const out = new Map<string, LLMCapability[]>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx < 0) continue;
    const modelId = trimmed.slice(0, colonIdx).trim();
    const caps = trimmed
      .slice(colonIdx + 1)
      .split(',')
      .map(s => s.trim())
      .filter(Boolean) as LLMCapability[];
    if (modelId && caps.length > 0) out.set(modelId, caps);
  }
  return out;
}

/** 解析适配器默认能力（逗号/空格/换行分隔） */
function parseProviderCapabilities(raw: string): LLMCapability[] {
  return raw
    .split(/[,\s]/)
    .map(s => s.trim())
    .filter(Boolean) as LLMCapability[];
}

// ===== 每个模型一个 LLMModel 条目 =====

type RefreshResult = { added: string[]; removed: string[]; total: number };

class ModelHandle implements LLMModel {
  constructor(
    private client: CompatClient,
    readonly id: string,
    readonly providerId: string,
    readonly contextLength: number,
    readonly maxOutputTokens: number,
    /** 该 model 的能力元数据（供 media 发现/下拉展示读取，非 DI 选择机制）。 */
    readonly capabilities: readonly LLMCapability[],
    /** 能思考的模型才有：档位取实例配置 */
    readonly thinking: ThinkingLevels | undefined,
    /** 一个实例的条目共用的 refresh；WebUI 按 providerId 找到该实例的任一条目调一次即可。没开时没有 */
    readonly refresh?: () => Promise<RefreshResult>,
  ) {}

  async chat(request: ChatModelRequest): Promise<ChatResponse> {
    return this.client.chat(this.id, request, requestedThinking(this, request));
  }

  async *chatStream(request: ChatModelRequest): AsyncIterable<ChatStreamChunk> {
    yield* this.client.chatStream(this.id, request, requestedThinking(this, request));
  }
}

// ===== 登记 =====

type Caps = BoundOf<{
  logger: typeof logger;
  lifecycle: typeof lifecycle;
  provide: typeof provide;
  events: typeof events;
  network: typeof network;
}>;

/**
 * 在使用方插件的 apply 里调：校验配置，发现远端模型并上 customModels，每个模型登记一个 llm 条目（`<实例 id>/<模型 id>`），
 * 套上 metered 与 retrying。停用或停机时中止模型发现（中止即抛出）；发现失败按未发现远端模型继续，customModels 照常登记；
 * 关闭模型发现时只登记 customModels。一个模型都没有时抛配置错误
 */
export async function provideModels(
  { logger, lifecycle, provide, events, network }: Caps,
  config: CompatConfig,
  dialect: Dialect,
): Promise<void> {
  const customModels = parseCustomModels(config.customModels);
  const modelCapabilities = parseModelCapabilities(config.modelCapabilities);
  const providerCapabilities = parseProviderCapabilities(config.providerCapabilities);

  const thinking = thinkingLevelsOf({
    levels: config.thinkingLevels,
    default: config.thinkingDefault,
    background: config.thinkingBackground,
  });
  // 官方端点不收不带 key 的请求：留空时激活就报缺 apiKey，不等第一次调用才回 401；兼容端点（本地服务等）可以不要 key，
  // 所以只按 host 认官方（按前缀匹配会误伤 api.openai.com.cn 这类镜像域名）
  if (!config.apiKey && new URL(config.baseUrl).hostname === 'api.openai.com') {
    throw missingConfigError('apiKey', t('apiKeyRequired'));
  }
  if (!config.discoverModels && customModels.length === 0) {
    throw missingConfigError('customModels', t('customModelsRequired'));
  }

  const client = new CompatClient(config, dialect, logger.use, network.use, lifecycle.use.signal);
  const baseLabel = `${dialect.label} (${config.baseUrl.replace(/^https?:\/\//, '')})`;

  // 已登记的条目：modelId → 撤回（provide 的返回值）
  const registered = new Map<string, () => void>();

  // 没开或关闭了模型发现时不提供 refresh：没有可重新发现的列表
  const refresh = dialect.refreshable && config.discoverModels ? refreshModels : undefined;

  function registerOne(modelId: string): void {
    const capabilities = [
      ...new Set([...providerCapabilities, ...(modelCapabilities.get(modelId) ?? DEFAULT_CAPABILITIES)]),
    ];
    const handle = new ModelHandle(
      client,
      modelId,
      lifecycle.use.id,
      config.contextLength,
      config.maxTokens,
      capabilities,
      capabilities.includes(Thinking) ? thinking : undefined,
      refresh,
    );
    const dispose = provide.use(llm, metered(retrying(handle, events.use), events.use), {
      label: `${baseLabel} / ${modelId}`,
      entryId: `${lifecycle.use.id}/${modelId}`,
    });
    registered.set(modelId, dispose);
  }

  /** 自动发现的模型（重复的 id 只留一个）并上 customModels（与自动发现重复的告警） */
  function withCustomModels(remoteIds: string[]): string[] {
    const remoteSet = new Set(remoteIds);
    for (const cm of customModels) {
      if (remoteSet.has(cm)) {
        logger.use.warn(`自定义模型 "${cm}" 与自动发现的模型重复，请在配置中去重`);
      }
    }
    return [...remoteSet, ...customModels.filter(id => !remoteSet.has(id))];
  }

  // 初次登记。发现失败只留消息：消息里已带 URL 与原因（cause 也内联在内），err 交给 logger 会按因果链把原因再记一遍
  let discoveryError: string | TextRef | undefined;
  const remoteIds = config.discoverModels
    ? await client.fetchRemoteModelIds(lifecycle.use.signal).catch((err: unknown) => {
        discoveryError = textOf(err);
        return [];
      })
    : [];
  lifecycle.use.signal.throwIfAborted();
  const initialIds = withCustomModels(remoteIds);
  // 一个模型都没有时抛配置错误，原因成为实例的错误信息；不抛的话插件照常激活、显示在运行，却什么都不提供。
  // 提示写在原因之前：原因里可能带着一段响应体
  if (initialIds.length === 0) {
    throw configError(
      discoveryError
        ? t('noModelsDiscoveryFailed', { error: discoveryError })
        : t('noModels', { baseUrl: config.baseUrl }),
    );
  }
  if (discoveryError) logger.use.warn(`启动时只注册 customModels 里的模型；${toSource(discoveryError)}`);
  for (const modelId of initialIds) registerOne(modelId);
  logger.use.info(
    !config.discoverModels
      ? `未开启模型发现: ${config.baseUrl}，注册 customModels 里的 ${initialIds.length} 个 model entry`
      : discoveryError
        ? `模型发现失败: ${config.baseUrl}，注册 customModels 里的 ${initialIds.length} 个 model entry`
        : `已连接: ${config.baseUrl}，注册 ${initialIds.length} 个 model entry`,
  );

  /**
   * 重新发现并按差异增删条目（WebUI 触发）。与初次登记一样随停用或停机中止：中止即抛出，不再增删条目。
   * 发现失败同样抛出（WebUI 据此报错）、不增删条目：按空列表处理会把自动发现的条目全部注销
   */
  async function refreshModels(): Promise<RefreshResult> {
    const next = withCustomModels(await client.fetchRemoteModelIds(lifecycle.use.signal));
    lifecycle.use.signal.throwIfAborted();
    const nextSet = new Set(next);
    const added: string[] = [];
    const removed: string[] = [];
    for (const id of next) {
      if (!registered.has(id)) {
        registerOne(id);
        added.push(id);
      }
    }
    for (const [id, withdraw] of [...registered]) {
      if (!nextSet.has(id)) {
        withdraw();
        registered.delete(id);
        removed.push(id);
      }
    }
    if (added.length || removed.length) {
      logger.use.info(
        `${dialect.label} 模型列表已刷新: +${added.length} (${added.join(',') || '-'}) / -${removed.length} (${removed.join(',') || '-'}) / 现共 ${registered.size}`,
      );
    } else {
      logger.use.debug(`${dialect.label} 模型列表已刷新: 无变化 (共 ${registered.size})`);
    }
    return { added, removed, total: registered.size };
  }
}
