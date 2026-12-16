import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import type { HookContextMap } from '../../packages/api-hooks/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type PlatformAdapter, platform } from '../../packages/api-platform/src/index.js';
import { roomAddressOf, type SessionInfo, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { ONEBOT_TYPES } from '../fixtures/session-settings.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// IM 房间由找或建（openRoom）登记（建档与来源字段见 session-manager-rooms.test.ts 与 session-origin-fields.test.ts）；
// 名字只采信出生平台自己的入站。
// 状态在回合真正开始的 agent:turn:before 翻 active（已归档的不翻），同一个中间件在 finally 里收口，
// 后面的中间件拦下或抛错时房间也不停在「进行中」。收口按这一轮的结局：出错为 error，其余为 completed；
// 结局为 replied 时记下她最近开口的时间。房间建档时记下接管它的平台适配器实例，会话列表按它分组；
// 没记下的（建档时没有适配器认领、读表读进来的旧房间）下一次有消息进来时补记。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';
/** 与 GROUP 同一个窗口的地址：找或建的房间用随机 id */
const ROOM_GROUP = { platform: 'onebot', selfId: '10000', type: 'group', targetId: '20001' };
/** 会话表里预置的群 GROUP（旧写法 id，记齐了来源字段） */
const GROUP_ROOM = { [GROUP]: storedRoom(GROUP, '<群名>') };
/** 账号 10000 与 30001 的私聊的地址 */
const ROOM_PRIVATE = { platform: 'onebot', selfId: '10000', type: 'private', targetId: '30001' };
/** 声明了类型的 onebot 适配器：找或建按它的声明记下聊天窗口 */
const ONEBOT: Partial<PlatformAdapter> = { platform: 'onebot', sessionTypes: ONEBOT_TYPES };

/** 入站收录不等补名与补记所属实例，让它们落定 */
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

const apps: App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
});

type Outcome = HookContextMap['agent:turn:after']['outcome'];

/** 以插件实例提供一个平台适配器：解析结果里的实例 id 就是插件名 */
const adapterPlugin = (name: string, adapter: Partial<PlatformAdapter>) =>
  definePlugin({
    name,
    uses: { provide },
    apply: ({ provide }) => {
      provide.use(platform, { getConnections: () => [], sendMessage: async () => {}, ...adapter } as never);
    },
  });

/**
 * instances：另装两个 onebot 适配器实例（按会话记下的账号认领）和一个认领 WebUI 建的会话的 webui 适配器；
 * stored：会话表里预置的记录
 */
async function setup(
  adapters: Partial<PlatformAdapter>[] = [],
  { instances = false, stored = {} }: { instances?: boolean; stored?: Record<string, Record<string, unknown>> } = {},
) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, sessionManager });
  const mem = fakeMemory(stored);
  host.provide.use(memory, mem as never);
  // 同一激活登记多家：各给一个条目 id，list() 才分得清
  for (const [i, adapter] of adapters.entries())
    host.provide.use(platform, adapter as never, { entryId: `adapter-${i}` });
  if (instances) {
    // 两个 onebot 实例按会话记下的账号认领：a 管 10000，b 管 20000
    const accountOf = (id: string) => roomAddressOf(host.sessionManager.use.getSession(id))?.selfId;
    await app.plugins.register(
      adapterPlugin('onebot-a', { platform: 'onebot', canHandle: id => accountOf(id) === '10000' }),
    );
    await app.plugins.register(
      adapterPlugin('onebot-b', { platform: 'onebot', canHandle: id => accountOf(id) === '20000' }),
    );
    await app.plugins.register(
      adapterPlugin('webui', {
        platform: 'webui',
        canHandle: id => host.sessionManager.use.getSession(id)?.createdFrom === 'webui',
      }),
    );
  }
  await app.plugins.register(sessionManagerPlugin);
  const state = app.plugins.getPlugin(sessionManagerPlugin.name)?.state;
  if (state !== 'active') throw new Error(`session-manager 未激活（state=${state}）`);
  const sm = host.sessionManager.use;

  /** 一条入站的收录（这里不装网关：收录由网关在入站相位之前调） */
  const inbound = (msg: Omit<IncomingMessage, 'content'>) => sm.recordInbound({ content: '<占位>', ...msg });

  // 回合 id 每轮不同，与 agent 一致
  let turns = 0;

  /** 按 agent 的顺序跑一轮：agent:turn:before 的默认动作里执行完回合，最后发 agent:turn:after */
  const turn = async (sessionId: string, during?: () => Promise<void> | void, outcome: Outcome = 'replied') => {
    const message: IncomingMessage = { content: '<占位>', sessionId, platform: 'onebot' };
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
          sessionId,
          turnId,
        });
      },
    );
  };

  /** 开一轮、回合体由用例控制（不发 agent:turn:after：收口只看回合开始中间件的 finally） */
  const running = (sessionId: string, body: () => Promise<void>) =>
    host.hooks.use.run(
      'agent:turn:before',
      { turnId: `t${++turns}`, sessionId, inputs: [{ message: { content: '<占位>', sessionId, platform: 'onebot' } }] },
      body,
    );

  return { app, sm, host, mem, inbound, turn, running };
}

