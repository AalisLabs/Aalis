import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import { traceOf } from '../fixtures/session-settings.js';
import { type SubagentHubOptions, startSubagentHub } from '../fixtures/subagent.js';

// ════════════════════════════════════════════════════════════
// subagent_create 按次序判，前一步不过就回错误、不建：会话设置与网关在、类型存在、要指定模型时 agent 在；调用所在会话的层数小于
// maxDepth；同一棵会话树里忙的子代理加在建的少于 maxConcurrent；名字在同一父会话下没被占用（不给时起「<类型>-<序号>」）。建子会话时
// 写下父会话此刻的设置（只适用于房间的项与只能设到场所的项不写），任务名写在 name 与 title 上；写设置失败、建的途中网关下线时删掉
// 刚建的子会话。任务经网关送达：带来源、proactive，正文写明从哪个会话来，不带发言者。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
const WINDOW = 'onebot:group:20001';
const CTX = { sessionId: ROOM, platform: 'onebot', userId: '30001' };
const SM = sessionManagerPlugin.name;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(opts: SubagentHubOptions = {}) {
  const hub = await startSubagentHub({ rooms: { [ROOM]: '群' }, ...opts });
  apps.push(hub.app);
  const create = (args: Record<string, unknown> = {}, ctx: { sessionId: string } = CTX) =>
    hub.call('subagent_create', { task: '<任务>', ...args }, { ...CTX, ...ctx });
  const children = () => hub.sm.listSessions().filter(s => s.parentId !== undefined);
  return { hub, create, children };
}

