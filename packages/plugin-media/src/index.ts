// ============================================================
// @aalis/plugin-media — 多模态媒体识别调度器
//
// 职责：
//   1. 注册 'media' 服务（MediaService），调度 vision/audio/video 处理
//   2. 内置 LLM-as-Processor adapter：自动把所有 vision/audio LLM 包装为 MediaProcessor
//   3. 挂 agent:input:before 中间件，归一化 IncomingMessage.attachments 并写描述
//   4. 视频处理编排：ffmpeg 抽帧 + ASR 抽音轨 → 拼综合描述
//
// 与 plugin-image-recognition 的关系：
//   - plugin-image-recognition 已被本插件取代并删除
//   - 所有图片/动图/视频/音频路径统一走 attachments[]
// ============================================================

import type {} from '@aalis/api-agent'; // 本包唯一的 declaration merging 激活点（agent:* 钩子）——删掉会丢键类型，不可删
import { asr } from '@aalis/api-asr';
import { contributions } from '@aalis/api-contributions';
import { doctor } from '@aalis/api-doctor';
import { events } from '@aalis/api-events';
import { hooks } from '@aalis/api-hooks';
import { ownHostConfig } from '@aalis/api-host-config';
import { llm, MODEL_REF_TEXT } from '@aalis/api-llm';
import { media, sessionAttachments } from '@aalis/api-media';
import { memory } from '@aalis/api-memory';
import { network } from '@aalis/api-network';
import { processService } from '@aalis/api-process';
import { reach } from '@aalis/api-reach';
import { sessionManager } from '@aalis/api-session-manager';
import { sessionFields } from '@aalis/api-session-settings';
import { storage as storageService } from '@aalis/api-storage';
import { tools } from '@aalis/api-tools';
import { type BoundOf, config, definePlugin, lifecycle, logger, optional, provide } from '@aalis/core';
import { type ConfigOf, defineConfig, parseConfig, type SchemaField } from '@aalis/schema-config';
import { type TextRef, textOf, toSource } from '@aalis/schema-i18n';
import { clearDescriptionCache, closeDescriptionCache, DESCRIPTION_KINDS, loadDescriptionCache } from './cache.js';
import { buildInputMiddleware } from './input-middleware.js';
import { DEFAULT_AUDIO_PROMPT, DEFAULT_VISION_BATCH_PROMPT, DEFAULT_VISION_PROMPT } from './llm-adapter.js';
import { setMediaRuntime } from './runtime.js';
import { type MediaConfigResolved, MediaServiceImpl } from './service.js';
import { t } from './texts.js';
import { registerMediaTools } from './tools.js';

const name = '@aalis/plugin-media';

/** /clear 回执里描述缓存类型的称呼（字典键） */
const DESCRIPTION_KIND_NOUNS = { image: 'kindImage', video: 'kindVideo' } as const;

