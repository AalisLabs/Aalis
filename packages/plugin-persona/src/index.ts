import { AsyncLocalStorage } from 'node:async_hooks';
import type {} from '@aalis/api-agent'; // 本包唯一的 declaration merging 激活点（agent:* 钩子与 agent:prompt 贡献点）——删掉会丢键类型，不可删
import { contributions as contributionsCap } from '@aalis/api-contributions';
import { hooks as hooksCap } from '@aalis/api-hooks';
import { DEFAULT_APP_NAMES, hostPaths } from '@aalis/api-host-paths';
import type {} from '@aalis/api-memory'; // 本包唯一的 declaration merging 激活点（memory:clear 钩子与 memory:clear-type 贡献点）——删掉会丢键类型，不可删
import { type PersonaService, type PersonaSessionOptions, persona, type ReplyReading } from '@aalis/api-persona';
import { getPlatformSelfIdentity, platform as platformService, sessionTypeLabel } from '@aalis/api-platform';
import { rootSessionOf, sessionManager as sessionManagerService } from '@aalis/api-session-manager';
import { sessionFields } from '@aalis/api-session-settings';
import { isStorageNotFound, type StorageService, storage as storageService } from '@aalis/api-storage';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import {
  type BoundOf,
  config as configCap,
  definePlugin,
  type Logger,
  logger as loggerCap,
  optional,
  ownHostConfig,
  provide as provideCap,
} from '@aalis/core';
import { defineConfig, parseConfig, type SessionFieldsOf } from '@aalis/schema-config';
import { textOf, toSource } from '@aalis/schema-i18n';
import { getSenderLabel, labelName, oneSpeaker } from '@aalis/schema-message';
import { extractJsonCandidate, tryParseJsonObject } from '@aalis/util-json-repair';
import { parse as parseYaml } from 'yaml';
import { t } from './texts.js';

/** 当前处理消息的会话身份（经 AsyncLocalStorage 按异步上下文隔离，杜绝并发会话间串档）。 */
interface PersonaIdentity {
  sessionId?: string;
  /** 会话所在的平台：房间会话为出生平台，其余为入口平台 */
  platform?: string;
  /** 消息的入口平台，只在与房间的出生平台不同时填（如从 WebUI 往群里插话） */
  entryPlatform?: string;
  /** 会话类型：根会话的聊天窗口的类型，写平台声明的显示名（原文），没声明时写类型名；没有聊天窗口时不写 */
  sessionType?: string;
  /** 根会话的聊天窗口是多方：群信息与身份判定段只按它给 */
  multiParty?: boolean;
  /** 群号：多方聊天窗口的目标 */
  groupId?: string;
  selfId?: string;
  selfNickname?: string;
  userId?: string;
  nickname?: string;
  groupName?: string;
  selfRole?: 'owner' | 'admin' | 'member';
  selfTitle?: string;
  senderRole?: 'owner' | 'admin' | 'member';
  senderTitle?: string;
}

// ===== 插件元数据 =====

/** 主卡：「人设」的作者默认（人设目录里的 default.yaml，没有时用内置的默认角色） */
const DEFAULT_PERSONA = 'default';

const configSchema = defineConfig({
  statePersistence: {
    type: 'boolean',
    label: t('statePersistenceLabel'),
    description: t('statePersistenceDescription'),
    default: false,
  },
  timeInjection: {
    type: 'boolean',
    label: t('timeInjectionLabel'),
    description: t('timeInjectionDescription'),
    default: true,
  },
  // ----- 按会话字段：人设服务按调用方给的会话读；子会话不带人设，四项只适用于 owner 会话与房间 -----
  persona: {
    type: 'select',
    label: t('personaLabel'),
    description: t('personaDescription'),
    // 可选项是人设服务的 listModels
    dynamicOptions: 'persona',
    allowCustom: true,
    default: DEFAULT_PERSONA,
    session: { appliesTo: ['owner', 'room'], prominence: 'common', order: 10, minLevel: 1 },
  },
  systemPromptExtra: {
    type: 'textarea',
    label: t('extraLabel'),
    description: t('extraDescription'),
    default: '',
    session: { appliesTo: ['owner', 'room'], prominence: 'common', order: 40 },
  },
  disableOutputFormat: {
    type: 'boolean',
    label: t('plainLabel'),
    description: t('plainDescription'),
    default: false,
    session: { appliesTo: ['owner', 'room'], prominence: 'advanced' },
  },
  clientSideJsonRendering: {
    type: 'select',
    label: t('renderLabel'),
    description: t('renderDescription'),
    options: [
      { value: 'card', label: t('renderCard') },
      { value: 'on', label: t('renderOn') },
      { value: 'off', label: t('renderOff') },
    ],
    default: 'card',
    session: { appliesTo: ['owner', 'room'], prominence: 'advanced' },
  },
});

/** 一个会话的四项：人设、额外提示、两个结构化输出开关 */
type PersonaSettings = SessionFieldsOf<typeof configSchema>;

// ===== 角色卡格式 =====

/** 输出格式中单个字段的定义 */
interface OutputFormatField {
  /** 字段用途描述（写入 system prompt 供 LLM 理解） */
  description?: string;
  /** 字段类型（影响 system prompt 占位符和输出后的类型强制） */
  type?: 'string' | 'number' | 'boolean';
  /** 是否为发送给用户的回复字段（有且仅有一个） */
  reply?: boolean;
}

