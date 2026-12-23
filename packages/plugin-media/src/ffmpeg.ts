// ============================================================
// ffmpeg.ts — 视频/动图帧提取工具
//
// 通过 api-process + api-storage 委托子进程与临时目录。
// 业务调用方仍以纯函数形式使用，运行时通过 setMediaRuntime() 注入实现。
// ============================================================

import { Buffer } from 'node:buffer';
import { inlineBase64 } from '@aalis/api-media';
import { isStorageUri, isWebUrl } from '@aalis/api-storage';
import { detectMediaFormat, FILE_HEAD_BYTES, isAnimatedImage, type MediaFormatName } from '@aalis/util-file-signature';
import { getMediaRuntime } from './runtime.js';
import { DownloadTooLarge, safeFetchBuffer } from './safe-fetch.js';

/** 要抽帧的媒体：视频容器，或多帧的 GIF、APNG 与动态 WebP；单帧的 GIF 与别的图片按静图。扩展名与写着的类型都不看 */
export function needsFrames(bytes: Uint8Array): boolean {
  return detectMediaFormat(bytes.subarray(0, FILE_HEAD_BYTES))?.kind === 'video' || isAnimatedImage(bytes);
}

/** 静图只按文件头确定类型，按读到的字节转成 data URL。 */
export function staticImageSource(
  data: string,
  bytes: Uint8Array | null,
  validate?: (bytes: Uint8Array, format: MediaFormatName) => void,
): string {
  const format = bytes && detectMediaFormat(bytes.subarray(0, FILE_HEAD_BYTES));
  if (bytes && format?.kind === 'image') {
    validate?.(bytes, format.format);
    return `data:${format.mime};base64,${Buffer.from(bytes).toString('base64')}`;
  }
  if (isWebUrl(data)) throw new Error(`网址没取到图片的字节，这张不交给模型：${data}`);
  throw new Error('认不出格式或未读到图片，这张不交给模型');
}

/** 来源的字节：内联数据解码，文件、网址与存储地址分别由对应服务读。下载超限或中止时抛出原因，其余读取失败返回 null。 */
export async function readSourceBytes(data: string, signal?: AbortSignal): Promise<Uint8Array | null> {
  try {
    const payload = inlineBase64(data);
    if (payload) return Buffer.from(payload, 'base64');
    if (data.startsWith('file://')) return await getMediaRuntime().proc.readExternalFile(data);
    if (isWebUrl(data)) return await safeFetchBuffer(data, signal);
    if (isStorageUri(data)) return (await getMediaRuntime().storage.readFile(data)) as Uint8Array;
    return null;
  } catch (err) {
    signal?.throwIfAborted();
    if (err instanceof DownloadTooLarge) throw err;
    return null;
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

/** file:// 和能解析成本地路径的存储地址直接返回路径，内联数据和网址内容写到临时文件。下载中止时抛中止原因 */
export async function materializeAttachment(
  data: string,
  signal?: AbortSignal,
): Promise<{ path: string; uri?: string; cleanup: () => Promise<void> } | null> {
  const { storage } = getMediaRuntime();
  try {
    const payload = inlineBase64(data);
    if (payload) return await materializeBytes(Buffer.from(payload, 'base64'));
    if (data.startsWith('file://')) {
      return { path: data.slice('file://'.length), cleanup: async () => {} };
    }
    // 网址：受保护的下载（SSRF 防护、20 MiB 上限、15 秒超时）读进内存再落临时文件
    if (isWebUrl(data)) {
      return await materializeBytes(await safeFetchBuffer(data, signal));
    }
    // storage URI（如 attachments:/...）→ 解析到本地路径。
    if (isStorageUri(data)) {
      try {
        return { path: await storage.resolveLocalPath(data, 'read'), uri: data, cleanup: async () => {} };
      } catch {
        /* fall through */
      }
    }
    return null;
  } catch {
    // 中止不是取不到：抛中止原因，调用方停下
    signal?.throwIfAborted();
    return null;
  }
}
