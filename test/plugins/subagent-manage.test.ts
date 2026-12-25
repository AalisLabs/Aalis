import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type BackgroundTask, backgroundTasks, tools } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import archivePlugin from '../../packages/plugin-message-archive/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { fieldsPlugin, SCHEMA, startSettings } from '../fixtures/session-settings.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { type SubagentHubOptions, startSubagentHub } from '../fixtures/subagent.js';
import { type RequestDraft, toolRequest } from '../fixtures/tool-call.js';
import { holdStep } from '../helpers/hold-step.js';

// ════════════════════════════════════════════════════════════
// 按 id 管子代理的四个工具（subagent_wait 见结果的用例）只认调用所在会话的直接子代理：孙代理、别的会话的子代理、根会话与不存在的
// id 回同一句「子代理不存在」，不执行。subagent_set_setting 改直接子代理这个会话自己那一层的一项，写法与门槛同 /session.set（会话
// 设置管理面的 setAs），按这一轮的人判；回执取原文。subagent_stop 连同它下面各级在跑的回合、排着的输入与后台任务一起停，会话留着，
// 停下的结果不再通知。subagent_delete 连同它下面各级一起删。
// ════════════════════════════════════════════════════════════

const OWNER = { platform: 'onebot', userId: '99999' };
const L1 = { platform: 'onebot', userId: '30002' };
const ROOM = 'onebot:10000:group:20001';
const MINE = 'session-mine';
const NOT_FOUND = '子代理不存在';

/** 内存里的存储，由一个插件提供 */
const storagePlugin = () =>
  definePlugin({
    name: 'zz-files',
    uses: { provide },
    apply: ({ provide }) => void provide.use(storage, memoryStorage(new Map())),
  });

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

describe('只认直接子代理', () => {
  async function setup() {
    const hub = await startSubagentHub({ rooms: { [ROOM]: '群' } });
    apps.push(hub.app);
    const { sm } = hub;
    const mine = (await hub.call('subagent_create', { task: '<任务>' }, { sessionId: ROOM })).id as string;
    const grandchild = await sm.createChildSession(mine, { name: '<孙代理>' });
    const other = await sm.createSession({ name: '<别的会话>' });
    const othersChild = await sm.createChildSession(other.id, { name: '<别的子代理>' });
    const call = (tool: string, args: Record<string, unknown>) =>
      hub.raw(tool, args, { sessionId: ROOM, platform: 'onebot', userId: OWNER.userId });
    return { hub, mine, grandchild, other, othersChild, call };
  }

  it('改设置、停下与删除对孙代理、别的会话的子代理、根会话与不存在的 id 回同一句，不带会话 id，不执行', async () => {
    const { hub, mine, grandchild, other, othersChild, call } = await setup();
    const argsOf: Record<string, (id: string) => Record<string, unknown>> = {
      subagent_set_setting: id => ({ id, key: 'persona', value: '<人设>' }),
      subagent_stop: id => ({ id }),
      subagent_delete: id => ({ id }),
    };
    for (const [tool, args] of Object.entries(argsOf)) {
      /** 回复里调用方自己给的 id 换成占位符，其余逐字比较 */
      const reply = async (id: string) => (await call(tool, args(id))).replaceAll(id, '<id>');
      const missing = await reply('<不存在的 id>');
      expect(missing, tool).toContain(NOT_FOUND);
      for (const id of [grandchild.id, other.id, othersChild.id]) expect(await reply(id), tool).toBe(missing);
      expect(missing, tool).not.toContain(ROOM);
    }
    expect(hub.sm.getSession(othersChild.id)).toBeDefined();
    expect(hub.sm.getSession(grandchild.id)).toBeDefined();
    expect(hub.fieldsOf.agent().get(grandchild.id).persona).toBe('default');
    expect(hub.aborted).toEqual([]);

    expect(JSON.parse(await call('subagent_delete', { id: mine }))).toEqual({
      id: mine,
      name: 'general-1',
      deleted: true,
    });
    expect(hub.sm.getSession(mine)).toBeUndefined();
    expect(hub.sm.getSession(grandchild.id)).toBeUndefined();
  });
});

