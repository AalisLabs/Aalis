import { afterEach, describe, expect, it, vi } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin, provide } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { FromTurn } from '../../packages/schema-message/src/index.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { startSettings } from '../fixtures/session-settings.js';
import { type SubagentHubOptions, startSubagentHub } from '../fixtures/subagent.js';
import { type RequestDraft, toolRequest } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// session_list 列本会话树里的全部会话，加在范围内的别的根会话（owner 列判得出来历的全部；判不出来历的谁都不列），
// 带在跑一轮还是空闲、正在跑的工具，
// 子代理另带父会话、类型与层数，不带内容。session_notify_idle：对方此刻空闲（没有回合在飞，也没有还没落定的送达）回 idle，否则
// 订阅，对方空闲时向订阅的会话注入一条只说空闲了的通知（身份是订阅那一轮），一次性；订阅的或目标会话删了时撤。经真的工具注册表与权限守卫：两个按范围的工具交取用判定，
// 范围外只限 owner。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
const ROOM_B = 'onebot:10000:group:20002';
const SPEAKER = { platform: 'onebot', userId: '30001' };
const CTX = { sessionId: ROOM, ...SPEAKER };
const IN_TURN = { ...CTX, inbound: {}, turnId: 'tp' };
const HAND: FromTurn = { platform: 'onebot', userId: '30001', people: [SPEAKER] };

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(opts: SubagentHubOptions = {}) {
  const hub = await startSubagentHub({ rooms: { [ROOM]: '群', [ROOM_B]: '群二' }, ...opts });
  apps.push(hub.app);
  const create = async (ctx: RequestDraft = IN_TURN) => (await hub.call('subagent_create', { task: '<任务>' }, ctx)).id;
  return { hub, create };
}

describe('session_list', () => {
  it('列本会话树与在范围内的根会话；owner 的会话、判不出来历的、别的树里的子代理不列', async () => {
    const { hub, create } = await setup();
    const child = await create();
    const grandchild = await create({ sessionId: child, platform: 'onebot', inbound: {}, turnId: 'tc' });
    await hub.sm.createSession({ name: '<网页会话>' }, { createdFrom: 'webui' });
    await hub.sm.createSession({ name: '<空记录>' });
    await create({ sessionId: ROOM_B, platform: 'onebot', inbound: {}, turnId: 'tb' });

    const { sessions } = await hub.call('session_list', {}, { sessionId: child, platform: 'onebot' });
    expect(sessions).toEqual([
      { id: ROOM, name: '群', kind: 'session', state: 'idle' },
      {
        id: child,
        name: 'general-1',
        kind: 'subagent',
        parent: ROOM,
        type: 'general',
        depth: 1,
        state: 'idle',
        self: true,
      },
      { id: grandchild, name: 'general-1', kind: 'subagent', parent: child, type: 'general', depth: 2, state: 'idle' },
      { id: ROOM_B, name: '群二', kind: 'session', state: 'idle' },
    ]);
  });

  it('在跑一轮的报 busy，带最近开始、还没结束的工具；只排着送达、没开轮的是 idle', async () => {
    const { hub, create } = await setup();
    const child = await create();
    const stateOf = async () =>
      (await hub.call('session_list', {}, CTX)).sessions.find((s: { id: string }) => s.id === child);
    expect(await stateOf()).toMatchObject({ state: 'idle' });
    const tool = (callId: string, toolName: string, phase: 'start' | 'end') =>
      hub.host.events.use.emit('tool:execute', { sessionId: child, turnId: 't', callId, toolName, args: {}, phase });
    await hub.deliveryTurn('replied', {
      during: async () => {
        expect(await stateOf()).toEqual(expect.objectContaining({ state: 'busy' }));
        expect(await stateOf()).not.toHaveProperty('doing');
        await tool('c1', 'web_search', 'start');
        await tool('c2', 'file_read', 'start');
        expect(await stateOf()).toMatchObject({ state: 'busy', doing: 'file_read' });
        await tool('c2', 'file_read', 'end');
        expect(await stateOf()).toMatchObject({ state: 'busy', doing: 'web_search' });
        await tool('c1', 'web_search', 'end');
      },
    });
    expect(await stateOf()).toEqual(expect.not.objectContaining({ doing: expect.anything() }));
    expect(await stateOf()).toMatchObject({ state: 'idle' });
  });
});

describe('session_list 的子代理', () => {
  it('空闲的写最近一轮怎么结束的：做完、出错、被停下、被打断；没跑过一轮的与在跑的不写，根会话不写', async () => {
    const { hub, create } = await setup();
    const child = await create();
    const lastOf = async (id: string) =>
      (await hub.call('session_list', {}, CTX)).sessions.find((s: { id: string }) => s.id === id);
    expect(await lastOf(child)).not.toHaveProperty('last');
    await hub.deliveryTurn('replied', {
      during: async () => expect(await lastOf(child)).not.toHaveProperty('last'),
    });
    for (const [outcome, last] of [
      ['silent', 'completed'],
      ['error', 'error'],
      ['aborted', 'stopped'],
      ['interrupted', 'interrupted'],
      ['replied', 'completed'],
    ] as const) {
      await hub.turn(child, outcome);
      expect(await lastOf(child), outcome).toMatchObject({ state: 'idle', last });
    }
    await hub.turn(child, 'replied', {
      during: async () => expect(await lastOf(child)).not.toHaveProperty('last'),
    });
    await hub.turn(ROOM, 'replied');
    expect(await lastOf(ROOM)).not.toHaveProperty('last');
  });
});