/** 角色卡定义的结构化输出格式 */
interface OutputFormat {
  /** 字段定义表：key = JSON 字段名 */
  fields: Record<string, OutputFormatField>;
  /** 回复字段名（自动推断，取 reply: true 的那个 key） */
  replyField: string;
  /**
   * 格式校验失败时允许的最大重试次数（额外向 LLM 请求的次数，不含首次）。
   * 缺省为 1。设为 0 时不重试，第一次失败即静默丢弃。
   */
  retries: number;
}

/** 回复字段：写了 reply 的那一个，写了几个时是最后一个 */
const replyFieldOf = (fields: Record<string, OutputFormatField>): string | undefined =>
  Object.keys(fields).findLast(key => fields[key].reply);

interface PersonaCard {
  name: string;
  description: string;
  prompt: string;
  traits?: string[];
  outputFormat?: Record<string, OutputFormatField>;
  /** 角色卡自定义的「JSON 输出说明」，用于替换插件默认的强制提示文案。
   *  字段 schema 仍由插件根据 outputFormat.fields 自动渲染并附在文本之后。
   *  仅在 outputFormat 存在时生效。 */
  outputFormatPrompt?: string;
  /** outputFormat 校验失败时允许重试的最大次数（不含首次）。缺省 1，`0` = 不重试（首次不合格即丢弃）。 */
  outputFormatRetries?: number;
  nick_name?: string[];
  /** JSON 内容由客户端渲染，服务端不提取回复字段（会话的「客户端渲染 JSON」为「按角色卡」时按它） */
  clientSideJsonRendering?: boolean;
}

// ===== 实现 =====

/** 一个会话存着的上一轮状态：回复字段之外的各项 */
interface KeptState {
  state: Record<string, unknown>;
}

class PersonaServiceImpl implements PersonaService {
  private card: PersonaCard;
  private _outputFormat?: OutputFormat;
  private statePersistence: boolean;
  private timeInjection: boolean;
  /** 按名称缓存的角色卡（由启动扫描 + watch 预填；键集即 listModels 的结果） */
  private cardCache = new Map<string, PersonaCard>();
  /** 按卡对象缓存的 OutputFormat：卡被重扫换成新对象后旧缓存自然失效，同名的两张卡也互不串用 */
  private formatCache = new WeakMap<PersonaCard, OutputFormat | null>();

  /** 各会话存着的状态。解开回复的函数拿着取它那一刻的一份往里存：途中清空去掉了这一份，之后存进去的不再是这个会话的状态 */
  private sessionStates = new Map<string, KeptState>();
  /** 当前处理消息的会话身份（按异步上下文隔离，杜绝并发会话间串档）。 */
  private identityStore = new AsyncLocalStorage<PersonaIdentity>();

  constructor(
    card: PersonaCard,
    options: { statePersistence: boolean; timeInjection: boolean },
    /** 调用方给的会话的四项：插件按会话读，不给会话时按插件配置 */
    private readonly settingsOf: (options?: PersonaSessionOptions) => PersonaSettings,
    /** 这个会话是子会话（有父会话）：子会话不带人设 */
    private readonly isChild: (sessionId: string | undefined) => boolean,
    private readonly log: Logger,
  ) {
    this.card = card;
    this.statePersistence = options.statePersistence;
    this.timeInjection = options.timeInjection;

    // 解析基础 outputFormat
    if (card.outputFormat) {
      this._outputFormat = PersonaServiceImpl.parseRawOutputFormat(card.outputFormat, card.outputFormatRetries);
    }
  }

  /** 给外部调用：启动时预填 cache（代替原 sync 按需读盘） */
  setCardCacheEntry(name: string, card: PersonaCard): void {
    this.cardCache.set(name, card);
  }

  removeCardCacheEntry(name: string): void {
    this.cardCache.delete(name);
  }

  /** 重新加载主卡，供 watch 调用 */
  reloadPrimaryCardFromCache(): void {
    const refreshed = this.cardCache.get(DEFAULT_PERSONA);
    if (refreshed) {
      this.card = refreshed;
      this._outputFormat = refreshed.outputFormat
        ? PersonaServiceImpl.parseRawOutputFormat(refreshed.outputFormat, refreshed.outputFormatRetries)
        : undefined;
    }
  }

  /** 解析原始 outputFormat 定义 → OutputFormat 结构 */
  private static parseRawOutputFormat(
    fields: Record<string, OutputFormatField>,
    retries?: number,
  ): OutputFormat | undefined {
    const replyField = replyFieldOf(fields);
    if (!replyField) return undefined;
    // 取值已由 asCard 校验为非负整数，这里只补默认值
    const normalizedRetries = retries ?? 1;
    return { fields, replyField, retries: normalizedRetries };
  }

  /** 清除指定会话的状态 */
  clearSessionState(sessionId: string): void {
    this.sessionStates.delete(sessionId);
  }

  /** 清除所有会话状态 */
  clearAllStates(): void {
    this.sessionStates.clear();
  }

  /** 「人设」指的角色卡：主卡之外的卡找不到时回落主卡 */
  private cardFor(persona: string): PersonaCard {
    return persona !== DEFAULT_PERSONA ? (this.loadCard(persona) ?? this.card) : this.card;
  }

  /** 按名称动态加载角色卡（仅查 cache，启动时预填） */
  private loadCard(name: string): PersonaCard | undefined {
    return this.cardCache.get(name);
  }

