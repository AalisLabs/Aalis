// ============================================================
// @aalis/plugin-asr-whisper-cpp — 本地 whisper.cpp 转写后端
//
// 调用 whisper-cli 二进制（whisper.cpp 提供）。需要：
//   - 安装 whisper.cpp（brew install whisper-cpp）
//   - 下载模型文件（如 ggml-base.bin）
//
// 输入音频经 ffmpeg 转 16kHz 单声道 WAV 后交给 whisper-cli。
// ============================================================

import { Buffer } from 'node:buffer';
import { type ASRService, asr, type TranscribeInput, type TranscribeResult } from '@aalis/api-asr';
import { type Network, network, readCapped } from '@aalis/api-network';
import type { ProcessService, TempDirHandle } from '@aalis/api-process';
import { processService } from '@aalis/api-process';
import type { StorageService } from '@aalis/api-storage';
import { isStorageUri, isWebUrl, storage as storageService, withoutLocations } from '@aalis/api-storage';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { config, definePlugin, lifecycle, logger, provide } from '@aalis/core';
import { type ConfigOf, defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, textOf, toSource } from '@aalis/schema-i18n';
import { t } from './texts.js';

const configSchema = defineConfig({
  binaryPath: {
    type: 'string',
    label: t('binaryPathLabel'),
    description: t('binaryPathDescription'),
    default: 'whisper-cli',
    // 必填加默认值：留空时用默认的命令名，不会拿空串去执行
    required: true,
    format: 'executable',
    onInvalid: 'error',
  },
  modelPath: {
    type: 'string',
    label: t('modelPathLabel'),
    description: t('modelPathDescription'),
    required: true,
    format: 'absolute-path',
    onInvalid: 'error',
  },
  language: { type: 'string', label: t('languageLabel'), default: 'auto', onInvalid: 'error' },
  threads: { type: 'number', label: t('threadsLabel'), default: 4, onInvalid: 'error' },
  timeoutMs: {
    type: 'number',
    label: t('timeoutMsLabel'),
    default: 600000,
    onInvalid: 'error',
    description: t('timeoutMsDescription'),
  },
});
type Cfg = ConfigOf<typeof configSchema>;

/**
 * 在 asr 服务里的优先级：只作第一方提供者之间的默认先后（本地转写在云端接口的 50 之前）。选哪个由 media 的 `audio.prefer`
 * 决定，服务偏好只在优先级相同时决胜
 */
const PRIORITY = 80;

/** 远程音频下载与 plugin-media 同口径：20 MiB 上限，连接加读完响应体共 15 秒。 */
const DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15_000;

/**
 * 下载远程音频。fetchUntrusted 只按出口策略判目标与每一跳，不带这次下载的超时也不限体积；入站语音 URL 由外部平台给出，
 * 对端不应答会让整轮语音回合一直阻塞，超大响应会整个读进内存。超时信号覆盖连接与读取响应体，调用方中止时同样停下；
 * 体积按流式累计判定——不用 arrayBuffer()，无 Content-Length 的响应要全部读完才看得到大小。
 */
async function downloadAudio(network: Network, url: string, signal: AbortSignal): Promise<Buffer> {
  const resp = await network.fetchUntrusted(url, {
    signal: AbortSignal.any([AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), signal]),
  });
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`下载失败 ${resp.status}`);
  }
  const declared = Number(resp.headers.get('content-length'));
  if (declared > DOWNLOAD_MAX_BYTES) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`音频过大 (${declared} > ${DOWNLOAD_MAX_BYTES})`);
  }
  if (!resp.body) throw new Error('下载失败：上游无响应体');
  const bytes = await readCapped(resp, DOWNLOAD_MAX_BYTES);
  if (!bytes) throw new Error(`音频过大 (流式累计 > ${DOWNLOAD_MAX_BYTES})`);
  return bytes;
}

/**
 * 把附件 data 解析为本地可读路径。解码或下载到的音频写进这次转写的临时目录 work：一律叫 audio.bin，转码时 ffmpeg 按内容探测
 * 格式，扩展名不参与。与 plugin-media 的规范实现 ffmpeg.ts:materializeAttachment 对齐：base64 data URL、file://、
 * http(s)、storage URI（scheme:/）都支持。网址的下载随 signal 停下
 */
async function materializeAudio(
  work: TempDirHandle,
  storage: StorageService,
  network: Network,
  data: string,
  signal: AbortSignal,
): Promise<string> {
  const written = async (bytes: Buffer) => {
    await storage.writeFile(`${work.uri}/audio.bin`, bytes);
    return `${work.path}/audio.bin`;
  };
  // base64 data URL（必须带 ;base64,，借此与 storage URI `data:/...` 区分）
  const dataUri = data.match(/^data:[^;]+;base64,(.+)$/);
  if (dataUri) return written(Buffer.from(dataUri[1], 'base64'));
  if (data.startsWith('file://')) return data.slice('file://'.length);
  if (isWebUrl(data)) return written(await downloadAudio(network, data, signal));
  // storage URI（scheme:/...）解析到本地路径
  if (isStorageUri(data)) {
    const local = await storage.resolveLocalPath?.(data, 'read');
    if (local) return local;
  }
  throw new Error(`不支持的附件来源：${data.slice(0, 32)}`);
}

