import { afterEach, expect, it } from 'vitest';
import { asr } from '../../packages/api-asr/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import asrOpenai from '../../packages/plugin-asr-openai/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// plugin-asr-openai 的出站都经网络服务、按本实例的出口走：转写连配置里的服务地址，网址形式的音频先取回。服务地址与音频网址
// 写文档用地址 192.0.2.1、192.0.2.2，由假出口应答；用例只许连本机回环，没经出口的连接当场失败，不会连出去。音频网址按出口策略判，
// 不在只允许的端口里的不去连
// ════════════════════════════════════════════════════════════

loopbackOnly();

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 最小的 WAV 文件头：插件按文件头认格式 */
const WAV = `data:audio/wav;base64,${Buffer.from('RIFF\0\0\0\0WAVEfmt ', 'latin1').toString('base64')}`;

it('plugin-asr-openai 的连接经它的出口', async () => {
  const egress = await fakeEgress({ body: JSON.stringify({ text: '你好' }) });
  cleanups.push(egress.close);
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerNetwork(app, {
    egresses: [{ name: 'out', url: egress.url }],
    instanceEgress: [{ instance: asrOpenai.name, egress: 'out' }],
    policy: { blockPrivate: false, allowedPorts: [80] },
  });
  await app.plugins.register(asrOpenai, { apiKey: 'k', baseUrl: 'http://192.0.2.1/v1' });
  const service = app.bind({ services }).services.use.get(asr);
  if (!service) throw new Error('没有登记出语音识别服务');

  expect(await service.transcribe({ attachment: { kind: 'audio', data: WAV } })).toMatchObject({ text: '你好' });
  // 假出口答的正文不是音频，取回之后按格式报错：这里只看取音频走了出口
  await expect(service.transcribe({ attachment: { kind: 'audio', data: 'http://192.0.2.2/a.wav' } })).rejects.toThrow(
    /认不出格式/,
  );
  await expect(
    service.transcribe({ attachment: { kind: 'audio', data: 'http://192.0.2.2:81/b.wav' } }),
  ).rejects.toThrow(/端口 81/);

  expect(egress.hits.map(hit => hit.target)).toEqual([
    '192.0.2.1:80', // 转写
    '192.0.2.2:80', // 取网址形式的音频
  ]);
});