  /** 获取指定角色卡的 OutputFormat（带缓存） */
  private getCardOutputFormat(card: PersonaCard): OutputFormat | undefined {
    if (card === this.card) return this._outputFormat;
    if (this.formatCache.has(card)) return this.formatCache.get(card) ?? undefined;
    const fmt = card.outputFormat
      ? PersonaServiceImpl.parseRawOutputFormat(card.outputFormat, card.outputFormatRetries)
      : undefined;
    this.formatCache.set(card, fmt ?? null);
    return fmt;
  }

  /** 在指定会话身份的异步上下文内执行（中间件用，使并发会话各自隔离身份，穿透 await 不串）。 */
  runWithIdentity<T>(identity: PersonaIdentity, fn: () => T): T {
    return this.identityStore.run(identity, fn);
  }

  /** 子会话没有人设卡、额外提示与结构化输出说明：子会话做交给它的事，回复交回父会话、由父会话用自己的口吻转述 */
  getSystemPrompt(options?: PersonaSessionOptions): string {
    if (this.isChild(options?.sessionId)) return '';
    const settings = this.settingsOf(options);
    const effectiveCard = this.cardFor(settings.persona);
    let prompt = '';

    if (effectiveCard.name) {
      prompt += `你的名字是 ${effectiveCard.name}。`;
    }
    if (effectiveCard.description) {
      prompt += `${effectiveCard.description}\n\n`;
    }
    if (effectiveCard.traits && effectiveCard.traits.length > 0) {
      prompt += `性格特点：${effectiveCard.traits.join('、')}\n\n`;
    }
    prompt += effectiveCard.prompt;

    // 会话级额外提示：接在人设之后、格式说明之前，格式说明仍是整段的收尾
    const extra = settings.systemPromptExtra.trim();
    if (extra) prompt += `\n\n${extra}`;

    // 追加结构化输出指令 — 这个会话设了不用结构化输出时不加
    const outputFormat = this.getOutputFormat(options);
    if (outputFormat) {
      // 角色卡若提供 outputFormatPrompt，则用其替换默认 header/footer；
      // schema 块仍由插件根据 fields 自动生成，避免与字段定义脱节。
      const customPrompt = effectiveCard.outputFormatPrompt?.trim();
      prompt += '\n\n';
      if (customPrompt) {
        prompt += `${customPrompt}\n`;
      } else {
        prompt += '# 输出格式（必须严格遵守）\n';
        prompt +=
          '你的每一条文字回复都必须且只能是一个合法 JSON 对象。不得在 JSON 前后输出任何其他内容，不得使用 markdown 代码块包裹。\n\n';
      }
      prompt += '{\n';
      const entries = Object.entries(outputFormat.fields);
      entries.forEach(([key, field], i) => {
        const comma = i < entries.length - 1 ? ',' : '';
        let placeholder: string;
        if (field.type === 'number') placeholder = '0';
        else if (field.type === 'boolean') placeholder = 'true';
        else placeholder = '"..."';
        prompt += `  "${key}": ${placeholder}${comma}\n`;
      });
      prompt += '}\n';
      if (!customPrompt) {
        // 单独输出字段说明，避免行内注释干扰 JSON 解析
        prompt += '\n字段说明：\n';
        entries.forEach(([key, field]) => {
          const about = field.description ? `：${field.description}` : '';
          prompt += `- ${key}${about}${key === outputFormat.replyField ? '（发送给用户的回复，不想说话则填空字符串）' : ''}\n`;
        });
        prompt += '\n调用工具时无需遵守此格式，正常使用工具即可。\n';
        prompt += '工具全部调用完毕后，必须按上述 JSON 格式输出最终回复，不得输出纯文本。';
      }
    }

    return prompt;
  }

  /**
   * 易变上下文：当前时间 / 会话环境 / 上一轮状态，逐轮变化。
   *
   * 与 {@link getSystemPrompt} 分开，是为了让静态人设与历史进得了 provider 的前缀缓存
   * ——前缀从第一个 token 起逐位比对，开头有一处变化后面就整条作废。这三块原本混在
   * 人设卡开头，导致每个新回合命中率恒为 0（实测 271/271）。调用方须把本方法的结果放在
   * 历史消息之后、当前用户消息之前。
   */
  getVolatilePrompt(options?: PersonaSessionOptions): string {
    void options;
    let prompt = '';
    const id = this.identityStore.getStore();

    // 时间注入：按进程的时区写，与历史里每句话前的时间标注同一个时区
    if (this.timeInjection) {
      const now = new Date();
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      // 计算 UTC 偏移（如 +08:00 / -05:00）用于消除歧义
      const offsetParts =
        new Intl.DateTimeFormat('en-US', { timeZoneName: 'shortOffset' })
          .formatToParts(now)
          .find(p => p.type === 'timeZoneName')?.value ?? '';
      const timeStr = now.toLocaleString('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        weekday: 'short',
        hour12: false,
      });
      prompt +=
        '以下时间由系统实时注入，是你回答时间或日期相关问题时应直接使用的权威当前时间。不要质疑它，也不要调用工具再次获取时间。\n';
      prompt += `当前时间：${timeStr}（${tz}${offsetParts ? ` ${offsetParts}` : ''}）\n\n`;
    }

