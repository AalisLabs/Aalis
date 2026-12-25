import { doctor } from '@aalis/api-doctor';
import { events } from '@aalis/api-events';
import { DEFAULT_APP_NAMES, hostPaths } from '@aalis/api-host-paths';
import { i18n, localizeFor } from '@aalis/api-i18n';
import {
  describeError,
  IDLE_TIMEOUT_MAX_MS,
  LLMCapabilities,
  type LLMCapability,
  type LLMModel,
  llm,
  ModelHandle,
  metered,
  networkFailure,
  retrying,
  serialRefresh,
  type ThinkingLevels,
  TransientError,
  thinkingLevelsOf,
} from '@aalis/api-llm';
import { network } from '@aalis/api-network';
import { storage } from '@aalis/api-storage';
import { type PageHandle, webuiServer } from '@aalis/api-webui';
import { type BoundOf, config, definePlugin, lifecycle, logger, optional, provide } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, textLines } from '@aalis/schema-i18n';
import { modelListKeeper } from '@aalis/util-openai-compat';
import { Account, jsonOf, LOGIN_WINDOW_MS, RESOURCE, record } from './account.js';
import { httpError, ResponsesClient, sendAs, USAGE_PAGE } from './responses.js';
import { t } from './texts.js';

const configSchema = defineConfig({
  timeout: { type: 'number', label: t('timeoutLabel'), default: 120, description: t('timeoutDescription') },
});

// ===== 账号的模型列表 =====

const { Chat, ToolCalling, Streaming, Vision, Thinking } = LLMCapabilities;

/**
 * 模型列表不报输出上限，请求里也不发。对话按这个数从窗口里给回复留位置，摘要的篇幅按它封顶：容得下思考加正文，又不让 27.2 万的
 * 窗口在用满八成之前就压缩
 */
const MAX_OUTPUT_TOKENS = 32768;

/** 推理档位只收由浅到深的这几种；列表里别的档（如自动派子代理、长时间工作）不是深浅，不收 */
const DEPTH_LEVELS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

interface ModelInfo {
  id: string;
  contextLength: number;
  capabilities: LLMCapability[];
  thinking?: ThinkingLevels;
}

/**
 * 模型列表里的一项没人核：不是列出来的（visibility 不是 list）不要；上下文长度不是正整数的不登记、交回 undefined 由调用方告警。
 * 都收工具与流式；输入里有图片的加 vision，有深浅档位的加 thinking：档位按列表顺序，缺省档取列表的默认档（不在其中时取最浅
 * 的），后台调用取最浅的
 */
function modelOf(raw: unknown): ModelInfo | 'hidden' | undefined {
  const info = record(raw);
  if (info.visibility !== 'list' || typeof info.slug !== 'string' || !info.slug) return 'hidden';
  const contextLength = info.context_window;
  if (!Number.isSafeInteger(contextLength) || (contextLength as number) <= 0) return undefined;
  const levels = [
    ...new Set(
      (Array.isArray(info.supported_reasoning_levels) ? info.supported_reasoning_levels : [])
        .map(level => (level as { effort?: unknown } | null)?.effort)
        .filter((effort): effort is string => typeof effort === 'string' && DEPTH_LEVELS.has(effort)),
    ),
  ];
  const vision = Array.isArray(info.input_modalities) && info.input_modalities.includes('image');
  // 一档都没有时 thinkingLevelsOf 交回 undefined，default 与 background 不查
  const thinking = thinkingLevelsOf({
    levels: levels.join(', '),
    default: levels.includes(String(info.default_reasoning_level)) ? String(info.default_reasoning_level) : levels[0],
    background: levels[0],
  });
  return {
    id: info.slug,
    contextLength: contextLength as number,
    capabilities: [Chat, ToolCalling, Streaming, ...(vision ? [Vision] : []), ...(thinking ? [Thinking] : [])],
    thinking,
  };
}

// ===== 插件定义 =====

const uses = {
  config,
  logger,
  lifecycle,
  provide,
  events,
  network,
  storage,
  doctor: optional(doctor),
  webui: optional(webuiServer),
  i18n: optional(i18n),
  paths: optional(hostPaths),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-llm-openai-account',
  displayName: t('displayName'),
  subsystem: 'llm',
  configSchema,
  uses,
  apply,
});

