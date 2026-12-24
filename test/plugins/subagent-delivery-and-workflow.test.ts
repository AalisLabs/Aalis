import { afterEach, expect, it, vi } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { ReachCredential } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { backgroundTasks } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import authority from '../../packages/plugin-authority/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import { BackgroundTasks } from '../../packages/plugin-tools/src/background.js';
import { pageHost } from '../fixtures/page-host.js';
import { passingReach } from '../fixtures/reach.js';
import { callTool, StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { type SubagentHub, type SubagentHubOptions, startWorkflowSession } from '../fixtures/subagent.js';
import { toolContext } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { medianTime } from '../helpers/median-time.js';
import { silentLogger } from '../helpers/silent-logger.js';

let app: App;
afterEach(async () => {
  vi.useRealTimers();
  await app?.stop();
});
async function setup(opts: SubagentHubOptions = {}) {
  const session = await startWorkflowSession('父会话', { config: { idleDeleteHours: 1 }, ...opts });
  app = session.h.app;
  const child = await session.h.sm.createChildSession(session.root.id, { name: '子会话' });
  return { ...session, child };
}
const reachWith = (require: ReachCredential['require']) => ({
  ...passingReach,
  forCall: async () => ({ require }) as ReachCredential,
});
const hour = 3600000;
const fakeTime = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

it('重载后仍在跑的子会话不能按上一次结束时间销毁', async () => {
  const { h, child } = await setup();
  fakeTime();
  await h.turn(child.id);
  await vi.advanceTimersByTimeAsync(hour - 60000);
  await h.turn(child.id, 'replied', {
    during: async () => {
      await app.plugins.reload(subagent.name);
      await vi.advanceTimersByTimeAsync(120000);
      expect(h.sm.getSession(child.id)?.id).toBe(child.id);
    },
  });
  await vi.advanceTimersByTimeAsync(hour + 1);
  expect(h.sm.getSession(child.id)).toBeUndefined();
});

it('插件停着时开始的一轮，启用后算在跑：不按上一次结束时间销毁，结束后重新计时', async () => {
  const { h, child } = await setup();
  fakeTime();
  await h.turn(child.id);
  await app.plugins.disable(subagent.name);
  await vi.advanceTimersByTimeAsync(2 * hour);
  await h.turn(child.id, 'replied', {
    during: async () => {
      await app.plugins.enable(subagent.name);
      await vi.advanceTimersByTimeAsync(60000);
      expect(h.sm.getSession(child.id)?.id).toBe(child.id);
    },
  });
  await vi.advanceTimersByTimeAsync(hour - 1);
  expect(h.sm.getSession(child.id)?.id).toBe(child.id);
  await vi.advanceTimersByTimeAsync(2);
  expect(h.sm.getSession(child.id)).toBeUndefined();
});

it('卸载后不应从旧订阅向会话注入通知', async () => {
  const { h, child, call } = await setup();
  await h.turn(child.id, 'silent', {
    during: async () => {
      expect(await call('session_notify_idle', { to: child.id })).toEqual({ subscribed: true });
      await app.plugins.unload(subagent.name);
    },
  });
  await h.tick();
  expect(h.notices.map(m => m.source)).not.toContain('subagent:idle');
});

it('拦下新一轮后等待结果不能返回上一轮的回复', async () => {
  const { h, child, call } = await setup();
  await h.turn(child.id, 'replied', { reply: '旧答' });
  // 开轮后逐条处理把所有输入丢掉，不发 agent:turn:after。
  const inputs = [{ message: { sessionId: child.id, platform: 'webui', content: '丢掉' } }];
  await h.app
    .bind({ hooks })
    .hooks.use.run('agent:turn:before', { sessionId: child.id, turnId: 'drop', inputs }, async () => {
      inputs.splice(0);
    });
  expect(h.sm.getSession(child.id)?.lastTurn?.outcome).toBe('silent');
  expect((await call('subagent_wait', { ids: [child.id], timeout_seconds: 0 })).subagents[0].result).toBeNull();
});

it('判定等待期间目标已删除，不再向该目标送达', async () => {
  const { h, ctx, child } = await setup();
  const tool = h.registered.get('session_send');
  const out = await tool?.handler(
    { to: child.id, message: '追问' },
    {
      ...toolContext(ctx),
      approveFor: async () => {
        await h.sm.deleteSession(child.id);
        return { ok: true };
      },
    },
  );
  if (h.delivered.length) await h.dropDelivery();
  expect([h.delivered.length, JSON.parse(String(out)).sent === true]).toEqual([0, false]);
});

it.each([false, true])('到期时后代正忙，删掉后代之后重新安排祖先的到期销毁，隔一层为 %s', async deep => {
  const { h, child, call } = await setup();
  fakeTime();
  const middle = deep ? await h.sm.createChildSession(child.id, { name: '中间' }) : child;
  const leaf = await h.sm.createChildSession(middle.id, { name: '后代' });
  await h.turn(child.id);
  await vi.advanceTimersByTimeAsync(60000);
  if (deep) await h.turn(middle.id);
  expect((await call('session_send', { to: leaf.id, message: '任务' })).sent).toBe(true);
  await vi.advanceTimersByTimeAsync(hour - 59000);
  expect(h.sm.getSession(child.id)).toBeDefined();
  await h.sm.deleteSession(leaf.id);
  await h.dropDelivery();
  await vi.advanceTimersByTimeAsync(deep ? 1 : hour * 25);
  expect(h.sm.getSession(child.id)?.name).toBeUndefined();
});

const manual = (node: string, id = 'sample') => `id: ${id}\ntrigger: {type: manual}\nnodes: [{${node}}]`;
const wait = 'id: step, type: wait, seconds: 0';
const sampleAnchorId = async (h: SubagentHub) =>
  (await h.sm.createSession({ name: 'sample', metadata: { subagent: { workflow: 'sample' } } })).id;
it('两个文件声明同一标识，前者图有误也不能加载后者', async () => {
  const { call } = await setup({
    files: { 'workflows/a.yaml': manual('type: wait, seconds: 0'), 'workflows/b.yaml': manual(wait) },
  });
  expect((await call('workflow_list')).workflows).toEqual([]);
});

it('字符串 false 不得打开一次性定时工作流', async () => {
  const { call, h } = await setup({
    files: {
      'workflows/a.yaml': `id: sample\nenabled: "false"\ntrigger: {type: once, runAt: "2000-01-01T00:00:00Z"}\nnodes: [{${wait}}]`,
    },
  });
  await h.tick();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect((await call('workflow_get_runs')).runs).toEqual([]);
});

it('上游静默时，下游节点的指令插值后只剩空白，节点失败且不派任务', async () => {
  const { h, call } = await setup();
  const yaml = `id: sample
trigger: {type: manual}
nodes:
  - {id: a, type: agent, instruction: 给出下一项任务, out: task}
  - {id: b, type: agent, deps: [a], instruction: " {{outputs.task}} ", timeoutSeconds: 1}`;
  expect((await call('workflow_define', { yaml })).ok).toBe(true);
  const running = call('workflow_run', { id: 'sample' });
  await h.deliveryTurn('silent');
  expect(await running).toMatchObject({
    status: 'failed',
    nodes: [{ status: 'success' }, { id: 'b', status: 'failed', error: expect.stringMatching(/instruction.*空/) }],
  });
  expect(h.delivered).toHaveLength(1);
});

it('运行记录的输出预览在完整字符处截断，插值仍使用完整输出', async () => {
  const { h, call } = await setup();
  const yaml = `id: sample
trigger: {type: manual}
nodes:
  - {id: a, type: agent, instruction: 给出文字, out: text}
  - {id: b, type: agent, deps: [a], instruction: "{{outputs.text}}"}`;
  expect((await call('workflow_define', { yaml })).ok).toBe(true);
  const running = call('workflow_run', { id: 'sample' });
  const prefix = 'x'.repeat(999);
  const reply = `${prefix}𠮷末尾`;
  await h.deliveryTurn('replied', { reply });
  await h.deliveryTurn('replied', { reply: '结束' });
  expect((await running).status).toBe('success');
  expect(h.delivered[1].message.content.endsWith(reply)).toBe(true);
  expect(JSON.parse(h.storedRuns()).runs[0].nodes).toMatchObject([{ output: `${prefix}…` }, { output: '结束' }]);
});

it('工作流发给不存在的会话应失败', async () => {
  const { call, h } = await setup({ plugins: [authority] });
  const yaml = manual('id: step, type: send-message, sessionId: missing, content: 追问');
  expect((await call('workflow_define', { yaml, persist: false })).ok).toBe(true);
  const run = await call('workflow_run', { id: 'sample' });
  if (h.delivered.length) await h.dropDelivery();
  expect([run.status, h.delivered.length]).toEqual(['failed', 0]);
  expect(run.nodes[0].error).toContain('目标会话不存在');
});

it('工作流不能在并发已满的树里再启动空闲的子代理', async () => {
  const { call, h, child, root } = await setup({ plugins: [authority], config: { maxConcurrent: 1 } });
  const other = await h.sm.createChildSession(root.id, { name: '另一个' });
  const yaml = manual(`id: step, type: send-message, sessionId: "${other.id}", content: 追问`);
  expect((await call('workflow_define', { yaml, persist: false })).ok).toBe(true);
  await h.turn(child.id, 'silent', {
    during: async () => {
      expect((await call('session_send', { to: other.id, message: '追问' })).error).toContain('同时');
      await call('workflow_run', { id: 'sample' });
      if (h.delivered.length) await h.deliveryTurn('silent');
      expect(h.delivered.length).toBe(0);
    },
  });
});

it('节点的时限包含建子会话的时间', async () => {
  const { call, h } = await setup();
  const yaml = manual('id: step, type: agent, instruction: 查询, timeoutSeconds: 1');
  expect((await call('workflow_define', { yaml, persist: false })).ok).toBe(true);
  let created = '';
  const started = deferred(),
    release = deferred();
  h.host.events.use.on('session:created', async s => {
    if (s.parentId) {
      created = s.id;
      started.resolve();
      await release.promise;
    }
  });
  fakeTime();
  let finished = false;
  const running = call('workflow_run', { id: 'sample' }).then(r => {
    finished = true;
    return r;
  });
  await started.promise;
  await vi.advanceTimersByTimeAsync(3000);
  const at3s = finished;
  release.resolve();
  const result = await running;
  expect([at3s, result.status]).toEqual([true, 'failed']);
  await vi.waitFor(() => expect(h.sm.getSession(created)).toBeUndefined());
  expect(h.delivered).toHaveLength(0);
});

it('同树子会话扩大四倍，列会话耗时不应超过九倍', async () => {
  const { call, h, root } = await setup();
  let count = 1;
  async function time(n: number) {
    for (; count < n; count++) await h.sm.createChildSession(root.id, { name: `子${count}` });
    return medianTime(async () => {
      const start = performance.now();
      const result = await call('session_list');
      const elapsed = performance.now() - start;
      expect(result.sessions.length).toBe(n + 1);
      return elapsed;
    });
  }
  const small = await time(250),
    large = await time(1000);
  expect(large / small, `${small} ms → ${large} ms`).toBeLessThan(9);
}, 30000);

it.each(['保存', '删除'])('重载等定义文件%s落定，保留新实例的定义和运行历史', async action => {
  const entered = deferred(),
    release = deferred();
  const { h, call } = await setup({
    files: { 'workflows/a.yaml': manual(wait), 'workflows/late.yaml': manual(wait, 'late') },
  });
  const pages = pageHost();
  const backend = h.host.services.use.get(storage)!;
  const pause = async (uri: string) => {
    if (uri.endsWith('/late.yaml')) {
      entered.resolve();
      await release.promise;
    }
  };
  const write = backend.writeFile.bind(backend);
  const remove = backend.delete.bind(backend);
  const delayed =
    action === '保存'
      ? vi.spyOn(backend, 'writeFile').mockImplementation(async (uri, data, options) => {
          await pause(uri);
          return write(uri, data, options);
        })
      : vi.spyOn(backend, 'delete').mockImplementation(async uri => {
          await pause(uri);
          return remove(uri);
        });
  try {
    h.host.provide.use(webuiServer, pages.service);
    await h.tick();
    const pending =
      action === '删除'
        ? pages.act('workflows', 'removeWorkflow', { rowKey: 'late' })
        : pages.act('workflows', 'defineWorkflow', {
            input: { yaml: manual(wait, 'late') },
          });
    await entered.promise;
    const reload = Promise.resolve(app.plugins.reload(subagent.name));
    const early = await Promise.race([
      reload.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 100)),
    ]);
    const before = pages.invalidations.length;
    release.resolve();
    expect((await pending).status).toBe(action === '保存' ? 200 : 500);
    expect(pages.invalidations).toHaveLength(before);
    expect(await reload).toBe(true);
    expect(early).toBe(false);
    const yaml = `${manual(wait, 'late')}\nname: 第二份`;
    expect((await call('workflow_define', { yaml })).ok).toBe(true);
    const run = await call('workflow_run', { id: 'sample' });
    expect(run.status).toBe('success');
    await h.tick();
    const { runs } = JSON.parse(h.storedRuns());
    expect(runs).toContainEqual(expect.objectContaining({ runId: run.runId, vars: {} }));
    expect(String(h.files.get('self:/subagent/workflows/late.yaml'))).toContain('第二份');
  } finally {
    release.resolve();
    delayed.mockRestore();
    pages.dispose();
  }
});

