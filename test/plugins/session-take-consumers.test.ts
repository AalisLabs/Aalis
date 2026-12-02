import { afterEach, describe, expect, it } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { memory as memoryService } from '../../packages/api-memory/src/index.js';
import { type PlatformAdapter, platform } from '../../packages/api-platform/src/index.js';
import { roomAddressOf, type SessionManagerService } from '../../packages/api-session-manager/src/index.js';
import type { SessionSettingsAdmin } from '../../packages/api-session-settings/src/index.js';
import {
  type RegisteredTool,
  type ToolCallContext,
  type ToolCallRequest,
  tools,
} from '../../packages/api-tools/src/index.js';
import { App, definePlugin, logger, provide, services } from '../../packages/core/src/index.js';
import { assemblePromptContributions } from '../../packages/plugin-agent/src/prompt-assembly.js';
import memoryHistory from '../../packages/plugin-memory-history/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import sessionTools from '../../packages/plugin-tool-session/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { seedRooms, storedRoom } from '../fixtures/rooms.js';
import { ONEBOT_TYPES, sessionValuesPlugin, startSettings } from '../fixtures/session-settings.js';
import { toolContext } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// 取别的会话的东西，消费方只调会话管理的规则（契约的包装函数），不看是谁要取；工具经工具调用上下文的 approveFor 问，照它的结论。
// 范围取默认（同平台），另有几条只把取的一方或只把目标的本会话层设成本会话：范围按取的一方判。
// - 读历史的两个工具都经会话历史服务的 getHistory；拒绝时服务回 { error: 原因 }，session_get_history 照交，
//   onebot_get_session_history 报错
// - onebot_get_msg 取到的消息按它所在的窗口找会话过规则；判不出对端的（她自己发的私聊消息）按判不出拒绝，那个窗口还没有会话的
//   报错，不放行时报错
// - onebot_recall_self 指定的目标会话过规则，不放行时在读发出记录之前报错：报错里没有她在那里说的话，也不撤回；指定的群或人还
//   没有会话时同样报错
// - onebot_get_forward_msg 取的转发按收到它的会话过规则，有一个过得了就行：命中适配器缓存的与没展开过、要按 id 当场获取的一样，
//   当场获取的过了才获取；没记会话的（从没收到过的、别的适配器交回的原始数据）按判不出拒绝
// - 跨会话历史：被动注入与 recent_messages 同一种判法。查询超取后逐条过规则，被拒的再多也不占名额
// ════════════════════════════════════════════════════════════

const SELF = '10000';
const G1 = `onebot:${SELF}:group:20001`;
const G2 = `onebot:${SELF}:group:20002`;
const PB = `onebot:${SELF}:private:30002`;
/** owner 在 onebot 上与她的私聊 */
const PO = `onebot:${SELF}:private:39999`;
/** 不在会话表里的私聊 */
const P9 = `onebot:${SELF}:private:30009`;
/** 别的平台的群 */
const X1 = 'chat2:777:group:40001';
const A = { platform: 'onebot', userId: '30001' };
/** 平台替身认得的账号：工具的平台动作按账号找实例（OneBot 适配器的扩展 callActionAs） */
const ACCOUNT = [{ id: `onebot:${SELF}`, platform: 'onebot', selfId: SELF, status: 'online' as const }];
const OWNER = { platform: 'onebot', userId: '39999' };

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 只记下工具的处理函数的工具服务 */
function toolRecorder() {
  const handlers = new Map<string, RegisteredTool['handler']>();
  const plugin = definePlugin({
    name: 'zz-tools',
    uses: { provide },
    apply: ({ provide }) => {
      provide.use(tools, {
        register(tool: Omit<RegisteredTool, 'pluginName'>) {
          handlers.set(tool.definition.function.name, tool.handler);
          return () => void handlers.delete(tool.definition.function.name);
        },
        registerGroup: () => () => {},
      } as never);
    },
  });
  const call = async (name: string, args: Record<string, unknown>, ctx: ToolCallContext) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`工具 ${name} 未注册`);
    return String(await handler(args, ctx));
  };
  return { plugin, call };
}

