import { expect } from 'vitest';
import type { App } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';

/** 在模型登记后安装带工具和会话设置的对话代理。 */
export async function registerAgentStack(app: App): Promise<void> {
  await app.plugins.register(toolsPlugin);
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(sessionSettingsPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  for (const name of [toolsPlugin.name, agentPlugin.name]) {
    expect(app.plugins.getPlugin(name)?.state, `${name} 未激活`).toBe('active');
  }
}
