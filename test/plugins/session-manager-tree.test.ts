import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { isUnfiled, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { createSessions } from '../../packages/plugin-session-server/src/sessions.js';
import { textOf, toSource } from '../../packages/schema-i18n/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { hanging } from '../fixtures/clearing.js';
import { renderIn } from '../fixtures/host-language.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { deferred } from '../helpers/deferred.js';
import { holdStep } from '../helpers/hold-step.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 会话树：删除会话先从表里摘掉并发 session:deleted，再清它的数据（监听方在事件里还看得到数据没清）；开始删除的同一步换这个
// 会话的代号，删过的 id 之后再建档也不换回去；某个子会话的删除抛错不拦住余下的子会话与这个会话自己的发事件、清数据、给上一级
// 发 session:updated，全部做完再交出抛错，几处时摊平合成一个，各处带会话 id 记一条告警。删的是开始时认出的会话记录：途中被单独
// 删掉、又按同一个 id 建回来的会话不删。会话的消息历史被清空（memory:clear 没指定类型或类型含 context，且消息历史那一行清成功）
// 时它的子会话一并删除：范围为 session 删这个会话的，为 all 删全部子会话，结果里加一行「已删除 N 个子会话」，某个子会话的删除
// 抛错同样不拦住其余的；只清别的类型、消息历史没清成、删除会话自己触发的清理都不删。清成了还记下清完的时刻，往历史里写旧消息的
// 一方经 betweenClears 与清空错开。场所记录带插件的 metadata，经 updatePlace
// 合并式改；listPlaces 默认工作区在前。建会话时 metadata 里的 title、inputContext 不当成同名字段。读会话表时理顺成环或对不上的
// 父子关系。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

type Clear = HookContextMap['memory:clear'];

/**
 * 读表读进来的会话记录，没有 idGenerated：删掉之后不算删过，能按同一个 id 建回（id 由会话管理给的会话删掉之后不再按 id 建档）
 */
const stored = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  children: [],
  status: 'waiting',
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

async function setup(
  places: Record<string, Record<string, unknown>> = {},
  sessions: Record<string, Record<string, unknown>> = {},
) {
  const warns: string[] = [];
  const logHub = new LogHub();
  logHub.onEntry(entry => void (entry.level === 'warn' && warns.push(entry.message)));
  const app = new App({ logger: new DefaultLogger('app', 'warn', logHub) });
  apps.push(app);
  await registerHubs(app);
  const order: string[] = [];
  const mem = fakeMemory(sessions, places);
  mem.clearSession = async () => void order.push('clear');
  const host = app.bind({ provide, events, hooks, sessionManager });
  host.provide.use(memory, mem as never);
  await app.plugins.register(sessionManagerPlugin);
  const sm = host.sessionManager.use;
  /** 像 /clear 那样跑一次 memory:clear：默认动作写下消息历史那一行（type 为 context），成败由 ok 定 */
  const clear = async (data: Omit<Clear, 'results'>, ok = true) => {
    const run: Clear = { ...data, results: [] };
    await host.hooks.use.run('memory:clear', run, async () => {
      run.results.push({ source: 'memory', type: 'context', success: ok, message: '<消息历史>' });
    });
    return run.results;
  };
  return { app, host, sm, mem, order, clear, warns };
}

describe('在途操作期间切换记忆后端', () => {
  const place = { key: 'workspace:demo', kind: 'workspace', root: '/demo', createdAt: 1, updatedAt: 1 };

  it('取消登记只删开始时的工作区、各棵会话树和历史，同名的新记录与历史保留', async () => {
    const rows = {
      p: stored('p', { workspace: 'demo', children: ['a', 'b'] }),
      a: stored('a', { parentId: 'p' }),
      b: stored('b', { parentId: 'p', idGenerated: true }),
      q: stored('q', { workspace: 'demo' }),
    };
    const { app, sm, host, mem } = await setup({ [place.key]: place }, rows);
    const next = fakeMemory(rows, { [place.key]: place });
    const history = new Set(Object.keys(rows));
    const fresh = new Set(history);
    mem.clearSession = async id => void history.delete(id);
    next.clearSession = async id => void fresh.delete(id);
    const hold = hanging('session:deleted');
    await hold.install(app);
    const deleting = sm.removeWorkspace('demo');
    await hold.entered;
    host.provide.use(memory, next as never, { priority: 10, entryId: 'next' });
    await pluginsSettled(app);
    expect(sm.placeOf('q').key).toBe(place.key);
    expect(sm.addWorkspace('/demo').existed).toBe(true);
    const inbound = sm.recordInbound({ sessionId: 'p', platform: 'test', content: '甲' });
    const accepted = await Promise.race([inbound, macrotask()]);
    hold.release();
    await deleting;
    expect(accepted, '新表的入站不用等另一张表的删除').toBe(true);
    expect(sm.placeOf('q').key).toBe(place.key);
    await sm.ensureSession('new');
    await app.stop();
    expect([...fresh]).toEqual(Object.keys(rows));
    expect(history.size).toBe(0);
    expect(mem.meta.size).toBe(0);
    expect(mem.places.has(place.key)).toBe(false);
    expect(await mem.listMetadata('sessions-retired')).toEqual([{ key: 'b', data: {} }]);
    expect((await mem.listMetadata('sessions-deletions')).map(row => row.key).sort()).toEqual(Object.keys(rows).sort());
    expect(await next.listMetadata('sessions-deletions')).toEqual([]);
    expect([...next.meta.keys()]).toEqual([...Object.keys(rows), 'new']);
    expect(next.places.has(place.key)).toBe(true);
  });

  it('换表时的快照先于后续删除落盘，快照里的子会话不会被写回来', async () => {
    const rows = { p: stored('p'), a: stored('a', { parentId: 'p' }), b: stored('b', { parentId: 'p' }) };
    const { app, host, mem, sm } = await setup({}, rows);
    const next = fakeMemory(rows);
    const reading = deferred();
    const read = deferred();
    const list = next.listMetadata;
    next.listMetadata = async ns => {
      reading.resolve();
      await read.promise;
      return list(ns);
    };
    host.provide.use(memory, next as never, { priority: 10, entryId: 'next' });
    await reading.promise;
    const writing = deferred();
    const written = deferred();
    const commit = mem.commitMetadata;
    mem.commitMetadata = async ops => {
      mem.commitMetadata = commit;
      writing.resolve();
      await written.promise;
      await commit(ops);
    };
    host.events.use.on('session:deleted', async id => {
      if (id === 'a') {
        read.resolve();
        await writing.promise;
      }
    });
    const deleting = sm.deleteSession('p');
    await writing.promise;
    await macrotask();
    written.resolve();
    await deleting;
    await pluginsSettled(app);
    expect([...mem.meta.keys()]).toEqual([]);
    expect([...next.meta.keys()]).toEqual(['p', 'a', 'b']);
  });

  it('清历史连带删除子会话时换表，开始时的父记录落盘不再指向已删除的子会话', async () => {
    const rows = {
      p: stored('p', { children: ['a', 'b'] }),
      a: stored('a', { parentId: 'p' }),
      b: stored('b', { parentId: 'p' }),
    };
    const { app, host, mem, clear } = await setup({}, rows);
    const next = fakeMemory(rows);
    const updates: string[] = [];
    host.events.use.on('session:updated', session => void updates.push(session.id));
    host.events.use.on('session:deleted', async id => {
      if (id !== 'a') return;
      host.provide.use(memory, next as never, { priority: 10, entryId: 'next' });
      await pluginsSettled(app);
    });
    await clear({ scope: 'session', sessionId: 'p' });
    expect([...mem.meta.keys()]).toEqual(['p']);
    expect(mem.meta.get('p')?.children).toEqual([]);
    expect(next.meta.get('p')?.children).toEqual(['a', 'b']);
    expect(updates).toEqual([]);
  });

  it('回合只属于开始时的会话表，换表后不影响同名会话的状态与最近回复', async () => {
    const { app, sm, host } = await setup({}, { p: stored('p') });
    const turn = {
      sessionId: 'p',
      turnId: 'first',
      inputs: [{ message: { platform: 'test', sessionId: 'p', content: '甲' } }],
    };
    await host.hooks.use.run('agent:turn:before', turn, async () => {
      host.provide.use(memory, fakeMemory({ q: stored('q') }) as never, { priority: 10, entryId: 'next' });
      await pluginsSettled(app);
      expect((await sm.ensureSession('p')).status).toBe('waiting');
      await host.hooks.use.run('agent:turn:after', { ...turn, outcome: 'replied', reply: '乙' });
    });
    expect(sm.getSession('q')).toBeDefined();
    expect(sm.getSession('p')?.lastTurn).toBeUndefined();
    expect(sm.getSession('p')?.lastReplyAt).toBeUndefined();
  });
});

describe('会话记录被删除或替换', () => {
  it.each(['创建', '删除'])('子会话%s通知期间父会话被摘掉，原父会话不再发更新', async action => {
    const { host, sm } = await setup();
    const parent = await sm.ensureSession('parent');
    const hold = holdStep();
    const updates: string[] = [];
    let operation: Promise<unknown>;
    if (action === '创建') {
      host.events.use.on('session:created', child => (child.parentId === parent.id ? hold.wait() : undefined));
      operation = sm.createChildSession(parent.id);
    } else {
      const child = await sm.createChildSession(parent.id);
      host.events.use.on('session:deleted', id => (id === child.id ? hold.wait() : undefined));
      operation = sm.deleteSession(child.id);
    }
    await hold.entered;
    const record = (id: string, event: string) => {
      if (id === parent.id) updates.push(event);
    };
    host.events.use.on('session:deleted', id => record(id, 'deleted'));
    host.events.use.on('session:updated', session => record(session.id, 'updated'));
    const deleting = sm.deleteSession(parent.id);
    expect(sm.getSession(parent.id)).toBeUndefined();
    if (action === '删除') hold.release(); // 父会话等在删的子会话清完
    await deleting;
    if (action === '创建') {
      await sm.ensureSession(parent.id);
      hold.release();
    }
    await operation;
    expect(updates).toEqual(['deleted']);
  });

  it('父记录仍在时，创建和删除子会话都通知父会话当前的子列表', async () => {
    const { host, sm } = await setup();
    const parent = await sm.createSession();
    const lists: string[][] = [];
    host.events.use.on('session:updated', session => {
      if (session.id === parent.id) lists.push([...session.children]);
    });
    const child = await sm.createSession({ parentId: parent.id });
    await sm.deleteSession(child.id);
    expect(lists).toEqual([[child.id], []]);
  });

  it('直接创建子会话时父会话必须在表里，拒绝后不留记录', async () => {
    const { app, sm, mem } = await setup();
    const { id } = await sm.createSession();
    await sm.deleteSession(id);
    for (const parentId of [id, 'missing', '']) {
      await expect(sm.createSession({ parentId })).rejects.toThrow('父会话不存在');
    }
    expect(sm.listSessions()).toEqual([]);
    await app.stop();
    expect([...mem.meta.keys()]).toEqual([]);
  });

  it.each(['interrupted', 'replied'] as const)('同一编号重新建档，上一轮以 %s 结束不影响新记录', async outcome => {
    const { host, sm, order } = await setup();
    const sessionId = 'fixed';
    await sm.ensureSession(sessionId);
    const turn = {
      sessionId,
      turnId: 'first',
      inputs: [{ message: { sessionId, platform: 'webui', content: '提问' } }],
    };
    await host.hooks.use.run('agent:turn:before', turn, async () => {
      await sm.deleteSession(sessionId);
      await sm.ensureSession(sessionId, { name: '新记录' });
      if (outcome === 'replied') {
        await host.hooks.use.run('agent:turn:before', { ...turn, turnId: 'next' });
        expect(sm.getSession(sessionId)?.status).toBe('completed');
      }
      await host.hooks.use.run('agent:turn:after', { ...turn, outcome, reply: '回复', error: '停止' });
    });
    expect(order).toEqual(['clear']);
    const current = sm.getSession(sessionId);
    expect(current?.lastTurn?.outcome).toBe(outcome === 'replied' ? 'silent' : undefined);
    expect(current?.lastReplyAt).toBeUndefined();
    expect(current).toMatchObject({ name: '新记录', status: outcome === 'replied' ? 'completed' : 'waiting' });
  });
});

it('更新会话合并元数据，改标题也通知并更新时间，必需记录不存在时报错', async () => {
  const { host, sm } = await setup({}, { s: stored('s', { metadata: { a: 1 } }) });
  const updates: string[] = [];
  host.events.use.on('session:updated', session => void updates.push(session.id));
  const info = await sm.updateSession('s', { name: '任务', status: 'completed', metadata: { b: 2 } });
  expect(info).toMatchObject({ name: '任务', status: 'completed', metadata: { a: 1, b: 2 } });
  expect(info.updatedAt).toBeGreaterThan(1);
  await sm.updateSessionTitle('s', '标题');
  expect(sm.getSession('s')?.title).toBe('标题');
  expect(updates).toEqual(['s', 's']);
  await expect(sm.updateSession('missing', {})).rejects.toThrow('会话不存在：missing');
  await expect(sm.updateSessionTitle('missing', '标题')).rejects.toThrow('会话不存在：missing');
  await expect(sm.completeSession('missing')).rejects.toThrow('会话不存在：missing');
  await expect(sm.setCurrentDir('missing', '/sample')).rejects.toThrow('会话不存在：missing');
});

it('冷启动只去掉类型不对的元数据、任务指令和结果，更新后不把坏值写回', async () => {
  const valid = { metadata: { x: 1 }, inputContext: '指令', result: '结果' };
  const { app, sm, mem } = await setup(
    {},
    {
      p: stored('p', { metadata: 'bad', inputContext: {}, result: false }),
      q: stored('q', { metadata: [] }),
      r: stored('r', valid),
    },
  );
  expect(sm.getSession('r')).toMatchObject(valid);
  expect(sm.getSession('q')).not.toHaveProperty('metadata');
  const session = sm.getSession('p');
  for (const key of Object.keys(valid)) expect(session).not.toHaveProperty(key);
  await sm.updateSession('p', { metadata: { key: 1 } });
  await app.stop();
  expect(mem.meta.get('p')?.metadata).toEqual({ key: 1 });
});

describe('删除会话', () => {
  it('先发 session:deleted 再清数据：监听里会话已不在表里、数据还没清', async () => {
    const { host, sm, order } = await setup();
    const { id } = await sm.createSession({ name: '<会话>' });
    host.events.use.on('session:deleted', deleted => {
      order.push(`deleted:${deleted}`);
      expect(sm.getSession(deleted)).toBeUndefined();
    });
    await sm.deleteSession(id);
    expect(order).toEqual([`deleted:${id}`, 'clear']);
  });

  it('代号：开始删除的同一步换（带子会话的不等删完子会话），删完同一 id 再建档也不换回去；连带删掉的子会话各自换，别的会话不变', async () => {
    const { sm } = await setup();
    // 按固定 id 建档：删掉之后能按同一个 id 再建档（id 由会话管理给的删掉之后不再建档）
    const parent = await sm.ensureSession('zz-parent', { name: '<父会话>' });
    const child = await sm.createSession({ parentId: parent.id });
    const other = await sm.createSession({ name: '<另一个会话>' });
    const before = new Map([parent, child, other].map(({ id }) => [id, sm.generationOf(id)]));
    const deleting = sm.deleteSession(parent.id);
    expect(sm.generationOf(parent.id), '开始删除的同一步就换了').not.toBe(before.get(parent.id));
    expect(sm.generationOf(child.id), '子会话在开始删它的同一步换').not.toBe(before.get(child.id));
    await deleting;
    expect(sm.generationOf(parent.id), '删完之后不换回去').not.toBe(before.get(parent.id));
    expect(sm.generationOf(other.id), '别的会话不变').toBe(before.get(other.id));
    const deleted = sm.generationOf(parent.id);
    await sm.ensureSession(parent.id);
    expect(sm.generationOf(parent.id), '同一 id 再建档不换').toBe(deleted);
  });

  type Node = 'parent' | 'first' | 'grandchild' | 'second';

  /**
   * 会话树 parent → first → grandchild、parent → second；清数据时 failing 里的会话抛错（errors 与 failing 同序），steps 记下各会话的
   * session:deleted 与清完数据
   */
  async function treeFailing(failing: Node[]) {
    const { host, sm, warns } = await setup();
    const parent = await sm.createSession({ name: '<父会话>' });
    const first = await sm.createSession({ parentId: parent.id });
    const grandchild = await sm.createSession({ parentId: first.id });
    const second = await sm.createSession({ parentId: parent.id });
    const ids = { parent: parent.id, first: first.id, grandchild: grandchild.id, second: second.id };
    const errors = new Map(failing.map(name => [ids[name], new Error(`<${name} 清理出错>`)]));
    const steps: string[] = [];
    host.events.use.on('session:deleted', id => void steps.push(`deleted:${id}`));
    host.hooks.use.middleware('memory:clear', async (data, next) => {
      const error = data.sessionId && errors.get(data.sessionId);
      if (error) throw error;
      await next();
      steps.push(`cleared:${data.sessionId}`);
    });
    return { host, sm, warns, ids, errors: [...errors.values()], steps };
  }

  it('重载等整棵会话树清完，后续子会话也从新实例和存储消失', async () => {
    const { app, host, sm, mem } = await setup();
    const parent = await sm.createSession();
    const first = await sm.createChildSession(parent.id);
    const second = await sm.createChildSession(parent.id);
    const hold = holdStep();
    mem.clearSession = async id => {
      if (id === first.id) await hold.wait();
    };
    const deleting = sm.deleteSession(parent.id);
    await hold.entered;
    const reload = app.plugins.reload(sessionManagerPlugin.name);
    await macrotask();
    hold.release();
    await deleting;
    expect(await reload).toBe(true);
    for (const { id } of [parent, first, second]) {
      expect(host.sessionManager.use.getSession(id)).toBeUndefined();
      expect(mem.meta.has(id)).toBe(false);
    }
  });

  it('消息历史那一行成败都标 context；清理失败时交出存储给的原因，中英两份，会话已经摘掉', async () => {
    const { host, sm, mem } = await setup();
    const rows: Array<[string | undefined, boolean]> = [];
    host.hooks.use.middleware('memory:clear', async (data, next) => {
      await next();
      rows.push(...data.results.map(({ type, success }): [string | undefined, boolean] => [type, success]));
    });
    await sm.deleteSession((await sm.createSession()).id);
    const { id } = await sm.createSession();
    mem.clearSession = async () => {
      throw new Error('存储不可写');
    };
    const error = await sm.deleteSession(id).catch((err: unknown) => err);
    expect(rows).toEqual([
      ['context', true],
      ['context', false],
    ]);
    expect([renderIn(textOf(error), 'zh-CN'), renderIn(textOf(error), 'en')]).toEqual([
      '会话消息历史清空失败：存储不可写',
      'Failed to clear the session’s message history: 存储不可写',
    ]);
    expect(sm.getSession(id)).toBeUndefined();
  });

  it('同一次清理交回失败项后抛错，调用方收到带原文的失败项和抛错', async () => {
    const { sm, host } = await setup();
    const { id } = await sm.createSession();
    const message = { i18n: 'test', key: 'clear', source: '附件清理失败' };
    const error = new Error('中断清理');
    host.hooks.use.middleware('memory:clear', async (data, next) => {
      await next();
      data.results.push({ source: 'session-attachments', type: 'file', success: false, message });
      throw error;
    });
    await expect(sm.deleteSession(id)).rejects.toMatchObject({ errors: [{ text: message }, error] });
    expect(sm.getSession(id)).toBeUndefined();
  });

  it('清理方交回的失败与抛错一并交出，余下会话照样清完', async () => {
    const { host, sm, ids, errors, steps } = await treeFailing(['second']);
    host.hooks.use.middleware('memory:clear', async (data, next) => {
      if (data.sessionId === ids.first) {
        data.results.push({ source: 'session-attachments', type: 'file', success: false, message: '文件清理失败' });
        data.results.push({ source: 'memory', success: false, message: '历史清理失败' });
      }
      await next();
    });
    await expect(sm.deleteSession(ids.parent)).rejects.toMatchObject({
      errors: [new Error('文件清理失败'), new Error('历史清理失败'), errors[0]],
    });
    expect(steps).toContain(`cleared:${ids.first}`);
    expect(steps.at(-1)).toBe(`cleared:${ids.parent}`);
    expect(sm.listSessions()).toEqual([]);
  });

  it('删带子会话的会话时第一个子会话清数据抛错：余下的子会话照样删，这个会话照样发 session:deleted、清数据，全部做完再交出这个抛错', async () => {
    const { sm, ids, errors, steps } = await treeFailing(['first']);
    await expect(sm.deleteSession(ids.parent)).rejects.toBe(errors[0]);
    expect(steps).toEqual([
      `deleted:${ids.grandchild}`,
      `cleared:${ids.grandchild}`,
      `deleted:${ids.first}`,
      `deleted:${ids.second}`,
      `cleared:${ids.second}`,
      `deleted:${ids.parent}`,
      `cleared:${ids.parent}`,
    ]);
    expect(
      Object.values(ids).filter(id => sm.getSession(id)),
      '都已删掉',
    ).toEqual([]);
  });

  it('这个会话自己清数据抛错：照样删完，它的上一级照样收到 session:updated', async () => {
    const { host, sm, ids, errors } = await treeFailing(['first']);
    const updated: Array<[string, string[]]> = [];
    host.events.use.on('session:updated', session => void updated.push([session.id, [...session.children]]));
    await expect(sm.deleteSession(ids.first)).rejects.toBe(errors[0]);
    expect(updated).toEqual([[ids.parent, [ids.second]]]);
  });

  it('删除当中几处抛错（各级子会话与这个会话自己）：照样全部做完，各处带会话 id 记一条告警，抛错摊平合成一个交出', async () => {
    const failing: Node[] = ['grandchild', 'first', 'second', 'parent'];
    const { sm, warns, ids, errors, steps } = await treeFailing(failing);
    const error = await sm.deleteSession(ids.parent).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual(errors);
    expect(steps).toEqual([
      `deleted:${ids.grandchild}`,
      `deleted:${ids.first}`,
      `deleted:${ids.second}`,
      `deleted:${ids.parent}`,
    ]);
    expect(
      Object.values(ids).filter(id => sm.getSession(id)),
      '都已删掉',
    ).toEqual([]);
    expect(warns.map(warn => warn.split('\n')[0])).toEqual(
      failing.map(name => `会话删除出错 [${ids[name]}]: Error: <${name} 清理出错>`),
    );
  });

  it('删一个会话卡在它的第一个子会话时，第二个子会话被单独删掉、又按 id 建回（连同下面新开的子会话）：建回来的留着', async () => {
    const { app, sm } = await setup(
      {},
      {
        'zz-parent': stored('zz-parent', { children: ['zz-first', 'zz-second'] }),
        'zz-first': stored('zz-first', { parentId: 'zz-parent' }),
        'zz-second': stored('zz-second', { parentId: 'zz-parent' }),
      },
    );
    const [parent, first, second] = [{ id: 'zz-parent' }, { id: 'zz-first' }, { id: 'zz-second' }];
    const hold = hanging('memory:clear', first.id);
    await hold.install(app);
    await pluginsSettled(app);

    const deleting = sm.deleteSession(parent.id);
    await hold.entered;
    await sm.deleteSession(second.id);
    const later = await sm.createChildSession(second.id, {});
    hold.release();
    await deleting;
    expect(
      [second.id, later.id].filter(id => !sm.getSession(id)),
      '建回来的与它下面新开的',
    ).toEqual([]);
    expect([parent.id, first.id].filter(id => sm.getSession(id))).toEqual([]);
  });

  it('删一个会话停回合期间（还没开始删子会话），子会话被单独删掉、又按 id 建回：建回来的留着', async () => {
    const { app, host, sm } = await setup(
      {},
      {
        'zz-parent': stored('zz-parent', { children: ['zz-child'] }),
        'zz-child': stored('zz-child', { parentId: 'zz-parent' }),
      },
    );
    const entered = deferred();
    const stopped = deferred();
    let holding = '';
    host.provide.use(agent, {
      // 停回合：清理按住的会话里有 holding 时停在这里，放开之后再跑整条清理
      clearing: async (ids: readonly string[] | undefined, clear: () => Promise<unknown>) => {
        if (ids?.includes(holding)) {
          entered.resolve();
          await stopped.promise;
        }
        await clear();
      },
    } as never);
    await pluginsSettled(app);
    const [parent, child] = [{ id: 'zz-parent' }, { id: 'zz-child' }];
    holding = parent.id;

    const deleting = sm.deleteSession(parent.id);
    await entered.promise;
    await sm.deleteSession(child.id);
    const later = await sm.createChildSession(child.id, {});
    stopped.resolve();
    await deleting;
    expect(
      [child.id, later.id].filter(id => !sm.getSession(id)),
      '建回来的与它下面新开的',
    ).toEqual([]);
    expect(sm.getSession(parent.id)).toBeUndefined();
  });
});

describe('清空连带删除子会话', () => {
  async function tree() {
    const ctx = await setup();
    const parent = await ctx.sm.createSession({ name: '<父会话>' });
    const other = await ctx.sm.createSession({ name: '<另一个会话>' });
    const childA = await ctx.sm.createSession({ parentId: parent.id });
    const grandchild = await ctx.sm.createSession({ parentId: childA.id });
    const childB = await ctx.sm.createSession({ parentId: other.id });
    return { ...ctx, parent, other, childA, grandchild, childB };
  }

  it('清这个会话的消息历史：删掉它的子会话（连同孙会话），结果里加一行；别的会话的子会话不动', async () => {
    const { sm, clear, parent, childA, grandchild, childB } = await tree();
    const results = await clear({ scope: 'session', sessionId: parent.id });
    expect(sm.getSession(childA.id)).toBeUndefined();
    expect(sm.getSession(grandchild.id)).toBeUndefined();
    expect(sm.getSession(childB.id)).toBeDefined();
    expect(sm.getSession(parent.id)?.children).toEqual([]);
    const row = results.find(r => r.source !== 'memory');
    expect(row).toMatchObject({ success: true });
    expect(toSource(row!.message)).toContain('2');
  });

  it('「已删除 N 个子会话」按实际删掉的会话算：删除途中别处建了会话，N 照样对', async () => {
    const { host, sm, clear, parent } = await tree();
    host.events.use.on('session:deleted', async () => {
      await sm.createSession({ name: '<途中建的会话>' });
    });
    const results = await clear({ scope: 'session', sessionId: parent.id });
    const row = results.find(r => r.source !== 'memory');
    expect(row && toSource(row.message)).toContain('2');
  });

  it('连带删的子会话里先删的那个清数据抛错：余下的子会话照样删完，整条清理在最后交出这个抛错', async () => {
    const { host, sm, clear, parent, childA, grandchild } = await tree();
    const childC = await sm.createSession({ parentId: parent.id });
    const error = new Error('<子会话清理出错>');
    host.hooks.use.middleware('memory:clear', async (data, next) => {
      if (data.sessionId === childA.id) throw error;
      await next();
    });
    await expect(clear({ scope: 'session', sessionId: parent.id })).rejects.toBe(error);
    expect([childA, grandchild, childC].filter(({ id }) => sm.getSession(id))).toEqual([]);
    expect(sm.getSession(parent.id)?.children).toEqual([]);
  });

  it('删全部子会话卡在第一个时，第二个被单独删掉、又按 id 建回：建回来的留着，不算进删掉的个数', async () => {
    const { app, sm, clear } = await setup(
      {},
      {
        'zz-parent': stored('zz-parent', { children: ['zz-a', 'zz-c'] }),
        'zz-a': stored('zz-a', { parentId: 'zz-parent', children: ['zz-grandchild'] }),
        'zz-grandchild': stored('zz-grandchild', { parentId: 'zz-a' }),
        'zz-c': stored('zz-c', { parentId: 'zz-parent' }),
      },
    );
    const [parent, childA, grandchild, childC] = ['zz-parent', 'zz-a', 'zz-grandchild', 'zz-c'].map(id => ({ id }));
    const hold = hanging('memory:clear', childA.id);
    await hold.install(app);
    await pluginsSettled(app);

    const clearing = clear({ scope: 'session', sessionId: parent.id });
    await hold.entered;
    await sm.deleteSession(childC.id);
    const later = await sm.createChildSession(childC.id, {});
    hold.release();
    const results = await clearing;
    expect([childC.id, later.id].filter(id => !sm.getSession(id))).toEqual([]);
    expect([childA, grandchild].filter(({ id }) => sm.getSession(id))).toEqual([]);
    const row = results.find(r => r.source !== 'memory');
    expect(row && toSource(row.message)).toBe('已删除 2 个子会话');
    expect(row).not.toHaveProperty('type');
  });

  it('/clear all：删掉全部子会话', async () => {
    const { sm, clear, parent, other, childA, childB } = await tree();
    await clear({ scope: 'all' });
    expect(sm.getSession(childA.id)).toBeUndefined();
    expect(sm.getSession(childB.id)).toBeUndefined();
    expect(sm.getSession(parent.id)).toBeDefined();
    expect(sm.getSession(other.id)).toBeDefined();
  });

  it('没有子会话时不加那一行；只清别的类型、消息历史没清成时不删', async () => {
    const { sm, clear, other, parent, childA } = await tree();
    const lone = await sm.createSession({ name: '<没有子会话>' });
    expect((await clear({ scope: 'session', sessionId: lone.id })).map(r => r.source)).toEqual(['memory']);
    await clear({ scope: 'session', sessionId: parent.id, types: ['image'] });
    expect(sm.getSession(childA.id)).toBeDefined();
    await clear({ scope: 'session', sessionId: parent.id }, false);
    expect(sm.getSession(childA.id)).toBeDefined();
    expect(sm.getSession(other.id)?.children).toHaveLength(1);
  });

  it('删除会话自己触发的那次清理不删别的会话：删掉一个子会话，它的兄弟留着', async () => {
    const { sm, parent, childA } = await tree();
    const sibling = await sm.createSession({ parentId: parent.id });
    await sm.deleteSession(childA.id);
    expect(sm.getSession(sibling.id)).toBeDefined();
    expect(sm.getSession(parent.id)?.children).toEqual([sibling.id]);
  });
});

describe('上次清空消息历史的时刻与两次清空之间的一步', () => {
  /**
   * 像 /clear 那样清会话 id 的消息历史（没给时清全部），清的是别的类型时不经 clearing；清掉（wiped 为假时没清成）之后停住，交回的
   * 函数放开它，整次清完才返回
   */
  async function clearing(
    { host, order }: Awaited<ReturnType<typeof setup>>,
    id?: string,
    { wiped = true, broken = false, types }: { wiped?: boolean; broken?: boolean; types?: string[] } = {},
  ) {
    const held = deferred<void>();
    const run: Clear = { scope: id === undefined ? 'all' : 'session', sessionId: id, types, results: [] };
    const clear = () =>
      host.hooks.use.run('memory:clear', run, async () => {
        order.push('清');
        if (!types) run.results.push({ source: 'memory', type: 'context', success: wiped, message: '<消息历史>' });
        await held.promise;
        if (broken) throw new Error('清理链断了');
      });
    const chain = (types ? clear() : host.sessionManager.use.clearing(id, clear)).catch(() => {});
    await macrotask();
    return async () => {
      held.resolve();
      await chain;
    };
  }
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: 1_000 }));
  afterEach(() => void vi.useRealTimers());

  it('清成了记下清完的时刻，1 秒后随会话落盘、重新激活之后还在；清全部时各会话都记，一次写下', async () => {
    const ctx = await setup({}, { a: stored('a'), b: stored('b') });
    const { sm, mem, app } = ctx;
    const finish = await clearing(ctx, 'a');
    vi.setSystemTime(2_000);
    await finish();
    expect([sm.getSession('a')?.historyClearedAt, sm.getSession('b')?.historyClearedAt]).toEqual([2_000, undefined]);
    await app.plugins.reload(sessionManagerPlugin.name);
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: 3_000 });
    const commits = vi.spyOn(mem, 'commitMetadata');
    await (await clearing(ctx))();
    await vi.advanceTimersByTimeAsync(1_000);
    const [ops] = commits.mock.calls[0];
    expect(
      ops.flatMap(op => (op.op === 'put' && op.namespace === 'sessions' ? [op.data?.historyClearedAt] : [])),
    ).toEqual([3_000, 3_000]);
    await app.plugins.reload(sessionManagerPlugin.name);
    const again = ctx.host.sessionManager.use;
    expect(['a', 'b'].map(id => again.getSession(id)?.historyClearedAt)).toEqual([3_000, 3_000]);
  });

  it.each([
    ['消息历史没清成', { wiped: false }],
    ['只清别的类型', { types: ['image'] }],
  ])('%s：时刻不变，等着的一步照做', async (_what, options) => {
    const { sm, ...ctx } = await setup({}, { a: stored('a', { historyClearedAt: 500 }) });
    const finish = await clearing({ sm, ...ctx }, 'a', options);
    const step = sm.betweenClears('a', async () => sm.getSession('a')?.historyClearedAt);
    await finish();
    expect(await step).toBe(500);
  });

  it('消息历史清掉之后清理链才断：照样记', async () => {
    const ctx = await setup({}, { a: stored('a') });
    await (await clearing(ctx, 'a', { broken: true }))();
    expect(ctx.sm.getSession('a')?.historyClearedAt).toBe(1_000);
  });

  it('正在清这个会话时，betweenClears 等清完再跑，叠着的几次都等；清别的会话的不等', async () => {
    const ctx = await setup({}, { a: stored('a'), b: stored('b') });
    const { sm } = ctx;
    const seen: unknown[] = [];
    const step = (id: string) => sm.betweenClears(id, async () => seen.push([id, sm.getSession(id)?.historyClearedAt]));
    const one = await clearing(ctx, 'a');
    vi.setSystemTime(2_000);
    const other = await clearing(ctx, 'a');
    const waiting = step('a');
    await step('b');
    await one();
    await macrotask();
    expect(seen).toEqual([['b', undefined]]);
    vi.setSystemTime(3_000);
    await other();
    await waiting;
    expect(seen).toEqual([
      ['b', undefined],
      ['a', 3_000],
    ]);
  });

  it('isClearing：正在清的那几个会话为真，betweenClears 这时要等；清空还在等前面的一步时、清完之后为假', async () => {
    const ctx = await setup({}, { a: stored('a'), b: stored('b') });
    const { sm } = ctx;
    const now = () => ['a', 'b'].map(id => sm.isClearing(id));
    const held = deferred<void>();
    const step = sm.betweenClears('a', () => held.promise);
    const starting = clearing(ctx, 'a');
    await macrotask();
    expect(now()).toEqual([false, false]);
    held.resolve();
    await step;
    const one = await starting;
    await macrotask();
    expect(now()).toEqual([true, false]);
    const all = await clearing(ctx);
    expect(now()).toEqual([true, true]);
    await one();
    expect(now()).toEqual([true, true]);
    await all();
    expect(now()).toEqual([false, false]);
  });

  it('历史清掉了、整次清空还没做完（还在停子会话，agent 还按着）：betweenClears 接着等', async () => {
    const { sm, host } = await setup({}, { a: stored('a') });
    const released = deferred<void>();
    const seen: string[] = [];
    const clearing = sm.clearing('a', async () => {
      const run: Clear = { scope: 'session', sessionId: 'a', results: [] };
      await host.hooks.use.run('memory:clear', run, async () => {
        run.results.push({ source: 'memory', type: 'context', success: true, message: '<消息历史>' });
      });
      await released.promise;
      seen.push('放开');
    });
    const step = sm.betweenClears('a', async () => void seen.push('补写'));
    await macrotask();
    expect(sm.getSession('a')?.historyClearedAt).toBe(1_000);
    released.resolve();
    await Promise.all([clearing, step]);
    expect(seen).toEqual(['放开', '补写']);
  });

  it('删会话清它的数据，等在做的一步落定', async () => {
    const { sm, order } = await setup({}, { a: stored('a') });
    const held = deferred<void>();
    const step = sm.betweenClears('a', async () => {
      await held.promise;
      order.push('做完');
    });
    const deleting = sm.deleteSession('a');
    await macrotask();
    held.resolve();
    await Promise.all([step, deleting]);
    expect(order.filter(each => each === '做完' || each === 'clear')).toEqual(['做完', 'clear']);
  });

  it('betweenClears 的一步在跑时开始的清空，等它落定才清（成败都算）；别的会话的不等，不清消息历史的也不等', async () => {
    const ctx = await setup({}, { a: stored('a'), b: stored('b') });
    const { sm, order } = ctx;
    const held = deferred<void>();
    const step = sm.betweenClears('a', async () => {
      await held.promise;
      order.push('做完');
      throw new Error('没做成');
    });
    step.catch(() => {});
    await (await clearing(ctx, 'b'))();
    await (await clearing(ctx, 'a', { types: ['image'] }))();
    const finish = await clearing(ctx);
    expect(order).toEqual(['清', '清']);
    held.resolve();
    await expect(step).rejects.toThrow('没做成');
    await finish();
    expect(order).toEqual(['清', '清', '做完', '清']);
  });

  it('清空在等在做的步时，别的会话新来的照做，清空也等它；清了之后来的等清完', async () => {
    const ctx = await setup({}, { a: stored('a'), b: stored('b'), c: stored('c') });
    const { sm, order } = ctx;
    const step = (id: string) => {
      const held = deferred<void>();
      void sm.betweenClears(id, async () => {
        order.push(`${id} 开始`);
        await held.promise;
        order.push(`${id} 做完`);
      });
      return async () => {
        held.resolve();
        await macrotask();
      };
    };
    const a = step('a');
    const finish = await clearing(ctx);
    const b = step('b');
    await a();
    const c = step('c');
    await b();
    await c();
    const late = sm.betweenClears('b', async () => void order.push('清完才来的'));
    await macrotask();
    const before = ['a 开始', 'b 开始', 'a 做完', 'c 开始', 'b 做完', 'c 做完', '清'];
    expect(order).toEqual(before);
    await finish();
    await late;
    expect(order).toEqual([...before, '清完才来的']);
  });

  it('同一个会话的步一件没做完又来一件：清空照样轮得到，轮到时没有在做的', async () => {
    const { sm } = await setup({}, { a: stored('a') });
    let cleared = false;
    let started = 0;
    let running = 0;
    const another = (): Promise<unknown> =>
      sm.betweenClears('a', async () => {
        running++;
        await macrotask();
        if (!cleared && ++started < 50) void another();
        await macrotask();
        running--;
      });
    void another();
    await sm.clearing('a', async () => {
      cleared = true;
      expect(running).toBe(0);
    });
    expect(started).toBeLessThan(5);
  });

  describe('早就在做的一步（交来的是 Promise）', () => {
    /** 会话 id 早就在做的一步，做完记进 order */
    const already = ({ sm, order }: Awaited<ReturnType<typeof setup>>, id: string) => {
      const held = deferred<void>();
      void sm.betweenClears(
        id,
        held.promise.then(() => void order.push('做完')),
      );
      return held.resolve;
    };

    it.each([
      ['前一次还没清完', false],
      ['前一次清完了', true],
    ])('正在清时交来的不等那次清空，当场算在做的：之后的清空等它，%s也一样', async (_name, ended) => {
      const ctx = await setup({}, { a: stored('a') });
      const one = await clearing(ctx, 'a');
      const end = already(ctx, 'a');
      if (ended) await one();
      const other = clearing(ctx, 'a');
      await macrotask();
      expect(ctx.order).toEqual(['清']);
      end();
      await (await other)();
      expect(ctx.order).toEqual(['清', '做完', '清']);
      await one();
    });

    it('清空已经登记、在等最后一步时才交来：也等它', async () => {
      const ctx = await setup({}, { a: stored('a') });
      const { sm } = ctx;
      const steps = [deferred<void>(), deferred<void>()];
      void sm.betweenClears('a', () => steps[0].promise);
      const finish = clearing(ctx, 'a');
      await macrotask();
      void sm.betweenClears('a', () => steps[1].promise);
      steps[0].resolve();
      await macrotask();
      expect(sm.isClearing('a')).toBe(true);
      const end = already(ctx, 'a');
      steps[1].resolve();
      await macrotask();
      expect(ctx.order).toEqual([]);
      end();
      await (await finish)();
      expect(ctx.order).toEqual(['做完', '清']);
    });

    it('叠着清两次、其间两种步都来：各自清得完，等清空的一步在最后', async () => {
      const ctx = await setup({}, { a: stored('a'), b: stored('b') });
      const { sm, order } = ctx;
      const one = await clearing(ctx, 'a');
      const later = sm.betweenClears('a', async () => void order.push('补写'));
      const end = already(ctx, 'a');
      const all = clearing(ctx);
      await macrotask();
      end();
      const finish = await all;
      await macrotask();
      expect(order).toEqual(['清', '做完', '清']);
      await one();
      await macrotask();
      expect(order).toHaveLength(3);
      await finish();
      await later;
      expect(order).toEqual(['清', '做完', '清', '补写']);
    });

    it('那一步没做成：照样算落定，错交给调用方', async () => {
      const ctx = await setup({}, { a: stored('a') });
      const failing = ctx.sm.betweenClears('a', Promise.reject(new Error('没写成')));
      await expect(failing).rejects.toThrow('没写成');
      await (await clearing(ctx, 'a'))();
      expect(ctx.order).toEqual(['清']);
    });
  });

  it('清空还在等一步时重载：等它清完才停下', async () => {
    const ctx = await setup({}, { a: stored('a') });
    const step = deferred<void>();
    void ctx.sm.betweenClears('a', () => step.promise);
    const finish = await clearing(ctx, 'a');
    let reloaded = false;
    const reloading = Promise.resolve(ctx.app.plugins.reload(sessionManagerPlugin.name)).then(() => (reloaded = true));
    await macrotask();
    step.resolve();
    await macrotask();
    expect([ctx.order, reloaded]).toEqual([['清'], false]);
    await finish();
    await reloading;
  });

  it('清到一半重载：等它清完、记下时刻才停下', async () => {
    const ctx = await setup({}, { a: stored('a') });
    const finish = await clearing(ctx, 'a');
    const reloading = ctx.app.plugins.reload(sessionManagerPlugin.name);
    await macrotask();
    await finish();
    await reloading;
    expect(ctx.host.sessionManager.use.getSession('a')?.historyClearedAt).toBe(1_000);
  });
});