describe('建子会话与送出任务', () => {
  it('子会话带着父会话此刻的设置出生，名字写在 name 与 title 上，记录上记类型；任务送达时设置已在', async () => {
    const { hub, create } = await setup();
    await hub.admin.update({ sessionId: ROOM }, { plugin: 'zz-agent', key: 'persona', value: '<父会话的人设>' });
    const created = await create({ name: ' <助手> ', type: ' general ' });
    expect(created).toEqual({ id: expect.any(String), name: '<助手>', type: 'general', status: 'active' });

    const child = hub.sm.getSession(created.id);
    expect(child).toMatchObject({ parentId: ROOM, name: '<助手>', title: '<助手>', inputContext: '<任务>' });
    expect(Object.keys(child?.metadata ?? {}).sort()).toEqual(['session-settings', 'subagent']);
    expect(hub.delivered).toEqual([
      {
        message: {
          content: `来自 群（${ROOM}）：<任务>`,
          sessionId: created.id,
          platform: 'onebot',
          source: 'subagent:task',
          oneWay: true,
          triggerType: 'proactive',
          people: [{ platform: 'onebot', userId: '30001' }],
        },
        settings: expect.objectContaining({ persona: '<父会话的人设>' }),
      },
    ]);
  });

  it('只适用于房间与只能设到场所的项不写；读范围写下父会话此刻的值（一项不勾），之后父会话放宽了子会话不变', async () => {
    const { hub, create } = await setup();
    for (const [key, value] of Object.entries({ language: ['zh-CN'], roomNote: '<群备注>' })) {
      await hub.admin.update({ layer: { scope: 'place', key: WINDOW } }, { plugin: 'zz-agent', key, value });
    }
    await hub.admin.update({ sessionId: ROOM }, { plugin: SM, key: 'readScope', value: [] });
    const { id } = await create();
    expect(hub.fieldsOf.agent().get(id)).toMatchObject({ language: ['en'], roomNote: '' });
    const scopeOf = (sessionId: string) => traceOf(hub.admin, SM, sessionId).values.readScope;
    expect(scopeOf(id)).toEqual([]);
    await hub.admin.update({ sessionId: ROOM }, { plugin: SM, key: 'readScope', value: null });
    expect(scopeOf(ROOM)).toEqual(['*']);
    expect(scopeOf(id)).toEqual([]);
  });

  it('会话管理不在：子代理与会话间传话的工具都回没有会话管理服务，写明要启用的插件', async () => {
    const { hub } = await setup();
    await hub.app.plugins.disable(SM);
    const calls: [string, Record<string, unknown>][] = [
      ['subagent_create', { task: '<任务>' }],
      ['subagent_wait', { ids: ['x'] }],
      ['subagent_set_setting', { id: 'x', key: 'persona', value: '<人设>' }],
      ['subagent_stop', { id: 'x' }],
      ['subagent_delete', { id: 'x' }],
      ['session_list', {}],
      ['session_send', { to: 'x', message: '<话>' }],
      ['session_notify_idle', { to: 'x' }],
    ];
    for (const [name, args] of calls) {
      expect(await hub.call(name, args, CTX), name).toEqual({
        error: '没有会话管理服务，请启用 @aalis/plugin-session-manager',
      });
    }
  });

  it('会话设置不在：回错误、不建', async () => {
    const { hub, create, children } = await setup({ withoutSettings: true });
    expect((await create()).error).toMatch(/^没有会话设置服务，.+请启用 @aalis\/plugin-session-settings$/);
    expect(children()).toEqual([]);
    expect(hub.delivered).toEqual([]);
  });

  it('网关不在：回错误、不建', async () => {
    const { hub, create, children } = await setup({ withoutGateway: true });
    expect((await create()).error).toMatch(/^没有消息网关，.+请启用 @aalis\/plugin-gateway$/);
    expect(children()).toEqual([]);
    expect(hub.delivered).toEqual([]);
  });

  it('建子会话期间网关下线：回错误、删掉刚建的子会话、不送', async () => {
    const { hub, create, children } = await setup();
    hub.host.events.use.on('session:created', async () => {
      await hub.app.plugins.disable('zz-gateway');
    });
    expect((await create()).error).toContain('网关');
    expect(children()).toEqual([]);
    expect(hub.delivered).toEqual([]);
  });

  it('要指定模型而 agent 不在：回错误、不建；不指定时照常建', async () => {
    const { hub, create, children } = await setup({ withoutAgent: true });
    await hub.admin.update(
      { sessionId: ROOM },
      { plugin: subagent.name, key: 'model', value: { provider: 'p-cheap', model: 'm' } },
    );
    expect((await create()).error).toMatch(/^没有 agent 服务，.+请启用 @aalis\/plugin-agent$/);
    expect(children()).toEqual([]);
    await hub.admin.update({ sessionId: ROOM }, { plugin: subagent.name, key: 'model', value: null });
    expect((await create()).id).toEqual(expect.any(String));
  });

  it('指定模型抛错：删掉刚建的子会话、回错误、不送', async () => {
    const { hub, create, children } = await setup({ assignFails: true });
    await hub.admin.update(
      { sessionId: ROOM },
      { plugin: subagent.name, key: 'model', value: { provider: 'p-cheap', model: 'm' } },
    );
    expect((await create()).error).toBe('给子代理写设置失败：<写不进>');
    expect(children()).toEqual([]);
    expect(hub.delivered).toEqual([]);
  });

  it('派发或删除失败时保留服务抛出的文字，未完成的操作不改变子会话列表', async () => {
    const { hub, create, children } = await setup();
    const sm = hub.host.services.use.get(sessionManager)!;
    vi.spyOn(sm, 'createChildSession').mockRejectedValueOnce('建档失败');
    expect(await create()).toEqual({ error: '派子代理失败：建档失败' });
    expect(children()).toEqual([]);
    const { id } = await create();
    vi.spyOn(sm, 'deleteSession').mockRejectedValueOnce('清理失败');
    expect(await hub.call('subagent_delete', { id }, CTX)).toEqual({ error: '删除失败: 清理失败' });
    expect(children()).toMatchObject([{ id }]);
  });

  it('缺少任务、类型不存在：回错误、不建', async () => {
    const { create, children } = await setup();
    expect((await create({ task: ' ' })).error).toBe('缺少任务');
    expect((await create({ type: '<没有>' })).error).toBe('没有类型 <没有>，可用的类型：general');
    expect(children()).toEqual([]);
  });
});

