import { afterEach, expect, it } from 'vitest';
import { type ChatModelRequest, llm } from '../../packages/api-llm/src/index.js';
import { App } from '../../packages/core/src/index.js';
import anthropicPlugin from '../../packages/plugin-llm-anthropic/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// plugin-llm-anthropic 的出站都经网络服务、按本实例的出口走：SDK 的 fetch 是网络服务的 fetchFixed，查模型信息与生成（chat 与
// chatStream）连配置里的服务地址，消息里网址形式的图片先经 fetchUntrusted 取回再交给模型服务。服务地址与图片网址写文档用地址
// 192.0.2.1、192.0.2.2，由假出口应答；用例只许连本机回环，SDK 退回全局 fetch 直连时连接当场失败，不会连出去
// ════════════════════════════════════════════════════════════

loopbackOnly();

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 假出口的应答：一次回复的流式事件（查模型信息拿到它认不出，按配置登记） */
const REPLY = [
  {
    type: 'message_start',
    message: { id: 'x', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 1, output_tokens: 1 } },
  },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
]
  .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  .join('');

it('plugin-llm-anthropic 的连接经它的出口', async () => {
  const egress = await fakeEgress({ body: REPLY });
  cleanups.push(egress.close);
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  provideEvents(app);
  await registerNetwork(app, {
    egresses: [{ name: 'out', url: egress.url }],
    instanceEgress: [{ instance: anthropicPlugin.name, egress: 'out' }],
    policy: { blockPrivate: false },
  });
  await app.plugins.register(anthropicPlugin, { apiKey: 'k', baseUrl: 'http://192.0.2.1', models: 'm', timeout: 5 });
  const model = app.bind({ llm }).llm.list()[0]?.use;
  if (!model?.chatStream) throw new Error('没有登记出模型');

  const request: ChatModelRequest = {
    messages: [{ role: 'user', content: '看图', images: ['http://192.0.2.2/cat.png'] }],
  };
  expect((await model.chat(request)).content).toBe('好');
  for await (const _ of model.chatStream(request)) {
    // 读完整条流
  }

  expect(egress.hits.map(hit => hit.target)).toEqual([
    '192.0.2.1:80', // 查模型信息
    '192.0.2.2:80', // chat：取图
    '192.0.2.1:80', // chat：生成
    '192.0.2.2:80', // chatStream：取图
    '192.0.2.1:80', // chatStream：生成
  ]);
});
