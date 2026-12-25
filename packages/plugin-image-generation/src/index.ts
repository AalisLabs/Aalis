// ============================================================
// @aalis/plugin-image-generation — 用图像模型画图、改图
//
// 一个工具 generate_image：给了会话里的图就照要求改，没给就从零画。会话里的图照附件判据取（@aalis/api-media 的 readImages），经
// ffmpeg 重编码（prepare.ts）后交给配置里写的图像服务（client.ts，一次调用只发一次请求）；画好的存成调用所在会话的附件，由
// send_attachment 投递进聊天。每次花的 token 发 llm:usage，与对话模型的记在同一处。
// ============================================================

import { events } from '@aalis/api-events';
import type {} from '@aalis/api-llm'; // 加载 llm:usage 的事件声明
import { MAX_IMAGES, readImages, sessionAttachments } from '@aalis/api-media';
import { memory } from '@aalis/api-memory';
import { network } from '@aalis/api-network';
import { processService } from '@aalis/api-process';
import { sessionManager } from '@aalis/api-session-manager';
import { storage } from '@aalis/api-storage';
import { tools } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, lifecycle, logger, optional } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { completeImageSize } from '@aalis/util-file-signature';
import { imageBytes, MAYBE_CHARGED, requestImage } from './client.js';
import { prepareImages } from './prepare.js';
import { t } from './texts.js';

const configSchema = defineConfig({
  apiKey: { type: 'string', label: 'API Key', required: true, secret: true, onInvalid: 'error' },
  baseUrl: {
    type: 'string',
    label: 'Base URL',
    default: 'https://api.openai.com/v1',
    format: 'base-url',
    onInvalid: 'error',
  },
  model: {
    type: 'string',
    label: t('modelLabel'),
    required: true,
    default: 'gpt-image-2.6-flare',
    description: t('modelDescription'),
  },
  quality: { type: 'string', label: t('qualityLabel'), default: 'low', description: t('qualityDescription') },
});

/** 改图时接在要求后面，随请求交给图像模型；从零画没有「给的图」，不接 */
const REAL_PEOPLE = '给的图里如果有真人：他们的脸、身体、衣着和动作保持原样，不丑化，不恶搞，不画成色情。';

/** 附件判据读历史回看的条数 */
const HISTORY_LIMIT = 200;

/** 插件名：也是画好的图在会话附件元信息里记的来历 */
const NAME = '@aalis/plugin-image-generation';

// 会话附件与存储必需：缺了它们，付了钱画好的图存不下来。会话管理必需：它不在时附件判据认不出别的会话，目录名与本会话相同的别的
// 会话的图会被当成本会话的放行。进程服务只给改图用（ffmpeg），记忆给附件判据读历史，都可以不在；工具服务不在时登记排队。
const uses = {
  tools: optional(tools),
  network,
  storage,
  attachments: sessionAttachments,
  sessionManager,
  events,
  processService: optional(processService),
  memory: optional(memory),
  logger,
  lifecycle,
  config,
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: NAME,
  displayName: t('displayName'),
  subsystem: 'media',
  configSchema,
  uses,
  apply: registerImageGeneration,
});

