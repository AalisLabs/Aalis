import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CommandService, commands } from '../../packages/api-commands/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { platform } from '../../packages/api-platform/src/index.js';
import { type ReachService, reach } from '../../packages/api-reach/src/index.js';
import { roomAddressOf, type SessionHoldings, sessionManager } from '../../packages/api-session-manager/src/index.js';
import {
  ErrorFrameSchema,
  RPC_ERROR_CODES,
  SESSION_PROTOCOL_VERSION,
  type SessionMethod,
  type SessionMethodParams,
  type SettingLayer,
  sessionProtocol,
} from '../../packages/api-session-protocol/src/index.js';
import { SESSION_LAYERS } from '../../packages/api-session-settings/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import {
  type App,
  type ConfigDocument,
  ConfigSaveRefusedError,
  definePlugin,
  hostConfig,
  type Logger,
  provide,
  saveFailureText,
  services,
} from '../../packages/core/src/index.js';
import contributionsPlugin from '../../packages/plugin-contributions/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import { defineTexts, toSource } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { provideHome } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { adapterPlugin, openRoom, roomAddress, roomOf, storedRoom } from '../fixtures/rooms.js';
import { CLIENT, client, DETACHED_SURFACE, type Frame } from '../fixtures/session-client.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { fieldsPlugin, ONEBOT_TYPES, OTHER_SCHEMA, SCHEMA } from '../fixtures/session-settings.js';
import { deferred } from '../helpers/deferred.js';
import { holdStep } from '../helpers/hold-step.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 会话服务（plugin-session-server）的前一半：握手；会话列表的分区、分组、状态、排序、搜索与分页，摘要的聊天窗口与场所，
// 已归档的按最后一次对话排、按时间范围取与日期组；
// watch 的增量推送；建、改名、归档、删除与批量，删之前列出会一起停掉的；会话设置的各行与各层（层表、场所、只能设到场所为止的项、全局默认层由
// 服务偏好承担的「模型」）；「我的」区的已读；工作区的分组、登记与取消登记、建在工作区里的会话，列本机文件夹。
// 全部经 sessionProtocol.connect 直接收发帧，不走网络；收到的每个结果与通知都先过协议 schema。
// ════════════════════════════════════════════════════════════

const SEEN_URI = 'pluginData:/session-server/seen.json';
const [MAJOR, MINOR] = SESSION_PROTOCOL_VERSION.split('.');

const apps: App[] = [];
/** 每个 App 一个临时数据目录：会话服务的审批审计写在它下面 */
const homes: string[] = [];
/** 一个临时文件夹（真实路径），用例结束时删掉 */
function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-session-server-dir-')));
  homes.push(dir);
  return dir;
}
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

type Outcome = HookContextMap['agent:turn:after']['outcome'];

/** 以插件提供触及服务（只用到判目录与各组里的主目录，主目录一律是 /zz-home）：停用它即触及服务下线 */
const REACH_PLUGIN = 'zz-reach';
const reachPlugin = (checkDir: ReachService['checkDir']) =>
  definePlugin({
    name: REACH_PLUGIN,
    uses: { provide },
    apply: ({ provide }) => {
      const homeOf: ReachService['homeOf'] = () => '/zz-home';
      provide.use(reach, { checkDir, homeOf } as Partial<ReachService> as never);
    },
  });

/** 此刻实际在用的模型：没设模型时行上带它（声明字段的插件交给会话设置的 actual） */
const NOW_MODEL = { provider: 'zz-llm', model: 'm1' };
/** 代替声明这些字段的插件：一个声明各种项，另一个与它有同名的项（scope） */
const AGENT = () => fieldsPlugin('zz-agent', SCHEMA, { llm: () => ({ value: NOW_MODEL, label: '<此刻的模型>' }) });
const OTHER = () => fieldsPlugin('zz-other', OTHER_SCHEMA);

/** 时钟只假 Date：会话的创建、改动与开口时间取 Date.now()，定时器照常走 */
function clock(at: number): void {
  vi.setSystemTime(at);
}

/** 服务进程时区里的时刻：年、月（1–12）、日、时、分 */
const local = (year: number, month: number, date = 1, hours = 0, minutes = 0) =>
  new Date(year, month - 1, date, hours, minutes).getTime();

/**
 * stored：会话表里预置的记录；mem：记忆后端（给了就不用 stored）；files：插件数据（已读记录）；doc：宿主配置文档（插件配置与 sessionConfig）；
 * unreadable：这些 URI 存在但读不出来（权限错，不是不存在）；save：宿主配置的落盘；settings 为 false 时不装会话设置插件；
 * checkDir：给了就装提供触及服务的插件，判目录用它
 */
async function setup({
  stored = {},
  mem = fakeMemory(stored),
  files = new Map<string, string | Uint8Array>(),
  doc = {},
  unreadable = [],
  unwritable = false,
  save,
  settings = true,
  checkDir,
}: {
  stored?: Record<string, Record<string, unknown>>;
  mem?: ReturnType<typeof fakeMemory>;
  files?: Map<string, string | Uint8Array>;
  doc?: Partial<ConfigDocument>;
  unreadable?: string[];
  unwritable?: boolean;
  save?: (config: ConfigDocument) => Promise<void>;
  settings?: boolean;
  checkDir?: ReachService['checkDir'];
} = {}) {
  vi.useFakeTimers({ toFake: ['Date'] });
  clock(1_000);
  const warns: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
    error() {},
    child: () => logger,
  };
  const { app, store } = hostedApp(doc, { logger, provider: save ? { save } : undefined });
  apps.push(app);
  const home = provideHome(app, homes);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, services, sessionManager, sessionProtocol });
  host.provide.use(memory, mem as never);
  const disk = memoryStorage(files, home);
  const readFile = disk.readFile.bind(disk);
  disk.readFile = (async (uri: string, encoding?: BufferEncoding) => {
    if (unreadable.includes(uri)) throw Object.assign(new Error(`EACCES: ${uri}`), { code: 'EACCES' });
    return readFile(uri, encoding);
  }) as typeof disk.readFile;
  if (unwritable) disk.writeFile = async () => Promise.reject(new Error('ENOSPC: 磁盘已满'));
  host.provide.use(storage, disk);
  const onebot = { platform: 'onebot', sessionTypes: ONEBOT_TYPES };
  // 两个 onebot 实例按会话记下的账号认领：a 管 10000 与 10001，b 管 20000
  const accountOf = (id: string) => roomAddressOf(host.sessionManager.use.getSession(id))?.selfId ?? '';
  await app.plugins.register(
    adapterPlugin('onebot-a', { ...onebot, canHandle: id => /^1000[01]$/.test(accountOf(id)) }),
  );
  await app.plugins.register(adapterPlugin('onebot-b', { ...onebot, canHandle: id => accountOf(id) === '20000' }));
  await app.plugins.register(adapterPlugin('cli', { platform: 'cli', canHandle: id => id === 'cli-default' }));
  await app.plugins.register(sessionManagerPlugin);
  if (checkDir) await app.plugins.register(reachPlugin(checkDir));
  const fields = [AGENT(), OTHER()];
  const plugins = [...(settings ? [sessionSettingsPlugin] : []), ...fields.map(field => field.definition)];
  for (const plugin of plugins) await registerFromDoc(app, store, plugin);
  await app.plugins.register(sessionServerPlugin, {});
  await pluginsSettled(app);
  for (const name of [sessionManagerPlugin.name, sessionServerPlugin.name, ...plugins.map(p => p.name)]) {
    const state = app.plugins.getPlugin(name)?.state;
    if (state !== 'active') throw new Error(`${name} 未激活（state=${state}）`);
  }
  const sm = host.sessionManager.use;

  let turns = 0;
  const messageOf = (sessionId: string): IncomingMessage => ({
    content: '<占位>',
    sessionId,
    platform: sessionId.startsWith('onebot:') ? 'onebot' : 'webui',
  });
  /** 按 agent 的顺序跑一轮：agent:turn:before 的默认动作里执行完回合，最后发 agent:turn:after（error 是出错、被打断的原因） */
  const turn = async (
    sessionId: string,
    outcome: Outcome = 'replied',
    during?: () => Promise<void>,
    error?: string,
  ) => {
    const message = messageOf(sessionId);
    const turnId = `t${++turns}`;
    await host.hooks.use.run(
      'agent:turn:before',
      { turnId, sessionId: message.sessionId, inputs: [{ message }] },
      async () => {
        await during?.();
        await host.hooks.use.run('agent:turn:after', {
          inputs: [{ message }],
          reply: outcome === 'replied' ? '<回复>' : '',
          outcome,
          ...(error === undefined ? {} : { error }),
          sessionId,
          turnId,
        });
      },
    );
  };

  const recreate = async (gate: ReturnType<typeof holdStep>, id: string, status: 'waiting' | 'archived') => {
    await sm.deleteSession(id);
    const fresh = await sm.ensureSession(id, { status });
    gate.release();
    return fresh;
  };

  return { app, host, store, sm, files, disk, warns, turn, recreate, server: () => host.sessionProtocol.use };
}

describe('握手', () => {
  it('回协议版本、实验标记、服务名，以及传输层给的身份与审批面', async () => {
    const { server } = await setup();
    const c = client(server());
    expect(await c.init()).toEqual({
      protocolVersion: SESSION_PROTOCOL_VERSION,
      experimental: true,
      server: { name: '@aalis/plugin-session-server' },
      identity: { platform: 'webui', userId: 'console' },
      surface: 'webui',
      features: {
        send: false,
        rewind: false,
        compress: false,
        settings: true,
        workspaces: false,
        changes: false,
      },
    });
    expect(c.disconnects).toEqual([]);
  });

  it('0.x 的协议号比前两段：前两段不同回 unsupported 并断开，原因写明两边的版本，之后的帧不再处理；只差第三段照常握手', async () => {
    const { server } = await setup();
    const c = client(server());
    const newer = `${MAJOR}.${Number(MINOR) + 1}.0`;
    const err = await c.fail('initialize', { protocolVersion: newer, client: CLIENT });
    expect(err.data?.code).toBe('unsupported');
    expect(c.disconnects).toHaveLength(1);
    expect(c.disconnects[0]).toContain(newer);
    expect(c.disconnects[0]).toContain(SESSION_PROTOCOL_VERSION);
    expect(await c.raw({ jsonrpc: '2.0', id: 99, method: 'sessions/list' })).toEqual([]);

    const d = client(server());
    const patch = `${MAJOR}.${MINOR}.99`;
    expect((await d.call('initialize', { protocolVersion: patch, client: CLIENT })).protocolVersion).toBe(
      SESSION_PROTOCOL_VERSION,
    );
    expect(d.disconnects).toEqual([]);
  });

  it('0.20 的 WebUI 与终端报 1.0：握手被拒，回的是写明两边版本的 unsupported，不是参数不合', async () => {
    const { server } = await setup();
    const c = client(server());
    expect((await c.fail('initialize', { protocolVersion: '1.0', client: CLIENT })).data?.code).toBe('unsupported');
    expect(c.disconnects).toHaveLength(1);
    expect(c.disconnects[0]).toContain('1.0');
  });

  it('握手之前别的请求被拒，握手不能重复', async () => {
    const { server } = await setup();
    const c = client(server());
    expect((await c.fail('sessions/list', {})).code).toBe(RPC_ERROR_CODES.invalidRequest);
    expect((await c.fail('sessions/list', { limit: 0 })).code).toBe(RPC_ERROR_CODES.invalidRequest);
    expect((await c.fail('sessions/unknown', {})).code).toBe(RPC_ERROR_CODES.invalidRequest);
    await c.init();
    expect((await c.fail('initialize', { protocolVersion: SESSION_PROTOCOL_VERSION, client: CLIENT })).code).toBe(
      RPC_ERROR_CODES.invalidRequest,
    );
    expect((await c.list()).sessions).toEqual([]);
  });

  it('坏帧：不是 JSON、不是 JSON-RPC 请求、方法不认识、参数不合，各回对应的错误码', async () => {
    const { server } = await setup();
    const c = client(server());
    await c.init();
    const errorOf = (frames: Frame[]) => {
      expect(frames).toHaveLength(1);
      return ErrorFrameSchema.parse(frames[0]);
    };
    expect(errorOf(await c.raw('{oops'))).toMatchObject({ id: null, error: { code: RPC_ERROR_CODES.parseError } });
    expect(errorOf(await c.raw({ jsonrpc: '2.0', method: 'sessions/list' }))).toMatchObject({
      id: null,
      error: { code: RPC_ERROR_CODES.invalidRequest },
    });
    expect(errorOf(await c.raw({ jsonrpc: '2.0', id: 'x', method: 'sessions/explode' }))).toMatchObject({
      id: 'x',
      error: { code: RPC_ERROR_CODES.methodNotFound },
    });
    expect(
      errorOf(await c.raw({ jsonrpc: '2.0', id: 8, method: 'sessions/list', params: { limit: 0 } })),
    ).toMatchObject({ id: 8, error: { code: RPC_ERROR_CODES.invalidParams } });
  });
});

