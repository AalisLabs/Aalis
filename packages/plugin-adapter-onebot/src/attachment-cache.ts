// ============================================================
// attachment-cache.ts — 统一附件落盘（storage URI 版）
//
// 入站/出站的 image / audio / video / file 统一存成会话附件（@aalis/api-media 的 sessionAttachments：
//   attachments:/{会话目录}/{原文件名}.{内容哈希}.{扩展名}）
//
// 设计要点：
// - cacheOneAttachment 负责下载与音频的 ffmpeg 转码，存这一步交给调用方给的 store（收到的消息的附件，连同它与它引用的
//   消息里合并转发的媒体，经会话附件服务的 receive 存；发出的附件经它的 write 存）；get_record 由调用方负责
// - 下载与转码接调用方给的中止信号（本插件这次激活的）：停用、停机时随之停下，不等各自的时限
// - 单文件 size cap 由调用方传入；取不到、超过它与转不了码的不存，原因经调用方给的 failed 交出
// - 文件名带内容哈希，同名同内容的自然去重（会话附件的命名约定）
// - 返回落盘的存储地址，写进附件引用
// - loadAttachmentBuffer 各分支的来源写在分支上；入站消息段的来源解析时已滤过（见 api-platform 的 segmentSource）
// ============================================================

import { Buffer } from 'node:buffer';
import { type AttachmentInput, inlineBase64 } from '@aalis/api-media';
import type { Network } from '@aalis/api-network';
import type { ProcessService } from '@aalis/api-process';
import { isStorageUri, isWebUrl, type StorageService } from '@aalis/api-storage';
import type { Logger } from '@aalis/core';
import { type TextRef, textOf, toSource } from '@aalis/schema-i18n';
import { detectMediaFormat, FILE_HEAD_BYTES } from '@aalis/util-file-signature';
import { t } from './texts.js';
import { ATTACHMENT_LABELS } from './types.js';

/** 存一份附件进会话附件、交回它的存储地址 */
export type StoreAttachment = (file: AttachmentInput) => Promise<string>;

/** 自动保存收到的附件时的 failed：没存下的记一条 warn，写明种类与原因 */
export const warnNotStored =
  (logger: Pick<Logger, 'warn'>, kind: AttachmentInput['kind']) =>
  (reason: TextRef): void =>
    logger.warn(`OneBot 收到的${ATTACHMENT_LABELS[kind]}没有存下: ${toSource(reason)}`);

/**
 * 流式读取成功响应的响应体并限额：Content-Length 头超限即拒；流式累计超 maxBytes 即 abort 返回 null。
 * 避免无 Content-Length 时全量缓冲耗尽内存（体积上限留在下载消费方，网络服务只判目标）。
 */