describe('session_notify_idle', () => {
  it('对方此刻空闲：回 idle，不订阅', async () => {
    const { hub } = await setup();
    expect(await hub.call('session_notify_idle', { to: ROOM_B }, IN_TURN)).toEqual({ idle: true });
    expect(hub.idles.size).toBe(0);
  });

  it('对方在跑一轮：订阅，空闲时注入一条只说空闲了的通知，身份是订阅那一轮；一次性', async () => {
    const { hub } = await setup();
    let reply: unknown;
    await hub.turn(ROOM_B, 'replied', {
      during: async () => {
        reply = await hub.call('session_notify_idle', { to: '群二' }, IN_TURN);
      },
    });
    expect(reply).toEqual({ subscribed: true });
    expect(hub.notices).toEqual([]);
    hub.idles.get(ROOM_B)?.();
    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    expect(hub.notices[0]).toMatchObject({
      sessionId: ROOM,
      platform: 'onebot',
      source: 'subagent:idle',
      content: `群二（${ROOM_B}）现在空闲。`,
      fromTurn: HAND,
      hostNotice: { kind: 'session-idle', id: ROOM_B },
    });
    expect(toSource(hub.notices[0].hostNotice?.text)).toBe('群二现在空闲');
    hub.idles.get(ROOM_B)?.();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(hub.notices).toHaveLength(1);
  });

  it('消息已送出、对方的一轮还没开起来：不算空闲，订阅；送达落定、那一轮结束之后才通知', async () => {
    const { hub } = await setup();
    await hub.call('session_send', { to: ROOM_B, message: '<话>' }, IN_TURN);
    expect(await hub.call('session_notify_idle', { to: ROOM_B }, IN_TURN)).toEqual({ subscribed: true });
    const idleNotices = () => hub.notices.filter(notice => notice.source === 'subagent:idle');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(idleNotices(), '送达还没落定就说空闲了').toEqual([]);
    await hub.deliveryTurn('replied');
    await vi.waitFor(() => expect(idleNotices()).toHaveLength(1));
  });

  it('对方这一轮结束了、agent 那边还有排着的输入：等 agent 报空闲才通知', async () => {
    const { hub } = await setup();
    hub.queuedInputs.add(ROOM_B);
    await hub.turn(ROOM_B, 'replied', {
      during: async () => {
        expect(await hub.call('session_notify_idle', { to: ROOM_B }, IN_TURN)).toEqual({ subscribed: true });
      },
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(hub.notices, 'agent 还没报空闲就通知了').toEqual([]);
    hub.queuedInputs.delete(ROOM_B);
    hub.idles.get(ROOM_B)?.();
    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
  });

  it('订阅的会话删了：撤，不再通知', async () => {
    const { hub, create } = await setup();
    const child = await create();
    await hub.turn(ROOM_B, 'replied', {
      during: async () => {
        await hub.call('session_notify_idle', { to: ROOM_B }, { sessionId: child, platform: 'onebot', inbound: {} });
      },
    });
    await hub.sm.deleteSession(child);
    hub.idles.get(ROOM_B)?.();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(hub.notices).toEqual([]);
  });

  it('agent 不在：对方在跑时回错误', async () => {
    const { hub } = await setup({ withoutAgent: true });
    let reply: { error?: string } | undefined;
    await hub.turn(ROOM_B, 'replied', {
      during: async () => {
        reply = await hub.call('session_notify_idle', { to: ROOM_B }, IN_TURN);
      },
    });
    expect(reply?.error).toContain('agent');
  });
});

describe('权限声明', () => {
  it('八个工具都在 subagent 组；建、删、改设置只限 owner、要确认，停下 0 级、不确认，只看的 2 级，空闲通知范围内 2 级（碰读）、传话范围内 1 级（碰读与操作），这两个按范围判', async () => {
    const { hub } = await setup();
    const declared = Object.fromEntries(
      [...hub.registered]
        .filter(([, tool]) => tool.groups?.includes('subagent'))
        .map(([name, tool]) => [name, { groups: tool.groups, policy: tool.policy, touches: tool.touches }]),
    );
    const owner = { level: 'owner', confirm: true };
    expect(declared).toEqual({
      subagent_create: { groups: ['subagent'], policy: owner, touches: undefined },
      subagent_wait: { groups: ['subagent'], policy: { level: 2, confirm: false }, touches: undefined },
      subagent_set_setting: { groups: ['subagent'], policy: owner, touches: undefined },
      subagent_stop: { groups: ['subagent'], policy: { level: 0, confirm: false }, touches: undefined },
      subagent_delete: { groups: ['subagent'], policy: owner, touches: undefined },
      session_list: { groups: ['subagent'], policy: { level: 2, confirm: false }, touches: undefined },
      session_send: {
        groups: ['subagent'],
        policy: { level: 'owner', inScope: 1, confirm: false },
        touches: ['session:read', 'session:operate'],
      },
      session_notify_idle: {
        groups: ['subagent'],
        policy: { level: 'owner', inScope: 2, confirm: false },
        touches: ['session:read'],
      },
    });
  });
});

describe('经工具注册表与权限守卫', () => {
  const OWNER = { platform: 'onebot', userId: '99999' };
  const L0 = { platform: 'onebot', userId: '30000' };
  const L1 = { platform: 'onebot', userId: '30001' };
  const L2 = { platform: 'onebot', userId: '30002' };

  async function guarded(doc: Record<string, unknown> = {}) {
    const storagePlugin = definePlugin({
      name: 'zz-storage',
      uses: { provide },
      apply: ({ provide }) => void provide.use(storage, memoryStorage(new Map())),
    });
    const started = await startSettings({
      doc: { owners: [OWNER], ...doc },
      rooms: { [ROOM]: '群', [ROOM_B]: '群二' },
      first: [storagePlugin],
      plugins: [toolsPlugin, authorityPlugin, cronEnginePlugin, subagent],
    });
    apps.push(started.app);
    const host = started.app.bind({ tools, authority });
    (host.authority.use as AuthorityManager).setUserLevel(L1, 1);
    (host.authority.use as AuthorityManager).setUserLevel(L2, 2);
    const web = await started.sm.createSession({ name: '<网页会话>' }, { createdFrom: 'webui' });
    /** 以 who 的身份在 from 会话里（缺省群 A）人亲手的一轮调工具 */
    const run = async (
      name: string,
      args: Record<string, unknown>,
      who: { platform: string; userId: string },
      from = ROOM,
    ) =>
      (
        await host.tools.use.execute(
          name,
          args,
          toolRequest({ selection: { groups: ['subagent'], switches: {} }, sessionId: from, ...who, inbound: {} }),
        )
      ).content;
    return { web, run, sm: started.sm };
  }

  it('列会话按这一轮的人：2 级的人列不出 owner 的会话与读范围外的群，owner 都列得出', async () => {
    const { web, run } = await guarded({
      sessionConfig: { platforms: { onebot: { '@aalis/plugin-session-manager': { readScope: [] } } } },
    });
    const ids = async (who: { platform: string; userId: string }) =>
      JSON.parse(await run('session_list', {}, who)).sessions.map((s: { id: string }) => s.id);
    expect(await ids(L2)).toEqual([ROOM]);
    expect(await ids(OWNER)).toEqual(expect.arrayContaining([ROOM, ROOM_B, web.id]));
  });

  it('空闲通知：范围内 2 级能用；范围外只限 owner、一律要确认（没有审批服务时 owner 也拒）', async () => {
    const { web, run } = await guarded();
    expect(await run('session_notify_idle', { to: ROOM_B }, L2)).toBe(JSON.stringify({ idle: true }));
    for (const who of [L2, OWNER]) {
      expect(await run('session_notify_idle', { to: web.id }, who)).toContain('要确认；审批服务不在');
    }
  });

  it('传话交读与操作两项判定：本会话树里的父会话、子代理与兄弟在范围内，1 级、不确认，0 级的不够', async () => {
    const { run, sm } = await guarded();
    const child = (await sm.createSession({ parentId: ROOM })).id;
    const sibling = (await sm.createSession({ parentId: ROOM })).id;
    for (const [from, to] of [
      [ROOM, child],
      [child, ROOM],
      [child, sibling],
    ]) {
      expect(await run('session_send', { to, message: '<话>' }, L1, from), `${from} → ${to}`).toContain(
        '消息网关不可用',
      );
      expect(await run('session_send', { to, message: '<话>' }, L0, from), `${from} → ${to}`).toContain('需等级 1');
    }
  });

  it('给别的场所的会话传话在范围外：「能读到的会话」里的群也一样，只限 owner、一律要确认（没有审批服务时 owner 也拒，覆盖里关掉确认也一样）', async () => {
    const asked = await guarded();
    for (const [to, who] of [
      [ROOM_B, L1],
      [ROOM_B, OWNER],
      [asked.web.id, OWNER],
    ] as const) {
      expect(await asked.run('session_send', { to, message: '<话>' }, who), to).toContain('要确认；审批服务不在');
    }
    const { run } = await guarded({ authorityOverrides: { 'tool:session_send': { confirm: false } } });
    expect(await run('session_send', { to: ROOM_B, message: '<话>' }, OWNER)).toContain('审批服务不在');
  });
});