const configSchema = defineConfig({
  // ----- 按会话字段：各层可覆盖，按消息所在的会话读 -----
  visionMode: {
    type: 'select',
    label: t('visionModeLabel'),
    options: [
      { label: t('visionModeAuto'), value: 'auto' },
      { label: t('visionModeMain'), value: 'main' },
      { label: t('visionModeModel'), value: 'model' },
      { label: t('visionModeOff'), value: 'off' },
    ],
    default: 'auto',
    description: t('visionModeDescription'),
    session: { prominence: 'common', order: 10 },
  },
  visionModel: {
    type: 'llm-ref',
    label: t('visionModelLabel'),
    description: t('visionModelDescription'),
    ...MODEL_REF_TEXT,
    session: { prominence: 'common', order: 20, unset: t('visionModelUnset') },
  },
  backgroundVisionModel: {
    type: 'llm-ref',
    label: t('backgroundVisionModelLabel'),
    description: t('backgroundVisionModelDescription'),
    ...MODEL_REF_TEXT,
    session: { prominence: 'advanced', unset: t('backgroundVisionModelUnset') },
  },
  recognitionTimeoutMs: {
    type: 'number',
    label: t('recognitionTimeoutMsLabel'),
    default: 60_000,
    min: 1,
    integer: true,
    onInvalid: 'error',
    description: t('recognitionTimeoutMsDescription'),
  },
  vision: {
    label: t('visionLabel'),
    fields: {
      recognizeOnArrival: {
        type: 'boolean',
        label: t('recognizeOnArrivalLabel'),
        default: true,
        description: t('recognizeOnArrivalDescription'),
      },
      background: {
        type: 'boolean',
        label: t('backgroundLabel'),
        default: true,
        description: t('backgroundDescription'),
      },
      maxTokens: {
        type: 'number',
        label: t('visionMaxTokensLabel'),
        default: 2048,
        min: 1,
        integer: true,
        onInvalid: 'error',
        description: t('visionMaxTokensDescription'),
      },
      think: {
        type: 'boolean',
        label: t('thinkLabel'),
        default: false,
        description: t('visionThinkDescription'),
      },
      prompt: {
        type: 'textarea',
        label: t('visionPromptLabel'),
        default: '',
        description: t('visionPromptDescription', { prompt: DEFAULT_VISION_PROMPT }),
      },
      batchPrompt: {
        type: 'textarea',
        label: t('batchPromptLabel'),
        default: '',
        description: t('batchPromptDescription', { prompt: DEFAULT_VISION_BATCH_PROMPT }),
      },
    },
  },
  audio: {
    label: t('audioLabel'),
    fields: {
      mode: {
        type: 'select',
        label: t('modeLabel'),
        options: [
          { label: t('audioEnabled'), value: 'enabled' },
          { label: t('audioPassthrough'), value: 'passthrough' },
          { label: t('disabled'), value: 'disabled' },
        ],
        default: 'enabled',
      },
      prefer: {
        type: 'select',
        label: t('audioPreferLabel'),
        // options 在运行时由 media 据已注册的 Whisper/ASR 与音频 LLM 动态补全（见 index.ts refreshAudioPrefer）；
        // 静态列表不全，allowCustom 让校验与解析不按它查取值范围。
        options: [{ label: t('audioPreferAuto'), value: '' }] as Array<{ label: string | TextRef; value: string }>,
        allowCustom: true,
        default: '',
        description: t('audioPreferDescription'),
      },
      language: {
        type: 'string',
        label: t('audioLanguageLabel'),
        default: '',
        description: t('audioLanguageDescription'),
      },
      maxTokens: {
        type: 'number',
        label: t('audioMaxTokensLabel'),
        default: 2048,
        min: 1,
        integer: true,
        onInvalid: 'error',
        description: t('audioMaxTokensDescription'),
      },
      think: {
        type: 'boolean',
        label: t('thinkLabel'),
        default: true,
        description: t('audioThinkDescription'),
      },
      prompt: {
        type: 'textarea',
        label: t('audioPromptLabel'),
        default: '',
        description: t('audioPromptDescription', { prompt: DEFAULT_AUDIO_PROMPT }),
      },
    },
  },
  video: {
    label: t('videoLabel'),
    fields: {
      mode: {
        type: 'select',
        label: t('modeLabel'),
        options: [
          { label: t('videoFramesAsr'), value: 'frames+asr' },
          { label: t('videoFramesOnly'), value: 'frames-only' },
          { label: t('disabled'), value: 'disabled' },
        ],
        default: 'frames+asr',
      },
      maxFrames: { type: 'number', label: t('maxFramesLabel'), default: 5 },
      framesHint: {
        type: 'textarea',
        label: t('framesHintLabel'),
        default: '',
        description: t('framesHintDescription'),
      },
      animatedPrompt: {
        type: 'textarea',
        label: t('animatedPromptLabel'),
        default: '',
        description: t('animatedPromptDescription'),
      },
      framePrefix: {
        type: 'string',
        label: t('framePrefixLabel'),
        default: '[画面] ',
        description: t('framePrefixDescription'),
      },
      audioTrackPrefix: {
        type: 'string',
        label: t('audioTrackPrefixLabel'),
        default: '[音轨] ',
        description: t('audioTrackPrefixDescription'),
      },
    },
  },
  animatedImage: {
    label: t('animatedImageLabel'),
    fields: {
      maxFrames: {
        type: 'number',
        label: t('maxFramesLabel'),
        default: 5,
        description: t('animatedMaxFramesDescription'),
      },
    },
  },
  contextHistory: {
    label: t('contextHistoryLabel'),
    fields: {
      enabled: {
        type: 'boolean',
        label: t('contextHistoryEnabledLabel'),
        default: true,
        description: t('contextHistoryEnabledDescription'),
      },
      maxMessages: {
        type: 'number',
        label: t('contextHistoryMaxMessagesLabel'),
        default: 4,
      },
    },
  },
});

