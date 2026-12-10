import { afterEach, describe, expect, it } from 'vitest';
import { authority, type Judgment } from '../../packages/api-authority/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { memory as memoryService } from '../../packages/api-memory/src/index.js';
import { type PlatformAdapter, platform } from '../../packages/api-platform/src/index.js';
import {
  type AccessVerdict,
  roomAddressOf,
  type SessionManagerService,
} from '../../packages/api-session-manager/src/index.js';
import type { SessionSettingsAdmin } from '../../packages/api-session-settings/src/index.js';
import {
  type RegisteredTool,
  type ToolCallContext,
  type ToolCallRequest,
  tools,
} from '../../packages/api-tools/src/index.js';
import { type VectorSearchResult, vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, definePlugin, logger, provide, services } from '../../packages/core/src/index.js';
import { assemblePromptContributions } from '../../packages/plugin-agent/src/prompt-assembly.js';
import memoryHistory from '../../packages/plugin-memory-history/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import sessionTools from '../../packages/plugin-tool-session/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { seedRooms, storedRoom } from '../fixtures/rooms.js';
import {
  ONEBOT_TYPES,
  SAME_PLATFORM,
  SAME_PLATFORM_CONFIG,
  sessionValuesPlugin,
  startSettings,
} from '../fixtures/session-settings.js';
import { toolContext } from '../fixtures/tool-call.js';
import { turnInput } from '../fixtures/turn-input.js';

// ════════════════════════════════════════════════════════════
// 取别的会话的东西，消费方只调会话管理的规则（契约的包装函数），不看是谁要取。工具把这次要取的目标的判定经工具调用上下文的
// approveFor 交出、照它的结论（门槛与出卡由守卫判，见 actor-approvals.test.ts；这里的 approveFor 记下交来的判定，有拒的回第一个
// 拒的）；只看范围的（被动注入、recent_messages）把范围外的当不许。范围按夹具设成同平台，另有几条只把取的一方或只把目标的
// 本会话层设成本会话：范围按取的一方判。
// - 读历史的两个工具都经会话历史服务的 getHistory 交目标会话的判定；拒绝时服务回 { error: 原因 }，session_get_history 照交，
//   onebot_get_session_history 报错；还没有会话的报错
// - onebot_get_msg 取到的消息按它所在的窗口找会话交判定；判不出对端的（她自己发的私聊消息）、那个窗口还没有会话的按判不出拒绝
// - onebot_recall_self 交指定的目标会话的读与操作两项判定（操作只有本会话在范围内），不放行时在读发出记录之前报错：报错里没有
//   她在那里说的话，也不撤回；指定的群或人还没有会话时同样报错
// - onebot_get_essence_msg_list 与 onebot_get_group_notice 交目标群的会话的判定（没写 group_id 时是当前群），过了才向实现端取；
//   那个群还没有会话的报错，不取
// - onebot_get_forward_msg 取的转发在收到它的几处里挑一处交：在范围内的优先，其次判得出来历的；命中适配器缓存的与没展开过、要按
//   id 当场获取的一样，当场获取的过了才获取；没记会话的（从没收到过的、别的适配器交回的原始数据）按判不出拒绝
// - 跨会话历史与向量召回：两种被动注入同一种判法，只取在范围内的；recent_messages 与 memory_recall 按条过滤。查询超取后逐条
//   过规则，被拒的再多也不占名额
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
/** 交来的取用判定：在范围内或范围外（被动的取法能不能取与之相同），私聊带着对端（主人） */
const IN: AccessVerdict = { ok: true, inRange: true, passive: true };
const OUT: AccessVerdict = { ok: true, inRange: false, passive: false };
const heldBy = (userId: string, inRange: boolean): AccessVerdict => ({
  ok: true,
  inRange,
  passive: inRange,
  holder: { platform: 'onebot', userId },
});

