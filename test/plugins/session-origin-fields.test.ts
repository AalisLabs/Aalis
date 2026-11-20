import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { chatScopeOf } from '../../packages/api-gateway/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import {
  type PlatformAdapter,
  platform,
  resolveSessionType,
  type SessionTypeDecl,
  sessionTypesOf,
} from '../../packages/api-platform/src/index.js';
import {
  fromElsewhere,
  oneToOneWith,
  type RoomClass,
  roomClass,
  rootSessionOf,
  type SessionInfo,
  type SessionManagerService,
  sessionManager,
} from '../../packages/api-session-manager/src/index.js';
import { App, definePlugin, type Logger, provide } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { ONEBOT_TYPES } from '../fixtures/session-settings.js';

// ════════════════════════════════════════════════════════════
// 会话的来源字段：出生平台与聊天窗口（平台类型名、多方标记、机器人账号、目标）在 IM 房间建档时按入站消息记下，
// 之后不变，运行时不从会话 id 推；子会话不带，按根会话取。平台类型由适配器声明（类型名加一对一还是多方），
// 不声明的平台整个算一个一对一类型 private，声明里没有的类型名按多方。创建来源只经会话管理的专用参数写，
// 附加目录、worktree 与当前目录只经专用方法写。房间类别只读这些字段：受众里有谁，判不出的一律 internal。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';
const PRIVATE = 'onebot:10000:private:30001';
const CHANNEL = 'onebot:10000:channel:40001:50001';

/** 另一个平台：类型名自定，结果与 OneBot 相同 */
const FORUM_TYPES: SessionTypeDecl[] = [
  { name: 'thread', multiParty: true },
  { name: 'dm', multiParty: false },
];

const adapter = (name: string, sessionTypes?: SessionTypeDecl[]): PlatformAdapter => ({
  adapterName: name,
  platform: name,
  ...(sessionTypes ? { sessionTypes } : {}),
  getConnections: () => [],
  sendMessage: async () => {},
});

/** 以插件实例提供一个平台适配器 */
const adapterPlugin = (name: string, sessionTypes?: SessionTypeDecl[]) =>
  definePlugin({
    name: `zz-adapter-${name}`,
    uses: { provide },
    apply: ({ provide }) => {
      provide.use(platform, adapter(name, sessionTypes));
    },
  });

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 会话管理加 onebot、forum 与不声明类型的 plain 三个平台；stored 与 places 预置会话表与场所记录 */
async function setup(
  stored: Record<string, Record<string, unknown>> = {},
  places: Record<string, Record<string, unknown>> = {},
) {
  const warns: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
    error() {},
    child: () => logger,
  };
  const app = new App({ logLevel: 'error', logger });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, sessionManager });
  const mem = fakeMemory(stored, places);
  host.provide.use(memory, mem as never);
  await app.plugin(adapterPlugin('onebot', ONEBOT_TYPES));
  await app.plugin(adapterPlugin('forum', FORUM_TYPES));
  await app.plugin(adapterPlugin('plain'));
  await app.plugin(sessionManagerPlugin);
  const state = app.plugins.getPlugin(sessionManagerPlugin.name)?.state;
  if (state !== 'active') throw new Error(`session-manager 未激活（state=${state}）`);
  const sm = host.sessionManager.use;
  const inbound = (msg: Omit<IncomingMessage, 'content'>) =>
    host.events.use.emit('inbound:message', { content: '<占位>', ...msg });
  return { app, sm, mem, inbound, warns };
}