describe('会话列表', () => {
  it('两区：我的会话在前、房间在后，section 只取一区；房间行带平台、实例、账号与聊天窗口，每个会话带场所', async () => {
    const { server, sm } = await setup();
    const mine = await sm.createSession({ name: '周报' }, { createdFrom: 'webui' });
    clock(2_000);
    await openRoom(sm, 'onebot:10000:group:20001', '读书会');
    clock(3_000);
    await openRoom(sm, 'onebot:20000:private:30001', '小明');
    const c = client(server());
    await c.init();

    const all = await c.list();
    expect(all.sessions.map(s => [s.id, s.section])).toEqual([
      [mine.id, 'owner'],
      [roomOf(sm, 'onebot:20000:private:30001'), 'rooms'],
      [roomOf(sm, 'onebot:10000:group:20001'), 'rooms'],
    ]);
    expect((await c.list({ section: 'owner' })).sessions.map(s => s.id)).toEqual([mine.id]);
    expect((await c.list({ section: 'rooms' })).sessions.map(s => s.id)).toEqual([
      roomOf(sm, 'onebot:20000:private:30001'),
      roomOf(sm, 'onebot:10000:group:20001'),
    ]);
    expect(all.sessions.find(s => s.id === roomOf(sm, 'onebot:10000:group:20001'))).toMatchObject({
      title: '读书会',
      kind: 'room',
      platform: 'onebot',
      instance: 'onebot-a',
      account: '10000',
      chat: { type: 'group', multiParty: true },
      place: { key: 'onebot:group:20001', kind: 'window', name: '读书会' },
    });
    expect(all.sessions.find(s => s.id === roomOf(sm, 'onebot:20000:private:30001'))).toMatchObject({
      chat: { type: 'private', multiParty: false },
      place: { key: 'onebot:private:30001', kind: 'window', name: '小明' },
    });
    const own = all.sessions.find(s => s.id === mine.id);
    expect(own).toMatchObject({
      title: '周报',
      kind: 'owner',
      place: { key: 'workspace:default', kind: 'workspace', name: '默认工作区' },
    });
    expect(own?.instance).toBeUndefined();
    expect(own?.account).toBeUndefined();
    expect(own?.chat).toBeUndefined();
  });

  it('被打断：最近一轮被打断、现在没在跑时 interrupted 为真，reason 是那一轮的原因；在跑时与下一轮换成别的结局之后为假、不带原因', async () => {
    const { server, sm, turn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    await turn(s.id, 'interrupted', undefined, '<断网>');
    const c = client(server());
    await c.init();
    expect(await c.summary(s.id)).toMatchObject({ interrupted: true, error: false, reason: '<断网>' });

    const held = deferred();
    const running = turn(s.id, 'replied', () => held.promise);
    await vi.waitFor(async () => expect((await c.summary(s.id)).running).toBe(true));
    expect(await c.summary(s.id)).toMatchObject({ interrupted: false });
    expect(await c.summary(s.id)).not.toHaveProperty('reason');
    held.resolve();
    await running;
    expect(await c.summary(s.id)).toMatchObject({ interrupted: false, running: false });
    expect(await c.summary(s.id)).not.toHaveProperty('reason');
  });

  it('「我的」区：出错、被打断、完成未读、运行中依次排在前面，其余按最后活动从新到旧；房间不记未读', async () => {
    const { server, sm, turn } = await setup();
    const ids: Record<string, string> = {};
    for (const [i, name] of ['A', 'B', 'C', 'D', 'E', 'F'].entries()) {
      clock(1_000 + i);
      ids[name] = (await sm.createSession({ name })).id;
    }
    await openRoom(sm, 'onebot:10000:group:1', '群');
    clock(5_000);
    await turn(ids.D, 'replied');
    await turn(ids.B, 'error');
    await turn(ids.F, 'interrupted');
    await turn(roomOf(sm, 'onebot:10000:group:1'), 'replied');
    const held = deferred();
    const running = turn(ids.C, 'replied', () => held.promise);
    const c = client(server());
    await c.init();
    await vi.waitFor(async () => expect((await c.summary(ids.C)).running).toBe(true));

    const owner = (await c.list({ section: 'owner' })).sessions;
    expect(owner.map(s => s.title)).toEqual(['B', 'F', 'D', 'C', 'E', 'A']);
    expect(owner.map(s => [s.title, s.error, s.interrupted, s.unread, s.running])).toEqual([
      ['B', true, false, false, false],
      ['F', false, true, false, false],
      ['D', false, false, true, false],
      ['C', false, false, false, true],
      ['E', false, false, false, false],
      ['A', false, false, false, false],
    ]);
    const room = await c.summary(roomOf(sm, 'onebot:10000:group:1'));
    expect(room).toMatchObject({ unread: false, lastReplyAt: 5_000 });

    held.resolve();
    await running;
    expect((await c.summary(ids.C)).running).toBe(false);
  });

  it('房间按最后活动排；按接管的适配器实例分组，组里有房间数与账号数，没记下实例的按平台成一组；组不受搜索影响', async () => {
    const { server, sm } = await setup();
    for (const [at, spec] of [
      [1_000, 'onebot:10000:group:1'],
      [1_500, 'onebot:10000:private:5'],
      [2_000, 'onebot:20000:private:3'],
      [3_000, 'onebot:10001:group:2'],
      [4_000, 'onebot:30000:group:4'],
    ] as const) {
      clock(at);
      await openRoom(sm, spec, spec);
    }
    const c = client(server());
    await c.init();

    const rooms = await c.list({ section: 'rooms' });
    expect(rooms.sessions.map(s => [s.id, s.instance])).toEqual([
      [roomOf(sm, 'onebot:30000:group:4'), undefined],
      [roomOf(sm, 'onebot:10001:group:2'), 'onebot-a'],
      [roomOf(sm, 'onebot:20000:private:3'), 'onebot-b'],
      [roomOf(sm, 'onebot:10000:private:5'), 'onebot-a'],
      [roomOf(sm, 'onebot:10000:group:1'), 'onebot-a'],
    ]);
    const groups = [
      { platform: 'onebot', instance: 'onebot-a', label: 'onebot-a', rooms: 3, accounts: 2 },
      { platform: 'onebot', instance: 'onebot-b', label: 'onebot-b', rooms: 1, accounts: 1 },
      { platform: 'onebot', label: 'onebot', rooms: 1, accounts: 1 },
    ];
    expect(rooms.groups).toEqual(groups);
    const searched = await c.list({ query: 'group:2' });
    expect(searched.sessions.map(s => s.id)).toEqual([roomOf(sm, 'onebot:10001:group:2')]);
    expect(searched.groups).toEqual(groups);
  });

  it('一组房间：instance 只列这个实例接管的，platform 只列这个平台还没记下实例的；已归档的房间不进分组；组名是实例的显示名', async () => {
    const { app, server, sm } = await setup();
    const adapter = definePlugin({
      name: 'qq-adapter',
      displayName: 'QQ 机器人',
      uses: { provide },
      apply: ({ provide }) => {
        provide.use(platform, {
          platform: 'onebot',
          canHandle: (id: string) => roomAddressOf(sm.getSession(id))?.selfId === '40000',
          getConnections: () => [],
          sendMessage: async () => {},
        } as never);
      },
    });
    await app.plugins.register(adapter, {}, 'qq-adapter:work');
    for (const spec of [
      'onebot:10000:group:1',
      'onebot:10000:group:2',
      'onebot:40000:group:3',
      'onebot:30000:group:4',
    ]) {
      await openRoom(sm, spec, spec);
    }
    await sm.updateSession(roomOf(sm, 'onebot:10000:group:2'), { status: 'archived' });
    const c = client(server());
    await c.init();
    const ids = async (params: Parameters<typeof c.list>[0]) => (await c.list(params)).sessions.map(s => s.id);

    expect(await ids({ instance: 'onebot-a' })).toEqual([roomOf(sm, 'onebot:10000:group:1')]);
    expect(await ids({ instance: 'onebot-a', archived: true })).toEqual([roomOf(sm, 'onebot:10000:group:2')]);
    expect(await ids({ instance: 'qq-adapter:work' })).toEqual([roomOf(sm, 'onebot:40000:group:3')]);
    expect(await ids({ platform: 'onebot' })).toEqual([roomOf(sm, 'onebot:30000:group:4')]);
    expect((await c.fail('sessions/list', { instance: 'onebot-a', platform: 'onebot' })).code).toBe(
      RPC_ERROR_CODES.invalidParams,
    );
    expect((await c.list()).groups).toEqual([
      { platform: 'onebot', instance: 'onebot-a', label: 'onebot-a', rooms: 1, accounts: 1 },
      {
        platform: 'onebot',
        instance: 'qq-adapter:work',
        label: 'QQ 机器人（work）',
        rooms: 1,
        accounts: 1,
      },
      { platform: 'onebot', label: 'onebot', rooms: 1, accounts: 1 },
    ]);
  });

  it('不给 parentId、archived 为真时另带 archivedGroups：已归档的房间同样分组，数的是已归档的房间，不受搜索影响', async () => {
    const { server, sm } = await setup();
    for (const spec of [
      'onebot:10000:group:1',
      'onebot:10001:group:2',
      'onebot:20000:group:3',
      'onebot:20000:private:5',
      'onebot:30000:group:4',
    ]) {
      await openRoom(sm, spec, spec);
    }
    for (const spec of [
      'onebot:10001:group:2',
      'onebot:20000:group:3',
      'onebot:20000:private:5',
      'onebot:30000:group:4',
    ])
      await sm.updateSession(roomOf(sm, spec), { status: 'archived' });
    const c = client(server());
    await c.init();

    const archivedGroups = [
      { platform: 'onebot', instance: 'onebot-a', label: 'onebot-a', rooms: 1, accounts: 1 },
      { platform: 'onebot', instance: 'onebot-b', label: 'onebot-b', rooms: 2, accounts: 1 },
      { platform: 'onebot', label: 'onebot', rooms: 1, accounts: 1 },
    ];
    const archived = await c.list({ archived: true });
    expect(archived.groups).toEqual([
      { platform: 'onebot', instance: 'onebot-a', label: 'onebot-a', rooms: 1, accounts: 1 },
    ]);
    expect(archived.archivedGroups).toEqual(archivedGroups);
    expect((await c.list({ archived: true, query: 'group:3', limit: 1 })).archivedGroups).toEqual(archivedGroups);
    expect((await c.list()).archivedGroups).toBeUndefined();
    expect((await c.list({ archived: false })).archivedGroups).toBeUndefined();
    expect(
      (await c.list({ parentId: roomOf(sm, 'onebot:20000:group:3'), archived: true })).archivedGroups,
    ).toBeUndefined();
  });

  it('搜索：名称、标题、id 与「平台:群号」都能命中，不分大小写', async () => {
    const { server, sm } = await setup();
    const weekly = await sm.createSession({ name: '会话 1' });
    await sm.updateSessionTitle(weekly.id, 'Weekly Report');
    await openRoom(sm, 'onebot:10000:group:20001', '读书会');
    await openRoom(sm, 'onebot:10000:group:20002', '跑团');
    const c = client(server());
    await c.init();
    const ids = async (query: string) => (await c.list({ query })).sessions.map(s => s.id);

    expect(await ids('  weekly  ')).toEqual([weekly.id]);
    expect(await ids('会话 1')).toEqual([weekly.id]);
    expect(await ids('读书')).toEqual([roomOf(sm, 'onebot:10000:group:20001')]);
    const team = roomOf(sm, 'onebot:10000:group:20002');
    expect(await ids(team.slice(-6).toUpperCase())).toEqual([team]);
    expect(await ids('ONEBOT:20001')).toEqual([roomOf(sm, 'onebot:10000:group:20001')]);
    expect(await ids('qq:20001')).toEqual([]);
  });

  it('分页：nextCursor 接着上一页取，最后一页没有；坏的 cursor 回参数错误', async () => {
    const { server, sm } = await setup();
    for (let i = 0; i < 5; i++) {
      clock(1_000 + i);
      await sm.createSession({ name: `S${i}` });
    }
    const c = client(server());
    await c.init();
    const titles: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await c.list({ limit: 2, cursor });
      titles.push(...page.sessions.map(s => s.title));
      cursor = page.nextCursor;
      pages++;
    } while (cursor !== undefined);
    expect(pages).toBe(3);
    expect(titles).toEqual(['S4', 'S3', 'S2', 'S1', 'S0']);
    for (const bad of ['abc', '3', '[]', '[0,"1","a"]', '["0",1,"a"]', '[0,1,2]', '{}', 'null']) {
      expect((await c.fail('sessions/list', { cursor: bad })).code, bad).toBe(RPC_ERROR_CODES.invalidParams);
    }
  });

  it.each([false, true])('分页途中前面的会话删掉、挪走，后面没动过的一条不漏（archived：%s）', async archived => {
    const { server, sm } = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      // 后四条在同一毫秒建档、归档
      clock(1_000 + (i < 2 ? i : 2));
      const { id } = await sm.createSession({ name: `S${i}` });
      if (archived) await sm.updateSession(id, { status: 'archived' });
      ids.push(id);
    }
    const c = client(server());
    await c.init();
    const first = await c.list({ archived, limit: 2 });
    const seen = first.sessions.map(s => s.id);
    await sm.deleteSession(seen[0]);
    // 另一条离开原来的位置：没归档的改名后排到最前，归档的恢复出列
    clock(9_000);
    await sm.updateSession(seen[1], archived ? { status: 'active' } : { name: '改过' });
    let cursor = first.nextCursor;
    while (cursor !== undefined) {
      const page = await c.list({ archived, limit: 1, cursor });
      seen.push(...page.sessions.map(s => s.id));
      cursor = page.nextCursor;
    }
    expect(seen.toSorted()).toEqual(ids.toSorted());
    expect(seen.slice(-2)).toEqual([ids[1], ids[0]]);
  });

  it('parentId 列出直接子会话，子会话归在根会话的区里、不进根列表；父会话不存在回 not-found', async () => {
    const { server, sm } = await setup();
    const root = await sm.createSession({ name: '根' }, { createdFrom: 'webui' });
    const child = await sm.createChildSession(root.id, { name: '子' });
    const grandchild = await sm.createChildSession(child.id, { name: '孙' });
    await openRoom(sm, 'onebot:10000:group:1', '群');
    const roomChild = await sm.createChildSession(roomOf(sm, 'onebot:10000:group:1'), { name: '群里的子会话' });
    const c = client(server());
    await c.init();

    expect((await c.list()).sessions.map(s => s.id)).not.toContain(child.id);
    expect((await c.summary(root.id)).childCount).toBe(1);
    const children = (await c.list({ parentId: root.id })).sessions;
    expect(children.map(s => [s.id, s.kind, s.section, s.parentId, s.childCount])).toEqual([
      [child.id, 'task', 'owner', root.id, 1],
    ]);
    expect((await c.list({ parentId: child.id })).sessions.map(s => [s.id, s.section])).toEqual([
      [grandchild.id, 'owner'],
    ]);
    expect(
      (await c.list({ parentId: roomOf(sm, 'onebot:10000:group:1') })).sessions.map(s => [s.id, s.section]),
    ).toEqual([[roomChild.id, 'rooms']]);
    // 按 id 兜底建出的空记录（根会话）没有场所层，摘要里不给场所；它的子会话同样没有
    const unfiled = await sm.ensureSession('zz-unfiled');
    const underUnfiled = await sm.createChildSession(unfiled.id, { name: '空记录下的子会话' });
    expect((await c.summary(unfiled.id)).place).toBeUndefined();
    const [unfiledChild] = (await c.list({ parentId: unfiled.id })).sessions;
    expect(unfiledChild).toMatchObject({ id: underUnfiled.id });
    expect(unfiledChild.place).toBeUndefined();
    // 子会话的场所与聊天窗口取根会话的
    const [deep] = (await c.list({ parentId: child.id })).sessions;
    expect(deep).toMatchObject({
      place: { key: 'workspace:default', kind: 'workspace' },
      ancestors: [
        { id: root.id, title: '根' },
        { id: child.id, title: '子' },
      ],
    });
    expect(deep.chat).toBeUndefined();
    const [inRoom] = (await c.list({ parentId: roomOf(sm, 'onebot:10000:group:1') })).sessions;
    expect(inRoom).toMatchObject({
      chat: { type: 'group', multiParty: true },
      place: { key: 'onebot:group:1', kind: 'window', name: '群' },
    });
    expect((await c.fail('sessions/list', { parentId: 'session-nope' })).data?.code).toBe('not-found');
  });

  it('已归档的按最后一次对话排（最后一轮结束的时刻，没对话过的按建档时刻），归档与改名刷新的最后活动不影响；from、to 按同一个时刻筛，from 含、to 不含，没归档的列表同样筛', async () => {
    const { server, sm, turn } = await setup();
    const ids: Record<string, string> = {};
    for (const [at, name] of [
      [1_000, 'P'],
      [2_000, 'Q'],
      [3_000, 'R'],
      [4_000, 'S'],
    ] as const) {
      clock(at);
      ids[name] = (await sm.createSession({ name })).id;
    }
    clock(5_000);
    // 静默的一轮：她没开口，不算完成未读，排序只看最后一次对话
    await turn(ids.P, 'silent');
    const c = client(server());
    await c.init();
    for (const [at, name] of [
      [6_000, 'P'],
      [7_000, 'R'],
      [8_000, 'Q'],
    ] as const) {
      clock(at);
      await c.call('session/archive', { sessionId: ids[name] });
    }
    clock(9_000);
    await c.call('session/rename', { sessionId: ids.R, title: 'R2' });
    const titles = async (params: SessionMethodParams<'sessions/list'>) =>
      (await c.list(params)).sessions.map(s => s.title);

    expect(await titles({ archived: true })).toEqual(['P', 'R2', 'Q']);
    expect(await titles({ archived: true, from: 2_000, to: 5_000 })).toEqual(['R2', 'Q']);
    expect(await titles({ archived: true, from: 5_000 })).toEqual(['P']);
    expect(await titles({ archived: true, to: 2_000 })).toEqual([]);
    expect(await titles({ section: 'owner', from: 4_000 })).toEqual(['S']);
  });

  it('archived 为真、不给 parentId 时带日期组：已归档的根会话按最后一次对话在服务进程时区里的日子分今天、昨天、近 7 天、近 30 天，更早的今年按月、往年按年（年里有月）；只列有会话的组，新的在前；不受分区、搜索、时间范围与分页影响；别的列表不带', async () => {
    const { server, sm, turn } = await setup();
    const NOW = local(2026, 12, 5, 12);
    const day = (back: number) => local(2026, 12, 5 - back);
    const archived: string[] = [];
    const make = async (at: number, archive = true) => {
      clock(at);
      const session = await sm.createSession({ name: `S${at}` });
      if (archive) archived.push(session.id);
      return session;
    };
    await make(local(2026, 12, 5, 0, 1));
    await make(local(2026, 12, 4, 23, 59));
    await make(day(6));
    await make(day(6) - 1);
    await make(day(29));
    await make(day(29) - 1);
    await make(local(2026, 3, 3));
    await make(local(2025, 12, 31, 23));
    await make(local(2025, 1, 15));
    await make(local(2023, 7, 1));
    await make(local(2024, 5, 1), false);
    // 2022 年建的、今天才对话过：按最后一次对话算在今天
    const talked = await make(local(2022, 6, 1));
    clock(NOW - 60_000);
    await turn(talked.id);
    await openRoom(sm, 'onebot:10000:group:1', '群');
    const room = roomOf(sm, 'onebot:10000:group:1');
    archived.push(room);
    // 子会话不算：它要是算进去，会多出 2021 年一组
    clock(local(2021, 1, 1));
    const child = await sm.createChildSession(room, { name: '子' });
    clock(NOW);
    for (const id of [...archived, child.id]) await sm.updateSession(id, { status: 'archived' });
    const c = client(server());
    await c.init();

    const dates = [
      { span: 'today', from: day(0) },
      { span: 'yesterday', from: day(1), to: day(0) },
      { span: 'last7', from: day(6), to: day(1) },
      { span: 'last30', from: day(29), to: day(6) },
      { span: 'month', month: 11, from: local(2026, 11), to: day(29) },
      { span: 'month', month: 3, from: local(2026, 3), to: local(2026, 4) },
      {
        span: 'year',
        year: 2025,
        from: local(2025, 1),
        to: local(2026, 1),
        months: [
          { month: 12, from: local(2025, 12), to: local(2026, 1) },
          { month: 1, from: local(2025, 1), to: local(2025, 2) },
        ],
      },
      {
        span: 'year',
        year: 2023,
        from: local(2023, 1),
        to: local(2024, 1),
        months: [{ month: 7, from: local(2023, 7), to: local(2023, 8) }],
      },
    ];
    expect((await c.list({ archived: true })).dates).toEqual(dates);
    for (const params of [
      { section: 'rooms' as const },
      { query: '没有这个' },
      { from: day(1), to: day(0) },
      { limit: 1, cursor: (await c.list({ archived: true, limit: 1 })).nextCursor },
    ]) {
      expect((await c.list({ archived: true, ...params })).dates, JSON.stringify(params)).toEqual(dates);
    }
    expect((await c.list({ archived: true, from: day(0) })).sessions.map(s => s.id).sort()).toEqual(
      [archived[0], talked.id, room].sort(),
    );
    expect((await c.list()).dates).toBeUndefined();
    expect((await c.list({ archived: false })).dates).toBeUndefined();
    expect((await c.list({ parentId: room, archived: true })).dates).toBeUndefined();
  });

  it('日期组：近 30 天跨进去年时，往年那一年与它的月截到近 30 天的起点；年头一天的今天、昨天各成一组，同一个月的几个会话成一组', async () => {
    const { server, sm } = await setup();
    for (const at of [
      local(2027, 1, 1, 8),
      local(2026, 12, 31, 8),
      local(2026, 12, 10),
      local(2026, 12, 2),
      local(2026, 12, 1, 23),
    ]) {
      clock(at);
      const session = await sm.createSession({ name: String(at) });
      await sm.updateSession(session.id, { status: 'archived' });
    }
    clock(local(2027, 1, 1, 12));
    const c = client(server());
    await c.init();
    const cut = local(2026, 12, 3);
    expect((await c.list({ archived: true })).dates).toEqual([
      { span: 'today', from: local(2027, 1, 1) },
      { span: 'yesterday', from: local(2026, 12, 31), to: local(2027, 1, 1) },
      { span: 'last30', from: cut, to: local(2026, 12, 26) },
      {
        span: 'year',
        year: 2026,
        from: local(2026, 1),
        to: cut,
        months: [{ month: 12, from: local(2026, 12), to: cut }],
      },
    ]);
  });
});

