import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type LLMModel, type LLMUsageEvent, llm, metered } from '../../packages/api-llm/src/index.js';
import { type MediaService, media } from '../../packages/api-media/src/index.js';
import { type ExecResult, type ProcessService, processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import type { TextRef } from '../../packages/schema-i18n/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { gif, png } from '../fixtures/file-heads.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 识别与转写的记账归属：动图走 describeImage 时的帧识别、视频音轨的转写，发出的 llm:usage 都带上这条消息（这次调用）
// 所在的会话。ffmpeg 与 ffprobe 经进程服务调用：替身按命令回放输出（帧数、抽出的帧、转码的音轨写进临时目录），
// 存储是内存里的两个根，不依赖本机的 ffmpeg，不碰磁盘
// ════════════════════════════════════════════════════════════

const FRAMES = 3;
/** 带 ID3v2 标签头、够 256 字节：抽出的音轨按 MP3 直接交给模型，不再转码 */
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), Buffer.alloc(300)]);
/** 两帧的 GIF：按字节判为动图 */
const ANIMATED_GIF = Buffer.from(gif(2));
const PNG = Buffer.from(png());
/** 等这条消息的一轮：识别的进度只对它报 */
const WAITED = { turn: { id: 'turn-1' } };

/** 内存里的 tmp 与 data 两个根；进程替身写的文件也落在这里 */
function memoryStorage() {
  const files = new Map<string, Buffer>();
  const service = {
    async readFile(uri: string) {
      const data = files.get(uri);
      if (!data) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      return data;
    },
    async writeFile(uri: string, data: string | Buffer) {
      files.set(uri, Buffer.from(data));
    },
    async delete(uri: string) {
      for (const key of [...files.keys()]) if (key === uri || key.startsWith(`${uri}/`)) files.delete(key);
    },
  } as unknown as StorageService;
  return { files, service };
}

/** 进程替身：临时目录是 tmp 根下的一段，本地路径与地址一一对应；按命令回放 ffprobe 的帧数与 ffmpeg 写出的文件 */
function processDouble(files: Map<string, Buffer>, frames: number) {
  const calls: string[] = [];
  let seq = 0;
  const uriOf = (path: string) => `tmp:${path.slice('/virtual'.length)}`;
  const done = (stdout = ''): ExecResult => ({ code: 0, signal: null, stdout, stderr: '' });
  const service = {
    async makeTempDir(prefix: string) {
      const name = `${prefix}-${seq++}`;
      return { path: `/virtual/${name}`, uri: `tmp:/${name}`, cleanup: async () => {} };
    },
    async execFile(cmd: string, args: readonly string[]) {
      calls.push(cmd);
      if (cmd === 'ffprobe') return done(String(frames));
      const output = args[args.length - 1] as string;
      if (args.includes('-vn')) {
        files.set(uriOf(output), MP3);
      } else {
        for (let i = 1; i <= frames; i++) {
          files.set(uriOf(output.replace('%04d', String(i).padStart(4, '0'))), PNG);
        }
      }
      return done();
    },
  } as unknown as ProcessService;
  return { calls, service };
}

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** frames：ffprobe 数出的帧数，0 即抽不出帧；video：视频的处理方式 */
async function boot(
  frames = FRAMES,
  video = 'frames+asr',
  capabilities: LLMModel['capabilities'] = ['chat', 'vision', 'audio'],
) {
  const memory = memoryStorage();
  const proc = processDouble(memory.files, frames);
  const model: LLMModel = {
    id: 'seer',
    providerId: 'fake-host',
    contextLength: 8000,
    capabilities,
    async chat() {
      return { content: '看到了', usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 } };
    },
  };
  const host = definePlugin({
    name: 'fake-host',
    uses: { provide, events },
    apply({ provide, events }) {
      provide.use(processService, proc.service);
      provide.use(sessionManager, sessionTableManager([]));
      provide.use(storage, memory.service);
      provide.use(llm, metered(model, events.use), { entryId: 'fake-host/seer' });
    },
  });
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const usages: LLMUsageEvent[] = [];
  const bound = app.bind({ events, media });
  bound.events.use.on('llm:usage', usage => void usages.push(usage));
  /** 识别的进度（session:step）：各次上报的状态与给人看的那句。进度由等这条消息的一轮要，见 WAITED */
  const steps: string[][] = [];
  bound.events.use.on('session:step', step => void steps.push([step.kind, step.status, (step.text as TextRef).source]));
  await app.plugins.register(host, {});
  await registerNetwork(app);
  await app.plugins.register(mediaPlugin, {
    visionModel: { provider: 'fake-host', model: 'seer' },
    video: { mode: video },
    audio: { mode: 'enabled' },
    contextHistory: { enabled: false },
  });
  if (!bound.media.present)
    throw new Error(`plugin-media 没有激活：${summarizeError(app.plugins.getPlugin(mediaPlugin.name)?.failure)}`);
  const service: MediaService | undefined = bound.media.use;
  return { service, usages, calls: proc.calls, steps };
}

