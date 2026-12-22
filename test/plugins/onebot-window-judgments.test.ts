import { afterEach, describe, expect, it } from 'vitest';
import type { Judgment } from '../../packages/api-authority/src/index.js';
import type { PlatformAdapter } from '../../packages/api-platform/src/index.js';
import type { AccessAction, AccessVerdict } from '../../packages/api-session-manager/src/index.js';
import type { RegisteredTool, ToolCallContext } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { storedRoom } from '../fixtures/rooms.js';
import { ONEBOT_TYPES, SAME_PLATFORM_CONFIG, startSettings, toolRecorder } from '../fixtures/session-settings.js';
import { toolContext } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// 按群号或 QQ 号对一个聊天窗口做事、查资料的 OneBot 工具，把目标窗口的聊天地址交给会话管理判（会话表里没有这个窗口也判得出），
// 判定经 approveFor 交出，在查权限与发出平台动作之前：
// - 群管九个、日常互动三个（群打卡、戳一戳、发合并转发）与发删群公告按操作判：本会话所在的窗口在范围内，别的群与私聊在范围外；
// - 查资料的九个按读判，范围随取的一方的「能读到的会话」；
// - 撤回自己的消息交目标会话的读与操作两项（撤回的回执里带着她在那里说的话）；
// - 原样转发一条消息交消息所在会话的读与目标窗口的操作两项，消息在范围外的会话里时另要 owner 批；
// - 当前会话不在会话表里（工作流的运行）时，聊天地址按范围外判，不拒；
// - 不放行时报判定的原因，不发出任何平台动作。
// 起真的会话管理与 OneBot 工具，工具表是只记处理函数的桩，平台是认一个账号、记下动作名（处理加群申请也算）的替身；approveFor 记下
// 交来的判定。
// ════════════════════════════════════════════════════════════

const SELF = '10000';
const G1 = `onebot:${SELF}:group:20001`;
const PB = `onebot:${SELF}:private:30002`;
const ACCOUNT = [{ id: `onebot:${SELF}`, platform: 'onebot', selfId: SELF, status: 'online' as const }];
const SPEAKER = '30001';

/** 本会话所在的窗口：在范围内，只有读的被动取法能取 */
const here = (action: AccessAction): AccessVerdict => ({ ok: true, inRange: true, passive: action === 'read' });
const OUT: AccessVerdict = { ok: true, inRange: false, passive: false };

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/**
 * 在会话 sessionId（缺省是群 G1）里调工具；G1 本会话层的读范围与自动带进来的会话都不勾（只有本会话）。refuse 给了时 approveFor
 * 一律以它拒绝。message 是 get_msg 取到的消息。交回调用（结局不看）、记下的判定与发出的平台动作
 */
async function setup(opts: { sessionId?: string; refuse?: string; message?: Record<string, unknown> } = {}) {
  const handlers = new Map<string, RegisteredTool['handler']>();
  const actions: string[] = [];
  const started = await startSettings({
    doc: { sessionConfig: SAME_PLATFORM_CONFIG },
    adapters: [
      {
        platform: 'onebot',
        sessionTypes: ONEBOT_TYPES,
        getConnections: () => ACCOUNT,
        callActionAs: async (_selfId: string, action: string) => {
          actions.push(action);
          if (action === 'get_msg') return opts.message ?? null;
          // 查权限时机器人是群主
          return action === 'get_group_member_info' ? { role: 'owner' } : {};
        },
        // 处理申请的扩展：处理加群申请也记成一个动作
        handleFriendRequest: async () => '',
        handleGroupRequest: async () => {
          actions.push('handleGroupRequest');
          return '';
        },
      } as Partial<PlatformAdapter>,
    ],
    stored: Object.fromEntries([G1, PB].map(id => [id, storedRoom(id)])),
    first: [toolRecorder(handlers)],
    plugins: [toolOnebot],
  });
  apps.push(started.app);
  for (const key of ['readScope', 'passiveScope']) {
    await started.admin.update({ sessionId: G1 }, { plugin: sessionManagerPlugin.name, key, value: [] });
  }
  const judged: Array<readonly Judgment[]> = [];
  const ctx: ToolCallContext = {
    ...toolContext({ sessionId: opts.sessionId ?? G1, platform: 'onebot', userId: SPEAKER }),
    approveFor: async take => {
      judged.push(take);
      return opts.refuse === undefined ? { ok: true } : { ok: false, reason: opts.refuse };
    },
  };
  /** 调一次，结局不看；拒绝时交回报错的话 */
  const call = async (name: string, args: Record<string, unknown>) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`工具 ${name} 未注册`);
    return Promise.resolve(handler(args, ctx)).then(
      () => '',
      (err: Error) => err.message,
    );
  };
  return { call, judged, actions, app: started.app, handlers };
}