/** 工具调用上下文：approveFor 记下交来的判定，给了 approveFor 的照它判，否则照 toolContext 的 */
function judgedContext(speaker: string, approveFor?: ToolCallContext['approveFor']) {
  const ctx = toolContext({ sessionId: G1, platform: 'onebot', userId: speaker });
  const judged: Array<readonly Judgment[]> = [];
  const judge = approveFor ?? ctx.approveFor;
  const callCtx: ToolCallContext = {
    ...ctx,
    approveFor: take => {
      judged.push(take);
      return judge(take);
    },
  };
  return { callCtx, judged };
}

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

/** 经会话设置的管理面把这些会话本会话层的读范围与自动带进来的会话都设成一项不勾（只有本会话） */
async function scopeToSession(admin: SessionSettingsAdmin, sessionIds: readonly string[]) {
  for (const sessionId of sessionIds) {
    for (const key of ['readScope', 'passiveScope']) {
      await admin.update({ sessionId }, { plugin: sessionManagerPlugin.name, key, value: [] });
    }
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

  /** sessionScoped 里的会话本会话层的读范围与自动带进来的会话设成一项不勾；approveFor 给了时代替工具调用上下文的取用判定 */
  async function setup(sessionScoped: string[] = [], approveFor?: ToolCallContext['approveFor']) {
    const recorder = toolRecorder();
    const started = await startSettings({
      doc: { sessionConfig: SAME_PLATFORM_CONFIG },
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
    const { callCtx, judged } = judgedContext(A.userId, approveFor);
    return { judged, call: (name: string, args: Record<string, unknown>) => recorder.call(name, args, callCtx) };
  }

  it('session_get_history 与 onebot_get_session_history：交目标会话的判定（同平台别人的私聊在范围内、主人是对端，别的平台的在范围外），还没有会话的报错', async () => {
    const { call, judged } = await setup();
    expect(JSON.parse(await call('session_get_history', { session_id: PB }))).toMatchObject({ ok: true });
    expect(JSON.parse(await call('session_get_history', { session_id: X1 }))).toMatchObject({ ok: true });
    const onebot = (targetId: string) =>
      call('onebot_get_session_history', { target_type: 'private', target_id: targetId });
    expect(JSON.parse(await onebot('30002'))).toMatchObject({ ok: true, sessionId: PB });
    await expect(onebot('30009')).rejects.toThrow('还没有会话');
    expect(judged).toEqual([[heldBy('30002', true)], [OUT], [heldBy('30002', true)]]);
  });

  it('onebot_get_msg：交消息所在会话的判定；她自己发的私聊消息、没有会话的私聊里的判不出，报错不带原文与号码', async () => {
    const { call, judged } = await setup();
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
    expect(judged).toEqual([[IN], [heldBy('30002', true)]]);
  });

  it('范围按取的一方判：群的本会话层设成本会话时同平台私聊交范围外的判定；只把私聊设成本会话时在范围内', async () => {
    const scoped = await setup([G1]);
    await scoped.call('session_get_history', { session_id: PB });
    await scoped.call('onebot_get_msg', { message_id: '102' });
    expect(scoped.judged).toEqual([[heldBy('30002', false)], [heldBy('30002', false)]]);
    const target = await setup([PB]);
    await target.call('session_get_history', { session_id: PB });
    await target.call('onebot_get_msg', { message_id: '102' });
    expect(target.judged).toEqual([[heldBy('30002', true)], [heldBy('30002', true)]]);
  });

  it('取用判定拒绝时照它拒绝，回它给的原因，不交原文', async () => {
    const { call } = await setup([], async () => ({ ok: false, reason: '<取用判定给的原因>' }));
    expect(JSON.parse(await call('session_get_history', { session_id: PB }))).toEqual({ error: '<取用判定给的原因>' });
    await expect(call('onebot_get_msg', { message_id: '102' })).rejects.toThrow('<取用判定给的原因>');
  });
});

describe('精华与公告列表过规则', () => {
  const LISTS = ['onebot_get_essence_msg_list', 'onebot_get_group_notice'];

  /** sessionScoped 里的会话本会话层的读范围与自动带进来的会话设成一项不勾；approveFor 给了时代替工具调用上下文的取用判定 */
  async function setup(sessionScoped: string[] = [], approveFor?: ToolCallContext['approveFor']) {
    const recorder = toolRecorder();
    /** 向实现端取的动作与群号 */
    const fetched: string[] = [];
    const started = await startSettings({
      doc: { sessionConfig: SAME_PLATFORM_CONFIG },
      adapters: [
        {
          platform: 'onebot',
          sessionTypes: ONEBOT_TYPES,
          getConnections: () => ACCOUNT,
          callActionAs: async (_selfId: string, action: string, params: Record<string, unknown>) => {
            fetched.push(`${action} ${params.group_id}`);
            const text = `<群 ${params.group_id} 里的>`;
            if (action === 'get_essence_msg_list')
              return [{ message_id: 1, content: [{ type: 'text', data: { text } }] }];
            if (action === '_get_group_notice') return [{ notice_id: 'n1', message: { text } }];
            throw new Error(`没有动作 ${action}`);
          },
        } as Partial<PlatformAdapter>,
      ],
      owners: [OWNER],
      stored: Object.fromEntries([G1, G2].map(id => [id, storedRoom(id)])),
      first: [recorder.plugin],
      plugins: [toolOnebot],
    });
    apps.push(started.app);
    await scopeToSession(started.admin, sessionScoped);
    const { callCtx, judged } = judgedContext(A.userId, approveFor);
    return {
      judged,
      fetched,
      call: (name: string, args: Record<string, unknown>) => recorder.call(name, args, callCtx),
    };
  }

  it('交目标群的会话的判定（没写 group_id 时是当前群），过了才向实现端取；那个群还没有会话的报错，不取', async () => {
    const { call, judged, fetched } = await setup();
    for (const name of LISTS) {
      expect(await call(name, {})).toContain('<群 20001 里的>');
      expect(await call(name, { group_id: '20002' })).toContain('<群 20002 里的>');
      await expect(call(name, { group_id: '20009' })).rejects.toThrow('还没有会话');
    }
    expect(judged).toEqual([[IN], [IN], [IN], [IN]]);
    expect(fetched).toEqual([
      'get_essence_msg_list 20001',
      'get_essence_msg_list 20002',
      '_get_group_notice 20001',
      '_get_group_notice 20002',
    ]);
  });

  it('范围按取的一方判；取用判定拒绝时照它拒绝，回它给的原因，不向实现端取', async () => {
    const scoped = await setup([G1]);
    for (const name of LISTS) await scoped.call(name, { group_id: '20002' });
    expect(scoped.judged).toEqual([[OUT], [OUT]]);
    const refused = await setup([], async () => ({ ok: false, reason: '<取用判定给的原因>' }));
    for (const name of LISTS) {
      await expect(refused.call(name, {})).rejects.toThrow('<取用判定给的原因>');
      await expect(refused.call(name, { group_id: '20002' })).rejects.toThrow('<取用判定给的原因>');
    }
    expect(refused.fetched).toEqual([]);
  });
});

describe('onebot_recall_self 过规则', () => {
  /** 她在各会话里近期发出的消息 */
  const SENT: Record<string, Array<{ messageId: string; ts: number; preview: string }>> = {
    [G1]: [{ messageId: '201', ts: 0, preview: '<群里她说的>' }],
    [PB]: [{ messageId: '203', ts: 0, preview: '<B 私聊里她说的>' }],
    [P9]: [{ messageId: '209', ts: 0, preview: '<会话表里没有的私聊里她说的>' }],
  };

  /** sessionScoped 里的会话本会话层的读范围与自动带进来的会话设成一项不勾；approveFor 给了时代替工具调用上下文的取用判定 */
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
      doc: { sessionConfig: SAME_PLATFORM_CONFIG },
      adapters: [adapter],
      owners: [OWNER],
      stored: Object.fromEntries([G1, PB].map(id => [id, storedRoom(id)])),
      first: [recorder.plugin],
      plugins: [toolOnebot],
    });
    apps.push(started.app);
    sm = started.sm;
    await scopeToSession(started.admin, sessionScoped);
    const { callCtx, judged } = judgedContext(A.userId, approveFor);
    return {
      deleted,
      asked,
      judged,
      call: (args: Record<string, unknown>) => recorder.call('onebot_recall_self', args, callCtx),
    };
  }

  /** 对本会话的操作：在范围内，被动的取法只对读 */
  const HERE_OPERATE: AccessVerdict = { ok: true, inRange: true, passive: false };

  it('交目标会话的读与操作两项判定：本会话与同平台别人的私聊照常撤回；还没有会话的私聊报错，不读发出记录、不撤回，报错不带她在那里说的话', async () => {
    const { call, deleted, asked, judged } = await setup();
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
    expect(judged).toEqual([
      [IN, HERE_OPERATE],
      [heldBy('30002', true), heldBy('30002', false)],
    ]);
  });

  it('读的范围按取的一方判：群的本会话层设成本会话时同平台私聊的读在范围外；只把私聊设成本会话时在范围内；操作都在范围外', async () => {
    const scoped = await setup([G1]);
    await scoped.call({ user_id: '30002' });
    expect(scoped.judged).toEqual([[heldBy('30002', false), heldBy('30002', false)]]);
    const target = await setup([PB]);
    await target.call({ user_id: '30002' });
    expect(target.judged).toEqual([[heldBy('30002', true), heldBy('30002', false)]]);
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
    'F-held': entry([X1, PB], '<别的平台与 B 私聊里都收到的>'),
    'F-late': entry([P9, X1], '<会话表里没有的私聊与别的平台都收到的>'),
    'F-none': entry([], '<没记会话的>'),
    'R-b': receipt('R-b', [PB], '<B 私聊里现拉的>'),
    'R-x': receipt('R-x', [X1], '<别的平台现拉的>'),
    'R-none': receipt('R-none', [], '<没收到过的>'),
    raw: { messages: [{ type: 'node', data: { nickname: '甲', content: '<原始数据>' } }] },
  };

  /** sessionScoped 里的会话本会话层的读范围与自动带进来的会话设成一项不勾；approveFor 给了时代替工具调用上下文的取用判定；speaker 是这一轮的人 */
  async function setup(sessionScoped: string[] = [], approveFor?: ToolCallContext['approveFor'], speaker = A.userId) {
    const recorder = toolRecorder();
    const started = await startSettings({
      doc: { sessionConfig: SAME_PLATFORM_CONFIG },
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
    const { callCtx, judged } = judgedContext(speaker, approveFor);
    return { judged, get: (id: string) => recorder.call('onebot_get_forward_msg', { id }, callCtx) };
  }

  it('几处里挑一处交：在范围内的优先（没主人的看能读到的会话，有主人的看是不是这一轮的人），没有就交第一处；没记会话的判不出，报错不带原文', async () => {
    const { get, judged } = await setup();
    expect(await get('F-g2')).toContain('<别的群收到的>');
    expect(await get('F-b')).toContain('<B 私聊里收到的>');
    expect(await get('F-x')).toContain('<别的平台收到的>');
    expect(await get('F-both')).toContain('<两处都收到的>');
    expect(await get('F-held')).toContain('<别的平台与 B 私聊里都收到的>');
    expect(await get('F-late')).toContain('<会话表里没有的私聊与别的平台都收到的>');
    const none = await get('F-none').then(
      () => '',
      (err: Error) => err.message,
    );
    expect(none).toContain('判不出');
    expect(none).not.toContain('<没记会话的>');
    expect(judged).toEqual([[IN], [heldBy('30002', true)], [OUT], [IN], [OUT], [OUT]]);
    const b = await setup([], undefined, '30002');
    await b.get('F-held');
    expect(b.judged, '这一轮的人是 B：B 私聊里的在范围内').toEqual([[heldBy('30002', true)]]);
  });

  it('没展开过、要按 id 当场获取的：交了判定、过了才获取；没收到过的与原始数据判不出，不拉', async () => {
    const { get, judged } = await setup();
    pulled.length = 0;
    expect(await get('R-b')).toContain('<B 私聊里现拉的>');
    expect(await get('R-x')).toContain('<别的平台现拉的>');
    expect(judged).toEqual([[heldBy('30002', true)], [OUT]]);
    const refused = (id: string) =>
      get(id).then(
        () => '',
        (err: Error) => err.message,
      );
    expect(await refused('R-none')).toContain('判不出');
    const raw = await refused('raw');
    expect(raw).toContain('判不出');
    expect(raw).not.toContain('<原始数据>');
    expect(pulled).toEqual(['R-b', 'R-x']);
  });

  it('范围按取的一方判：群的本会话层设成本会话时别的群收到的交范围外的判定；只把那个群设成本会话时在范围内', async () => {
    const scoped = await setup([G1]);
    await scoped.get('F-g2');
    expect(scoped.judged).toEqual([[OUT]]);
    const target = await setup([G2]);
    await target.get('F-g2');
    expect(target.judged).toEqual([[IN]]);
  });

  it('取用判定拒绝时照它拒绝：缓存里的不交原文，没展开过的不拉', async () => {
    const { get } = await setup([], async () => ({ ok: false, reason: '<取用判定给的原因>' }));
    pulled.length = 0;
    await expect(get('F-g2')).rejects.toThrow('<取用判定给的原因>');
    await expect(get('R-b')).rejects.toThrow('<取用判定给的原因>');
    expect(pulled).toEqual([]);
  });
});

describe('跨会话历史与召回过规则', () => {
  /** 召回的向量库里存着的五条：同平台别的群、B 与 owner 各自的私聊、别的平台的群、不在会话表里的私聊 */
  const VECTORS: VectorSearchResult[] = [
    [G2, '<群二记忆>'],
    [PB, '<B 私聊记忆>'],
    [PO, '<owner 私聊记忆>'],
    [X1, '<别的平台记忆>'],
    [P9, '<没记会话记忆>'],
  ].map(([sessionId, content], i) => ({ score: 0.9 - i * 0.01, metadata: { sessionId, timestamp: i + 1, content } }));

  /**
   * config 是历史记忆的配置；sessionValues 是各会话本会话层的会话管理设置（会话设置的替身）。权限服务的替身认 OWNER 是
   * owner，按普通门槛裁决时只放行 owner，收到的裁决请求记在 asked；withAuthority 为假时不提供权限服务
   */
  async function setup(
    config: Record<string, unknown> = {},
    sessionValues: Record<string, Record<string, unknown>> = {},
    withAuthority = true,
  ) {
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
    const isOwner = (p: string, u?: string) => p === OWNER.platform && u === OWNER.userId;
    const asked: unknown[] = [];
    if (withAuthority) {
      host.provide.use(authority, {
        isOwner,
        authorize: (people: ReadonlyArray<{ platform: string; userId: string }>, request: unknown) => {
          asked.push(request);
          return people.length > 0 && people.every(who => isOwner(who.platform, who.userId)) ? null : '<不够>';
        },
      } as never);
    }
    host.provide.use(embedding, { embed: async () => [0.1, 0.2, 0.3] });
    host.provide.use(vectorstore, {
      add: async () => {},
      search: async (_query: number[], topK: number) => VECTORS.slice(0, topK),
      size: async () => VECTORS.length,
      clear: async () => {},
      save: async () => {},
    });
    const recorder = toolRecorder();
    await app.plugin(recorder.plugin);
    await app.plugin(sessionValuesPlugin(sessionValues, SAME_PLATFORM));
    await app.plugin(sessionManagerPlugin);
    await app.plugin(memoryHistory, { maxAgeMinutes: 0, ...config });
    await app.plugin(memoryVector, {
      search: { topK: 10, timeWeight: 0, userPriorityBoost: 1, perItemMaxChars: 0, minScore: 0 },
      contextExpand: { window: 0, crossSession: false },
      recallRoles: 'all',
    });
    for (const name of [sessionManagerPlugin.name, memoryHistory.name, memoryVector.name]) {
      const state = app.plugins.getPlugin(name)?.state;
      if (state !== 'active') throw new Error(`${name} 未激活（state=${state}）`);
    }
    let ts = Date.now() - 60_000;
    const save = async (sessionId: string, content: string, platform = 'onebot') =>
      memory.saveMessage(sessionId, { role: 'user', content, timestamp: ts++, metadata: { platform } });
    /** 群一里的一轮被动注入的块：跨会话历史或向量召回（这一轮的输入是归档了的一条，向量召回拿它检索） */
    const passive = async (injector: 'memory-history' | 'memory-vector' = 'memory-history'): Promise<string> => {
      const messages: Message[] = [{ role: 'user', content: 'now' }];
      await assemblePromptContributions(assembly, { messages, sessionId: G1, platform: 'onebot' }, [
        turnInput({ sessionId: G1 }, messages[0]),
      ]);
      const block = messages.find(m => String(m.metadata?.injector ?? '').endsWith(`/${injector}`));
      return typeof block?.content === 'string' ? block.content : '';
    };
    const recent = (ctx: Partial<ToolCallRequest> = {}) =>
      recorder.call('recent_messages', {}, toolContext({ sessionId: G1, platform: 'onebot', ...ctx }));
    /** 这个人在群一里调一次工具：回结果与交给取用判定的判定；approveFor 换掉取用判定的结论，args 是另加的参数 */
    const search = async (
      name: 'recent_messages' | 'memory_recall',
      userId: string,
      approveFor?: ToolCallContext['approveFor'],
      args: Record<string, unknown> = {},
    ) => {
      const { callCtx, judged } = judgedContext(userId, approveFor);
      const out = await recorder.call(name, name === 'memory_recall' ? { query: '<查>', ...args } : args, callCtx);
      return { out, judged };
    };
    return { save, passive, recent, search, asked };
  }

  it('被动注入只看范围：带上同平台别的群与私聊的近期原文，别的平台的不带', async () => {
    const { save, passive } = await setup();
    await save(G2, '<群二原文>');
    await save(PO, '<owner 私聊原文>');
    await save(PB, '<B 私聊原文>');
    await save(X1, '<别的平台原文>', 'chat2');
    const out = await passive();
    expect(out).toContain('<群二原文>');
    expect(out).toContain('<owner 私聊原文>');
    expect(out).toContain('<B 私聊原文>');
    expect(out).not.toContain('<别的平台原文>');
  });

  it('向量的被动召回与跨会话历史的被动注入同一判法：带上同平台别的群与私聊的记忆，别的平台的与判不出来历的不带', async () => {
    const { passive } = await setup();
    const out = await passive('memory-vector');
    expect(out).toContain('<群二记忆>');
    expect(out).toContain('<B 私聊记忆>');
    expect(out).toContain('<owner 私聊记忆>');
    expect(out).not.toContain('<别的平台记忆>');
    expect(out).not.toContain('<没记会话记忆>');
  });

  it('recent_messages 与 memory_recall 按条过滤：交空列表；对这一轮的人在范围内的照交（群看能读到的会话，私聊只对对端本人），范围外的够普通门槛才交，权限服务不在时不交；判不出来历的谁都不交', async () => {
    const all = ['群二', 'B 私聊', 'owner 私聊', '别的平台'];
    const expected: Array<[string, string, readonly string[], boolean]> = [
      ['群成员 A', A.userId, ['群二'], true],
      ['私聊的对方 B', '30002', ['群二', 'B 私聊'], true],
      ['owner', OWNER.userId, all, true],
      ['权限服务不在时的 owner', OWNER.userId, ['群二', 'owner 私聊'], false],
    ];
    for (const [label, userId, kept, withAuthority] of expected) {
      const { save, search, asked } = await setup({}, {}, withAuthority);
      await save(G2, '<群二原文>');
      await save(PB, '<B 私聊原文>');
      await save(PO, '<owner 私聊原文>');
      await save(X1, '<别的平台原文>', 'chat2');
      await save(P9, '<没记会话原文>');
      for (const [tool, suffix] of [
        ['recent_messages', '原文'],
        ['memory_recall', '记忆'],
      ] as const) {
        const { out, judged } = await search(tool, userId);
        expect(judged, `${label} ${tool}`).toEqual([[]]);
        const seen = [...all, '没记会话'].filter(name => out.includes(`<${name}${suffix}>`));
        expect(seen, `${label} ${tool}`).toEqual(kept);
      }
      // 范围外的按工具的普通门槛裁决：能力名、声明的门槛与工具分组（权限组按它放行）
      expect(asked, label).toEqual(
        withAuthority
          ? [
              { capability: 'tool:recent_messages', level: 'owner', toolGroups: ['session-history'] },
              { capability: 'tool:memory_recall', level: 'owner' },
            ]
          : [],
      );
    }
  });

  it('memory_recall 逐条去掉的命中不占 topK 名额：排在前面的被去掉时往后补', async () => {
    const { search } = await setup({}, {}, false);
    const { out } = await search('memory_recall', OWNER.userId, undefined, { topK: 2 });
    expect(out).toContain('<群二记忆>');
    expect(out).not.toContain('<B 私聊记忆>');
    expect(out).toContain('<owner 私聊记忆>');
  });

  it('recent_messages 与 memory_recall 的取用判定拒绝时照它拒绝：回它给的原因，不交原文', async () => {
    const { save, search } = await setup();
    await save(G2, '<群二原文>');
    const refuse = async () => ({ ok: false as const, reason: '<取用判定给的原因>' });
    expect((await search('recent_messages', OWNER.userId, refuse)).out).toBe('<取用判定给的原因>');
    expect(JSON.parse((await search('memory_recall', OWNER.userId, refuse)).out)).toEqual({
      error: '<取用判定给的原因>',
    });
  });

  it('范围按读的一方判：群的本会话层两项都一项不勾时被动注入与 recent_messages 都不带同平台别的群的，只把那个群设成这样时照带', async () => {
    const scoped = await setup({}, { [G1]: { readScope: [], passiveScope: [] } });
    await scoped.save(G2, '<群二原文>');
    for (const out of [await scoped.passive(), await scoped.recent({ userId: A.userId })]) {
      expect(out).not.toContain('<群二原文>');
    }
    const target = await setup({}, { [G2]: { readScope: [], passiveScope: [] } });
    await target.save(G2, '<群二原文>');
    for (const out of [await target.passive(), await target.recent({ userId: A.userId })]) {
      expect(out).toContain('<群二原文>');
    }
  });

  it('这一轮的会话自动带进来的只勾群：被动注入与向量的被动召回不取私聊窗口里的，群里的照取；recent_messages 与 memory_recall 照旧取得到', async () => {
    const { save, passive, search } = await setup({}, { [G1]: { passiveScope: ['onebot:group'] } });
    await save(G2, '<群二原文>');
    await save(PB, '<B 私聊原文>');
    await save(PO, '<owner 私聊原文>');
    for (const [injector, suffix] of [
      ['memory-history', '原文'],
      ['memory-vector', '记忆'],
    ] as const) {
      const out = await passive(injector);
      expect(out, injector).toContain(`<群二${suffix}>`);
      expect(out, injector).not.toContain(`<B 私聊${suffix}>`);
      expect(out, injector).not.toContain(`<owner 私聊${suffix}>`);
    }
    for (const [tool, suffix] of [
      ['recent_messages', '原文'],
      ['memory_recall', '记忆'],
    ] as const) {
      const { out } = await search(tool, OWNER.userId);
      for (const name of ['群二', 'B 私聊', 'owner 私聊']) expect(out, tool).toContain(`<${name}${suffix}>`);
    }
  });

  it('逐条过：每会话上限为 0、自动带进来的不含的平台刷屏时照样取满上限条带得进来的消息', async () => {
    const { save, passive } = await setup(
      { limit: 3, perSessionLimit: 0 },
      { [G1]: { passiveScope: ['onebot:group'] } },
    );
    for (const i of [1, 2, 3]) await save(G2, `<群二第${i}条>`);
    for (let i = 0; i < 20; i++) await save(X1, `<别的平台刷屏${i}>`, 'chat2');
    const block = await passive();
    for (const i of [1, 2, 3]) expect(block).toContain(`<群二第${i}条>`);
    expect(block).not.toContain('<别的平台刷屏');
  });
});