/** 经会话设置的管理面把这些会话本会话层的取用范围设成本会话 */
async function scopeToSession(admin: SessionSettingsAdmin, sessionIds: readonly string[]) {
  for (const sessionId of sessionIds) {
    await admin.update({ sessionId }, { plugin: sessionManagerPlugin.name, key: 'takeScope', value: 'session' });
  }
}

describe('读历史的工具与 onebot_get_msg 过规则', () => {
  /** onebot_get_msg 按 message_id 取到的消息 */
  const MESSAGES: Record<string, Record<string, unknown>> = {
    101: { message_type: 'group', group_id: 20001, sender: { user_id: 30002 }, message: '<群里的>' },
    102: { message_type: 'private', sender: { user_id: 30002 }, message: '<B 的私聊里的>' },
    104: { message_type: 'private', sender: { user_id: Number(SELF) }, message: '<她发的私聊消息>' },
    105: { message_type: 'private', sender: { user_id: 30009 }, message: '<会话表里没有的私聊里的>' },
  };

  /** sessionScoped 里的会话本会话层的取用范围设成本会话；approveFor 给了时代替工具调用上下文的取用判定 */
  async function setup(sessionScoped: string[] = [], approveFor?: ToolCallContext['approveFor']) {
    const recorder = toolRecorder();
    const started = await startSettings({
      adapters: [
        {
          platform: 'onebot',
          sessionTypes: ONEBOT_TYPES,
          getConnections: () => ACCOUNT,
          callActionAs: async (_selfId: string, action: string, params: Record<string, unknown>) => {
            if (action !== 'get_msg') throw new Error(`没有动作 ${action}`);
            return MESSAGES[String(params.message_id)];
          },
        } as Partial<PlatformAdapter>,
      ],
      owners: [OWNER],
      stored: Object.fromEntries([G1, PB, X1].map(id => [id, storedRoom(id)])),
      first: [recorder.plugin],
      plugins: [sessionTools, toolOnebot],
    });
    apps.push(started.app);
    await scopeToSession(started.admin, sessionScoped);
    const ctx = toolContext({ sessionId: G1, platform: 'onebot', userId: A.userId });
    const callCtx = approveFor ? { ...ctx, approveFor } : ctx;
    return { call: (name: string, args: Record<string, unknown>) => recorder.call(name, args, callCtx) };
  }

  it('session_get_history 与 onebot_get_session_history：群里读同平台别人的私聊放行；别的平台的回原因，还没有会话的报错', async () => {
    const { call } = await setup();
    expect(JSON.parse(await call('session_get_history', { session_id: PB }))).toMatchObject({ ok: true });
    expect(JSON.parse(await call('session_get_history', { session_id: X1 }))).toEqual({
      error: expect.stringContaining('同平台'),
    });
    const onebot = (targetId: string) =>
      call('onebot_get_session_history', { target_type: 'private', target_id: targetId });
    expect(JSON.parse(await onebot('30002'))).toMatchObject({ ok: true, sessionId: PB });
    await expect(onebot('30009')).rejects.toThrow('还没有会话');
  });

  it('onebot_get_msg：本群与同平台别人私聊里的照常；她自己发的私聊消息、没有会话的私聊里的判不出，报错不带原文与号码', async () => {
    const { call } = await setup();
    const get = (id: number) => call('onebot_get_msg', { message_id: String(id) });
    expect(JSON.parse(await get(101))).toMatchObject({ message: '<群里的>' });
    expect(JSON.parse(await get(102))).toMatchObject({ message: '<B 的私聊里的>' });
    const refused = (id: number) =>
      get(id).then(
        () => '',
        (err: Error) => err.message,
      );
    const unknown = await refused(105);
    expect(unknown).toContain('判不出');
    expect(unknown).not.toContain('<会话表里没有的私聊里的>');
    expect(unknown).not.toContain('30009');
    const own = await refused(104);
    expect(own).toContain('判不出');
    expect(own).not.toContain('<她发的私聊消息>');
  });

  it('范围按取的一方判：群的本会话层设成本会话时读同平台私聊的历史与消息都回限于本会话，报错不带原文；只把私聊设成本会话时群照常取', async () => {
    const scoped = await setup([G1]);
    expect(JSON.parse(await scoped.call('session_get_history', { session_id: PB }))).toEqual({
      error: expect.stringContaining('限于本会话'),
    });
    const refused = await scoped.call('onebot_get_msg', { message_id: '102' }).then(
      () => '',
      (err: Error) => err.message,
    );
    expect(refused).toContain('限于本会话');
    expect(refused).not.toContain('<B 的私聊里的>');
    const target = await setup([PB]);
    expect(JSON.parse(await target.call('session_get_history', { session_id: PB }))).toMatchObject({ ok: true });
    expect(JSON.parse(await target.call('onebot_get_msg', { message_id: '102' }))).toMatchObject({
      message: '<B 的私聊里的>',
    });
  });

  it('取用判定拒绝时两个工具照它拒绝，回它给的原因', async () => {
    const { call } = await setup([], async () => ({ ok: false, reason: '<取用判定给的原因>' }));
    expect(JSON.parse(await call('session_get_history', { session_id: PB }))).toEqual({ error: '<取用判定给的原因>' });
    await expect(call('onebot_get_msg', { message_id: '102' })).rejects.toThrow('<取用判定给的原因>');
  });
});