/** 群管九个：一次合法调用的参数（不带 group_id 时是当前群；审批加群申请必须写群号） */
const GROUP_ADMIN: Array<[string, Record<string, unknown>]> = [
  ['onebot_group_ban', { user_id: '30002', duration: 60 }],
  ['onebot_group_whole_ban', { enable: true }],
  ['onebot_group_kick', { user_id: '30002' }],
  ['onebot_leave_group', {}],
  ['onebot_set_group_card', { user_id: '30002', card: '<名片>' }],
  ['onebot_set_group_name', { group_name: '<群名>' }],
  ['onebot_set_group_special_title', { user_id: '30002', special_title: '<头衔>' }],
  ['onebot_set_group_admin', { user_id: '30002', enable: true }],
  ['onebot_approve_join_request', { user_id: '30003', group_id: '20001', approve: true }],
];

/** 按群对窗口做的其余操作：群打卡、群里戳一戳、发合并转发到群、发删群公告 */
const GROUP_OPERATE: Array<[string, Record<string, unknown>]> = [
  ['onebot_send_group_sign', {}],
  ['onebot_poke', { user_id: '30002' }],
  ['onebot_send_forward_msg', { messages: [{ content: '<一段>' }] }],
  ['onebot_send_group_notice', { content: '<公告>' }],
  ['onebot_delete_group_notice', { notice_id: 'zz-notice' }],
];

/** 按群号查资料的七个 */
const GROUP_READ: Array<[string, Record<string, unknown>]> = [
  ['onebot_get_group_info', {}],
  ['onebot_get_group_member_info', { user_id: '30002' }],
  ['onebot_get_group_member_list', {}],
  ['onebot_get_self_mute_status', {}],
  ['onebot_get_group_honor_info', {}],
  ['onebot_get_group_shut_list', {}],
  ['onebot_get_group_join_requests', {}],
];

/** 本会话所在的群与别的群各调一次 */
const atBothGroups = ([name, args]: [string, Record<string, unknown>]): Array<[string, Record<string, unknown>]> => [
  [name, args],
  [name, { ...args, group_id: '20002' }],
];

it('停用 QQ 工具时撤销登记的处理函数', async () => {
  const { app, handlers } = await setup();
  expect(handlers.has('onebot_get_group_info')).toBe(true);
  await app.plugins.disable(toolOnebot.name);
  expect(handlers.size).toBe(0);
});