describe('subagent_stop', () => {
  const CTX = { sessionId: ROOM, platform: 'onebot', userId: OWNER.userId, inbound: {} };

  async function setup(opts: SubagentHubOptions = {}) {
    const hub = await startSubagentHub({ rooms: { [ROOM]: '群' }, ...opts });
    apps.push(hub.app);
    const create = async (sessionId = ROOM, turnId = 'tp') =>
      (await hub.call('subagent_create', { task: '<任务>' }, { ...CTX, sessionId, turnId })).id as string;
    /** 最早那条送达开一轮，跑到 agent 被叫停它为止，按被停下收尾 */
    const untilStopped = (during?: () => Promise<unknown>) =>
      hub.deliveryTurn('aborted', {
        during: async () => {
          const id = hub.delivered.at(-1)?.message.sessionId;
          await during?.();
          await vi.waitFor(() => expect(hub.aborted.map(each => each.sessionId)).toContain(id));
        },
      });
    const stop = (id: string) => hub.call('subagent_stop', { id }, CTX);
    return { hub, create, untilStopped, stop };
  }

  it('停下在跑的一轮、放掉排着的输入，等它停下再回；会话留着，停下的结果不再通知，之前攒着的结果照常通知', async () => {
    const { hub, create, untilStopped, stop } = await setup();
    let id = '';
    await hub.turn(ROOM, 'replied', {
      during: async turnId => {
        id = await create(ROOM, turnId);
        await hub.deliveryTurn('replied', { reply: '<先前的结果>' });
        await hub.call('session_send', { to: id, message: '<追问>' }, { ...CTX, turnId });
        // 等它停下的那一会儿里，另一个子代理交回了结果
        const turn = untilStopped(async () => {
          await create(ROOM, turnId);
          await hub.deliveryTurn('replied', { reply: '<另一个的结果>' });
        });
        await hub.tick();
        expect(await stop(id)).toEqual({ id, name: 'general-1', status: 'stopped', message: '已停止' });
        await turn;
      },
    });
    expect(hub.aborted).toEqual([{ sessionId: id, options: expect.objectContaining({ queued: true }) }]);
    expect(hub.sm.getSession(id)).toBeDefined();
    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    expect(hub.notices[0].content).toContain('<先前的结果>');
    expect(hub.notices[0].content).toContain('<另一个的结果>');
    expect(hub.notices[0].content).not.toContain('被停下了');
  });

  it('连同它再派出的各级与它们在跑的后台任务一起停；别的会话的不动，被停下的中间一级不因下一级停下再开一轮', async () => {
    const tasks = new Map<string, BackgroundTask>();
    const stopped: string[] = [];
    const background = definePlugin({
      name: 'zz-background',
      uses: { provide },
      apply: ({ provide }) => {
        provide.use(backgroundTasks, {
          list: ({ sessionId } = {}) => [...tasks.values()].filter(each => each.sessionId === sessionId),
          output: () => undefined,
          stop: async taskId => {
            stopped.push(taskId);
            tasks.delete(taskId);
            return undefined;
          },
          moveToBackground: () => 0,
        });
      },
    });
    const { hub, create, stop } = await setup({ plugins: [background] });
    const child = await create();
    const task = (id: string, sessionId: string, status: BackgroundTask['status'] = 'running') =>
      tasks.set(id, {
        id,
        sessionId,
        kind: 'tool-call',
        label: '<命令>',
        call: { tool: '<命令>', args: {}, turnId: '<回合>', callId: '<调用>' },
        status,
        startedAt: 0,
      });
    let grandchild = '';
    const childTurn = hub.deliveryTurn('aborted', {
      during: async () => {
        grandchild = await create(child, 'tc');
        task('bg_child', child);
        task('bg_grandchild', grandchild);
        task('bg_done', grandchild, 'completed');
        task('bg_room', ROOM);
        await vi.waitFor(() => expect(hub.aborted.map(each => each.sessionId)).toContain(child));
      },
    });
    await vi.waitFor(() => expect(tasks.size).toBe(4));
    const grandchildTurn = hub.deliveryTurn('aborted', {
      during: () => vi.waitFor(() => expect(hub.aborted.map(each => each.sessionId)).toContain(grandchild)),
    });
    await hub.tick();
    expect(await stop(child)).toMatchObject({ id: child, status: 'stopped' });
    await Promise.all([childTurn, grandchildTurn]);
    expect(hub.aborted.map(each => each.sessionId)).toEqual([child, grandchild]);
    expect(stopped).toEqual(['bg_child', 'bg_grandchild']);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(hub.notices.filter(notice => notice.sessionId === child)).toEqual([]);
    // 回合都停了，只剩后台任务在跑的：照样是停下了东西
    task('bg_child', child);
    task('bg_grandchild', grandchild);
    stopped.length = 0;
    expect(await stop(child)).toMatchObject({ status: 'stopped', message: '已停止' });
    expect(stopped).toEqual(['bg_child', 'bg_grandchild']);
  });

  it('被停下的子代理订的空闲通知一起撤掉，别的订阅照常', async () => {
    const { hub, create, stop } = await setup();
    const [child, sibling] = [await create(), await create()];
    await hub.deliveryTurn('replied');
    const subscribe = (sessionId: string) =>
      hub.call('session_notify_idle', { to: sibling }, { ...CTX, sessionId, turnId: 'tc' });
    // 两个订阅都等 sibling 这一轮结束：结束之后 agent 随即报空闲
    await hub.deliveryTurn('replied', {
      during: async () => {
        for (const subscriber of [child, ROOM]) {
          expect(await subscribe(subscriber)).toEqual({ subscribed: true });
        }
        await stop(child);
      },
    });
    const idleNotices = () => hub.notices.filter(notice => notice.source === 'subagent:idle');
    await vi.waitFor(() => expect(idleNotices()).not.toEqual([]));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(idleNotices().map(notice => notice.sessionId)).toEqual([ROOM]);
  });

  it('没有在跑的：照实回它最近一轮怎么结束的，agent 不在也一样', async () => {
    for (const withoutAgent of [false, true]) {
      const { hub, create, stop } = await setup({ withoutAgent });
      const id = await create();
      await hub.deliveryTurn('replied');
      expect(await stop(id)).toEqual({ id, name: 'general-1', status: 'completed', message: '没有在跑的' });
    }
  });

  it('3 秒内停不下来时回还没停下，随后被叫停的回合不再通知', async () => {
    const { hub, create, stop } = await setup();
    let id = '';
    await hub.turn(ROOM, 'replied', {
      during: async turnId => {
        id = await create(ROOM, turnId);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
          const reply = stop(id);
          await vi.advanceTimersByTimeAsync(3000);
          expect(await reply).toMatchObject({ id, status: 'active', message: expect.stringContaining('还没停下') });
        } finally {
          vi.useRealTimers();
        }
        await hub.deliveryTurn('aborted');
      },
    });
    await hub.tick();
    expect(hub.notices).toHaveLength(0);
  });

  /** 装真的 agent，子代理的开轮卡在别的插件的钩子里：release 撤掉这个钩子，opening 放行卡着的那一轮，pass 说放行之后跑不跑 */
  async function held(pass: boolean) {
    const { hub, stop } = await setup({ withoutAgent: true });
    const model = new StepModel(() => ({ content: '<回复>' }));
    Object.assign(hub.host.services.use.get(tools)!, { getDefinitions: () => [] });
    Object.assign(hub.mem, { saveMessage: async () => {} });
    for (const plugin of [stepModelPlugin(model), archivePlugin, agentPlugin]) await hub.app.plugins.register(plugin);
    const runtime = hub.host.services.use.get(agent)!;
    const child = await hub.sm.createChildSession(ROOM, { name: '<子代理>' });
    const say = () =>
      runtime.handleMessage({ sessionId: child.id, platform: 'webui', userId: 'console', content: '<继续>' });
    const opening = holdStep();
    const release = hub.app.bind({ hooks }).hooks.use.middleware('agent:turn:before', async (_, next) => {
      await opening.wait();
      if (pass) await next();
    });
    return { hub, stop, model, runtime, child, say, opening, release };
  }

  it('子代理刚开的一轮还卡在别的插件的开轮钩子里：同样停得下，等它停下再回，停下的结果不通知；之后的一轮照常通知', async () => {
    const { hub, stop, model, runtime, child, say, opening, release } = await held(true);
    const turn = say();
    await opening.entered;
    let answered = false;
    const stopping = stop(child.id).finally(() => {
      answered = true;
    });
    await hub.tick();
    expect(answered).toBe(false);
    // 叫停之后又来的一条排着，另开一轮；那一轮被别人停下的照常通知
    const calling = model.hold(1);
    const next = say();
    release();
    opening.release();
    await turn;
    await calling.entered;
    expect([model.requests.length, hub.notices.length]).toEqual([1, 0]);
    runtime.abort(child.id);
    await next;
    expect(await stopping).toMatchObject({ message: '已停止' });
    expect(hub.notices).toHaveLength(1);
  });

  it('叫停时卡在开轮钩子里的一轮被那个插件拦下了：下一轮被别人停下时照常通知', async () => {
    const { hub, stop, model, runtime, child, say, opening, release } = await held(false);
    const turn = say();
    await opening.entered;
    const stopping = stop(child.id);
    opening.release();
    await Promise.all([turn, stopping]);
    release();
    const calling = model.hold(1);
    const next = say();
    await calling.entered;
    runtime.abort(child.id);
    await next;
    expect(hub.notices).toHaveLength(1);
  });

  it('agent 停下了、它的一轮还在收尾：等它收完，回已停止', async () => {
    const { hub, stop } = await setup({ withoutAgent: true });
    const { id } = await hub.sm.createChildSession(ROOM, { name: '<子代理>' });
    let reply: Promise<unknown> | undefined;
    await hub.turn(id, 'interrupted', {
      during: async () => {
        reply = stop(id);
      },
    });
    expect(await reply).toMatchObject({ message: '已停止' });
  });
});

