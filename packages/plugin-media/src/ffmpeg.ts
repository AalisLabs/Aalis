// ============================================================
// ffmpeg.ts — 视频/动图帧提取工具
//
// 通过 api-process + api-storage 委托子进程与临时目录。
// 业务调用方仍以纯函数形式使用，运行时通过 setMediaRuntime() 注入实现。
// ============================================================

import { Buffer } from 'node:buffer';
import { describeError } from '@aalis/api-llm';
import { inlineBase64 } from '@aalis/api-media';
import { isStorageUri, isWebUrl, withoutLocations } from '@aalis/api-storage';
import { toSource } from '@aalis/schema-i18n';
import { detectMediaFormat, FILE_HEAD_BYTES, isAnimatedImage, type MediaFormatName } from '@aalis/util-file-signature';
import { getMediaRuntime } from './runtime.js';
import { safeFetchBuffer } from './safe-fetch.js';

/** 要抽帧的媒体：视频容器，或多帧的 GIF、APNG 与动态 WebP；单帧的 GIF 与别的图片按静图。扩展名与写着的类型都不看 */
export function needsFrames(bytes: Uint8Array): boolean {
  return detectMediaFormat(bytes.subarray(0, FILE_HEAD_BYTES))?.kind === 'video' || isAnimatedImage(bytes);
}

/** 读到的字节写成内联数据；不给类型时按文件头认，认不出的写 application/octet-stream */
export function dataUrl(bytes: Uint8Array, mime?: string): string {
  mime ??= detectMediaFormat(bytes.subarray(0, FILE_HEAD_BYTES))?.mime ?? 'application/octet-stream';
  return `data:${mime};base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')}`;
}

/** 静图只按文件头确定类型，按读到的字节转成 data URL；不是图片的抛出。 */
export function staticImageSource(
  bytes: Uint8Array,
  validate?: (bytes: Uint8Array, format: MediaFormatName) => void,
): string {
  const format = detectMediaFormat(bytes.subarray(0, FILE_HEAD_BYTES));
  if (format?.kind !== 'image') throw new Error('目标不是图片（文件内容不是受支持的图片格式）');
  validate?.(bytes, format.format);
  return dataUrl(bytes, format.mime);
}

/**
 * 来源的字节没取到：what 是取的什么，data 是来源，cause 是底下的错。这句话进日志，也写进给她看的正文、群里她可能照着说：不写签名与
 * 本机的目录（见 withoutLocations），网址只写主机名，原因里已经有它的不重复；系统报错末尾的那个文件去掉；折成一行、去掉句号，好接进
 * 别的句子
 */
export class SourceUnread extends Error {
  constructor(what: string, data: string, cause: unknown) {
    const reason = toSource(withoutLocations(describeError(cause), data))
      .replace(/\s+/g, ' ')
      .replace(/, \w+ '.*'/, '')
      .replace(/。$/, '');
    // 不是网址的没有主机名，是空串，同样不写
    const host = URL.parse(data)?.hostname ?? '';
    super(`${what}没取到${reason.includes(host) ? '' : `（${host}）`}：${reason}`);
  }
}

/**
 * 来源的字节：内联数据解码，文件、网址与存储地址分别由对应服务读，已读到的字节原样交回。没取到时抛 {@link SourceUnread}（what 是
 * 取的什么），中止时抛中止原因
 */
export async function readSourceBytes(
  data: string | Uint8Array,
  what: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (typeof data !== 'string') return data;
  try {
    const payload = inlineBase64(data);
    if (payload) return Buffer.from(payload, 'base64');
    if (data.startsWith('file://')) return await getMediaRuntime().proc.readExternalFile(data);
    if (isWebUrl(data)) return await safeFetchBuffer(data, signal);
    if (isStorageUri(data)) return (await getMediaRuntime().storage.readFile(data)) as Uint8Array;
    throw new Error('来源不是能读的地址或内联数据');
  } catch (err) {
    signal?.throwIfAborted();
    throw new SourceUnread(what, data, err);
  }
}

export function selectFrameIndices(totalFrames: number, maxFrames: number): number[] {
  if (totalFrames <= maxFrames) return Array.from({ length: totalFrames }, (_, i) => i);
  if (maxFrames === 1) return [0];
  const indices: number[] = [0];
  const innerCount = maxFrames - 2;
  for (let i = 1; i <= innerCount; i++) {
    indices.push(Math.round((i * (totalFrames - 1)) / (maxFrames - 1)));
  }
  indices.push(totalFrames - 1);
  return indices;
}

export async function getFrameCount(filePath: string, signal: AbortSignal): Promise<number> {
  const { proc } = getMediaRuntime();
  try {
    const r = await proc.execFile(
      'ffprobe',
      [
        '-v',
        'error',
        '-count_frames',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=nb_read_frames',
        '-of',
        'csv=p=0',
        filePath,
      ],
      { timeout: 30000, signal },
    );
    const n = Number.parseInt(r.stdout.trim(), 10);
    return Number.isNaN(n) ? 0 : n;
  } catch {
    // 中止不是数不出帧：抛中止原因，调用方停下，不按抽不出帧退回整图
    signal.throwIfAborted();
    return 0;
  }
}

