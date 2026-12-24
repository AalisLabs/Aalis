import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { originTurnOf, type TurnPeople } from '../../packages/api-authority/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { BACKGROUND_TASK_NOTICE, tools } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import archivePlugin from '../../packages/plugin-message-archive/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { FromTurn, IncomingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { type SubagentHub, type SubagentHubOptions, startSubagentHub } from '../fixtures/subagent.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 子代理的结果交回派它的会话：送达开的一轮结束（或没开轮就落定）时，发件方在等的交给等的一方；没在等、发件会话空闲的立即注入一条
// subagent-result 通知；发件会话有回合在飞的攒着，那一轮结束时把同一轮派出的合成一条，那一轮里经 subagent_wait 取走的不再通知。
// 子代理里不是送达开的一轮，结果按同一条规则交给父会话，身份随那一轮；送达只认它在送达的会话里开的第一轮，落定之后它的异步上下文
// 里开的也不认。发件会话已删的不通知。通知带发件那一轮（fromTurn），同一轮里先后派出的合成一条时带各次调用的人；交给父会话的另写
// 还有几个子代理在跑。回复了的一轮以回复收口，别的不收口；真的 agent 上，回复发出之后别的插件的 agent:turn:after 中间件出错，交回的
// 仍是回复。被打断的一轮写明原因，并写明要不要接着做由 owner 在它的会话里点「继续」，不叫父会话自己叫它接着做。
// subagent_wait 只认直接子代理，等到它们都不忙或等满；状态取最近一轮的结局（被停下的报 stopped，被打断的报 interrupted、出错的
// 报 error，后两种带原因，没开的报 none），不等会话管理那边的收口。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
const SPEAKER = { platform: 'onebot', userId: '30001' };
const CTX = { sessionId: ROOM, ...SPEAKER };
/** 发件那一轮的事实：调用在群友亲手那一轮里 */
const HAND: FromTurn = { platform: 'onebot', userId: '30001', people: [SPEAKER] };
const NOT_FOUND = '子代理不存在';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(opts: SubagentHubOptions = {}) {
  const hub = await startSubagentHub({ rooms: { [ROOM]: '群' }, ...opts });
  apps.push(hub.app);
  /** 在回合 turnId 里派一个子代理（调用在入站回合里） */
  const create = async (turnId = 'tp', args: Record<string, unknown> = {}) => {
    const created = await hub.call('subagent_create', { task: '<任务>', ...args }, { ...CTX, inbound: {}, turnId });
    if (!created.id) throw new Error(`没建成：${created.error}`);
    return created.id as string;
  };
  const wait = (args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    hub.call('subagent_wait', args, { ...CTX, ...extra });
  /** 父会话跑一轮，during 收这一轮的回合 id */
  const parentTurn = (during: (turnId: string) => Promise<unknown>) =>
    hub.turn(ROOM, 'replied', { message: { platform: 'onebot', userId: '30001' }, during });
  return { hub, create, wait, parentTurn };
}

/**
 * 登记一个在 agent:turn:before 拦下这些会话的一轮的插件。名字排在子代理插件之后：它的中间件在子代理插件的里面，拦下时子代理
 * 插件的 next 照常返回
 */
const blockTurns = (app: App, blocks: (session: string) => boolean) =>
  app.plugins.register(
    definePlugin({
      name: 'zz-turn-blocker',
      uses: { hooks },
      apply({ hooks }) {
        hooks.use.middleware('agent:turn:before', async (data, next) => {
          if (!blocks(data.sessionId)) await next();
        });
      },
    }),
  );

/** promise 在 ms 毫秒内有没有落定：没有为 'pending' */
const within = <T>(promise: Promise<T>, ms = 200) =>
  Promise.race([promise, new Promise<'pending'>(resolve => setTimeout(() => resolve('pending'), ms))]);

describe('结果通知', () => {
  it('派它的会话空闲：子代理这一轮一结束就收到一条，带派它的那一轮，写着回复原文与还有几个在跑', async () => {
    const { hub, create } = await setup();
    const id = await create();
    await hub.deliveryTurn('replied', { reply: '<子代理的结果>' });

    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    const [notice] = hub.notices;
    expect(notice).toMatchObject({
      sessionId: ROOM,
      platform: 'onebot',
      source: 'subagent:result',
      hostNotice: { kind: 'subagent-result', id },
    });
    expect(notice.fromTurn).toEqual(HAND);
    expect(notice.userId).toBeUndefined();
    expect(notice.content).toBe(`general-1(${id})这一轮回复了：\n<子代理的结果>\n\n你还有 0 个子代理在跑。`);
    expect(toSource(notice.hostNotice?.text)).toContain('general-1');
  });

  it('派它的会话正在跑一轮：攒着，那一轮结束时同一轮派出的合成一条', async () => {
    const { hub, create, parentTurn } = await setup();
    const ids: string[] = [];
    await parentTurn(async turnId => {
      ids.push(await create(turnId), await create(turnId));
      await hub.deliveryTurn('replied', { reply: '<一的结果>' });
      await hub.deliveryTurn('silent');
      expect(hub.notices).toEqual([]);
    });
    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    const [notice] = hub.notices;
    expect(notice.hostNotice?.id).toBe(ids.join(','));
    expect(notice.content).toBe(
      [
        `general-1(${ids[0]})这一轮回复了：\n<一的结果>`,
        `general-2(${ids[1]})这一轮没有回复。`,
        '你还有 0 个子代理在跑。',
      ].join('\n\n'),
    );
  });

  describe('同一轮里两次派出之间名单变了（别人的话叠进了这一轮）', () => {
    const MEMBER = { platform: 'onebot', userId: '30002' };
    /** 一轮里按 calls 先后各派一个（各是那次调用的人与发言者），依次做完，交回合成的那条通知 */
    const merged = async (calls: Array<{ people: TurnPeople; userId?: string }>) => {
      const { hub, parentTurn } = await setup();
      await parentTurn(async turnId => {
        const turn = { sessionId: ROOM, platform: 'onebot', inbound: {}, turnId };
        for (const call of calls) await hub.call('subagent_create', { task: '<任务>' }, { ...turn, ...call });
        for (const _ of calls) await hub.deliveryTurn('replied');
      });
      await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
      return hub.notices[0];
    };
    /** 真的权限插件守着的工具注册表里，SPEAKER 是 owner，这条通知开的那一轮调一个只有 owner 能用的工具 */
    const callOwnerOnly = async (notice: IncomingMessage) => {
      const { app } = hostedApp({ owners: [SPEAKER] });
      apps.push(app);
      provideEvents(app);
      app.bind({ provide }).provide.use(storage, memoryStorage().service as never);
      await app.plugins.register(sessionValuesPlugin({}), {});
      await app.plugins.register(toolsPlugin, {});
      await app.plugins.register(authorityPlugin, {});
      const host = app.bind({ tools });
      host.tools.use.register({
        policy: { level: 'owner', confirm: false },
        definition: {
          type: 'function',
          function: { name: 'zz_owner_only', description: '探针', parameters: { type: 'object', properties: {} } },
        },
        handler: async () => 'ran',
      });
      return (await host.tools.use.execute('zz_owner_only', {}, originTurnOf([notice]))).content;
    };

    it('owner 派一份、群友叠进来之后再派一份：通知带上两个人，不算其中任何一个人在说话；续做那一轮里只有 owner 能用的工具被拒', async () => {
      const notice = await merged([{ people: [SPEAKER], userId: SPEAKER.userId }, { people: [SPEAKER, MEMBER] }]);
      expect(notice.fromTurn?.people).toEqual([SPEAKER, MEMBER]);
      expect(originTurnOf([notice]).userId).toBeUndefined();
      expect(await callOwnerOnly(notice)).toContain('只限 owner');
    });

    it('有一次没有人：合成的通知没有人，只有 owner 能用的工具被拒；两次都是 owner 的照做', async () => {
      const nobody = await merged([{ people: [SPEAKER], userId: SPEAKER.userId }, { people: [] }]);
      expect(nobody.fromTurn?.people).toEqual([]);
      expect(await callOwnerOnly(nobody)).toContain('只限 owner');
      const owner = { people: [SPEAKER], userId: SPEAKER.userId };
      const same = await merged([owner, owner]);
      expect(same.fromTurn).toEqual(HAND);
      expect(await callOwnerOnly(same)).toBe('ran');
    });
  });

  it('不同的几轮派出的各自一条；还在跑的算进「还有几个」', async () => {
    const { hub, create, parentTurn } = await setup();
    const first = await create('ta');
    await create('tb');
    await parentTurn(async () => {
      await hub.deliveryTurn('replied');
    });
    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    expect(hub.notices[0].hostNotice?.id).toBe(first);
    expect(hub.notices[0].content).toContain('你还有 1 个子代理在跑。');
  });

  it('这一轮里经 subagent_wait 取走的不再通知', async () => {
    const { hub, create, wait, parentTurn } = await setup();
    const ids: string[] = [];
    await parentTurn(async turnId => {
      ids.push(await create(turnId), await create(turnId));
      await hub.deliveryTurn('replied', { reply: '<一的结果>' });
      await hub.deliveryTurn('replied', { reply: '<二的结果>' });
      const waited = await wait({ ids: [ids[0]] });
      expect(waited.subagents[0]).toMatchObject({ id: ids[0], status: 'completed', result: '<一的结果>' });
    });
    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    expect(hub.notices[0].hostNotice?.id).toBe(ids[1]);
    expect(hub.notices[0].content).not.toContain('<一的结果>');
  });

  it('没开这一轮的结果同样：经 subagent_wait 取走的不再通知，没等的另一个照样通知', async () => {
    const { hub, create, wait, parentTurn } = await setup();
    await blockTurns(hub.app, session => session !== ROOM);
    const ids: string[] = [];
    await parentTurn(async turnId => {
      ids.push(await create(turnId), await create(turnId));
      for (const _ of ids) expect(await hub.deliveryTurn(), '这一轮应被拦下').toBe(false);
      expect((await wait({ ids: [ids[0]] })).subagents[0]).toMatchObject({ id: ids[0], status: 'none' });
    });
    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    expect(hub.notices[0].hostNotice?.id).toBe(ids[1]);
  });

  it.each<[string, (hub: SubagentHub, id: string) => Promise<unknown>]>([
    ['在网关被挡下、被放掉', hub => hub.dropDelivery()],
    [
      '在网关被挡下、被放掉，之后本插件重载过',
      async hub => {
        await hub.dropDelivery();
        await hub.app.plugins.reload('@aalis/plugin-subagent');
      },
    ],
    [
      '在网关被挡下、被放掉，在这之前本插件重载过',
      async hub => {
        await hub.app.plugins.reload('@aalis/plugin-subagent');
        await hub.dropDelivery();
      },
    ],
    [
      '开轮时预算用完',
      async (hub, id) => {
        await hub.usage(id, 10);
        await vi.waitFor(() => expect(hub.sm.getSession(id)?.metadata?.subagent).toMatchObject({ exhausted: true }));
        expect(await hub.deliveryTurn(), '这一轮应不开').toBe(false);
      },
    ],
  ])('消息%s，没开这一轮：等待报 none，不拿上一轮的正文，取走之后不再通知', async (_name, drop) => {
    const { hub, create, wait, parentTurn } = await setup({ config: { maxTokens: 10 } });
    const id = await create();
    await hub.deliveryTurn('replied', { reply: '<上一轮的结果>' });
    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    await parentTurn(async turnId => {
      await hub.call('session_send', { to: id, message: '<追问>' }, { ...CTX, inbound: {}, turnId });
      await drop(hub, id);
      expect((await wait({ ids: [id], timeout_seconds: 0 })).subagents[0]).toMatchObject({
        status: 'none',
        result: null,
      });
    });
    await hub.tick();
    expect(hub.notices).toHaveLength(1);
  });

  it.each([
    ['一起停下', '还在跑', 'aborted', 'stopped'],
    ['随它被打断放掉', '还在跑', 'interrupted', 'interrupted'],
    ['一起停下', '还在跑、其间本插件重载过', 'aborted', 'stopped'],
    ['随它被打断放掉', '还在跑、其间本插件重载过', 'interrupted', 'interrupted'],
    ['一起停下', '在收尾、排在里面的插件还没做完', 'aborted', 'stopped'],
    ['随它被打断放掉', '在收尾、排在里面的插件还没做完', 'interrupted', 'interrupted'],
  ] as const)('在跑的一轮连同排着的追问%s（追问发出时它%s）：等待报在跑的那一轮的，之后又发的一条没开轮也是，本插件重载过一样；再回复过一轮之后才报 none', async (_name, when, outcome, reported) => {
    const { hub, create, wait, parentTurn } = await setup();
    const id = await create();
    const send = () =>
      parentTurn(turnId => hub.call('session_send', { to: id, message: '<追问>' }, { ...CTX, inbound: {}, turnId }));
    const status = async () => (await wait({ ids: [id], timeout_seconds: 0 })).subagents[0].status;
    let late = when.startsWith('在收尾');
    await hub.app.plugins.register(
      definePlugin({
        name: 'zz-tail',
        uses: { hooks },
        apply({ hooks }) {
          hooks.use.middleware('agent:turn:after', async ({ sessionId }, next) => {
            await next();
            if (!late || sessionId !== id) return;
            late = false;
            await send();
          });
        },
      }),
    );
    await hub.deliveryTurn(outcome, {
      during: async () => {
        if (when.includes('重载')) await hub.app.plugins.reload('@aalis/plugin-subagent');
        if (!late) await send();
      },
    });
    await hub.dropDelivery();
    expect(await status()).toBe(reported);
    for (const again of [false, true]) {
      if (again) await hub.app.plugins.reload('@aalis/plugin-subagent');
      await send();
      await hub.dropDelivery();
      expect(await status()).toBe(reported);
    }
    await hub.turn(id, 'replied');
    await send();
    await hub.dropDelivery();
    expect(await status()).toBe('none');
  });

  it('各种结局的写法：出错带原因，被停下，被打断带原因，没开这一轮', async () => {
    const { hub, create } = await setup();
    const errored = await create();
    await hub.deliveryTurn('error', { error: '<原因>' });
    const aborted = await create();
    await hub.deliveryTurn('aborted');
    const interrupted = await create();
    await hub.deliveryTurn('interrupted', { error: '<断网>' });
    const dropped = await create();
    await hub.dropDelivery();
    await vi.waitFor(() => expect(hub.notices).toHaveLength(4));
    expect(hub.notices.map(notice => notice.content.split('\n')[0])).toEqual([
      `general-1(${errored})这一轮出错：<原因>`,
      `general-2(${aborted})这一轮被停下了。`,
      `general-3(${interrupted})这一轮被打断了（<断网>），没做完。要不要接着做由 owner 在它的会话里点「继续」决定，不要自己叫它接着做。`,
      `general-4(${dropped})没有开这一轮：消息在网关被挡下、被放掉，或会话已删。`,
    ]);
  });

  it('派它的根会话这一轮被停下了，子代理随后被停下：照样通知根会话', async () => {
    const { hub, create } = await setup();
    await hub.turn(ROOM, 'aborted', { during: turnId => create(turnId) });
    await hub.deliveryTurn('aborted');
    expect(hub.notices.map(({ sessionId }) => sessionId)).toEqual([ROOM]);
  });

  it('派它的子代理自己也被停下了（整棵一起停）：停下与没开轮的结果不交给它，不为这个再开一轮；别的结果照常交', async () => {
    const { hub, create } = await setup({ config: { maxConcurrent: 0 } });
    const child = await create();
    const nested = async () =>
      (await hub.call('subagent_create', { task: '<任务>' }, { ...CTX, sessionId: child, inbound: {}, turnId: 'tc' }))
        .id;
    const ids: string[] = [];
    await hub.deliveryTurn('aborted', {
      during: async () => {
        for (let i = 0; i < 4; i++) ids.push(await nested());
        await hub.deliveryTurn('aborted');
      },
    });
    await hub.deliveryTurn('aborted');
    await hub.dropDelivery();
    const toChild = () => hub.notices.filter(notice => notice.sessionId === child);
    await vi.waitFor(() => expect(hub.notices.filter(notice => notice.sessionId === ROOM)).toHaveLength(1));
    expect(toChild()).toEqual([]);
    await hub.deliveryTurn('replied', { reply: '<做完的结果>' });
    await vi.waitFor(() => expect(toChild()).toHaveLength(1));
    expect(toChild()[0].hostNotice?.id).toBe(ids[3]);
  });

  it('派它的子代理被停下、排着的话也被放掉了：停下的结果同样不交给它', async () => {
    const { hub, create } = await setup();
    const child = await create();
    await hub.deliveryTurn('aborted', {
      during: async turnId => {
        await hub.call('session_send', { to: child, message: '<追问>' }, { ...CTX, inbound: {}, turnId: 'tp' });
        await hub.call('subagent_create', { task: '<任务>' }, { ...CTX, sessionId: child, inbound: {}, turnId });
      },
    });
    await hub.dropDelivery();
    await hub.deliveryTurn('aborted');
    await hub.tick();
    expect(hub.notices.filter(notice => notice.sessionId === child)).toEqual([]);
  });

  it.each([
    ['', false],
    ['，本插件重载过', true],
  ])('派它的子代理早先被停下%s，它的子代理又开的一轮也被停下：结果同样不交给它', async (_name, reload) => {
    const { hub, create } = await setup();
    const child = await create();
    let nested = '';
    await hub.deliveryTurn('aborted', {
      during: async turnId => {
        nested = (
          await hub.call('subagent_create', { task: '<任务>' }, { ...CTX, sessionId: child, inbound: {}, turnId })
        ).id;
      },
    });
    await hub.deliveryTurn('aborted');
    if (reload) await hub.app.plugins.reload('@aalis/plugin-subagent');
    await hub.turn(nested, 'aborted');
    await hub.tick();
    expect(hub.notices.filter(notice => notice.sessionId === child)).toEqual([]);
  });

  it('派它的子代理答完了，排着的话被放掉了：停下的结果同样不交给它', async () => {
    const { hub, create } = await setup();
    const child = await create();
    await hub.deliveryTurn('replied', {
      during: async turnId => {
        await hub.call('session_send', { to: child, message: '<追问>' }, { ...CTX, inbound: {}, turnId: 'tp' });
        await hub.call('subagent_create', { task: '<任务>' }, { ...CTX, sessionId: child, inbound: {}, turnId });
      },
    });
    await hub.dropDelivery();
    await hub.deliveryTurn('aborted');
    await hub.tick();
    expect(hub.notices.filter(notice => notice.sessionId === child)).toEqual([]);
  });

  it('子代理给根会话传的话被放掉了：根会话照样收到它被停下的结果', async () => {
    const { hub, create } = await setup();
    const child = await create();
    await hub.deliveryTurn('aborted', {
      during: async turnId => {
        await hub.call(
          'session_send',
          { to: ROOM, message: '<汇报>' },
          { ...CTX, sessionId: child, inbound: {}, turnId },
        );
        await hub.dropDelivery();
      },
    });
    await vi.waitFor(() => expect(hub.notices.at(-1)?.content).toContain('被停下了'));
    expect(hub.notices.at(-1)?.sessionId).toBe(ROOM);
  });

  it('派它的子代理被停下，之后一句在开轮时被拦下，本插件又重载过：下一级被停下的结果同样不交给它', async () => {
    const { hub, create } = await setup();
    const child = await create();
    const nested = (await hub.sm.createChildSession(child, { name: '<下一级>' })).id;
    await hub.deliveryTurn('aborted');
    await hub.app.plugins.reload('@aalis/plugin-subagent');
    const blocked = new Set([child]);
    await blockTurns(hub.app, session => blocked.has(session));
    expect(await hub.turn(child)).toBe(false);
    await hub.turn(nested, 'aborted');
    await hub.tick();
    expect(hub.notices.filter(notice => notice.sessionId === child)).toEqual([]);
  });

  it('派它的子代理被打断了：没做完的结果留到它下一轮结束再交，不为这个开一轮；做完的照常交，没做完的一起', async () => {
    const { hub, create } = await setup();
    const child = await create();
    const [first, second, third] = await Promise.all(
      ['<一>', '<二>', '<三>'].map(async name => (await hub.sm.createChildSession(child, { name })).id),
    );
    const toChild = () =>
      hub.notices.filter(({ sessionId }) => sessionId === child).map(({ hostNotice }) => hostNotice?.id);
    await hub.deliveryTurn('interrupted');
    await hub.turn(first, 'interrupted');
    await hub.tick();
    expect(toChild()).toEqual([]);
    await hub.turn(child, 'replied');
    await hub.tick();
    expect(toChild()).toEqual([first]);
    await hub.turn(child, 'interrupted');
    await hub.turn(second, 'aborted');
    await hub.tick();
    expect(toChild()).toEqual([first]);
    await hub.turn(third, 'replied');
    await hub.tick();
    expect(toChild()).toEqual([first, second, third]);
  });

  it.each([
    ['经 subagent_wait 取走', false],
    ['经 session_send 等到', true],
  ])('派它的会话被打断了、没做完的结果留着：子代理又做完一轮、结果%s，之后不再说它没做完', async (_name, send) => {
    const { hub, create, wait, parentTurn } = await setup();
    let id = '';
    await hub.turn(ROOM, 'interrupted', { during: async turnId => (id = await create(turnId)) });
    await hub.deliveryTurn('interrupted');
    await parentTurn(async turnId => {
      if (send) {
        const ctx = { ...CTX, inbound: {}, turnId };
        const sent = hub.call('session_send', { to: id, message: '<接着做>', wait: true }, ctx);
        await hub.deliveryTurn('replied');
        expect(await sent).toMatchObject({ outcome: 'replied' });
      } else {
        // 同级的子代理叫它接着做：这一轮的结果交给同级的，派它的会话自己去取
        const { id: sibling } = await hub.sm.createChildSession(ROOM, { name: '同级' });
        const ctx = { ...CTX, sessionId: sibling, inbound: {}, turnId: 'ts' };
        await hub.call('session_send', { to: id, message: '<接着做>' }, ctx);
        await hub.deliveryTurn('replied');
        expect((await wait({ ids: [id] })).subagents[0]).toMatchObject({ status: 'completed' });
      }
    });
    await hub.tick();
    expect(hub.notices.filter(({ sessionId }) => sessionId === ROOM)).toEqual([]);
  });

  it('同一轮里子代理做完两轮：两份都交', async () => {
    const { hub, create, parentTurn } = await setup();
    await parentTurn(async turnId => {
      const id = await create(turnId);
      await hub.deliveryTurn('replied', { reply: '<第一份>' });
      await hub.call('session_send', { to: id, message: '<追问>' }, { ...CTX, inbound: {}, turnId });
      await hub.deliveryTurn('replied', { reply: '<第二份>' });
    });
    await hub.tick();
    expect(hub.notices).toHaveLength(1);
    expect(hub.notices[0].content.match(/<第.份>/g)).toEqual(['<第一份>', '<第二份>']);
  });

  it.each([
    ['不等', false, ['这一轮被打断', '没有开这一轮']],
    ['等着', true, ['这一轮被打断']],
  ])('留着没做完的结果，之后又发的一句没开成轮（%s）：没做完的照样说', async (_name, waiting, said) => {
    const { hub, create, parentTurn } = await setup();
    let id = '';
    await hub.turn(ROOM, 'interrupted', { during: async turnId => (id = await create(turnId)) });
    await hub.deliveryTurn('interrupted', { error: '<断网>' });
    await parentTurn(async turnId => {
      const args = { to: id, message: '<追问>', wait: waiting };
      const sent = hub.call('session_send', args, { ...CTX, inbound: {}, turnId });
      await hub.dropDelivery();
      await sent;
    });
    await hub.tick();
    expect(hub.notices.map(({ content }) => content.match(/\)(.{6})/)?.[1])).toEqual(said);
  });

  it('网关不在时攒着，回来再交', async () => {
    const { hub, create } = await setup();
    const child = await create();
    await hub.deliveryTurn('replied', { during: async () => hub.app.plugins.disable('zz-gateway') });
    expect(hub.notices).toEqual([]);
    await hub.app.plugins.enable('zz-gateway');
    await hub.tick();
    expect(hub.notices.map(({ hostNotice }) => hostNotice?.id)).toEqual([child]);
  });

  it('等着派它的子代理空闲时网关撤下：同样攒着，回来再交', async () => {
    const { hub, create } = await setup();
    const child = await create();
    const nested = (await hub.sm.createChildSession(child, { name: '<下一级>' })).id;
    await hub.deliveryTurn('replied');
    hub.queuedInputs.add(child);
    await hub.turn(nested, 'replied');
    hub.notices.length = 0;
    await hub.app.plugins.disable('zz-gateway');
    hub.queuedInputs.delete(child);
    hub.idled(child);
    await hub.tick();
    expect(hub.notices).toEqual([]);
    await hub.app.plugins.enable('zz-gateway');
    await hub.tick();
    expect(hub.notices.map(({ sessionId, hostNotice }) => [sessionId, hostNotice?.id])).toEqual([[child, nested]]);
  });

  it('等着派它的子代理空闲时本插件重载：它空闲了照样交，交一次', async () => {
    const { hub, create } = await setup();
    const child = await create();
    const nested = (await hub.sm.createChildSession(child, { name: '<下一级>' })).id;
    await hub.deliveryTurn('replied');
    hub.notices.length = 0;
    hub.queuedInputs.add(child);
    await hub.turn(nested, 'replied');
    await hub.app.plugins.reload('@aalis/plugin-subagent');
    await hub.tick();
    expect(hub.notices).toEqual([]);
    hub.queuedInputs.delete(child);
    hub.idled(child);
    await hub.tick();
    expect(hub.notices.map(({ sessionId, hostNotice }) => [sessionId, hostNotice?.id])).toEqual([[child, nested]]);
  });

  it('任务还排在网关里时本插件重载：派它的会话订的空闲通知不提前来，做完之后结果与空闲通知各来一次', async () => {
    const { hub, create } = await setup();
    const id = await create();
    const ctx = { ...CTX, inbound: {}, turnId: 'tp' };
    expect(await hub.call('session_notify_idle', { to: id }, ctx)).toEqual({ subscribed: true });
    await hub.app.plugins.reload('@aalis/plugin-subagent');
    await hub.tick();
    expect(hub.notices).toEqual([]);
    await hub.deliveryTurn('replied');
    await hub.tick();
    expect(hub.notices.map(({ hostNotice }) => [hostNotice?.kind, hostNotice?.id]).sort()).toEqual([
      ['session-idle', id],
      ['subagent-result', id],
    ]);
  });

  it.each([
    '重载之后',
    '停着的时候',
  ])('子会话还没建好时本插件停下，%s建好：任务照样送出，算它在忙，结果交一次', async when => {
    const { hub, create } = await setup();
    const built = deferred();
    const sm = hub.host.services.use.get(sessionManager)!;
    const build = sm.createChildSession.bind(sm);
    vi.spyOn(sm, 'createChildSession').mockImplementation(async (...args) => {
      const child = await build(...args);
      await built.promise;
      return child;
    });
    const creating = create();
    await hub.tick();
    await hub.app.plugins.disable('@aalis/plugin-subagent');
    if (when === '重载之后') await hub.app.plugins.enable('@aalis/plugin-subagent');
    built.resolve();
    const id = await creating;
    if (when === '停着的时候') await hub.app.plugins.enable('@aalis/plugin-subagent');
    expect(await hub.call('session_notify_idle', { to: id }, { ...CTX, inbound: {} })).toEqual({ subscribed: true });
    await hub.deliveryTurn('replied');
    await hub.tick();
    expect(hub.notices.map(({ hostNotice }) => hostNotice?.kind).sort()).toEqual(['session-idle', 'subagent-result']);
  });

  it.each([
    '没有消息存档',
    '消息存档写不进',
  ])('停下的子代理，它的后台任务的结束通知这时才到，%s：照样不开轮', async archive => {
    const failing = definePlugin({
      name: 'zz-archive',
      uses: { provide },
      apply: ({ provide }) =>
        void provide.use(messageArchive, {
          archiveIncoming: async () => {
            throw new Error('<写不进>');
          },
        } as never),
    });
    const { hub, create } = await setup({ plugins: archive === '没有消息存档' ? [] : [failing] });
    const id = await create();
    await hub.deliveryTurn('replied');
    await hub.host.events.use.emit('session:stopping', ROOM, [id]);
    const message: Partial<IncomingMessage> = {
      source: 'bg:bg_1',
      hostNotice: { kind: BACKGROUND_TASK_NOTICE, id: 'bg_1', text: { i18n: 'test', key: 'done', source: '做完了' } },
    };
    expect(await hub.turn(id, 'replied', { message })).toBe(false);
    expect(hub.warns.filter(line => line.includes('后台任务的结束通知没记进历史'))).toHaveLength(
      archive === '没有消息存档' ? 0 : 1,
    );
  });

  it.each([
    ['做完了', 'replied', ['这一轮回复了']],
    ['再启用之后叫停的', 'aborted', []],
  ] as const)('停用期间人在子代理的会话里开的一轮，再启用之后才结束，%s：做完的交给派它的会话、不把它自己算进还在跑的，叫停的不交', async (_what, outcome, told) => {
    const { hub, create } = await setup();
    const id = await create();
    await hub.deliveryTurn('replied');
    hub.notices.length = 0;
    await hub.app.plugins.disable('@aalis/plugin-subagent');
    await hub.turn(id, outcome, {
      during: async () => {
        await hub.app.plugins.enable('@aalis/plugin-subagent');
        if (outcome === 'aborted') await hub.host.events.use.emit('session:stopping', ROOM, [id]);
      },
    });
    await hub.tick();
    expect(hub.notices.map(({ content }) => content.match(/\)(.{6})/)?.[1])).toEqual(told);
    for (const { content } of hub.notices) expect(content).toContain('你还有 0 个子代理在跑');
  });

  it('派它的子代理自己被停下过，它派的下一级在停用期间结束：再启用之后仍告诉它，写明没看到怎样结束', async () => {
    const { hub, create } = await setup();
    const child = await create();
    let nested = '';
    await hub.deliveryTurn('aborted', {
      during: async turnId => {
        const ctx = { ...CTX, sessionId: child, inbound: {}, turnId };
        nested = (await hub.call('subagent_create', { task: '<任务>' }, ctx)).id;
      },
    });
    hub.notices.length = 0;
    await hub.deliveryTurn('replied', { during: async () => hub.app.plugins.disable('@aalis/plugin-subagent') });
    await hub.app.plugins.enable('@aalis/plugin-subagent');
    await hub.tick();
    expect(hub.notices.map(({ sessionId }) => sessionId)).toEqual([child]);
    expect(hub.notices[0].content).toContain(`general-1(${nested})这一轮怎样结束的没看到`);
  });

  it('派它的会话与子代理都被打断，子代理那一轮打断时本插件停着：再启用之后先留着，到它下一轮结束时再说', async () => {
    const { hub, create, parentTurn } = await setup();
    await hub.turn(ROOM, 'interrupted', { during: turnId => create(turnId) });
    await hub.deliveryTurn('interrupted', { during: async () => hub.app.plugins.disable('@aalis/plugin-subagent') });
    await hub.app.plugins.enable('@aalis/plugin-subagent');
    await hub.tick();
    expect(hub.notices).toEqual([]);
    await parentTurn(async () => {});
    await hub.tick();
    expect(hub.notices).toHaveLength(1);
    expect(hub.notices[0].content).toContain('这一轮怎样结束的没看到');
  });

  it('停用期间结束的一轮，收尾时本插件又启用了：写明没看到怎样结束，subagent_wait 不拿上一轮的回复顶替', async () => {
    const { hub, create, wait } = await setup();
    let slow = false;
    await hub.app.plugins.register(
      definePlugin({
        name: 'zz-tail',
        uses: { hooks },
        apply({ hooks }) {
          hooks.use.middleware('agent:turn:before', async (_data, next) => {
            await next();
            if (slow) await hub.app.plugins.enable('@aalis/plugin-subagent');
          });
        },
      }),
    );
    const id = await create();
    await hub.deliveryTurn('replied', { reply: '<上一轮的结果>' });
    await hub.call('session_send', { to: id, message: '<追问>' }, { ...CTX, inbound: {}, turnId: 'tp' });
    hub.notices.length = 0;
    slow = true;
    await hub.deliveryTurn('replied', { during: async () => hub.app.plugins.disable('@aalis/plugin-subagent') });
    expect(hub.notices).toHaveLength(1);
    expect(hub.notices[0].content).toContain(`general-1(${id})这一轮怎样结束的没看到`);
    expect((await wait({ ids: [id] })).subagents[0]).toMatchObject({ status: 'completed', result: null });
  });

  it('本插件重载过、之后会话管理也重载过：subagent_wait 取走的不再说一遍', async () => {
    const { hub, create, wait, parentTurn } = await setup();
    const id = await create();
    await hub.deliveryTurn('replied');
    await hub.app.plugins.reload('@aalis/plugin-subagent');
    hub.notices.length = 0;
    await parentTurn(async turnId => {
      await hub.call('session_send', { to: id, message: '<追问>' }, { ...CTX, inbound: {}, turnId });
      await hub.deliveryTurn('replied', { reply: '<后来的结果>' });
      await hub.app.plugins.reload('@aalis/plugin-session-manager');
      expect((await wait({ ids: [id] })).subagents[0]).toMatchObject({ status: 'completed', result: '<后来的结果>' });
    });
    await hub.tick();
    expect(hub.notices).toEqual([]);
  });

  it('派它的会话删过、又重新说话：之后派的活与订的空闲通知照样交', async () => {
    const { hub, create } = await setup();
    await hub.sm.deleteSession(ROOM);
    await hub.sm.ensureSession(ROOM, { name: '群' });
    const id = await create();
    expect(await hub.call('session_notify_idle', { to: id }, { ...CTX, inbound: {} })).toEqual({ subscribed: true });
    await hub.deliveryTurn('replied');
    await hub.tick();
    expect(hub.notices.map(({ hostNotice }) => hostNotice?.kind).sort()).toEqual(['session-idle', 'subagent-result']);
  });

  it('会话管理停着时任务被放掉：它回来之后写明没有开这一轮', async () => {
    const { hub, create } = await setup();
    const id = await create();
    await hub.app.plugins.disable('@aalis/plugin-session-manager');
    await hub.dropDelivery();
    await hub.app.plugins.enable('@aalis/plugin-session-manager');
    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    expect(hub.notices[0].content).toContain(`general-1(${id})没有开这一轮`);
  });

  it.each([
    '停用之前叫停的',
    '没叫停的',
  ])('停用期间停下的一轮，%s：再启用之后，叫停过的不说，没叫停的写明没看到怎样结束', async when => {
    const { hub, create } = await setup();
    const id = await create();
    await hub.deliveryTurn('aborted', {
      during: async () => {
        if (when === '停用之前叫停的') await hub.host.events.use.emit('session:stopping', ROOM, [id]);
        await hub.app.plugins.disable('@aalis/plugin-subagent');
      },
    });
    await hub.app.plugins.enable('@aalis/plugin-subagent');
    await hub.tick();
    if (when === '停用之前叫停的') expect(hub.notices).toEqual([]);
    else {
      expect(hub.notices).toHaveLength(1);
      expect(hub.notices[0].content).toContain(`general-1(${id})这一轮怎样结束的没看到`);
    }
  });

  it('自己被停下了的，攒着的一组里有做完的：整组照常交，停下的也写在里面', async () => {
    const { hub, create } = await setup();
    const child = await create();
    const ids: string[] = [];
    await hub.deliveryTurn('aborted', {
      during: async turnId => {
        for (const outcome of ['aborted', 'replied'] as const) {
          const ctx = { ...CTX, sessionId: child, inbound: {}, turnId };
          ids.push((await hub.call('subagent_create', { task: '<任务>' }, ctx)).id);
          await hub.deliveryTurn(outcome);
        }
      },
    });
    const toChild = () => hub.notices.filter(notice => notice.sessionId === child);
    await vi.waitFor(() => expect(toChild()).toHaveLength(1));
    expect(toChild()[0].hostNotice?.id).toBe(ids.join(','));
  });

  it('不在会话的一轮里派的：结果不交回', async () => {
    const { hub } = await setup();
    await hub.call('subagent_create', { task: '<任务>' }, CTX);
    await hub.deliveryTurn('replied');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(hub.notices).toEqual([]);
  });

  it('子代理里不是送达开的一轮（后台任务的结束通知开的）：结果同样交给父会话，身份随那一轮', async () => {
    const { hub, create } = await setup();
    const id = await create();
    await hub.deliveryTurn('replied');
    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    const origin: FromTurn = {
      platform: 'webui',
      userId: 'console',
      people: [{ platform: 'webui', userId: 'console' }],
    };
    await hub.turn(id, 'replied', {
      reply: '<后台做完了>',
      message: { source: 'bg:bg_1', fromTurn: origin, people: [{ platform: 'webui', userId: 'console' }] },
    });
    await vi.waitFor(() => expect(hub.notices).toHaveLength(2));
    expect(hub.notices[1].content).toContain('<后台做完了>');
    expect(hub.notices[1].fromTurn).toMatchObject({
      people: [{ platform: 'webui', userId: 'console' }],
      source: 'bg:bg_1',
      fromTurn: origin,
    });
  });

  it('根会话自己的一轮不交给谁', async () => {
    const { hub } = await setup();
    await hub.turn(ROOM, 'replied');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(hub.notices).toEqual([]);
  });

  it('回复了的一轮以回复为结果收口为 completed', async () => {
    const { hub, create } = await setup();
    const id = await create();
    await hub.deliveryTurn('replied', { reply: ' <结果> ' });
    expect(hub.sm.getSession(id)).toMatchObject({ status: 'completed', result: '<结果>' });
  });

  it('别的结局与只有空白的回复不收口', async () => {
    const { hub, create } = await setup();
    for (const [outcome, options] of [
      ['error', { error: '<原因>' }],
      ['aborted', {}],
      ['silent', {}],
      ['replied', { reply: '  ' }],
    ] as const) {
      const id = await create();
      await hub.deliveryTurn(outcome, options);
      expect(hub.sm.getSession(id)?.result, outcome).toBeUndefined();
    }
  });

  it('真的 agent：子代理这一轮回复发出之后，别的插件的 agent:turn:after 中间件出错，交给父会话的仍是回复', async () => {
    const { hub, wait } = await setup({ withoutAgent: true });
    Object.assign(hub.host.services.use.get(tools)!, { getDefinitions: () => [] });
    Object.assign(hub.mem, { saveMessage: async () => {} });
    const model = new StepModel(() => ({ content: '<回复>' }));
    for (const plugin of [stepModelPlugin(model), archivePlugin, agentPlugin]) await hub.app.plugins.register(plugin);
    hub.app.bind({ hooks }).hooks.use.middleware('agent:turn:after', async (_data, next) => {
      await next();
      throw new Error('<收尾出错>');
    });
    const child = await hub.sm.createChildSession(ROOM, { name: '<子代理>' });
    const runtime = hub.app.bind({ agent }).agent.use;
    await runtime.handleMessage({ sessionId: child.id, platform: 'webui', userId: 'console', content: '<继续>' });

    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    expect(hub.notices[0].content).toContain(`(${child.id})这一轮回复了：\n<回复>`);
    expect((await wait({ ids: [child.id], timeout_seconds: 0 })).subagents[0]).toMatchObject({
      status: 'completed',
      result: '<回复>',
    });
  });

  it('子代理在父会话收到结果之前已删：通知照样写它的名字', async () => {
    const { hub, create, parentTurn } = await setup();
    let id = '';
    await parentTurn(async turnId => {
      id = await create(turnId);
      await hub.deliveryTurn();
      await hub.sm.deleteSession(id);
    });
    expect(hub.notices[0].content).toContain(`general-1(${id})`);
    expect(toSource(hub.notices[0].hostNotice?.text)).toContain('general-1');
  });

  it('派出去之后改了名：通知按现在的名字写', async () => {
    const { hub, create, parentTurn } = await setup();
    await parentTurn(async turnId => {
      const id = await create(turnId);
      await hub.deliveryTurn();
      await hub.sm.updateSession(id, { name: '<新名字>' });
    });
    expect(hub.notices[0].content).toContain('<新名字>');
    expect(hub.notices[0].content).not.toContain('general-1');
  });

  it('派它的会话已删：结果不通知', async () => {
    const { hub } = await setup();
    const parent = await hub.sm.createSession({ name: '<父会话>' });
    const ctx = { sessionId: parent.id, platform: 'webui', userId: 'console', inbound: {}, turnId: 'tp' };
    expect((await hub.call('subagent_create', { task: '<任务>' }, ctx)).id).toBeDefined();
    const { settle } = await hub.pending();
    await hub.sm.deleteSession(parent.id);
    settle(async () => {});
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(hub.notices).toEqual([]);
  });
});