it('分段定时最后还差半秒时，不能提前触发 once', async () => {
  const { call } = await setup();
  fakeTime();
  const step = 2 ** 31 - 1;
  const date = new Date(Date.now() + step + 500).toISOString();
  const yaml = manual(wait).replace('type: manual', `type: once, runAt: "${date}"`);
  expect((await call('workflow_define', { yaml, persist: false })).ok).toBe(true);
  await vi.advanceTimersByTimeAsync(step + 1);
  expect((await call('workflow_get_runs')).runs).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(499);
  expect((await call('workflow_get_runs')).runs).toHaveLength(1);
});

it('workflow_get_runs 默认列二十次、总数写截之前的条数，给 id 时只数这个工作流的；概况统计一天内的所有已保存运行', async () => {
  const { h, call } = await setup({
    config: { maxRuns: 300 },
    uris: {
      'pluginData:/subagent/workflow-runs.json': JSON.stringify({
        runs: Array.from({ length: 201 }, (_, i) => ({
          runId: `run-${i}`,
          workflowId: i < 30 ? 'early' : 'sample',
          status: i === 0 ? 'failed' : 'success',
          nodes: [],
          startedAt: Date.now() - 500 + i,
          finishedAt: Date.now() - 250 + i,
          triggerSource: 'manual:tool',
          vars: {},
        })),
      }),
    },
  });
  const listed = async (args = {}) => {
    const { total, runs } = await call('workflow_get_runs', args);
    return [total, runs.length];
  };
  expect(await listed()).toEqual([201, 20]);
  expect(await listed({ id: 'early', limit: 5 })).toEqual([30, 5]);
  expect(await listed({ id: 'other' })).toEqual([0, 0]);
  expect(await listed({ id: 'early', limit: 0 }), '上限不是正数的不截').toEqual([30, 30]);
  const pages = pageHost();
  try {
    h.host.provide.use(webuiServer, pages.service);
    await h.tick();
    const summary = await pages.data<Array<{ value: number }>>('workflows', 'summary');
    expect(summary.slice(-2).map(r => r.value)).toEqual([201, 1]);
  } finally {
    pages.dispose();
  }
});