export async function readBodyCapped(res: Response, maxBytes: number): Promise<Buffer<ArrayBuffer> | null> {
  const len = Number(res.headers.get('content-length'));
  if (len > maxBytes) {
    await res.body?.getReader().cancel();
    return null;
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** 从 URL / data: URI / file:// / storage URI 取到 Buffer。量得出超过 maxBytes 的不读，返回 null；取不到时抛错。 */
async function loadAttachmentBuffer(
  storage: StorageService,
  proc: ProcessService,
  network: Pick<Network, 'fetchUntrusted'>,
  source: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer<ArrayBuffer> | null> {
  // 存储地址只来自出站附件（本机插件发出的，如 send_attachment）。storage URI 优先：data:/ 也是 storage
  // （根名 data），不能被下面的 data: 分支误当 data-URI。
  if (isStorageUri(source)) {
    // 读前先量：http 分支有 readBodyCapped 限额，这条此前整份读进内存再在落盘前
    // 判超限——白白承受一次内存峰值，大文件足以压垮进程。
    const st = await storage.stat(source);
    if (st.size > maxBytes) return null;
    const raw = (await storage.readFile(source)) as Uint8Array;
    return Buffer.from(raw);
  }
  if (/^data:/i.test(source)) {
    const payload = inlineBase64(source);
    if (!payload) throw new Error('invalid data URI');
    return Buffer.from(payload, 'base64');
  }
  // 通过网络服务按不可信网址下载
  if (isWebUrl(source)) {
    const res = await network.fetchUntrusted(source, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    return await readBodyCapped(res, maxBytes);
  }
  // file:// 或绝对路径：get_record 交回的本机路径（适配器自己发起的请求的应答）与插件代码直接发出的出站附件。走
  // process.readExternalFile，不直接依赖 node:fs：这些路径可能不在任何 storage root 下（典型：NapCat 容器挂载的 /tmp），
  // 读外部任意路径是 process 能力，不污染 storage 沙箱语义
  const raw = await proc.readExternalFile(source, maxBytes);
  return Buffer.from(raw);
}

/**
 * 下载单个附件，必要时转码，经 store 落盘并返回存储地址。name 是可选的原文件名。取不到内容、格式不支持、超过 maxBytes 或转码
 * 失败时返回 null，原因经 failed 交出一次。中止、临时目录创建或清理失败、store 写入异常向调用方传播。
 * - audio：先 ffmpeg → 16kHz mono WAV，再入库（用户期望转码后存储，方便后续 LLM 反复分析；同时避免下游每次重转码）。
 * - 其他 kind：原样落盘，扩展名由会话附件按内容判出。
 */
export async function cacheOneAttachment(
  storage: StorageService,
  proc: ProcessService,
  network: Pick<Network, 'fetchUntrusted'>,
  kind: AttachmentInput['kind'],
  source: string | Buffer<ArrayBuffer>,
  name: string | undefined,
  store: StoreAttachment,
  maxBytes: number,
  signal: AbortSignal,
  failed: (reason: TextRef) => void,
): Promise<string | null> {
  const fail = (reason: TextRef) => {
    failed(reason);
    return null;
  };
  let buf: Buffer<ArrayBuffer> | null;
  try {
    buf =
      typeof source === 'string'
        ? await loadAttachmentBuffer(storage, proc, network, source, maxBytes, signal)
        : source;
  } catch (err) {
    // 中止不是取不到：抛中止原因，调用方停下
    signal.throwIfAborted();
    return fail(t('attachmentNotFetched', { error: textOf(err) }));
  }
  if (!buf || buf.byteLength > maxBytes) return fail(t('attachmentTooLarge', { max: maxBytes }));
  if (kind === 'audio') {
    // SILK（QQ 语音原生格式）ffmpeg 无解码器，转码必败——就地短路，省一次注定失败的
    // 子进程+临时目录。入站路径正常经 get_record 先转 mp3 不会走到这；走到这的是
    // get_record 失败或转发内语音。转发节点的语音只取段里的网址，没有网址只写「[语音]」。
    if (detectMediaFormat(buf.subarray(0, FILE_HEAD_BYTES))?.format === 'SILK') return fail(t('silkUnsupported'));
    const wav = await transcodeAudioBufferToWav(proc, storage, buf, signal);
    if (!wav) return fail(t('audioTranscodeFailed'));
    if (wav.byteLength > maxBytes) return fail(t('attachmentTooLarge', { max: maxBytes }));
    return store({ kind: 'audio', bytes: wav, name });
  }
  return store({ kind, bytes: buf, name });
}

/**
 * 用 ffmpeg 把任意可解码音频 Buffer 转为 16kHz mono PCM WAV。
 * 失败（典型：SILK，ffmpeg 不含 silk 解码器）返回 null；中止时由 process 服务停掉 ffmpeg，抛中止原因。
 * 输入的临时文件一律叫 in.bin：ffmpeg 按内容探测格式，扩展名不参与。
 */
async function transcodeAudioBufferToWav(
  proc: ProcessService,
  storage: StorageService,
  input: Buffer<ArrayBuffer>,
  signal: AbortSignal,
): Promise<Buffer<ArrayBuffer> | null> {
  const tmp = await proc.makeTempDir('onebot-audio');
  try {
    const inUri = `${tmp.uri}/in.bin`;
    const outUri = `${tmp.uri}/out.wav`;
    const inPath = `${tmp.path}/in.bin`;
    const outPath = `${tmp.path}/out.wav`;
    await storage.writeFile(inUri, input);
    await proc.execFile(
      'ffmpeg',
      ['-i', inPath, '-vn', '-acodec', 'pcm_s16le', '-ar', '16000', '-ac', '1', '-y', outPath],
      { timeout: 60000, signal },
    );
    const raw = (await storage.readFile(outUri)) as Uint8Array;
    const out = Buffer.from(raw);
    return out.byteLength >= 256 ? out : null;
  } catch {
    // 中止不是转不了：抛中止原因，不按转码失败告警
    signal.throwIfAborted();
    return null;
  } finally {
    await tmp.cleanup();
  }
}