describe('送达只认它开的那一轮', () => {
  /** 派一个子代理、它的任务那一轮做完，再从父会话的一轮里给它传话、等结果；返回子代理与这次传话 */
  async function sendTo(hub: Awaited<ReturnType<typeof setup>>['hub'], create: () => Promise<string>) {
    const id = await create();
    await hub.deliveryTurn('replied');
    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    const sending = hub.call(
      'session_send',
      { to: id, message: '<追问>', wait: true },
      { ...CTX, inbound: {}, turnId: 'tq' },
    );
    return { id, sending, delivery: await hub.pending() };
  }

  it('送达落定之前它的异步上下文里先后跑了几轮：别的会话的不认，只认送达的会话里它开的第一轮，之后一轮的结果交给父会话', async () => {
    const { hub, create, wait } = await setup();
    const { id, sending, delivery } = await sendTo(hub, create);
    delivery.settle(async () => {
      await hub.turn(ROOM, 'replied', { reply: '<别的会话的回复>' });
      await hub.turn(id, 'replied', { reply: '<追问那一轮的回复>' });
      await hub.turn(id, 'replied', { reply: '<之后一轮的回复>', message: { source: 'bg:bg_1' } });
    });
    expect(await sending).toEqual({ to: id, outcome: 'replied', reply: '<追问那一轮的回复>' });
    await vi.waitFor(() => expect(hub.notices).toHaveLength(2));
    expect(hub.notices[1].content).toContain('<之后一轮的回复>');
    expect((await wait({ ids: [id], timeout_seconds: 0 })).subagents[0]).toMatchObject({ result: '<之后一轮的回复>' });
  });

  it('送达没开轮就落定：之后它的异步上下文里开的一轮不算它的，结果交给父会话', async () => {
    const { hub, create } = await setup();
    const { id, sending, delivery } = await sendTo(hub, create);
    const later = deferred();
    let turned: Promise<unknown> | undefined;
    delivery.settle(async () => {
      turned = later.promise.then(() =>
        hub.turn(id, 'replied', { reply: '<之后一轮的回复>', message: { source: 'bg:bg_1' } }),
      );
    });
    expect(await sending).toEqual({ to: id, outcome: 'none', reply: '' });
    later.resolve();
    await turned;
    await vi.waitFor(() => expect(hub.notices).toHaveLength(2));
    expect(hub.notices[1].content).toContain('<之后一轮的回复>');
  });
});