describe('watch 增量', () => {
  it('显示名变化时各级子孙的增量路径与快照相同，普通更新和标题遮住的改名不推子孙', async () => {
    const { sm, server, app, host } = await setup();
    const root = await sm.createSession({ name: '建档名' });
    const child = await sm.createChildSession(root.id);
    const leaf = await sm.createChildSession(child.id);
    await app.plugins.reload(sessionServerPlugin.name);
    const c = client(server());
    await c.init();
    await c.call('sessions/watch', {});
    const changes = () => c.notifications('sessions/changed').at(-1)!.upserts;
    await host.events.use.emit('llm:usage', {
      provider: 'zz',
      model: 'zz',
      sessionId: root.id,
      startedAt: 0,
      inputTokens: 1,
      outputTokens: 2,
    });
    await macrotask();
    expect(changes().map(s => s.id)).toEqual([root.id]);
    await sm.updateSession(root.id, { name: '原名' });
    expect(changes().find(s => s.id === leaf.id)?.ancestors?.[0].title).toBe('原名');
    await c.call('session/rename', { sessionId: root.id, title: '新名' });
    const renamed = changes();
    for (const s of [child, leaf]) {
      const fresh = (await c.subscribe(s.id)).snapshot.session;
      expect(fresh.ancestors?.[0].title).toBe('新名');
      expect(renamed.find(row => row.id === s.id)?.ancestors).toEqual(fresh.ancestors);
    }
    await sm.updateSession(root.id, { name: '别名' });
    expect(changes().map(s => s.id)).toEqual([root.id]);
  });

  it('建档、改名、子会话增删与删除各推一条增量，带最新的分组；没 watch 的连接收不到，连接关闭后不再推送', async () => {
    const { server, sm } = await setup();
    const watcher = client(server());
    const quiet = client(server());
    await watcher.init();
    await quiet.init();
    await watcher.call('sessions/watch', {});
    const changes = () => watcher.notifications('sessions/changed');

    const { session } = await watcher.call('session/create', { name: '新会话' });
    expect(
      changes()
        .at(-1)
        ?.upserts.map(s => s.id),
    ).toEqual([session.id]);

    await watcher.call('session/rename', { sessionId: session.id, title: '改过的名字' });
    expect(
      changes()
        .at(-1)
        ?.upserts.map(s => s.title),
    ).toEqual(['改过的名字']);

    const { session: child } = await watcher.call('session/create', { name: '子', parentId: session.id });
    const afterChild = changes().flatMap(n => n.upserts);
    expect(afterChild.find(s => s.id === child.id)?.parentId).toBe(session.id);
    expect(afterChild.filter(s => s.id === session.id).at(-1)?.childCount).toBe(1);

    await watcher.call('session/delete', { sessionId: child.id });
    expect(changes().some(n => n.removes.includes(child.id))).toBe(true);
    expect(
      changes()
        .flatMap(n => n.upserts)
        .filter(s => s.id === session.id)
        .at(-1)?.childCount,
    ).toBe(0);

    await openRoom(sm, 'onebot:10000:group:1', '群');
    expect(changes().at(-1)?.groups).toEqual([
      { platform: 'onebot', instance: 'onebot-a', label: 'onebot-a', rooms: 1, accounts: 1 },
    ]);

    await watcher.call('session/delete', { sessionId: session.id });
    expect(changes().at(-1)).toMatchObject({ upserts: [], removes: [session.id] });
    expect(quiet.notifications('sessions/changed')).toEqual([]);

    watcher.conn.close();
    const seen = watcher.frames.length;
    await sm.createSession({ name: '关闭之后' });
    expect(watcher.frames.length).toBe(seen);
  });

  it('新房间的记录写盘失败撤回：落定期间拉的列表、别的会话变动推的分组、同一窗口另一个账号的房间改窗口名推的增量里都没有它', async () => {
    const OTHER = 'onebot:10001:group:20001';
    const mem = fakeMemory({ [OTHER]: storedRoom(OTHER) });
    const writing = deferred();
    const fail = deferred();
    mem.commitMetadata = async () => {
      writing.resolve();
      await fail.promise;
      throw new Error('<写盘失败>');
    };
    const { server, sm } = await setup({ mem });
    const c = client(server());
    await c.init();
    await c.call('sessions/watch', {});
    const room = sm.openRoom(roomAddress('onebot:10000:group:20001'));
    await writing.promise;
    expect((await c.list()).sessions.map(s => s.id)).toEqual([OTHER]);
    await sm.createSession({ name: '<别的会话>' });
    await sm.recordInbound({
      content: '<消息>',
      sessionId: OTHER,
      platform: 'onebot',
      selfId: '10001',
      sessionType: 'group',
      groupId: '20001',
      groupName: '<新群名>',
    });
    await macrotask();
    fail.resolve();
    expect(await sm.roomSettled(room.id)).toBe(false);

    const pushed = c.notifications('sessions/changed');
    expect(
      pushed.flatMap(n => n.upserts).some(s => s.place?.name === '<新群名>'),
      '那个账号的房间照常推',
    ).toBe(true);
    expect(pushed.flatMap(n => n.upserts.map(s => s.id))).not.toContain(room.id);
    for (const { groups } of pushed) expect(groups.reduce((sum, g) => sum + g.rooms, 0)).toBe(1);
    expect((await c.list()).sessions.map(s => s.id)).not.toContain(room.id);
  });

  it('回合开始与结束推送运行状态', async () => {
    const { server, sm, turn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    await c.call('sessions/watch', {});
    const states = () =>
      c
        .notifications('sessions/changed')
        .flatMap(n => n.upserts)
        .filter(u => u.id === s.id)
        .map(u => u.running);

    const held = deferred();
    const running = turn(s.id, 'replied', () => held.promise);
    await vi.waitFor(() => expect(states()).toContain(true));
    held.resolve();
    await running;
    expect(states().at(-1)).toBe(false);
  });
});

describe('已读', () => {
  it('markSeen 之后不再未读：别的连接看到同一结果，watch 的连接收到推送；她再开口又变成未读', async () => {
    const { server, sm, turn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    clock(2_000);
    await turn(s.id, 'replied');
    const a = client(server());
    const b = client(server());
    await a.init();
    await b.init();
    await b.call('sessions/watch', {});
    expect((await a.summary(s.id)).unread).toBe(true);

    clock(3_000);
    await a.call('session/markSeen', { sessionId: s.id });
    expect((await a.summary(s.id)).unread).toBe(false);
    expect((await b.summary(s.id)).unread).toBe(false);
    expect(
      b
        .notifications('sessions/changed')
        .flatMap(n => n.upserts)
        .at(-1),
    ).toMatchObject({
      id: s.id,
      unread: false,
    });

    clock(4_000);
    await turn(s.id, 'replied');
    expect((await b.summary(s.id)).unread).toBe(true);
    expect((await a.fail('session/markSeen', { sessionId: 'session-nope' })).data?.code).toBe('not-found');
  });

  it('已读时间落在插件数据里：会话服务重启后仍然已读；重启时断开旧连接；删掉的会话不再留已读记录', async () => {
    const { app, server, sm, turn, files } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const other = await sm.createSession({ name: 'T' });
    await turn(s.id, 'replied');
    await turn(other.id, 'replied');
    const c = client(server());
    await c.init();
    clock(2_000);
    await c.call('session/markSeen', { sessionId: s.id });
    await c.call('session/markSeen', { sessionId: other.id });
    expect(JSON.parse(String(files.get(SEEN_URI)))).toEqual({ seen: { [s.id]: 2_000, [other.id]: 2_000 } });

    await app.plugins.reload(sessionServerPlugin.name);
    expect(c.disconnects).toHaveLength(1);
    const d = client(server());
    await d.init();
    expect((await d.summary(s.id)).unread).toBe(false);

    await d.call('session/delete', { sessionId: other.id });
    await vi.waitFor(() => expect(JSON.parse(String(files.get(SEEN_URI)))).toEqual({ seen: { [s.id]: 2_000 } }));
  });

  it('会话服务停用期间删掉的会话：重新启用时读回已读记录就丢掉它，下次落盘不写回；在的会话照旧已读', async () => {
    const { app, server, sm, turn, files } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const other = await sm.createSession({ name: 'T' });
    await turn(s.id, 'replied');
    const c = client(server());
    await c.init();
    clock(2_000);
    await c.call('session/markSeen', { sessionId: s.id });
    await c.call('session/markSeen', { sessionId: other.id });

    await app.plugins.disable(sessionServerPlugin.name);
    await sm.deleteSession(other.id);
    expect(JSON.parse(String(files.get(SEEN_URI)))).toEqual({ seen: { [s.id]: 2_000, [other.id]: 2_000 } });
    await app.plugins.enable(sessionServerPlugin.name);
    await pluginsSettled(app);

    const third = await sm.createSession({ name: 'U' });
    const d = client(server());
    await d.init();
    expect((await d.summary(s.id)).unread).toBe(false);
    clock(3_000);
    await d.call('session/markSeen', { sessionId: third.id });
    expect(JSON.parse(String(files.get(SEEN_URI)))).toEqual({ seen: { [s.id]: 2_000, [third.id]: 3_000 } });
  });

  it('按同一个 id 删掉又补建的会话：重新激活时照旧保留它的已读记录', async () => {
    const { app, server, sm, files } = await setup();
    await sm.ensureSession('zz-fixed-id', { name: 'F' });
    await sm.deleteSession('zz-fixed-id');
    await sm.ensureSession('zz-fixed-id', { name: 'F' });
    expect(sm.generationOf('zz-fixed-id')).not.toBe(0);
    const c = client(server());
    await c.init();
    clock(2_000);
    await c.call('session/markSeen', { sessionId: 'zz-fixed-id' });

    await app.plugins.reload(sessionServerPlugin.name);
    const other = await sm.createSession({ name: 'T' });
    const d = client(server());
    await d.init();
    clock(3_000);
    await d.call('session/markSeen', { sessionId: other.id });
    expect(JSON.parse(String(files.get(SEEN_URI)))).toEqual({ seen: { 'zz-fixed-id': 2_000, [other.id]: 3_000 } });
  });

  it.each<[string, number | undefined]>([
    ['会话管理没记着删过', 0],
    ['会话表没读出来', undefined],
  ])('读回时会话表里没有、%s的记录照留', async (_name, times) => {
    const files = new Map<string, string | Uint8Array>([[SEEN_URI, '{"seen":{"session-elsewhere":5}}']]);
    const { app, server, sm } = await setup({ files });
    vi.spyOn(app.bind({ services }).services.use.get(sessionManager)!, 'generationOf').mockReturnValue(times);
    await app.plugins.reload(sessionServerPlugin.name);
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    await c.call('session/markSeen', { sessionId: s.id });
    expect(JSON.parse(String(files.get(SEEN_URI)))).toEqual({ seen: { 'session-elsewhere': 5, [s.id]: 1_000 } });
  });
});

describe('已读记录的读取', () => {
  it('内容读不懂：告警后从空起步，下次记已读时覆盖成合法的记录', async () => {
    const files = new Map<string, string | Uint8Array>([[SEEN_URI, '{oops']]);
    const { server, sm, warns } = await setup({ files });
    expect(warns.some(w => w.includes(SEEN_URI))).toBe(true);
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    await c.call('session/markSeen', { sessionId: s.id });
    expect(JSON.parse(String(files.get(SEEN_URI)))).toEqual({ seen: { [s.id]: 1_000 } });
  });

  it('重载等已读记录写完，新连接保存第二个会话后两条记录都在', async () => {
    const { app, server, disk, files, sm } = await setup();
    await sm.ensureSession('first');
    await sm.ensureSession('second');
    const hold = holdStep();
    const write = disk.writeFile.bind(disk);
    disk.writeFile = async (uri, data) => {
      if (uri === SEEN_URI) await hold.wait();
      await write(uri, data);
    };
    const a = client(server());
    await a.init();
    const pending = a.raw({ jsonrpc: '2.0', id: 9, method: 'session/markSeen', params: { sessionId: 'first' } });
    await hold.entered;
    const reload = app.plugins.reload(sessionServerPlugin.name);
    await macrotask();
    hold.release();
    await pending;
    expect(await reload).toBe(true);
    const b = client(server());
    await b.init();
    clock(2_000);
    await b.call('session/markSeen', { sessionId: 'second' });
    expect(JSON.parse(String(files.get(SEEN_URI)))).toEqual({ seen: { first: 1_000, second: 2_000 } });
  });

  it('落盘失败：markSeen 回 internalError，不当成功', async () => {
    const { server, sm, warns } = await setup({ unwritable: true });
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const err = await c.fail('session/markSeen', { sessionId: s.id });
    expect(err).toMatchObject({ code: RPC_ERROR_CODES.internalError, message: expect.stringContaining('ENOSPC') });
    expect(warns.some(w => w.includes('session/markSeen'))).toBe(true);
  });

  it('读不出来（不是文件不存在）：会话服务不启动，原有记录不被空表覆盖', async () => {
    const files = new Map<string, string | Uint8Array>([[SEEN_URI, '{"seen":{"session-1":5}}']]);
    await expect(setup({ files, unreadable: [SEEN_URI] })).rejects.toThrow(/plugin-session-server 未激活/);
    expect(files.get(SEEN_URI)).toBe('{"seen":{"session-1":5}}');
  });
});

describe('建、改名、归档、删除与批量', () => {
  it('create：根会话不写设置；子会话建出来就带着父会话此刻每一项适用于子会话的生效值（写在它自己那一层），之后父会话再改不影响它', async () => {
    const { server, sm } = await setup({
      doc: { sessionConfig: { platforms: { webui: { 'zz-agent': { persona: '<WebUI 人设>' } } } } },
    });
    const c = client(server());
    await c.init();

    const { session: root } = await c.call('session/create', {});
    expect(root.title).toMatch(/^会话 /);
    expect(sm.getSession(root.id)).toMatchObject({ status: 'waiting', createdFrom: 'webui' });
    expect(sm.getSession(root.id)?.metadata).toBeUndefined();
    await c.call('session/config/update', { sessionId: root.id, plugin: 'zz-agent', key: 'iterations', value: 9 });

    const { session: child } = await c.call('session/create', { name: '子', parentId: root.id });
    expect(child).toMatchObject({ title: '子', parentId: root.id, kind: 'task' });
    const row = async (key: string) =>
      (await c.call('session/config/get', { sessionId: child.id })).items.find(r => r.key === key);
    // 入口平台按根会话取（连接的平台 webui）：父会话这一刻的平台档人设、本会话层的迭代与此刻在用的模型都写下了
    expect(await row('persona')).toMatchObject({ value: '<WebUI 人设>', source: 'session' });
    expect(await row('iterations')).toMatchObject({ value: 9, source: 'session' });
    expect(await row('llm')).toMatchObject({ value: NOW_MODEL, source: 'session' });
    await c.call('session/config/update', { sessionId: root.id, plugin: 'zz-agent', key: 'iterations', value: 3 });
    expect(await row('iterations')).toMatchObject({ value: 9, source: 'session' });

    expect((await c.fail('session/create', { parentId: 'session-nope' })).data?.code).toBe('not-found');
  });

  it('create：带 parentId 的要先认入口平台，这期间父会话被删了的回 not-found，不建出挂不到任何一棵树上的子会话', async () => {
    const { server, sm } = await setup();
    const c = client(server());
    await c.init();
    const { session: root } = await c.call('session/create', { name: '父' });
    const pending = c.fail('session/create', { parentId: root.id });
    await sm.deleteSession(root.id);
    expect((await pending).data?.code).toBe('not-found');
    expect(sm.listSessions().filter(each => each.parentId === root.id)).toEqual([]);
  });

  it('识别入口平台期间父会话按同一 ID 补建，建子会话回 not-found，不挂到补建的记录下', async () => {
    const { app, server, sm } = await setup();
    const gate = holdStep();
    await app.plugins.register(
      adapterPlugin('zz-entry', {
        canHandle: async () => {
          await gate.wait();
          return false;
        },
      }),
    );
    const c = client(server());
    await c.init();
    await sm.ensureSession('fixed');
    const pending = c.fail('session/create', { parentId: 'fixed' });
    await gate.entered;
    await sm.deleteSession('fixed');
    await sm.ensureSession('fixed');
    gate.release();
    expect((await pending).data?.code).toBe('not-found');
    expect(sm.getChildren('fixed')).toEqual([]);
  });

  it('create：会话设置不在时带 parentId 的回 unsupported、不建子会话；根会话照常建', async () => {
    const { server, sm } = await setup({ settings: false });
    const c = client(server());
    await c.init();
    const { session: root } = await c.call('session/create', {});
    expect((await c.fail('session/create', { name: '子', parentId: root.id })).data?.code).toBe('unsupported');
    expect(sm.getChildren(root.id)).toEqual([]);
  });

  it('create 的创建来源取连接所在审批面的登记名，不取连接自报的客户端名与身份里的平台；子会话不带，按根会话取', async () => {
    const { server, sm } = await setup();
    const c = client(server(), { identity: { platform: 'cli', userId: 'console' }, surface: DETACHED_SURFACE });
    await c.call('initialize', { protocolVersion: SESSION_PROTOCOL_VERSION, client: { name: 'cli', version: '0' } });

    const { session } = await c.call('session/create', { name: '<新会话>' });
    const { session: child } = await c.call('session/create', { name: '<子会话>', parentId: session.id });

    expect(sm.getSession(session.id)?.createdFrom).toBe(DETACHED_SURFACE.name);
    expect(sm.getSession(session.id)?.originPlatform).toBeUndefined();
    expect(sm.getSession(child.id)).not.toHaveProperty('createdFrom');
  });

  it('附件清理报告失败时单删回内部错误，批删列出失败项，会话均已删除', async () => {
    const { host, server, sm } = await setup();
    const c = client(server());
    await c.init();
    host.hooks.use.middleware('memory:clear', async (data, next) => {
      data.results.push({ source: 'session-attachments', type: 'file', success: false, message: '文件清理失败' });
      await next();
    });
    const first = await sm.createSession();
    const second = await sm.createSession();
    expect(await c.fail('session/delete', { sessionId: first.id })).toMatchObject({
      code: RPC_ERROR_CODES.internalError,
      message: '文件清理失败',
    });
    expect(await c.call('session/batch', { op: 'delete', ids: [second.id] })).toEqual({
      failed: [{ sessionId: second.id, message: '文件清理失败' }],
    });
    expect(sm.getSession(first.id)).toBeUndefined();
    expect(sm.getSession(second.id)).toBeUndefined();
  });

  it('rename、archive 与 unarchive（都连同子会话）、delete；已归档的只在 archived 的列表里；会话不存在回 not-found', async () => {
    const { server, sm } = await setup();
    const root = await sm.createSession({ name: '根' });
    const child = await sm.createChildSession(root.id, { name: '子' });
    const other = await sm.createSession({ name: '别的' });
    const c = client(server());
    await c.init();

    await c.call('session/rename', { sessionId: root.id, title: '新名字' });
    expect((await c.summary(root.id)).title).toBe('新名字');

    await c.call('session/archive', { sessionId: root.id });
    expect(sm.getSession(root.id)?.status).toBe('archived');
    expect(sm.getSession(child.id)?.status).toBe('archived');
    expect((await c.list()).sessions.map(s => s.id)).toEqual([other.id]);
    const archived = (await c.list({ archived: true })).sessions;
    expect(archived.map(s => [s.id, s.archived])).toEqual([[root.id, true]]);
    await sm.completeSession(child.id, '任务结果');
    expect(sm.getSession(child.id)).toMatchObject({ status: 'archived', result: '任务结果' });
    expect((await c.list({ parentId: root.id, archived: true })).sessions.map(s => s.id)).toEqual([child.id]);

    await c.call('session/unarchive', { sessionId: root.id });
    expect([root, child].map(s => sm.getSession(s.id)?.status)).toEqual(['completed', 'completed']);
    expect((await c.summary(root.id)).archived).toBe(false);
    expect((await c.list({ archived: true })).sessions).toEqual([]);
    const before = sm.getSession(other.id)?.status;
    await c.call('session/unarchive', { sessionId: other.id });
    expect(sm.getSession(other.id)?.status, '没归档的不动').toBe(before);
    await sm.completeSession(other.id, '其他结果');
    expect(sm.getSession(other.id)).toMatchObject({ status: 'completed', result: '其他结果' });

    await c.call('session/delete', { sessionId: root.id });
    expect(sm.getSession(root.id)).toBeUndefined();
    expect(sm.getSession(child.id)).toBeUndefined();

    for (const method of ['session/rename', 'session/archive', 'session/unarchive', 'session/delete']) {
      const err = await c.fail(method, { sessionId: root.id, title: 'x' });
      expect(err.data?.code, method).toBe('not-found');
    }
  });

  it('单个和批量归档与恢复按受理顺序执行完一整棵树，父子状态一致', async () => {
    const { server, sm } = await setup();
    const root = await sm.createSession({ status: 'completed' });
    const child = await sm.createChildSession(root.id, { status: 'error' });
    const c = client(server());
    await c.init();
    const params = { sessionId: root.id };
    const archive = () => c.call('session/archive', params);
    const restore = () => c.call('session/unarchive', params);
    const batch = () => c.call('session/batch', { op: 'archive', ids: [root.id] });
    const statuses = () => [root, child].map(s => sm.getSession(s.id)?.status);
    await Promise.all([archive(), restore()]);
    expect(statuses()).toEqual(['completed', 'completed']);
    const missing = c.fail('session/archive', { sessionId: 'missing' });
    await Promise.all([batch(), restore()]);
    expect((await missing).data?.code).toBe('not-found');
    expect(statuses()).toEqual(['completed', 'completed']);
    await archive();
    await Promise.all([restore(), archive()]);
    expect(statuses()).toEqual(['archived', 'archived']);
  });

  it.each(['delete', 'archive'] as const)('批量 %s 跳过等待期间按同一 ID 补建的会话', async op => {
    const { server, sm, host, recreate } = await setup();
    const first = await sm.createSession();
    const { id } = await sm.ensureSession('fixed');
    const c = client(server());
    await c.init();
    const gate = holdStep();
    host.events.use.on('session:deleted', key => (key === first.id ? gate.wait() : undefined));
    host.events.use.on('session:updated', info => (info === first ? gate.wait() : undefined));
    const batch = c.call('session/batch', { op, ids: [first.id, id] });
    await gate.entered;
    const fresh = await recreate(gate, id, 'waiting');
    expect((await batch).failed).toEqual([]);
    expect(sm.getSession(id)).toBe(fresh);
    expect(fresh.status).toBe('waiting');
  });

  it('排队的归档和恢复在目标补建后都回 not-found，不改新记录', async () => {
    const { server, sm, host, recreate } = await setup();
    const first = await sm.createSession();
    const { id: sessionId } = await sm.ensureSession('fixed');
    const c = client(server());
    await c.init();
    const gate = holdStep();
    host.events.use.on('session:updated', info => (info === first ? gate.wait() : undefined));
    const busy = c.call('session/archive', { sessionId: first.id });
    await gate.entered;
    const archive = c.fail('session/archive', { sessionId });
    const restore = c.fail('session/unarchive', { sessionId });
    const fresh = await recreate(gate, sessionId, 'waiting');
    await busy;
    expect((await Promise.all([archive, restore])).map(err => err.data?.code)).toEqual(['not-found', 'not-found']);
    expect(fresh.status).toBe('waiting');
  });

  it('归档等子会话更新时父会话被补建，不归档新父会话', async () => {
    const { server, sm, host, recreate } = await setup();
    const { id: sessionId } = await sm.ensureSession('fixed');
    const child = await sm.createChildSession(sessionId);
    const c = client(server());
    await c.init();
    const gate = holdStep();
    host.events.use.on('session:updated', info => (info === child ? gate.wait() : undefined));
    const pending = c.fail('session/archive', { sessionId });
    await gate.entered;
    const fresh = await recreate(gate, sessionId, 'waiting');
    expect((await pending).data?.code).toBe('not-found');
    expect(fresh.status).toBe('waiting');
  });

  it.each(['archive', 'unarchive'] as const)('%s 等第一个子会话更新时，跳过同 ID 补建的下一条', async op => {
    const status = op === 'archive' ? 'waiting' : 'archived';
    const fields = { status, children: [], createdAt: 1, updatedAt: 1 };
    const { server, host, recreate } = await setup({
      stored: {
        root: { ...fields, id: 'root', children: ['first', 'second'] },
        first: { ...fields, id: 'first', parentId: 'root' },
        second: { ...fields, id: 'second', parentId: 'root' },
      },
    });
    const c = client(server());
    await c.init();
    const gate = holdStep();
    host.events.use.on('session:updated', info => (info.id === 'first' ? gate.wait() : undefined));
    const pending = c.call(`session/${op}`, { sessionId: 'root' });
    await gate.entered;
    const fresh = await recreate(gate, 'second', status);
    await pending;
    expect(fresh.status).toBe(status);
  });

  it('批量归档一百个会话，全部进入归档状态且没有失败项', async () => {
    const { server, sm } = await setup();
    const sessions = await Promise.all(Array.from({ length: 100 }, () => sm.createSession()));
    const ids = sessions.map(s => s.id);
    const c = client(server());
    await c.init();
    const result = await c.call('session/batch', { op: 'archive', ids });
    expect(result.failed).toEqual([]);
    expect(ids.map(id => sm.getSession(id)?.status)).toEqual(ids.map(() => 'archived'));
  });

  it('batch：逐个执行，开始前就不存在的与执行出错的列进 failed，其余照常；删父会话时一并删掉的子会话不算失败', async () => {
    const { server, sm, host } = await setup();
    const a = await sm.createSession({ name: 'A' });
    const b = await sm.createSession({ name: 'B' });
    const bChild = await sm.createChildSession(b.id, { name: 'B 的子会话' });
    const c = client(server());
    await c.init();

    const archived = await c.call('session/batch', { op: 'archive', ids: [a.id, b.id, 'session-nope'] });
    expect(archived.failed).toEqual([{ sessionId: 'session-nope', message: expect.any(String) }]);
    expect([a, b, bChild].map(s => sm.getSession(s.id)?.status)).toEqual(['archived', 'archived', 'archived']);

    // A 的清理出错：列进 failed，后面的 B 与它的子会话照常删除
    host.hooks.use.middleware('memory:clear', async (data, next) => {
      if (data.sessionId === a.id) throw new Error('清理失败');
      await next();
    });
    const deleted = await c.call('session/batch', { op: 'delete', ids: [a.id, b.id, bChild.id] });
    expect(deleted.failed).toEqual([{ sessionId: a.id, message: '清理失败' }]);
    expect([b, bChild].map(s => sm.getSession(s.id))).toEqual([undefined, undefined]);
  });
});

describe('sessions/holdings', () => {
  const texts = defineTexts({
    ns: 'test/session-server-holdings',
    language: 'zh-CN',
    source: { kind: '<甲类>' } as const,
  });
  /** 登记一份会话名下的事：只数，不停 */
  const holder = (name: string, spec: Omit<SessionHoldings, 'stop'>) =>
    definePlugin({
      name,
      uses: { contributions },
      apply: caps => void caps.contributions.use.contribute('session:holdings', { ...spec, stop: async () => {} }),
    });

  it('按会话：给的会话连同各级子会话（重复的只算一次，不存在的跳过）交给每一份数；子会话数是给的之外的；只列个数大于 0 的，数的时候抛错的只少它那一行', async () => {
    const { app, server, sm, warns } = await setup();
    const root = await sm.createSession({ name: '根' });
    const child = await sm.createChildSession(root.id, { name: '子' });
    const grandchild = await sm.createChildSession(child.id, { name: '孙' });
    await sm.createSession({ name: '别的' });
    const seen: string[][] = [];
    const count = (ids: readonly string[]) => {
      seen.push([...ids].sort());
      return ids.length;
    };
    await app.plugins.register(holder('zz-holder-a', { id: 'a', label: texts('kind'), count }));
    await app.plugins.register(holder('zz-holder-b', { id: 'b', label: '<乙类>', count: () => 0 }));
    const broken = () => {
      throw new Error('<数不出>');
    };
    await app.plugins.register(holder('zz-holder-c', { id: 'c', label: '<丙类>', count: broken }));
    const c = client(server());
    await c.init();

    const result = await c.call('sessions/holdings', { sessionIds: [root.id, child.id, root.id, 'session-nope'] });
    expect(result).toEqual({ children: 1, items: [{ label: '<甲类>', count: 3 }] });
    expect(seen).toEqual([[root.id, child.id, grandchild.id].sort()]);
    expect(warns.filter(line => line.includes('zz-holder-c') && line.includes('<数不出>'))).toHaveLength(1);
    expect(await c.call('sessions/holdings', { sessionIds: ['session-nope'] })).toEqual({ children: 0, items: [] });
  });

  it('按工作区：场所是它的根会话（含已归档的）连同各级子会话，子会话数是根会话之外的；没有这个工作区回 not-found', async () => {
    const { app, server, sm } = await setup();
    const here = sm.addWorkspace('/zz/holdings').workspace;
    const there = sm.addWorkspace('/zz/elsewhere').workspace;
    const a = await sm.createSession({ name: 'A' }, { createdFrom: 'webui', workspace: here.id });
    const aChild = await sm.createChildSession(a.id, { name: 'A 的子会话' });
    const b = await sm.createSession({ name: 'B' }, { createdFrom: 'webui', workspace: here.id });
    await sm.updateSession(b.id, { status: 'archived' });
    await sm.createSession({ name: 'C' }, { createdFrom: 'webui', workspace: there.id });
    await sm.createSession({ name: 'D' }, { createdFrom: 'webui' });
    const seen: string[][] = [];
    const count = (ids: readonly string[]) => {
      seen.push([...ids].sort());
      return ids.length;
    };
    await app.plugins.register(holder('zz-holder-a', { id: 'a', label: '<甲类>', count }));
    const c = client(server());
    await c.init();

    expect(await c.call('sessions/holdings', { workspace: `workspace:${here.id}` })).toEqual({
      children: 1,
      items: [{ label: '<甲类>', count: 3 }],
    });
    expect(seen).toEqual([[a.id, aChild.id, b.id].sort()]);
    expect((await c.fail('sessions/holdings', { workspace: 'workspace:zz-nope' })).data?.code).toBe('not-found');
  });

  it('贡献点服务不在时回 unsupported', async () => {
    const { app, server, sm } = await setup();
    const root = await sm.createSession({ name: '根' });
    expect(await app.plugins.disable(contributionsPlugin.name)).toBe(true);
    await pluginsSettled(app);
    const c = client(server());
    await c.init();
    expect((await c.fail('sessions/holdings', { sessionIds: [root.id] })).data?.code).toBe('unsupported');
  });
});

describe('会话设置', () => {
  it.each(['删除', '同 ID 补建'])('识别入口平台期间会话被%s，查询设置回 not-found', async mode => {
    const { app, server, sm } = await setup();
    const c = client(server());
    await c.init();
    const { id: sessionId } = await sm.ensureSession('fixed');
    const gate = holdStep();
    await app.plugins.register(
      adapterPlugin('zz-entry', {
        canHandle: async () => {
          await gate.wait();
          return false;
        },
      }),
    );
    const request = c.fail('session/config/get', { sessionId });
    await gate.entered;
    await sm.deleteSession(sessionId);
    if (mode === '同 ID 补建') await sm.ensureSession(sessionId);
    gate.release();
    expect((await request).data?.code).toBe('not-found');
  });

  const ROOM = 'onebot:10000:group:1';
  const WINDOW = { scope: 'place', key: 'onebot:group:1' } as const;
  const GROUP = { scope: 'platformType', platform: 'onebot', type: 'group' } as const;
  const find = <R extends { plugin: string; key: string }>(rows: R[], key: string, plugin = 'zz-agent') =>
    rows.find(r => r.plugin === plugin && r.key === key);

  it('config/get：一行一项、(plugin, key) 是身份，同名的项各列一行；field 带 session 声明，函数成员不下发；没设的项带此刻实际在用的值', async () => {
    const { server } = await setup();
    const c = client(server());
    await c.init();
    const { session: s } = await c.call('session/create', { name: 'S' });
    const { items } = await c.call('session/config/get', { sessionId: s.id });

    expect(items.filter(r => r.key === 'scope').map(r => r.plugin)).toEqual(['zz-agent', 'zz-other']);
    expect(new Set(items.map(r => `${r.plugin}/${r.key}`)).size).toBe(items.length);
    const model = find(items, 'llm');
    expect(model?.field.session).toMatchObject({ preference: 'llm', unset: '跟随服务偏好' });
    expect(['validate', 'fromText', 'toText'].filter(name => Object.hasOwn(model?.field ?? {}, name))).toEqual([]);
    expect(model).toMatchObject({ actual: { value: NOW_MODEL, label: '<此刻的模型>' } });
    expect(model).not.toHaveProperty('effective');
    expect(find(items, 'persona')).toMatchObject({ effective: 'default', source: 'default' });
    expect(find(items, 'persona')).not.toHaveProperty('actual');
    // 只能设到场所为止与不适用于 owner 会话的项不列
    expect(items.map(r => r.key)).not.toEqual(expect.arrayContaining(['roomNote']));
    expect(items.map(r => r.key)).not.toEqual(expect.arrayContaining(['language']));
    expect((await c.fail('session/config/get', { sessionId: 'session-nope' })).data?.code).toBe('not-found');
  });

  it('config/update：写本会话这一层的一项，回写完之后的行；null 恢复继承；不合字段、没登记、不适用的回参数错误，什么都不改', async () => {
    const { server } = await setup();
    const c = client(server());
    await c.init();
    const { session: s } = await c.call('session/create', { name: 'S' });
    const update = (plugin: string, key: string, value: unknown) =>
      c.call('session/config/update', { sessionId: s.id, plugin, key, value });

    const set = await update('zz-agent', 'persona', '<人设>');
    expect(find(set.items, 'persona')).toMatchObject({ value: '<人设>', effective: '<人设>', source: 'session' });
    expect(set).not.toHaveProperty('unsaved');
    const other = await update('zz-other', 'scope', 'current');
    expect([find(other.items, 'scope')?.effective, find(other.items, 'scope', 'zz-other')?.effective]).toEqual([
      'all',
      'current',
    ]);
    const reset = await update('zz-agent', 'persona', null);
    expect(find(reset.items, 'persona')).toMatchObject({ effective: 'default', source: 'default' });

    for (const [plugin, key, value] of [
      ['zz-agent', 'iterations', 0],
      ['zz-agent', 'bogus', 1],
      ['zz-nope', 'persona', 'x'],
      ['zz-agent', 'roomNote', '<备注>'],
      ['zz-agent', 'language', ['en']],
    ] as const) {
      const err = await c.fail('session/config/update', { sessionId: s.id, plugin, key, value });
      expect(err.code, `${plugin}/${key}`).toBe(RPC_ERROR_CODES.invalidParams);
    }
    expect(find((await c.call('session/config/get', { sessionId: s.id })).items, 'iterations')?.source).toBe('default');
    const missing = await c.fail('session/config/update', { sessionId: s.id, plugin: 'zz-agent', key: 'persona' });
    expect(missing.code).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      (
        await c.fail('session/config/update', {
          sessionId: 'session-nope',
          plugin: 'zz-agent',
          key: 'persona',
          value: 'x',
        })
      ).data?.code,
    ).toBe('not-found');
  });

  it('按层读写：layers 回可以设的各层（只带层与称呼，窗口另带平台与类型名，不带计数）与层表；一层的行解析到这一层为止；写一层回写完之后的行', async () => {
    const { server, sm } = await setup({
      doc: { sessionConfig: { platformTypes: { onebot: { group: { 'zz-agent': { think: 'high' } } } } } },
    });
    const opened = await openRoom(sm, ROOM, '群');
    const c = client(server());
    await c.init();

    const { layers, order } = await c.call('session/config/layers', {});
    expect(order).toEqual(SESSION_LAYERS.map(({ name, label }) => ({ name, label: toSource(label) })));
    expect(layers.map(entry => entry.layer)).toEqual(expect.arrayContaining([{ scope: 'global' }, GROUP, WINDOW]));
    for (const entry of layers)
      expect(Object.keys(entry).filter(key => !['layer', 'label', 'platform', 'type'].includes(key))).toEqual([]);
    expect(layers.find(entry => entry.layer.scope === 'place' && entry.layer.key === WINDOW.key)).toMatchObject({
      platform: 'onebot',
      type: 'group',
    });

    const window = (await c.call('session/config/layer/get', { layer: WINDOW })).items;
    expect(find(window, 'think')).toMatchObject({ effective: 'high', source: 'platformType' });
    const written = await c.call('session/config/layer/update', {
      layer: WINDOW,
      plugin: 'zz-agent',
      key: 'roomNote',
      value: '<群备注>',
    });
    expect(find(written.items, 'roomNote')).toMatchObject({ value: '<群备注>', source: 'place' });
    const room = await c.call('session/config/get', { sessionId: opened });
    expect(find(room.items, 'think')).toMatchObject({ effective: 'high', source: 'platformType' });
    expect(room.platform, '房间按出生平台取平台档').toBe('onebot');

    for (const params of [
      { layer: { scope: 'platform', platform: '' }, plugin: 'zz-agent', key: 'persona', value: 'x' },
      {
        layer: { scope: 'platformType', platform: 'onebot', type: '*' },
        plugin: 'zz-agent',
        key: 'persona',
        value: 'x',
      },
      { layer: { scope: 'type', type: 'group' }, plugin: 'zz-agent', key: 'persona', value: 'x' },
      { layer: { scope: 'place', key: 'onebot:group:404' }, plugin: 'zz-agent', key: 'persona', value: 'x' },
      { layer: { scope: 'defaults' }, plugin: 'zz-agent', key: 'persona', value: 'x' },
    ]) {
      expect((await c.fail('session/config/layer/update', params)).code, JSON.stringify(params)).toBe(
        RPC_ERROR_CODES.invalidParams,
      );
    }
    expect(
      (await c.fail('session/config/layer/get', { layer: { scope: 'place', key: 'onebot:group:404' } })).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
  });

  it('layer/get 带 newSession：给这条连接在这个工作区新建的会话的各行，与建好之后 config/get 的相同（全局 → 连接身份的平台档 → 工作区场所，没有本会话这一层的值，带入口平台）；只收工作区，别的层回参数错误，没登记的工作区与窗口回 not-found', async () => {
    const { server, sm } = await setup();
    await openRoom(sm, ROOM, '群');
    const c = client(server());
    await c.init();
    const home = { scope: 'place', key: 'workspace:default' } as const;
    const write = (layer: SettingLayer, key: string, value: unknown) =>
      c.call('session/config/layer/update', { layer, plugin: 'zz-agent', key, value });
    await write({ scope: 'platform', platform: 'webui' }, 'persona', '<webui 平台档>');
    await write({ scope: 'platform', platform: 'cli' }, 'persona', '<cli 平台档>');
    await write(home, 'iterations', 7);

    const fresh = await c.call('session/config/layer/get', { layer: home, newSession: true });
    expect(fresh.platform).toBe('webui');
    expect(find(fresh.items, 'persona')).toMatchObject({ effective: '<webui 平台档>', source: 'platform' });
    expect(find(fresh.items, 'iterations')).toMatchObject({ effective: 7, source: 'place' });
    expect(fresh.items.filter(row => row.value !== undefined)).toEqual([]);
    const { session } = await c.call('session/create', {});
    expect(fresh).toEqual(await c.call('session/config/get', { sessionId: session.id }));
    // 不带时照旧：工作区场所只解析到全局之上
    expect(find((await c.call('session/config/layer/get', { layer: home })).items, 'persona')).toMatchObject({
      effective: 'default',
      source: 'default',
    });

    // 入口平台取连接身份的平台，不由客户端给；项目工作区同样
    const cli = client(server(), { identity: { platform: 'cli', userId: 'console' }, surface: DETACHED_SURFACE });
    await cli.init();
    const project = { scope: 'place', key: `workspace:${sm.addWorkspace('/zz/proj').workspace.id}` } as const;
    const inProject = await cli.call('session/config/layer/get', { layer: project, newSession: true });
    expect(inProject.platform).toBe('cli');
    expect(find(inProject.items, 'persona')).toMatchObject({ effective: '<cli 平台档>', source: 'platform' });
    expect(find(inProject.items, 'iterations')).toMatchObject({ effective: 30, source: 'default' });

    for (const layer of [{ scope: 'global' }, { scope: 'platform', platform: 'webui' }] as const) {
      expect((await c.fail('session/config/layer/get', { layer, newSession: true })).code).toBe(
        RPC_ERROR_CODES.invalidParams,
      );
    }
    for (const key of ['workspace:404', WINDOW.key]) {
      const layer = { scope: 'place', key } as const;
      expect((await c.fail('session/config/layer/get', { layer, newSession: true })).data?.code).toBe('not-found');
    }
  });

  it('写进宿主文档的几层落盘失败：已在运行态生效，回包带 unsaved（与插件详情保存的回执同一句，拒写与其余失败两句不同）', async () => {
    let failure: Error | undefined;
    const { server, store } = await setup({
      save: async () => {
        if (failure) throw failure;
      },
    });
    const c = client(server());
    await c.init();
    const write = (value: string) =>
      c.call('session/config/layer/update', { layer: { scope: 'global' }, plugin: 'zz-agent', key: 'persona', value });

    expect(await write('<存得下>')).not.toHaveProperty('unsaved');
    failure = new ConfigSaveRefusedError('<配置文件有外部修改>');
    const refused = await write('<拒写>');
    expect(refused.unsaved).toBe(toSource(saveFailureText(failure, 'reload')));
    expect(find(refused.items, 'persona')).toMatchObject({ value: '<拒写>', source: 'global' });
    failure = new Error('<磁盘满了>');
    const failed = await write('<写失败>');
    expect(failed.unsaved).toBe(toSource(saveFailureText(failure, 'reload')));
    expect(failed.unsaved).not.toBe(refused.unsaved);
    expect(store.getPluginConfig('zz-agent').persona).toBe('<写失败>');
  });

  it('overrides：一个实例在全局之外写过的各处按项分组，会话带标题，子会话逐个列出、带父会话', async () => {
    const { server, sm } = await setup({
      doc: { sessionConfig: { platforms: { onebot: { 'zz-agent': { iterations: 20 } } } } },
    });
    const root = await sm.createSession({ name: '根' });
    await sm.updateSessionTitle(root.id, '<根会话>');
    const c = client(server());
    await c.init();
    await c.call('session/config/update', { sessionId: root.id, plugin: 'zz-agent', key: 'iterations', value: 40 });
    const { session: child } = await c.call('session/create', { name: '<子会话>', parentId: root.id });

    const { items } = await c.call('session/config/overrides', { plugin: 'zz-agent' });
    const iterations = items.find(item => item.key === 'iterations');
    expect(iterations?.entries).toEqual([
      { target: { layer: { scope: 'platform', platform: 'onebot' } }, value: 20 },
      { target: { sessionId: root.id, title: '<根会话>' }, value: 40 },
      {
        target: { sessionId: child.id, title: '<子会话>', parent: { sessionId: root.id, title: '<根会话>' } },
        value: 40,
      },
    ]);
    expect(new Set(items.map(item => item.key)).size).toBe(items.length);
    expect((await c.call('session/config/overrides', { plugin: 'zz-other' })).items).toEqual(
      expect.arrayContaining([{ key: 'scope', entries: [expect.objectContaining({ value: 'platform' })] }]),
    );
  });

  it('owner 会话按入口平台选平台档：接管会话 id 的适配器，没有时取连接的平台；子会话按根会话取，不读 metadata 里的 platform', async () => {
    const { server, sm } = await setup({
      doc: {
        sessionConfig: {
          platforms: { webui: { 'zz-agent': { persona: '<webui>' } }, cli: { 'zz-agent': { persona: '<cli>' } } },
        },
      },
    });
    const persona = async (conn: ReturnType<typeof client>, sessionId: string) =>
      find((await conn.call('session/config/get', { sessionId })).items, 'persona')?.effective;
    const c = client(server());
    await c.init();
    const cli = client(server(), {
      identity: { platform: 'cli', userId: 'console' },
      surface: { ...DETACHED_SURFACE, name: 'cli' },
    });
    await cli.init();

    const s = await sm.createSession({ name: 'S' });
    expect([await persona(c, s.id), await persona(cli, s.id)]).toEqual(['<webui>', '<cli>']);
    // 回包另带按哪个平台取的平台档，界面的来源文字照它写
    expect((await c.call('session/config/get', { sessionId: s.id })).platform).toBe('webui');
    expect((await cli.call('session/config/get', { sessionId: s.id })).platform).toBe('cli');
    await sm.ensureSession('cli-default');
    expect(await persona(c, 'cli-default')).toBe('<cli>');
    expect((await c.call('session/config/get', { sessionId: 'cli-default' })).platform).toBe('cli');
    const child = await sm.createChildSession(s.id, { name: '子', metadata: { platform: 'cli' } });
    expect(await persona(c, child.id)).toBe('<webui>');
    const underCli = await sm.createChildSession('cli-default', { name: '子' });
    expect(await persona(c, underCli.id)).toBe('<cli>');
  });

  it('会话设置不在：session/config/* 六个方法都回 unsupported', async () => {
    const { server, sm } = await setup({ settings: false });
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const layer = { scope: 'global' } as const;
    for (const [method, params] of [
      ['session/config/get', { sessionId: s.id }],
      ['session/config/update', { sessionId: s.id, plugin: 'zz-agent', key: 'persona', value: 'x' }],
      ['session/config/layers', {}],
      ['session/config/layer/get', { layer }],
      ['session/config/layer/update', { layer, plugin: 'zz-agent', key: 'persona', value: 'x' }],
      ['session/config/overrides', { plugin: 'zz-agent' }],
    ] satisfies Array<[SessionMethod, object]>) {
      expect((await c.fail(method, params)).data?.code, method).toBe('unsupported');
    }
  });

  it('功能位 settings 随会话设置服务上下线：握手带它，停用与启用各推一次 features/changed', async () => {
    const { app, server } = await setup();
    const c = client(server());
    expect((await c.init()).features.settings).toBe(true);
    await app.plugins.disable(sessionSettingsPlugin.name);
    await vi.waitFor(() => expect(c.notifications('features/changed').map(p => p.features.settings)).toEqual([false]));
    await app.plugins.enable(sessionSettingsPlugin.name);
    await vi.waitFor(() =>
      expect(c.notifications('features/changed').map(p => p.features.settings)).toEqual([false, true]),
    );
  });

  it('session-settings:changed 与宿主配置文档变了（host-config 的 watch）各推一次 session/config/changed，每条连接都收到', async () => {
    const { app, host, server } = await setup();
    const a = client(server());
    const b = client(server());
    await a.init();
    await b.init();
    await host.events.use.emit('session-settings:changed');
    expect([a, b].map(conn => conn.notifications('session/config/changed'))).toEqual([[{}], [{}]]);
    // watch 在改动之后的下一个微任务里调
    app.bind({ hostConfig }).hostConfig.use.set('zz-probe', { v: 1 });
    await Promise.resolve();
    expect([a, b].map(conn => conn.notifications('session/config/changed'))).toEqual([
      [{}, {}],
      [{}, {}],
    ]);
  });
});

describe('工作区', () => {
  const texts = defineTexts({
    ns: 'test/session-server-workspaces',
    language: 'zh-CN',
    source: { refused: '<这个目录不能当工作区：{path}>' } as const,
  });
  /** 判目录的替身：写法里带 refused 的交回原因，其余能用，真实路径是写法前面接上 /zz-real */
  const check: ReachService['checkDir'] = async given =>
    given.includes('refused') ? { refusal: texts('refused', { path: given }) } : { path: `/zz-real${given}` };
  /** 原样交回写法的替身：要用真的文件夹时 */
  const asIs: ReachService['checkDir'] = async given => ({ path: given });
  const DEFAULT_GROUP = { key: 'workspace:default', name: '默认工作区' };
  /** 触及服务在时各组带的目录：替身的主目录，没有附加目录 */
  const DIRS = { home: '/zz-home', extra: [] };

  it('sessions/list 带 workspaces：默认工作区在前，其后按登记先后；会话数含各级子会话与已归档的，空记录的根会话与没取名的工作区会话算在默认工作区，房间不算；不受分区、搜索与分页影响', async () => {
    const { server, sm } = await setup();
    // 登记先后与名字的先后相反：按登记先后列，不按名字排
    const b = sm.addWorkspace('/zz/b').workspace;
    const a = sm.addWorkspace('/zz/a').workspace;
    const inA = await sm.createSession({ name: 'A1' }, { createdFrom: 'webui', workspace: a.id });
    const child = await sm.createChildSession(inA.id, { name: '子' });
    await sm.createChildSession(child.id, { name: '孙' });
    const archived = await sm.createSession({ name: 'A2' }, { createdFrom: 'webui', workspace: a.id });
    await sm.updateSession(archived.id, { status: 'archived' });
    await sm.createSession({ name: 'D' }, { createdFrom: 'webui' });
    await sm.ensureSession('zz-unfiled');
    await openRoom(sm, 'onebot:10000:group:1', '群');
    const c = client(server());
    await c.init();

    const expected = [
      { ...DEFAULT_GROUP, sessions: 2 },
      { key: `workspace:${b.id}`, name: 'b', root: '/zz/b', sessions: 0 },
      { key: `workspace:${a.id}`, name: 'a', root: '/zz/a', sessions: 4 },
    ];
    expect((await c.list()).workspaces).toEqual(expected);
    expect((await c.list({ section: 'rooms', query: '群', limit: 1 })).workspaces).toEqual(expected);
    expect((await c.list({ parentId: inA.id })).workspaces).toEqual(expected);
  });

  it('workspace/add：判目录不过回参数错误，消息是它给的原因，不登记、不推送；过了的按它交回的真实路径登记，交回这一组并推 sessions/changed；同一目录再加交回已有的那一组，不再推', async () => {
    const { server, sm } = await setup({ checkDir: check });
    const c = client(server());
    await c.init();
    await c.call('sessions/watch', {});

    const refused = await c.fail('workspace/add', { path: '/zz/refused' });
    expect(refused).toMatchObject({
      code: RPC_ERROR_CODES.invalidParams,
      message: toSource(texts('refused', { path: '/zz/refused' })),
    });
    expect(sm.listWorkspaces()).toEqual([{ id: 'default' }]);
    expect(c.notifications('sessions/changed')).toEqual([]);

    const { workspace } = await c.call('workspace/add', { path: '/zz/proj' });
    const added = sm.listWorkspaces()[1];
    expect(workspace).toEqual({
      key: `workspace:${added.id}`,
      name: 'proj',
      root: '/zz-real/zz/proj',
      sessions: 0,
      dirs: DIRS,
    });
    expect(c.notifications('sessions/changed')).toEqual([
      { upserts: [], removes: [], groups: [], workspaces: [{ ...DEFAULT_GROUP, sessions: 0, dirs: DIRS }, workspace] },
    ]);
    expect(await c.call('workspace/add', { path: '/zz/proj' })).toEqual({ workspace });
    expect(sm.listWorkspaces()).toHaveLength(2);
    expect(c.notifications('sessions/changed')).toHaveLength(1);
  });

  it('workspace/add：这个目录的工作区正在取消登记时回参数错误，原因带上目录', async () => {
    const { host, server } = await setup({ checkDir: asIs });
    const c = client(server());
    await c.init();
    const { workspace } = await c.call('workspace/add', { path: '/zz/proj' });
    const { session } = await c.call('session/create', { workspace: workspace.key });
    const held = deferred();
    host.hooks.use.middleware('memory:clear', async (data, next) => {
      if (data.sessionId === session.id) await held.promise;
      await next();
    });
    const removing = c.call('workspace/remove', { key: workspace.key });
    const err = await c.fail('workspace/add', { path: '/zz/proj' });
    expect(err.code).toBe(RPC_ERROR_CODES.invalidParams);
    expect(err.message).toContain('正在取消登记');
    expect(err.message).toContain('/zz/proj');
    held.resolve();
    await removing;
  });

  it('功能位 workspaces 随触及服务上下线：握手带它，停用与启用各推一次 features/changed；不在时 workspace/add 回 unsupported、不登记', async () => {
    const { app, server, sm } = await setup({ checkDir: check });
    const c = client(server());
    expect((await c.init()).features.workspaces).toBe(true);
    await app.plugins.disable(REACH_PLUGIN);
    await vi.waitFor(() =>
      expect(c.notifications('features/changed').map(p => p.features.workspaces)).toEqual([false]),
    );
    expect((await c.fail('workspace/add', { path: '/zz/proj' })).data?.code).toBe('unsupported');
    expect(sm.listWorkspaces()).toEqual([{ id: 'default' }]);
    await app.plugins.enable(REACH_PLUGIN);
    await vi.waitFor(() =>
      expect(c.notifications('features/changed').map(p => p.features.workspaces)).toEqual([false, true]),
    );
  });

  it('登记与取消登记之后会话设置的层列表跟着变：各推一次 session/config/changed，重取的层里有它、没有它（取消登记的是空的工作区）', async () => {
    const { server } = await setup({ checkDir: check });
    const c = client(server());
    await c.init();
    const placeKeys = async () =>
      (await c.call('session/config/layers', {})).layers.flatMap(({ layer }) =>
        layer.scope === 'place' ? [layer.key] : [],
      );
    const before = c.notifications('session/config/changed').length;
    const { workspace } = await c.call('workspace/add', { path: '/zz/proj' });
    expect(c.notifications('session/config/changed')).toHaveLength(before + 1);
    expect(await placeKeys()).toContain(workspace.key);
    await c.call('workspace/remove', { key: workspace.key });
    expect(c.notifications('session/config/changed')).toHaveLength(before + 2);
    expect(await placeKeys()).not.toContain(workspace.key);
  });

  it('workspace/remove：删掉场所是它的会话树（含子会话与归档的，各进 removes），再删这一组；文件夹与里面的文件不动，别处的会话不动', async () => {
    const dir = folder();
    writeFileSync(join(dir, 'notes.txt'), '<留着>');
    const { server, sm } = await setup({ checkDir: asIs });
    const c = client(server());
    await c.init();
    await c.call('sessions/watch', {});
    const { workspace } = await c.call('workspace/add', { path: dir });
    const { session: root } = await c.call('session/create', { workspace: workspace.key });
    const { session: child } = await c.call('session/create', { parentId: root.id });
    const { session: old } = await c.call('session/create', { workspace: workspace.key });
    await c.call('session/archive', { sessionId: old.id });
    const { session: kept } = await c.call('session/create', {});
    expect((await c.list()).workspaces.find(group => group.key === workspace.key)?.sessions).toBe(3);

    await c.call('workspace/remove', { key: workspace.key });
    const changes = c.notifications('sessions/changed');
    expect(changes.flatMap(change => change.removes).sort()).toEqual([root.id, child.id, old.id].sort());
    expect(changes.at(-1)?.workspaces).toEqual([{ ...DEFAULT_GROUP, sessions: 1, dirs: DIRS }]);
    expect([root, child, old].map(s => sm.getSession(s.id))).toEqual([undefined, undefined, undefined]);
    expect(sm.getSession(kept.id)).toBeDefined();
    expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('<留着>');
  });

  it('workspace/remove：默认工作区回参数错误，没有这个工作区回 not-found', async () => {
    const { server, sm } = await setup({ checkDir: check });
    const c = client(server());
    await c.init();
    expect((await c.fail('workspace/remove', { key: 'workspace:default' })).code).toBe(RPC_ERROR_CODES.invalidParams);
    expect((await c.fail('workspace/remove', { key: 'workspace:zz-nope' })).data?.code).toBe('not-found');
    expect(sm.listWorkspaces()).toEqual([{ id: 'default' }]);
  });

  it('没有贡献点服务时取消登记回内部错误，会话仍在，推送的列表仍有该工作区', async () => {
    const { app, server, sm } = await setup({ checkDir: check });
    const c = client(server());
    await c.init();
    await c.call('sessions/watch', {});
    const { workspace } = await c.call('workspace/add', { path: '/zz/proj' });
    const { session } = await c.call('session/create', { workspace: workspace.key });
    expect(await app.plugins.disable(contributionsPlugin.name)).toBe(true);
    await pluginsSettled(app);
    const before = c.notifications('sessions/changed').length;
    expect((await c.fail('workspace/remove', { key: workspace.key })).code).toBe(RPC_ERROR_CODES.internalError);
    expect(sm.getSession(session.id)).toBeDefined();
    expect(sm.getPlace(workspace.key)).toBeDefined();
    expect(c.notifications('sessions/changed').slice(before).at(-1)?.workspaces).toContainEqual(
      expect.objectContaining({ key: workspace.key, sessions: 1 }),
    );
  });

  it('workspace/remove：删会话出错时工作区照样取消登记，错回给调用方，sessions/changed 照推', async () => {
    const { host, server, sm } = await setup({ checkDir: check });
    const c = client(server());
    await c.init();
    await c.call('sessions/watch', {});
    const { workspace } = await c.call('workspace/add', { path: '/zz/proj' });
    const { session } = await c.call('session/create', { workspace: workspace.key });
    host.hooks.use.middleware('memory:clear', async (data, next) => {
      if (data.sessionId === session.id) throw new Error('<清理失败>');
      await next();
    });
    const err = await c.fail('workspace/remove', { key: workspace.key });
    expect(err).toMatchObject({ code: RPC_ERROR_CODES.internalError, message: '<清理失败>' });
    expect(sm.listWorkspaces()).toEqual([{ id: 'default' }]);
    expect(c.notifications('sessions/changed').at(-1)?.workspaces).toEqual([
      { ...DEFAULT_GROUP, sessions: 0, dirs: DIRS },
    ]);
  });

  it('取消登记做完之前：各组里照样列着它、会话数随删除递减，根会话已经摘掉、还没删到的子会话哪一组都不算；在它里面建会话、再取消登记一次都回 not-found，原因写它正在取消登记；第二次取消登记不推送', async () => {
    const { host, server, sm } = await setup({ checkDir: check });
    const c = client(server());
    await c.init();
    await c.call('sessions/watch', {});
    const { workspace } = await c.call('workspace/add', { path: '/zz/proj' });
    const { session: first } = await c.call('session/create', { name: '甲', workspace: workspace.key });
    await sm.createChildSession(first.id, { name: '子一' });
    const { id: orphan } = await sm.createChildSession(first.id, { name: '子二' });
    const { session: second } = await c.call('session/create', { name: '乙', workspace: workspace.key });
    expect((await c.list()).workspaces.map(group => group.sessions)).toEqual([0, 4]);
    const entered = deferred();
    const held = deferred();
    // 停在删第一棵会话树的途中：「甲」与「子一」已经从会话表里摘掉，「子二」还在表里（父会话链断开），第二棵还在
    host.hooks.use.middleware('memory:clear', async (_data, next) => {
      entered.resolve();
      await held.promise;
      await next();
    });
    const removing = c.call('workspace/remove', { key: workspace.key });
    await entered.promise;
    const pushed = () => [c.notifications('sessions/changed').length, c.notifications('session/config/changed').length];
    const before = pushed();
    const groups = (await c.list()).workspaces;
    expect(groups.map(group => group.sessions)).toEqual([0, 1]);
    expect(groups[1]).toEqual({ ...workspace, sessions: 1 });
    const notFound = {
      code: RPC_ERROR_CODES.applicationError,
      data: { code: 'not-found' },
      message: '这个工作区正在取消登记：proj',
    };
    expect(await c.fail('session/create', { workspace: workspace.key })).toMatchObject(notFound);
    expect(await c.fail('workspace/remove', { key: workspace.key })).toMatchObject(notFound);
    // 还没删到的那棵树下同样建不了子会话：它就要随那棵树删掉
    expect(await c.fail('session/create', { parentId: second.id })).toMatchObject(notFound);
    // 根会话已经摘掉、自己还没删到的那个子会话下面也建不了：它的父会话链断了，按没有这个会话回
    expect(sm.getSession(orphan), '「子二」还在表里').toBeDefined();
    expect((await c.fail('session/create', { parentId: orphan })).data?.code).toBe('not-found');
    expect(pushed()).toEqual(before);
    held.resolve();
    await removing;
  });

  it('取消登记途中会话服务重载：新的激活照样认得它正在取消登记，建会话、再取消登记回 not-found，再登记这个目录回参数错误，原因用本插件的字典', async () => {
    const { app, host, server, sm } = await setup({ checkDir: asIs });
    const c = client(server());
    await c.init();
    const { workspace } = await c.call('workspace/add', { path: '/zz/proj' });
    await c.call('session/create', { name: '甲', workspace: workspace.key });
    const { session: second } = await c.call('session/create', { name: '乙', workspace: workspace.key });
    const entered = deferred();
    const held = deferred();
    // 停在删「甲」的途中，「乙」还在表里
    host.hooks.use.middleware('memory:clear', async (_data, next) => {
      entered.resolve();
      await held.promise;
      await next();
    });
    const removing = c.call('workspace/remove', { key: workspace.key });
    await entered.promise;
    await app.plugins.reload(sessionServerPlugin.name);
    const d = client(server());
    await d.init();
    const asked = async () => ({
      create: await d.fail('session/create', { workspace: workspace.key }),
      remove: await d.fail('workspace/remove', { key: workspace.key }),
      child: await d.fail('session/create', { parentId: second.id }),
      add: await d.fail('workspace/add', { path: '/zz/proj' }),
    });
    const refusals = await asked().finally(() => held.resolve());
    // 发起取消登记的那条连接随重载断开，收不到回应；取消登记照样做完
    await expect(removing).rejects.toThrow('没有回应');
    expect(sm.listWorkspaces()).toEqual([{ id: 'default' }]);
    const notFound = {
      code: RPC_ERROR_CODES.applicationError,
      data: { code: 'not-found' },
      message: '这个工作区正在取消登记：proj',
    };
    expect(refusals).toMatchObject({
      create: notFound,
      remove: notFound,
      child: notFound,
      add: { code: RPC_ERROR_CODES.invalidParams, message: '这个目录的工作区正在取消登记：/zz/proj' },
    });
  });

  it('session/create { workspace }：根会话建在那个工作区里（摘要的场所是它），默认工作区的键也认；没有这个工作区回 not-found、不建', async () => {
    const { server, sm } = await setup({ checkDir: check });
    const c = client(server());
    await c.init();
    const { workspace } = await c.call('workspace/add', { path: '/zz/proj' });
    const { session } = await c.call('session/create', { name: '<项目里>', workspace: workspace.key });
    expect(session.place).toEqual({ key: workspace.key, kind: 'workspace', name: 'proj' });
    expect(sm.getSession(session.id)).toMatchObject({ createdFrom: 'webui', workspace: sm.listWorkspaces()[1].id });
    const { session: home } = await c.call('session/create', { workspace: 'workspace:default' });
    expect(home.place?.key).toBe('workspace:default');

    const count = sm.listSessions().length;
    expect((await c.fail('session/create', { workspace: 'workspace:zz-nope' })).data?.code).toBe('not-found');
    expect(sm.listSessions()).toHaveLength(count);
  });
});

describe('commands/list', () => {
  it('没有指令服务回 unsupported；会话不存在回 not-found', async () => {
    const { server, sm } = await setup();
    const c = client(server());
    await c.init();
    const s = await sm.createSession({ name: 'S' });
    expect((await c.fail('commands/list', { sessionId: s.id })).data?.code).toBe('unsupported');
    expect((await c.fail('commands/list', { sessionId: 'zz-none' })).data?.code).toBe('not-found');
  });

  it('按这条连接的身份向指令服务取，前缀照指令服务的，点路径换成空格隔开的写法', async () => {
    const { app, server, sm } = await setup();
    const listFor = vi.fn(() => [{ name: 'memory.clear', summary: '清空' }]);
    app.bind({ provide }).provide.use(commands, { prefix: '#', listFor } as unknown as CommandService);
    const c = client(server(), { identity: { platform: 'cli', userId: 'console' }, surface: DETACHED_SURFACE });
    await c.init();
    const s = await sm.createSession({ name: 'S' });
    expect(await c.call('commands/list', { sessionId: s.id })).toEqual({
      prefix: '#',
      commands: [{ name: 'memory clear', summary: '清空' }],
    });
    expect(listFor).toHaveBeenCalledWith({
      sessionId: s.id,
      platform: 'cli',
      people: [{ platform: 'cli', userId: 'console' }],
    });
  });
});

describe('dirs/list', () => {
  it('只列子文件夹：不列点开头的、名字里带换行的、文件与指向文件夹的链接，按名字排；回真实路径与上一级；不给路径时从用户主目录列起', async () => {
    const base = folder();
    // 名字多几个：有的文件系统（如 ext4）按哈希序交回目录项，排序没做时几乎不会碰巧排对
    for (const name of ['b-dir', 'a-dir', '.hidden', 'Z-dir', 'm', 'C-dir', 'k', 'y-dir', 'B', 'n\nl', 'r\rl']) {
      mkdirSync(join(base, name));
    }
    writeFileSync(join(base, 'file.txt'), '');
    symlinkSync(join(base, 'a-dir'), join(base, 'link-dir'));
    const { server } = await setup();
    const c = client(server());
    await c.init();

    expect(await c.call('dirs/list', { path: base })).toEqual({
      path: base,
      parent: dirname(base),
      dirs: ['B', 'C-dir', 'Z-dir', 'a-dir', 'b-dir', 'k', 'm', 'y-dir'],
    });
    expect((await c.call('dirs/list', { path: join(base, 'link-dir') })).path, '回的是真实路径').toBe(
      join(base, 'a-dir'),
    );
    const saved = process.env.HOME;
    process.env.HOME = join(base, 'b-dir');
    try {
      expect(await c.call('dirs/list', {})).toEqual({ path: join(base, 'b-dir'), parent: base, dirs: [] });
    } finally {
      process.env.HOME = saved;
    }
  });

  it('相对路径、不存在、是文件各回参数错误，原因各不相同、带上路径；根目录没有上一级', async () => {
    const base = folder();
    writeFileSync(join(base, 'file.txt'), '');
    const { server } = await setup();
    const c = client(server());
    await c.init();
    const messages: string[] = [];
    for (const path of ['code/proj', join(base, 'nope'), join(base, 'file.txt')]) {
      const err = await c.fail('dirs/list', { path });
      expect(err.code, path).toBe(RPC_ERROR_CODES.invalidParams);
      expect(err.message, path).toContain(path);
      messages.push(err.message.replace(path, ''));
    }
    expect(new Set(messages).size).toBe(3);
    const root = await c.call('dirs/list', { path: '/' });
    expect(root.path).toBe('/');
    expect(root).not.toHaveProperty('parent');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '读不了的文件夹回参数错误，原因带上路径，与不存在、不是文件夹的说法不同',
    async () => {
      const locked = join(folder(), 'locked');
      mkdirSync(locked);
      const { server } = await setup();
      const c = client(server());
      await c.init();
      const missing = (await c.fail('dirs/list', { path: `${locked}-nope` })).message;
      chmodSync(locked, 0o000);
      try {
        const err = await c.fail('dirs/list', { path: locked });
        expect(err.code).toBe(RPC_ERROR_CODES.invalidParams);
        expect(err.message).toContain(locked);
        expect(err.message.replace(locked, '')).not.toBe(missing.replace(`${locked}-nope`, ''));
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );
});