describe('平台类型的声明', () => {
  it('sessionTypesOf：声明了的原样给出；没写或空列表的平台整个算一个一对一类型 private', () => {
    expect(sessionTypesOf(adapter('onebot', ONEBOT_TYPES))).toEqual(ONEBOT_TYPES);
    expect(sessionTypesOf(adapter('plain'))).toEqual([{ name: 'private', multiParty: false }]);
    expect(sessionTypesOf(adapter('plain', []))).toEqual([{ name: 'private', multiParty: false }]);
  });

  it('resolveSessionType：不带类型名时，声明里有多方类型的按它（失败关闭），只有一对一类型的按第一个，没声明的按 private、一对一', () => {
    expect(resolveSessionType(ONEBOT_TYPES, undefined)).toEqual({
      name: 'group',
      label: '群',
      multiParty: true,
      undeclared: false,
    });
    expect(resolveSessionType(FORUM_TYPES, undefined)).toEqual({ name: 'thread', multiParty: true, undeclared: false });
    const dmOnly = [
      { name: 'dm', label: '私信', multiParty: false },
      { name: 'whisper', multiParty: false },
    ];
    expect(resolveSessionType(dmOnly, undefined)).toEqual({
      name: 'dm',
      label: '私信',
      multiParty: false,
      undeclared: false,
    });
    // WebUI、终端不声明类型
    expect(resolveSessionType(sessionTypesOf(adapter('plain')), undefined)).toEqual({
      name: 'private',
      multiParty: false,
      undeclared: false,
    });
  });

  it('resolveSessionType：声明里有的按声明，带上声明的显示名；声明里没有的按多方并标出', () => {
    expect(resolveSessionType(ONEBOT_TYPES, 'group')).toEqual({
      name: 'group',
      label: '群',
      multiParty: true,
      undeclared: false,
    });
    expect(resolveSessionType(ONEBOT_TYPES, 'private')).toEqual({
      name: 'private',
      label: '私聊',
      multiParty: false,
      undeclared: false,
    });
    expect(resolveSessionType(FORUM_TYPES, 'dm')).toEqual({ name: 'dm', multiParty: false, undeclared: false });
    expect(resolveSessionType(FORUM_TYPES, 'private'), '声明里没有 private').toEqual({
      name: 'private',
      multiParty: true,
      undeclared: true,
    });
    expect(resolveSessionType(sessionTypesOf(adapter('plain')), 'group')).toEqual({
      name: 'group',
      multiParty: true,
      undeclared: true,
    });
  });

  it('resolveSessionType：声明条目的多方标记不是 false（漏写、写成别的值）按多方', () => {
    const malformed = [{ name: 'group' }, { name: 'room', multiParty: 'no' }] as unknown as SessionTypeDecl[];
    expect(resolveSessionType(malformed, 'group')).toEqual({ name: 'group', multiParty: true, undeclared: false });
    expect(resolveSessionType(malformed, 'room').multiParty).toBe(true);
  });
});

describe('chatScopeOf：入站消息所在的聊天窗口', () => {
  it('OneBot 群：group、多方、目标是群号；私聊：private、一对一、目标是对端；channel：多方', () => {
    expect(
      chatScopeOf({ platform: 'onebot', sessionType: 'group', groupId: '20001', userId: '30001' }, ONEBOT_TYPES),
    ).toEqual({ platform: 'onebot', type: 'group', multiParty: true, undeclared: false, targetId: '20001' });
    expect(chatScopeOf({ platform: 'onebot', sessionType: 'private', userId: '30001' }, ONEBOT_TYPES)).toEqual({
      platform: 'onebot',
      type: 'private',
      multiParty: false,
      undeclared: false,
      targetId: '30001',
    });
    expect(chatScopeOf({ platform: 'onebot', sessionType: 'channel', userId: '30001' }, ONEBOT_TYPES)).toMatchObject({
      type: 'channel',
      multiParty: true,
    });
  });

  it('OneBot 的临时会话：私聊消息上也带群号，目标仍是对端账号', () => {
    expect(
      chatScopeOf({ platform: 'onebot', sessionType: 'private', groupId: '20001', userId: '30001' }, ONEBOT_TYPES),
    ).toMatchObject({ type: 'private', multiParty: false, targetId: '30001' });
  });

  it('消息不带类型名：private、一对一，目标是发送者；取不到目标为空串', () => {
    expect(chatScopeOf({ platform: 'webui', userId: 'console' }, sessionTypesOf(undefined))).toEqual({
      platform: 'webui',
      type: 'private',
      multiParty: false,
      undeclared: false,
      targetId: 'console',
    });
    expect(chatScopeOf({ platform: 'onebot', sessionType: 'group' }, ONEBOT_TYPES).targetId).toBe('');
  });
});

