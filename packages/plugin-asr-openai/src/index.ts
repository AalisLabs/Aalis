// ============================================================
// @aalis/plugin-asr-openai — OpenAI Whisper API 转写后端
//
// 以 asr 服务 provider 注册，调用 OpenAI 兼容 /audio/transcriptions。
// 兼容 OpenAI、Groq、本地 ollama-asr 网关等所有 OpenAI 风格协议。
// ============================================================

import { Buffer } from 'node:buffer';
import { type ASRService, asr, inlineAudio, type TranscribeInput, type TranscribeResult } from '@aalis/api-asr';
import { type Network, network } from '@aalis/api-network';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { config, definePlugin, lifecycle, logger, provide } from '@aalis/core';
import { type ConfigOf, defineConfig, parseConfig } from '@aalis/schema-config';
import { detectMediaFormat, FILE_HEAD_BYTES, type MediaFormatName } from '@aalis/util-file-signature';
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
  model: { type: 'string', label: t('modelLabel'), default: 'whisper-1' },
  timeoutMs: {
    type: 'number',
    label: t('timeoutMsLabel'),
    default: 600000,
    min: 1000,
    description: t('timeoutMsDescription'),
  },
});
type Cfg = ConfigOf<typeof configSchema>;

/**
 * 在 asr 服务里的优先级：只作第一方提供者之间的默认先后（本地的 whisper.cpp 为 80，在前）。选哪个由 media 的 `audio.prefer`
 * 决定，服务偏好只在优先级相同时决胜
 */
const PRIORITY = 50;

/**
 * Whisper 接口接受的音频格式（文件头判定的格式名）。接口按上传文件名的后缀认格式，后缀取判定出的格式，不按 data URL
 * 里写的类型猜；别的格式（AMR、SILK 等）接口一律判 400，插件不转码，当即报错。
 */
const WHISPER_FORMATS: ReadonlySet<MediaFormatName> = new Set(['MP3', 'WAV', 'OGG', 'FLAC', 'M4A', 'MP4', 'WebM']);

/** 上传给接口的文件：文件名 `audio.<判定出的扩展名>`，类型取判定结果；接口不接受的格式报错 */
function uploadOf(input: TranscribeInput): { blob: Blob; filename: string } {
  const bytes = Buffer.from(inlineAudio(input.attachment), 'base64');
  const format = detectMediaFormat(bytes.subarray(0, FILE_HEAD_BYTES));
  if (!format || !WHISPER_FORMATS.has(format.format)) {
    throw new Error(format ? `Whisper 接口不接受 ${format.format} 音频` : 'Whisper 接口不接受认不出格式的音频');
  }
  return { blob: new Blob([bytes], { type: format.mime }), filename: `audio.${format.ext}` };
}

const uses = { logger, config, lifecycle, provide, network };

export default definePlugin({
  name: '@aalis/plugin-asr-openai',
  displayName: 'OpenAI Whisper ASR',
  subsystem: 'media',
  configSchema,
  reusable: true,
  uses,
  apply(caps) {
    const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);

    caps.provide.use(asr, buildAsrService(cfg, caps.network.use, caps.lifecycle.use.signal), { priority: PRIORITY });
    caps.logger.use.info(`OpenAI Whisper ASR 已注册 (model=${cfg.model})`);
  },
});

/** activation 是本插件这次激活的中止信号：调用方没中止、本插件停用或重启时，转写请求同样停下 */
function buildAsrService(cfg: Cfg, network: Network, activation: AbortSignal): ASRService {
  return {
    model: cfg.model,
    async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
      const { blob, filename } = uploadOf(input);
      const fd = new FormData();
      fd.append('file', blob, filename);
      fd.append('model', cfg.model);
      if (input.language) fd.append('language', input.language);
      fd.append('response_format', 'json');
      // 调用方与工具执行面都没有外层超时：不给超时的话，对端不应答时整轮语音回合一直阻塞
      const resp = await network.fetchFixed(`${cfg.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.apiKey}` },
        body: fd,
        signal: AbortSignal.any([
          AbortSignal.timeout(cfg.timeoutMs),
          activation,
          ...(input.signal ? [input.signal] : []),
        ]),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        // 上游可能回整页 HTML 错误页：报错只带前 200 个字
        throw new Error(`Whisper API 失败 ${resp.status}：${text.slice(0, 200)}`);
      }
      const data = (await resp.json()) as { text?: unknown } | null;
      // 有的网关把错误写在 200 的应答里。空串是没有人声，不在此列
      if (typeof data?.text !== 'string') {
        throw new Error(`Whisper API 的应答里没有 text：${JSON.stringify(data).slice(0, 200)}`);
      }
      return { text: data.text };
    },
  };
}
