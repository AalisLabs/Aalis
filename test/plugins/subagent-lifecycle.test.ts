import { afterEach, expect, it, vi } from 'vitest';
import { passingReach } from '../fixtures/reach.js';
import { type SubagentHub, type SubagentHubOptions, startSubagentHub } from '../fixtures/subagent.js';

let hub: SubagentHub;
const runs = 'pluginData:/subagent/workflow-runs.json';
const file = 'self:/subagent/workflows/f.yaml';
const wait = { id: 'a', type: 'wait', seconds: 0 };
const agent = { id: 'a', type: 'agent', instruction: '任务' };
const once = { type: 'once', runAt: '2020-01-01T00:00:00Z' };
const yaml = (nodes: unknown[] = [wait], trigger: unknown = { type: 'manual' }, id = 'f') =>
  JSON.stringify({ id, trigger, nodes });
afterEach(async () => {
  vi.useRealTimers();
  await hub.app.stop();
});
async function setup(opts: SubagentHubOptions = {}) {
  hub = await startSubagentHub({ reach: passingReach, ...opts });
  const parent = await hub.sm.createSession({ name: '父' });
  const call = (name: string, args: Record<string, unknown>, sessionId = parent.id, turnId = 'tp') =>
    hub.call(name, args, { sessionId, turnId, inbound: {}, platform: 'webui', userId: 'console' });
  const create = async (turnId?: string) =>
    (await call('subagent_create', { task: '一' }, parent.id, turnId)).id as string;
  const check = async (id: string, turnId?: string) =>
    (await call('subagent_wait', { ids: [id], timeout_seconds: 0 }, parent.id, turnId)).subagents[0];
  const usage = async (sessionId: string, inputTokens: number) => {
    await hub.host.events.use.emit('llm:usage', { provider: 'p', model: 'm', sessionId, inputTokens, outputTokens: 0 });
    await hub.tick();
  };
  const define = async (body: string) =>
    expect(await call('workflow_define', { yaml: body })).toMatchObject({ ok: true });
  const run = () => call('workflow_run', { id: 'f' });
  const history = async () => (await call('workflow_get_runs', { limit: 100 })).runs;
  return { parent, call, create, check, usage, define, run, history };
}

it('等待优先给出本轮回复，插件重载后按会话记录取结果', async () => {
  const s = await setup();
  const id = await s.create();
  await hub.deliveryTurn('replied', { reply: ' 本轮回复 ' });
  await hub.sm.completeSession(id, '会话结果');
  expect((await s.check(id)).result).toBe('本轮回复');
  await hub.app.plugins.reload('@aalis/plugin-subagent');
  expect(await s.check(id)).toMatchObject({ status: 'completed', result: '会话结果' });
});

it.each(['轮中', '轮前'])('插件在第二轮的%s停用，重新启用后说明本轮已结束、正文未取得和查看途径', async when => {
  const s = await setup();
  const id = await s.create();
  vi.useFakeTimers({ toFake: ['Date'] });
  await hub.deliveryTurn('replied', { reply: '第一份' });
  const disable = async () => hub.app.plugins.disable('@aalis/plugin-subagent');
  if (when === '轮前') await disable();
  await hub.turn(id, 'replied', { reply: '第二份', during: when === '轮中' ? disable : undefined });
  expect(hub.sm.getSession(id)).toMatchObject({ lastTurn: { outcome: 'replied' } });
  await hub.app.plugins.enable('@aalis/plugin-subagent');
  await hub.sm.updateSession(id, { name: '继续' });
  expect(await s.check(id)).toMatchObject({
    status: 'completed',
    result: null,
    reason: '这一轮结束了，没取到回复正文。用 session_get_history 看这个子会话的对话记录。',
  });
});

it('同一毫秒启动的编排按启动先后倒序列出，限取一条时取后启动的', async () => {
  const s = await setup();
  await s.define(yaml());
  vi.useFakeTimers({ toFake: ['Date'] });
  const earlier = await s.run();
  vi.setSystemTime(Date.now() + 1);
  const first = await s.run();
  const last = await s.run();
  expect([first.status, last.status]).toEqual(['success', 'success']);
  expect(last.runId).not.toBe(first.runId);
  expect((await s.call('workflow_get_runs', { workflowId: 'f', limit: 1 })).runs).toMatchObject([
    { runId: last.runId },
  ]);
  expect(await s.history()).toMatchObject([{ runId: last.runId }, { runId: first.runId }, { runId: earlier.runId }]);
});

it('静默的第二轮不能把第一轮的回复当作本轮结果', async () => {
  const s = await setup();
  const id = await s.create();
  await hub.deliveryTurn('replied', { reply: '旧结果' });
  expect((await s.call('session_send', { to: id, message: '二' })).sent).toBe(true);
  expect(await s.check(id)).toMatchObject({ status: 'active', result: null });
  await hub.deliveryTurn('silent');
  expect((await s.check(id)).result).toBeNull();
});

