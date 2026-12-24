// OpenAI 兼容的对话模型：按配置发现模型、逐个登记成 llm 服务条目。两家模型插件共用，各自的差异经 Dialect 交进来
import type { BoundDoctor } from '@aalis/api-doctor';
import type { events } from '@aalis/api-events';
import type { LLMCapability } from '@aalis/api-llm';
import {
  backOff,
  isTransient,
  LLMCapabilities,
  llm,
  ModelHandle,
  metered,
  parseModelCapabilities,
  parseModels,
  parseProviderCapabilities,
  retrying,
  serialRefresh,
  thinkingLevelsOf,
} from '@aalis/api-llm';
import type { network } from '@aalis/api-network';
import type { BoundWebui } from '@aalis/api-webui';
import type { BoundOf, Logger, lifecycle, logger, provide } from '@aalis/core';
import { configError, missingConfigError } from '@aalis/schema-config';
import { TextError, textOf, toSource } from '@aalis/schema-i18n';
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

// ===== 登记 =====

/** 自动发现的模型（重复的 id 只留一个）并上 customModels（与自动发现重复的告警） */
export function withCustomModels(
  remoteIds: string[],
  customModels: string[],
  logger: Pick<Logger, 'warn'>,
): Set<string> {
  const remoteSet = new Set(remoteIds);
  for (const cm of customModels) {
    if (remoteSet.has(cm)) {
      logger.warn(`自定义模型「${cm}」与自动发现的模型重复，请在配置中去重`);
    } else remoteSet.add(cm);
  }
  return remoteSet;
}

type Caps = BoundOf<{
  logger: typeof logger;
  lifecycle: typeof lifecycle;
  provide: typeof provide;
  events: typeof events;
  network: typeof network;
}> & {
  /** 诊断与 WebUI 都声明成可选的：不在时登记的先记着，上线后补上 */
  doctor: { readonly use: Pick<BoundDoctor, 'registerCheck'> };
  webui: { readonly use: Pick<BoundWebui, 'notify'> };
};

/**
 * 取不到模型列表时的再取与提示，一个插件实例一份。load 重取一次列表、按它登记模型，还缺别的模型信息（如能力）时同样抛出；
 * hasModels 答现在有没有登记着的模型。交回的函数由使用方每次自己取完之后调，没取到的带上报错：
 *
 * - 没取到时记一条 warn；是临时失败（{@link isTransient}）的在后台再取，每次先等 2、4、8 秒这样翻倍、至多 60 秒，照旧是临时失败的
 *   不再记。取到了或成了别的失败就停下，后一种再记一条 warn。同一时刻只有一处在等。停用或停机时随激活中止；
 * - 没取到、一个模型都没登记着时在 WebUI 发提示，诊断报告里同样有一项，写明原因与还会不会再取；取到了或已有模型时撤回。
 */
export function modelListKeeper(
  { logger, lifecycle, doctor, webui }: Pick<Caps, 'logger' | 'lifecycle' | 'doctor' | 'webui'>,
  load: () => Promise<unknown>,
  hasModels: () => boolean,
): (failure?: unknown) => void {
  const { signal, id: instance } = lifecycle.use;
  let withdraw = () => {};
  let reloading = false;

  function show(failure: unknown) {
    if (failure === undefined || hasModels()) return withdraw();
    const title = t('modelListMissing');
    const detail = t(isTransient(failure) ? 'modelListReloading' : 'modelListStopped', { error: textOf(failure) });
    const notice = webui.use.notify({ id: 'model-list', level: 'error', title, detail });
    const check = { id: `llm.model-list.${instance}`, category: 'service' } as const;
    const dispose = doctor.use.registerCheck({
      ...check,
      run: () => ({ ...check, level: 'error', message: title, detail }),
    });
    withdraw = () => {
      notice.clear();
      dispose();
    };
  }

  // 只留消息：报错里已带原因，交给 logger 会按因果链把原因再记一遍
  function warn(failure: unknown) {
    const kept = hasModels() ? '，先用已登记的模型' : '';
    const next = isTransient(failure) ? '，在后台再取' : '';
    logger.use.warn(`模型信息没取全${kept}${next}：${toSource(textOf(failure))}`);
  }

  async function reload(): Promise<void> {
    let delay = 2_000;
    let failure: unknown;
    do {
      await backOff(delay, signal);
      if (signal.aborted) return;
      failure = await load().then(
        () => undefined,
        (err: unknown) => err,
      );
      if (signal.aborted) return;
      show(failure);
      delay = Math.min(delay * 2, 60_000);
    } while (isTransient(failure));
    if (failure !== undefined) warn(failure);
  }

  return failure => {
    show(failure);
    if (failure === undefined) return;
    warn(failure);
    if (reloading || !isTransient(failure)) return;
    reloading = true;
    void reload().finally(() => {
      reloading = false;
    });
  };
}