describe('subagent_set_setting 的处理器', () => {
  async function setup({ withAuthority = true, withoutSettings = false } = {}) {
    const hub = await startSubagentHub({
      doc: { owners: [OWNER] },
      rooms: { [ROOM]: '群' },
      plugins: withAuthority ? [storagePlugin(), authorityPlugin] : [],
      withoutSettings,
    });
    apps.push(hub.app);
    if (withAuthority) (hub.app.bind({ authority }).authority.use as AuthorityManager).setUserLevel(L1, 1);
    const child = withoutSettings
      ? await hub.sm.createChildSession(ROOM, { name: '<子代理>' })
      : hub.sm.getSession((await hub.call('subagent_create', { task: '<任务>' }, { sessionId: ROOM })).id);
    if (!child) throw new Error('没建成子代理');
    const set = (args: Record<string, unknown>, who = OWNER) =>
      hub.raw('subagent_set_setting', { id: child.id, ...args }, { sessionId: ROOM, ...who, people: [who] });
    return { hub, child, set };
  }

  it('按发起的人判项的门槛：owner 能写，1 级的人写不了门槛高的项；回执是原文，下一轮读到写下的值', async () => {
    const { hub, child, set } = await setup();
    const denied = await set({ key: 'groups', value: 'system' }, L1);
    expect(denied).not.toContain('已改');
    expect(hub.fieldsOf.agent().get(child.id).groups).toEqual([]);

    const done = await set({ key: 'groups', value: 'system, web' });
    expect(done).toContain('已改');
    expect(() => JSON.parse(done)).toThrow();
    expect(hub.fieldsOf.agent().get(child.id).groups).toEqual(['system', 'web']);

    expect(await set({ key: 'persona', value: '<人设>' }, L1)).toContain('已改');
    expect(hub.fieldsOf.agent().get(child.id).persona).toBe('<人设>');
  });

  it('项写错时回执列出这个人在子会话里能改的项', async () => {
    const { set } = await setup();
    const out = await set({ key: '<没有这一项>', value: 'x' }, L1);
    expect(out).toContain('persona');
    expect(out).not.toContain('groups');
  });

  it('子代理 id 或项名全是空白时回错误', async () => {
    const { set } = await setup();
    for (const args of [{ id: ' ', key: 'persona' }, { key: ' ' }])
      expect(JSON.parse(await set({ ...args, value: 'x' })).error).toBe('缺少子代理 id 或项名');
  });

  it('权限服务不在：拒绝', async () => {
    const { hub, child, set } = await setup({ withAuthority: false });
    expect(await set({ key: 'persona', value: '<人设>' })).toContain('要装上权限插件');
    expect(hub.fieldsOf.agent().get(child.id).persona).toBe('default');
  });

  it('会话设置不在：回错误', async () => {
    const { set } = await setup({ withoutSettings: true });
    expect(await set({ key: 'persona', value: '<人设>' })).toContain(
      '没有会话设置服务，改不了子代理的设置，请启用 @aalis/plugin-session-settings',
    );
  });
});