/**
 * 从此刻起计时，交回判定「到时限了没有」的函数（ms 不是正数的不限）。进程服务交回的结果不写子进程是不是因为超时被停的，在起子进程之前
 * 用同样的时长另计一份
 */
function deadline(ms: number): () => boolean {
  const limit = ms > 0 ? AbortSignal.timeout(Math.trunc(ms)) : undefined;
  return () => limit?.aborted === true;
}

/**
 * 子进程为什么没成：它最后说的 200 字，什么都没说的（如被信号停掉）写进程服务的报错。这句话进日志，也回给模型：文件只写名字，不写
 * 在本机哪个目录，paths 是交给它的各个路径与临时目录。先去掉目录再截，截在路径中间的认不出是绝对路径
 */
const lastWords = (err: Error & { result?: { stderr: string } }, ...paths: string[]) =>
  toSource(withoutLocations(err.result?.stderr.trim() || err.message, ...paths)).slice(-200);

/** 用 ffmpeg 把任意音频转成 whisper 需要的 16kHz mono wav，写进 work，交回它的路径。中止时抛中止原因，不按转码失败报 */
async function toWav16k(
  proc: ProcessService,
  input: string,
  work: TempDirHandle,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  const timedOut = deadline(timeoutMs);
  const wav = `${work.path}/audio.16k.wav`;
  await proc
    // 必须给超时：process-local 的 spawn 只在 opts.timeout>0 时才武装 killTree，
    // 否则子进程不退就永不 settle——调用方不中止时整轮 agent 一直阻塞。中止信号另交给它，中止时按进程组停掉
    .execFile('ffmpeg', ['-y', '-i', input, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav], {
      timeout: timeoutMs,
      signal,
    })
    .catch(err => {
      signal.throwIfAborted();
      if (timedOut()) throw new TextError(t('convertTimedOut', { seconds: timeoutMs / 1000 }));
      throw new Error(`ffmpeg 转码失败：${lastWords(err, input, work.path)}`);
    });
  return wav;
}

const uses = { logger, config, lifecycle, provide, network, proc: processService, storage: storageService };

export default definePlugin({
  name: '@aalis/plugin-asr-whisper-cpp',
  displayName: t('displayName'),
  subsystem: 'media',
  configSchema,
  reusable: true,
  uses,
  apply(caps) {
    const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
    const proc = caps.proc.use;
    const storage = caps.storage.use;

    caps.provide.use(asr, buildAsrService(cfg, proc, storage, caps.network.use, caps.lifecycle.use.signal), {
      priority: PRIORITY,
    });
    caps.logger.use.info(`Whisper.cpp ASR 已注册 (model=${cfg.modelPath})`);
  },
});

/**
 * network 按本插件实例的出口取网址形式的音频（fetchUntrusted）。activation 是本插件这次激活的中止信号：调用方没中止、
 * 本插件停用或重启时，下载、转码与识别同样停下
 */
function buildAsrService(
  cfg: Cfg,
  proc: ProcessService,
  storage: StorageService,
  network: Network,
  activation: AbortSignal,
): ASRService {
  return {
    model: cfg.modelPath,
    async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
      const signal = input.signal ? AbortSignal.any([input.signal, activation]) : activation;
      const { data } = input.attachment;
      /** 音频没备好的原因同样进日志、回给模型，不写在本机哪个目录 */
      const unready = (err: unknown): never => {
        signal.throwIfAborted();
        const reason = withoutLocations(textOf(err), data);
        throw typeof reason === 'string' ? new Error(reason) : new TextError(reason);
      };
      // 解码与下载到的音频、ffmpeg 与 whisper-cli 的产物都落在这一个临时目录，不污染输入所在的数据目录，成没成都一起清
      const work = await proc.makeTempDir('whisper').catch(unready);
      try {
        const source = await materializeAudio(work, storage, network, data, signal).catch(unready);
        // 转码给一半预算，识别拿完整预算：两段子进程都卡住时上界是 1.5 × timeoutMs（远程下载另有 15 秒上限）
        const wavLocal = await toWav16k(proc, source, work, Math.max(0, Math.floor(cfg.timeoutMs / 2)), signal);
        const lang = input.language ?? cfg.language;
        const args = [
          '-m',
          cfg.modelPath,
          '-f',
          wavLocal,
          '-l',
          lang,
          '-t',
          String(cfg.threads),
          '-nt', // no timestamps in stdout
          '--output-txt',
        ];
        const timedOut = deadline(cfg.timeoutMs);
        const r = await proc.execFile(cfg.binaryPath, args, { timeout: cfg.timeoutMs, signal }).catch(err => {
          // 中止不是识别失败：抛中止原因
          signal.throwIfAborted();
          if (timedOut()) throw new TextError(t('transcribeTimedOut', { seconds: cfg.timeoutMs / 1000 }));
          throw new Error(`whisper-cli 失败：${lastWords(err, cfg.binaryPath, cfg.modelPath, work.path)}`);
        });
        // whisper-cli 在 wav 旁生成 <wav>.txt（即 work 目录内）；读不到时回退 stdout
        let text = '';
        try {
          const raw = await storage.readFile(`${work.uri}/audio.16k.wav.txt`, 'utf-8');
          text = String(raw).trim();
        } catch {
          text = r.stdout.replace(/\[[^\]]+\]/g, '').trim();
        }
        return { text };
      } finally {
        await work.cleanup();
      }
    },
  };
}
