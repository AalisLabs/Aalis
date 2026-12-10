import { afterEach, describe, expect, it } from 'vitest';
import type { TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import type { ChatModelRequest } from '../../packages/api-llm/src/index.js';
import { memory as memoryService } from '../../packages/api-memory/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import flowControlPlugin from '../../packages/plugin-flow-control/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryHistoryPlugin from '../../packages/plugin-memory-history/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { seedRooms } from '../fixtures/rooms.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 从 WebUI 驱动 IM 群房间时，跨会话料按群判：memory-history 的注入按取别的会话的规则，从群取同平台别的群，
// 不带 owner 自己 WebUI 会话的原文。token:request 快照（webui-server 只带 sessionId，agent 按出生平台兜底）与真实回合
// 同一口径，两处注入的是同一块内容。两个群的房间记录（出生平台是会话管理记下的字段）在会话管理读表之前预置。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';
const OTHER_GROUP = 'onebot:10000:group:20002';
const OWNER = 'session-abcd1234';
/** 两边原文长度差得远：注入块换了来源，token 数一定不同 */
const OWNER_TEXT = `WebUI原文${'。'.repeat(400)}`;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function loadStack() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  app.bind({ provide }).provide.use(storage, memoryStorage(new Map()));
  const recorder: ChatModelRequest[] = [];
  await app.plugins.register(createMockLLMPlugin({ responses: [{ content: '<回复占位>' }], recorder }));
  await app.plugins.register(memoryInMemoryPlugin);
  await pluginsSettled(app);
  await seedRooms(app.bind({ memory: memoryService }).memory.use, {
    [GROUP]: '<群名占位>',
    [OTHER_GROUP]: '<别的群名占位>',
  });
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(gatewayPlugin, {});
  await app.plugins.register(triggerPolicyPlugin, {});
  await app.plugins.register(flowControlPlugin, {});
  await app.plugins.register(sessionManagerPlugin, {});
  // 读范围经会话设置按会话读：它不在时别的会话一律在范围外
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(memoryHistoryPlugin, { maxAgeMinutes: 0, perSessionLimit: 0 });
  await app.plugins.register(agentPlugin, { systemPrompt: 'test bot' });
  await pluginsSettled(app);
  // 装载过激活闸：依赖没凑齐的插件停在 pending 而不报错，会让「整条链根本没跑」伪装成绿
  for (const plugin of [
    triggerPolicyPlugin,
    flowControlPlugin,
    sessionManagerPlugin,
    memoryHistoryPlugin,
    agentPlugin,
  ]) {
    const state = app.plugins.getPlugin(plugin.name)?.state;
    if (state !== 'active') throw new Error(`插件 ${plugin.name} 未激活（state=${state}）`);
  }

  const host = app.bind({ events, gateway, memory: memoryService });
  const memory = host.memory.use;
  const baseTs = Date.now() - 10_000;
  await memory.saveMessage(OTHER_GROUP, {
    role: 'user',
    content: '别的群原文',
    timestamp: baseTs,
    metadata: { platform: 'onebot' },
  });
  await memory.saveMessage(OWNER, {
    role: 'user',
    content: OWNER_TEXT,
    timestamp: baseTs + 1,
    metadata: { platform: 'webui' },
  });
  const usages: TokenUsageEvent[] = [];
  host.events.use.on('token:usage', usage => void usages.push(usage));
  return { recorder, usages, gateway: host.gateway.use, events: host.events };
}

describe('WebUI 驱动 IM 房间：跨会话料按出生平台', () => {
  it('安全：真实回合只注入 onebot 会话的原文，token 快照注入同一块', async () => {
    const { recorder, usages, gateway, events: bus } = await loadStack();

    await gateway.ingressMessage({ sessionId: GROUP, platform: 'webui', userId: 'console', content: '<占位>' });

    expect(recorder.length, '模型应被调用一轮').toBe(1);
    const block = recorder[0].messages.find(m => String(m.metadata?.injector ?? '').endsWith('/memory-history'));
    expect(block?.content).toContain('别的群原文');
    expect(block?.content).not.toContain('WebUI原文');

    // 注入者明细按全局键「插件实例 id/局部 id」给出，界面据实例前缀合并到插件
    const key = String(block?.metadata?.injector);
    expect(key).toBe('@aalis/plugin-memory-history/memory-history');
    const turnUsage = usages.find(u => u.sessionId === GROUP);
    const turnTokens = turnUsage?.breakdown.injectors?.[key];
    expect(turnTokens, '真实回合应带 memory-history 的注入').toBeGreaterThan(0);

    usages.length = 0;
    await bus.use.emit('token:request', { sessionId: GROUP });
    expect(usages).toHaveLength(1);
    expect(usages[0].breakdown.injectors?.[key]).toBe(turnTokens);
  });
});