describe('场所记录', () => {
  const place = (key: string, fields: Record<string, unknown> = {}) => ({
    key,
    kind: key.startsWith('workspace:') ? 'workspace' : 'window',
    createdAt: 1,
    updatedAt: 1,
    ...fields,
  });

  it('updatePlace 合并式改 metadata（顶层键整键替换）并落盘；没有这个键的记录抛错', async () => {
    const { sm, mem } = await setup({ 'onebot:group:1': place('onebot:group:1', { metadata: { a: 1, b: { x: 1 } } }) });
    await sm.updatePlace('onebot:group:1', { metadata: { b: { y: 2 } } });
    expect(sm.getPlace('onebot:group:1')?.metadata).toEqual({ a: 1, b: { y: 2 } });
    await expect.poll(() => mem.places.get('onebot:group:1')?.metadata).toEqual({ a: 1, b: { y: 2 } });
    await expect(sm.updatePlace('workspace:<没有>', { metadata: {} })).rejects.toThrow();
  });

  it('listPlaces：默认工作区在前，其余按键排；没有 config 字段的记录照常载入，metadata 不是对象的去掉', async () => {
    const { sm } = await setup({
      'onebot:group:2': place('onebot:group:2'),
      'onebot:group:1': place('onebot:group:1', { metadata: '<不是对象>' }),
    });
    expect(sm.listPlaces().map(p => p.key)).toEqual(['workspace:default', 'onebot:group:1', 'onebot:group:2']);
    expect(sm.getPlace('onebot:group:1')?.metadata).toBeUndefined();
  });
});

