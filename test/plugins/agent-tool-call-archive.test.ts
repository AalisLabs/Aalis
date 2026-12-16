import { describe, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerHubs, use } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 工具调用写进存档的时机：发出调用时先写带调用的那条回复，工具都返回之后再写各次的结果。工具执行当中写进存档的条目
// （经工具发出的文件、别人这时说的话）因此排在调用之后、结果之前，会话里的工具卡在调用处、执行当中出现的条目接在它后面。
// 写之前各次调用的生成进度都已推过，界面上的卡也就先于之后写进存档的条目。
// ════════════════════════════════════════════════════════════

describe('工具调用写进存档的时机', () => {
  it('调用在工具执行之前写下，执行当中写进存档的条目排在调用之后、结果之前，结果在工具都返回之后写下', async () => {
    const app = new App({ logger: silentLogger() });
    await registerHubs(app);
    await use(
      app,
      createMockLLMPlugin({
        responses: [
          {
            content: '我发个文件',
            toolCalls: [
              { id: 'm1', type: 'function', function: { name: 'send_file', arguments: '{}' } },
              { id: 'm2', type: 'function', function: { name: 'probe', arguments: '{}' } },
            ],
          },
          { content: '发好了' },
        ],
        // 第二个调用不报生成进度
        progress: index => index === 0,
      }),
    );
    await use(app, memoryInMemoryPlugin);
    await use(app, sessionManagerPlugin);
    await use(app, sessionSettingsPlugin);
    await use(app, toolsPlugin, {});
    await use(app, messageArchivePlugin, { debugLogs: false });
    await use(app, agentPlugin, { systemPrompt: 'test' });
    const host = app.bind({ agent, events, memory, messageArchive, tools });
    const sessionId = 'test:tool-call-archive';
    const shape = (m: Message) =>
      m.role === 'tool'
        ? `tool:${m.toolCallId}`
        : m.toolCalls?.length
          ? 'call'
          : m.content === '<执行当中>'
            ? 'mid'
            : m.role;
    let seenAtStart: string[] = [];
    const carded: string[] = [];
    const executed: string[] = [];
    const seenAtCard: string[][] = [];
    host.events.use.on('outbound:stream', async ({ toolCallProgress: card }) => {
      if (!card) return;
      const call = `${card.index} ${card.name} ${card.callId}`;
      if (carded.includes(call)) return;
      carded.push(call);
      seenAtCard.push((await host.memory.use.getHistory(sessionId, 50)).map(shape));
    });
    host.events.use.on('tool:execute', ({ phase, toolName, callId }) => {
      if (phase === 'start') executed.push(`${executed.length} ${toolName} ${callId}`);
    });
    const register = (name: string, handler: () => Promise<{ content: string }>) =>
      host.tools.use.register({
        definition: {
          type: 'function',
          function: { name, description: name, parameters: { type: 'object', properties: {} } },
        },
        handler,
        policy: { level: 0, confirm: false },
      });
    register('send_file', async () => {
      seenAtStart = (await host.memory.use.getHistory(sessionId, 50)).map(shape);
      await host.messageArchive.use.saveMessage(sessionId, {
        role: 'user',
        content: '<执行当中>',
        timestamp: Date.now(),
      });
      return { content: '{"ok":true}' };
    });
    register('probe', async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return { content: '{"ok":true}' };
    });

    await host.agent.use.handleMessage({ content: '发个文件', sessionId, platform: 'test', userId: 'u1' });
    const stored = await host.memory.use.getHistory(sessionId, 50);
    const history = stored.map(shape);
    const recorded = stored.flatMap(m => (m.role === 'tool' ? [m.metadata?.[WellKnownMetadataKeys.CallId]] : []));
    await app.stop();

    expect(seenAtStart).toEqual(['user', 'call']);
    expect(history).toEqual(['user', 'call', 'mid', 'tool:m1', 'tool:m2', 'assistant']);
    // 没报生成进度的调用，写下调用之前补推一次；编号与执行、存档的是同一个
    expect(seenAtCard).toEqual([['user'], ['user']]);
    expect(carded).toEqual(executed);
    expect(carded.map(card => card.split(' ')[2])).toEqual(recorded);
  });
});