describe('IM 房间建档时记下来源字段', () => {
  it('OneBot 群记 group、多方，私聊记 private、一对一，channel 记多方；机器人账号与目标取自消息', async () => {
    const { sm, inbound } = await setup();

    await inbound({ sessionId: GROUP, platform: 'onebot', sessionType: 'group', groupId: '20001', userId: '30009' });
    await inbound({ sessionId: PRIVATE, platform: 'onebot', sessionType: 'private', userId: '30001', selfId: '10000' });
    await inbound({ sessionId: CHANNEL, platform: 'onebot', sessionType: 'channel', userId: '30002' });

    expect(sm.getSession(GROUP)).toMatchObject({
      originPlatform: 'onebot',
      originChat: { type: 'group', multiParty: true, targetId: '20001' },
    });
    expect(sm.getSession(GROUP)?.originChat?.selfId, '消息上没有机器人账号就不记').toBeUndefined();
    expect(sm.getSession(PRIVATE)).toMatchObject({
      originPlatform: 'onebot',
      originChat: { type: 'private', multiParty: false, selfId: '10000', targetId: '30001' },
    });
    expect(sm.getSession(CHANNEL)?.originChat).toMatchObject({ type: 'channel', multiParty: true });
  });

  it('消息不带类型名：平台声明了多方类型的记多方，每个平台告警一次；不声明类型的平台记 private、一对一，不告警', async () => {
    const { sm, inbound, warns } = await setup();

    await inbound({ sessionId: 'onebot:10000:group:20003', platform: 'onebot', groupId: '20003', userId: '30003' });
    await inbound({ sessionId: 'onebot:10000:group:20004', platform: 'onebot', groupId: '20004', userId: '30004' });
    await inbound({ sessionId: 'plain-room', platform: 'plain', userId: '<对端>' });

    expect(sm.getSession('onebot:10000:group:20003')?.originChat).toEqual({
      type: 'group',
      multiParty: true,
      targetId: '20003',
    });
    expect(sm.getSession('plain-room')).toMatchObject({
      originPlatform: 'plain',
      originChat: { type: 'private', multiParty: false, targetId: '<对端>' },
    });
    const untyped = warns.filter(w => w.includes('没带类型名'));
    expect(untyped).toHaveLength(1);
    expect(untyped[0]).toContain('「onebot」');
    expect(untyped[0]).toContain('「group」');
  });

  it('带了声明里没有的类型名：记多方，每个平台与类型名告警一次', async () => {
    const { sm, inbound, warns } = await setup();

    await inbound({ sessionId: 'plain:a', platform: 'plain', sessionType: 'group', groupId: '<群一>' });
    await inbound({ sessionId: 'plain:b', platform: 'plain', sessionType: 'group', groupId: '<群二>' });
    await inbound({ sessionId: 'forum:c', platform: 'forum', sessionType: 'group', groupId: '<群三>' });

    expect(sm.getSession('plain:a')?.originChat).toEqual({ type: 'group', multiParty: true, targetId: '<群一>' });
    expect(sm.getSession('forum:c')?.originChat).toMatchObject({ type: 'group', multiParty: true });
    const undeclared = warns.filter(w => w.includes('没有声明'));
    expect(undeclared).toHaveLength(2);
    expect(undeclared[0]).toContain('plain');
    expect(undeclared[1]).toContain('forum');
  });

  it('入站之前已建档的会话（WebUI 新建、终端预建）不记来源字段', async () => {
    const { sm, inbound } = await setup();
    const webui = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    await sm.ensureSession('cli-default', {}, { createdFrom: 'cli' });

    await inbound({ sessionId: webui.id, platform: 'webui', userId: 'console' });
    await inbound({ sessionId: 'cli-default', platform: 'cli', userId: 'console' });

    for (const id of [webui.id, 'cli-default']) {
      expect(sm.getSession(id)?.originPlatform, id).toBeUndefined();
      expect(sm.getSession(id)?.originChat, id).toBeUndefined();
    }
  });

  it('已记下的来源字段之后不变：同一窗口后来的消息带了别的类型名也不改', async () => {
    const { sm, inbound } = await setup();
    await inbound({ sessionId: PRIVATE, platform: 'onebot', sessionType: 'private', userId: '30001' });

    await inbound({ sessionId: PRIVATE, platform: 'onebot', sessionType: 'group', groupId: '20001' });

    expect(sm.getSession(PRIVATE)?.originChat).toEqual({ type: 'private', multiParty: false, targetId: '30001' });
  });
});