it('触发器类型拼错时不能回定义成功并列为已启用', async () => {
  const { call } = await setup();
  await expect(call('workflow_define', { yaml: manual(wait).replace('manual', 'mannual') })).rejects.toThrow();
});

it('按固定 id 删掉重建的会话不应收到上一代派出的结果', async () => {
  const { h, ctx } = await setup();
  const id = 'fixed-sender';
  await h.sm.ensureSession(id, { name: '旧发件方' });
  const target = await h.sm.createChildSession(id, { name: '查询' });
  const sent = await h.call('session_send', { to: target.id, message: '查旧任务' }, { ...ctx, sessionId: id });
  expect(sent.sent).toBe(true);
  const { settle, message } = await h.pending();
  const done = deferred();
  settle(async () => {
    await h.turn(target.id, 'replied', { message, reply: '旧任务结果' });
    await h.sm.deleteSession(id);
    await h.sm.ensureSession(id, { name: '新发件方' });
    done.resolve();
  });
  await done.promise;
  await h.tick();
  expect(h.notices.filter(m => m.sessionId === id)).toEqual([]);
});

it('工具明确报错后，依赖它的节点应跳过', async () => {
  const { call, h } = await setup();
  const yaml =
    'id: sample\ntrigger: {type: manual}\nnodes:\n  - {id: first, type: tool, tool: subagent_create, args: {task: ""}}\n  - {id: then, type: wait, seconds: 0, deps: [first]}';
  expect((await call('workflow_define', { yaml, persist: false })).ok).toBe(true);
  const out = await call('workflow_run', { id: 'sample' });
  expect(h.executed.map(c => c.name)).toEqual(['subagent_create']);
  expect(out.nodes.map((n: { status: string }) => n.status)).toEqual(['failed', 'skipped']);
});

it('节点超时写成越界的数字串时拒收定义', async () => {
  const { call } = await setup();
  const yaml = manual('id: step, type: agent, instruction: 查询, timeoutSeconds: "2147484"');
  await expect(call('workflow_define', { yaml })).rejects.toThrow();
});

function shareFile(h: SubagentHub, path: string, alias: string) {
  const get = h.files.get.bind(h.files);
  const set = h.files.set.bind(h.files);
  const key = (uri: string) => (uri === alias ? path : uri);
  h.files.get = uri => get(key(uri));
  h.files.set = (uri, value) => set(key(uri), value);
}

it.each([
  ['daily', 'Daily'],
  ['データ', 'データ'.normalize('NFD')],
])('文件系统把 %s 与 %s 视为同一文件时，并发新建只保存首个定义', async (first, second) => {
  const { h, call } = await setup();
  const path = `self:/subagent/workflows/${first}.yaml`;
  shareFile(h, path, `self:/subagent/workflows/${second}.yaml`);
  const [saved, rejected] = await Promise.allSettled(
    [first, second].map(id => call('workflow_define', { yaml: manual(wait, id) })),
  );
  expect(saved).toMatchObject({ status: 'fulfilled', value: { ok: true } });
  expect(rejected).toMatchObject({
    status: 'rejected',
    reason: { message: expect.stringContaining(`已被工作流 ${first} 占用`) },
  });
  expect([...h.files.keys()].filter(uri => uri.endsWith('.yaml'))).toEqual([path]);
  expect(h.files.get(path)).toContain(`id: ${first}\n`);
  expect((await call('workflow_list')).workflows).toMatchObject([{ id: first }]);
});

it('文件系统忽略大小写时，无显式 id 的文件也不能被另一条覆盖', async () => {
  const path = 'self:/subagent/workflows/daily.yaml';
  const original = manual(wait).split('\n').slice(1).join('\n');
  const { h, call } = await setup({ files: { 'workflows/daily.yaml': original } });
  shareFile(h, path, 'self:/subagent/workflows/Daily.yaml');
  expect((await call('workflow_list')).workflows[0].id).toBe('daily');
  await expect(call('workflow_define', { yaml: manual(wait, 'Daily') })).rejects.toThrow('已被工作流 daily 占用');
  expect(h.files.get(path)).toBe(original);
});

it('兄弟会话传话在重载之后开轮，不应把结果误发给父会话', async () => {
  const { h, root, child, ctx } = await setup();
  const sibling = await h.sm.createChildSession(root.id, { name: '另一个子会话' });
  const sent = await h.call('session_send', { to: sibling.id, message: '帮忙查一下' }, { ...ctx, sessionId: child.id });
  expect(sent.sent).toBe(true);
  await app.plugins.reload(subagent.name);
  await h.deliveryTurn('replied', { reply: '给兄弟的结果' });
  expect(h.notices.filter(m => m.content.includes('给兄弟的结果')).map(m => m.sessionId)).not.toContain(root.id);
});

async function turnAgent(h: SubagentHub, model: StepModel) {
  const { agent } = await import('../../packages/api-agent/src/index.js');
  const { tools } = await import('../../packages/api-tools/src/index.js');
  const { default: agentPlugin } = await import('../../packages/plugin-agent/src/index.js');
  const { default: archive } = await import('../../packages/plugin-message-archive/src/index.js');
  Object.assign(h.host.services.use.get(tools)!, {
    getDefinitions: () => [h.registered.get('workflow_remove')?.definition].filter(Boolean),
  });
  Object.assign(h.mem, { saveMessage: async () => {} });
  await app.plugins.register(stepModelPlugin(model));
  await app.plugins.register(archive);
  await app.plugins.register(agentPlugin);
  const runtime = h.host.services.use.get(agent);
  if (!runtime) throw new Error('agent 未激活');
  return runtime;
}

it('普通会话或未建档的调用方与工作流同名时仍能启动工作流', async () => {
  const { h, call, ctx } = await setup();
  for (const id of [ctx.sessionId, 'internal']) {
    expect((await call('workflow_define', { yaml: manual(wait, id) })).ok).toBe(true);
    expect((await h.call('workflow_run', { id }, { ...ctx, sessionId: id })).status).toBe('success');
  }
});

it('锚会话重入被拒绝不消耗定时机会，到点仍能执行一次', async () => {
  const { h, call, ctx } = await setup();
  const sessionId = await sampleAnchorId(h);
  fakeTime();
  const runAt = new Date(Date.now() + 1000).toISOString();
  const yaml = manual(wait).replace('type: manual', `type: once, runAt: "${runAt}"`);
  expect((await call('workflow_define', { yaml })).ok).toBe(true);
  const refused = expect(h.call('workflow_run', { id: 'sample' }, { ...ctx, sessionId })).rejects.toThrow('递归');
  await vi.advanceTimersByTimeAsync(5);
  await refused;
  expect((await call('workflow_get_runs')).runs).toEqual([]);
  await vi.advanceTimersByTimeAsync(1100);
  expect((await call('workflow_get_runs')).runs).toMatchObject([{ status: 'success', triggerSource: `once:${runAt}` }]);
});

