import { expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import type { ChatModelRequest, ChatResponse } from '../../packages/api-llm/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, type PluginDefinition } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { Message, ProviderReplay } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 服务商要原样带回的数据（schema-message 的 replay）：模型在工具循环里回的那一次带着它，agent 把这条 assistant 消息交给
// 下一次请求时一并交回；落库的各条不带（上一轮的思考块在下一轮对不上，存下来只会让服务商丢掉之后的思考）
// ════════════════════════════════════════════════════════════

async function use(app: App, module: PluginDefinition, config?: Record<string, unknown>): Promise<void> {
  await app.plugins.register(module, config);
  const state = app.plugins.getPlugin(module.name)?.state;
  if (state !== 'active') throw new Error(`插件 ${module.name} 未激活（state=${state}）`);
}

it('工具循环里回的 replay 随 assistant 消息交给下一次请求，落库的 assistant 消息不带', async () => {
  const replay: ProviderReplay = { format: 'test-format', data: { blocks: ['思考', '签名'] } };
  const toolCall: ChatResponse = {
    content: '查一下',
    toolCalls: [{ id: 'c1', type: 'function', function: { name: 'probe', arguments: '{}' } }],
    replay,
  };
  const recorder: ChatModelRequest[] = [];
  const responses = (request: ChatModelRequest): ChatResponse =>
    request.messages.some(m => m.role === 'tool') ? { content: '<回复>' } : toolCall;

  const app = new App({ logger: silentLogger() });
  try {
    await registerHubs(app);
    await use(app, createMockLLMPlugin({ responses, recorder }));
    await use(app, memoryInMemoryPlugin);
    await use(app, messageArchivePlugin, { debugLogs: false });
    await use(app, sessionManagerPlugin, {});
    await use(app, sessionSettingsPlugin, {});
    await use(app, toolsPlugin, {});
    await use(app, agentPlugin, { systemPrompt: 'test' });
    const host = app.bind({ agent, tools, events });
    host.tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'probe', description: '探针', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => ({ content: '{"ok":true}' }),
      policy: { level: 0, confirm: false },
    });
    const saved: Message[] = [];
    host.events.use.on('message-archive:written', ({ message }) => void saved.push(message));

    await host.agent.use.handleMessage({
      content: '调工具',
      sessionId: 'test:replay',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });

    const followUp = recorder.find(request => request.messages.some(m => m.role === 'tool'));
    const assistant = followUp?.messages.find(m => m.role === 'assistant' && m.toolCalls);
    expect(assistant).toMatchObject({ content: '查一下', replay });
    const savedAssistants = saved.filter(m => m.role === 'assistant');
    expect(savedAssistants.map(m => m.content)).toEqual(['查一下', '<回复>']);
    for (const message of savedAssistants) expect(message).not.toHaveProperty('replay');
  } finally {
    await app.stop();
  }
});