it('同一子会话交回两轮时取走第二轮不应吞掉第一轮', async () => {
  const s = await setup();
  await hub.turn(s.parent.id, 'replied', {
    during: async turnId => {
      const id = await s.create(turnId);
      await hub.deliveryTurn('replied', { reply: '第一条' });
      expect((await s.call('session_send', { to: id, message: '二' }, s.parent.id, turnId)).sent).toBe(true);
      await hub.deliveryTurn('replied', { reply: '第二条' });
      expect((await s.check(id, turnId)).result).toBe('第二条');
    },
  });
  await hub.tick();
  expect(hub.notices.map(x => x.content).join('')).toContain('第一条');
});

it('不能在祖先到期时级联销毁忙着接收任务的孙代理', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const s = await setup({ config: { idleDeleteHours: 0 } });
  const child = await hub.sm.createChildSession(s.parent.id, { name: '子' });
  const sub = await hub.sm.createChildSession(child.id, { name: '孙' });
  await hub.turn(child.id, 'replied', {
    during: async turnId => {
      expect((await s.call('session_send', { to: sub.id, message: '任务' }, child.id, turnId)).sent).toBe(true);
    },
  });
  await vi.advanceTimersByTimeAsync(5);
  await hub.tick();
  const exists = !!hub.sm.getSession(sub.id);
  await hub.dropDelivery();
  expect(exists).toBe(true);
  await vi.advanceTimersByTimeAsync(5);
  await hub.tick();
  expect(hub.sm.getSession(child.id)).toBeUndefined();
});

it('删除孙代理后它已用的 token 仍应计入单位预算', async () => {
  const s = await setup({ config: { maxTokens: 100 } });
  const id = await s.create();
  await hub.deliveryTurn();
  const sub = await hub.sm.createChildSession(id, { name: '孙' });
  await hub.turn(sub.id, 'replied', { during: () => s.usage(sub.id, 80) });
  await hub.sm.deleteSession(sub.id);
  await hub.turn(id, 'replied', { during: () => s.usage(id, 30) });
  expect(hub.sm.getSession(id)?.metadata?.subagent).toMatchObject({ exhausted: true });
});

it('用完预算时还在网关等待的送达不能再执行默认动作', async () => {
  const s = await setup({ config: { maxTokens: 10 } });
  const id = await s.create();
  await hub.deliveryTurn('aborted', {
    during: async () => {
      expect((await s.call('session_send', { to: id, message: '排队' })).sent).toBe(true);
      await s.usage(id, 10);
      await s.usage(id, 1);
    },
  });
  expect(hub.sm.getSession(id)?.metadata?.subagent).toMatchObject({ exhausted: true });
  expect(hub.sm.getSession(id)?.metadata?.subagent).not.toHaveProperty('used');
  expect(hub.aborted).toHaveLength(1);
  expect(await hub.deliveryTurn()).toBe(false);
});

it('等待子代理拒绝空白 id、负数和非有限的等待时间', async () => {
  const s = await setup();
  const id = await s.create();
  await hub.deliveryTurn();
  expect((await s.call('subagent_wait', { ids: [id, '  '] })).error).toContain('缺少 ids');
  for (const timeout_seconds of [-1, Infinity])
    expect((await s.call('subagent_wait', { ids: [id], timeout_seconds })).error).toBeDefined();
});

it('传话和空闲通知去掉目标两端空白，拒绝空白目标', async () => {
  const s = await setup();
  const id = await s.create();
  await hub.deliveryTurn();
  expect((await s.call('session_send', { to: '  ', message: '一' })).error).toBe('缺少目标会话');
  expect((await s.call('session_notify_idle', { to: '  ' })).error).toBe('缺少目标会话');
  const to = ` ${id} `;
  expect(await s.call('session_notify_idle', { to })).toEqual({ idle: true });
  expect(await s.call('session_send', { to, message: '二' })).toEqual({ sent: true, to: id });
});

it('节点缺 id、依赖或输出名无效时不保存定义', async () => {
  const s = await setup();
  for (const node of [{ type: 'wait', seconds: 0 }, { ...wait, deps: '' }, { ...wait, out: ' ' }, null]) {
    const out = await s.call('workflow_define', { yaml: yaml([node]) });
    expect({ ok: !!out.ok, file: hub.files.has(file) }).toEqual({ ok: false, file: false });
  }
});

it('定义里同时有无效节点和重复编号时先报节点不合法', async () => {
  const s = await setup();
  for (const invalid of [null, '节点']) {
    const out = await s.call('workflow_define', { yaml: yaml([wait, wait, invalid]) });
    expect(out.error).toContain('定义不合法');
  }
});