describe('来源字段只存不推', () => {
  const RECORD = { name: '<群名>', children: [], status: 'completed', config: {}, createdAt: 1, updatedAt: 1 };

  it('读表时缺来源字段的房间记录按没有出生平台：不从会话 id 推', async () => {
    const { sm } = await setup({ [GROUP]: { ...RECORD, id: GROUP } });

    expect(sm.getSession(GROUP)?.originPlatform).toBeUndefined();
    expect(sm.getSession(GROUP)?.originChat).toBeUndefined();
  });

  it('按 id 建档（/session.set、子任务兜底建档）不带来源字段；子会话不带，按根会话取', async () => {
    const { sm, inbound } = await setup();
    await sm.ensureSession(PRIVATE, { name: '<显示名>' });
    await inbound({ sessionId: GROUP, platform: 'onebot', sessionType: 'group', groupId: '20001' });
    const child = await sm.createChildSession(GROUP, { name: '<子任务>' });
    const fallback = await sm.createChildSession('onebot:10000:group:20002', { name: '<子任务>' });

    expect(sm.getSession(PRIVATE)?.originPlatform).toBeUndefined();
    expect(sm.getSession('onebot:10000:group:20002')?.originChat).toBeUndefined();
    expect(child.originPlatform).toBeUndefined();
    expect(child.originChat).toBeUndefined();
    const lookup = (id: string) => sm.getSession(id);
    expect(rootSessionOf(child, lookup)?.originChat).toMatchObject({ type: 'group', targetId: '20001' });
    expect(rootSessionOf(fallback, lookup)?.id).toBe('onebot:10000:group:20002');
  });

  it('来源字段、创建来源、所属工作区、worktree 与当前目录随会话表落盘，附加目录随场所表落盘，重启后仍在', async () => {
    const first = await setup();
    await first.inbound({ sessionId: GROUP, platform: 'onebot', sessionType: 'group', groupId: '20001', selfId: '1' });
    const { workspace } = first.sm.addWorkspace('/x');
    const work = await first.sm.createSession({ name: '<工作>' }, { createdFrom: 'webui', workspace: workspace.id });
    const child = await first.sm.createChildSession(work.id, { name: '<子任务>' });
    await first.sm.setCurrentDir(child.id, '/x/sub');
    await first.sm.setExtraRoots(first.sm.placeOf(work.id), ['/y']);
    await first.sm.addWorktree(child.id, '/x-wt');
    await first.sm.setExtraRoots(first.sm.placeOf(GROUP), ['/g']);
    await first.app.stop();

    const second = await setup(Object.fromEntries(first.mem.meta), Object.fromEntries(first.mem.places));
    expect(second.sm.getSession(GROUP)).toMatchObject({
      originPlatform: 'onebot',
      originChat: { type: 'group', multiParty: true, selfId: '1', targetId: '20001' },
    });
    expect(second.sm.getSession(work.id)).toMatchObject({
      createdFrom: 'webui',
      workspace: workspace.id,
      worktrees: ['/x-wt'],
    });
    expect(second.sm.getPlace(second.sm.placeOf(GROUP).key)?.extraRoots).toEqual(['/g']);
    expect(second.sm.getPlace(second.sm.placeOf(work.id).key)?.extraRoots).toEqual(['/y']);
    expect(second.sm.placeOf(work.id)).toEqual({ kind: 'workspace', key: `workspace:${workspace.id}` });
    expect(second.sm.getSession(child.id)?.currentDir).toBe('/x/sub');
  });

  it('读表时来源字段、所属工作区、worktree 与当前目录的类型不对：去掉这些字段照常载入', async () => {
    const { sm, warns } = await setup({
      [GROUP]: { ...RECORD, id: GROUP, originPlatform: 'onebot', originChat: { type: 'group', multiParty: 'yes' } },
      'session-a': {
        ...RECORD,
        id: 'session-a',
        createdFrom: 3,
        workspace: 4,
        worktrees: ['/x-wt', 5],
        currentDir: 5,
      },
    });

    expect(sm.getSession(GROUP)?.originChat).toBeUndefined();
    expect(sm.getSession(GROUP)?.originPlatform).toBe('onebot');
    for (const field of ['createdFrom', 'workspace', 'worktrees', 'currentDir']) {
      expect(sm.getSession('session-a'), field).not.toHaveProperty(field);
      expect(warns.join('\n'), field).toContain(field);
    }
    expect(warns.join('\n')).toContain('originChat');
  });

  it.each<[string, Record<string, unknown>]>([
    ['worktree 里有相对路径', { worktrees: ['./wt'] }],
    ['当前目录是空串', { currentDir: '' }],
    ['当前目录是相对路径', { currentDir: 'sub' }],
  ])('读表时目录不是绝对路径（%s）：去掉这个字段照常载入', async (_name, fields) => {
    const { sm, warns } = await setup({ 'session-a': { ...RECORD, id: 'session-a', createdFrom: 'webui', ...fields } });
    const [field] = Object.keys(fields);
    expect(sm.getSession('session-a')).not.toHaveProperty(field);
    expect(sm.getSession('session-a')?.createdFrom).toBe('webui');
    expect(warns.join('\n')).toContain(field);
  });

  it('读表时带着旧的 work 字段（形状不全也一样）：照常载入，不认识的字段不告警', async () => {
    const { sm, warns } = await setup({
      'session-old': { ...RECORD, id: 'session-old', createdFrom: 'webui', work: { root: '/x' } },
    });

    expect(sm.getSession('session-old')).toMatchObject({ createdFrom: 'webui' });
    expect(warns.filter(w => w.includes('session-old'))).toEqual([]);
  });
});