it('工作流的下级会话不能触发所属工作流，也不能经另一工作流的工具节点绕回', async () => {
  const { h, call, ctx } = await setup();
  const child = await h.sm.createChildSession(await sampleAnchorId(h), { name: '节点' });
  const leaf = await h.sm.createChildSession(child.id, { name: '下级' });
  const run = (id: string) => h.call('workflow_run', { id }, { ...ctx, sessionId: leaf.id });
  const other = manual('id: n, type: tool, tool: workflow_run, args: {id: sample}', 'other');
  expect((await call('workflow_define', { yaml: manual(wait) })).ok).toBe(true);
  expect((await call('workflow_define', { yaml: other })).ok).toBe(true);
  await expect(run('sample')).rejects.toThrow('递归');
  expect(await run('other')).toMatchObject({ status: 'failed', error: expect.stringContaining('递归') });
  expect((await call('workflow_get_runs', { id: 'sample' })).runs).toEqual([]);
  expect((await call('workflow_run', { id: 'other' })).status).toBe('success');
});

it.each([
  'type: agent, instruction: 取数',
  'type: tool, tool: subagent_create, args: {task: 取数}',
])('嵌套工作流通过 %s 派出的子代理不能重入上游工作流', async node => {
  const { h, call, ctx } = await setup();
  const first = manual('id: n, type: tool, tool: workflow_run, args: {id: other}');
  const second = manual(`id: n, ${node}`, 'other');
  for (const yaml of [first, second]) expect((await call('workflow_define', { yaml })).ok).toBe(true);
  const running = call('workflow_run', { id: 'sample' });
  await h.deliveryTurn();
  expect((await running).status).toBe('success');
  expect((await call('workflow_define', { yaml: manual(wait) })).ok).toBe(true);
  const sessionId = h.delivered[0].message.sessionId;
  await app.plugins.reload(subagent.name);
  await expect(h.call('workflow_run', { id: 'sample' }, { ...ctx, sessionId })).rejects.toThrow('递归');
});

it.each([false, true])('节点子会话调用删除所属工作流时不能等待自己结束，同时有外部删除为 %s', async external => {
  const release = deferred();
  const { h, call } = await setup({
    withoutAgent: true,
    reach: reachWith(async () => {
      if (external) await release.promise;
      return { allowed: true };
    }),
    files: { 'workflows/a.yaml': manual('id: step, type: agent, instruction: 检查') },
  });
  const node = await h.sm.createChildSession(await sampleAnchorId(h), {
    name: 'step-1',
    metadata: { subagent: { type: 'general', run: 'previous' } },
  });
  const model = new StepModel((_request, n) =>
    n === 1 ? callTool('workflow_remove', { id: 'sample' }) : { content: '结束' },
  );
  const runtime = await turnAgent(h, model);
  const { queues } = runtime as unknown as {
    queues: import('../../packages/plugin-agent/src/session-queue.js').SessionQueues;
  };
  const opened = vi.spyOn(queues, 'opened');
  const stopping = vi.spyOn(queues, 'discard');
  const removal = external && call('workflow_remove', { id: 'sample' });
  let ended = false;
  const pending = runtime
    .handleMessage({ sessionId: node.id, platform: 'webui', userId: 'console', content: '删除本工作流' })
    .then(() => {
      ended = true;
    });
  await h.tick();
  release.resolve();
  await h.tick();
  try {
    expect(h.executed.map(c => c.name)).toContain('workflow_remove');
    expect(!!h.sm.getSession(node.id)).toBe(!external);
    const waitingForSelf =
      stopping.mock.calls.some(([ids]) => ids.includes(node.id)) && queues.sessions().includes(node.id);
    expect({ waitingForSelf, ended }).toEqual({ waitingForSelf: false, ended: true });
  } finally {
    // 断言已经完成，单独放行这轮以免互等阻塞测试环境拆卸。
    const turn = opened.mock.calls[0]?.[0];
    if (turn && !ended) queues.release(turn, true);
    await pending;
    if (removal) expect((await removal).ok).toBe(true);
    opened.mockRestore();
    stopping.mockRestore();
  }
});

it('插件停着时开始的一轮，启用后叫得停', async () => {
  const { h, call, child } = await setup({ withoutAgent: true });
  const model = new StepModel(() => ({ content: '回复' }));
  const runtime = await turnAgent(h, model);
  await app.plugins.disable(subagent.name);
  const gate = model.hold(1);
  const turn = runtime.handleMessage({ sessionId: child.id, platform: 'webui', userId: 'console', content: '继续' });
  await gate.entered;
  await app.plugins.enable(subagent.name);
  const stopping = call('subagent_stop', { id: child.id });
  await h.tick();
  gate.release();
  await turn;
  expect(await stopping).toMatchObject({ status: 'stopped', message: '已停止' });
  expect(h.sm.getSession(child.id)?.lastTurn?.outcome).toBe('aborted');
});

it('不收回复的 send-message 不能向模型承诺交回发件会话', async () => {
  const { h, call, root } = await setup({ withoutAgent: true, plugins: [authority] });
  const yaml = manual(`id: step, type: send-message, sessionId: "${root.id}", content: 传个话`);
  expect((await call('workflow_define', { yaml, persist: false })).ok).toBe(true);
  const model = new StepModel(() => ({ content: '回复' }));
  const runtime = await turnAgent(h, model);
  expect((await call('workflow_run', { id: 'sample' })).status).toBe('success');
  const { message, settle } = await h.pending();
  const ended = deferred();
  settle(() => runtime.handleMessage(message).then(() => ended.resolve(), ended.reject));
  await ended.promise;
  await h.tick();
  expect(h.notices).toHaveLength(0);
  const instruction = model.requests
    .flatMap(r => r.messages)
    .find(m => m.metadata?.injector === 'cross-session-delegation' && m.content?.includes('传个话'));
  expect(instruction).toBeDefined();
  expect(instruction?.content, JSON.stringify(model.requests.map(r => r.purpose))).not.toContain(
    '回复会交回发件的会话',
  );
});

it('查询运行历史拒绝非有限的条数', async () => {
  const { call } = await setup();
  expect((await call('workflow_get_runs', { limit: NaN })).error).toBeTruthy();
});

it('定义、节点或触发器字段类型不符时不登记工作流', async () => {
  const { call } = await setup();
  const def = { id: 'sample', trigger: { type: 'manual' }, nodes: [{ id: 'w', type: 'wait', seconds: 0 }] };
  for (const fields of [
    { id: 1, name: 'name' },
    { name: 1 },
    { description: [] },
    { vars: [] },
    { trigger: null },
    { trigger: { type: 1 }, enabled: false },
    { trigger: { type: '' }, enabled: false },
    { nodes: [] },
  ]) {
    const result = await call('workflow_define', { yaml: JSON.stringify({ ...def, ...fields }), persist: false });
    expect(result.error, JSON.stringify(fields)).toBeTruthy();
  }
  for (const trigger of [
    { type: 'event', event: ' ' },
    { type: 'event', event: 'evt', filter: [] },
    { type: 'once', runAt: 1 },
  ]) {
    const result = call('workflow_define', { yaml: JSON.stringify({ ...def, trigger }), persist: false });
    await expect(result, JSON.stringify(trigger)).rejects.toThrow();
  }
  for (const trigger of [
    { type: 'cron', expr: ['* * * * *'] },
    { type: 'event', event: 1 },
  ]) {
    const result = call('workflow_define', { yaml: JSON.stringify({ ...def, trigger }), persist: false });
    await expect(result).rejects.toThrow('触发器类型或字段无效');
  }
  expect((await call('workflow_define', { yaml: JSON.stringify({ ...def, nodes: { length: 1 } }) })).error).toContain(
    '定义不合法',
  );
  for (const node of [
    'type: tool, tool: list, args: []',
    'type: agent, instruction: 任务, sessionId: []',
    'type: agent, instruction: 任务, subagent: {}',
  ])
    await expect(call('workflow_define', { yaml: manual(`id: n, ${node}`), persist: false })).rejects.toThrow();
  expect((await call('workflow_list')).workflows).toEqual([]);
});

