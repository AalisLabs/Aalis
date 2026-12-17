import { afterEach, expect, it } from 'vitest';
import { type ChatModelRequest, llm } from '../../packages/api-llm/src/index.js';
import { App } from '../../packages/core/src/index.js';
import deepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import openai from '../../packages/plugin-llm-openai/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 共用 OpenAI 兼容客户端的两家，出站都经网络服务、按本实例的出口走：列模型与生成（非流式、流式）连配置里的服务地址，消息里
// 网址形式的图片先取回再交给模型服务。服务地址与图片网址写文档用地址 192.0.2.1、192.0.2.2，由假出口应答；用例只许连本机回环，没经
// 出口的连接当场失败，不会连出去
// ════════════════════════════════════════════════════════════

loopbackOnly();

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 假出口的应答：既是模型列表，也是一次对话的回复 */
const REPLY = JSON.stringify({
  data: [{ id: 'm' }],
  choices: [{ message: { role: 'assistant', content: '好' }, finish_reason: 'stop' }],
});
/** 流式生成的应答：一段正文与结束标记 */
const STREAM = `data: ${JSON.stringify({ choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;

it.each([
  ['deepseek', deepseek, 'http://192.0.2.1'],
  ['openai', openai, 'http://192.0.2.1/v1'],
])('plugin-llm-%s 的连接经它的出口', async (_name, plugin, baseUrl) => {
  // 前四次（列模型、非流式的取图与生成、流式的取图）答 REPLY，流式生成答 STREAM
  const egress = await fakeEgress({ body: [REPLY, REPLY, REPLY, REPLY, STREAM] });
  cleanups.push(egress.close);
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  provideEvents(app);
  await registerNetwork(app, {
    egresses: [{ name: 'out', url: egress.url }],
    instanceEgress: [{ instance: plugin.name, egress: 'out' }],
    policy: { blockPrivate: false },
  });
  await app.plugins.register(plugin, { apiKey: 'k', baseUrl, timeout: 5 });
  const model = app.bind({ llm }).llm.list()[0]?.use;
  if (!model?.chatStream) throw new Error('没有登记出模型');

  const request: ChatModelRequest = {
    messages: [{ role: 'user', content: '看图', images: ['http://192.0.2.2/cat.png'] }],
  };
  await model.chat(request);
  for await (const _ of model.chatStream(request)) {
    // 读完整条流
  }

  expect(egress.hits.map(hit => hit.target)).toEqual([
    '192.0.2.1:80', // 列模型
    '192.0.2.2:80', // 非流式：取图
    '192.0.2.1:80', // 非流式：生成
    '192.0.2.2:80', // 流式：取图
    '192.0.2.1:80', // 流式：生成
  ]);
});
