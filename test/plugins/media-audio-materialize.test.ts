import { Buffer } from 'node:buffer';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatModelRequest, LLMModel } from '../../packages/api-llm/src/index.js';
import type { Network } from '../../packages/api-network/src/index.js';
import { materializeBytes } from '../../packages/plugin-media/src/ffmpeg.js';
import type { AdapterCaps } from '../../packages/plugin-media/src/llm-adapter.js';
import { scanLLMProcessors } from '../../packages/plugin-media/src/llm-adapter.js';
import { setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import { ref } from '../fixtures/service-ref.js';
import { boundNetwork } from '../helpers/bound-network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 音频附件物化：http 下载件与 file:// 件都必须能交给 LLM 转写。
//
// 两件事都要成立：网址下载件写成临时文件时交回它的 tmp uri（下游按 uri 判「是否落入
// storage 根」，丢了就必抛），audioToBase64 对没有 uri 的物化结果退回 proc.readExternalFile。
// 缺一样，http 或 file:// 音频这条路就会抛错，描述位只剩「[音频：获取或识别失败，内容未知]」。
//
// 真 http 服务 + 真 fs：blockPrivate 临时关掉，才能连本机测试服务。
// ════════════════════════════════════════════════════════════

/** 识别处理器的输出上限（配置给的） */
const LIMITS = { vision: { maxTokens: 2048 }, audio: { maxTokens: 2048 } };

/** ID3v2 标签头：文件头判定为 MP3（主流格式直接透传，不进 ffmpeg） */
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), Buffer.alloc(16)]);

/** 直接调处理器的转写时交的中止信号（处理器的转写必收调用方的信号） */
const signal = new AbortController().signal;

let base: string;
let server: Server;
let port: number;
let local: Awaited<ReturnType<typeof boundNetwork>>;

/** tmp:/<子目录>/<文件> ←→ 真实临时目录，proc/storage 两个服务都落在真 fs 上 */
function realRuntime(baseDir: string, network: Network): void {
  const toPath = (uri: string): string => join(baseDir, uri.replace(/^tmp:\//, ''));
  let seq = 0;
  setMediaRuntime({
    proc: {
      makeTempDir: async (prefix: string) => {
        const name = `${prefix}-${seq++}`;
        await mkdir(join(baseDir, name), { recursive: true });
        return {
          path: join(baseDir, name),
          uri: `tmp:/${name}`,
          cleanup: async () => rm(join(baseDir, name), { recursive: true, force: true }),
        };
      },
      readExternalFile: (p: string) => readFile(p),
    } as never,
    storage: {
      writeFile: async (uri: string, data: Buffer) => {
        await mkdir(dirname(toPath(uri)), { recursive: true });
        await writeFile(toPath(uri), data);
      },
      readFile: (uri: string) => readFile(toPath(uri)),
    } as never,
    network,
  });
}

/** 一个只有 audio 能力的假 LLM 提供者：记下收到的请求，回一句转写结果 */
function audioLLMCaps(): { caps: AdapterCaps; audios: () => string[]; request: () => ChatModelRequest | undefined } {
  let seen: ChatModelRequest | undefined;
  const instance: LLMModel = {
    id: 'fake-audio',
    capabilities: ['audio'],
    chat: async (req: ChatModelRequest) => {
      seen = req;
      return { content: '转写文本' };
    },
  } as unknown as LLMModel;
  const logger = silentLogger();
  const llm = ref([{ contextId: 'p/fake-audio', instance }]);
  const caps = { llm, logger };
  return { caps, audios: () => seen?.messages[0]?.audios ?? [], request: () => seen };
}

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'aalis-audio-mat-'));
  local = await boundNetwork({ policy: { blockPrivate: false } }); // 网络服务的出口策略不只放行公网地址：只为连本机测试服务
  realRuntime(base, local.network);
  server = createServer((req, res) => {
    // 刻意无扩展名（实测的 audio.com/download 形态）
    if (req.url === '/download') {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(MP3);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  await local.stop();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(base, { recursive: true, force: true });
});

describe('交给 ffmpeg 的临时文件：一律 .bin，ffmpeg 按内容探测格式', () => {
  it('materializeBytes 写下的文件叫 source.bin，交回它的 storage uri（下游按 uri 判是否落入 storage 根）', async () => {
    const local = await materializeBytes(MP3);
    if (!local) throw new Error('写不出临时文件');
    try {
      expect(local.path).toMatch(/\/media-src-\d+\/source\.bin$/);
      expect(local.uri).toMatch(/^tmp:\/media-src-\d+\/source\.bin$/);
      expect(await readFile(join(base, local.uri.replace(/^tmp:\//, '')))).toEqual(MP3);
    } finally {
      await local.cleanup();
    }
  });
});

describe('audio 附件 → LLM 转写', () => {
  it('http 音频（无扩展名 URL）能转写：uri 随下载结果一起回来，不再必抛', async () => {
    const { caps, audios } = audioLLMCaps();
    const proc = scanLLMProcessors(caps, LIMITS).find(p => p.transcribe);
    if (!proc?.transcribe) throw new Error('未包出 audio processor');
    const text = await proc.transcribe({
      attachment: { kind: 'audio', data: `http://127.0.0.1:${port}/download` },
      signal,
    });
    expect(text).toBe('转写文本');
    expect(audios()[0]).toBe(`data:audio/mpeg;base64,${MP3.toString('base64')}`);
  });

  it('转写的模型调用带上用途「转写」与音频所在的会话，供记账', async () => {
    const local = join(base, 'session-voice.mp3');
    await writeFile(local, MP3);
    const { caps, request } = audioLLMCaps();
    const proc = scanLLMProcessors(caps, LIMITS).find(p => p.transcribe);
    if (!proc?.transcribe) throw new Error('未包出 audio processor');
    await proc.transcribe({ attachment: { kind: 'audio', data: `file://${local}` }, sessionId: 's1', signal });
    expect(request()).toMatchObject({ purpose: '转写', sessionId: 's1' });
  });

  it('file:// 音频走 proc.readExternalFile 回落（没落进 storage 根不是死路）', async () => {
    const local = join(base, 'local-voice.mp3');
    await writeFile(local, MP3);
    const { caps, audios } = audioLLMCaps();
    const proc = scanLLMProcessors(caps, LIMITS).find(p => p.transcribe);
    if (!proc?.transcribe) throw new Error('未包出 audio processor');
    const text = await proc.transcribe({ attachment: { kind: 'audio', data: `file://${local}` }, signal });
    expect(text).toBe('转写文本');
    expect(audios()[0]).toBe(`data:audio/mpeg;base64,${MP3.toString('base64')}`);
  });
  it('ftyp 容器按品牌分：MP4 视频不当 M4A 音频原样交出，先转 WAV；转不出时报格式，不点名平台', async () => {
    const local = join(base, 'clip.m4a');
    await writeFile(local, Buffer.from([0, 0, 0, 16, ...Buffer.from('ftypisom'), 0, 0, 2, 0]));
    const { caps, audios } = audioLLMCaps();
    const proc = scanLLMProcessors(caps, LIMITS).find(p => p.transcribe);
    if (!proc?.transcribe) throw new Error('未包出 audio processor');
    // 替身进程服务没有 ffmpeg：转码失败
    const failure = await proc.transcribe({ attachment: { kind: 'audio', data: `file://${local}` }, signal }).then(
      () => '未报错',
      (err: Error) => err.message,
    );
    expect(failure).toMatch(/^音频格式为 MP4，ffmpeg 无法转码为 WAV/);
    expect(failure).not.toMatch(/onebot/i);
    expect(audios()).toEqual([]);
  });
});