it('判定拒绝的覆盖和删除不改文件或定义', async () => {
  const yaml = manual(wait);
  const { h, call } = await setup({
    files: { 'workflows/sample.yaml': yaml },
    reach: reachWith(async () => ({ allowed: false, message: '禁止写入' })),
  });
  const results = await Promise.allSettled([
    call('workflow_define', { yaml: `${yaml}\nname: 示例` }),
    call('workflow_remove', { id: 'sample' }),
  ]);
  const refused = { status: 'rejected', reason: { message: '禁止写入' } };
  expect(results).toMatchObject([refused, refused]);
  expect(h.files.get('self:/subagent/workflows/sample.yaml')).toBe(yaml);
  expect((await call('workflow_list')).workflows).toMatchObject([{ id: 'sample', name: 'sample' }]);
});

it('删除不存在的工作流不交判定，回没有删', async () => {
  let asked = 0;
  const { call } = await setup({
    reach: reachWith(async () => {
      asked++;
      return { allowed: false, message: '禁止写入' };
    }),
  });
  expect(await call('workflow_remove', { id: 'missing' })).toEqual({ error: '工作流不存在' });
  expect(asked).toBe(0);
});

it.each([true, false])('中止排队的保存和删除时立即退出，轮到时也不改文件，入队前中止为 %s', async before => {
  const release = deferred();
  const { h, call, ctx } = await setup({ files: { 'workflows/sample.yaml': manual(wait) } });
  const backend = h.host.services.use.get(storage)!;
  const write = backend.writeFile.bind(backend);
  const writing = new AbortController();
  const delayed = vi.spyOn(backend, 'writeFile').mockImplementationOnce(async (uri, data, options) => {
    writing.abort();
    await release.promise;
    return write(uri, data, options);
  });
  const first = h.call('workflow_define', { yaml: manual(wait) }, { ...ctx, signal: writing.signal });
  const controller = new AbortController();
  if (before) controller.abort();
  const queued = { ...ctx, signal: controller.signal };
  // 两次请求在下面等 tick 时就被拒，先接住拒绝的原因
  const save = h.call('workflow_define', { yaml: `${manual(wait)}\nname: 后写` }, queued).catch((err: unknown) => err);
  const remove = h.call('workflow_remove', { id: 'sample' }, queued).catch((err: unknown) => err);
  controller.abort();
  await h.tick();
  try {
    for (const request of [save, remove])
      expect(await Promise.race([request, undefined])).toMatchObject({ message: '运行已取消' });
  } finally {
    release.resolve();
    delayed.mockRestore();
  }
  expect((await first).ok).toBe(true);
  // 等后续请求出队再检查，确认取消的操作没有在轮到时执行。
  expect(await call('workflow_remove', { id: 'missing' })).toEqual({ error: '工作流不存在' });
  expect((await call('workflow_list')).workflows).toMatchObject([{ name: 'sample' }]);
  expect(h.files.get('self:/subagent/workflows/sample.yaml')).not.toContain('后写');
});

it('保存、页面停用和其他工作流的删除依次执行，停用取最新定义', async () => {
  const entered = deferred(),
    release = deferred();
  const { h, call } = await setup({ files: { 'workflows/other.yaml': manual(wait, 'other') } });
  const pages = pageHost();
  h.host.provide.use(webuiServer, pages.service);
  const backend = h.host.services.use.get(storage)!;
  const write = backend.writeFile.bind(backend);
  let held = false;
  // 第二次保存写定义文件时停住：它已在编辑队列里
  const delayed = vi.spyOn(backend, 'writeFile').mockImplementation(async (uri, data, options) => {
    if (held && uri.endsWith('/sample.yaml')) {
      held = false;
      entered.resolve();
      await release.promise;
    }
    return write(uri, data, options);
  });
  try {
    await h.tick();
    expect((await call('workflow_define', { yaml: manual(wait) })).ok).toBe(true);
    held = true;
    const save = call('workflow_define', { yaml: `${manual(wait)}\nname: 示例` });
    await entered.promise;
    const disable = pages.act('workflows', 'disableWorkflow', { rowKey: 'sample' });
    const remove = call('workflow_remove', { id: 'other' });
    await h.tick();
    expect(h.files.has('self:/subagent/workflows/other.yaml')).toBe(true);
    release.resolve();
    expect((await save).ok).toBe(true);
    expect((await disable).status).toBe(200);
    expect((await remove).ok).toBe(true);
    expect(h.files.has('self:/subagent/workflows/other.yaml')).toBe(false);
    const file = String(h.files.get('self:/subagent/workflows/sample.yaml'));
    expect(file).toContain('name: 示例');
    expect(file).toContain('enabled: false');
  } finally {
    release.resolve();
    delayed.mockRestore();
    pages.dispose();
  }
});

it.each([
  'workflow_define',
  'workflow_remove',
])('%s 的审批卡没答时，页面上别的工作流照常停用、启用、新建与删除', async tool => {
  const asked = deferred(),
    answer = deferred();
  const { h, call } = await setup({
    files: { 'workflows/sample.yaml': manual(wait), 'workflows/other.yaml': manual(wait, 'other') },
    reach: reachWith(async ([request]) => {
      if (request.effect === 'write' && request.path.endsWith('sample.yaml')) {
        asked.resolve();
        await answer.promise;
      }
      return { allowed: true };
    }),
  });
  const pages = pageHost();
  h.host.provide.use(webuiServer, pages.service);
  try {
    await h.tick();
    const pending = call(tool, tool === 'workflow_remove' ? { id: 'sample' } : { yaml: `${manual(wait)}\nname: 示例` });
    await asked.promise;
    const others = async () => [
      (await pages.act('workflows', 'disableWorkflow', { rowKey: 'other' })).status,
      (await pages.act('workflows', 'enableWorkflow', { rowKey: 'other' })).status,
      (await pages.act('workflows', 'defineWorkflow', { input: { yaml: manual(wait, 'fresh') } })).status,
      (await pages.act('workflows', 'removeWorkflow', { rowKey: 'other' })).status,
    ];
    const outcome = await Promise.race([
      others(),
      new Promise(resolve => setTimeout(() => resolve('排在没答的审批卡后面'), 2000)),
    ]);
    expect(outcome).toEqual([200, 200, 200, 200]);
    expect(h.files.has('self:/subagent/workflows/fresh.yaml')).toBe(true);
    expect(h.files.has('self:/subagent/workflows/other.yaml')).toBe(false);
    answer.resolve();
    expect((await pending).ok).toBe(true);
  } finally {
    answer.resolve();
    pages.dispose();
  }
});