describe('识别与转写按消息所在的会话记账', () => {
  it('动图走 describeImage：抽出的帧交给识别模型，记账带上调用给的会话', async () => {
    const { service, usages, calls } = await boot();
    const text = await service.describeImage(`data:image/gif;base64,${ANIMATED_GIF.toString('base64')}`, {
      sessionId: 'onebot:t:group:1',
      noCache: true,
    });
    expect(text).toBe('看到了');
    expect(calls).toEqual(['ffprobe', 'ffmpeg']);
    expect(usages).toEqual([expect.objectContaining({ purpose: '识图', sessionId: 'onebot:t:group:1' })]);
  });

  it('视频：帧识别与音轨转写都按这条消息的会话记账；识别的进度报一次开始、一次结束', async () => {
    const { service, usages, calls, steps } = await boot();
    const message = {
      sessionId: 'onebot:t:group:2',
      platform: 'onebot',
      content: '',
      attachments: [{ kind: 'video', data: 'data:video/mp4;base64,AAAAIGZ0eXBpc29t' }],
    } as unknown as IncomingMessage;
    await service.processMessage(message, WAITED);
    expect(calls).toEqual(['ffprobe', 'ffmpeg', 'ffmpeg']);
    expect(usages.map(({ purpose, sessionId }) => ({ purpose, sessionId }))).toEqual([
      { purpose: '识图', sessionId: 'onebot:t:group:2' },
      { purpose: '转写', sessionId: 'onebot:t:group:2' },
    ]);
    expect(steps).toEqual([
      ['media', 'start', '正在识别附件'],
      ['media', 'done', '附件识别完成'],
    ]);
  });

  it('没有能看图也没有能听的模型：视频不用等识别，不报这一步', async () => {
    const { service, steps } = await boot(FRAMES, 'frames+asr', ['chat']);
    await service.processMessage(
      {
        sessionId: 'onebot:t:group:4',
        platform: 'onebot',
        content: '',
        attachments: [{ kind: 'video', data: 'data:video/mp4;base64,AAAAIGZ0eXBpc29t' }],
      } as unknown as IncomingMessage,
      WAITED,
    );
    expect(steps).toEqual([]);
  });

  it('只看帧的视频抽不出帧：识别的进度结束时报成出错', async () => {
    const { service, steps } = await boot(0, 'frames-only');
    await service.processMessage(
      {
        sessionId: 'onebot:t:group:3',
        platform: 'onebot',
        content: '',
        attachments: [{ kind: 'video', data: 'data:video/mp4;base64,AAAAIGZ0eXBpc29t' }],
      } as unknown as IncomingMessage,
      WAITED,
    );
    expect(steps).toEqual([
      ['media', 'start', '正在识别附件'],
      ['media', 'error', '有附件没识别出来'],
    ]);
  });
});