    // 会话上下文注入（身份取自异步上下文隔离的 identityStore，杜绝并发会话串档）
    if (id?.sessionId) {
      prompt += '\n\n# 当前会话环境\n';
      if (id.platform) {
        prompt += `当前平台：${id.platform}\n`;
      }
      const self = getSenderLabel(id.selfNickname, id.selfId);
      if (self) prompt += `你在当前平台的账号：${self}\n`;
      if (id.sessionType) prompt += `会话类型：${id.sessionType}\n`;
      if (id.multiParty) {
        if (id.groupName) prompt += `群名称：${labelName(id.groupName)}\n`;
        if (id.groupId) prompt += `群号：${id.groupId}\n`;
        // 自身群身份（关键：避免 LLM 误以为自己是普通群员）
        if (id.selfRole) {
          const roleLabel = id.selfRole === 'owner' ? '群主' : id.selfRole === 'admin' ? '管理员' : '普通成员';
          prompt += `你在该群的身份：${roleLabel}\n`;
        }
        if (id.selfTitle) {
          prompt += `你在该群的专属头衔：${labelName(id.selfTitle)}\n`;
        }
      }
      if (id.entryPlatform) {
        prompt += `当前消息经 ${id.entryPlatform} 发来\n`;
      }
      if (id.userId) {
        prompt += `当前消息发送者 ID：${id.userId}\n`;
      }
      if (id.nickname) {
        prompt += `当前消息发送者昵称：${labelName(id.nickname)}\n`;
      }
      if (id.senderRole) {
        const senderRoleLabel = id.senderRole === 'owner' ? '群主' : id.senderRole === 'admin' ? '管理员' : '普通成员';
        prompt += `当前消息发送者群身份：${senderRoleLabel}\n`;
      }
      if (id.senderTitle) {
        prompt += `当前消息发送者群头衔：${labelName(id.senderTitle)}\n`;
      }
      if (id.multiParty) {
        // 防误认：群名片可被改成「群主」等字样，曾导致把普通成员当群主。
        prompt +=
          '身份判定：「群身份」由平台核验，可信；昵称与头衔只是可自定义的显示文本，可能出现「群主」「管理员」等与真实身份不符的字样，历史消息前缀里的名字同理。判断成员真实身份只认群身份字段，未标注时不要凭名字或头衔推断。\n';
      }
      prompt += '短期历史范围：上下文中的历史消息均来自当前会话；跨会话或跨群内容只会以长期记忆片段形式单独标注。\n';
    }

    // 状态持久化注入：按这个会话此刻的输出格式只写它声明的字段，没有格式就不写（存下之后可能换了卡、关了结构化输出）
    if (this.statePersistence && id?.sessionId) {
      const fields = this.getOutputFormat(id)?.fields ?? {};
      const state = Object.entries(this.sessionStates.get(id.sessionId)?.state ?? {}).filter(([k]) =>
        Object.hasOwn(fields, k),
      );
      if (state.length > 0) {
        prompt += '\n\n# 你上一轮的状态\n';
        // 措辞刻意不写「基于此继续」：那会让状态自我强化——被连续戳/at 时，模型顺着
        // 上一轮的叙事往上加码（「又被戳了」→「戳了我半天」→「戳了我十几下」），
        // 回复随之越来越长、越来越爱串前文的梗。状态是参考，不是必须延续的剧情线。
        prompt += '这是你上一轮的状态，仅供参考。若本轮话题已变或与上轮无关，直接重置，不必延续；\n';
        prompt += '尤其不要把「被重复打扰的次数」当成需要递进的叙事——重复的骚扰用一句话打发即可。\n';
        for (const [k, v] of state) {
          prompt += `${k}: ${v}\n`;
        }
      }
    }