describe('房间记下接管它的适配器实例：建档时解析，没记下的下一次有消息进来时补记', () => {
  /** canHandle 等到 release 才回答，用来卡住解析；asked 记下被问过的会话 */
  function gatedAdapter() {
    const { promise: gate, resolve: release } = deferred();
    const asked: string[] = [];
    const adapter: Partial<PlatformAdapter> = {
      platform: 'onebot',
      canHandle: async id => {
        asked.push(id);
        await gate;
        return id.startsWith('onebot:10000:');
      },
    };
    return { adapter, release, asked };
  }

  /** canHandle 照 claiming 回答：起初不认领，模拟适配器还没装好、连接还没上来 */
  function laterAdapter() {
    const state = { claiming: false };
    const adapter: Partial<PlatformAdapter> = { platform: 'onebot', canHandle: () => state.claiming };
    return { adapter, state };
  }

  /** 读表读进来的旧房间：有来源字段，没有 originInstance */
  const STORED_ROOM: SessionInfo = {
    id: GROUP,
    name: '<群名>',
    children: [],
    status: 'completed',
    createdAt: 1,
    updatedAt: 1,
    kind: 'room',
    originPlatform: 'onebot',
    originChat: { type: 'group', multiParty: true, targetId: '20001' },
  };
  const stored = (info: SessionInfo) => ({ [info.id]: info as unknown as Record<string, unknown> });

  it('找或建的房间各记各的实例；认不出的、owner 面会话与子任务不记', async () => {
    const { sm, inbound } = await setup([], { instances: true });
    const instanceOf = (id: string) => sm.getSession(id)?.originInstance;

    const dmB = sm.openRoom({ ...ROOM_PRIVATE, selfId: '20000' }).id;
    const groupB = sm.openRoom({ ...ROOM_GROUP, selfId: '20000' }).id;
    const child = await sm.createChildSession(groupB, { name: '<子任务>' });
    const unknown = sm.openRoom({ ...ROOM_GROUP, selfId: '30000' }).id;
    const group = sm.openRoom(ROOM_GROUP).id;
    // WebUI 建的会话：webui 适配器认领它，但它不是房间
    const owner = (await sm.createSession({}, { createdFrom: 'webui' })).id;
    await inbound({ sessionId: owner, platform: 'webui', userId: 'console' });
    await settle();
    expect(instanceOf(dmB)).toBe('onebot-b');
    expect(instanceOf(groupB)).toBe('onebot-b');
    expect(instanceOf(child.id), '子任务挂在父会话下').toBeUndefined();
    expect(instanceOf(unknown), '没有适配器认领').toBeUndefined();
    expect(instanceOf(group)).toBe('onebot-a');
    expect(sm.getSession(owner)).toBeDefined();
    expect(instanceOf(owner), 'owner 面会话不分组').toBeUndefined();
  });

  it('补记实例的解析晚于一次落盘：记下的实例照样落盘', async () => {
    const gated = gatedAdapter();
    const { sm, mem, inbound } = await setup([gated.adapter], { stored: stored(STORED_ROOM) });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    await inbound({ sessionId: GROUP, platform: 'onebot' });
    expect(gated.asked, '补记的解析已经发起').toContain(GROUP);
    await sm.updateSession(GROUP, { name: '<改名>' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mem.meta.get(GROUP)?.name, '改名已落盘').toBe('<改名>');
    // 假后端存的是会话对象的引用：换成快照，才看得出之后有没有再落一次盘
    mem.meta.set(GROUP, { ...mem.meta.get(GROUP) });
    gated.release();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(mem.meta.get(GROUP)?.originInstance).toBeTypeOf('string');
  });

  it('读表后保留记下的实例与她最近开口的时间', async () => {
    const stored: SessionInfo = {
      id: GROUP,
      name: '<群名>',
      children: [],
      status: 'completed',
      createdAt: 1,
      updatedAt: 1,
      kind: 'room',
      originInstance: 'onebot-a',
      lastReplyAt: 5,
    };
    const { sm } = await setup([], { stored: { [GROUP]: stored as unknown as Record<string, unknown> } });

    expect(sm.getSession(GROUP)).toMatchObject({ originInstance: 'onebot-a', lastReplyAt: 5 });
  });

  it('没记下实例的房间（读表读进来的旧房间、建档时没有适配器认领的）在下一条真人入站时补记，推 session:updated', async () => {
    const later = laterAdapter();
    const t = await setup([later.adapter], { stored: stored(STORED_ROOM) });
    const dm = t.sm.openRoom(ROOM_PRIVATE).id;
    await settle();
    expect(
      [GROUP, dm].map(id => t.sm.getSession(id)?.originInstance),
      '还没有适配器认领',
    ).toEqual([undefined, undefined]);
    const pushed: Array<[string, string | undefined]> = [];
    t.host.events.use.on('session:updated', session => void pushed.push([session.id, session.originInstance]));

    later.state.claiming = true;
    for (const id of [GROUP, dm]) await t.inbound({ sessionId: id, platform: 'onebot' });
    await settle();

    const recorded = t.sm.getSession(GROUP)?.originInstance;
    expect(recorded).toBeTypeOf('string');
    expect(t.sm.getSession(dm)?.originInstance).toBe(recorded);
    expect(pushed).toContainEqual([GROUP, recorded]);
    expect(pushed).toContainEqual([dm, recorded]);
  });

  it('已记下的实例不改：之后的入站不重新解析', async () => {
    const { sm, inbound } = await setup([], {
      instances: true,
      stored: stored({ ...STORED_ROOM, originInstance: '<原实例>' }),
    });

    await inbound({ sessionId: GROUP, platform: 'onebot' });
    await settle();

    expect(sm.getSession(GROUP)?.originInstance).toBe('<原实例>');
  });

  it('补记的解析期间会话被删除：不写回，也不推送更新', async () => {
    const gated = gatedAdapter();
    const { sm, host, inbound } = await setup([gated.adapter], { stored: stored(STORED_ROOM) });

    await inbound({ sessionId: GROUP, platform: 'onebot' });
    expect(gated.asked, '补记的解析已经发起').toContain(GROUP);
    await sm.deleteSession(GROUP);
    const updated: string[] = [];
    host.events.use.on('session:updated', session => void updated.push(session.id));
    gated.release();
    await settle();

    expect(sm.getSession(GROUP)).toBeUndefined();
    expect(updated).toEqual([]);
  });
});

describe('房间取名与补名', () => {
  it('群的首条入站是不带群名的戳一戳：没有名字，不取戳人者昵称；之后带群名的群消息补上群名', async () => {
    const { sm, inbound } = await setup([ONEBOT]);
    const group = sm.openRoom(ROOM_GROUP).id;

    await inbound({ sessionId: group, platform: 'onebot', sessionType: 'group', nickname: '<戳人者>' });
    expect(sm.getSession(group)?.name).toBeUndefined();

    await inbound({ sessionId: group, platform: 'onebot', sessionType: 'group', groupName: '<群名>' });
    expect(sm.getSession(group)?.name).toBe('<群名>');
  });

  it('owner 起过名的房间不被后到的群名覆盖', async () => {
    const { sm, inbound } = await setup([ONEBOT]);
    const group = sm.openRoom(ROOM_GROUP).id;

    await inbound({ sessionId: group, platform: 'onebot', nickname: '<戳人者>' });
    // /session.set -n 的落点
    await sm.ensureSession(group, { name: '<显示名>' });
    await inbound({ sessionId: group, platform: 'onebot', groupName: '<群名>' });

    expect(sm.getSession(group)?.name).toBe('<显示名>');
  });

  it('WebUI 往房间插话：不补名，不取 owner 的昵称；之后对方的私聊补上昵称', async () => {
    const { sm, inbound } = await setup([ONEBOT]);
    const dm = sm.openRoom(ROOM_PRIVATE).id;
    expect(sm.getSession(dm)?.name).toBeUndefined();

    await inbound({ sessionId: dm, platform: 'webui', userId: 'console', nickname: '<owner 昵称>' });
    expect(sm.getSession(dm)?.name, '入口不是出生平台时不补名').toBeUndefined();

    await inbound({ sessionId: dm, platform: 'onebot', sessionType: 'private', nickname: '<乙>' });
    expect(sm.getSession(dm)?.name).toBe('<乙>');
  });

  it('有出生平台、没有聊天窗口的记录（读表时聊天窗口的类型不对被去掉）：判不出群还是私聊，不补名', async () => {
    const { sm, inbound } = await setup([], {
      stored: {
        [GROUP]: {
          id: GROUP,
          children: [],
          status: 'waiting',
          createdAt: 1,
          updatedAt: 1,
          originPlatform: 'onebot',
        },
      },
    });

    await inbound({
      sessionId: GROUP,
      platform: 'onebot',
      sessionType: 'group',
      groupName: '<群名>',
      nickname: '<群员>',
    });

    expect(sm.getSession(GROUP)?.name).toBeUndefined();
  });
});

describe('状态在回合开始时翻 active', () => {
  it('群里只有消息、没有回合时不是 active；回合中为 active，回合结束后为 completed', async () => {
    const { sm, inbound, turn } = await setup([], { stored: GROUP_ROOM });

    await inbound({ sessionId: GROUP, platform: 'onebot', groupName: '<群名>' });
    await inbound({ sessionId: GROUP, platform: 'onebot', groupName: '<群名>' });
    expect(sm.getSession(GROUP)?.status, '只有消息、她没开口的房间不该显示进行中').not.toBe('active');

    let during: string | undefined;
    await turn(GROUP, () => {
      during = sm.getSession(GROUP)?.status;
    });
    expect(during).toBe('active');
    expect(sm.getSession(GROUP)?.status).toBe('completed');
  });

  it.each(['completed', 'archived'] as const)('%s 会话开新一轮时清掉上轮结果，本轮未交结果时保持为空', async status => {
    const { sm, turn } = await setup([], { stored: GROUP_ROOM });
    await sm.completeSession(GROUP, '<上一轮的结果>');
    if (status === 'archived') await sm.updateSession(GROUP, { status });
    expect(sm.getSession(GROUP)?.status).toBe(status);

    let during: string | undefined = '没跑';
    await turn(GROUP, () => {
      during = sm.getSession(GROUP)?.result;
    });
    expect([during, sm.getSession(GROUP)?.result]).toEqual([undefined, undefined]);
  });

  it('已归档的会话跑一轮仍是归档：回合开始与结束都不改它，开口时间照常记下', async () => {
    const { sm, turn } = await setup([], { stored: GROUP_ROOM });
    await sm.updateSession(GROUP, { status: 'archived' });

    let during: string | undefined;
    await turn(GROUP, () => {
      during = sm.getSession(GROUP)?.status;
    });
    expect(during).toBe('archived');
    expect(sm.getSession(GROUP)?.status).toBe('archived');
    expect(sm.getSession(GROUP)?.lastReplyAt).toEqual(expect.any(Number));

    await turn(GROUP, undefined, 'error');
    expect(sm.getSession(GROUP)?.status, '出错的一轮同样不翻').toBe('archived');
  });

  it('WebUI 会话（回归）：入站本身不翻，回合中为 active，结束后收口', async () => {
    const { sm, inbound, turn } = await setup();
    const owner = await sm.createSession({ name: '新会话', status: 'waiting' });

    await inbound({ sessionId: owner.id, platform: 'webui', userId: 'console' });
    let during: string | undefined;
    await turn(owner.id, () => {
      during = sm.getSession(owner.id)?.status;
    });

    expect(during).toBe('active');
    expect(sm.getSession(owner.id)?.status).toBe('completed');
  });

  it('后面的回合开始中间件不调 next() 或抛错：房间都不停在 active', async () => {
    const { app, sm, turn } = await setup();
    await sm.ensureSession(GROUP, { status: 'waiting' });
    const seen: (string | undefined)[] = [];
    let mode: 'swallow' | 'throw' = 'swallow';
    // 插件 id 排在 session-manager 之后，链上在它的中间件后面
    await app.plugins.register(
      definePlugin({
        name: 'zz-turn-tail',
        uses: { hooks },
        apply: ({ hooks }) =>
          void hooks.use.middleware('agent:turn:before', async () => {
            seen.push(sm.getSession(GROUP)?.status);
            if (mode === 'throw') throw new Error('<预处理失败>');
          }),
      }),
    );

    await turn(GROUP);
    expect(sm.getSession(GROUP)?.status, '被拦下的回合不该停在进行中').not.toBe('active');

    mode = 'throw';
    await expect(turn(GROUP)).rejects.toThrow('<预处理失败>');
    expect(sm.getSession(GROUP)?.status, '抛错的回合不该停在进行中').not.toBe('active');
    // 拦下与抛错都发生在翻 active 之后：收口靠的是同一个中间件的 finally
    expect(seen).toEqual(['active', 'active']);
  });

  it('同一会话一轮接一轮（排着的输入在上一轮结束后开轮）：每一轮结束收口，下一轮开始翻回 active，最后一轮结束才收口', async () => {
    const { sm, running } = await setup([], { stored: GROUP_ROOM });
    await running(GROUP, async () => {});
    expect(sm.getSession(GROUP)?.status).toBe('completed');

    let during: string | undefined;
    await running(GROUP, async () => {
      during = sm.getSession(GROUP)?.status;
    });
    expect(during).toBe('active');
    expect(sm.getSession(GROUP)?.status).toBe('completed');
  });

  it('回合中途发出的出站消息（send_attachment 在工具执行中直接发）不收口，回合结束才收口', async () => {
    const { sm, host, running } = await setup([], { stored: GROUP_ROOM });
    let during: string | undefined;

    await running(GROUP, async () => {
      await host.events.use.emit('outbound:message', {
        content: '<附件>',
        sessionId: GROUP,
        platform: 'onebot',
        source: 'agent',
      });
      during = sm.getSession(GROUP)?.status;
    });

    expect(during, '工具还在执行，回合没结束').toBe('active');
    expect(sm.getSession(GROUP)?.status).toBe('completed');
  });

  it('回合里首次建档尊重指定状态，不把回合结局记给同时建档的其他会话', async () => {
    const { sm, running } = await setup();
    await running('one', async () => {
      await sm.ensureSession('other');
      await sm.ensureSession('one', { status: 'archived' });
    });
    expect(sm.getSession('other')?.status).toBe('waiting');
    expect(sm.getSession('other')?.lastTurn).toBeUndefined();
    expect(sm.getSession('one')?.status).toBe('archived');
    expect(sm.getSession('one')?.lastTurn).toBeDefined();
  });

  it('回合之外建档的会话为 waiting（首条消息是被指令相位吞掉的指令时没有回合）；回合中建档的为 active，回合结束收口', async () => {
    const { sm, host, inbound, running } = await setup();

    // 按 id 建档之后才到首条入站
    await sm.ensureSession('cli-default');
    await inbound({ sessionId: 'cli-default', platform: 'webui', userId: 'console' });
    expect(sm.getSession('cli-default')?.status, '还没有回合，不该显示进行中').toBe('waiting');
    // 指令回复不开回合，也不改状态
    await host.events.use.emit('outbound:message', {
      content: '<指令回复>',
      sessionId: 'cli-default',
      platform: 'webui',
      source: 'command',
    });
    expect(sm.getSession('cli-default')?.status).toBe('waiting');

    // 回合里才建档（如派子代理时兜底建父会话档）：这时已有回合在跑
    let during: string | undefined;
    await running('cli-other', async () => {
      await sm.ensureSession('cli-other');
      during = sm.getSession('cli-other')?.status;
    });
    expect(during).toBe('active');
    expect(sm.getSession('cli-other')?.status).toBe('completed');
  });
});

describe('收口按这一轮的结局，replied 记下她最近开口的时间', () => {
  it('出错的一轮结束后为 error；下一轮开始翻回 active，正常结束为 completed', async () => {
    const { sm, turn } = await setup([], { stored: GROUP_ROOM });

    await turn(GROUP, undefined, 'error');
    expect(sm.getSession(GROUP)?.status).toBe('error');

    let during: string | undefined;
    await turn(GROUP, () => {
      during = sm.getSession(GROUP)?.status;
    });
    expect(during).toBe('active');
    expect(sm.getSession(GROUP)?.status).toBe('completed');
  });

  it('silent、aborted 收口为 completed；被拦下、没有结局的一轮也是 completed，不沿用上一轮的 error', async () => {
    const { sm, turn, running } = await setup([], { stored: GROUP_ROOM });

    for (const outcome of ['silent', 'aborted'] as const) {
      await turn(GROUP, undefined, 'error');
      await turn(GROUP, undefined, outcome);
      expect(sm.getSession(GROUP)?.status, outcome).toBe('completed');
    }
    await turn(GROUP, undefined, 'error');
    await running(GROUP, async () => {});
    expect(sm.getSession(GROUP)?.status).toBe('completed');
  });

  it('同一会话一轮接一轮：最后结束的一轮决定收口', async () => {
    const { sm, turn } = await setup([], { stored: GROUP_ROOM });
    await turn(GROUP, undefined, 'replied');
    await turn(GROUP, undefined, 'error');
    expect(sm.getSession(GROUP)?.status).toBe('error');
    await turn(GROUP, undefined, 'replied');
    expect(sm.getSession(GROUP)?.status).toBe('completed');
  });

  it('只有 replied 写入她最近开口的时间：silent、aborted、error 不改', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { sm, turn } = await setup([], { stored: GROUP_ROOM });
    expect(sm.getSession(GROUP)?.lastReplyAt, '没开过口').toBeUndefined();

    vi.setSystemTime(1_000);
    await turn(GROUP);
    expect(sm.getSession(GROUP)?.lastReplyAt).toBe(1_000);

    for (const [at, outcome] of [
      [2_000, 'silent'],
      [3_000, 'aborted'],
      [4_000, 'error'],
    ] as const) {
      vi.setSystemTime(at);
      await turn(GROUP, undefined, outcome);
      expect(sm.getSession(GROUP)?.lastReplyAt, outcome).toBe(1_000);
    }
  });

  it('另一轮还在跑时也记下开口时间，随 session:updated 推出并落盘', async () => {
    const { sm, host, mem, turn, running } = await setup([], { stored: GROUP_ROOM });
    // 落盘是 1 秒去抖：回合改状态之前就用假时钟推进
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const updates: Array<number | undefined> = [];
    host.events.use.on('session:updated', session => {
      if (session.id === GROUP) updates.push(session.lastReplyAt);
    });

    await running(GROUP, async () => {
      // 先把翻 active 落盘；假后端存的是会话对象的引用，换成快照才看得出开口时间有没有再落一次盘
      await vi.advanceTimersByTimeAsync(1_000);
      mem.meta.set(GROUP, { ...mem.meta.get(GROUP) });

      await turn(GROUP);
      expect(sm.getSession(GROUP)?.status, '另一轮还在跑').toBe('active');
      const replied = sm.getSession(GROUP)?.lastReplyAt;
      expect(replied).toBeTypeOf('number');
      expect(updates).toContain(replied);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mem.meta.get(GROUP)?.lastReplyAt).toBe(replied);
    });
  });
});