describe('会话字段', () => {
  it('建会话时 metadata 里的 title、inputContext 不当成同名字段读', async () => {
    const { sm } = await setup();
    const child = await sm.createSession({ metadata: { title: '<元数据标题>', inputContext: '<元数据指令>' } });
    expect(child.title).toBeUndefined();
    expect(child.inputContext).toBeUndefined();
    const ensured = await sm.ensureSession('zz-ensured', { metadata: { title: '<元数据标题>' } });
    expect(ensured.title).toBeUndefined();
    const named = await sm.createSession({ title: '<标题>', inputContext: '<指令>' });
    expect([named.title, named.inputContext]).toEqual(['<标题>', '<指令>']);
  });

  it('isUnfiled：ensureSession 按 id 建出的空记录为真，有创建来源或出生平台的为假', async () => {
    const { sm } = await setup();
    expect(isUnfiled(await sm.ensureSession('zz-unfiled'))).toBe(true);
    expect(isUnfiled(await sm.createSession({}, { createdFrom: 'webui' }))).toBe(false);
    expect(isUnfiled({ originPlatform: 'onebot' })).toBe(false);
  });
});

describe('读表时理顺父子关系', () => {
  it('只漏列子会话时也补入列表，删除父会话清掉整棵树', async () => {
    const { sm } = await setup({}, { p: stored('p'), c: stored('c', { parentId: 'p' }) });
    expect(sm.getSession('p')?.children).toEqual(['c']);
    await sm.deleteSession('p');
    expect(sm.getSession('c')).toBeUndefined();
  });

  it('只按子记录认父会话，按原次序去重后补齐漏项，独立建档的同名会话不随父删除', async () => {
    const { sm } = await setup(
      {},
      {
        p: stored('p', { children: ['b', 'b', 'other', 'gone', 'a'] }),
        c: stored('c', { parentId: 'p' }),
        a: stored('a', { parentId: 'p' }),
        b: stored('b', { parentId: 'p' }),
        other: stored('other'),
      },
    );
    expect(sm.getSession('p')?.children).toEqual(['b', 'a', 'c']);
    const groups = createSessions({ sm, reach: { present: false } } as never).grouping().workspaces;
    expect(groups[0].sessions).toBe(sm.listSessions().length);
    await sm.ensureSession('gone');
    await sm.deleteSession('p');
    expect(
      sm
        .listSessions()
        .map(s => s.id)
        .sort(),
    ).toEqual(['gone', 'other']);
  });

  it('成环的父会话链上各条去掉父会话、成为根会话；子会话列表去掉父会话不指回它的项；记一条告警点名改过的会话', async () => {
    const { sm, warns } = await setup(
      {},
      {
        'zz-root': stored('zz-root'),
        // 两条互为父会话，zz-c 挂在环上的 zz-a 下面
        'zz-a': stored('zz-a', { parentId: 'zz-b', children: ['zz-b', 'zz-c'] }),
        'zz-b': stored('zz-b', { parentId: 'zz-a', children: ['zz-a'] }),
        'zz-c': stored('zz-c', { parentId: 'zz-a' }),
        // 自己是自己的父会话
        'zz-s': stored('zz-s', { parentId: 'zz-s', children: ['zz-s'] }),
        // 父会话链不成环，子会话列表成环；不存在的子会话项也去掉
        'zz-p': stored('zz-p', { children: ['zz-q', 'zz-gone'] }),
        'zz-q': stored('zz-q', { parentId: 'zz-p', children: ['zz-p'] }),
      },
    );
    const family = (id: string) => {
      const session = sm.getSession(id);
      return { parentId: session?.parentId, children: session?.children, kind: session?.kind };
    };
    expect(family('zz-a')).toEqual({ parentId: undefined, children: ['zz-c'], kind: 'owner' });
    expect(family('zz-b')).toEqual({ parentId: undefined, children: [], kind: 'owner' });
    expect(family('zz-c')).toEqual({ parentId: 'zz-a', children: [], kind: 'task' });
    expect(family('zz-s')).toEqual({ parentId: undefined, children: [], kind: 'owner' });
    expect(family('zz-p')).toEqual({ parentId: undefined, children: ['zz-q'], kind: 'owner' });
    expect(family('zz-q')).toEqual({ parentId: 'zz-p', children: [], kind: 'task' });
    const warned = warns.filter(line => line.includes('父子关系'));
    expect(warned).toHaveLength(1);
    for (const id of ['zz-a', 'zz-b', 'zz-s', 'zz-p', 'zz-q']) expect(warned[0]).toContain(id);
    expect(warned[0]).not.toContain('zz-c');
    expect(warned[0]).not.toContain('zz-root');
  });
});

// 删除会话时别的插件在 session:deleted 里收拾：定义一个只听事件的插件，核它跑在清数据之前（同一套顺序对插件也成立）
it('插件在 session:deleted 里看得到会话的数据还没清', async () => {
  const { app, sm, order } = await setup();
  await app.plugins.register(
    definePlugin({
      name: 'zz-listener',
      uses: { events },
      apply: ({ events }) => {
        events.use.on('session:deleted', () => void order.push('plugin'));
      },
    }),
  );
  const { id } = await sm.createSession({});
  await sm.deleteSession(id);
  expect(order).toEqual(['plugin', 'clear']);
});
