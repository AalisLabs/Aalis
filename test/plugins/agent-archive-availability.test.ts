import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import archivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import {
  type IncomingMessage,
  type Message,
  type TurnRecord,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// agent 必需的存档服务（message-archive）：输入、回复、工具调用组、停下标记与回合记录都经它写进历史。收尾时 agent 停下在跑的
// 一轮（记成被打断）、放掉排队与待插入的输入，并把被打断标记、回合记录与放掉的输入写进历史；存档的提供者要离开时 agent 先被拿下、整个关完，
// 提供者才开始关，这些写入因此都落得了地。模型是能阻塞某一次调用的替身（step-llm）。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 历史里的一条：输入取正文里的尖括号记号（前面是发送者前缀），停下标记取开头的方括号，回合记录写成名字 */
const shape = (m: Message) => {
  if (m.kind === WellKnownKinds.TurnStopped) return m.content?.match(/^\[[^\]]+\]/)?.[0];
  const record = m.metadata?.[WellKnownMetadataKeys.TurnRecord] as TurnRecord | undefined;
  if (record) return `结局 ${record.outcome}`;
  return m.content?.match(/<[^<>\s]+>/)?.[0] ?? m.content;
};

async function boot() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const model = new StepModel(() => ({ content: '已回复' }));
  await app.plugins.register(memoryPlugin);
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(archivePlugin, { debugLogs: false });
  await app.plugins.register(stepModelPlugin(model));
  await app.plugins.register(agentPlugin);
  expect(app.plugins.getPlugin(agentPlugin.name)?.state).toBe('active');
  const host = app.bind({ agent, memory, events });
  const replies: string[] = [];
  host.events.use.on('outbound:message', message => {
    replies.push(message.content);
  });
  /** 各会话排着与待插入的输入条数 */
  const waiting = new Map<string, number>();
  host.events.use.on('agent:queue', state => {
    waiting.set(state.sessionId, state.waiting.length);
  });
  const send = (sessionId: string, extra: Partial<IncomingMessage> = {}) =>
    host.agent.use.handleMessage({
      sessionId,
      platform: 'cli',
      userId: 'u1',
      content: '你好',
      ...extra,
    });
  const history = (sessionId: string) => host.memory.use.getHistory(sessionId, 100);
  return { app, model, replies, waiting, send, history };
}

describe('agent 必需的存档服务', () => {
  it('存档的提供者要离开时 agent 先被拿下：在跑的一轮被打断收尾，被打断标记、回合记录与放掉的输入都写进历史', async () => {
    const h = await boot();
    const held = h.model.hold(1);
    const first = h.send('s', { content: '<甲>' });
    await held.entered;
    const second = h.send('s', { content: '<乙>' });
    await vi.waitFor(() => expect(h.waiting.get('s')).toBe(1));
    await h.app.plugins.unload(archivePlugin.name);
    // agent 没先被拿下时这一轮还停在模型调用上：放行让它跑完，用例照断言报错，不会一直等
    held.release();
    await Promise.all([first, second]);

    expect((await h.history('s')).map(shape)).toEqual(['<甲>', '[被打断]', '结局 interrupted', '<乙>']);
    expect(h.app.plugins.getPlugin(agentPlugin.name)?.state, '存档不在时 agent 不激活').toBe('pending');
  });

  it('空闲开话题的提示不落档，不认来源的名字：回复照发，历史里只有回复', async () => {
    const h = await boot();
    await h.send('idle', { userId: undefined, content: '开个话题', source: 'other-idle', triggerType: 'idle' });
    expect(h.replies).toEqual(['已回复']);
    const history = await h.history('idle');
    expect(history.map(message => [message.role, message.content])).toEqual([['assistant', '已回复']]);
  });
});