it('合规的 constructor 编排应能挂 once 触发器', async () => {
  const s = await setup();
  const out = await s.call('workflow_define', { yaml: yaml([wait], once, 'constructor') });
  expect(hub.files.has('self:/subagent/workflows/constructor.yaml')).toBe(true);
  expect(out).toMatchObject({ ok: true });
});

it('once 账本时间损坏时不得再自动执行', async () => {
  const s = await setup({
    files: { 'workflows/f.yaml': yaml([wait], once) },
    uris: { [runs]: JSON.stringify({ runs: [], onceFired: { f: '坏值' } }) },
  });
  await new Promise(r => setTimeout(r, 35));
  expect(await s.history()).toHaveLength(0);
});

it('并发运行收口后应恢复 maxRuns 上限', async () => {
  const s = await setup({ config: { maxRuns: 10 } });
  await s.define(yaml([{ ...wait, seconds: 0.05 }]));
  const running = Promise.all(Array.from({ length: 11 }, s.run));
  await hub.tick();
  const active = (await s.history()).length;
  await running;
  expect(active).toBe(11);
  expect(await s.history()).toHaveLength(10);
});

it.each([
  ['语法错误', 'nodes: ['],
  ['缺少节点', yaml([])],
  ['标识不合法', yaml([wait], once, '/')],
  ['图不合法', yaml([{ ...wait, deps: ['a'] }], once)],
  ['标识冲突', yaml([wait], once, 'other')],
])('定义文件尚在但%s时不应抹去 once 记录', async (_, broken) => {
  const text = yaml([wait], once);
  const s = await setup({
    files: { 'workflows/f.yaml': text },
    uris: { [runs]: JSON.stringify({ runs: [], onceFired: { f: 123 } }) },
  });
  hub.files.set(file, broken);
  hub.files.set('self:/subagent/workflows/other.yaml', yaml([wait], undefined, 'other'));
  await hub.app.plugins.reload('@aalis/plugin-subagent');
  hub.files.set(file, text);
  await hub.app.plugins.reload('@aalis/plugin-subagent');
  await new Promise(r => setTimeout(r, 35));
  expect(await s.history()).toHaveLength(0);
});

it('删除编排后未结束的运行不能重建孤儿锚会话', async () => {
  const s = await setup();
  await s.define(
    yaml([
      { ...wait, seconds: 0.05 },
      { type: 'tool', tool: 'workflow_list', id: 'b', deps: ['a'] },
    ]),
  );
  const work = s.run();
  await hub.tick();
  expect((await s.call('workflow_remove', { id: 'f' })).ok).toBe(true);
  expect((await work).status).toBe('cancelled');
  expect(hub.executed).toEqual([]);
  expect(hub.sm.listSessions({ parentId: null }).map(row => row.name)).not.toContain('f');
});

it('带连字符的输出名应能按原名插值', async () => {
  const s = await setup();
  await s.define(
    yaml([
      { ...wait, out: '起点-step.1' },
      {
        type: 'tool',
        tool: 'workflow_get_runs',
        id: 'b',
        deps: ['a'],
        args: { workflowId: '{{outputs.起点-step.1}}', inherited: '{{vars.constructor.name}}' },
      },
    ]),
  );
  await s.run();
  expect(hub.executed[0].args.inherited).toBe('');
  expect(hub.executed[0].args.workflowId).toBe('waited 0s');
});

it('等待节点从执行开始就在运行历史里标作运行中', async () => {
  const s = await setup();
  await s.define(yaml([{ ...wait, seconds: 0.05 }]));
  const work = s.run();
  await hub.tick();
  const state = JSON.parse(String(hub.files.get(runs))).runs[0].nodes[0];
  await work;
  expect(state.status).toBe('running');
});

it('并发节点未全部完成时，历史记录各自的开始与结束', async () => {
  const s = await setup();
  await s.define(yaml([agent, { ...wait, id: 'b', seconds: 0.03 }]));
  const work = s.run();
  await hub.tick();
  const state = () => JSON.parse(String(hub.files.get(runs))).runs[0].nodes[1].status;
  const started = state();
  await vi.waitFor(() => expect(state()).toBe('success'));
  await hub.deliveryTurn();
  await work;
  expect(started).toBe('running');
});

it('已经送达的节点在运行历史中应为 running 并带会话 id', async () => {
  const s = await setup();
  await s.define(yaml([agent]));
  const work = s.run();
  await hub.tick();
  const state = JSON.parse(String(hub.files.get(runs))).runs[0].nodes[0];
  await hub.deliveryTurn();
  await work;
  expect(state).toMatchObject({ status: 'running', sessionId: hub.delivered[0].message.sessionId });
});

