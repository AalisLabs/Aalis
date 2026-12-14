import { afterEach, expect, it, vi } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { ReachService } from '../../packages/api-reach/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import authority from '../../packages/plugin-authority/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import { pageHost } from '../fixtures/page-host.js';
import { passingReach } from '../fixtures/reach.js';
import { callTool, StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { type SubagentHub, type SubagentHubOptions, startSubagentHub } from '../fixtures/subagent.js';
import { toolContext } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { medianTime } from '../helpers/median-time.js';

let app: App;
afterEach(async () => {
  vi.useRealTimers();
  await app?.stop();
});
async function setup(opts: SubagentHubOptions = {}) {
  const h = await startSubagentHub({
    reach: passingReach,
    config: { idleDeleteHours: 1 },
    ...opts,
  });
  app = h.app;
  const root = await h.sm.createSession({ name: '父会话' }, { createdFrom: 'webui' });
  const ctx = { sessionId: root.id, platform: 'webui', userId: 'console', inbound: {}, turnId: 'tp' };
  const child = await h.sm.createChildSession(root.id, { name: '子会话' });
  const call = (name: string, args: Record<string, unknown> = {}) => h.call(name, args, ctx);
  return { h, root, ctx, child, call };
}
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

it('卸载后不应从旧订阅向会话注入通知', async () => {
  const { h, child, call } = await setup();
  await h.turn(child.id, 'silent', {
    during: async () => {
      expect(await call('session_notify_idle', { to: child.id })).toEqual({ subscribed: true });
      await app.plugins.unload(subagent.name);
    },
  });
  h.idles.get(child.id)?.();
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

it('数组不是子代理 id，不应删除会话', async () => {
  const { h, child, call } = await setup();
  await call('subagent_delete', { id: [child.id] });
  expect(h.sm.getSession(child.id)?.id).toBe(child.id);
});

const manual = (node: string) => `id: sample\ntrigger: {type: manual}\nnodes: [{${node}}]`;
const wait = 'id: step, type: wait, seconds: 0';
it('两个文件声明同一标识，前者图有误也不能加载后者', async () => {
  const { call } = await setup({
    files: { 'workflows/a.yaml': manual('type: wait, seconds: 0'), 'workflows/b.yaml': manual(wait) },
  });
  expect((await call('workflow_list')).workflows).toEqual([]);
});

it('字符串 false 不得打开一次性定时编排', async () => {
  const { call, h } = await setup({
    files: {
      'workflows/a.yaml': `id: sample\nenabled: "false"\ntrigger: {type: once, runAt: "2000-01-01T00:00:00Z"}\nnodes: [{${wait}}]`,
    },
  });
  await h.tick();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect((await call('workflow_get_runs')).runs).toEqual([]);
});

it('编排发给不存在的会话应失败', async () => {
  const { call, h } = await setup({ plugins: [authority] });
  const yaml = manual('id: step, type: send-message, sessionId: missing, content: 追问');
  expect((await call('workflow_define', { yaml, persist: false })).ok).toBe(true);
  const run = await call('workflow_run', { id: 'sample' });
  if (h.delivered.length) await h.dropDelivery();
  expect([run.status, h.delivered.length]).toEqual(['failed', 0]);
  expect(run.nodes[0].error).toContain('目标会话不存在');
});

it('编排不能在并发已满的树里再启动空闲的子代理', async () => {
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

it.each(['保存', '删除'])('重载前开始的%s不能抹掉重载后的运行历史', async action => {
  const entered = deferred(),
    release = deferred();
  const { h, call } = await setup({
    files: { 'workflows/a.yaml': manual(wait), 'workflows/late.yaml': manual(wait).replace('sample', 'late') },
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
            input: { yaml: manual(wait).replace('sample', 'late') },
          });
    await entered.promise;
    await app.plugins.reload(subagent.name);
    const run = await call('workflow_run', { id: 'sample' });
    expect(run.status).toBe('success');
    const stored = () =>
      JSON.parse(String(h.files.get('pluginData:/subagent/workflow-runs.json'))).runs.map(
        (r: { runId: string }) => r.runId,
      );
    await h.tick();
    expect(stored()).toContain(run.runId);
    release.resolve();
    expect((await pending).status).toBe(500);
    await h.tick();
    expect(stored()).toContain(run.runId);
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

it('概况统计一天内的所有已保存运行，不应只看最近两百次', async () => {
  const { h } = await setup({
    config: { maxRuns: 300 },
    uris: {
      'pluginData:/subagent/workflow-runs.json': JSON.stringify({
        runs: Array.from({ length: 201 }, (_, i) => ({
          runId: `run-${i}`,
          workflowId: 'sample',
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
  const result = await call('workflow_define', { yaml: manual(wait).replace('manual', 'mannual') });
  expect(result.ok).not.toBe(true);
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
  expect((await call('workflow_define', { yaml })).ok).not.toBe(true);
});

it('工作流 id 写成数组不应删除持久化的定义', async () => {
  const { call, h } = await setup({ files: { 'workflows/a.yaml': manual(wait) } });
  expect((await call('workflow_remove', { id: ['sample'] })).error).toContain('id 须为文字');
  expect(h.files.has('self:/subagent/workflows/a.yaml')).toBe(true);
});

it('文件系统忽略大小写时，无显式 id 的文件也不能被另一条覆盖', async () => {
  const path = 'self:/subagent/workflows/daily.yaml';
  const original = manual(wait).split('\n').slice(1).join('\n');
  const { h, call } = await setup({ files: { 'workflows/daily.yaml': original } });
  const backend = h.host.services.use.get(storage)!;
  const read = backend.readFile.bind(backend),
    write = backend.writeFile.bind(backend);
  const canonical = (uri: string) => (uri.toLowerCase() === path ? path : uri);
  const reader = vi.spyOn(backend, 'readFile').mockImplementation((uri, encoding) => read(canonical(uri), encoding));
  const writer = vi
    .spyOn(backend, 'writeFile')
    .mockImplementation((uri, data, opts) => write(canonical(uri), data, opts));
  try {
    expect((await call('workflow_list')).workflows[0].id).toBe('daily');
    const out = await call('workflow_define', { yaml: manual(wait).replace('sample', 'Daily') });
    expect(out.error).toContain('已被工作流 daily 占用');
    expect([out.ok === true, h.files.get(path) === original]).toEqual([false, true]);
  } finally {
    reader.mockRestore();
    writer.mockRestore();
  }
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
    getDefinitions: () => [h.registered.get('workflow_remove')?.definition],
  });
  Object.assign(h.mem, { saveMessage: async () => {} });
  await app.plugins.register(stepModelPlugin(model));
  await app.plugins.register(archive);
  await app.plugins.register(agentPlugin);
  const runtime = h.host.services.use.get(agent);
  if (!runtime) throw new Error('agent 未激活');
  return runtime;
}

it('节点子会话调用删除所属编排时不能等待自己结束', async () => {
  const { h } = await setup({
    withoutAgent: true,
    files: { 'workflows/a.yaml': manual('id: step, type: agent, instruction: 检查') },
  });
  const anchor = await h.sm.createSession({ name: 'sample', metadata: { subagent: { workflow: 'sample' } } });
  const node = await h.sm.createChildSession(anchor.id, {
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
  const stopping = vi.spyOn(queues, 'stopAll');
  let ended = false;
  const pending = runtime
    .handleMessage({ sessionId: node.id, platform: 'webui', userId: 'console', content: '删除本编排' })
    .then(() => {
      ended = true;
    });
  await h.tick();
  await h.tick();
  try {
    expect(h.executed.map(c => c.name)).toContain('workflow_remove');
    expect(h.sm.getSession(node.id)).toBeDefined();
    const waitingForSelf =
      stopping.mock.calls.some(([ids]) => ids.includes(node.id)) && queues.sessions().includes(node.id);
    expect({ waitingForSelf, ended }).toEqual({ waitingForSelf: false, ended: true });
  } finally {
    // 断言已经完成，单独放行这轮以免互等阻塞测试环境拆卸。
    const turn = opened.mock.calls[0]?.[0];
    if (turn && !ended) queues.release(turn, true);
    await pending;
    opened.mockRestore();
    stopping.mockRestore();
  }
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
  settle(() => runtime.handleMessage(message).then(ended.resolve, ended.reject));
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

it('编排工具只接收参数表声明的类型，拒绝时不保存也不执行', async () => {
  const { call } = await setup();
  for (const args of [{ yaml: [manual(wait)] }, { yaml: manual(wait), persist: 'false' }])
    expect((await call('workflow_define', args)).error).toContain('yaml 须为文字');
  expect((await call('workflow_list')).workflows).toEqual([]);
  await call('workflow_define', { yaml: manual(wait), persist: false });
  for (const args of [{ id: ['sample'] }, { id: 'sample', vars: [] }])
    expect((await call('workflow_run', args)).error).toContain('id 须为文字');
  for (const args of [{ workflowId: [] }, { limit: '2' }, { limit: NaN }])
    expect((await call('workflow_get_runs', args)).error).toBeTruthy();
  expect((await call('workflow_get_runs')).runs).toEqual([]);
});

it('定义、节点或触发器字段类型不符时不登记编排', async () => {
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
    { trigger: { type: 'event', event: ' ' } },
    { trigger: { type: 'event', event: 'evt', filter: [] } },
    { trigger: { type: 'once', runAt: 1 } },
    { nodes: [] },
  ]) {
    const result = await call('workflow_define', { yaml: JSON.stringify({ ...def, ...fields }), persist: false });
    expect(result.error, JSON.stringify(fields)).toBeTruthy();
  }
  for (const trigger of [
    { type: 'cron', expr: ['* * * * *'] },
    { type: 'event', event: 1 },
  ]) {
    const result = await call('workflow_define', { yaml: JSON.stringify({ ...def, trigger }), persist: false });
    expect(result.error).toContain('触发器类型或字段无效');
  }
  expect((await call('workflow_define', { yaml: JSON.stringify({ ...def, nodes: { length: 1 } }) })).error).toContain(
    '定义不合法',
  );
  for (const node of [
    'type: tool, tool: list, args: []',
    'type: agent, instruction: 任务, sessionId: []',
    'type: agent, instruction: 任务, subagent: {}',
  ])
    expect((await call('workflow_define', { yaml: manual(`id: n, ${node}`), persist: false })).error).toBeTruthy();
  expect((await call('workflow_list')).workflows).toEqual([]);
});

it.each(['workflow_define', 'workflow_remove'])('在写入判定期间重载，%s 不再改动定义文件', async tool => {
  const entered = deferred(),
    release = deferred();
  const { call, h } = await setup({
    reach: {
      forCall: async () => ({
        require: async () => {
          entered.resolve();
          await release.promise;
          return { allowed: true };
        },
      }),
    } as unknown as ReachService,
    files: { 'workflows/a.yaml': manual(wait) },
  });
  const pending = call(
    tool,
    tool === 'workflow_remove' ? { id: 'sample' } : { yaml: manual(wait).replace('sample', 'late') },
  );
  await entered.promise;
  await app.plugins.reload(subagent.name);
  release.resolve();
  expect((await pending).error).toBeTruthy();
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