    return prompt.replace(/^\n+/, '');
  }

  getPersonaName(options?: PersonaSessionOptions): string {
    return this.cardFor(this.settingsOf(options).persona).name;
  }

  /** 这个会话是否客户端渲染 JSON：「客户端渲染 JSON」为开或关时按它，按角色卡时看卡上的 */
  isClientSideJsonRendering(options?: PersonaSessionOptions): boolean {
    const settings = this.settingsOf(options);
    if (settings.clientSideJsonRendering !== 'card') return settings.clientSideJsonRendering === 'on';
    return !!this.cardFor(settings.persona).clientSideJsonRendering;
  }

  /** 子会话没有结构化输出：回复不做结构化解析，也就不存上一轮状态 */
  getOutputFormat(options?: PersonaSessionOptions): OutputFormat | undefined {
    if (this.isChild(options?.sessionId)) return undefined;
    const settings = this.settingsOf(options);
    if (settings.disableOutputFormat) return undefined;
    return this.getCardOutputFormat(this.cardFor(settings.persona));
  }

  getReplyReader(options?: PersonaSessionOptions): ((content: string) => ReplyReading) | undefined {
    const format = this.getOutputFormat(options);
    if (!format) return undefined;
    const clientRendered = this.isClientSideJsonRendering(options);
    const sessionId = options?.sessionId;
    let kept: KeptState | undefined;
    if (this.statePersistence && sessionId) {
      kept = this.sessionStates.get(sessionId) ?? { state: {} };
      this.sessionStates.set(sessionId, kept);
    }
    return content => this.readReply(content, format, clientRendered, kept);
  }

  /**
   * 解开一版回复：解析、严格核对字段。合格的把状态存进 kept（没有时不存），交出回复字段；不合格的给原因、反馈与允许的重试次数，
   * 重试还是丢掉由 agent 按名额定
   */
  private readReply(
    content: string,
    format: OutputFormat,
    clientRendered: boolean,
    kept: KeptState | undefined,
  ): ReplyReading {
    const jsonStr = extractJsonCandidate(content);
    const { parsed, repairsApplied } = tryParseJsonObject(jsonStr);
    if (parsed && repairsApplied.length > 0) {
      this.log.debug(`outputFormat JSON 自动修复成功：${repairsApplied.join(' → ')}`);
    }
    try {
      if (!parsed) throw new Error('JSON 解析失败');
      // 只认声明的回复字段。主动不回话的合法写法是回复字段为空字符串（如 {"message":"","state":"..."}）
      const reply = parsed[format.replyField];
      if (typeof reply !== 'string') {
        throw new Error(
          `JSON 合法但找不到回复字段「${format.replyField}」（实际字段：${Object.keys(parsed).join(',')}）`,
        );
      }

      // 严格字段校验：声明的所有字段都必须出现且类型正确，缺一不可 → 否则 retry。
      // 这样可以避免模型养成省略 state/mood 等状态字段的坏习惯，让上下文信号始终完整。
      const missing: string[] = [];
      const typeMismatch: string[] = [];
      for (const [key, def] of Object.entries(format.fields)) {
        const val = parsed[key];
        if (val === undefined || val === null) {
          missing.push(key);
          continue;
        }
        const expectedType = def.type ?? 'string';
        const actualType = typeof val;
        if (expectedType === 'number') {
          if (actualType !== 'number' && !(actualType === 'string' && !Number.isNaN(Number(val)))) {
            typeMismatch.push(`${key}(期望 number, 实际 ${actualType})`);
          }
        } else if (expectedType === 'boolean') {
          if (actualType !== 'boolean' && !(actualType === 'string' && (val === 'true' || val === 'false'))) {
            typeMismatch.push(`${key}(期望 boolean, 实际 ${actualType})`);
          }
        } else if (actualType !== 'string') {
          typeMismatch.push(`${key}(期望 string, 实际 ${actualType})`);
        }
      }
      if (missing.length > 0 || typeMismatch.length > 0) {
        const parts: string[] = [];
        if (missing.length > 0) parts.push(`缺失字段：${missing.join(',')}`);
        if (typeMismatch.length > 0) parts.push(`类型错误：${typeMismatch.join(',')}`);
        throw new Error(parts.join('; '));
      }

      // 输出所有字段概要
      const fieldSummary = Object.entries(parsed)
        .filter(([k]) => k !== format.replyField)
        .map(([k, v]) => {
          const s = typeof v === 'string' ? v : JSON.stringify(v);
          return `${k}=${s.length > 60 ? `${s.slice(0, 60)}...` : s}`;
        })
        .join(', ');
      this.log.debug(
        `outputFormat 解码成功 [${fieldSummary}] → ${format.replyField}: ${reply.slice(0, 100) || '(空，静默)'}`,
      );
      if (kept) this.saveState(kept, parsed, format);
      // 可见正文单独交给 agent 落库：客户端渲染模式下交给前端的仍是整串 JSON
      return {
        content: clientRendered ? content : reply,
        visibleContent: reply,
        archiveContent: JSON.stringify(parsed),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const preview = jsonStr.length > 300 ? `${jsonStr.slice(0, 300)}...` : jsonStr;
      this.log.debug(`outputFormat 解码失败：${message}; json=${preview}`);
      const fieldSpec = Object.entries(format.fields)
        .map(
          ([k, v]) => `  - "${k}"（${v.description ?? ''}${k === format.replyField ? '；最终回复内容写在这里' : ''}）`,
        )
        .join('\n');
      return {
        maxRetries: format.retries,
        rejection: t('replyRejected', { message }),
        retryFeedback:
          '你的上一条回复没有按照规定的 JSON 输出格式返回（解析失败原因：' +
          message +
          '）。请严格按照以下字段输出一个合法 JSON 对象（不要包 markdown 代码块，所有声明的字段都必须出现，缺一不可）：\n' +
          fieldSpec +
          '\n请勿输出任何 JSON 之外的文本。' +
          '\n请只修正格式，保留本来需要传达的正文，并写入回复字段；确实不需对外回复时，才将回复字段留空（空字符串）。',
      };
    }
  }

  /** 存下非回复字段，按声明的类型转换 */
  private saveState(kept: KeptState, parsed: Record<string, unknown>, format: OutputFormat): void {
    const state: Record<string, unknown> = {};
    for (const key of Object.keys(format.fields)) {
      if (key !== format.replyField && parsed[key] !== undefined) {
        const fieldType = format.fields[key].type ?? 'string';
        let val = parsed[key];
        if (fieldType === 'number') {
          const n = Number(val);
          val = Number.isNaN(n) ? val : n;
        } else if (fieldType === 'boolean') {
          if (typeof val === 'string') val = val === 'true';
          else val = Boolean(val);
        } else {
          if (typeof val !== 'string') val = String(val);
        }
        state[key] = val;
      }
    }
    if (Object.keys(state).length > 0) {
      kept.state = state;
      this.log.debug(`这一轮的状态: ${JSON.stringify(state)}`);
    }
  }

  getNickNames(options?: PersonaSessionOptions): string[] {
    return this.cardFor(this.settingsOf(options).persona).nick_name ?? [];
  }

  async listModels(): Promise<string[]> {
    return [...this.cardCache.keys()];
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// 角色卡各字段的取值
const isText = (value: unknown): value is string => typeof value === 'string';
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const isFlag = (value: unknown): value is boolean => typeof value === 'boolean';
const isRetries = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
const isOutputType = (value: unknown): value is NonNullable<OutputFormatField['type']> =>
  value === 'string' || value === 'number' || value === 'boolean';

// ===== 插件入口 =====

const uses = {
  provide: provideCap,
  config: configCap,
  logger: loggerCap,
  hooks: hooksCap,
  /** 登记 /clear 的 persona 类型 */
  contributions: optional(contributionsCap),
  platform: optional(platformService),
  storage: storageService,
  sessionManager: optional(sessionManagerService),
  /** 按会话读本插件的四项；缺席时只取插件配置里的值 */
  sessionFields: optional(sessionFields),
  /** 按会话字段的全局层：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
  /** 找不到主卡时内置默认角色的名字是应用的显示名；缺席时按缺省 */
  paths: optional(hostPaths),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-persona',
  displayName: t('displayName'),
  subsystem: 'persona',
  configSchema,
  uses,
  apply: run,
});

async function run(caps: Caps): Promise<void> {
  const { provide, config, logger, hooks } = caps;
  const cfg = parseConfig(configSchema, config.use, logger.use);
  const { statePersistence, timeInjection } = cfg;

  const storage = caps.storage.use;

  /** 人设卡所在的目录：存储的内容目录 self:/persona/ */
  const cardsDir = storage.content.uri();

  /** 读到了但解析不出卡的标记——与"文件不存在"区分开，避免坏卡被当成没有卡 */
  const INVALID = 'invalid' as const;

  async function tryLoadCardFromUri(uri: string): Promise<PersonaCard | typeof INVALID | undefined> {
    let raw: string;
    try {
      raw = (await storage.readFile(uri, 'utf-8')) as string;
    } catch {
      return undefined; // 文件不存在/不可读：候选路径探测的正常结果，不告警
    }
    try {
      const parsed = parseYaml(raw) as unknown;
      if (!isRecord(parsed)) throw new Error('YAML 顶层不是对象');
      return asCard(parsed, parseYaml(raw, { schema: 'failsafe' }), uri);
    } catch (err) {
      logger.use.warn(`角色卡解析失败，已跳过：${uri} —— ${err instanceof Error ? err.message : err}`);
      return INVALID;
    }
  }

  /** 角色卡的一个字段类型写错了：按没写处理，记一条 warn */
  function ignoreField(field: string, expected: string, uri: string): undefined {
    logger.use.warn(`角色卡的 ${field} 应为${expected}，已忽略：${uri}`);
  }

  /** 角色卡的一个字段；留空（null）与不写相同，不告警；fits 不认的按没写处理 */
  function asField<T>(
    value: unknown,
    fits: (value: unknown) => value is T,
    field: string,
    expected: string,
    uri: string,
  ): T | undefined {
    if (value === undefined || value === null) return undefined;
    return fits(value) ? value : ignoreField(field, expected, uri);
  }

  const asText = (value: unknown, field: string, uri: string) => asField(value, isText, field, '字符串', uri);
  const asFlag = (value: unknown, field: string, uri: string) => asField(value, isFlag, field, ' true 或 false', uri);

  /** 角色卡的 outputFormat：里面某一个字段不是对象（含留空）时只去掉这一个，字段里某一项写错时只是那一项按没写处理 */
  function asOutputFormat(value: unknown, uri: string): PersonaCard['outputFormat'] {
    const raw = asField(value, isRecord, 'outputFormat', '对象', uri);
    if (!raw) return undefined;
    const fields: Record<string, OutputFormatField> = {};
    for (const [key, field] of Object.entries(raw)) {
      const name = `outputFormat.${key}`;
      if (!isRecord(field)) {
        ignoreField(name, '对象', uri);
        continue;
      }
      fields[key] = {
        description: asText(field.description, `${name}.description`, uri),
        type: asField(field.type, isOutputType, `${name}.type`, ' string、number 或 boolean', uri),
        reply: asFlag(field.reply, `${name}.reply`, uri),
      };
    }
    // 回复是一段文字
    const reply = replyFieldOf(fields);
    if (reply && (fields[reply].type ?? 'string') !== 'string') {
      fields[reply].type = ignoreField(`outputFormat.${reply}.type`, ' string（它是回复字段）', uri);
    }
    return fields;
  }

  /**
   * 角色卡的 nick_name → 昵称列表：列表的各项去空白，滤掉空串；不是列表、只写了一个的按一个昵称取（不拆字：
   * 名字表把昵称逐个展开做点名识别，拆成单字会让含其中任一个字的消息都算点名）；留空（null）与不写相同，不告警；
   * 其它类型忽略并记一条 warn。written 是同一处照原文读出的字：不加引号的 2233、007 按 YAML 是数字，007 转回文字只剩 7，
   * 数字的取原文
   */
  function asNickNames(value: unknown, written: unknown, uri: string): string[] | undefined {
    if (value === undefined || value === null) return undefined;
    if (!Array.isArray(value) && typeof value !== 'string' && typeof value !== 'number') {
      return ignoreField('nick_name', '字符串列表', uri);
    }
    const texts = [written].flat();
    return [value].flat().flatMap((item: unknown, i) => {
      const name = typeof item === 'number' ? texts[i] : (item ?? '');
      if (typeof name !== 'string') return ignoreField(`nick_name 第 ${i + 1} 项`, '字符串', uri) ?? [];
      return name.trim() || [];
    });
  }

  /**
   * YAML 对象 → PersonaCard（字段口径与角色卡文档一致）：类型写错的字段在这里按没写处理，之后各处照类型用。written 是同一份 YAML 不认
   * 类型、照原文读出的（见 asNickNames）
   */
  function asCard(parsed: Record<string, unknown>, written: Record<string, unknown>, uri: string): PersonaCard {
    return {
      name: asText(parsed.name, 'name', uri) ?? '',
      description: asText(parsed.description, 'description', uri) ?? '',
      prompt: asText(parsed.prompt, 'prompt', uri) ?? '',
      traits: asField(parsed.traits, isTextList, 'traits', '字符串列表', uri),
      outputFormat: asOutputFormat(parsed.outputFormat, uri),
      outputFormatPrompt: asText(parsed.outputFormatPrompt, 'outputFormatPrompt', uri),
      // 0 = 不重试；没写时由解析处取缺省 1
      outputFormatRetries: asField(parsed.outputFormatRetries, isRetries, 'outputFormatRetries', '非负整数', uri),
      nick_name: asNickNames(parsed.nick_name, written.nick_name, uri),
      clientSideJsonRendering: asFlag(parsed.clientSideJsonRendering, 'clientSideJsonRendering', uri),
    };
  }

  function joinUri(base: string, sub: string): string {
    const s = sub.replace(/^\/+/, '');
    return base.endsWith('/') ? base + s : `${base}/${s}`;
  }

  async function findCard(name: string): Promise<{ card: PersonaCard; uri: string } | typeof INVALID | undefined> {
    let sawInvalid = false;
    for (const ext of ['.yaml', '.yml']) {
      const uri = joinUri(cardsDir, `${name}${ext}`);
      const card = await tryLoadCardFromUri(uri);
      if (card === INVALID) {
        sawInvalid = true;
        continue;
      }
      if (card) return { card, uri };
    }
    return sawInvalid ? INVALID : undefined;
  }

  /** 扫描人设目录，预填 cache。目录不存在算零张卡；列不出（读错误）时抛错，由 scanOnce 记 warn、不剔卡。 */
  async function scanAll(svc: PersonaServiceImpl): Promise<Set<string>> {
    const seenNames = new Set<string>();
    let result: Awaited<ReturnType<StorageService['list']>>;
    try {
      result = await storage.list(cardsDir);
    } catch (err) {
      if (!isStorageNotFound(err)) throw err;
      return seenNames;
    }
    for (const entry of result.entries) {
      if (entry.isDirectory) continue;
      const m = /^(.+)\.ya?ml$/i.exec(entry.name);
      if (!m) continue;
      const cardName = m[1];
      if (seenNames.has(cardName)) continue;
      const card = await tryLoadCardFromUri(entry.uri);
      if (card && card !== INVALID) {
        svc.setCardCacheEntry(cardName, card);
        seenNames.add(cardName);
      }
    }
    return seenNames;
  }

  let card: PersonaCard;
  const found = await findCard(DEFAULT_PERSONA);
  if (found && found !== INVALID) {
    card = found.card;
    logger.use.info(`已加载角色卡: ${card.name} (${found.uri})`);
  } else {
    card = {
      name: (caps.paths.present ? caps.paths.use : DEFAULT_APP_NAMES).displayName,
      description: '一个友好的 AI 助手',
      prompt: '请友好、专业地与用户交流。',
    };
    if (found === INVALID) {
      logger.use.warn(`角色卡「${DEFAULT_PERSONA}」存在但解析失败（原因见上条告警），暂用内置默认角色`);
    } else {
      logger.use.info(`未找到角色卡「${DEFAULT_PERSONA}」，使用内置默认角色`);
    }
  }

  const fields = caps.sessionFields.use.fields(configSchema, caps);
  const service = new PersonaServiceImpl(
    card,
    { statePersistence, timeInjection },
    options => fields.get(options?.sessionId, { platform: options?.platform }),
    // 会话管理不在时认不出子会话，按根会话
    sessionId =>
      sessionId !== undefined &&
      caps.sessionManager.present &&
      caps.sessionManager.use.getSession(sessionId)?.parentId !== undefined,
    logger.use,
  );

  /** 全量扫描 → cache（listModels / 动态切换用），剔除已消失的卡，并按 cache 刷新主卡 */
  async function scanOnce(reason: string): Promise<void> {
    try {
      const known = await scanAll(service);
      for (const n of await service.listModels()) {
        if (!known.has(n) && n !== DEFAULT_PERSONA) service.removeCardCacheEntry(n);
      }
      service.reloadPrimaryCardFromCache();
      logger.use.debug(`persona ${reason}，已知 ${known.size} 张卡`);
    } catch (err) {
      logger.use.warn(`persona 扫描失败（${reason}）：${err}`);
    }
  }

  // 扫描串行化：同一时刻只跑一次；进行中再触发，只排一次尾随重扫（期间的多次触发并成这一次）。
  // 并发扫描时，先列目录、后收尾的那次会按自己的旧清单剔掉另一次刚载入的卡。
  let scanning: Promise<void> | undefined;
  let queued: Promise<void> | undefined;
  function refresh(reason: string): Promise<void> {
    if (queued) return queued;
    if (scanning) {
      // scanOnce 自己吞错；即便日后它会拒绝，也照排尾随重扫，queued 不能停在一个已拒绝的 Promise 上
      const next = (): Promise<void> => {
        queued = undefined;
        return refresh(reason);
      };
      queued = scanning.then(next, next);
      return queued;
    }
    scanning = scanOnce(reason).finally(() => {
      scanning = undefined;
    });
    return scanning;
  }

  // 跟随 storage：挂上即补建人设目录、挂监听、全量扫描；选中的存储换成另一家时，先跑上次返回的清理关掉挂在旧的一家上的
  // 监听，再在新的一家上重挂。storage 是必需依赖，follow 当场挂上：等最近挂上的那一遍扫完才发布人设服务、
  // 挂钩子（这期间选中的存储换了的，接着等新的一家上的那一遍），对外时各张卡已按存储载入。
  // 上面读主卡期间提供者都离开的，本插件已被拿下：follow 不挂，下面的发布与登记也都不生效。
  let latest: Promise<void> | undefined;
  caps.storage.follow(() => {
    const offs: Array<() => void> = [];
    let cancelled = false;
    latest = (async () => {
      // 首启人设目录尚不存在时 watch 会 ENOENT：先补建。
      // 与监听分开：只读根 / 符号链接目录上 mkdir 会抛，不能连带放弃对已存在目录的监听。
      try {
        await storage.stat(cardsDir);
      } catch {
        try {
          await storage.mkdir(cardsDir);
        } catch {
          /* 建不了就照旧：下面的监听会给出失败原因 */
        }
      }
      if (cancelled) return;
      // 先挂监听再扫描：扫描期间的改动不会漏掉（由它触发的重扫排在本次扫描之后）
      try {
        offs.push(storage.watch(cardsDir, () => void refresh(`目录变化已重新加载（${cardsDir}）`)));
      } catch (err) {
        logger.use.warn(`persona 目录监听失败（${cardsDir}）：${err}`);
      }
      await refresh('扫描完成');
    })();
    return () => {
      cancelled = true;
      for (const off of offs.splice(0)) off();
    };
  });
  let scanned: Promise<void> | undefined;
  do {
    scanned = latest;
    await scanned;
  } while (scanned !== latest);

  provide.use(persona, service);

  // 参与 memory:clear 清除当前会话的 persona 状态；登记 persona 类型，/clear -t 才选得中
  caps.contributions.use.contribute('memory:clear-type', { id: 'persona', label: t('clearType') });
  hooks.use.middleware('memory:clear', async (data, next) => {
    // 类型过滤：仅在清除 context/persona/全部 时参与
    if (data.types && !data.types.includes('context') && !data.types.includes('persona')) {
      await next();
      return;
    }

    try {
      if (data.scope === 'all') {
        service.clearAllStates();
        data.results.push({ source: 'persona', type: 'persona', success: true, message: t('clearedAll') });
      } else if (data.sessionId) {
        service.clearSessionState(data.sessionId);
        data.results.push({ source: 'persona', type: 'persona', success: true, message: t('clearedSession') });
      }
    } catch (err) {
      data.results.push({
        source: 'persona',
        type: 'persona',
        success: false,
        message: t('clearFailed', { error: textOf(err) }),
      });
    }
    await next();
  });

  // 跟踪当前会话信息（始终启用）：一轮开始时把身份装进 AsyncLocalStorage 的异步上下文，
  // 穿透 await 不串、并发会话各自隔离——杜绝跨会话身份泄漏进他人 LLM 提示。
  // 会话事实（平台、自身账号、会话类型与群号）按根会话记下的来源字段取（房间里的子会话也在房间的平台、账号与聊天窗口上）；
  // 从 WebUI 往群里插话时回复发进群里。没有出生平台的会话按开轮那条输入的平台；没有聊天窗口的（WebUI、终端，或没装会话管理）
  // 不写会话类型与群信息，不看消息上的类型名。说话人事实（发送者 ID、昵称、群身份与头衔）取自开轮的输入，只在它们的说话人
  // 相同时写：几个人的话一起开的一轮没有单一的当前发送者。
  hooks.use.middleware('agent:turn:before', async (data, next) => {
    const [{ message }] = data.inputs;
    const sm = caps.sessionManager.present ? caps.sessionManager.use : undefined;
    const session = sm?.getSession(message.sessionId);
    const root = sm && rootSessionOf(session, id => sm.getSession(id));
    const origin = root?.originPlatform;
    const chat = root?.originChat;
    const sessionPlatform = origin ?? message.platform;
    const selfIdentity = getPlatformSelfIdentity(caps.platform, sessionPlatform, root?.id ?? message.sessionId);
    const identity: PersonaIdentity = {
      sessionId: message.sessionId,
      platform: sessionPlatform,
      entryPlatform: origin !== undefined && origin !== message.platform ? message.platform : undefined,
      // 只用于提示词，不回写消息
      sessionType: chat && toSource(sessionTypeLabel(caps.platform, sessionPlatform, chat.type) ?? chat.type),
      multiParty: chat?.multiParty,
      groupId: chat?.multiParty ? chat.targetId : undefined,
      selfId: selfIdentity?.selfId,
      selfNickname: selfIdentity?.nickname,
      groupName: message.groupName,
      selfRole: message.selfRole,
      selfTitle: message.selfTitle,
      ...(oneSpeaker(data.inputs.map(input => input.message))
        ? {
            userId: message.userId,
            nickname: message.nickname,
            senderRole: message.senderRole,
            senderTitle: message.senderTitle,
          }
        : {}),
    };
    await service.runWithIdentity(identity, () => next());
  });

  const baseFormat = service.getOutputFormat();

  if (baseFormat) {
    logger.use.info(`角色卡启用结构化输出 (回复字段: ${baseFormat.replyField})`);
  }
}