/** 直接给函数的会话记录：不经会话管理 */
const session = (id: string, fields: Partial<SessionInfo> = {}): SessionInfo =>
  ({
    children: [],
    status: 'waiting',
    createdAt: 1,
    updatedAt: 1,
    id,
    name: id,
    kind: 'owner',
    ...fields,
  }) as SessionInfo;

describe('roomClass：按会话字段判受众里有谁', () => {
  /** owner 在 onebot 与 forum 上各有一个身份，账号都是 30001 */
  const isOwner = (p: string, u: string) => (p === 'onebot' || p === 'forum') && u === '30001';
  const im = (platform: string, type: string, multiParty: boolean, targetId: string) =>
    ({ originPlatform: platform, originChat: { type, multiParty, targetId } }) as const;

  const table = new Map<string, SessionInfo>(
    [
      session('mcp-server'),
      session('workflow::<编排>'),
      session(GROUP, { kind: 'room' }), // 定时任务的目标、兜底建档的会话：按 id 建档，没有来源字段
      session('session-webui', { createdFrom: 'webui' }),
      session('cli-default', { createdFrom: 'cli' }),
      session('session-work', { createdFrom: 'webui', workspace: 'w1' }),
      session('session-bare-work', { workspace: 'w1' }),
      session('onebot:1:group:2', im('onebot', 'group', true, '2')),
      session('onebot:1:group:30001', im('onebot', 'group', true, '30001')),
      session('onebot:1:private:30001', im('onebot', 'private', false, '30001')),
      session('onebot:1:private:30002', im('onebot', 'private', false, '30002')),
      session('forum:thread:30001', im('forum', 'thread', true, '30001')),
      session('forum:dm:30001', im('forum', 'dm', false, '30001')),
      session('forum:dm:30002', im('forum', 'dm', false, '30002')),
      session('qq:private:30001', im('qq', 'private', false, '30001')),
      session('onebot:1:private:30001::a', { parentId: 'onebot:1:private:30001' }),
      session('onebot:1:group:2::a', { parentId: 'onebot:1:group:2' }),
      session('session-webui::a', { parentId: 'session-webui' }),
      session('session-webui::a::b', { parentId: 'session-webui::a' }),
      session('orphan::a', { parentId: 'orphan' }),
    ].map(s => [s.id, s]),
  );
  const classOf = (id: string) => roomClass(table.get(id), x => table.get(x), isOwner);

  it.each<[string, RoomClass]>([
    ['不在会话表里的 id', 'internal'],
    ['mcp-server', 'internal'],
    ['workflow::<编排>', 'internal'],
    [GROUP, 'internal'],
    ['session-webui', 'owner-only'],
    ['cli-default', 'owner-only'],
    ['session-work', 'owner-only'],
    ['session-bare-work', 'internal'],
    ['onebot:1:group:2', 'room'],
    ['onebot:1:group:30001', 'room'],
    ['onebot:1:private:30001', 'owner-only'],
    ['onebot:1:private:30002', 'room'],
    ['forum:thread:30001', 'room'],
    ['forum:dm:30001', 'owner-only'],
    ['forum:dm:30002', 'room'],
    ['qq:private:30001', 'room'],
    ['onebot:1:private:30001::a', 'owner-only'],
    ['onebot:1:group:2::a', 'room'],
    ['session-webui::a', 'owner-only'],
    ['session-webui::a::b', 'owner-only'],
    ['orphan::a', 'internal'],
  ])('%s → %s', (id, expected) => {
    expect(classOf(id)).toBe(expected);
  });

  it('父会话链成环（坏数据：指向自己、两条互指）：上溯到走过的会话即停，没有根会话，房间类别为 internal', () => {
    const loops = new Map<string, SessionInfo>(
      [
        session('self-loop', { parentId: 'self-loop' }),
        session('loop-a', { parentId: 'loop-b' }),
        session('loop-b', { parentId: 'loop-a' }),
        session('loop-a::c', { parentId: 'loop-a' }),
      ].map(s => [s.id, s]),
    );
    let steps = 0;
    const lookup = (id: string) => {
      if (++steps > 100) throw new Error('上溯没有停');
      return loops.get(id);
    };
    for (const id of loops.keys()) {
      steps = 0;
      expect(rootSessionOf(loops.get(id), lookup), id).toBeUndefined();
      steps = 0;
      expect(roomClass(loops.get(id), lookup, isOwner), id).toBe('internal');
    }
  });
});