function resolveCfg(cfg: ConfigOf<typeof configSchema>): MediaConfigResolved {
  return {
    recognitionTimeoutMs: cfg.recognitionTimeoutMs,
    vision: {
      recognizeOnArrival: cfg.vision.recognizeOnArrival,
      background: cfg.vision.background,
      maxTokens: cfg.vision.maxTokens,
      think: cfg.vision.think,
      prompt: cfg.vision.prompt || undefined,
      batchPrompt: cfg.vision.batchPrompt || undefined,
    },
    audio: {
      mode: cfg.audio.mode,
      prefer: cfg.audio.prefer || undefined,
      language: cfg.audio.language || undefined,
      maxTokens: cfg.audio.maxTokens,
      think: cfg.audio.think,
      prompt: cfg.audio.prompt || undefined,
    },
    video: {
      mode: cfg.video.mode,
      maxFrames: Math.max(1, cfg.video.maxFrames),
      framesHint: cfg.video.framesHint || undefined,
      animatedPrompt: cfg.video.animatedPrompt || undefined,
      framePrefix: cfg.video.framePrefix,
      audioTrackPrefix: cfg.video.audioTrackPrefix,
    },
    animatedImage: {
      maxFrames: Math.max(1, cfg.animatedImage.maxFrames),
    },
    contextHistory: {
      enabled: cfg.contextHistory.enabled,
      maxMessages: Math.max(0, cfg.contextHistory.maxMessages),
    },
  };
}

const uses = {
  logger,
  config,
  lifecycle,
  events,
  hooks,
  provide,
  proc: processService,
  storage: storageService,
  /** 取网址形式的图片、音频与视频：按本插件实例的出口，目标按出口策略判 */
  network,
  llm: optional(llm),
  asr: optional(asr),
  tools: optional(tools),
  memory: optional(memory),
  /**
   * 看图工具的附件判据按它认别的会话。必需：它不在时判据认不出别的会话，目录名与本会话相同的别的会话的附件会被当成本会话的
   * 放行
   */
  sessionManager,
  /** 看图工具读本机文件按它判（缺席时用不了 path） */
  reach: optional(reach),
  doctor: optional(doctor),
  /** 登记 /clear 的 image、video 类型 */
  contributions: optional(contributions),
  /** 内联交来的图存成会话附件；缺席时这些图存不下，描述不带引用 */
  attachments: optional(sessionAttachments),
  /** 看图方式与两个识图模型按会话读；缺席时取插件配置里的值 */
  sessionFields: optional(sessionFields),
  document: optional(ownHostConfig),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name,
  displayName: t('displayName'),
  subsystem: 'media',
  configSchema,
  uses,
  apply: run,
});

