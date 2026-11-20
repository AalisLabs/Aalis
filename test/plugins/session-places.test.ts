import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { windowDirSegments } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type SessionInfo, type SessionPlace, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { hanging } from '../fixtures/clearing.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { fieldsPlugin, ONEBOT_TYPES, SCHEMA, startSettings } from '../fixtures/session-settings.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 场所：每个会话恰好一个，子会话取根会话的。有聊天窗口的根会话是窗口（键 `平台:类型:目标`，不含机器人账号），owner 的 IM
// 私聊也一样；其余按根会话记下的工作区，没记的是默认工作区。
// 场所记录存在记忆后端里，带显示名与插件的 metadata（会话设置的场所层就在那里），换会话照样生效；默认工作区没有名字，显示名由
// 读者经 placeLabel 给。工作区由 owner 登记，以随机的固定编号标识；取消登记连同它下面的会话一起删，记录与它的设置随之删掉，
// 文件不动；取消登记期间在它里面建根会话、再取消一次、再登记它的目录都被拒，记录要等删完会话树才删，途中被单独删掉、又按 id
// 建回来的会话不删；落盘的一批里先删旧记录、再写新的。窗口的文件夹名由窗口键的三段各自按 UTF-16 码元转义而来。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';
const GROUP_B = 'onebot:20000:group:20001';
const WINDOW = 'onebot:group:20001';
const OWNER_PRIVATE = 'onebot:10000:private:30001';
const OTHER_PRIVATE = 'onebot:10000:private:30002';
const DEFAULT: SessionPlace = { kind: 'workspace', key: 'workspace:default' };
const OWNERS = [{ platform: 'onebot', userId: '30001' }];