describe('fromElsewhere：从别的平台发进房间的入站', () => {
  // 直接进房间的入站、没有出生平台的会话与会话管理不在的情形由触发插件与流控的用例经真实链路钉住，这里只钉子会话取根会话
  it('群的子会话经 WebUI 入站：按根会话的出生平台判，为真', () => {
    const table = new Map<string, SessionInfo>(
      [
        session('onebot:1:group:2', { originPlatform: 'onebot' }),
        session('onebot:1:group:2::a', { parentId: 'onebot:1:group:2' }),
      ].map(s => [s.id, s]),
    );
    const present = { present: true, use: { getSession: (id: string) => table.get(id) } } as never;
    expect(fromElsewhere({ sessionId: 'onebot:1:group:2::a', platform: 'webui' }, present)).toBe(true);
  });
});

describe('oneToOneWith：一对一窗口是不是授权身份自己与她的私聊', () => {
  const room = {
    originPlatform: 'onebot',
    originChat: { type: 'private', multiParty: false, selfId: '10000', targetId: '30001' },
  };
  const peer = { platform: 'onebot', userId: '30001' };

  it.each([
    ['对端就是授权身份、平台就是出生平台、类型是声明的', room, peer, true, true],
    ['授权身份在别的平台上、账号与对端相同', room, { platform: 'zz-other', userId: '30001' }, true, false],
    ['对端是别人', room, { platform: 'onebot', userId: '30002' }, true, false],
    ['类型不是适配器声明的', room, peer, false, false],
    ['授权身份没有账号', room, { platform: 'onebot', userId: '' }, true, false],
    ['会话没有聊天窗口', { originPlatform: 'onebot' }, peer, true, false],
  ])('%s', (_label, target, principal, declared, expected) => {
    expect(oneToOneWith(target, principal, declared)).toBe(expected);
  });
});

describe('创建来源与来源字段不收调用方传值', () => {
  const smuggled = {
    createdFrom: 'webui',
    originPlatform: 'onebot',
    originChat: { type: 'private', multiParty: false, targetId: '30001' },
    workspace: 'default',
    worktrees: ['/'],
    currentDir: '/',
  };
  const fields = (info: SessionInfo | undefined) => ({
    createdFrom: info?.createdFrom,
    originPlatform: info?.originPlatform,
    originChat: info?.originChat,
    workspace: info?.workspace,
    worktrees: info?.worktrees,
    currentDir: info?.currentDir,
  });

  it('createSession、ensureSession、createChildSession 在会话字段里带上的一律丢弃', async () => {
    const { sm } = await setup();

    const root = await sm.createSession({ name: '<新会话>', ...smuggled } as never);
    const ensured = await sm.ensureSession('<固定 id>', { name: '<会话>', ...smuggled } as never);
    const child = await sm.createChildSession(root.id, { name: '<子任务>', ...smuggled } as never);

    for (const info of [root, ensured, child]) expect(fields(info)).toEqual({});
  });

  it('专用参数只给根会话：建子会话时带上被拒，不建档', async () => {
    const { sm } = await setup();
    const root = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });

    await expect(sm.createSession({ name: '<子>', parentId: root.id }, { createdFrom: 'webui' })).rejects.toThrow();
    expect(sm.getChildren(root.id)).toEqual([]);
  });

  it('专用参数：createSession 与 ensureSession 建档时写创建来源；ensureSession 碰上已有创建来源的记录不改', async () => {
    const { sm } = await setup();

    const created = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    const ensured = await sm.ensureSession('cli-default', {}, { createdFrom: 'cli' });
    const again = await sm.ensureSession('cli-default', { name: '<改名>' }, { createdFrom: 'webui' });

    expect(created.createdFrom).toBe('webui');
    expect(ensured.createdFrom).toBe('cli');
    expect(again).toMatchObject({ name: '<改名>', createdFrom: 'cli' });
  });

  it('ensureSession 碰上已有记录：只给按 id 兜底建档留下的空记录补写创建来源，有出生平台的不写', async () => {
    const base = { children: [], status: 'waiting', config: {}, createdAt: 1, updatedAt: 1 };
    const ids = ['<空记录>', GROUP];
    const { sm } = await setup({
      '<空记录>': { ...base, id: '<空记录>', name: '<空记录>' },
      [GROUP]: {
        ...base,
        id: GROUP,
        name: GROUP,
        originPlatform: 'onebot',
        originChat: { type: 'group', multiParty: true, targetId: '20001' },
      },
    });

    for (const id of ids) await sm.ensureSession(id, {}, { createdFrom: 'cli' });

    expect(ids.map(id => sm.getSession(id)?.createdFrom)).toEqual(['cli', undefined]);
  });
});

