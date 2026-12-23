import { afterEach, describe, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { flowControl } from '../../packages/api-flow-control/src/index.js';
import { gateway, INBOUND_PHASE } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { definePlugin, provide } from '../../packages/core/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import flowControlPlugin from '../../packages/plugin-flow-control/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';

// ════════════════════════════════════════════════════════════
// 被封禁的人（等级为负数）说的话到指令之前为止：不开轮，不跑指令、不当成审批的应答，也不计进触发、碰不到禁言关键词，话照样存下。
// 经真的网关、权限、触发与流控插件走入站相位；agent、存档与指令相位的那一家是记录型替身。
// ════════════════════════════════════════════════════════════

const AT = '<at self id="10000">她</at> ';
const GROUP = 'onebot:10000:group:20001';

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

async function boot() {
  const { app, store } = hostedApp({
    owners: [{ platform: 'onebot', userId: '30009' }],
    plugins: { [triggerPolicyPlugin.name]: { muteKeywords: '闭嘴', intervalMode: 'fixed', fixedInterval: 2 } },
  });
  stops.push(() => app.stop());
  await registerHubs(app);
  const host = app.bind({ provide, gateway, flowControl });
  /** 到了指令相位的 */
  const commanded: string[] = [];
  const received: string[] = [];
  const archived: string[] = [];
  host.provide.use(agent, {
    abort: () => false,
    arrive: async () => undefined,
    handleMessage: async ({ content }: IncomingMessage) => void received.push(content),
  } as never);
  host.provide.use(messageArchive, {
    archiveIncoming: async ({ content }: IncomingMessage) => void archived.push(content),
  } as never);
  const users = {
    version: 5,
    users: { 'onebot:30001': { level: -1 }, 'onebot:30009': { level: -1 }, 'onebot:30002': { level: 0, note: '群友' } },
  };
  host.provide.use(
    storage,
    memoryStorage({ 'data:/users.json': JSON.stringify(users) }).service as unknown as StorageService,
  );
  await registerFromDoc(app, store, authorityPlugin);
  await app.plugins.register(
    definePlugin({
      name: '@test/commands',
      uses: { hooks },
      apply: ({ hooks }) => {
        hooks.use.middleware(INBOUND_PHASE.COMMAND, async ({ message }, next) => {
          commanded.push(message.content);
          await next();
        });
      },
    }),
  );
  for (const plugin of [gatewayPlugin, flowControlPlugin, triggerPolicyPlugin]) {
    await registerFromDoc(app, store, plugin);
    expect(app.plugins.getPlugin(plugin.name)?.state).toBe('active');
  }
  const say = (userId: string, content: string, extra: Partial<IncomingMessage> = {}) =>
    host.gateway.use.ingressMessage({
      content,
      platform: 'onebot',
      sessionId: GROUP,
      sessionType: 'group',
      groupId: '20001',
      userId,
      ...extra,
    });
  return { say, received, archived, commanded, muted: () => host.flowControl.use.isMuted(GROUP) };
}

describe('被封禁的人对她说话', () => {
  it('群里 @ 她、戳她与私聊都不开轮，话照样存下；别人照常', async () => {
    const h = await boot();
    await h.say('30001', `${AT}一`);
    await h.say('30001', '<戳了她>', { noticeType: 'poke' });
    await h.say('30001', '私聊', {
      sessionId: 'onebot:10000:private:30001',
      sessionType: 'private',
      groupId: undefined,
    });
    expect([h.received, h.archived]).toEqual([[], [`${AT}一`, '<戳了她>', '私聊']]);
    await h.say('30002', `${AT}二`);
    expect(h.received).toEqual([`${AT}二`]);
  });

  it('他敲的指令、回的「同意」不到指令相位，不回他，话照样存下', async () => {
    const h = await boot();
    for (const content of ['/help', `${AT}同意`]) await h.say('30001', content);
    expect([h.commanded, h.archived]).toEqual([[], ['/help', `${AT}同意`]]);
    await h.say('30002', '/help');
    expect(h.commanded).toEqual(['/help']);
  });

  it('不算进触发的计数，说禁言关键词也不让她闭嘴；别人说的照常', async () => {
    const h = await boot();
    await h.say('30001', '闭嘴');
    expect(h.muted()).toBe(false);
    await h.say('30002', '甲');
    await h.say('30001', '乙');
    expect(h.received, '数到两条才开口，他那条不算').toEqual([]);
    await h.say('30002', '丙');
    expect(h.received).toEqual(['丙']);
    await h.say('30002', '闭嘴');
    expect(h.muted()).toBe(true);
  });

  it('owner 不看等级；替他跑的定时任务带来源，照常往下走', async () => {
    const h = await boot();
    await h.say('30009', `${AT}一`);
    await h.say('30001', '<到点了>', { source: 'scheduler', sessionType: undefined, groupId: undefined });
    expect(h.received).toEqual([`${AT}一`, '<到点了>']);
  });
});
