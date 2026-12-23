import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, definePlugin, provide } from '../../packages/core/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { storedRoom } from '../fixtures/rooms.js';
import { ONEBOT_TYPES, startSettings } from '../fixtures/session-settings.js';

// ════════════════════════════════════════════════════════════
// 闲置开口之前再问一次还许不许：群的生效范围设成不生效的、私聊的对方被封禁的，两档都不往里开口；改回来、解封之后照常。
// 经真的网关、会话管理、会话设置、指令、权限与触发插件：群友的话走入站相位，生效范围经会话设置改，封禁由 owner 敲 /level。
// agent 是记录型替身，定时器与时钟用假的。
// ════════════════════════════════════════════════════════════

const POLICY = triggerPolicyPlugin.name;
const OWNER = '30009';
const GROUP = 'onebot:10000:group:20001';
const OTHER_GROUP = 'onebot:10000:group:20002';
const PRIVATE = 'onebot:10000:private:30001';
const OWNER_DM = `onebot:10000:private:${OWNER}`;
const MINUTE = 60_000;

let app: App | undefined;
afterEach(async () => {
  await app?.stop();
  app = undefined;
  vi.useRealTimers();
});

/** 两个群、一个私聊与 owner 的私聊；opened 是她主动开口的会话 */
async function setup(policy: Record<string, unknown>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const opened: string[] = [];
  const doubles = definePlugin({
    name: 'zz-doubles',
    uses: { provide },
    apply: ({ provide }) => {
      provide.use(storage, memoryStorage(new Map()));
      provide.use(agent, {
        abort: () => false,
        idle: async () => undefined,
        arrive: async () => undefined,
        handleMessage: async (message: IncomingMessage) => {
          if (message.triggerType === 'idle') opened.push(message.sessionId);
        },
      } as never);
    },
  });
  const started = await startSettings({
    doc: {
      owners: [{ platform: 'onebot', userId: OWNER }],
      plugins: { [POLICY]: { idleTriggerMinutes: 10, idleTriggerStyle: 'fixed', idleTriggerJitter: false, ...policy } },
    },
    stored: Object.fromEntries([GROUP, OTHER_GROUP, PRIVATE, OWNER_DM].map(id => [id, storedRoom(id)])),
    adapters: [{ platform: 'onebot', sessionTypes: ONEBOT_TYPES, canHandle: async () => true }],
    first: [doubles, gatewayPlugin],
    plugins: [authorityPlugin, commandsPlugin, triggerPolicyPlugin],
  });
  app = started.app;
  const host = started.app.bind({ gateway });
  const say = (sessionId: string, userId: string, content = '随便聊聊') => {
    const [, selfId, sessionType, target] = sessionId.split(':');
    return host.gateway.use.ingressMessage({
      content,
      sessionId,
      platform: 'onebot',
      selfId,
      sessionType,
      ...(sessionType === 'group' ? { groupId: target } : {}),
      userId,
    });
  };
  return {
    opened,
    say,
    level: (userId: string, level: number) => say(OWNER_DM, OWNER, `/level onebot:${userId} ${level}`),
    audience: (sessionId: string, value: string) =>
      started.admin.update({ sessionId } as never, { plugin: POLICY, key: 'audience', value } as never),
  };
}
const pass = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * MINUTE);

describe('session 档', () => {
  it.each([
    ['群改成不生效', GROUP, 'off'],
    ['私聊改成只管多方房间', PRIVATE, 'multiParty'],
  ])('%s：不再往里开口；改回来从那时起算', async (_name, room, value) => {
    const h = await setup({ idleTriggerScope: 'session', audience: 'all' });
    await h.say(room, '30001');
    await h.audience(room, value);
    await pass(25);
    expect(h.opened).toEqual([]);
    await h.audience(room, 'all');
    await pass(9);
    expect(h.opened).toEqual([]);
    await pass(1);
    expect(h.opened).toEqual([room]);
  });

  it('私聊的对方被封禁：不再往里开口；解封之后他再说话，照常', async () => {
    const h = await setup({ idleTriggerScope: 'session', audience: 'all' });
    await h.say(PRIVATE, '30001');
    await h.level('30001', -1);
    await pass(25);
    expect(h.opened).toEqual([]);
    await h.level('30001', 0);
    await h.say(PRIVATE, '30001');
    await pass(10);
    expect(h.opened).toEqual([PRIVATE]);
  });

  it('群里有人被封禁、有个被封禁的账号与群同号：照常往群里开口', async () => {
    const h = await setup({ idleTriggerScope: 'session' });
    await h.say(GROUP, '30001');
    for (const userId of ['30001', '20001']) await h.level(userId, -1);
    await pass(10);
    expect(h.opened).toEqual([GROUP]);
  });
});

describe('platform 档', () => {
  it('不挑生效范围改成不生效的群，改挑别的', async () => {
    const h = await setup({ idleTriggerScope: 'platform' });
    await h.say(GROUP, '30002');
    await pass(1);
    await h.say(OTHER_GROUP, '30002');
    await h.audience(GROUP, 'off');
    await pass(10);
    expect(h.opened).toEqual([OTHER_GROUP]);
  });

  it('不生效期间群里有人说话：改回来不当成一直没人说话，当即插进去', async () => {
    const h = await setup({ idleTriggerScope: 'platform' });
    await h.say(GROUP, '30002');
    await h.audience(GROUP, 'off');
    await pass(19);
    await h.say(GROUP, '30002');
    await h.audience(GROUP, 'multiParty');
    await pass(2);
    expect(h.opened).toEqual([]);
  });

  it('不挑对方被封禁的私聊，改挑别的', async () => {
    const h = await setup({ idleTriggerScope: 'platform', audience: 'all' });
    await h.say(PRIVATE, '30001');
    await pass(1);
    await h.say(GROUP, '30002');
    await h.level('30001', -1);
    await pass(10);
    expect(h.opened).toEqual([GROUP]);
  });
});