it.each([
  'workflow_define',
  'workflow_remove',
])('%s 等确认期间这个工作流换了定义文件：批过之后不写批的文件以外的文件', async tool => {
  const asked = deferred(),
    answer = deferred();
  const { h, call } = await setup({
    files: { 'workflows/my-flow.yaml': manual(wait, 'flow') },
    reach: reachWith(async ([request]) => {
      if (request.effect === 'write' && request.path.endsWith('my-flow.yaml')) {
        asked.resolve();
        await answer.promise;
      }
      return { allowed: true };
    }),
  });
  const pages = pageHost();
  h.host.provide.use(webuiServer, pages.service);
  try {
    await h.tick();
    const pending = call(
      tool,
      tool === 'workflow_remove' ? { id: 'flow' } : { yaml: `${manual(wait, 'flow')}\nname: 改过` },
    );
    await asked.promise;
    // 等卡期间 owner 在页面上删掉它、再新建同 id 的一份：这个工作流的定义文件换成了 flow.yaml
    expect((await pages.act('workflows', 'removeWorkflow', { rowKey: 'flow' })).status).toBe(200);
    expect((await pages.act('workflows', 'defineWorkflow', { input: { yaml: manual(wait, 'flow') } })).status).toBe(
      200,
    );
    const created = h.files.get('self:/subagent/workflows/flow.yaml');
    answer.resolve();
    await expect(pending).rejects.toThrow(
      '等确认期间工作流 flow 的定义文件由 workflows/my-flow.yaml 换成了 workflows/flow.yaml，没有改动；要改请重新调用',
    );
    expect(h.files.get('self:/subagent/workflows/flow.yaml')).toBe(created);
    expect(h.files.has('self:/subagent/workflows/my-flow.yaml')).toBe(false);
  } finally {
    answer.resolve();
    pages.dispose();
  }
});

it.each(['workflow_define', 'workflow_remove'])('在写入判定期间重载，%s 不再改动定义文件', async tool => {
  const entered = deferred(),
    release = deferred();
  const { call, h } = await setup({
    reach: reachWith(async () => {
      entered.resolve();
      await release.promise;
      return { allowed: true };
    }),
    files: { 'workflows/a.yaml': manual(wait) },
  });
  const refused = expect(
    call(tool, tool === 'workflow_remove' ? { id: 'sample' } : { yaml: manual(wait, 'late') }),
  ).rejects.toThrow();
  await entered.promise;
  await app.plugins.reload(subagent.name);
  const reads = tool === 'workflow_define' ? vi.spyOn(h.host.services.use.get(storage)!, 'readFile') : undefined;
  release.resolve();
  await refused;
  if (reads) expect(reads.mock.calls.map(([uri]) => uri)).not.toContain('self:/subagent/workflows/late.yaml');
  reads?.mockRestore();
  expect(h.files.has('self:/subagent/workflows/late.yaml')).toBe(false);
  expect(h.files.has('self:/subagent/workflows/a.yaml')).toBe(true);
});

it.each([
  ['session_send', '目标'],
  ['session_send', '发件方'],
  ['session_notify_idle', '目标'],
  ['session_notify_idle', '发件方'],
])('%s 等待判定期间同名%s已重建，不向新会话送达或订阅', async (name, side) => {
  const { h, ctx } = await setup();
  const target = 'fixed-recipient';
  const sender = 'fixed-sender';
  await h.sm.ensureSession(target);
  await h.sm.ensureSession(sender);
  const result = await h.registered.get(name)!.handler(
    { to: target, message: '询问' },
    {
      ...toolContext({ ...ctx, sessionId: sender }),
      approveFor: async () => {
        const changed = side === '目标' ? target : sender;
        await h.sm.deleteSession(changed);
        await h.sm.ensureSession(changed);
        return { ok: true };
      },
    },
  );
  expect(JSON.parse(String(result)).error).toContain('会话已变更');
  expect(h.delivered).toHaveLength(0);
});

it.each<[string, number | undefined, number]>([
  ['读回更小（换了后端）', 1, 0],
  ['先读不出、后来读出来了', undefined, 1],
])('等待判定期间代号%s：不算删过，照样送达', async (_name, before, after) => {
  const { h, ctx } = await setup();
  await h.sm.ensureSession('fixed-recipient');
  const generation = vi.spyOn(h.host.services.use.get(sessionManager)!, 'generationOf').mockReturnValue(before);
  const result = await h.registered.get('session_send')!.handler(
    { to: 'fixed-recipient', message: '询问' },
    {
      ...toolContext(ctx),
      approveFor: async () => {
        generation.mockReturnValue(after);
        return { ok: true };
      },
    },
  );
  expect(JSON.parse(String(result))).toEqual({ sent: true, to: 'fixed-recipient' });
});

it('会话删过又建回来：给删除之前那一代的送达还没落定，不算它忙', async () => {
  const { h, ctx } = await setup();
  const to = 'fixed-recipient';
  const callCtx = { ...toolContext(ctx), approveFor: async () => ({ ok: true }) as const };
  const watch = async () => JSON.parse(String(await h.registered.get('session_notify_idle')!.handler({ to }, callCtx)));
  await h.sm.ensureSession(to);
  await h.registered.get('session_send')!.handler({ to, message: '询问' }, callCtx);
  expect(await watch()).toEqual({ subscribed: true });
  await h.sm.deleteSession(to);
  await h.sm.ensureSession(to);
  expect(await watch()).toEqual({ idle: true });
});

it('重载后仍在等待送达的会话在消息放掉后重新计时', async () => {
  const { h, child, call } = await setup();
  fakeTime();
  await h.turn(child.id);
  await call('session_send', { to: child.id, message: '询问' });
  await app.plugins.reload(subagent.name);
  await vi.advanceTimersByTimeAsync(hour + 1);
  expect(h.sm.getSession(child.id)).toBeDefined();
  await h.dropDelivery();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.sm.getSession(child.id)).toBeUndefined();
});

it('目标被删，送达落定后立即交回没开轮', async () => {
  const { h, child, call } = await setup();
  fakeTime();
  const reply = call('session_send', { to: child.id, message: '任务', wait: true });
  await h.tick();
  await h.sm.deleteSession(child.id);
  await h.dropDelivery();
  expect(await Promise.race([reply, undefined])).toMatchObject({ outcome: 'none' });
});

it.each(['中止', '放掉', '独立回合'])('停整棵树时下级的%s不唤醒已交回的上级', async mode => {
  const { h, child, ctx, call } = await setup();
  const parent = await h.sm.createChildSession(child.id, { name: '中间一级' });
  let stopping: Promise<{ message: string }>;
  if (mode === '独立回合') {
    const leaf = await h.sm.createChildSession(parent.id, { name: '下级' });
    await h.turn(leaf.id, 'aborted', {
      during: async () => {
        stopping = call('subagent_stop', { id: child.id });
      },
    });
  } else {
    await h.turn(parent.id, 'replied', {
      during: async turnId => {
        const result = await h.call('subagent_create', { task: '整理' }, { ...ctx, sessionId: parent.id, turnId });
        expect(result.status).toBe('active');
      },
    });
    stopping = call('subagent_stop', { id: child.id });
    if (mode === '放掉') await h.dropDelivery();
    else await h.deliveryTurn('aborted');
  }
  expect((await stopping!).message).toBe('已停止');
  await h.tick();
  expect(h.notices.filter(m => m.sessionId === parent.id)).toEqual([]);
});

it('叫停子树时，孙会话的正常回复照交，叫停产生的通知只交给其他发件会话', async () => {
  const { h, root, child, ctx } = await setup();
  const grand = await h.sm.createChildSession(child.id, { name: '孙会话' });
  const other = await h.sm.createChildSession(root.id, { name: '另一发件方' });
  await h.turn(root.id, 'replied', {
    during: async turnId => {
      const caller = { ...ctx, turnId };
      const send = { to: grand.id, message: '整理' };
      expect(await h.call('session_send', send, caller)).toMatchObject({ sent: true });
      await h.deliveryTurn('replied', { reply: '已经整理好' });
      expect(await h.call('session_send', send, caller)).toMatchObject({ sent: true });
      expect(await h.call('session_send', send, { ...caller, sessionId: other.id })).toMatchObject({ sent: true });
      const stop = h.call('subagent_stop', { id: child.id }, caller);
      await h.deliveryTurn('aborted');
      await h.dropDelivery();
      expect(await stop).toMatchObject({ message: '已停止' });
    },
  });
  await h.tick();
  expect(h.notices).toMatchObject([
    { sessionId: other.id, content: expect.stringContaining('没有开这一轮') },
    { sessionId: root.id, content: expect.stringContaining('已经整理好') },
  ]);
  expect(h.notices[1].content).not.toContain('被停下');
});