async function apply(caps: Caps): Promise<void> {
  const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
  const log = caps.logger.use;
  const { signal, id: instance } = caps.lifecycle.use;
  let page: PageHandle | undefined;

  const account = new Account({
    storage: caps.storage.use.own,
    network: caps.network.use,
    logger: log,
    signal,
    agentName: (caps.paths.present ? caps.paths.use : DEFAULT_APP_NAMES).displayName,
    render: text =>
      localizeFor(caps.i18n, text, { host: true }, { onError: err => log.warn('登录回调页的文字渲染失败:', err) }),
    // 登录状态变了：按账号现在的列表更新模型条目、账号页重取；更新没成时登录状态照样算数
    async changed() {
      await updateModels();
      page?.invalidate();
    },
    invalidatePage: () => page?.invalidate(),
  });
  caps.lifecycle.use.onDispose(() => account.close());
  await account.load();

  // schema 中 timeout 单位为「秒」；0 或负数不限，超过定时器上限按上限计（见 idleTimeout）
  const client = new ResponsesClient(
    account,
    caps.network.use,
    log,
    signal,
    Math.min(cfg.timeout * 1000, IDLE_TIMEOUT_MAX_MS),
  );
  /** 登记着的条目：模型 id → 句柄与撤回 */
  const registered = new Map<string, { handle: ModelHandle; withdraw: () => void }>();

  /** 取一次账号的模型列表，交回应答正文与取它用的登记（client id）；没收全应答的（含读到一半断开）报可以再取的错 */
  async function requestModels(): Promise<{ raw: string; clientId: string }> {
    try {
      const { res, grant } = await sendAs(account, signal, ({ token }) =>
        caps.network.use.fetchFixed(`${RESOURCE}/models`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.any([AbortSignal.timeout(30_000), signal]),
        }),
      );
      if (!res.ok) throw await httpError(res, grant.token);
      return { raw: await res.text(), clientId: grant.clientId };
    } catch (err) {
      if (!networkFailure(err)) throw err;
      throw new TransientError(t('modelsInterrupted', { error: describeError(err) }));
    }
  }

  /** 账号的模型列表与取它用的登记（client id）：没登录时列表为空；取不到、认不出时抛错 */
  async function fetchModels(): Promise<{ models: ModelInfo[]; clientId?: string }> {
    if (account.state !== 'signedIn') return { models: [] };
    const { raw, clientId } = await requestModels();
    const list = jsonOf(raw).models;
    if (!Array.isArray(list)) throw new TextError(t('modelsMalformed'));
    const models = list.flatMap(raw => {
      const model = modelOf(raw);
      if (model === undefined) log.warn(`模型 ${String((raw as { slug?: unknown }).slug)} 的上下文长度认不出，不登记`);
      return typeof model === 'object' ? [model] : [];
    });
    return { models, clientId };
  }

  /**
   * 按账号现在的模型列表增删条目（有增删时账号页重取），交回差异；还在列表里的不撤，上下文长度、能力与推理档位（换了账号就可能
   * 不同）就地换成新的。同一时刻只有一次在跑（登录回调与刷新可能同时来）；取列表失败时抛错、条目原样留着。没登录时列表为空，条目
   * 全部撤下；登录着而列表里一个能用的都没有时同样撤下，再抛错写明
   */
  const syncModels: NonNullable<LLMModel['refresh']> = serialRefresh(async () => {
    const { models: next, clientId } = await fetchModels();
    signal.throwIfAborted();
    client.listedFor = clientId;
    const removed: string[] = [];
    for (const [id, { withdraw }] of registered) {
      if (next.some(model => model.id === id)) continue;
      withdraw();
      registered.delete(id);
      removed.push(id);
    }
    const added: string[] = [];
    for (const model of next) {
      const known = registered.get(model.id);
      if (known) {
        Object.assign(known.handle, model);
        continue;
      }
      const handle = new ModelHandle(
        client,
        model.id,
        instance,
        model.contextLength,
        MAX_OUTPUT_TOKENS,
        model.capabilities,
        model.thinking,
        refresh,
      );
      const withdraw = caps.provide.use(llm, retrying(metered(handle, caps.events.use), caps.events.use, signal), {
        label: `OpenAI (ChatGPT) / ${model.id}`,
        entryId: `${instance}/${model.id}`,
      });
      registered.set(model.id, { handle, withdraw });
      added.push(model.id);
    }
    if (added.length || removed.length) {
      log.info(`OpenAI 账号的模型条目：+${added.length} / -${removed.length} / 现共 ${registered.size}`);
      page?.invalidate();
    }
    if (clientId !== undefined && registered.size === 0) throw new TextError(t('modelsUnusable'));
    return { added, removed, total: registered.size };
  });

  const settled = modelListKeeper(caps, syncModels, () => registered.size > 0);
  /** 条目自己的刷新（WebUI 上点的）：没成的交给点的人看，把条目撤光了的另照更新没成的提示 */
  const refresh = () =>
    syncModels().catch(err => {
      if (!signal.aborted && registered.size === 0) settled(err);
      throw err;
    });
  /** 更新模型条目：没更新成的记 warn，临时失败的在后台再取，一个条目都没有时另发提示。停用或停机时什么都不报 */
  const updateModels = () =>
    syncModels().then(
      () => settled(),
      err => {
        if (!signal.aborted) settled(err);
      },
    );

  if (account.state === 'signedIn') {
    await updateModels();
    signal.throwIfAborted();
  } else {
    log.info('OpenAI 账号还没登录：在 WebUI 插件详情的「OpenAI 账号」页登录');
  }

  const startSignIn = async (another: boolean) => {
    await account.signIn(another);
    page?.invalidate();
    return t('signInStarted', { minutes: LOGIN_WINDOW_MS / 60_000 });
  };

  page = caps.webui.use.definePage({
    key: 'openai-account',
    title: t('displayName'),
    icon: 'key-round',
    actions: {
      openaiSignIn: {
        label: t('signIn'),
        effect: 'write',
        handler: () => startSignIn(false),
      },
      openaiSwitchAccount: {
        label: t('switchAccount'),
        effect: 'write',
        handler: () => startSignIn(true),
      },
      openaiSignOut: {
        label: t('signOut'),
        effect: 'destructive',
        confirm: t('signOutConfirm'),
        async handler() {
          return (await account.signOut()) ? t('signedOut') : t('signedOutUnconfirmed');
        },
      },
    },
    content: [
      {
        type: 'info',
        id: 'openaiAccountStatus',
        data() {
          const state = account.state;
          return [
            {
              label: t('labelStatus'),
              value:
                state === 'signedIn'
                  ? { text: t('statusSignedIn') }
                  : account.link
                    ? { text: t('statusPending'), state: 'running' as const }
                    : state === 'expired'
                      ? { text: t('statusExpired'), state: 'attention' as const }
                      : { text: t('statusSignedOut'), state: 'inactive' as const },
              kind: 'status' as const,
            },
            ...(account.email ? [{ label: t('labelAccount'), value: account.email }] : []),
            ...(state === 'signedIn'
              ? [
                  registered.size
                    ? { label: t('labelModels'), value: [...registered.keys()], kind: 'code' as const }
                    : { label: t('labelModels'), value: t('modelsNone') },
                  { label: t('labelExpires'), value: account.expiresAt, kind: 'time' as const },
                ]
              : []),
            ...(account.lastError ? [{ label: t('labelLastLogin'), value: account.lastError }] : []),
          ];
        },
      },
      {
        type: 'markdown',
        id: 'openaiSignInLink',
        data() {
          const links = [
            ...(account.link ? [t('signInLink', { url: account.link })] : []),
            ...(account.state === 'signedIn' ? [t('usageLink', { url: USAGE_PAGE })] : []),
          ];
          return links.length ? textLines(links) : t('signInHint');
        },
      },
      { type: 'actions', actions: ['openaiSignIn', 'openaiSwitchAccount', 'openaiSignOut'] },
    ],
  });
}
