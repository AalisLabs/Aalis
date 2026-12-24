import { expect, it, onTestFinished } from 'vitest';
import { type PlatformAdapter, platform } from '../../packages/api-platform/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { readPages } from '../fixtures/paging.js';
import { provideRooms } from '../fixtures/rooms.js';
import { recordToolCalls } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// OneBot 的列表工具翻页：一次要 200 条，32K 的窗口里（单条结果上限 4800）放不下，少给几条，照 next_offset 翻到底每一条各给一次
// ════════════════════════════════════════════════════════════

const COUNT = 230;
const each = <T>(write: (i: number) => T) => Array.from({ length: COUNT }, (_, i) => write(i));
const REPLIES: Record<string, unknown[]> = {
  get_group_member_list: each(i => ({ user_id: 10_000 + i, nickname: `成员${i}`, card: `名片${i}`, role: 'member' })),
  get_group_list: each(i => ({ group_id: 10_000 + i, group_name: `群${i}`, member_count: 3, max_member_count: 200 })),
  get_friend_list: each(i => ({ user_id: 10_000 + i, nickname: `好友${i}`, remark: `大学同学，备注${i}` })),
};

async function boot() {
  const app = new App({ logger: silentLogger() });
  onTestFinished(() => app.stop());
  await registerHubs(app);
  provideRooms(app);
  const host = app.bind({ provide });
  const { handlers, service } = recordToolCalls();
  host.provide.use(tools, service as never);
  host.provide.use(platform, {
    adapterName: 'onebot',
    platform: 'onebot',
    getConnections: () => [{ id: 'onebot:10001', platform: 'onebot', selfId: '10001', status: 'online' }],
    sendMessage: async () => {},
    callActionAs: async (_selfId: string, action: string) => REPLIES[action],
    getSelfMutes: () =>
      each(i => ({ selfId: '10001', groupId: `${10_000 + i}`, untilTs: 1_700_000_000_000, remainingSec: i })),
  } as PlatformAdapter);
  await app.plugins.register(toolOnebot);
  return (name: string, args: Record<string, unknown>, resultMaxTokens?: number) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`工具 ${name} 未注册`);
    return handler(args, { sessionId: 'onebot:10001:group:20002', platform: 'onebot', resultMaxTokens });
  };
}

it.each([
  ['onebot_get_group_member_list', 'members', 'user_id', 'returned'],
  ['onebot_get_group_list', 'groups', 'group_id', 'returned'],
  ['onebot_get_friend_list', 'friends', 'user_id', 'returned'],
  ['onebot_list_self_mutes', 'mutes', 'groupId', 'count'],
])('%s：一页放不下时少给几条，照 next_offset 翻到底每一条各给一次', async (name, key, id, count) => {
  const call = await boot();
  const seen = await readPages<Record<string, unknown>>(
    offset => call(name, { limit: 200, offset }, 4_800),
    key,
    4_800,
  );
  expect(seen.map(item => String(item[id]))).toEqual(each(i => String(10_000 + i)));
  expect(JSON.parse(await call(name, { limit: 200 }))).toMatchObject({ [count]: 200, next_offset: 200 });
});
