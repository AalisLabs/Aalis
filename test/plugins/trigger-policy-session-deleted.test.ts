import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { phaseData } from '../fixtures/inbound-phase.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 会话删掉时清掉触发策略里它的状态：session 档按会话排的闲置定时器停掉，不再往删掉的会话里注入闲置提示；platform 档挑主动开聊的
// 会话时也不再挑中它。删别的会话不影响。删除之前已收录、删掉之后才走到判定的旧一代消息，不再给删掉的会话建状态与定时器。
// 真插件，网关是记录型替身（闲置注入经它的 ingressMessage），会话管理是只答 isRetired 的替身，入站经 inbound:trigger 相位直接驱动；
// 定时器用假的。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
const OTHER = 'onebot:10000:group:20002';

const groupMsg = (sessionId: string): IncomingMessage => ({
  content: '随便聊聊',
  platform: 'onebot',
  sessionType: 'group',
  sessionId,
  selfId: '10000',
  groupId: sessionId.split(':')[3],
  userId: '30001',
  nickname: '甲',
});

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  vi.useRealTimers();
});

/** retired 是会话管理答删过的 id */
async function setup(policy: Record<string, unknown>, retired = new Set<string>()) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, hooks, events });
  const injected: IncomingMessage[] = [];
  host.provide.use(gateway, {
    async ingressMessage(message: IncomingMessage) {
      injected.push(message);
    },
  } as never);
  host.provide.use(agent, {} as never);
  host.provide.use(sessionManager, {
    isRetired: (id: string) => retired.has(id),
    getSession: () => undefined,
  } as never);
  await app.plugins.register(triggerPolicyPlugin, policy);
  expect(app.plugins.getPlugin(triggerPolicyPlugin.name)?.state).toBe('active');
  return {
    injected,
    /** 一条真人群消息走 inbound:trigger 相位 */
    send: (message: IncomingMessage) => host.hooks.use.run('inbound:trigger', phaseData(message), async () => {}),
    deleted: (sessionId: string) => host.events.use.emit('session:deleted', sessionId),
  };
}

describe('会话删掉时清掉触发策略里它的状态', () => {
  it('session 档：删掉的会话的闲置定时器停掉，到点不注入；别的会话照常', async () => {
    const h = await setup({
      idleTriggerScope: 'session',
      idleTriggerStyle: 'fixed',
      idleTriggerMinutes: 1,
      idleTriggerJitter: false,
    });
    await h.send(groupMsg(ROOM));
    await h.send(groupMsg(OTHER));

    await h.deleted(ROOM);
    await vi.advanceTimersByTimeAsync(61_000);

    expect(h.injected.map(message => message.sessionId)).toEqual([OTHER]);
  });

  it('删掉之后才走到判定的一条（删除之前已收录、在相位里等着的）：不再给删掉的会话建状态与闲置定时器', async () => {
    const retired = new Set<string>();
    const h = await setup(
      { idleTriggerScope: 'session', idleTriggerStyle: 'fixed', idleTriggerMinutes: 1, idleTriggerJitter: false },
      retired,
    );
    await h.send(groupMsg(ROOM));
    retired.add(ROOM);
    await h.deleted(ROOM);
    await h.send(groupMsg(ROOM));
    await h.send(groupMsg(OTHER));
    await vi.advanceTimersByTimeAsync(61_000);

    expect(h.injected.map(message => message.sessionId)).toEqual([OTHER]);
  });

  it('platform 档：挑主动开聊的会话时不再挑中删掉的会话', async () => {
    const h = await setup({ idleTriggerScope: 'platform', idleTriggerStrategy: 'fixed', idleTriggerMinutes: 1 });
    // ROOM 最久没动：没删的话第一轮挑的是它
    await h.send(groupMsg(ROOM));
    await vi.advanceTimersByTimeAsync(10_000);
    await h.send(groupMsg(OTHER));

    await h.deleted(ROOM);
    await vi.advanceTimersByTimeAsync(61_000);

    expect(h.injected.map(message => message.sessionId)).toEqual([OTHER]);
  });
});
