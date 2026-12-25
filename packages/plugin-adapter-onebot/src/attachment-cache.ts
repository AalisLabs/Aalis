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
import { describeError } from '@aalis/api-llm';
import { type AttachmentInput, inlineBase64 } from '@aalis/api-media';
import { type Network, readCapped } from '@aalis/api-network';
import type { ExecResult, ProcessService } from '@aalis/api-process';
import { isStorageUri, isWebUrl, type StorageService, withoutLocations } from '@aalis/api-storage';
import type { Logger } from '@aalis/core';
import { TextError, type TextRef, toSource } from '@aalis/schema-i18n';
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

/** 读成功响应的正文并限额：Content-Length 先报超过 maxBytes 的不读，没报的边读边计；超限时断开，返回 null */
export async function readBodyCapped(res: Response, maxBytes: number): Promise<Buffer<ArrayBuffer> | null> {
  const len = Number(res.headers.get('content-length'));
  if (len > maxBytes) {
    await res.body
      ?.getReader()
      .cancel()
      .catch(() => {});
    return null;
  }
  return (await readCapped(res, maxBytes)) ?? null;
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
    const res = await network.fetchUntrusted(source, { signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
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
 * 下载单个附件，必要时转码，经 store 落盘并返回存储地址。name 是可选的原文件名。取不到内容、格式不支持、超过 maxBytes、给了 size 而
 * 取到的字节数与它不同，或转码失败时返回 null。临时目录创建或清理失败、store 写入异常抛给调用方。两种的原因都经 failed 交出一次，里面
 * 不写签名与本机的目录（见 withoutLocations）。中止时抛中止原因，不经 failed。
 * - audio：先 ffmpeg → 16kHz mono WAV，再入库（用户期望转码后存储，方便后续 LLM 反复分析；同时避免下游每次重转码）。
 * - 其他 kind：原样落盘，扩展名由会话附件按内容判出。
 * downloading 是下载认的中止信号，缺省在 signal 之外另限 30 秒：收到的消息要等附件存下才交出，同一会话后到的都排在它后面。没有人在
 * 等的（按需取回，等多久由工具执行器管）只给 signal。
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
  downloading: AbortSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  size?: number,
): Promise<string | null> {
  const fail = (reason: TextRef) => {
    failed(reason);
    return null;
  };
  let buf: Buffer<ArrayBuffer> | null;
  try {
    buf =
      typeof source === 'string'
        ? await loadAttachmentBuffer(storage, proc, network, source, maxBytes, downloading)
        : source;
  } catch (err) {
    // 中止不是取不到：抛中止原因，调用方停下
    signal.throwIfAborted();
    return fail(t('attachmentNotFetched', { error: withoutLocations(describeError(err), String(source)) }));
  }
  if (!buf || buf.byteLength > maxBytes) return fail(t('attachmentTooLarge', { max: maxBytes }));
  const got = buf.byteLength;
  if (size !== undefined && got !== size) return fail(t('flashSizeMismatch', { got, size }));
  try {
    if (kind === 'audio') {
      // SILK（QQ 语音原生格式）ffmpeg 无解码器，转码必败——就地短路，省一次注定失败的
      // 子进程+临时目录。入站路径正常经 get_record 先转 mp3 不会走到这；走到这的是
      // get_record 失败或转发内语音。转发节点的语音只取段里的网址，没有网址只写「[语音]」。
      if (detectMediaFormat(buf.subarray(0, FILE_HEAD_BYTES))?.format === 'SILK') return fail(t('silkUnsupported'));
      buf = await transcodeAudioBufferToWav(proc, storage, buf, signal, fail);
      if (!buf) return null;
      if (buf.byteLength > maxBytes) return fail(t('attachmentTooLarge', { max: maxBytes }));
    }
    return await store({ kind, bytes: buf, name });
  } catch (err) {
    signal.throwIfAborted();
    const reason = t('attachmentNotSaved', { error: withoutLocations(describeError(err)) });
    failed(reason);
    throw new TextError(reason);
  }
}

const TRANSCODE_TIMEOUT_MS = 60_000;

/**
 * 用 ffmpeg 把任意可解码音频 Buffer 转为 16kHz mono PCM WAV。
 * 失败（典型：SILK，ffmpeg 不含 silk 解码器）时把原因交给 fail，返回 null；中止时由 process 服务停掉 ffmpeg，抛中止原因。
 * 输入的临时文件一律叫 in.bin：ffmpeg 按内容探测格式，扩展名不参与。
 */
async function transcodeAudioBufferToWav(
  proc: ProcessService,
  storage: StorageService,
  input: Buffer<ArrayBuffer>,
  signal: AbortSignal,
  fail: (reason: TextRef) => null,
): Promise<Buffer<ArrayBuffer> | null> {
  const tmp = await proc.makeTempDir('onebot-audio');
  let timeout: AbortSignal | undefined;
  try {
    const inUri = `${tmp.uri}/in.bin`;
    const outUri = `${tmp.uri}/out.wav`;
    const inPath = `${tmp.path}/in.bin`;
    const outPath = `${tmp.path}/out.wav`;
    await storage.writeFile(inUri, input);
    // 进程服务不说子进程是不是因为超时被停的：用同样的时长另计一份
    timeout = AbortSignal.timeout(TRANSCODE_TIMEOUT_MS);
    await proc.execFile(
      'ffmpeg',
      ['-i', inPath, '-vn', '-acodec', 'pcm_s16le', '-ar', '16000', '-ac', '1', '-y', outPath],
      { timeout: TRANSCODE_TIMEOUT_MS, signal },
    );
    const raw = (await storage.readFile(outUri)) as Uint8Array;
    const out = Buffer.from(raw);
    if (out.byteLength < 256) throw new Error('转出来的音频是空的');
    return out;
  } catch (err) {
    // 中止不是转不了：抛中止原因，不按转码失败告警
    signal.throwIfAborted();
    if (timeout?.aborted) return fail(t('audioTranscodeTimedOut', { seconds: TRANSCODE_TIMEOUT_MS / 1000 }));
    // ffmpeg 最后说的 200 字，没有的（起不来、临时文件写不进盘）写报错。先去掉目录再截，截在路径中间的认不出是绝对路径
    const said = (err as { result?: ExecResult }).result?.stderr.trim() || describeError(err);
    return fail(t('audioTranscodeFailed', { error: toSource(withoutLocations(said, tmp.path)).slice(-200) }));
  } finally {
    await tmp.cleanup();
  }
}