/** 提取指定帧为 PNG，返回 data URI 数组。 */
export async function extractFrames(filePath: string, frameIndices: number[], signal: AbortSignal): Promise<string[]> {
  const { proc, storage } = getMediaRuntime();
  const tmp = await proc.makeTempDir('media-frames');
  try {
    // 选出的帧重新按每秒 25 帧排时刻，写出时一帧正好一张：按原来的时刻写，隔开的地方会补上重复的帧。不用叫它别补的参数：`-vsync`
    // 在 FFmpeg 9.0 里删掉了，`-fps_mode` 到 5.1 才有
    const picked = `select='${frameIndices.map(i => `eq(n\\,${i})`).join('+')}',settb=1/25,setpts=N`;
    await proc.execFile(
      'ffmpeg',
      ['-i', filePath, '-vf', picked, '-r', '25', '-f', 'image2', '-y', `${tmp.path}/frame_%04d.png`],
      { timeout: 60000, signal },
    );
    const results: string[] = [];
    for (let i = 1; i <= frameIndices.length; i++) {
      const name = `frame_${String(i).padStart(4, '0')}.png`;
      try {
        const buf = await storage.readFile(`${tmp.uri}/${name}`);
        results.push(`data:image/png;base64,${Buffer.from(buf as Uint8Array).toString('base64')}`);
      } catch {
        // 该帧可能不存在
      }
    }
    return results;
  } finally {
    await tmp.cleanup();
  }
}

async function convertAudio(filePath: string, signal: AbortSignal, format: 'mp3' | 'wav'): Promise<string | null> {
  const { proc, storage } = getMediaRuntime();
  const mp3 = format === 'mp3';
  const tmp = await proc.makeTempDir(mp3 ? 'media-audio' : 'media-wav');
  try {
    const name = `audio.${format}`;
    const rate = ['-ar', '16000'];
    const codec = mp3 ? ['libmp3lame', '-ab', '64k', ...rate] : ['pcm_s16le', ...rate, '-ac', '1'];
    const args = ['-i', filePath, '-vn', '-acodec', ...codec, '-y', `${tmp.path}/${name}`];
    await proc.execFile('ffmpeg', args, { timeout: mp3 ? 120000 : 60000, signal });
    const buf = (await storage.readFile(`${tmp.uri}/${name}`)) as Uint8Array;
    if (buf.byteLength < 256) return null;
    return Buffer.from(buf).toString('base64');
  } catch {
    signal.throwIfAborted();
    return null;
  } finally {
    await tmp.cleanup();
  }
}

/** 抽取视频音轨为 MP3 data URI。失败或无音轨时返回 null，中止时抛中止原因。 */
export async function extractAudioTrack(filePath: string, signal: AbortSignal): Promise<string | null> {
  const audio = await convertAudio(filePath, signal, 'mp3');
  return audio && `data:audio/mpeg;base64,${audio}`;
}

/** 视频里有没有音轨；查不出的按有算 */
export async function hasAudioTrack(filePath: string, signal: AbortSignal): Promise<boolean> {
  const args = ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', filePath];
  try {
    const { stdout } = await getMediaRuntime().proc.execFile('ffprobe', args, { timeout: 30000, signal });
    return stdout.trim() !== '';
  } catch {
    return true;
  }
}

/** 转成 16 kHz 单声道无损 WAV，返回纯 base64。失败时返回 null，中止时抛中止原因。 */
export function transcodeAudioToWav(filePath: string, signal: AbortSignal): Promise<string | null> {
  return convertAudio(filePath, signal, 'wav');
}

/**
 * 已读到的字节写到临时文件，交给 ffprobe 与 ffmpeg，返回本地路径、存储地址与清理函数；写不出返回 null。文件一律叫
 * source.bin：ffmpeg 按内容探测格式，扩展名不参与。存储地址一并交回：下游（materializeAttachment → audioToBase64）按它
 * 判是否落入 storage 根，丢掉它会让音频退回 readExternalFile 直读本地路径、绕开 storage
 */
export async function materializeBytes(
  bytes: Uint8Array,
): Promise<{ path: string; uri: string; cleanup: () => Promise<void> } | null> {
  let tmp: { path: string; uri: string; cleanup: () => Promise<void> } | undefined;
  try {
    const { proc, storage } = getMediaRuntime();
    tmp = await proc.makeTempDir('media-src');
    const uri = `${tmp.uri}/source.bin`;
    await storage.writeFile(uri, Buffer.from(bytes));
    return { path: `${tmp.path}/source.bin`, uri, cleanup: tmp.cleanup };
  } catch {
    await tmp?.cleanup();
    return null;
  }
}

/**
 * file:// 和存储地址直接返回本地路径，内联数据、网址内容与已读到的字节写到临时文件。没取到时抛 {@link SourceUnread}（what 是取的
 * 什么），下载中止时抛中止原因
 */
export async function materializeAttachment(
  data: string | Uint8Array,
  what: string,
  signal?: AbortSignal,
): Promise<{ path: string; uri?: string; cleanup: () => Promise<void> }> {
  if (typeof data === 'string' && data.startsWith('file://')) {
    return { path: data.slice('file://'.length), cleanup: async () => {} };
  }
  if (typeof data === 'string' && isStorageUri(data)) {
    try {
      const path = await getMediaRuntime().storage.resolveLocalPath(data, 'read');
      return { path, uri: data, cleanup: async () => {} };
    } catch (err) {
      throw new SourceUnread(what, data, err);
    }
  }
  const local = await materializeBytes(await readSourceBytes(data, what, signal));
  if (!local) throw new Error(`${what}写不进临时文件`);
  return local;
}
