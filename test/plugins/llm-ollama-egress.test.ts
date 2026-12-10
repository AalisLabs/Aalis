import { afterEach, expect, it } from 'vitest';
import { type ChatModelRequest, llm } from '../../packages/api-llm/src/index.js';
import { App } from '../../packages/core/src/index.js';
import ollamaPlugin from '../../packages/plugin-llm-ollama/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// plugin-llm-ollama 的出站都经网络服务、按本实例的出口走：列模型、探测能力、生成（原生的非流式与流式、带音频走的兼容
// 端点）连配置里的服务地址，消息里网址形式的图片先取回再交给模型服务。服务地址与图片网址写文档用地址 192.0.2.1、192.0.2.2，
// 由假出口应答；用例只许连本机回环，没经出口的连接当场失败，不会连出去
// ════════════════════════════════════════════════════════════

loopbackOnly();

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 假出口的应答：模型列表、能力、原生端点与兼容端点的一次回复都在里面 */
const REPLY = JSON.stringify({
  models: [{ name: 'm' }],
  capabilities: ['completion'],
  message: { role: 'assistant', content: '好' },
  done: true,
  choices: [{ message: { role: 'assistant', content: '好' }, finish_reason: 'stop' }],
});

it('plugin-llm-ollama 的连接经它的出口', async () => {
  const egress = await fakeEgress({ body: REPLY });
  cleanups.push(egress.close);
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  provideEvents(app);
  await registerNetwork(app, {
    egresses: [{ name: 'out', url: egress.url }],
    instanceEgress: [{ instance: ollamaPlugin.name, egress: 'out' }],
    policy: { blockPrivate: false },
  });
  await app.plugins.register(ollamaPlugin, { baseUrl: 'http://192.0.2.1', timeout: 5 });
  const model = app.bind({ llm }).llm.list()[0]?.use;
  if (!model?.chatStream) throw new Error('没有登记出模型');

  const request: ChatModelRequest = {
    messages: [{ role: 'user', content: '看图', images: ['http://192.0.2.2/cat.png'] }],
  };
  await model.chat(request);
  for await (const _ of model.chatStream(request)) {
    // 读完整条流
  }
  await model.chat({ messages: [{ role: 'user', content: '听', audios: ['data:audio/wav;base64,AAAA'] }] });

  expect(egress.hits.map(hit => hit.target)).toEqual([
    '192.0.2.1:80', // 列模型
    '192.0.2.1:80', // 探测能力
    '192.0.2.2:80', // 非流式：取图
    '192.0.2.1:80', // 非流式：生成
    '192.0.2.2:80', // 流式：取图
    '192.0.2.1:80', // 流式：生成
    '192.0.2.1:80', // 带音频：兼容端点
  ]);
});
