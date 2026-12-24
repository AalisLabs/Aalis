import { expect, it, onTestFinished } from 'vitest';
import { type PlatformAdapter, platform } from '../../packages/api-platform/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { provideRooms } from '../fixtures/rooms.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 同一步里先发话，再做了之后就发不出的事（退群、删好友、撤回要转的那条）：动作按叫的先后发给实现端，前一次晚一会儿才批的时候后一次
// 也等；先把附件取进会话再看会话的附件：取完才看。真的工具注册表与 OneBot 工具，平台与守卫是替身。
// ════════════════════════════════════════════════════════════

type Call = readonly [name: string, args: Record<string, unknown>];
const messages = [{ content: '再见' }];

it.each<[string, Call, Call, string[]]>([
  [
    '往群里发一段再退群',
    ['onebot_send_forward_msg', { messages, group_id: '20002' }],
    ['onebot_leave_group', { group_id: '20002' }],
    ['send_group_forward_msg', 'set_group_leave'],
  ],
  [
    '给好友发一段再删好友',
    ['onebot_send_forward_msg', { messages, user_id: '30001' }],
    ['onebot_delete_friend', { user_id: '30001' }],
    ['send_private_forward_msg', 'delete_friend'],
  ],
  [
    '把一条消息转到别的群再撤回它',
    ['onebot_forward_single_msg', { message_id: '77', group_id: '20003' }],
    ['onebot_delete_msg', { message_id: '77' }],
    ['forward_group_single_msg', 'delete_msg'],
  ],
  [
    '取一个消息附件再看会话的附件',
    ['onebot_download_attachment', { message_id: '77' }],
    ['zz_list', {}],
    ['fetchMessageAttachment', 'zz_list'],
  ],
  [
    '取一个群文件再看会话的附件',
    ['onebot_download_group_file', { file_id: 'f1', name: '示例.txt' }],
    ['zz_list', {}],
    ['fetchGroupFile', 'zz_list'],
  ],
])('%s', async (_what, first, second, expected) => {
  const sent: string[] = [];
  const registry = makeToolRegistry(silentLogger());
  registry.setExecutionGuard(async ({ name }) => {
    if (name === first[0]) await new Promise(resolve => setTimeout(resolve, 30));
    return { ok: true };
  });
  // 只读、可以同时做的
  registry.register(
    {
      definition: {
        type: 'function',
        function: { name: 'zz_list', description: '列附件', parameters: { type: 'object', properties: {} } },
      },
      policy: { level: 0, confirm: false },
      parallel: true,
      handler: async () => {
        sent.push('zz_list');
        return 'ok';
      },
    },
    'zz-reader',
    '',
  );
  const fetched = (what: string) => async () => {
    await new Promise(resolve => setTimeout(resolve, 30));
    sent.push(what);
    return 'attachments:/zz';
  };
  const app = new App({ logger: silentLogger() });
  onTestFinished(() => app.stop());
  await registerHubs(app);
  provideRooms(app);
  const host = app.bind({ provide });
  host.provide.use(tools, {
    register: (tool: Omit<RegisteredTool, 'pluginName'>) => registry.register(tool, toolOnebot.name, ''),
    registerGroup: () => () => {},
  } as never);
  host.provide.use(platform, {
    adapterName: 'onebot',
    platform: 'onebot',
    getConnections: () => [{ id: 'onebot:10001', platform: 'onebot', selfId: '10001', status: 'online' }],
    callActionAs: async (_selfId: string, action: string) => {
      if (action === 'get_msg')
        return { message_id: 77, message_type: 'group', group_id: 20002, user_id: 1, message: [], time: 1 };
      sent.push(action);
      return { message_id: 1 };
    },
    fetchMessageAttachment: fetched('fetchMessageAttachment'),
    fetchGroupFile: fetched('fetchGroupFile'),
  } as unknown as PlatformAdapter);
  await app.plugins.register(toolOnebot);
  const request = { sessionId: 'onebot:10001:group:20002', platform: 'onebot', turnId: 't', inbound: {} };
  await Promise.all(
    [first, second].map(([name, args]) => registry.execute(name, args, toolRequest({ ...request, callId: name }))),
  );
  expect(sent).toEqual(expected);
});