describe('层数', () => {
  it('层数小于 maxDepth 的会话能派：默认 3，2 层的能派，3 层的回错误', async () => {
    const { hub, create } = await setup();
    const one = await hub.sm.createChildSession(ROOM, { name: '<一层>' });
    const two = await hub.sm.createChildSession(one.id, { name: '<两层>' });
    const three = await hub.sm.createChildSession(two.id, { name: '<三层>' });
    expect((await create({}, { sessionId: two.id })).id).toEqual(expect.any(String));
    expect((await create({}, { sessionId: three.id })).error).toBe('子代理最多 3 层，这里不能再派：请直接完成当前任务');
    expect(hub.sm.getSession(three.id)?.children).toEqual([]);
  });

  it('maxDepth 为 1：根会话能派，1 层的不能', async () => {
    const { hub, create } = await setup({ config: { maxDepth: 1 } });
    const { id } = await create();
    expect(hub.sm.getSession(id)?.parentId).toBe(ROOM);
    expect((await create({}, { sessionId: id })).error).toContain('最多 1 层');
  });
});

describe('名字', () => {
  it('不给名字时起「<类型>-<序号>」，序号取这个父会话下没用过的最小的；给了已有的回错误；别的父会话下各自起', async () => {
    const { hub, create } = await setup({ config: { maxConcurrent: 0 } });
    expect((await create()).name).toBe('general-1');
    expect((await create({ name: 'general-3' })).name).toBe('general-3');
    expect((await create({ name: '  ', type: '  ' })).name).toBe('general-2');
    expect((await create()).name).toBe('general-4');
    expect((await create({ name: 'general-1' })).error).toBe('这里已有叫 general-1 的子代理，换一个名字');
    const other = await hub.sm.createSession({ name: '<别的会话>' });
    expect((await create({}, { sessionId: other.id })).name).toBe('general-1');
  });
});

describe('并发', () => {
  it('树里忙的子代理达到 maxConcurrent 时回错误；有一个交回之后又能派', async () => {
    const { hub, create } = await setup({ config: { maxConcurrent: 2 } });
    expect((await create()).id).toEqual(expect.any(String));
    expect((await create()).id).toEqual(expect.any(String));
    expect((await create()).error).toBe('同时在跑的子代理已有 2 个，等前面的交回再派');
    await hub.deliveryTurn('replied');
    expect((await create()).id).toEqual(expect.any(String));
  });

  it('各级子代理都算进同一棵树：1 层的子代理在忙时，它派的孙代理占不到名额', async () => {
    const { create } = await setup({ config: { maxConcurrent: 1 } });
    const { id } = await create();
    expect((await create({}, { sessionId: id })).error).toContain('同时在跑的子代理已有 1 个');
  });

  it('同一轮里并行派的几个不一起越过上限', async () => {
    const { create, children } = await setup({ config: { maxConcurrent: 1 } });
    const results = await Promise.all([create(), create()]);
    expect(results.filter(result => result.id)).toHaveLength(1);
    expect(results.filter(result => result.error)).toHaveLength(1);
    expect(children()).toHaveLength(1);
  });

  it('maxConcurrent 为 0 不限', async () => {
    const { create, children } = await setup({ config: { maxConcurrent: 0 } });
    for (let i = 0; i < 5; i++) await create();
    expect(children()).toHaveLength(5);
  });
});

describe('配置', () => {
  it('子代理模型是按会话字段（owner 会话与房间，1 级可改）；几个上限是普通配置', () => {
    const schema = subagent.configSchema as unknown as Record<string, Record<string, unknown>>;
    expect(schema.model).toMatchObject({
      type: 'llm-ref',
      session: { appliesTo: ['owner', 'room'], prominence: 'advanced', minLevel: 1 },
    });
    expect(schema.model).not.toHaveProperty('default');
    expect(schema.idleDeleteHours).toMatchObject({ type: 'number', min: 0, default: 24 });
    expect(schema.maxWaitMs).toMatchObject({ type: 'number', default: 300000 });
    expect(schema.maxDepth).toMatchObject({ default: 3, min: 1, integer: true });
    expect(schema.maxConcurrent).toMatchObject({ default: 4, min: 0, integer: true });
    expect(schema.maxTokens).toMatchObject({ default: 0, min: 0, integer: true });
    expect(schema.maxHops).toMatchObject({ default: 16, min: 1, integer: true });
    for (const key of ['idleDeleteHours', 'maxWaitMs', 'maxDepth', 'maxConcurrent', 'maxTokens', 'maxHops']) {
      expect(schema[key], key).not.toHaveProperty('session');
    }
  });
});
