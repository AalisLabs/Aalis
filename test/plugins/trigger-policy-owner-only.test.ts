import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { type SessionInfo, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { phaseData } from '../fixtures/inbound-phase.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 受众只有 owner 的会话（房间类别 owner-only）不做闲置注入：authority 到位之前进来的 owner 私聊按普通一对一建了状态，之后判得出
// 它是 owner-only 时，按会话的定时器到点与按平台的挑选都不往里注入，并删掉它的状态（之后 agent 在里面回话也不再给它排闲置）。
// 判法与网关相同：会话记录的聊天窗口是一对一、对端是 owner。别的会话照常。
// 真插件，网关是记录型替身（闲置注入经它的 ingressMessage），会话管理是只答 isRetired 与 getSession 的替身，authority 在插件激活
// 之后才提供；入站经 inbound:trigger 相位直接驱动，定时器用假的。
// ════════════════════════════════════════════════════════════

const OWNER = '30001';
const DM = `onebot:10000:private:${OWNER}`;
const GROUP = 'onebot:10000:group:20001';

const room = (id: string, chat: SessionInfo['originChat']): SessionInfo => ({
  id,
  children: [],
  status: 'completed',
  createdAt: 0,
  updatedAt: 0,
  kind: 'room',
  originPlatform: 'onebot',
  originChat: chat,
});
const sessions = new Map<string, SessionInfo>([
  [DM, room(DM, { type: 'private', multiParty: false, selfId: '10000', targetId: OWNER })],
  [GROUP, room(GROUP, { type: 'group', multiParty: true, selfId: '10000', targetId: '20001' })],
]);

const dmMsg: IncomingMessage = {
  content: '在吗',
  platform: 'onebot',
  sessionType: 'private',
  sessionId: DM,
  selfId: '10000',
  userId: OWNER,
  nickname: '主人',
};
const groupMsg: IncomingMessage = {
  content: '随便聊聊',
  platform: 'onebot',
  sessionType: 'group',
  sessionId: GROUP,
  selfId: '10000',
  groupId: '20001',
  userId: '30002',
  nickname: '甲',
};

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  vi.useRealTimers();
});

async function setup(policy: Record<string, unknown>) {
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
    isRetired: () => false,
    getSession: (id: string) => sessions.get(id),
  } as never);
  await app.plugins.register(triggerPolicyPlugin, { audience: 'all', ...policy });
  expect(app.plugins.getPlugin(triggerPolicyPlugin.name)?.state).toBe('active');
  const owners = new Set<string>();
  return {
    injected: () => injected.map(message => message.sessionId),
    owners,
    /** 一条真人消息走 inbound:trigger 相位 */
    send: (message: IncomingMessage) => host.hooks.use.run('inbound:trigger', phaseData(message), async () => {}),
    /** authority 到位：owners 里的账号是 owner */
    provideAuthority: () =>
      host.provide.use(authority, {
        isOwner: (platform: string, userId?: string) => owners.has(`${platform}:${userId}`),
      } as never),
    /** agent 在会话里回了一句：有状态的会话据此重排闲置 */
    agentReplied: (sessionId: string) =>
      host.events.use.emit('outbound:message', { content: '好', sessionId, platform: 'onebot', source: 'agent' }),
  };
}

describe('受众只有 owner 的会话不做闲置注入', () => {
  it('session 档：authority 到位之前建了状态的 owner 私聊，到点不注入、状态删掉；别的会话照常', async () => {
    const h = await setup({
      idleTriggerScope: 'session',
      idleTriggerStyle: 'fixed',
      idleTriggerMinutes: 1,
      idleTriggerJitter: false,
    });
    await h.send(dmMsg);
    await h.send(groupMsg);
    h.owners.add(`onebot:${OWNER}`);
    h.provideAuthority();

    await vi.advanceTimersByTimeAsync(61_000);
    expect(h.injected()).toEqual([GROUP]);

    // 状态删掉了：判不出 owner 之后 agent 在私聊里回话，也不再给它排闲置
    h.owners.clear();
    await h.agentReplied(DM);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(h.injected()).toEqual([GROUP, GROUP]);
  });

  it('platform 档：挑主动开聊的会话时不挑 owner 私聊、删掉它的状态，改挑别的会话', async () => {
    const h = await setup({ idleTriggerScope: 'platform', idleTriggerStrategy: 'fixed', idleTriggerMinutes: 1 });
    // 私聊最久没动：不判房间类别的话每一轮挑的都是它
    await h.send(dmMsg);
    await vi.advanceTimersByTimeAsync(10_000);
    await h.send(groupMsg);
    h.owners.add(`onebot:${OWNER}`);
    h.provideAuthority();

    await vi.advanceTimersByTimeAsync(61_000);
    expect(h.injected()).toEqual([GROUP]);

    // 状态删掉了：判不出 owner 之后，下一轮也不会再挑中私聊
    h.owners.clear();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(h.injected()).toEqual([GROUP, GROUP]);
  });

  it('authority 不在时判不出 owner：私聊按普通一对一照常注入', async () => {
    const h = await setup({
      idleTriggerScope: 'session',
      idleTriggerStyle: 'fixed',
      idleTriggerMinutes: 1,
      idleTriggerJitter: false,
    });
    await h.send(dmMsg);

    await vi.advanceTimersByTimeAsync(61_000);
    expect(h.injected()).toEqual([DM]);
  });
});