describe('按操作判', () => {
  it('群管九个与按群的其余操作：本会话所在的群在范围内，别的群在范围外', async () => {
    const { call, judged } = await setup();
    for (const [name, args] of [...GROUP_ADMIN, ...GROUP_OPERATE].flatMap(atBothGroups)) await call(name, args);
    expect(judged).toEqual([...GROUP_ADMIN, ...GROUP_OPERATE].flatMap(() => [[here('operate')], [OUT]]));
  });

  it('戳私聊、发合并转发到私聊：在私聊里在范围内，从群里发到别人的私聊在范围外', async () => {
    const { call, judged } = await setup({ sessionId: PB });
    await call('onebot_poke', { user_id: '30002' });
    await call('onebot_send_forward_msg', { messages: [{ content: '<一段>' }] });
    expect(judged).toEqual([[here('operate')], [here('operate')]]);
    const fromGroup = await setup();
    await fromGroup.call('onebot_send_forward_msg', { user_id: '30002', messages: [{ content: '<一段>' }] });
    expect(fromGroup.judged).toEqual([[OUT]]);
  });

  it('原样转发一条消息：交消息所在会话的读与目标窗口的操作两项；消息在范围外的会话里时另要 owner 批', async () => {
    const mine = { message_type: 'group', group_id: 20001, sender: { user_id: 30001 } };
    const inGroup = await setup({ message: mine });
    await inGroup.call('onebot_forward_single_msg', { message_id: '1' });
    await inGroup.call('onebot_forward_single_msg', { message_id: '1', user_id: '30002' });
    expect(inGroup.judged).toEqual([
      [here('read'), here('operate')],
      [here('read'), OUT],
    ]);
    const others = await setup({ message: { message_type: 'private', sender: { user_id: 30002 } } });
    await others.call('onebot_forward_single_msg', { message_id: '1' });
    expect(others.judged).toEqual([[{ ...OUT, ask: expect.anything() }, here('operate')]]);
    const [asked] = others.judged[0];
    expect(asked.ok && toSource(asked.ask ?? '')).toBe('把别的会话里的消息转出来');
    const refused = await setup({ message: mine, refuse: '<不许>' });
    expect(await refused.call('onebot_forward_single_msg', { message_id: '1' })).toBe('<不许>');
    expect(refused.actions).toEqual(['get_msg']);
  });

  it('发合并转发的节点写错时直接报参数错，不交判定、不发出动作', async () => {
    const { call, judged, actions } = await setup();
    expect(await call('onebot_send_forward_msg', { group_id: '20002', messages: [{}] })).toBe(
      '合并转发的第 1 条要写 content 或 messages，二选一',
    );
    expect(judged).toEqual([]);
    expect(actions).toEqual([]);
  });

  it('不放行时报判定的原因，不查权限、不发出动作', async () => {
    const { call, actions } = await setup({ refuse: '<不许>' });
    for (const [name, args] of [...GROUP_ADMIN, ...GROUP_OPERATE, ['onebot_recall_self', {}] as const]) {
      expect(await call(name, args), name).toBe('<不许>');
    }
    expect(actions).toEqual([]);
  });
});

describe('按读判', () => {
  it('按群号查资料的七个：本会话所在的群在范围内；别的群按读范围（这里不勾）在范围外', async () => {
    const { call, judged } = await setup();
    for (const [name, args] of GROUP_READ.flatMap(atBothGroups)) await call(name, args);
    expect(judged).toEqual(GROUP_READ.flatMap(() => [[here('read')], [OUT]]));
  });

  it('查陌生人资料、解析会话 id：目标是群或人的窗口；别人的私聊在范围外', async () => {
    const { call, judged } = await setup();
    await call('onebot_get_stranger_info', { user_id: '30002' });
    await call('onebot_resolve_session_id', { target_type: 'private', target_id: '30002' });
    await call('onebot_resolve_session_id', { target_type: 'group', target_id: '20001' });
    expect(judged).toEqual([[OUT], [OUT], [here('read')]]);
  });

  it('不放行时报判定的原因，不发出动作', async () => {
    const { call, actions } = await setup({ refuse: '<不许>' });
    for (const [name, args] of [
      ...GROUP_READ,
      ['onebot_get_stranger_info', { user_id: '30002' }] as const,
      ['onebot_resolve_session_id', { target_type: 'group', target_id: '20001' }] as const,
    ]) {
      expect(await call(name, args), name).toBe('<不许>');
    }
    expect(actions).toEqual([]);
  });
});

it('当前会话不在会话表里（工作流的运行）：聊天地址按范围外判，照常发出动作', async () => {
  const { call, judged, actions } = await setup({ sessionId: 'zz-run' });
  await call('onebot_get_group_info', { group_id: '20001', self_id: SELF });
  await call('onebot_group_whole_ban', { group_id: '20001', self_id: SELF, enable: true });
  expect(judged).toEqual([[OUT], [OUT]]);
  expect(actions).toEqual(['get_group_info', 'get_group_member_info', 'set_group_whole_ban']);
});