describe('附加目录、worktree 与当前目录', () => {
  /** 登记 /x 为项目工作区，在它里面建一个会话 */
  async function project(sm: SessionManagerService) {
    const { workspace } = sm.addWorkspace('/x');
    return sm.createSession({ name: '<工作>' }, { createdFrom: 'webui', workspace: workspace.id });
  }

  it('建会话不写当前目录与 worktree；子会话取父会话此刻的当前目录', async () => {
    const { sm } = await setup();

    const work = await project(sm);
    for (const field of ['currentDir', 'worktrees']) expect(work, field).not.toHaveProperty(field);
    await sm.setCurrentDir(work.id, '/x/a');
    const child = await sm.createChildSession(work.id, { name: '<子任务>' });
    const plain = await sm.createSession({ name: '<聊天>' }, { createdFrom: 'webui' });
    const plainChild = await sm.createChildSession(plain.id, { name: '<子任务>' });

    expect(sm.getSession(work.id)?.currentDir).toBe('/x/a');
    expect(child.currentDir).toBe('/x/a');
    expect(child.workspace, '所属工作区只在根会话上').toBeUndefined();
    expect(plain.currentDir).toBeUndefined();
    expect(plainChild.currentDir).toBeUndefined();
  });

  it('不在项目工作区里的根会话（WebUI 的、IM 房间）所在的场所也能写附加目录，它们也能记 worktree；子会话的场所是根会话的、写的是同一份，子会话里记的 worktree 记到根会话上，子会话改当前目录不影响父会话', async () => {
    const { sm, inbound } = await setup();
    const plain = await sm.createSession({ name: '<聊天>' }, { createdFrom: 'webui' });
    await sm.setCurrentDir(plain.id, '/x');
    const child = await sm.createChildSession(plain.id, { name: '<子任务>' });
    const grandchild = await sm.createChildSession(child.id, { name: '<孙任务>' });

    await sm.setCurrentDir(child.id, '/x/sub');
    expect(sm.getSession(plain.id)?.currentDir).toBe('/x');
    expect(sm.getSession(child.id)?.currentDir).toBe('/x/sub');

    await sm.setExtraRoots(sm.placeOf(plain.id), ['/y', '/z']);
    expect(sm.getPlace(sm.placeOf(grandchild.id).key)?.extraRoots).toEqual(['/y', '/z']);
    await sm.setExtraRoots(sm.placeOf(child.id), ['/z']);
    expect(sm.getPlace(sm.placeOf(plain.id).key)?.extraRoots, '按子会话的场所写的是根会话所在场所的').toEqual(['/z']);
    await sm.setExtraRoots(sm.placeOf(child.id), []);
    expect(sm.getPlace(sm.placeOf(plain.id).key), '删空了不留空列表').not.toHaveProperty('extraRoots');
    const pending = sm.setExtraRoots(sm.placeOf(plain.id), ['/y']);
    expect(sm.getPlace(sm.placeOf(plain.id).key)?.extraRoots, '新值在第一次等待之前就改好').toEqual(['/y']);
    await pending;

    await sm.addWorktree(grandchild.id, '/x-wt');
    await sm.addWorktree(plain.id, '/x-wt');
    expect(sm.getSession(plain.id)?.worktrees, '已记过的不重复记').toEqual(['/x-wt']);
    for (const id of [child.id, grandchild.id]) expect(sm.getSession(id), id).not.toHaveProperty('worktrees');

    await inbound({ sessionId: GROUP, platform: 'onebot', sessionType: 'group', groupId: '20001' });
    await sm.setExtraRoots(sm.placeOf(GROUP), ['/g']);
    await sm.addWorktree(GROUP, '/g-wt');
    expect(sm.getSession(GROUP)).toMatchObject({ worktrees: ['/g-wt'] });
    expect(sm.getPlace(sm.placeOf(GROUP).key)?.extraRoots).toEqual(['/g']);
  });

  it('附加目录记在场所上：同一个工作区里的会话共用一份，别的工作区与窗口没有；改了给这个场所的每个根会话各发一次 session:updated；删了加目录的那个会话目录还在', async () => {
    const { app, sm, inbound } = await setup();
    const one = await sm.createSession({ name: '<一>' }, { createdFrom: 'webui' });
    const two = await sm.createSession({ name: '<二>' }, { createdFrom: 'webui' });
    const child = await sm.createChildSession(one.id, { name: '<子任务>' });
    const work = await project(sm);
    await inbound({ sessionId: GROUP, platform: 'onebot', sessionType: 'group', groupId: '20001' });
    const extraOf = (id: string) => sm.getPlace(sm.placeOf(id).key)?.extraRoots;
    const updated: string[] = [];
    app.bind({ events }).events.use.on('session:updated', s => void updated.push(s.id));

    await sm.setExtraRoots(sm.placeOf(child.id), ['/y']);
    expect([extraOf(one.id), extraOf(two.id), extraOf(child.id)]).toEqual([['/y'], ['/y'], ['/y']]);
    expect([extraOf(work.id), extraOf(GROUP)]).toEqual([undefined, undefined]);
    expect(updated.sort()).toEqual([one.id, two.id].sort());
    for (const id of [one.id, two.id, child.id]) expect(sm.getSession(id), id).not.toHaveProperty('extraRoots');

    await sm.deleteSession(one.id);
    expect(extraOf(two.id)).toEqual(['/y']);
  });

  it('改动发 session:updated（worktree 由根会话发，附加目录给场所里的根会话发）；会话不存在时被拒', async () => {
    const { app, sm } = await setup();
    const updated: string[] = [];
    app.bind({ events }).events.use.on('session:updated', s => void updated.push(s.id));
    const work = await project(sm);
    const child = await sm.createChildSession(work.id, { name: '<子任务>' });
    const plain = await sm.createSession({ name: '<聊天>' }, { createdFrom: 'webui' });
    updated.length = 0;

    await sm.setCurrentDir(work.id, '/x/a');
    await sm.setExtraRoots(sm.placeOf(child.id), ['/y']);
    await sm.addWorktree(child.id, '/x-wt');
    await sm.setCurrentDir(plain.id, '/tmp');
    expect(updated).toEqual([work.id, work.id, work.id, plain.id]);
    expect(sm.getSession(plain.id)?.currentDir).toBe('/tmp');

    await expect(sm.setCurrentDir('<不存在>', '/x')).rejects.toThrow();
    await expect(sm.addWorktree('<不存在>', '/x-wt')).rejects.toThrow();
  });

  it('按场所写附加目录：工作区没有记录（键对不上任何工作区、已取消登记）时抛错，什么都不建；窗口还没有记录时建上，没有会话在那里也一样', async () => {
    const { sm } = await setup();
    const { workspace } = sm.addWorkspace('/x');
    const removed = `workspace:${workspace.id}`;
    await sm.removeWorkspace(workspace.id);
    for (const key of ['workspace:zz-none', removed]) {
      await expect(sm.setExtraRoots({ kind: 'workspace', key }, ['/y']), key).rejects.toThrow(`场所不存在：${key}`);
      expect(sm.getPlace(key), key).toBeUndefined();
    }
    await sm.setExtraRoots({ kind: 'window', key: 'onebot:group:20009' }, ['/g']);
    expect(sm.getPlace('onebot:group:20009')).toMatchObject({ kind: 'window', extraRoots: ['/g'] });
  });

  it('按场所写附加目录：种类与键对不上的抛错，不写到那个键的场所上，也不建出种类与键对不上的记录', async () => {
    const { sm } = await setup();
    const window = 'onebot:group:20009';
    await sm.setExtraRoots({ kind: 'window', key: window }, []);
    const kept = `workspace:${sm.addWorkspace('/x').workspace.id}`;
    const gone = sm.addWorkspace('/z').workspace.id;
    await sm.removeWorkspace(gone);
    const wrong = [
      { kind: 'workspace', key: window },
      { kind: 'workspace', key: 'onebot:group:20010' },
      { kind: 'window', key: 'session-zz' },
      { kind: 'window', key: 'workspace:zz:1' },
      { kind: 'window', key: kept },
      { kind: 'window', key: `workspace:${gone}` },
    ] as const;
    for (const place of wrong) {
      await expect(sm.setExtraRoots(place, ['/y']), place.key).rejects.toThrow(`场所不存在：${place.key}`);
    }
    expect(sm.listPlaces().flatMap(place => place.extraRoots ?? [])).toEqual([]);
    expect(sm.getPlace(`workspace:${gone}`)).toBeUndefined();
    expect(sm.getPlace('onebot:group:20010')).toBeUndefined();
    expect(sm.getPlace('session-zz')).toBeUndefined();
    expect(sm.getPlace('workspace:zz:1')).toBeUndefined();
  });

  it('收的是场所，不收会话 id（编译期）', async () => {
    const { sm } = await setup();
    const misuse = () =>
      // @ts-expect-error 收的是场所（种类与场所键），不是会话 id
      sm.setExtraRoots(GROUP, ['/g']);
    expect(misuse).toBeTypeOf('function');
  });
});