const TMP = mkdtempSync(join(tmpdir(), 'zz-places-'));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));
/** 在临时目录下建一个文件夹，返回它的路径 */
const folder = (...parts: string[]) => {
  const dir = join(TMP, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 设场所层的值与按会话读的插件 */
const FIELDS = fieldsPlugin('zz-a', SCHEMA);
const reader = () => FIELDS.reader();

async function setup(options: Partial<Parameters<typeof startSettings>[0]> = {}) {
  const started = await startSettings({
    fields: [FIELDS.definition],
    adapters: [{ platform: 'onebot', sessionTypes: ONEBOT_TYPES }],
    ...options,
  });
  apps.push(started.app);
  const { admin } = started;
  /** 给场所 key 设一项（zz-a 的字段） */
  const setPlace = (key: string, field: string, value: unknown) =>
    admin.update({ layer: { scope: 'place', key } }, { plugin: 'zz-a', key: field, value });
  /** 场所 key 这一层的一行 */
  const placeRow = (key: string, field: string) =>
    admin.rows({ layer: { scope: 'place', key } }).find(row => row.plugin === 'zz-a' && row.key === field);
  return { ...started, setPlace, placeRow };
}

const record = (id: string, fields: Partial<SessionInfo> = {}) => ({
  id,
  name: id,
  children: [],
  status: 'waiting',
  createdAt: 1,
  updatedAt: 1,
  ...fields,
});
const room = (id: string, type: string, multiParty: boolean, targetId: string, selfId: string) =>
  record(id, { originPlatform: 'onebot', originChat: { type, multiParty, selfId, targetId } });
const workspace = (id: string, root: string) => ({
  key: `workspace:${id}`,
  kind: 'workspace',
  name: id,
  root,
  createdAt: 1,
  updatedAt: 1,
});

describe('placeOf', () => {
  const stored = {
    [GROUP]: room(GROUP, 'group', true, '20001', '10000'),
    [GROUP_B]: room(GROUP_B, 'group', true, '20001', '20000'),
    [OWNER_PRIVATE]: room(OWNER_PRIVATE, 'private', false, '30001', '10000'),
    [OTHER_PRIVATE]: room(OTHER_PRIVATE, 'private', false, '30002', '10000'),
    'session-webui': record('session-webui', { createdFrom: 'webui' }),
    'cli-default': record('cli-default', { createdFrom: 'cli' }),
    'session-proj': record('session-proj', { createdFrom: 'webui', workspace: 'w1' }),
    'session-gone': record('session-gone', { createdFrom: 'webui', workspace: 'gone' }),
    'mcp-server': record('mcp-server'),
    'workflow::<编排>': record('workflow::<编排>'),
    'scheduler::<任务>': record('scheduler::<任务>'),
    'onebot:10000:group:20009': record('onebot:10000:group:20009'),
    [`${GROUP}::a`]: record(`${GROUP}::a`, { parentId: GROUP }),
    [`${OWNER_PRIVATE}::a`]: record(`${OWNER_PRIVATE}::a`, { parentId: OWNER_PRIVATE }),
    'session-proj::a': record('session-proj::a', { parentId: 'session-proj' }),
    'session-proj::a::b': record('session-proj::a::b', { parentId: 'session-proj::a' }),
  };
  const places = { 'workspace:w1': workspace('w1', '/zz-proj') };

  it.each<[string, string, SessionPlace]>([
    ['群', GROUP, { kind: 'window', key: WINDOW }],
    ['同一个群里另一个机器人账号的会话', GROUP_B, { kind: 'window', key: WINDOW }],
    ['owner 的 IM 私聊', OWNER_PRIVATE, { kind: 'window', key: 'onebot:private:30001' }],
    ['别人的私聊', OTHER_PRIVATE, { kind: 'window', key: 'onebot:private:30002' }],
    ['WebUI 会话', 'session-webui', DEFAULT],
    ['终端会话', 'cli-default', DEFAULT],
    ['项目会话', 'session-proj', { kind: 'workspace', key: 'workspace:w1' }],
    ['mcp-server', 'mcp-server', DEFAULT],
    ['编排', 'workflow::<编排>', DEFAULT],
    ['定时任务', 'scheduler::<任务>', DEFAULT],
    ['按 id 兜底建档的房间', 'onebot:10000:group:20009', DEFAULT],
    ['群的子会话', `${GROUP}::a`, { kind: 'window', key: WINDOW }],
    ['owner 私聊的子会话', `${OWNER_PRIVATE}::a`, { kind: 'window', key: 'onebot:private:30001' }],
    ['项目会话的孙会话', 'session-proj::a::b', { kind: 'workspace', key: 'workspace:w1' }],
    ['不在会话表里的 id', 'onebot:10000:group:<没有>', DEFAULT],
  ])('%s', async (_name, id, expected) => {
    const { sm } = await setup({ stored, places, owners: OWNERS });
    expect(sm.placeOf(id)).toEqual(expected);
  });

  it('记下的工作区没有记录（坏数据）：按默认工作区，日志点名', async () => {
    const { sm, warns } = await setup({ stored, places, owners: OWNERS });
    expect(sm.placeOf('session-gone')).toEqual(DEFAULT);
    expect(warns.filter(w => w.includes('session-gone') && w.includes('gone'))).toHaveLength(1);
  });

  it('有出生平台的坏数据（聊天窗口读表时去掉了、目标为空）按窗口算，缺的段按空串拼：取不到给默认工作区设的值，日志点名一次', async () => {
    const { sm, warns, setPlace } = await setup({
      stored: {
        'zz-no-chat': record('zz-no-chat', { originPlatform: 'onebot', originChat: { type: 'private' } as never }),
        'zz-no-target': room('zz-no-target', 'private', false, '', '10000'),
      },
      owners: OWNERS,
    });
    await setPlace('workspace:default', 'think', 'high');

    expect(sm.placeOf('zz-no-chat')).toEqual({ kind: 'window', key: 'onebot::' });
    expect(sm.placeOf('zz-no-target')).toEqual({ kind: 'window', key: 'onebot:private:' });
    for (const id of ['zz-no-chat', 'zz-no-target']) {
      expect(reader().get(id).think, id).toBeUndefined();
      expect(
        warns.filter(w => w.includes(id) && w.includes('按窗口')),
        id,
      ).toHaveLength(1);
    }
  });

  it('按 id 兜底建档的房间：第一条原生入站补记来源字段之后变为窗口', async () => {
    const { sm, inbound } = await setup({ stored, places, owners: OWNERS });
    const id = 'onebot:10000:group:20009';
    await inbound({ sessionId: id, platform: 'onebot', sessionType: 'group', groupId: '20009', groupName: '<群>' });
    await expect.poll(() => sm.placeOf(id)).toEqual({ kind: 'window', key: 'onebot:group:20009' });
    expect(sm.getPlace('onebot:group:20009')).toMatchObject({ kind: 'window', name: '<群>' });
  });

  it('类型名不合段写法（适配器发出带冒号或空的类型名）：场所键不二义，场所层的视图照样在平台档之上', async () => {
    const { sm, inbound, placeRow } = await setup({
      doc: { sessionConfig: { platforms: { zz: { 'zz-a': { persona: '<平台>' } } } } },
      adapters: [{ platform: 'zz' }],
    });
    await inbound({ sessionId: 'zz:1', platform: 'zz', sessionType: 'a:b', groupId: 'c' });
    await inbound({ sessionId: 'zz:2', platform: 'zz', sessionType: 'a', groupId: 'b:c' });
    await inbound({ sessionId: 'zz:3', platform: 'zz', sessionType: '', groupId: 'z' });

    const keys = ['zz:1', 'zz:2', 'zz:3'].map(id => sm.placeOf(id).key);
    expect(new Set(keys).size).toBe(3);
    expect(placeRow(keys[2], 'persona')?.source).toBe('platform');
    expect(reader().get('zz:3').persona).toBe('<平台>');
  });
});

describe('windowDirSegments：窗口键的三段各自转成文件夹名', () => {
  /** 按目标取第三段 */
  const target = (targetId: string) => windowDirSegments({ platform: 'onebot', type: 'group', targetId })[2];
  /** 还原一段：单独的 `_` 是空段，`_xxxx` 是一个 UTF-16 码元，其余原样 */
  const decode = (segment: string) =>
    segment === '_'
      ? ''
      : (segment.match(/_[0-9a-f]{4}|[^_]/g) ?? [])
          .map(token => (token.length === 5 ? String.fromCharCode(Number.parseInt(token.slice(1), 16)) : token))
          .join('');
  const SAFE = /^[a-z0-9_-]+$/;

  it.each<[string, string, string]>([
    ['纯数字原样', '20001', '20001'],
    ['小写字母、数字与连字符原样', 'ab-9z', 'ab-9z'],
    ['..', '..', '_002e_002e'],
    ['.', '.', '_002e'],
    ['空段', '', '_'],
    ['斜杠', 'a/b', 'a_002fb'],
    ['反斜杠', 'a\\b', 'a_005cb'],
    ['冒号（频道的 <guild>:<channel>）', '7:8', '7_003a8'],
    ['空格', 'a b', 'a_0020b'],
    ['Windows 不许的字符', '<>"|?*', '_003c_003e_0022_007c_003f_002a'],
    ['控制字符', '\u0001\t\u007f', '_0001_0009_007f'],
    ['汉字一个码元五个字符', '群', '_7fa4'],
    ['基本平面以外的字符按两个码元', '😀', '_d83d_de00'],
    ['孤立的代理项', '\ud800a\udfff', '_d800a_dfff'],
    ['大写字母', 'Ab', '_0041b'],
    ['下划线自己', 'a_b', 'a_005fb'],
    ['尾随点与空格', 'a. ', 'a_002e_0020'],
    ['保留名 con：第一个字符换成它的 _xxxx', 'con', '_0063on'],
    ['保留名 com1', 'com1', '_0063om1'],
    ['保留名 lpt0', 'lpt0', '_006cpt0'],
    ['大写的保留名本来就转义了', 'NUL', '_004e_0055_004c'],
    ['只是以保留名开头的不算', 'console', 'console'],
    ['com 后面两位数字的不是保留名', 'com10', 'com10'],
  ])('%s', (_name, targetId, expected) => {
    expect(target(targetId)).toBe(expected);
    expect(decode(target(targetId)), '还原得回原串').toBe(targetId);
  });

  it('三段各自转义；只差大小写的两个目标结果不同；保留名逐个都换', () => {
    expect(windowDirSegments({ platform: 'OneBot', type: 'a:b', targetId: '' })).toEqual([
      '_004fne_0042ot',
      'a_003ab',
      '_',
    ]);
    expect(target('aB')).not.toBe(target('ab'));
    const reserved = ['con', 'prn', 'aux', 'nul', ...[...'0123456789'].flatMap(n => [`com${n}`, `lpt${n}`])];
    for (const name of reserved) {
      expect(target(name), name).toBe(`_${name.charCodeAt(0).toString(16).padStart(4, '0')}${name.slice(1)}`);
    }
  });

  it('随机串：结果只含 [a-z0-9_-]，还原得回原串，两两不撞（不分大小写比也不撞）', () => {
    // 固定种子的伪随机数（mulberry32），失败时可复现
    let seed = 20261115;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const alphabet = [
      ...'aAzZ09-_. /\\:<>"|?*~%',
      '\u0000',
      '\u001f',
      '群',
      'é',
      '😀',
      'con',
      'NUL',
      '\ud800',
      '\udfff',
    ];
    const inputs = new Set<string>(['', 'con', 'Con', 'CON']);
    while (inputs.size < 3000) {
      const length = Math.floor(random() * 8);
      inputs.add(Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join(''));
    }
    const outputs = new Set<string>();
    for (const input of inputs) {
      const out = target(input);
      expect(out, JSON.stringify(input)).toMatch(SAFE);
      expect(decode(out), JSON.stringify(input)).toBe(input);
      outputs.add(out.toLowerCase());
    }
    expect(outputs.size).toBe(inputs.size);
  });
});

describe('场所记录', () => {
  it('激活后默认工作区的记录在，随会话表落盘；不落盘生成的名字', async () => {
    const { app, sm, mem } = await setup();
    expect(sm.getPlace('workspace:default')).toEqual(DEFAULT);
    await app.stop();
    expect(mem.places.get('workspace:default')).toMatchObject({ kind: 'workspace' });
    expect(mem.places.get('workspace:default')?.name).toBeUndefined();
  });

  it('早先收录、还没有窗口记录的 owner 私聊：收到下一条消息时建窗口的记录', async () => {
    const { sm, inbound } = await setup({
      owners: OWNERS,
      stored: { [OWNER_PRIVATE]: room(OWNER_PRIVATE, 'private', false, '30001', '10000') },
    });
    expect(sm.getPlace('onebot:private:30001')).toBeUndefined();
    await inbound({
      sessionId: OWNER_PRIVATE,
      platform: 'onebot',
      sessionType: 'private',
      userId: '30001',
      nickname: '<我>',
    });
    await expect.poll(() => sm.getPlace('onebot:private:30001')).toMatchObject({ name: '<我>' });
  });

  it('早先收录、还没有窗口记录的 owner 私聊：写附加目录时建上窗口的记录，之后的消息照常改显示名、目录留着', async () => {
    const { sm, host, inbound } = await setup({
      owners: OWNERS,
      stored: { [OWNER_PRIVATE]: room(OWNER_PRIVATE, 'private', false, '30001', '10000') },
    });
    const updated: string[] = [];
    host.events.use.on('session:updated', session => void updated.push(session.id));
    const window = { kind: 'window', key: 'onebot:private:30001', extraRoots: ['/zz-notes'] };

    await sm.setExtraRoots(sm.placeOf(OWNER_PRIVATE), ['/zz-notes']);
    expect(sm.getPlace(window.key)).toEqual({ ...window, name: window.key });
    expect(updated).toEqual([OWNER_PRIVATE]);

    await inbound({
      sessionId: OWNER_PRIVATE,
      platform: 'onebot',
      sessionType: 'private',
      userId: '30001',
      nickname: '<我>',
    });
    await expect.poll(() => sm.getPlace(window.key)).toEqual({ ...window, name: '<我>' });
  });

  it('房间建档时建窗口的记录：显示名取群名或对方昵称，改名后跟着更新；owner 的 IM 私聊一样建', async () => {
    const { sm, inbound } = await setup({ owners: OWNERS });
    await inbound({
      sessionId: GROUP,
      platform: 'onebot',
      sessionType: 'group',
      groupId: '20001',
      groupName: '<群名>',
    });
    await inbound({
      sessionId: OTHER_PRIVATE,
      platform: 'onebot',
      sessionType: 'private',
      userId: '30002',
      nickname: '<乙>',
    });
    await inbound({
      sessionId: OWNER_PRIVATE,
      platform: 'onebot',
      sessionType: 'private',
      userId: '30001',
      nickname: '<我>',
    });

    expect(sm.getPlace(WINDOW)).toEqual({ kind: 'window', key: WINDOW, name: '<群名>' });
    expect(sm.getPlace('onebot:private:30002')).toMatchObject({ name: '<乙>' });
    expect(sm.getPlace('onebot:private:30001')).toEqual({ kind: 'window', key: 'onebot:private:30001', name: '<我>' });
    expect(sm.getPlace('workspace:default')).toEqual(DEFAULT);

    await inbound({
      sessionId: GROUP,
      platform: 'onebot',
      sessionType: 'group',
      groupId: '20001',
      groupName: '<新群名>',
    });
    expect(sm.getPlace(WINDOW)?.name).toBe('<新群名>');
  });

  it('窗口改名：同一窗口里各机器人账号的会话各发一次 session:updated，好让摘要里场所的显示名跟着变', async () => {
    const { host, inbound } = await setup();
    const message = { platform: 'onebot', sessionType: 'group', groupId: '20001', groupName: '<群名>' };
    await inbound({ sessionId: GROUP, ...message });
    await inbound({ sessionId: GROUP_B, ...message });
    const updated: string[] = [];
    host.events.use.on('session:updated', session => void updated.push(session.id));

    await inbound({ sessionId: GROUP, ...message, groupName: '<新群名>' });
    await expect.poll(() => updated.sort()).toEqual([GROUP, GROUP_B].sort());
  });

  it('删掉房间会话，同一个窗口里别的机器人账号再来消息建出的新会话照样取到场所的设置', async () => {
    const { sm, inbound, setPlace, placeRow } = await setup();
    await inbound({ sessionId: GROUP, platform: 'onebot', sessionType: 'group', groupId: '20001' });
    await setPlace(WINDOW, 'persona', '<场所人设>');
    await sm.deleteSession(GROUP);

    await inbound({ sessionId: GROUP_B, platform: 'onebot', sessionType: 'group', groupId: '20001' });
    expect(placeRow(WINDOW, 'persona')?.value).toBe('<场所人设>');
    expect(reader().get(GROUP_B).persona).toBe('<场所人设>');
  });

  it('给默认工作区设的值只有 WebUI 的新会话取到，owner 的 IM 私聊与群取不到；owner 的 IM 私聊取它自己窗口的', async () => {
    const { sm, inbound, setPlace } = await setup({ owners: OWNERS });
    await setPlace('workspace:default', 'think', 'high');
    const mine = await sm.createSession({}, { createdFrom: 'webui' });
    await inbound({ sessionId: OWNER_PRIVATE, platform: 'onebot', sessionType: 'private', userId: '30001' });
    await inbound({ sessionId: GROUP, platform: 'onebot', sessionType: 'group', groupId: '20001' });
    await setPlace('onebot:private:30001', 'persona', '<私聊人设>');

    expect(reader().get(mine.id, { platform: 'webui' }).think).toBe('high');
    expect(reader().get(OWNER_PRIVATE).think).toBeUndefined();
    expect(reader().get(OWNER_PRIVATE).persona).toBe('<私聊人设>');
    expect(reader().get(GROUP).think).toBeUndefined();
  });

  it('记忆后端换胜者：新后端的场所记录整体替换，旧后端的未落盘改动写回旧后端', async () => {
    const fallback = fakeMemory();
    const preferred = fakeMemory(
      {},
      { [WINDOW]: { key: WINDOW, kind: 'window', name: '<群名>', createdAt: 1, updatedAt: 1 } },
    );
    const { app } = hostedApp({});
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, sessionManager });
    host.provide.use(memory, fallback as never, { priority: -100 });
    await app.plugin(sessionManagerPlugin);
    const sm = () => host.sessionManager.use;
    sm().addWorkspace(folder('switch'));

    host.provide.use(memory, preferred as never, { priority: 10, entryId: 'memory-preferred' });
    await expect.poll(() => sm().getPlace(WINDOW)?.name).toBe('<群名>');

    expect(sm().getPlace('workspace:default'), '新后端里没有的默认工作区记录照样补上').toBeDefined();
    expect(
      sm()
        .listWorkspaces()
        .map(w => w.id),
    ).toEqual(['default']);
    expect([...fallback.places.keys()].sort()).toHaveLength(2);
    await app.stop();
    expect([...preferred.places.keys()].sort()).toEqual([WINDOW, 'workspace:default']);
  });
});

