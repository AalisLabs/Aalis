import { afterEach, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { App } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import openaiPlugin from '../../packages/plugin-llm-openai/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { seedRooms } from '../fixtures/rooms.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 这一轮的输入发出去的那一条，与下一轮它在历史里的那一条逐字节相同：服务商存下的前缀才接得到它后面。在发往服务商的那一层比：
// 真的 OpenAI 插件，桩 fetch 记下每次请求体，逐条比 messages 的 JSON（内容、角色、name）。带图的见 agent-input-images.test.ts。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';
const PRIVATE = 'onebot:10000:private:30001';

interface Wire {
  role: string;
  content: string | null;
  name?: string;
}

const apps: App[] = [];
const realFetch = globalThis.fetch;
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  globalThis.fetch = realFetch;
});

async function boot() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await registerNetwork(app);
  const sent: Wire[][] = [];
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: Wire[] };
    const delta = { content: `回答 ${sent.push(messages)}` };
    const frames = [`data: ${JSON.stringify({ choices: [{ delta }] })}`, 'data: [DONE]'];
    return new Response(frames.join('\n\n'), { headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;

  await app.plugins.register(memoryInMemoryPlugin);
  const store: MemoryService = app.bind({ memory }).memory.use;
  await seedRooms(store, { [GROUP]: '一群', [PRIVATE]: '甲' });
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(openaiPlugin, {
    apiKey: 'zz-key',
    baseUrl: 'https://llm.invalid/v1',
    customModels: 'zz-m',
    discoverModels: false,
  });
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  for (const { name } of [openaiPlugin, agentPlugin]) {
    expect(app.plugins.getPlugin(name)?.state, `${name} 未激活`).toBe('active');
  }
  const host = app.bind({ agent });

  const say = async (sessionId: string, content: string, extra: Partial<IncomingMessage> = {}) => {
    await host.agent.use.handleMessage({
      sessionId,
      platform: 'onebot',
      selfId: '10000',
      userId: '30001',
      nickname: '甲',
      content,
      triggerType: 'immediate',
      ...(sessionId === PRIVATE ? { sessionType: 'private' } : { sessionType: 'group', groupId: '20001' }),
      ...extra,
    });
  };
  return { say, sent };
}

const quoted: Partial<IncomingMessage> = {
  replyTo: { messageId: '5', userId: '30002', nickname: '乙', content: '晚上吃什么' },
};
const withFile: Partial<IncomingMessage> = {
  attachments: [{ kind: 'file', name: 'a.txt', data: 'attachments:/x/a.txt' }],
  _attachmentDescriptions: ['[文件: a.txt (1 KB) | ref:attachments:/x/a.txt]\n说明：正文没有放进上下文'],
};
it.each<[string, string, Partial<IncomingMessage>]>([
  ['私聊', PRIVATE, {}],
  ['群聊', GROUP, {}],
  ['群里带引用', GROUP, quoted],
  ['带文件说明', PRIVATE, withFile],
  ['戳一戳', GROUP, { noticeType: 'poke', noticeTargetIsSelf: true }],
])('%s', async (_name, sessionId, extra) => {
  const s = await boot();
  await s.say(sessionId, '看看这个', extra);
  await s.say(sessionId, '嗯', { userId: '30002', nickname: '乙' });

  const inputs = s.sent.map(messages => messages.filter(m => m.role === 'user').map(m => JSON.stringify(m)));
  expect(inputs.map(each => each.length)).toEqual([1, 2]);
  expect(inputs[0][0]).toContain('看看这个');
  expect(inputs[0][0]).toContain('"name":"30001"');
  expect(inputs[1][0]).toBe(inputs[0][0]);
});