it('停下之后不为别人交回的结果自己跑起来；有人再叫它，那一轮结束时交：树内做完的、树外被停下的', async () => {
  const { h, child, root, ctx, call } = await setup();
  const sibling = await h.sm.createChildSession(root.id, { name: '同级' });
  await h.turn(child.id, 'replied', {
    during: async turnId => {
      const sender = { ...ctx, sessionId: child.id, turnId };
      await h.call('subagent_create', { task: '整理' }, sender);
      await h.call('session_send', { to: sibling.id, message: '查找' }, sender);
    },
  });
  const stop = call('subagent_stop', { id: child.id });
  await h.deliveryTurn('replied', { reply: '完成' });
  await h.deliveryTurn('aborted');
  expect((await stop).message).toBe('已停止');
  const results = () => h.notices.filter(m => m.sessionId === child.id).map(m => m.content);
  expect(results()).toEqual([]);
  await h.turn(child.id, 'replied');
  await vi.waitFor(() => expect(results()).toHaveLength(1));
  expect(results()[0]).toMatch(/完成[\s\S]*被停下/);
});

it('停下子树时，攒给中间一级的只留做完的，到它下一轮结束时交', async () => {
  const { h, child, ctx, call } = await setup();
  let stopping: Promise<unknown>;
  await h.turn(child.id, 'aborted', {
    during: async turnId => {
      for (const task of ['整理', '查找']) {
        await h.call('subagent_create', { task }, { ...ctx, sessionId: child.id, turnId });
      }
      await h.deliveryTurn('replied', { reply: '整理完成' });
      stopping = call('subagent_stop', { id: child.id });
      await h.deliveryTurn('aborted');
    },
  });
  await stopping!;
  const notices = () => h.notices.filter(m => m.sessionId === child.id);
  expect(notices()).toEqual([]);
  await h.turn(child.id, 'replied');
  await vi.waitFor(() => expect(notices()).toHaveLength(1));
  expect(notices()[0].content).toContain('整理完成');
  expect(notices()[0].content).not.toContain('被停下');
});

it.each([
  {},
  { model: { provider: 'p', model: 'm' } },
])('建档前或建档期间中止，不写模型、不派任务、不留子会话 %j', async config => {
  const { h, child, ctx, call } = await setup({ config });
  const controller = new AbortController();
  let stopping: Promise<unknown>;
  const created: string[] = [];
  h.host.events.use.on('session:created', s => {
    created.push(s.id);
    stopping = call('subagent_stop', { id: child.id });
    controller.abort();
  });
  await h.turn(child.id, 'aborted', {
    during: async turnId => {
      const create = () =>
        h.call(
          'subagent_create',
          { task: '查找' },
          {
            ...ctx,
            sessionId: child.id,
            turnId,
            signal: controller.signal,
          },
        );
      expect(await create()).toEqual({ error: '运行已取消' });
      expect(await create()).toEqual({ error: '运行已取消' });
    },
  });
  await stopping!;
  expect(created).toHaveLength(1);
  expect(h.sm.getChildren(child.id)).toEqual([]);
  expect(h.order).toEqual([]);
});

it('工作流的工具节点派出的任务不收回复，等待回复的节点收回结果', async () => {
  const { h, call } = await setup();
  const info = vi.fn();
  h.app.logger.child = () => ({ ...silentLogger(), info });
  await h.app.plugins.reload(subagent.name);
  const define = (node: string) => call('workflow_define', { yaml: manual(node) });
  expect((await define('id: a, type: tool, tool: subagent_create, args: {task: 查询}')).ok).toBe(true);
  expect((await call('workflow_run', { id: 'sample' })).status).toBe('success');
  await h.deliveryTurn();
  expect(h.notices).toEqual([]);
  expect(h.delivered[0].message.oneWay).toBe(true);
  expect((await define('id: a, type: agent, instruction: 给出文字')).ok).toBe(true);
  const running = call('workflow_run', { id: 'sample' });
  await h.deliveryTurn('replied', { reply: '已完成' });
  expect((await running).status).toBe('success');
  expect(h.delivered[1].message.oneWay).toBeUndefined();
  expect(info.mock.calls.filter(([line]) => line.includes('结果不交回'))).toEqual([
    [expect.stringContaining(h.delivered[0].message.sessionId)],
  ]);
});

it('停下子代理，已送到网关尚未开轮的任务不能继续执行', async () => {
  const { h, call } = await setup();
  const { id } = await call('subagent_create', { task: '整理' });
  const pending = call('subagent_stop', { id });
  await h.tick();
  expect(h.aborted.map(a => a.sessionId)).toContain(id);
  // 夹具的 abort 只记录调用。没拦住开轮时，还要看插件是否在这次开轮时叫停了它。
  const prior = h.aborted.length;
  const ran = await h.deliveryTurn();
  const stoppedOnOpen = h.aborted.slice(prior).some(a => a.sessionId === id);
  expect([(await pending).message, ran && !stoppedOnOpen]).toEqual(['已停止', false]);
});

async function withBackground(nested = false) {
  const { h, child, root, call } = await setup();
  const owner = nested ? await h.sm.createChildSession(child.id, { name: '孙代理' }) : child;
  fakeTime();
  const tasks = new BackgroundTasks({
    logger: silentLogger(),
    events: h.host.events.use,
    limits: { maxWaitSeconds: 600, maxPerSession: 4 },
    signal: new AbortController().signal,
    gateway: { present: true },
  });
  h.host.provide.use(backgroundTasks, tasks);
  const end = deferred();
  await h.turn(owner.id, 'silent', {
    message: { source: 'bg:prior' },
    during: async turnId => {
      const ctx = { sessionId: owner.id, people: [], turnId, callId: 'call', inbound: { source: 'bg:prior' } };
      const admitted = tasks.admit(ctx, {}, { waitSeconds: 0, immediate: true });
      if (typeof admitted === 'string') throw new Error(admitted);
      await tasks.run(admitted, {
        tool: 'sample',
        args: {},
        ctx,
        awaitsJudgment: false,
        approve: async () => ({ ok: true }),
        invoke: async () => {
          await end.promise;
          return { content: '完成' };
        },
      });
    },
  });
  const finish = async () => {
    end.resolve();
    await h.tick();
    await tasks.close();
  };
  return { h, child, root, tasks, call, finish };
}

it.each([false, true])('后台任务三秒仍在跑时不能回已停止，任务属于孙代理为 %s', async nested => {
  const { child, tasks, call, finish } = await withBackground(nested);
  try {
    const pending = call('subagent_stop', { id: child.id });
    await vi.advanceTimersByTimeAsync(3001);
    const result = await pending;
    expect(tasks.list()[0].status).toBe('running');
    expect(result).toMatchObject({ status: 'active', message: expect.stringContaining('还没停下') });
    expect(result.message).not.toContain('会通知');
  } finally {
    await finish();
  }
});

