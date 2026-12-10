import { afterEach, describe, expect, it } from 'vitest';
import { agent as agentService, type TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import type { ChatModelRequest } from '../../packages/api-llm/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type ToolDefinition, tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';

// ════════════════════════════════════════════════════════════
// 真实回合发给模型的工具清单与用量快照算的工具声明都按会话取：限场所的工具只交给场所是它的会话，会话里单独关掉的工具不算
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const definition = (name: string): ToolDefinition => ({
  type: 'function',
  function: { name, description: `${name} 的说明`, parameters: { type: 'object', properties: {} } },
});

async function boot() {
  const { app } = hostedApp({ logLevel: 'warn' });
  apps.push(app);
  await registerHubs(app);
  const recorder: ChatModelRequest[] = [];
  await app.plugins.register(
    createMockLLMPlugin({ contextLength: 1_000_000, responses: [{ content: '好' }], recorder }),
  );
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(sessionSettingsPlugin);
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  const host = app.bind({ agent: agentService, tools, events, sessionManager, sessionSettings });
  const sm = host.sessionManager.use;
  const { workspace } = sm.addWorkspace('/zz-project');
  const inProject = await sm.createSession({ name: 'p' }, { createdFrom: 'webui', workspace: workspace.id });
  const elsewhere = await sm.createSession({ name: 'd' }, { createdFrom: 'webui' });
  host.tools.use.register({ definition: definition('zz_everywhere'), handler: async () => 'ok' });
  host.tools.use.register({
    definition: definition('zz_project'),
    handler: async () => 'ok',
    place: `workspace:${workspace.id}`,
  });
  return { host, recorder, inProject: inProject.id, elsewhere: elsewhere.id };
}

describe('限场所的工具交给模型', () => {
  it('项目会话的回合里有它，别的会话的回合里没有', async () => {
    const { host, recorder, inProject, elsewhere } = await boot();
    for (const sessionId of [inProject, elsewhere]) {
      await host.agent.use.handleMessage({ content: '在吗', sessionId, platform: 'webui', userId: 'u1' });
    }
    const turns = recorder.filter(request => request.tools?.some(tool => tool.function.name === 'zz_everywhere'));
    expect(turns.map(request => request.tools?.some(tool => tool.function.name === 'zz_project'))).toEqual([
      true,
      false,
    ]);
  });

  it('用量快照的工具声明按会话算：项目会话的多出它的那一份', async () => {
    const { host, inProject, elsewhere } = await boot();
    const usages: TokenUsageEvent[] = [];
    host.events.use.on('token:usage', event => void usages.push(event));
    await host.events.use.emit('token:request', { sessionId: inProject });
    await host.events.use.emit('token:request', { sessionId: elsewhere });
    const [project, other] = usages.map(usage => usage.breakdown.toolDefs);
    expect(project).toBeGreaterThan(other);
  });
});

describe('单个工具的开关', () => {
  it('用量快照的工具声明按会话选的工具算：单独关掉的那一份不算', async () => {
    const { host, elsewhere } = await boot();
    const closed = (await host.sessionManager.use.createSession({ name: 'c' }, { createdFrom: 'webui' })).id;
    await host.sessionSettings.use.update(
      { sessionId: closed },
      { plugin: '@aalis/plugin-tools', key: 'toolSwitches', value: { zz_everywhere: 'off' } },
    );
    const usages: TokenUsageEvent[] = [];
    host.events.use.on('token:usage', event => void usages.push(event));
    await host.events.use.emit('token:request', { sessionId: elsewhere });
    await host.events.use.emit('token:request', { sessionId: closed });
    const [open, off] = usages.map(usage => usage.breakdown.toolDefs);
    expect(off).toBeLessThan(open);
  });
});