describe('工作区', () => {
  it('添加一个目录得到项目工作区：编号与路径无关，显示名取文件夹名；再添加同一个目录返回已有的；两个同名文件夹是两个工作区', async () => {
    const { sm } = await setup();
    const a = folder('a', 'proj');
    const b = folder('b', 'proj');

    const first = sm.addWorkspace(a);
    expect(first).toMatchObject({ existed: false, workspace: { name: 'proj', root: a } });
    expect(first.workspace.id).not.toContain('proj');
    expect(sm.addWorkspace(a)).toEqual({ existed: true, workspace: first.workspace });
    const second = sm.addWorkspace(b);
    expect(second.workspace.id).not.toBe(first.workspace.id);
    expect(second.workspace.name).toBe('proj');

    expect(sm.listWorkspaces()).toEqual([
      { id: 'default' },
      { id: first.workspace.id, name: 'proj', root: a },
      { id: second.workspace.id, name: 'proj', root: b },
    ]);
    expect(sm.getPlace(`workspace:${first.workspace.id}`)).toEqual({
      kind: 'workspace',
      key: `workspace:${first.workspace.id}`,
      name: 'proj',
    });
  });

  it('在项目工作区里建会话：记下所属工作区；没有记录的工作区被拒', async () => {
    const { sm } = await setup();
    const dir = folder('create');
    const { workspace: added } = sm.addWorkspace(dir);

    const work = await sm.createSession({}, { createdFrom: 'webui', workspace: added.id });
    expect(work.workspace).toBe(added.id);
    expect(sm.placeOf(work.id)).toEqual({ kind: 'workspace', key: `workspace:${added.id}` });

    const inDefault = await sm.createSession({}, { createdFrom: 'webui', workspace: 'default' });
    expect(inDefault.workspace, '默认工作区不记').toBeUndefined();
    expect(sm.placeOf(inDefault.id)).toEqual(DEFAULT);

    const count = sm.listSessions().length;
    await expect(sm.createSession({}, { createdFrom: 'webui', workspace: '<没有>' })).rejects.toThrow();
    expect(sm.listSessions()).toHaveLength(count);
  });

  it('取消登记：这个工作区下的会话树（含子会话、含归档的）各发 session:deleted 删掉，记录与场所设置随之删掉，文件不动；别的会话不动；默认工作区不能取消登记', async () => {
    const { app, sm, warns, admin, setPlace } = await setup();
    const dir = folder('remove');
    const worktree = folder('remove-wt');
    const { workspace: added } = sm.addWorkspace(dir);
    const { workspace: kept } = sm.addWorkspace(folder('kept'));
    const key = `workspace:${added.id}`;
    await setPlace(key, 'think', 'high');
    const work = await sm.createSession({}, { createdFrom: 'webui', workspace: added.id });
    await sm.addWorktree(work.id, worktree);
    const child = await sm.createChildSession(work.id, {});
    const grandchild = await sm.createChildSession(child.id, {});
    const archived = await sm.createSession({ status: 'archived' }, { createdFrom: 'webui', workspace: added.id });
    const elsewhere = await sm.createSession({}, { createdFrom: 'webui', workspace: kept.id });
    const other = await sm.createSession({}, { createdFrom: 'webui' });
    const deleted: string[] = [];
    app.bind({ events }).events.use.on('session:deleted', id => void deleted.push(id));

    await sm.removeWorkspace(added.id);

    const removed = [work.id, child.id, grandchild.id, archived.id];
    expect(deleted.sort()).toEqual(removed.sort());
    for (const id of removed) expect(sm.getSession(id), id).toBeUndefined();
    for (const id of [elsewhere.id, other.id]) expect(sm.getSession(id), `别的会话不动：${id}`).toBeDefined();
    expect(sm.placeOf(elsewhere.id)).toEqual({ kind: 'workspace', key: `workspace:${kept.id}` });
    expect(sm.getPlace(key)).toBeUndefined();
    expect(sm.listWorkspaces().map(w => w.id)).toEqual(['default', kept.id]);
    expect(statSync(dir).isDirectory(), '项目文件夹还在').toBe(true);
    expect(statSync(worktree).isDirectory(), 'worktree 还在').toBe(true);
    expect(warns.filter(w => w.includes(added.id))).toEqual([]);

    await expect(sm.removeWorkspace('default')).rejects.toThrow();
    await expect(sm.removeWorkspace(added.id)).rejects.toThrow();
    await expect(
      admin.update({ layer: { scope: 'place', key } }, { plugin: 'zz-a', key: 'think', value: 'off' }),
    ).rejects.toThrow();

    const again = sm.addWorkspace(dir);
    expect(again.existed).toBe(false);
    expect(again.workspace.id, '再添加得到新编号').not.toBe(added.id);
  });

  it('取消登记一开始，这个工作区就不接新的调用：途中在它里面建会话、再取消一次、再登记同一个目录都被拒；做完后这个目录能重新登记', async () => {
    const { host, sm } = await setup();
    const dir = folder('removing');
    const { workspace: old } = sm.addWorkspace(dir);
    await sm.createSession({}, { createdFrom: 'webui', workspace: old.id });
    const during: { added?: unknown; created?: Promise<unknown>; removed?: Promise<void> } = {};
    host.events.use.on('session:deleted', () => {
      if (during.created) return;
      try {
        during.added = sm.addWorkspace(dir);
      } catch (err) {
        during.added = err;
      }
      during.created = sm.createSession({}, { createdFrom: 'webui', workspace: old.id });
      during.removed = sm.removeWorkspace(old.id);
    });

    await sm.removeWorkspace(old.id);
    await expect(during.created).rejects.toThrow(`工作区不存在：${old.id}`);
    await expect(during.removed).rejects.toThrow(`工作区不存在：${old.id}`);
    expect(during.added).toEqual(new Error(`这个目录的工作区正在取消登记：${dir}`));
    expect(sm.listWorkspaces()).toEqual([{ id: 'default' }]);
    expect(sm.listSessions().filter(s => s.workspace === old.id)).toEqual([]);
    const again = sm.addWorkspace(dir);
    expect(again.existed).toBe(false);
    expect(again.workspace.id).not.toBe(old.id);
  });

  it('取消登记时几个根会话里有一个删的时候出错：错交出，其余的照样删掉，工作区照样没了，这个目录能重新登记', async () => {
    const { app, sm } = await setup();
    const dir = folder('failing');
    const { workspace: added } = sm.addWorkspace(dir);
    const key = `workspace:${added.id}`;
    const work = await sm.createSession({ name: '<甲>' }, { createdFrom: 'webui', workspace: added.id });
    const other = await sm.createSession({ name: '<乙>' }, { createdFrom: 'webui', workspace: added.id });
    const error = new Error('<清理出错>');
    app.bind({ hooks }).hooks.use.middleware('memory:clear', async (data, next) => {
      if (data.sessionId === work.id) throw error;
      await next();
    });

    await expect(sm.removeWorkspace(added.id)).rejects.toBe(error);
    expect([sm.getSession(work.id), sm.getSession(other.id)]).toEqual([undefined, undefined]);
    expect(sm.getPlace(key)).toBeUndefined();
    await expect(sm.createSession({}, { createdFrom: 'webui', workspace: added.id })).rejects.toThrow(
      `工作区不存在：${added.id}`,
    );
    expect(sm.addWorkspace(dir).existed).toBe(false);
    expect(sm.listWorkspaces().filter(workspace => workspace.root === dir)).toHaveLength(1);
  });

  it('取消登记只删场所是这个工作区的会话：带着所属工作区的窗口会话（坏数据）不删', async () => {
    const { sm } = await setup({
      stored: { [GROUP]: { ...room(GROUP, 'group', true, '20001', '10000'), workspace: 'w9' } },
      places: { 'workspace:w9': workspace('w9', folder('not-mine')) },
    });
    expect(sm.placeOf(GROUP)).toEqual({ kind: 'window', key: WINDOW });
    await sm.removeWorkspace('w9');
    expect(sm.getSession(GROUP)).toBeDefined();
    expect(sm.listWorkspaces()).toEqual([{ id: 'default' }]);
  });

  it('取消登记途中在还没删到的根会话下开的子会话一起删掉', async () => {
    const { host, sm } = await setup();
    const { workspace: added } = sm.addWorkspace(folder('late-child'));
    const [a, b] = [
      await sm.createSession({}, { createdFrom: 'webui', workspace: added.id }),
      await sm.createSession({}, { createdFrom: 'webui', workspace: added.id }),
    ];
    let child: string | undefined;
    host.events.use.on('session:deleted', async deleted => {
      if (child) return;
      child = '<在建>';
      child = (await sm.createChildSession(deleted === a.id ? b.id : a.id, {})).id;
    });

    await sm.removeWorkspace(added.id);
    expect(child).toBeDefined();
    expect(sm.getSession(child!)).toBeUndefined();
    expect(sm.listSessions()).toEqual([]);
  });

  it('取消登记卡在第一个根会话时，第二个被单独删掉、又按 id 建回（默认工作区）：建回来的留着', async () => {
    const { app, sm } = await setup();
    const { workspace: added } = sm.addWorkspace(folder('reused-id'));
    const first = await sm.createSession({ name: '<甲>' }, { createdFrom: 'webui', workspace: added.id });
    const second = await sm.createSession({ name: '<乙>' }, { createdFrom: 'webui', workspace: added.id });
    const hold = hanging('memory:clear', first.id);
    await hold.install(app);
    await pluginsSettled(app);

    const removing = sm.removeWorkspace(added.id);
    await hold.entered;
    await sm.deleteSession(second.id);
    await sm.createChildSession(second.id, { name: '<子任务>' });
    expect(sm.placeOf(second.id)).toEqual(DEFAULT);
    hold.release();
    await removing;
    expect(sm.getSession(second.id)).toBeDefined();
    expect(sm.getSession(first.id)).toBeUndefined();
  });

  it.each(['', 'rel/dir'])('记下的目录要是绝对路径：给 %j 被拒，什么都不记', async dir => {
    const { sm } = await setup();
    const mine = await sm.createSession({}, { createdFrom: 'webui' });
    expect(() => sm.addWorkspace(dir)).toThrow('目录不是绝对路径');
    await expect(sm.setExtraRoots(sm.placeOf(mine.id), [TMP, dir])).rejects.toThrow('目录不是绝对路径');
    await expect(sm.addWorktree(mine.id, dir)).rejects.toThrow('目录不是绝对路径');
    await expect(sm.setCurrentDir(mine.id, dir)).rejects.toThrow('目录不是绝对路径');
    expect(sm.listWorkspaces()).toEqual([{ id: 'default' }]);
    for (const field of ['worktrees', 'currentDir']) expect(sm.getSession(mine.id), field).not.toHaveProperty(field);
    expect(sm.getPlace(sm.placeOf(mine.id).key)).not.toHaveProperty('extraRoots');
  });

  it('没有会话的工作区：取消登记不等停机也落盘', async () => {
    const { sm, mem } = await setup({ places: { 'workspace:w5': workspace('w5', folder('empty')) } });
    await sm.removeWorkspace('w5');
    await vi.waitFor(() => expect(mem.places.has('workspace:w5')).toBe(false), { timeout: 3000 });
  });

  it('取消登记后马上再登记同一个目录：落盘的一批里先删旧的、再写新的，停在半途不会留下两条', async () => {
    const { sm, mem } = await setup();
    const dir = folder('reordered');
    const { workspace: old } = sm.addWorkspace(dir);
    await vi.waitFor(() => expect(mem.places.has(`workspace:${old.id}`)).toBe(true), { timeout: 3000 });
    const batches: Array<Array<{ op: string; key: string }>> = [];
    const commit = mem.commitMetadata;
    mem.commitMetadata = async ops => {
      batches.push(ops);
      await commit(ops);
    };

    await sm.removeWorkspace(old.id);
    const { workspace: fresh } = sm.addWorkspace(dir);
    await vi.waitFor(() => expect(mem.places.has(`workspace:${fresh.id}`)).toBe(true), { timeout: 3000 });
    const batch = batches.find(ops => ops.some(o => o.key === `workspace:${fresh.id}`)) ?? [];
    const at = (op: string, key: string) => batch.findIndex(o => o.op === op && o.key === key);
    expect(at('del', `workspace:${old.id}`)).toBeGreaterThanOrEqual(0);
    expect(at('del', `workspace:${old.id}`)).toBeLessThan(at('put', `workspace:${fresh.id}`));
  });

  it('取消登记先删会话树、再删记录：删的途中还没删到的会话场所还在，没有坏数据告警', async () => {
    const { host, sm, warns } = await setup();
    const { workspace: added } = sm.addWorkspace(folder('order'));
    const key = `workspace:${added.id}`;
    const ids: string[] = [];
    for (const name of ['<甲>', '<乙>']) {
      ids.push((await sm.createSession({ name }, { createdFrom: 'webui', workspace: added.id })).id);
    }
    const seen: unknown[] = [];
    host.events.use.on('session:deleted', deleted => {
      for (const id of ids) {
        if (id !== deleted && sm.getSession(id)) seen.push([sm.placeOf(id), sm.getPlace(key)]);
      }
    });

    await sm.removeWorkspace(added.id);
    expect(seen).toEqual([
      [
        { kind: 'workspace', key },
        { kind: 'workspace', key, name: 'order' },
      ],
    ]);
    expect(warns.filter(w => w.includes(added.id))).toEqual([]);
  });

  it('取消登记的工作区与它下面的会话从记忆后端删掉，重启后不再列出', async () => {
    const first = await setup({
      stored: { 'session-w9': record('session-w9', { createdFrom: 'webui', workspace: 'w9' }) },
      places: { 'workspace:w9': workspace('w9', folder('persisted')) },
    });
    await first.sm.removeWorkspace('w9');
    await first.app.stop();
    expect(first.mem.places.has('workspace:w9')).toBe(false);
    expect(first.mem.meta.has('session-w9')).toBe(false);

    const second = await setup({
      stored: Object.fromEntries(first.mem.meta),
      places: Object.fromEntries(first.mem.places),
    });
    expect(second.sm.listWorkspaces().map(w => w.id)).toEqual(['default']);
    expect(second.sm.getSession('session-w9')).toBeUndefined();
  });
});

describe('当前目录', () => {
  it('任何会话都能记当前目录，重启后仍在；会话不存在时被拒', async () => {
    const first = await setup();
    const mine = await first.sm.createSession({}, { createdFrom: 'webui' });
    await first.inbound({ sessionId: GROUP, platform: 'onebot', sessionType: 'group', groupId: '20001' });
    await first.sm.setCurrentDir(mine.id, TMP);
    await first.sm.setCurrentDir(GROUP, TMP);
    await expect(first.sm.setCurrentDir('<不存在>', TMP)).rejects.toThrow();
    await first.app.stop();

    const second = await setup({ stored: Object.fromEntries(first.mem.meta) });
    expect(second.sm.getSession(mine.id)?.currentDir).toBe(TMP);
    expect(second.sm.getSession(GROUP)?.currentDir).toBe(TMP);
  });
});