describe('subagent_set_setting 经工具注册表与权限守卫', () => {
  async function setup(doc: Record<string, unknown> = {}) {
    const agentFields = fieldsPlugin('zz-agent', SCHEMA);
    const started = await startSettings({
      doc: { owners: [OWNER], ...doc },
      rooms: { [ROOM]: '群' },
      first: [storagePlugin()],
      plugins: [toolsPlugin, authorityPlugin, cronEnginePlugin, subagent],
      fields: [agentFields.definition],
    });
    apps.push(started.app);
    const host = started.app.bind({ tools, authority });
    (host.authority.use as AuthorityManager).setUserLevel(L1, 1);
    await started.sm.ensureSession(MINE, { name: '<我的>' });
    const mineChild = await started.sm.createChildSession(MINE, { name: '<子代理>' });
    const roomChild = await started.sm.createChildSession(ROOM, { name: '<子代理>' });
    const run = async (ctx: RequestDraft, child: string) =>
      (
        await host.tools.use.execute(
          'subagent_set_setting',
          { id: child, key: 'persona', value: '<人设>' },
          toolRequest({ selection: { groups: ['subagent'], switches: {} }, ...ctx }),
        )
      ).content;
    const persona = (child: string) => agentFields.reader().get(child).persona;
    const description = () =>
      host.tools.use
        .getDefinitions({ selection: { groups: ['subagent'], switches: {} } })
        .find(({ function: { name } }) => name === 'subagent_set_setting')?.function.description;
    return { mineChild, roomChild, run, persona, description };
  }

  const OFF = { authorityOverrides: { 'tool:subagent_set_setting': { confirm: false } } };

  it('owner 在自己会话里发起：要审批（这里没有审批服务，被拒、不写）', async () => {
    const { mineChild, run, persona } = await setup();
    const out = await run({ sessionId: MINE, platform: 'onebot', userId: OWNER.userId, inbound: {} }, mineChild.id);
    expect(out).toContain('要确认；没有审批服务');
    expect(persona(mineChild.id)).toBe('default');
  });

  it('owner 关掉了确认：owner 发起的照常写，不弹；交给模型的说明不写要谁确认（门槛可以改），写什么时候生效', async () => {
    const { mineChild, run, persona, description } = await setup(OFF);
    expect(description()).toContain('从下一次用到它时生效');
    expect(description()).not.toContain('确认');
    const out = await run({ sessionId: MINE, platform: 'onebot', userId: OWNER.userId, inbound: {} }, mineChild.id);
    expect(out).toContain('已改');
    expect(persona(mineChild.id)).toBe('<人设>');
  });

  it('群友发起的回合：关掉了确认也被拒（只有 owner）', async () => {
    const { roomChild, run, persona } = await setup(OFF);
    const out = await run({ sessionId: ROOM, ...L1, inbound: {} }, roomChild.id);
    expect(out).toContain('只限 owner');
    expect(persona(roomChild.id)).toBe('default');
  });

  it('没有人的一轮（空名单）被等级挡下', async () => {
    const { roomChild, run, persona } = await setup(OFF);
    const out = await run({ sessionId: ROOM, platform: 'onebot', inbound: {} }, roomChild.id);
    expect(out).toContain('权限不足');
    expect(persona(roomChild.id)).toBe('default');
  });
});
