import { afterEach, describe, expect, it } from 'vitest';
import { type PlatformAdapter, platform } from '../../packages/api-platform/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { provideRooms } from '../fixtures/rooms.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// tool-onebot 与可选依赖的上线顺序无关：OneBot 工具只在出现 OneBot 平台时注册，但适配器可能在它激活之后才上线，
// 且作为 platform 的非胜者上线（follow 不触发）：平台出现时补注册一次，之后不重复。会话管理不在时，要按会话记录找会话、
// 取当前会话的群的工具报没有会话管理服务。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10001:group:20002';

const booted: App[] = [];

afterEach(async () => {
  for (const app of booted.splice(0)) await app.stop();
});

/** 让服务变更的 watch 等异步通知落地 */
const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

function adapter(name: string): PlatformAdapter {
  return { adapterName: name, platform: name, getConnections: () => [], sendMessage: async () => {} };
}

/** 真实 App；tools 由宿主提供桩实现，记下注册的工具名与注册调用次数；rooms 时会话管理是按旧写法 id 找房间的替身 */
async function setup({ rooms = true }: { rooms?: boolean } = {}) {
  const app = new App({ logger: silentLogger() });
  await registerHubs(app);
  booted.push(app);
  if (rooms) provideRooms(app);
  const host = app.bind({ provide });

  const registered = new Set<string>();
  const registerCalls: string[] = [];
  const handlers = new Map<string, RegisteredTool['handler']>();
  host.provide.use(tools, {
    register(tool: Omit<RegisteredTool, 'pluginName'>) {
      const name = tool.definition.function.name;
      registered.add(name);
      registerCalls.push(name);
      handlers.set(name, tool.handler);
      return () => void registered.delete(name);
    },
    registerGroup: () => () => {},
  } as never);
  const onebotTools = () => [...registered].filter(name => name.startsWith('onebot_'));

  return { app, host, registerCalls, handlers, onebotTools };
}

describe('tool-onebot 平台闸可重入', () => {
  it('OneBot 适配器在本插件激活之后才上线、且不是 platform 胜者：工具随后注册', async () => {
    const { app, host, onebotTools } = await setup();
    // 同一激活登记两家：各给一个条目 id，list() 才分得清
    host.provide.use(platform, adapter('cli'), { entryId: 'adapter-cli' });
    await app.plugins.register(toolOnebot);
    expect(onebotTools()).toEqual([]);

    host.provide.use(platform, adapter('onebot'), { entryId: 'adapter-onebot' });
    await flush();
    expect(onebotTools()).toEqual(expect.arrayContaining(['onebot_group_ban', 'onebot_resolve_session_id']));
  });

  it('OneBot 平台再次注册时不重复注册工具', async () => {
    const { app, host, registerCalls } = await setup();
    host.provide.use(platform, adapter('onebot'));
    await app.plugins.register(toolOnebot);
    const count = registerCalls.length;
    expect(count).toBeGreaterThan(0);

    host.provide.use(platform, adapter('onebot'));
    await flush();
    expect(registerCalls).toHaveLength(count);
  });
});

describe('tool-onebot 在适配器缺非契约扩展时报错', () => {
  it('缺 getSentMessages / getSelfMutes：报错、不发 delete_msg，原因不归因于「版本」', async () => {
    const { app, host, handlers } = await setup();
    const actions: string[] = [];
    host.provide.use(platform, {
      ...adapter('onebot'),
      callAction: async (_sessionId: string, action: string) => {
        actions.push(action);
        return {};
      },
    });
    await app.plugins.register(toolOnebot);

    const recallSelf = handlers.get('onebot_recall_self');
    const listSelfMutes = handlers.get('onebot_list_self_mutes');
    if (!recallSelf || !listSelfMutes) throw new Error('OneBot 工具未注册');

    const failure = (run: Promise<unknown>) =>
      run.then(
        () => '',
        (err: Error) => err.message,
      );
    const ctx = toolContext({ sessionId: GROUP, platform: 'onebot' });
    const recalled = await failure(recallSelf({}, ctx));
    expect(actions).toEqual([]);
    expect(recalled).toContain('onebot_delete_msg');
    expect(recalled).not.toContain('版本');

    const mutes = await failure(listSelfMutes({}, ctx));
    expect(mutes).toContain('getSelfMutes');
    expect(mutes).not.toContain('版本');
  });
});

describe('onebot_list_self_mutes', () => {
  it('分页的键名与别的 OneBot 工具一样是 has_more：没列完为 true，列到头为 false', async () => {
    const { app, host, handlers } = await setup();
    const muted = [60, 120].map(remainingSec => ({
      selfId: '10001',
      groupId: `2000${remainingSec}`,
      untilTs: 1_700_000_000_000 + remainingSec * 1000,
      remainingSec,
    }));
    host.provide.use(platform, { ...adapter('onebot'), getSelfMutes: () => muted } as PlatformAdapter);
    await app.plugins.register(toolOnebot);
    const page = async (args: Record<string, unknown>) =>
      JSON.parse(
        (await handlers.get('onebot_list_self_mutes')?.(args, toolContext({ sessionId: GROUP }))) as string,
      ) as Record<string, unknown>;

    const first = await page({ limit: 1 });
    expect(first).toMatchObject({ total: 2, count: 1, has_more: true });
    expect(first).not.toHaveProperty('hasMore');
    expect(await page({ limit: 1, offset: 1 })).toMatchObject({ count: 1, has_more: false });
  });
});

describe('tool-onebot 专属历史工具开关', () => {
  it('sessionHistory.enabled=false：专属历史工具不注册，其它工具照常', async () => {
    const { app, host, onebotTools } = await setup();
    host.provide.use(platform, adapter('onebot'));
    await app.plugins.register(toolOnebot, { sessionHistory: { enabled: false } });
    expect(onebotTools()).toContain('onebot_group_ban');
    expect(onebotTools()).not.toContain('onebot_get_session_history');
    expect(onebotTools()).not.toContain('onebot_resolve_session_id');
  });
});

describe('会话管理不在', () => {
  it('按群号找会话、取当前会话的群的工具报没有会话管理服务，不发动作', async () => {
    const { app, host, handlers } = await setup({ rooms: false });
    const actions: string[] = [];
    host.provide.use(platform, {
      ...adapter('onebot'),
      getConnections: () => [{ id: 'onebot:10001', platform: 'onebot', selfId: '10001', status: 'online' }],
      callActionAs: async (_selfId: string, action: string) => {
        actions.push(action);
        return {};
      },
    } as PlatformAdapter);
    await app.plugins.register(toolOnebot);
    const call = (name: string, args: Record<string, unknown>) => {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`工具 ${name} 未注册`);
      return Promise.resolve(handler(args, toolContext({ sessionId: GROUP, platform: 'onebot' })));
    };

    await expect(call('onebot_resolve_session_id', { target_type: 'group', target_id: '20002' })).rejects.toThrow(
      '没有会话管理服务，找不到群 20002的会话，请启用 @aalis/plugin-session-manager',
    );
    await expect(call('onebot_get_group_info', {})).rejects.toThrow('没有会话管理服务');
    await expect(call('onebot_get_recent_msgs', {})).rejects.toThrow('没有会话管理服务');
    expect(actions).toEqual([]);
  });
});