/**
 * 在使用方插件的 apply 里调：校验配置，发现远端模型并上 customModels，每个模型登记一个 llm 条目（`<实例 id>/<模型 id>`），
 * 套上 metered 与 retrying。停用或停机时中止模型发现（中止即抛出）；发现失败按未发现远端模型继续，customModels 照常登记，临时
 * 失败的在后台再取（见 {@link modelListKeeper}）；关闭模型发现时只登记 customModels。一个模型都没有、又不是临时失败时抛配置错误
 */
export async function provideModels(
  { logger, lifecycle, provide, events, network, doctor, webui }: Caps,
  config: CompatConfig,
  dialect: Dialect,
): Promise<void> {
  const customModels = parseModels(config.customModels);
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

  const load = serialRefresh(refreshModels);
  // 没开或关闭了模型发现时不提供 refresh：没有可重新发现的列表
  const refresh = dialect.refreshable && config.discoverModels ? load : undefined;

  function registerOne(modelId: string): void {
    const capabilities = new Set([
      ...providerCapabilities,
      ...(modelCapabilities.get(modelId) ?? DEFAULT_CAPABILITIES),
    ]);
    if (capabilities.delete(LLMCapabilities.Audio))
      logger.use.warn(`模型 ${modelId} 的请求接口不支持音频输入，忽略 audio 能力`);
    const handle = new ModelHandle(
      client,
      modelId,
      lifecycle.use.id,
      config.contextLength,
      config.maxTokens,
      [...capabilities],
      capabilities.has(Thinking) ? thinking : undefined,
      refresh,
    );
    const dispose = provide.use(llm, metered(retrying(handle, events.use, lifecycle.use.signal), events.use), {
      label: `${baseLabel} / ${modelId}`,
      entryId: `${lifecycle.use.id}/${modelId}`,
    });
    registered.set(modelId, dispose);
  }

  // 初次登记
  let failure: unknown;
  const remoteIds = config.discoverModels
    ? await client.fetchRemoteModelIds().catch((err: unknown) => {
        failure = err;
        return [];
      })
    : [];
  lifecycle.use.signal.throwIfAborted();
  const initialIds = withCustomModels(remoteIds, customModels, logger.use);
  // 一个模型都没有、又不会在后台再取时抛配置错误，原因成为实例的错误信息；不抛的话插件照常激活、显示在运行，却什么都不提供。
  // 提示写在原因之前：原因里可能带着一段响应体
  if (initialIds.size === 0 && !isTransient(failure)) {
    throw configError(
      failure ? t('noModelsDiscoveryFailed', { error: textOf(failure) }) : t('noModels', { baseUrl: config.baseUrl }),
    );
  }
  for (const modelId of initialIds) registerOne(modelId);
  if (failure) modelListKeeper({ logger, lifecycle, doctor, webui }, load, () => registered.size > 0)(failure);
  logger.use.info(
    !config.discoverModels
      ? `未开启模型发现: ${config.baseUrl}，注册 customModels 里的 ${initialIds.size} 个 model entry`
      : failure
        ? `模型发现失败: ${config.baseUrl}，注册 customModels 里的 ${initialIds.size} 个 model entry`
        : `已连接: ${config.baseUrl}，注册 ${initialIds.size} 个 model entry`,
  );

  /**
   * 重新发现并按差异增删条目（WebUI 触发，或启动时临时没取到、后台再取）。与初次登记一样随停用或停机中止：中止即抛出，不再增删
   * 条目。发现失败同样抛出（WebUI 据此报错）、不增删条目：按空列表处理会把自动发现的条目全部注销。一个模型都没有时也抛出、不增删
   * 条目：与初次登记的规则一致，条目撤光了 refresh 也随之没了，远端有了模型也刷不回来
   */
  async function refreshModels() {
    const next = withCustomModels(await client.fetchRemoteModelIds(), customModels, logger.use);
    lifecycle.use.signal.throwIfAborted();
    if (next.size === 0) {
      throw new TextError(t(registered.size ? 'refreshNoModels' : 'noModels', { baseUrl: config.baseUrl }));
    }
    const added: string[] = [];
    const removed: string[] = [];
    for (const id of next) {
      if (!registered.has(id)) {
        registerOne(id);
        added.push(id);
      }
    }
    for (const [id, withdraw] of registered) {
      if (!next.has(id)) {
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