describe('subagent_wait', () => {
  it('等到这一轮结束随即返回：回复了与没回复的 completed，被停下的 stopped，被打断的 interrupted 与出错的 error 带原因', async () => {
    const { hub, create, wait } = await setup();
    const cases = [
      { outcome: 'replied', expected: { status: 'completed', result: '<结果>' }, all: true },
      { outcome: 'silent', expected: { status: 'completed' }, all: true },
      { outcome: 'aborted', expected: { status: 'stopped' }, all: false },
      { outcome: 'interrupted', error: '<断网>', expected: { status: 'interrupted', reason: '<断网>' }, all: false },
      { outcome: 'error', error: '<原因>', expected: { status: 'error', reason: '<原因>' }, all: false },
    ] as const;
    for (const { outcome, expected, all, ...rest } of cases) {
      const id = await create();
      const waiting = wait({ ids: [id] });
      await hub.deliveryTurn(outcome, 'error' in rest ? { error: rest.error } : {});
      const waited = await within(waiting);
      expect(waited, outcome).toMatchObject({
        allCompleted: all,
        timedOut: false,
        subagents: [{ id, name: expect.any(String), type: 'general', task: '<任务>', ...expected }],
      });
      if (outcome === 'aborted') expect(waited).not.toHaveProperty('subagents.0.reason');
    }
  });

  it('子代理里不是送达开的一轮：等它的 subagent_wait 在那一轮结束时返回，按那一轮的结局报（不等会话管理收口）', async () => {
    const { hub, create, wait } = await setup();
    const id = await create();
    await hub.deliveryTurn('replied');
    for (const [outcome, expected] of [
      ['error', { status: 'error', reason: '<后台出错>' }],
      ['aborted', { status: 'stopped' }],
    ] as const) {
      let waited: unknown;
      await hub.turn(id, outcome, {
        error: outcome === 'error' ? '<后台出错>' : undefined,
        message: { source: 'bg:bg_1' },
        during: async () => {
          void wait({ ids: [id] }).then(result => (waited = result));
        },
      });
      await vi.waitFor(() => expect(waited).toBeDefined());
      expect(waited, outcome).toMatchObject({ allCompleted: false, timedOut: false, subagents: [{ id, ...expected }] });
    }
  });

  it('这一轮在 agent:turn:before 被别的插件拦下：报没开这一轮的 none，与通知一致，不沿用上一轮的结果', async () => {
    const { hub, create, wait } = await setup();
    const blocked = new Set<string>();
    await blockTurns(hub.app, session => blocked.has(session));
    const id = await create();
    await hub.deliveryTurn('replied');
    blocked.add(id);
    expect(await hub.turn(id, 'replied', { message: { source: 'bg:bg_1' } }), '这一轮应被拦下').toBe(false);
    expect((await wait({ ids: [id], timeout_seconds: 0 })).subagents[0]).toMatchObject({
      status: 'none',
      result: null,
    });
    blocked.clear();
    await hub.call('session_send', { to: id, message: '<追问>' }, { ...CTX, inbound: {}, turnId: 'tp' });
    await hub.deliveryTurn('replied');
    blocked.add(id);
    await hub.call('session_send', { to: id, message: '<再问>' }, { ...CTX, inbound: {}, turnId: 'tp' });
    expect(await hub.deliveryTurn('replied'), '这一轮应被拦下').toBe(false);
    expect((await wait({ ids: [id], timeout_seconds: 0 })).subagents[0]).toMatchObject({
      status: 'none',
      result: null,
    });
    await vi.waitFor(() => expect(hub.notices.at(-1)?.content).toContain('没有开这一轮'));
  });

  it.each(
    (['aborted', 'interrupted'] as const).flatMap(outcome =>
      ['人直接说的', '送达'].flatMap(by => [false, true].map(reload => [outcome, by, reload] as const)),
    ),
  )('上一轮以 %s 结束，之后%s一句在开轮时被拦下（之前本插件重载过：%s）：等待与列会话仍报上一轮的，再重载也是', async (outcome, by, reload) => {
    const { hub, create, wait } = await setup();
    const id = await create();
    await hub.deliveryTurn(outcome);
    if (reload) await hub.app.plugins.reload('@aalis/plugin-subagent');
    await blockTurns(hub.app, session => session === id);
    if (by === '送达')
      await hub.call('session_send', { to: id, message: '<追问>' }, { ...CTX, inbound: {}, turnId: 'tp' });
    expect(await (by === '送达' ? hub.deliveryTurn() : hub.turn(id)), '这一轮应被拦下').toBe(false);
    const reported = outcome === 'aborted' ? 'stopped' : outcome;
    for (const again of [false, true]) {
      if (again) await hub.app.plugins.reload('@aalis/plugin-subagent');
      expect((await wait({ ids: [id], timeout_seconds: 0 })).subagents[0].status).toBe(reported);
      const { sessions } = await hub.call('session_list', {}, CTX);
      expect(sessions.find((each: { id: string }) => each.id === id).last).toBe(reported);
    }
  });

  it('用完预算停下的，改大预算（本插件重载）之后后台任务的结束通知不开轮：仍报 stopped', async () => {
    const { hub, create, wait } = await setup({ config: { maxTokens: 10 } });
    const id = await create();
    await hub.deliveryTurn('aborted', { during: () => hub.usage(id, 10) });
    await vi.waitFor(() => expect(hub.sm.getSession(id)?.metadata?.subagent).toMatchObject({ exhausted: true }));
    await hub.app.plugins.reload('@aalis/plugin-subagent');
    expect(await hub.turn(id, 'replied', { message: { source: 'bg:bg_1' } }), '这一轮不该开').toBe(false);
    expect((await wait({ ids: [id], timeout_seconds: 0 })).subagents[0].status).toBe('stopped');
  });

  it('出错但没有原因：不带 reason，不拿上一轮的结果充当原因', async () => {
    const { hub, create, wait } = await setup();
    const id = await create();
    await hub.deliveryTurn('replied');
    await hub.call('session_send', { to: id, message: '<追问>' }, { ...CTX, inbound: {}, turnId: 'tp' });
    await hub.deliveryTurn('error');
    const waited = await wait({ ids: [id] });
    expect(waited.subagents[0]).toMatchObject({ status: 'error' });
    expect(waited.subagents[0]).not.toHaveProperty('reason');
  });

  it('等待超时只看实际任务，未开轮的 active 子会话不算忙，后列的空闲会话也不抵消超时', async () => {
    const { hub, wait, create } = await setup();
    const child = await hub.sm.createChildSession(ROOM);
    expect(await wait({ ids: [child.id], timeout_seconds: 0 })).toMatchObject({
      timedOut: false,
      subagents: [{ status: 'active' }],
    });
    const id = await create();
    expect((await wait({ ids: [id, child.id], timeout_seconds: 0 })).timedOut).toBe(true);
    await hub.deliveryTurn();
  });

  it('timeout_seconds 为 0 不等：回此刻的状态，在跑的报 active 与 timedOut', async () => {
    const { create, wait } = await setup();
    const id = await create();
    expect(await within(wait({ ids: [id], timeout_seconds: 0 }))).toMatchObject({
      allCompleted: false,
      timedOut: true,
      subagents: [{ id, status: 'active' }],
    });
  });

  it('等满时还在跑的报超时', async () => {
    const { create, wait } = await setup();
    const id = await create();
    expect(await wait({ ids: [id], timeout_seconds: 0.05 })).toMatchObject({
      timedOut: true,
      subagents: [{ id, status: 'active' }],
    });
  });

  it('配置的等待上限写成负数：按缺省的上限等，不把合法的调用报成参数错', async () => {
    const { hub, create, wait } = await setup({ config: { maxWaitMs: -1 } });
    const id = await create();
    const waiting = wait({ ids: [id] });
    expect(await within(waiting, 50)).toBe('pending');
    await hub.deliveryTurn('replied', { reply: '<结果>' });
    expect(await waiting).toMatchObject({ timedOut: false, subagents: [{ id, result: '<结果>' }] });
  });

  it('调用已中止：回错误，不等；等着时中止的随即回', async () => {
    const { create, wait } = await setup();
    const id = await create();
    expect(await within(wait({ ids: [id] }, { signal: AbortSignal.abort() }))).toEqual({
      error: '调用已中止，不再等',
    });
    const controller = new AbortController();
    const waiting = wait({ ids: [id] }, { signal: controller.signal });
    controller.abort();
    expect(await within(waiting)).toEqual({ error: '调用已中止，不再等' });
  });

  it('等待中子代理被删：随即返回，按不存在回，不算超时', async () => {
    const { hub, create, wait } = await setup();
    const id = await create();
    const waiting = wait({ ids: [id], timeout_seconds: 1 });
    await hub.sm.deleteSession(id);
    expect(await within(waiting)).toEqual({
      allCompleted: false,
      timedOut: false,
      subagents: [{ id, error: NOT_FOUND }],
    });
  });

  it('只认直接子代理：别的会话还在跑的子代理不等、按不存在回；孙代理、根会话与不存在的同一句', async () => {
    const { hub, create } = await setup();
    const mine = await create();
    const grandchild = await hub.sm.createChildSession(mine, { name: '<孙代理>' });
    const other = await hub.sm.createSession({ name: '<别的会话>' });
    const othersChild = await hub.call('subagent_create', { task: '<别的任务>' }, { sessionId: other.id });
    await hub.deliveryTurn('replied', { reply: '<我的结果>' });

    const raw = await within(
      hub.raw('subagent_wait', { ids: [othersChild.id, grandchild.id, other.id, '<不存在>', mine] }, CTX),
    );
    expect(raw).not.toContain('<别的任务>');
    expect(JSON.parse(raw as string)).toEqual({
      allCompleted: false,
      timedOut: false,
      subagents: [
        { id: othersChild.id, error: NOT_FOUND },
        { id: grandchild.id, error: NOT_FOUND },
        { id: other.id, error: NOT_FOUND },
        { id: '<不存在>', error: NOT_FOUND },
        expect.objectContaining({ id: mine, status: 'completed', result: '<我的结果>' }),
      ],
    });
  });

  it('缺少 ids：回写法', async () => {
    const { wait } = await setup();
    expect((await wait({ ids: [] })).error).toContain('缺少 ids');
  });
});