function run(caps: Caps): void {
  const parsed = parseConfig(configSchema, caps.config.use, caps.logger.use);
  const cfg = resolveCfg(parsed);
  const logger = caps.logger.use;
  setMediaRuntime({ proc: caps.proc.use, storage: caps.storage.use, network: caps.network.use });
  const fields = caps.sessionFields.use.fields(configSchema, caps);
  const visionSettings = (sessionId?: string, platform?: string) => fields.get(sessionId, { platform });
  const svc = new MediaServiceImpl({ ...caps, visionSettings }, cfg);

  caps.provide.use(media, svc);

  // 识图模型用不了时图照样落盘、要描述的那一轮正文写明看不了（见 service.turnImages），要让用户在诊断里看到：按全局层的识图模型
  // 报，后台识图模型另选了的也看它
  caps.doctor.use.registerCheck({
    id: 'media.vision',
    category: 'service',
    run() {
      const settings = visionSettings();
      const unusable = (message: TextRef, reason: TextRef) =>
        ({ id: 'media.vision', category: 'service', level: 'warn', message, detail: reason }) as const;
      const foreground = svc.visionModel('foreground', settings);
      if ('reason' in foreground) return unusable(t('visionUnavailable'), foreground.reason);
      const background = settings.backgroundVisionModel && svc.visionModel('background', settings);
      if (background && 'reason' in background) return unusable(t('backgroundVisionUnavailable'), background.reason);
      return {
        id: 'media.vision',
        category: 'service',
        level: 'ok',
        message: t('visionReady', { model: foreground.describer.displayName ?? foreground.id }),
      };
    },
  });

  // 描述缓存续命：识别一次动辄十几秒（动图近一分钟），纯内存缓存重启即全丢。
  // 启动灌回快照、dispose 落盘；读写失败都只降级为「本次不复用」，不影响识别。
  void loadDescriptionCache(logger).then(n => {
    if (n > 0) logger.info(`图片描述缓存已恢复 ${n} 条（跨重启复用，免去重复识别）`);
  });
  caps.lifecycle.use.onDispose(() => closeDescriptionCache());

  // 参与 memory:clear（/clear 与删除会话），按所选类型清描述缓存，各行标 type：视频描述（describeVideo 写入）归 video，其余
  // 描述归 image，各回一行。全局清理删掉所选类型的内存条目与别名，两类都清时删掉快照、只清一类时重写快照；会话级只删键落在
  // 本会话附件目录下的描述（带本会话语境的），内容哈希键跨会话共享、无从按会话归属，保留。
  // 两个类型都登记，/clear -t 才选得中（会话附件也登记同名类型，帮助里只列一次）。
  caps.contributions.use.contribute('memory:clear-type', { id: 'image', label: t('clearTypeImage') });
  caps.contributions.use.contribute('memory:clear-type', { id: 'video', label: t('clearTypeVideo') });
  caps.hooks.use.middleware('memory:clear', async (data, next) => {
    const sessionId = data.scope === 'all' ? undefined : data.sessionId;
    if (data.scope === 'all' || sessionId) {
      const kinds = DESCRIPTION_KINDS.filter(k => !data.types || data.types.includes(k));
      if (kinds.length > 0) {
        const source = 'media-description';
        try {
          const removed = await clearDescriptionCache(sessionId, kinds, caps.lifecycle.use.signal);
          for (const type of kinds) {
            const params = { kind: t(DESCRIPTION_KIND_NOUNS[type]), count: removed[type] };
            const message = t(sessionId ? 'descriptionsClearedSession' : 'descriptionsClearedAll', params);
            data.results.push({ source, type, success: true, message });
          }
        } catch (err) {
          for (const type of kinds) {
            const message = t('descriptionsFailed', { kind: t(DESCRIPTION_KIND_NOUNS[type]), error: textOf(err) });
            data.results.push({ source, type, success: false, message });
          }
        }
      }
    }
    await next();
  });

  // 出口形态变换：agent 组装完成后、发出之前，按这个会话的看图方式决定带图的 user 消息的 images[]
  // 交给主模型什么——这一轮交原图时规范化形态并把动图抽帧（见 service.transformModelImages），别的清空（交描述的结果已在
  // 正文文字里，看不了的原因由 agent 接在正文后面）。看图方式按 agent 交来的 data.acceptsImages（这一轮的主模型能不能看图）
  // 定。放中间件而非改 api-media 契约或 plugin-agent——形态知识整体留在本插件内。带图的 user 消息只有这一轮的
  // 输入（agent 只给这一轮的输入挂图，历史消息不带图），每条都变换（插进来的输入各带各的图），
  // 不触碰前缀缓存；dryRun 估算轮跳过（抽帧昂贵且该轮不真正发请求）。
  // 工具交回的图挂在 tool 消息上（agent 只在主模型能看图时挂，下一次请求之前经过这里，之后由 agent 剥掉），
  // 固定按原图变换：挂不挂 agent 已按主模型能不能看图定了，不看看图方式。这一轮输入附的图交出了的，在正文后面另起一行写明已交给
  // 她：不写的话她常会再调看图工具看一遍，一轮多出两次请求；工具结果里的图由工具自己的结果说。交不出的图（网址没取到、格式、体积、
  // 完整或边长不收、动图抽不出帧）再另起一行写明几张、为什么，记一条 error。
  //
  // WeakSet 记变换过的 images 数组：本钩子在工具循环的每轮迭代与插进输入之后都会重跑（轮数默认不限），消息也可能被浅拷贝
  // （带着同一个数组）。按数组认，变换过的不再解码、抽帧，交不出的原因也不再写一遍；同一条消息换上新的图照样变换。成败都不
  // 重来；数组随回合结束被回收，无生命周期管理。
  const transformed = new WeakSet<string[]>();
  caps.hooks.use.middleware('agent:llm:before', async (data, next) => {
    // 不交原图的也要进来清空：agent 放入 message.images 的附件引用不清掉会一路畅通到 provider，
    // 被当成 base64 送出去，整轮请求被拒（400 illegal base64 data）。
    if (!data.dryRun) {
      const delivers = svc.route(data.sessionId, data.platform, data.acceptsImages) === 'images';
      for (const m of data.messages) {
        if ((m.role !== 'user' && m.role !== 'tool') || !m.images?.length || transformed.has(m.images)) continue;
        try {
          if (m.role === 'tool' || delivers) {
            const sources = m.images.length;
            const { images, failures } = await svc.transformModelImages(m.images, data.signal);
            m.images = images;
            const notes: string[] = [];
            if (m.role === 'user' && sources > failures.length) {
              notes.push(toSource(t('deliveredNote', { count: sources - failures.length })));
            }
            if (failures.length > 0) {
              const reasons = failures.map(failure => failure.reason).join('；');
              notes.push(toSource(t('undeliverableNote', { count: failures.length, reasons })));
              logger.error(
                `这一轮有 ${failures.length} 张图交不出（session=${data.sessionId}）：${failures
                  .map(failure => `${failure.reason}（${failure.source.slice(0, 80)}）`)
                  .join('；')}`,
              );
            }
            if (notes.length > 0) {
              const note = notes.join('\n');
              m.content = m.content ? `${m.content}\n${note}` : note;
            }
          } else m.images = [];
        } catch (err) {
          // 抽帧与下载只在中止时抛出：本插件停用或重启时这条的图不再交出，这一轮照常往下，不因停用让整轮失败；
          // 这一轮被停下时照抛中止原因，这一轮按中止收尾
          if (!caps.lifecycle.use.signal.aborted) throw err;
          m.images = [];
        }
        transformed.add(m.images);
      }
    }
    return next();
  });

  // 动态填充 audio.prefer 下拉：把统一池（Whisper/ASR + 音频 LLM）的可选项写进 configSchema。
  // getStatus 读的是 module.configSchema 的 live 对象，故 mutate 即可被前端配置页读到；
  // 随 asr/llm 注册/注销刷新（媒体可能先于其可选依赖加载，apply 时池可能还空）。
  const refreshAudioPrefer = (): void => {
    const group = configSchema.audio;
    if (group && 'fields' in group && group.fields.prefer) {
      (group.fields.prefer as SchemaField).options = [
        { label: t('audioPreferAuto'), value: '' },
        ...svc.listProcessors('audio').map(p => ({ label: p.displayName ?? p.name, value: p.name })),
      ];
    }
  };
  refreshAudioPrefer();
  caps.asr.watch(refreshAudioPrefer);
  caps.llm.watch(refreshAudioPrefer);

  // 注册 analyze_image / update_image_description 工具
  registerMediaTools(caps, svc);

  // 挂到输入阶段：每条带附件的输入进一轮之前开始处理，带语音、视频的等它，随本次激活撤回
  caps.hooks.use.middleware('agent:input:before', buildInputMiddleware(svc));
  logger.info(
    `媒体识别已挂到输入阶段 (vision=${cfg.vision.recognizeOnArrival ? `recognize-on-arrival/background=${cfg.vision.background}` : 'pointer-only'}, audio=${cfg.audio.mode}, video=${cfg.video.mode})`,
  );
}
