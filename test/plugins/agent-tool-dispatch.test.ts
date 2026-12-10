import { afterEach, describe, expect, it } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolSearch from '../../packages/plugin-tool-search/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { silentLogger } from '../helpers/silent-logger.js';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

describe('agent dispatch replay', () => {
  it('archives the real executed name while preserving provider dispatch call', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const response = (id: string, name: string, args: Record<string, unknown>) => ({
      content: null,
      toolCalls: [{ id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } }],
    });
    await app.plugins.register(
      createMockLLMPlugin({
        responses: [
          response('search', 'search_tools', { query: 'probe' }),
          response('dispatch', 'dispatch_tool', { name: 'probe', args: {} }),
          { content: 'done' },
        ],
      }),
    );
    await app.plugins.register(toolsPlugin);
    await app.plugins.register(memoryPlugin);
    await app.plugins.register(sessionManagerPlugin);
    await app.plugins.register(sessionSettingsPlugin);
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await app.plugins.register(toolSearch, { stableDispatch: true, maxDirectTools: 0 });
    await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
    const host = app.bind({ tools, agent: agentService, memory });
    let calls = 0;
    host.tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'probe', description: 'probe', parameters: { type: 'object', properties: {} } },
      },
      policy: { level: 0, confirm: false },
      handler: async () => {
        calls++;
        return 'probe-result';
      },
    });
    await host.agent.use.handleMessage({
      content: 'probe',
      sessionId: 'dispatch:e2e',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    expect(calls).toBe(1);
    const history = await host.memory.use.getHistory('dispatch:e2e', 20);
    const providerCall = history.find(
      message =>
        message.role === 'assistant' && message.toolCalls?.some(call => call.function.name === 'dispatch_tool'),
    );
    expect(providerCall).toBeDefined();
    const executed = history.find(message => message.role === 'tool' && message.toolCallId === 'dispatch');
    expect(executed?.content).toBe('probe-result');
    expect(executed?.metadata?.[WellKnownMetadataKeys.ActualToolName]).toBe('probe');
  });
});
