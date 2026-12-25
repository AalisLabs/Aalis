import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type LLMModel, llm, metered } from '../../packages/api-llm/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { type ProcessService, processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 动图与视频经真的 ffmpeg 与 ffprobe 抽帧：真插件、真盘，识图模型是替身。不逐帧补齐时刻的参数随版本换过名字：`-vsync` 在 FFmpeg 9.0
// 里删掉了，`-fps_mode` 到 5.1 才有，遇到不认识的参数整条命令退出。本机只有一个版本，所以这里两个都拒绝。帧停留的时长在
// 重排时刻之后留不留着也随版本不同（4.4、6.1、8.0、9.1 留着，5.1、7.1 不留），留着时短的格子里会写出重复的帧。
// ════════════════════════════════════════════════════════════

let base: string;
let app: App;
/** 交给识图模型的图，按收到的先后 */
let shown: string[];

/** 真的进程服务，只多一条：ffmpeg 的参数里有不是每个版本都认的，照那些版本的样子出错 */
class AnyFfmpeg extends LocalProcessService {
  override execFile(...call: Parameters<ProcessService['execFile']>) {
    const [cmd, args] = call;
    const unknown = cmd === 'ffmpeg' && args.find(arg => arg === '-vsync' || arg === '-fps_mode');
    if (unknown)
      return Promise.reject(new Error(`execFile ffmpeg 退出码 8：Unrecognized option '${unknown.slice(1)}'.`));
    return super.execFile(...call);
  }
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'aalis-media-frames-'));
  shown = [];
  app = new App({ logger: silentLogger() });
  provideHostPaths(app, base);
  await registerHubs(app);
  await app.plugins.register(storageLocal);
  await registerNetwork(app);
  const model: LLMModel = {
    id: 'seer',
    providerId: 'fake-host',
    contextLength: 8000,
    capabilities: ['chat', 'vision'],
    async chat(request) {
      shown.push(...request.messages.flatMap(message => message.images ?? []));
      return { content: '看到了' };
    },
  };
  await app.plugins.register(
    definePlugin({
      name: 'fake-host',
      uses: { provide, events, storage },
      apply({ provide, events, storage }) {
        provide.use(processService, new AnyFfmpeg(storage.use));
        provide.use(sessionManager, sessionTableManager([]));
        provide.use(llm, metered(model, events.use), { entryId: 'fake-host/seer' });
      },
    }),
  );
  await app.plugins.register(mediaPlugin, {
    visionModel: { provider: 'fake-host', model: 'seer' },
    backgroundVisionModel: { provider: 'fake-host', model: 'seer' },
    video: { mode: 'frames', maxFrames: 5 },
    animatedImage: { maxFrames: 5 },
    contextHistory: { enabled: false },
  });
});

afterEach(async () => {
  await app.stop();
  rmSync(base, { recursive: true, force: true });
});

/** 每帧都不同的 10 帧素材，与把它逐帧解出来的 10 张 PNG（各是 data URI） */
function source(name: string, ...codec: string[]) {
  const run = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', ...args], { cwd: base });
  run('-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=10:duration=1', ...codec, name);
  run('-i', name, 'every_%02d.png');
  const every = readdirSync(base)
    .filter(file => file.startsWith('every_'))
    .sort()
    .map(file => dataUri('image/png', file));
  expect(new Set(every).size).toBe(10);
  return every;
}
const dataUri = (mime: string, file: string) =>
  `data:${mime};base64,${readFileSync(join(base, file)).toString('base64')}`;

it('动图：均匀取的 5 帧按先后交给识图模型，每帧只有一张', async () => {
  const every = source('moving.gif');

  await app.bind({ media }).media.use.describeImage(dataUri('image/gif', 'moving.gif'));

  expect(shown).toEqual([0, 2, 5, 7, 9].map(i => every[i]));
});

it('一帧停 5 秒的动图：同样每帧只有一张', async () => {
  const every = source('moving.gif');
  execFileSync('ffmpeg', ['-v', 'error', '-i', 'moving.gif', '-vf', 'setpts=5*N/TB', '-r', '1/5', 'slow.gif'], {
    cwd: base,
  });

  await app.bind({ media }).media.use.describeImage(dataUri('image/gif', 'slow.gif'));

  expect(shown).toEqual([0, 2, 5, 7, 9].map(i => every[i]));
});

it('视频：均匀取的 5 帧按先后交给识图模型，每帧只有一张', async () => {
  const every = source('clip.mp4', '-c:v', 'mpeg4');

  await app.bind({ media }).media.use.describeVideo(dataUri('video/mp4', 'clip.mp4'));

  expect(shown).toEqual([0, 2, 5, 7, 9].map(i => every[i]));
});
