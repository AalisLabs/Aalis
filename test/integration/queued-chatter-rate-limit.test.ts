import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import flowControlPlugin from '../../packages/plugin-flow-control/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 排着的群聊与限速（真的网关、流控、触发策略与 agent；模型是能阻塞某一次调用的替身）：限速是「这个窗口里最多回几次」，在到达时
// 按已发出的回复数判，排着开的一轮不再过闸。一轮在跑时几位群友各说的一句没点名的话到达时都过了闸（回复还没发出），之后合成一轮、
// 只回一次，窗口里的回复数不超过上限。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const groupMessage = (userId: string, content: string): IncomingMessage => ({
  content,
  platform: 'onebot',
  sessionType: 'group',
  sessionId: ROOM,
  groupId: '20001',
  userId,
});

describe('排着的群聊与限速', () => {
  it('限速 60 秒 2 次、冷却 0、每条都触发：一位群友的话开的一轮在跑时另三位各说一句没点名的话，放行后一共只回 2 次', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    app.bind({ provide }).provide.use(storage, memoryStorage(new Map()));
    const model = new StepModel((_request, n) => ({ content: `回${n}` }));
    await app.plugins.register(stepModelPlugin(model));
    await app.plugins.register(toolsPlugin, {});
    await app.plugins.register(memoryInMemoryPlugin);
    await app.plugins.register(sessionManagerPlugin);
    await app.plugins.register(sessionSettingsPlugin);
    await app.plugins.register(gatewayPlugin);
    await app.plugins.register(flowControlPlugin, { cooldownSeconds: 0, rateLimitWindow: 60, rateLimitMaxReplies: 2 });
    await app.plugins.register(triggerPolicyPlugin, { intervalMode: 'fixed', fixedInterval: 1 });
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
    await pluginsSettled(app);
    for (const p of [gatewayPlugin, flowControlPlugin, triggerPolicyPlugin, agentPlugin]) {
      expect(app.plugins.getPlugin(p.name)?.state, `${p.name} 未激活`).toBe('active');
    }
    const host = app.bind({ gateway, events });
    const replies: OutgoingMessage[] = [];
    host.events.use.on('outbound:message', message => {
      if (message.source === 'agent') replies.push(message);
    });
    let waiting = 0;
    host.events.use.on('agent:queue', state => {
      waiting = state.waiting.length;
    });

    const held = model.hold(1);
    const first = host.gateway.use.ingressMessage(groupMessage('30001', '<一>'));
    await held.entered;
    const later = ['30002', '30003', '30004'].map((userId, i) =>
      host.gateway.use.ingressMessage(groupMessage(userId, `<后${i}>`)),
    );
    await vi.waitFor(() => expect(waiting).toBe(3));
    held.release();
    await Promise.all([first, ...later]);

    expect(
      replies.map(m => m.content),
      '排着的三句合成一轮',
    ).toEqual(['回1', '回2']);
  });
});