it('工作流锚会话不应被子会话传话开轮', async () => {
  const s = await setup();
  await s.define(yaml([agent]));
  const work = s.run();
  await hub.deliveryTurn();
  await work;
  const id = hub.delivered[0].message.sessionId;
  const anchor = hub.sm.getSession(id)!.parentId!;
  expect(await hub.turn(anchor)).toBe(false);
  await hub.turn(id, 'replied', {
    during: async turnId => {
      const out = await s.call('session_send', { to: anchor, message: '一' }, id, turnId);
      expect(out.error).toContain('锚会话');
    },
  });
  expect(hub.delivered).toHaveLength(1);
});

it('后续节点开建且前一节点的会话被删除时，运行仍累计两者的预算用量', async () => {
  const s = await setup({ config: { maxTokens: 100 } });
  await s.define(yaml([agent, { ...agent, id: 'b', deps: ['a'] }]));
  const work = s.run();
  await vi.waitFor(() => expect(hub.delivered).toHaveLength(1));
  await s.usage(hub.delivered[0].message.sessionId, 60);
  await hub.deliveryTurn();
  await vi.waitFor(() => expect(hub.delivered).toHaveLength(2));
  await hub.sm.deleteSession(hub.delivered[0].message.sessionId);
  await s.usage(hub.delivered[1].message.sessionId, 40);
  await hub.deliveryTurn('aborted');
  expect((await work).status).toBe('cancelled');
});

it('同层第二个节点等待名额超过 timeoutSeconds 后不应再派发', async () => {
  const s = await setup({ config: { maxConcurrent: 1 } });
  await s.define(yaml([agent, { ...agent, id: 'b', timeoutSeconds: 0.01 }]));
  const work = s.run();
  await new Promise(r => setTimeout(r, 45));
  await hub.deliveryTurn();
  if (hub.delivered.length > 1) await hub.deliveryTurn();
  const out = await work;
  expect(out.nodes[1].error).toContain('等名额');
  expect({ deliveries: hub.delivered.length, status: out.status }).toEqual({ deliveries: 1, status: 'failed' });
});

it('运行或节点的字段无效时只跳过这一条记录', async () => {
  const entry = {
    runId: 'r',
    workflowId: 'f',
    status: 'success',
    nodes: [],
    startedAt: 1,
    vars: {},
    triggerSource: 'manual',
  };
  const s = await setup({
    uris: {
      [runs]: JSON.stringify({
        runs: [
          entry,
          { ...entry, runId: 'cancelled', status: 'cancelled', nodes: [{ id: 'a', type: 'wait', status: 'skipped' }] },
          ...[
            { status: 'mystery', nodes: [{}], triggerSource: undefined, vars: undefined },
            { status: 'done' },
            { status: 'skipped' },
            { triggerSource: [] },
            { vars: [] },
            { error: {} },
            { workflowId: '' },
            ...[
              { id: '' },
              { type: 'unknown' },
              { status: 'done' },
              { status: 'cancelled' },
              { startedAt: '1' },
              { finishedAt: 1e20 },
              { error: {} },
              { output: 1 },
              { sessionId: [] },
            ].map(fields => ({ nodes: [{ id: 'a', type: 'wait', status: 'success', ...fields }] })),
          ].map((fields, i) => ({ ...entry, runId: `invalid-${i}`, ...fields })),
          { ...entry, runId: 'bad', startedAt: 1e20 },
          { ...entry, runId: 'end', finishedAt: 1e20 },
        ],
      }),
    },
  });
  expect((await s.history()).map((r: { runId: string }) => r.runId)).toEqual(['cancelled', 'r']);
});

it('多个文件声明同一编排时不加载，删除返回 ok 为 false，重新定义返回错误', async () => {
  const s = await setup({
    files: { 'workflows/f.yaml': yaml(), 'workflows/other.yml': yaml(), 'workflows/third.yaml': yaml() },
  });
  const out = await s.call('workflow_remove', { id: 'f' });
  await hub.app.plugins.reload('@aalis/plugin-subagent');
  const after = await s.call('workflow_list', {});
  expect(out.ok).toBe(false);
  expect((await s.call('workflow_define', { yaml: yaml() })).error).toBeDefined();
  expect(after.workflows.map((w: { id: string }) => w.id)).not.toContain('f');
});

it('三十天等待跨过定时器上限后在第二十九天仍可交回', async () => {
  const s = await setup({ config: { maxWaitMs: 30 * 86400000 } });
  const id = await s.create();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const waiting = s.call('subagent_wait', { ids: [id] });
  await vi.advanceTimersByTimeAsync(29 * 86400000);
  await hub.deliveryTurn();
  expect((await waiting).timedOut).toBe(false);
});