it('后台任务未停下时，同次停止已放掉的送达仍不再通知', async () => {
  const { h, child, root, call, finish } = await withBackground();
  const before = h.notices.length;
  try {
    await h.turn(root.id, 'replied', {
      during: async () => {
        await call('session_send', { to: child.id, message: '继续' });
        const stopping = call('subagent_stop', { id: child.id });
        await h.tick();
        await h.dropDelivery();
        await vi.advanceTimersByTimeAsync(3001);
        expect((await stopping).status).toBe('active');
      },
    });
    await h.tick();
    expect(h.notices).toHaveLength(before);
  } finally {
    await finish();
  }
});

it('结束通知轮转出的后台任务正常完成后，已过期的子会话应回收', async () => {
  const { h, child, tasks, finish } = await withBackground();
  await vi.advanceTimersByTimeAsync(hour + 1);
  expect(h.sm.getSession(child.id)).toBeDefined();
  await finish();
  expect(tasks.list()[0].status).toBe('completed');
  await vi.advanceTimersByTimeAsync(hour + 1);
  expect(!!h.sm.getSession(child.id)).toBe(false);
});

it('子代理先提交成功，停止期间才交回的正常回复仍应通知', async () => {
  const { h, root, call } = await setup();
  await h.turn(root.id, 'replied', {
    during: async () => {
      const { id } = await call('subagent_create', { task: '查资料' });
      const delivery = await h.pending();
      const completed = deferred(),
        release = deferred();
      delivery.settle(async () => {
        await h.turn(id, 'replied', { reply: '已查到', message: delivery.message });
        completed.resolve();
        await release.promise;
      });
      await completed.promise;
      const waiting = await call('subagent_wait', { ids: [id], timeout_seconds: 0 });
      const stop = call('subagent_stop', { id });
      await h.tick();
      release.resolve();
      expect((await stop).status).toBe('completed');
      expect(waiting.subagents[0].status).toBe('active');
    },
  });
  await h.tick();
  expect(h.notices.map(m => m.content).join('')).toContain('已查到');
});

async function dispatchPair(name?: string) {
  const { h, ctx } = await setup();
  const sessionId = 'injected';
  expect(h.sm.getSession(sessionId)).toBeUndefined();
  const caller = { ...ctx, sessionId, inbound: { source: 'scheduler:job' } };
  return Promise.all(['甲', '乙'].map(task => h.call('subagent_create', { task, name }, caller)));
}

it('尚未建档的注入会话并行派两名子代理，应各得一个名字', async () => {
  const children = await dispatchPair();
  expect(children.map(c => c.name).sort()).toEqual(['general-1', 'general-2']);
});

it('同一次运行的前序节点销毁后，晚建且首轮没报用量的节点不能丢掉共享预算', async () => {
  const { h, call } = await setup({
    files: {
      'workflows/flow.yaml':
        'id: flow\ntrigger: {type: manual}\nnodes:\n  - {id: a, type: agent, instruction: 一}\n  - {id: b, type: agent, instruction: 二, deps: [a]}',
    },
    config: { maxTokens: 100 },
  });
  const running = call('workflow_run', { id: 'flow' });
  await vi.waitFor(() => expect(h.delivered).toHaveLength(1));
  const a = h.delivered[0].message.sessionId;
  await h.deliveryTurn('replied', { during: () => h.usage(a, 90) });
  await vi.waitFor(() => expect(h.delivered).toHaveLength(2));
  const b = h.delivered[1].message.sessionId;
  expect(h.sm.getSession(b)?.metadata?.subagent).toMatchObject({ used: 90 });
  await h.deliveryTurn('error', { error: '模型还未返回用量' });
  expect((await running).status).toBe('failed');
  await h.sm.deleteSession(a);
  await app.plugins.reload(subagent.name);
  await h.turn(b, 'replied', { during: () => h.usage(b, 10) });
  expect(h.sm.getSession(b)?.metadata?.subagent).toMatchObject({ exhausted: true });
});

it('父会话建档期间，两个显式同名的派发只能成功一个', async () => {
  const results = await dispatchPair('查找');
  expect(results.filter(r => r.id)).toHaveLength(1);
  expect(results.find(r => r.error)?.error).toContain('已有叫 查找');
});

it('等待停止期间子代理被删，回执说明目标不存在', async () => {
  const { h, call } = await setup();
  const { id } = await call('subagent_create', { task: '等待' });
  const result = call('subagent_stop', { id });
  await h.tick();
  await h.sm.deleteSession(id);
  await h.dropDelivery();
  expect((await result).error).toContain('不存在');
});

it('送达被放掉时，另一个回合仍在跑的子代理继续占名额', async () => {
  const { h, call } = await setup({ config: { maxConcurrent: 1 } });
  const { id } = await call('subagent_create', { task: '整理' });
  await h.turn(id, 'silent', {
    during: async () => {
      await h.dropDelivery();
      expect((await call('subagent_create', { task: '查找' })).error).toContain('同时在跑');
    },
  });
});

it('停下一个子代理只撤下它没做完的结果，它先前做完的与其他子代理的中止仍通知', async () => {
  const { h, root, call } = await setup();
  const first = await call('subagent_create', { task: '整理' });
  const other = await call('subagent_create', { task: '查找' });
  await h.turn(root.id, 'replied', {
    during: async () => {
      await h.deliveryTurn('replied', { reply: '做完一件' });
      await call('session_send', { to: first.id, message: '接着做' });
      const stop = call('subagent_stop', { id: first.id });
      await h.tick();
      await h.deliveryTurn('aborted');
      await h.dropDelivery();
      expect((await stop).message).toBe('已停止');
    },
  });
  await h.tick();
  expect(h.notices.flatMap(m => m.hostNotice?.id?.split(','))).toEqual([first.id, other.id]);
});

it('停下产生的唯一一份结果不会在父会话交回时再发', async () => {
  const { h, root, call } = await setup();
  await h.turn(root.id, 'replied', {
    during: async () => {
      const { id } = await call('subagent_create', { task: '查找' });
      const stop = call('subagent_stop', { id });
      await h.tick();
      await h.dropDelivery();
      expect((await stop).message).toBe('已停止');
    },
  });
  await h.tick();
  expect(h.notices).toHaveLength(0);
});

it('子会话在建档期间被删除时不派任务，下一次派发能复用名额和名字', async () => {
  const { h, call } = await setup({ config: { maxConcurrent: 1 } });
  const created = deferred<string>(),
    release = deferred();
  h.host.events.use.on('session:created', async s => {
    created.resolve(s.id);
    await release.promise;
  });
  const args = { name: '整理', task: '汇总' };
  const building = call('subagent_create', args);
  const id = await created.promise;
  await h.sm.deleteSession(id);
  release.resolve();
  expect(await building).toEqual({ error: `子代理不存在：${id}` });
  const next = await call('subagent_create', args);
  expect(next).toMatchObject({ status: 'active', name: args.name });
  expect(h.delivered.map(item => item.message.sessionId)).toEqual([next.id]);
  await h.deliveryTurn();
});

it('先建好的子代理不释放另一项仍在建档的并发名额', async () => {
  const { h, call } = await setup({ config: { maxConcurrent: 2 } });
  const release = deferred();
  h.host.events.use.on('session:created', async s => {
    if (s.name === '查找') await release.promise;
  });
  const a = call('subagent_create', { task: '整理' });
  const b = call('subagent_create', { task: '查找', name: '查找' });
  try {
    expect((await a).id).toBeDefined();
    expect((await call('subagent_create', { task: '核实' })).error).toContain('同时在跑');
  } finally {
    release.resolve();
    await b;
  }
});

it('停止子代理时忽略 id 两端空白，没跑过一轮时回会话状态', async () => {
  const { child, call } = await setup();
  expect(await call('subagent_stop', { id: ` ${child.id} ` })).toMatchObject({ id: child.id, status: child.status });
});
