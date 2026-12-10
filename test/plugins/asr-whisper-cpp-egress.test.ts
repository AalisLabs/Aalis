import { afterEach, expect, it } from 'vitest';
import { asr } from '../../packages/api-asr/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import whisper from '../../packages/plugin-asr-whisper-cpp/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// plugin-asr-whisper-cpp 只在取网址形式的音频时出站：经网络服务、按本实例的出口走。音频网址写文档用地址 192.0.2.1，由假
// 出口应答；用例只许连本机回环，没经出口的连接当场失败，不会连出去。音频网址按出口策略判，不在只允许的端口里的不去连。转码与
// 识别的子进程是替身，一律报错、不起进程
// ════════════════════════════════════════════════════════════

loopbackOnly();

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it('plugin-asr-whisper-cpp 的连接经它的出口', async () => {
  const egress = await fakeEgress();
  cleanups.push(egress.close);
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  const host = app.bind({ provide });
  host.provide.use(processService, {
    makeTempDir: async () => ({ path: '/nonexistent/whisper', uri: 'tmp:/whisper', cleanup: async () => {} }),
    execFile: async () => {
      throw new Error('替身不起子进程');
    },
  } as never);
  host.provide.use(storage, { writeFile: async () => {} } as never);
  await registerNetwork(app, {
    egresses: [{ name: 'out', url: egress.url }],
    instanceEgress: [{ instance: whisper.name, egress: 'out' }],
    policy: { blockPrivate: false, allowedPorts: [80] },
  });
  await app.plugins.register(whisper, { modelPath: '/nonexistent/ggml.bin' });
  const service = app.bind({ services }).services.use.get(asr);
  if (!service) throw new Error('没有登记出语音识别服务');

  // 取回之后转码的替身报错：这里只看取音频走了出口
  await expect(service.transcribe({ attachment: { kind: 'audio', data: 'http://192.0.2.1/a.wav' } })).rejects.toThrow(
    /ffmpeg 转码失败/,
  );
  await expect(
    service.transcribe({ attachment: { kind: 'audio', data: 'http://192.0.2.1:81/b.wav' } }),
  ).rejects.toThrow(/端口 81/);

  expect(egress.hits.map(hit => hit.target)).toEqual(['192.0.2.1:80']);
});