function registerImageGeneration(caps: Caps): void {
  const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
  const logger = caps.logger.use;
  const { tools, sessionManager, memory, attachments, events } = caps;
  const network = caps.network.use;
  const storage = caps.storage.use;
  const proc = caps.processService.use;
  const { id, signal: activation } = caps.lifecycle.use;

  /** 读引用的图要的服务：存储，与附件判据要的会话管理和历史 */
  const imageServices = {
    storage,
    sessionManager,
    history: async (sessionId: string) => (memory.present ? memory.use.getFullHistory(sessionId, HISTORY_LIMIT) : []),
  };

  tools.use.registerGroup({
    name: 'image-generation',
    label: t('displayName'),
    summary: t('groupSummary'),
    description:
      '用图像模型画照片、插画，或照要求改会话里的图（换背景、换画风、加减东西），配合 send_attachment 发进聊天',
  });

  tools.use.register({
    // 与看图、画图一样：本会话的图人人能用，引用别的会话的图按读别的会话判
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['session:read'],
    parallel: true,
    groups: ['image-generation'],
    // 高画质的一张要好几分钟：等多久由执行器的让出时限管，停认执行器给这次调用的中止信号与本插件的停用
    background: {},
    definition: {
      type: 'function',
      function: {
        name: 'generate_image',
        description:
          '用图像模型画一张图，或照要求改会话里的图，落盘后返回 ref（用 send_attachment 的 ref 参数发送到聊天）。' +
          '画照片、插画、换背景、换画风、加东西、去掉东西用它；排字、图表、拼图、加字幕、打码用 draw_image（有的话），它免费，字也不会写错。\n' +
          'prompt 写清楚要什么：主体、场景、画风、构图；改图时写清改哪里、哪里不动。' +
          'images 写要改或要参考的图的引用，可以给几张，不写就是从零画。\n' +
          '真人照片可以换背景、调光、修旧，不改他们的脸、身体、衣着与动作，不拿来恶搞，不画成色情；有人这样要求就拒绝。\n' +
          '每次都要花钱：先想好再调，不为了挑一张好的连着画。失败时看 error：写着「可以再试」的过一会儿再试一次；' +
          '写着「可能已经收费」的不要自己再试，把情况告诉对方，由对方决定。',
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: '要画什么，或要怎么改' },
            images: {
              type: 'array',
              items: { type: 'string' },
              description: `要改或要参考的会话里的图（可选，最多 ${MAX_IMAGES} 张）：附件引用，即工具结果里的 ref 或历史里的 [图片 | ref:…]`,
            },
            size: {
              type: 'string',
              description:
                '宽x高，如 1536x1024（可选）。一般不写：改图时跟着原图的比例，从零画时由模型定；图像服务不收的尺寸会报错',
            },
          },
          required: ['prompt'],
          additionalProperties: false,
        },
      },
    },
    handler: async (args, callCtx) => {
      /** 图像服务应答了才有：这一次花了多少，日志里写 */
      let spent = '';
      try {
        const prompt = String(args.prompt ?? '').trim();
        if (!prompt) return JSON.stringify({ error: 'prompt 为空' });
        const signal = callCtx.signal ? AbortSignal.any([callCtx.signal, activation]) : activation;
        const sources = await readImages(args.images as string[] | undefined, callCtx, imageServices);
        const images = await prepareImages(sources, proc, storage, signal);

        const request = {
          prompt: images.length > 0 ? `${prompt}\n\n${REAL_PEOPLE}` : prompt,
          images,
          size: args.size as string | undefined,
        };
        const startedAt = Date.now();
        const reply = await requestImage(request, cfg, network, signal);
        const { usage } = reply;
        spent = `${images.length > 0 ? `改图（给了 ${images.length} 张）` : '从零画'}，${
          usage ? `输入 ${usage.promptTokens}、输出 ${usage.completionTokens} token` : '图像服务没报用量'
        }`;
        if (usage) {
          void events.use.emit('llm:usage', {
            provider: id,
            model: cfg.model,
            sessionId: callCtx.sessionId,
            purpose: '生成图片',
            startedAt,
            inputTokens: usage.promptTokens,
            outputTokens: usage.completionTokens,
          });
        }

        try {
          const bytes = await imageBytes(reply, network, signal);
          const size = completeImageSize(bytes);
          if (!size) throw new Error('图像服务交回的不是一张完整的图');
          const ref = await attachments.use.write(callCtx.sessionId, { kind: 'image', bytes }, { from: NAME });
          logger.info(`generate_image 画好了：${spent} → ${ref}`);
          return JSON.stringify({
            ref,
            ...size,
            message: '已画好并落盘。用 send_attachment({ kind: "image", ref }) 发送到聊天。',
          });
        } catch (err) {
          throw new Error(`${(err as Error).message}，${MAYBE_CHARGED}`, { cause: err });
        }
      } catch (err) {
        const { message } = err as Error;
        logger.warn(`generate_image 没成${spent && `（${spent}）`}：${message}`);
        return JSON.stringify({ error: message });
      }
    },
  });
}