describe('onebot_recall_self 过规则', () => {
  /** 她在各会话里近期发出的消息 */
  const SENT: Record<string, Array<{ messageId: string; ts: number; preview: string }>> = {
    [G1]: [{ messageId: '201', ts: 0, preview: '<群里她说的>' }],
    [PB]: [{ messageId: '203', ts: 0, preview: '<B 私聊里她说的>' }],
    [P9]: [{ messageId: '209', ts: 0, preview: '<会话表里没有的私聊里她说的>' }],
  };

  /** sessionScoped 里的会话本会话层的取用范围设成本会话；approveFor 给了时代替工具调用上下文的取用判定 */
  async function setup(sessionScoped: string[] = [], approveFor?: ToolCallContext['approveFor']) {
    const recorder = toolRecorder();
    const deleted: unknown[] = [];
    const asked: string[] = [];
    /** 启动之后的会话管理：适配器按会话记录认领 onebot 的房间 */
    let sm: SessionManagerService | undefined;
    // getSentMessages 与 callActionAs 是 OneBot 适配器的扩展方法，不在平台契约里
    const adapter = {
      platform: 'onebot',
      sessionTypes: ONEBOT_TYPES,
      canHandle: (id: string) => roomAddressOf(sm?.getSession(id))?.platform === 'onebot',
      getConnections: () => ACCOUNT,
      callActionAs: async (_selfId: string, action: string, params: Record<string, unknown>) => {
        if (action !== 'delete_msg') throw new Error(`没有动作 ${action}`);
        deleted.push(params.message_id);
        return null;
      },
      getSentMessages: (sessionId: string) => {
        asked.push(sessionId);
        return SENT[sessionId] ?? [];
      },
    } as Partial<PlatformAdapter>;
    const started = await startSettings({
      adapters: [adapter],
      owners: [OWNER],
      stored: Object.fromEntries([G1, PB].map(id => [id, storedRoom(id)])),
      first: [recorder.plugin],
      plugins: [toolOnebot],
    });
    apps.push(started.app);
    sm = started.sm;
    await scopeToSession(started.admin, sessionScoped);
    const ctx = toolContext({ sessionId: G1, platform: 'onebot', userId: A.userId });
    const callCtx = approveFor ? { ...ctx, approveFor } : ctx;
    return {
      deleted,
      asked,
      call: (args: Record<string, unknown>) => recorder.call('onebot_recall_self', args, callCtx),
    };
  }

  it('本会话与同平台别人的私聊照常撤回；还没有会话的私聊报错，不读发出记录、不撤回，报错不带她在那里说的话', async () => {
    const { call, deleted, asked } = await setup();
    expect(await call({})).toContain('<群里她说的>');
    expect(await call({ user_id: '30002' })).toContain('<B 私聊里她说的>');
    expect(deleted).toEqual([201, 203]);
    const refused = await call({ user_id: '30009' }).then(
      () => '',
      (err: Error) => err.message,
    );
    expect(refused).toContain('还没有会话');
    expect(refused).not.toContain('<会话表里没有的私聊里她说的>');
    expect(deleted).toEqual([201, 203]);
    expect(asked).not.toContain(P9);
  });

  it('范围按取的一方判：群的本会话层设成本会话时撤回同平台私聊里的回限于本会话、不撤回；只把私聊设成本会话时照常撤回', async () => {
    const scoped = await setup([G1]);
    const refused = await scoped.call({ user_id: '30002' }).then(
      () => '',
      (err: Error) => err.message,
    );
    expect(refused).toContain('限于本会话');
    expect(refused).not.toContain('<B 私聊里她说的>');
    expect(scoped.deleted).toEqual([]);
    const target = await setup([PB]);
    expect(await target.call({ user_id: '30002' })).toContain('<B 私聊里她说的>');
  });

  it('取用判定拒绝时照它拒绝：回它给的原因，不读发出记录、不撤回', async () => {
    const { call, deleted, asked } = await setup([], async () => ({ ok: false, reason: '<取用判定给的原因>' }));
    await expect(call({ user_id: '30002' })).rejects.toThrow('<取用判定给的原因>');
    expect(deleted).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe('onebot_get_forward_msg 过规则', () => {
  /** 适配器缓存里的转发：收到它的会话与原文 */
  const entry = (sessionIds: string[], fullText: string) => ({
    __aalisForwardEntry: true,
    fullText,
    summary: null,
    count: 1,
    participants: ['甲(30002)'],
    sessionIds,
  });
  /** 没展开过的转发：收到它的会话与按 id 当场获取的办法，当场获取的记下 id */
  const pulled: string[] = [];
  const receipt = (id: string, sessionIds: string[], text: string) => ({
    __aalisForwardReceipt: true,
    sessionIds,
    fetch: async () => {
      pulled.push(id);
      return { messages: [{ type: 'node', data: { nickname: '甲', content: text } }] };
    },
  });
  const FORWARDS: Record<string, unknown> = {
    'F-g2': entry([G2], '<别的群收到的>'),
    'F-b': entry([PB], '<B 私聊里收到的>'),
    'F-x': entry([X1], '<别的平台收到的>'),
    'F-both': entry([X1, G2], '<两处都收到的>'),
    'F-none': entry([], '<没记会话的>'),
    'R-b': receipt('R-b', [PB], '<B 私聊里现拉的>'),
    'R-x': receipt('R-x', [X1], '<别的平台现拉的>'),
    'R-none': receipt('R-none', [], '<没收到过的>'),
    raw: { messages: [{ type: 'node', data: { nickname: '甲', content: '<原始数据>' } }] },
  };

  /** sessionScoped 里的会话本会话层的取用范围设成本会话；approveFor 给了时代替工具调用上下文的取用判定 */
  async function setup(sessionScoped: string[] = [], approveFor?: ToolCallContext['approveFor']) {
    const recorder = toolRecorder();
    const started = await startSettings({
      adapters: [
        {
          platform: 'onebot',
          sessionTypes: ONEBOT_TYPES,
          getConnections: () => ACCOUNT,
          callActionAs: async (_selfId: string, action: string, params: Record<string, unknown>) => {
            if (action !== 'get_forward_msg') throw new Error(`没有动作 ${action}`);
            return FORWARDS[String(params.id)];
          },
        } as Partial<PlatformAdapter>,
      ],
      owners: [OWNER],
      stored: Object.fromEntries([G1, G2, PB, X1].map(id => [id, storedRoom(id)])),
      first: [recorder.plugin],
      plugins: [toolOnebot],
    });
    apps.push(started.app);
    await scopeToSession(started.admin, sessionScoped);
    const ctx = toolContext({ sessionId: G1, platform: 'onebot', userId: A.userId });
    const callCtx = approveFor ? { ...ctx, approveFor } : ctx;
    return (id: string) => recorder.call('onebot_get_forward_msg', { id }, callCtx);
  }

  it('别的群、同平台别人私聊里收到的与几处之一过得了的照常；只在别的平台收到的回原因，没记会话的判不出，报错不带原文', async () => {
    const get = await setup();
    expect(await get('F-g2')).toContain('<别的群收到的>');
    expect(await get('F-b')).toContain('<B 私聊里收到的>');
    expect(await get('F-both')).toContain('<两处都收到的>');
    const refused = (id: string) =>
      get(id).then(
        () => '',
        (err: Error) => err.message,
      );
    const elsewhere = await refused('F-x');
    expect(elsewhere).toContain('同平台');
    expect(elsewhere).not.toContain('<别的平台收到的>');
    const none = await refused('F-none');
    expect(none).toContain('判不出');
    expect(none).not.toContain('<没记会话的>');
  });

  it('没展开过、要按 id 当场获取的：同平台别人私聊里收到的过了才获取；只在别的平台收到的回原因、不拉；没收到过的与原始数据判不出', async () => {
    const get = await setup();
    pulled.length = 0;
    expect(await get('R-b')).toContain('<B 私聊里现拉的>');
    const refused = (id: string) =>
      get(id).then(
        () => '',
        (err: Error) => err.message,
      );
    expect(await refused('R-x')).toContain('同平台');
    expect(await refused('R-none')).toContain('判不出');
    const raw = await refused('raw');
    expect(raw).toContain('判不出');
    expect(raw).not.toContain('<原始数据>');
    expect(pulled).toEqual(['R-b']);
  });

  it('范围按取的一方判：群的本会话层设成本会话时别的群收到的回限于本会话，报错不带原文；只把那个群设成本会话时照常', async () => {
    const scoped = await setup([G1]);
    const refused = await scoped('F-g2').then(
      () => '',
      (err: Error) => err.message,
    );
    expect(refused).toContain('限于本会话');
    expect(refused).not.toContain('<别的群收到的>');
    const target = await setup([G2]);
    expect(await target('F-g2')).toContain('<别的群收到的>');
  });

  it('取用判定拒绝时照它拒绝：缓存里的不交原文，没展开过的不拉', async () => {
    const get = await setup([], async () => ({ ok: false, reason: '<取用判定给的原因>' }));
    pulled.length = 0;
    await expect(get('F-g2')).rejects.toThrow('<取用判定给的原因>');
    await expect(get('R-b')).rejects.toThrow('<取用判定给的原因>');
    expect(pulled).toEqual([]);
  });
});

describe('跨会话历史过规则', () => {
  /** config 是历史记忆的配置；sessionScoped 里的会话本会话层的取用范围是本会话（会话设置的替身） */
  async function setup(config: Record<string, unknown> = {}, sessionScoped: string[] = []) {
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, services });
    const assembly = app.bind({ contributions, logger });
    await app.plugin(memoryInMemory);
    const memory = host.services.use.get(memoryService);
    if (!memory) throw new Error('memory 服务未就绪');
    await seedRooms(memory, { [G1]: '<群一>', [G2]: '<群二>', [PB]: '<B>', [PO]: '<owner>', [X1]: '<别的平台的群>' });
    host.provide.use(platform, {
      adapterName: 'onebot',
      platform: 'onebot',
      sessionTypes: ONEBOT_TYPES,
      getConnections: () => [],
      sendMessage: async () => {},
    });
    host.provide.use(authority, {
      isOwner: (p: string, u?: string) => p === OWNER.platform && u === OWNER.userId,
    } as never);
    const recorder = toolRecorder();
    await app.plugin(recorder.plugin);
    await app.plugin(sessionValuesPlugin(Object.fromEntries(sessionScoped.map(id => [id, { takeScope: 'session' }]))));
    await app.plugin(sessionManagerPlugin);
    await app.plugin(memoryHistory, { maxAgeMinutes: 0, ...config });
    for (const name of [sessionManagerPlugin.name, memoryHistory.name]) {
      const state = app.plugins.getPlugin(name)?.state;
      if (state !== 'active') throw new Error(`${name} 未激活（state=${state}）`);
    }
    let ts = Date.now() - 60_000;
    const save = async (sessionId: string, content: string, platform = 'onebot') =>
      memory.saveMessage(sessionId, { role: 'user', content, timestamp: ts++, metadata: { platform } });
    const passive = async (): Promise<string> => {
      const messages: Message[] = [{ role: 'user', content: 'now' }];
      await assemblePromptContributions(assembly, { messages, sessionId: G1, platform: 'onebot' }, []);
      const block = messages.find(m => String(m.metadata?.injector ?? '').endsWith('/memory-history'));
      return typeof block?.content === 'string' ? block.content : '';
    };
    const recent = (ctx: Partial<ToolCallRequest> = {}) =>
      recorder.call('recent_messages', {}, toolContext({ sessionId: G1, platform: 'onebot', ...ctx }));
    return { save, passive, recent };
  }

  it('群里：被动注入与 recent_messages 都带上同平台别的群与私聊的近期原文，别的平台的不带', async () => {
    const { save, passive, recent } = await setup();
    await save(G2, '<群二原文>');
    await save(PO, '<owner 私聊原文>');
    await save(PB, '<B 私聊原文>');
    await save(X1, '<别的平台原文>', 'chat2');
    for (const out of [await passive(), await recent({ userId: A.userId })]) {
      expect(out).toContain('<群二原文>');
      expect(out).toContain('<owner 私聊原文>');
      expect(out).toContain('<B 私聊原文>');
      expect(out).not.toContain('<别的平台原文>');
    }
  });

  it('范围按取的一方判：群的本会话层设成本会话时被动注入与 recent_messages 都不带同平台别的群的，只把那个群设成本会话时照带', async () => {
    const scoped = await setup({}, [G1]);
    await scoped.save(G2, '<群二原文>');
    for (const out of [await scoped.passive(), await scoped.recent({ userId: A.userId })]) {
      expect(out).not.toContain('<群二原文>');
    }
    const target = await setup({}, [G2]);
    await target.save(G2, '<群二原文>');
    for (const out of [await target.passive(), await target.recent({ userId: A.userId })]) {
      expect(out).toContain('<群二原文>');
    }
  });

  it('逐条过：每会话上限为 0、别的平台的刷屏时照样取满上限条同平台的消息', async () => {
    const { save, passive } = await setup({ limit: 3, perSessionLimit: 0 });
    for (const i of [1, 2, 3]) await save(G2, `<群二第${i}条>`);
    for (let i = 0; i < 20; i++) await save(X1, `<别的平台刷屏${i}>`, 'chat2');
    const block = await passive();
    for (const i of [1, 2, 3]) expect(block).toContain(`<群二第${i}条>`);
    expect(block).not.toContain('<别的平台刷屏');
  });
});
