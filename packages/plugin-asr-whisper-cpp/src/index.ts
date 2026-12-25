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
import { type ASRService, asr, inlineAudio, type TranscribeInput, type TranscribeResult } from '@aalis/api-asr';
import { type ProcessService, processService } from '@aalis/api-process';
import { type StorageService, storage as storageService, withoutLocations } from '@aalis/api-storage';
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

/**
 * 子进程为什么没成：它最后说的 200 字，什么都没说的（如被信号停掉）写进程服务的报错。这句话进日志，也回给模型：文件只写名字，不写
 * 在本机哪个目录，paths 是交给它的各个路径与临时目录。先去掉目录再截，截在路径中间的认不出是绝对路径
 */
const lastWords = (err: Error & { result?: { stderr: string } }, ...paths: string[]) =>
  toSource(withoutLocations(err.result?.stderr.trim() || err.message, ...paths)).slice(-200);

/** 临时文件读写不成的报错，同样进日志、回给模型：不写在本机哪个目录 */
function unlocated(err: unknown): Error {
  const reason = withoutLocations(textOf(err));
  return typeof reason === 'string' ? new Error(reason) : new TextError(reason);
}

const uses = { logger, config, lifecycle, provide, proc: processService, storage: storageService };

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

    caps.provide.use(asr, buildAsrService(cfg, proc, storage, caps.lifecycle.use.signal), { priority: PRIORITY });
    caps.logger.use.info(`Whisper.cpp ASR 已注册 (model=${cfg.modelPath})`);
  },
});

/** activation 是本插件这次激活的中止信号：调用方没中止、本插件停用或重启时，转码与识别同样停下 */
function buildAsrService(cfg: Cfg, proc: ProcessService, storage: StorageService, activation: AbortSignal): ASRService {
  return {
    model: cfg.modelPath,
    async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
      const audio = Buffer.from(inlineAudio(input.attachment), 'base64');
      const stop = input.signal ? AbortSignal.any([input.signal, activation]) : activation;
      /** 没成：中止的抛中止原因，别的抛 err */
      const fail = (err: Error): never => {
        stop.throwIfAborted();
        throw err;
      };
      /**
       * 跑一个子进程，最多 timeoutMs（不是正数的不限）。到时与中止一样由进程服务按进程组停掉：不给的话，卡死的子进程让调用一直不
       * 返回。没成时，到时限的写明改哪一项，别的写它最后说的话，里面不带 paths
       */
      const run = async (what: string, command: string, args: string[], ...paths: string[]) => {
        const limit = cfg.timeoutMs > 0 ? AbortSignal.timeout(Math.trunc(cfg.timeoutMs)) : undefined;
        try {
          return await proc.execFile(command, args, { signal: limit ? AbortSignal.any([stop, limit]) : stop });
        } catch (err) {
          if (limit?.aborted) return fail(new TextError(t('timedOut', { seconds: cfg.timeoutMs / 1000 })));
          return fail(new Error(`${what}失败：${lastWords(err as Error, ...paths)}`));
        }
      };
      // 解码出的音频、ffmpeg 与 whisper-cli 的产物都落在这一个临时目录，成没成都一起清
      const work = await proc.makeTempDir('whisper').catch(err => fail(unlocated(err)));
      try {
        // ffmpeg 按内容探测格式，扩展名不参与
        await storage.writeFile(`${work.uri}/audio.bin`, audio).catch(err => fail(unlocated(err)));
        const source = `${work.path}/audio.bin`;
        const wav = `${work.path}/audio.16k.wav`;
        const convert = ['-y', '-i', source, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav];
        await run('ffmpeg 转码', 'ffmpeg', convert, source, work.path);
        const args = [
          '-m',
          cfg.modelPath,
          '-f',
          wav,
          '-l',
          input.language ?? cfg.language,
          '-t',
          String(cfg.threads),
          '-nt', // no timestamps in stdout
          '--output-txt',
        ];
        const { stdout } = await run('whisper-cli ', cfg.binaryPath, args, cfg.binaryPath, cfg.modelPath, work.path);
        // whisper-cli 在 wav 旁生成 <wav>.txt；读不到时回退 stdout
        try {
          return { text: String(await storage.readFile(`${work.uri}/audio.16k.wav.txt`, 'utf-8')).trim() };
        } catch {
          return { text: stdout.replace(/\[[^\]]+\]/g, '').trim() };
        }
      } finally {
        await work.cleanup();
      }
    },
  };
}
