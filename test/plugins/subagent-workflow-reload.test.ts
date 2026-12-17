import { afterEach, expect, it, vi } from 'vitest';
import { storage } from '../../packages/api-storage/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import { type SubagentHubOptions, startWorkflowSession } from '../fixtures/subagent.js';
import { holdStep } from '../helpers/hold-step.js';

let app: App;
afterEach(async () => {
  vi.useRealTimers();
  await app?.stop();
});

async function setup(options?: SubagentHubOptions) {
  const session = await startWorkflowSession('父', options);
  app = session.h.app;
  return session;
}

const yaml = (id: string) => `id: ${id}\ntrigger: {type: manual}\nnodes: [{id: step, type: wait, seconds: 0}]`;
it.each(['{x: &x [*x]}', '{x: [.inf]}'])('定义入口拒绝不能原样存进 JSON 的变量 %s', async vars => {
  const { h, call } = await setup();
  const result = await call('workflow_define', { yaml: `${yaml('invalid')}\nvars: ${vars}` });
  expect(result.error).toBeDefined();
  expect(h.files.has('self:/subagent/workflows/invalid.yaml')).toBe(false);
});

it.each([
  'trigger: {type: event, event: "scheduler:job:start", filter: &f {key: *f}}',
  'trigger: {type: event, event: "scheduler:job:start", filter: {key: .nan}}',
  'nodes: [{id: step, type: tool, tool: demo, args: {x: [.inf]}}]',
])('定义入口与重载都拒绝不能原样存进 JSON 的字段 %s', async field => {
  const { h, call } = await setup();
  const bad = yaml('bad').replace(field.startsWith('trigger') ? /trigger:.*/ : /nodes:.*/, field);
  expect((await call('workflow_define', { yaml: yaml('ok') })).ok).toBe(true);
  expect((await call('workflow_define', { yaml: bad })).error).toContain('定义不合法');
  expect(h.files.has('self:/subagent/workflows/bad.yaml')).toBe(false);
  h.files.set('self:/subagent/workflows/bad.yaml', bad);
  await app.plugins.reload(subagent.name);
  expect((await call('workflow_list')).workflows).toMatchObject([{ id: 'ok' }]);
});

it('定义工具对解析失败的 YAML 返回解析原因，未登记编排', async () => {
  const { call } = await setup();
  expect((await call('workflow_define', { yaml: 'id: [' })).error).toMatch(/^YAML 解析失败: .+/);
  expect((await call('workflow_list')).workflows).toEqual([]);
});

it('同一毫秒并行新建的无 id 编排各有自己的文件，重载后都能找到', async () => {
  const { h, call } = await setup();
  vi.useFakeTimers({ toFake: ['Date'] });
  const saved = await Promise.all(
    ['甲', '乙'].map(name =>
      call('workflow_define', {
        yaml: yaml('sample').replace('id: sample', `name: ${name}`),
      }),
    ),
  );
  for (const { id } of saved) {
    expect(id).toMatch(/^wf-[0-9a-f-]{36}$/);
    expect(h.files.has(`self:/subagent/workflows/${id}.yaml`)).toBe(true);
  }
  await app.plugins.reload(subagent.name);
  expect((await call('workflow_list')).workflows.map((w: { name: string }) => w.name).sort()).toEqual(['乙', '甲']);
});

it('重载发生在定义文件写入中时，保存成功，重载后的节点使用这次的定义者', async () => {
  const { h, call } = await setup();
  const backend = h.host.services.use.get(storage)!;
  const write = backend.writeFile.bind(backend);
  const definition = holdStep();
  const history = holdStep();
  const paused = vi.spyOn(backend, 'writeFile').mockImplementation(async (uri, data, options) => {
    if (uri.endsWith('/fresh.yaml')) await definition.wait();
    if (uri.endsWith('/workflow-runs.json')) await history.wait();
    return write(uri, data, options);
  });
  try {
    const pending = call('workflow_define', {
      yaml: yaml('fresh').replace('wait, seconds: 0', 'agent, instruction: 取数'),
    });
    await definition.entered;
    const reload = app.plugins.reload(subagent.name);
    await h.tick();
    expect(h.files.has('self:/subagent/workflows/fresh.yaml')).toBe(false);
    definition.release();
    await Promise.race([history.entered, reload]);
    const early = await Promise.race([Promise.resolve(reload).then(() => true), h.tick().then(() => false)]);
    history.release();
    const result = await pending;
    await reload;
    expect(early).toBe(false);
    const running = call('workflow_run', { id: 'fresh' });
    await h.deliveryTurn();
    expect((await running).status).toBe('success');
    expect(h.delivered[0].message.people).toEqual([{ platform: 'webui', userId: 'console' }]);
    expect(result.ok).toBe(true);
  } finally {
    definition.release();
    history.release();
    paused.mockRestore();
  }
});

it('核对归属时存储拒绝读取，删除操作保留文件和已载入的定义', async () => {
  const file = 'workflows/sample.yaml';
  const definition = yaml('sample');
  const { h, call } = await setup({ files: { [file]: definition } });
  const backend = h.host.services.use.get(storage)!;
  vi.spyOn(backend, 'readFile').mockRejectedValueOnce(Object.assign(new Error('读取被拒绝'), { code: 'EACCES' }));
  await expect(call('workflow_remove', { id: 'sample' })).rejects.toThrow('读取被拒绝');
  expect(h.files.get(`self:/subagent/${file}`)).toBe(definition);
  expect((await call('workflow_list')).workflows).toMatchObject([{ id: 'sample' }]);
});

it('检查新定义文件归属时停用，插件不开始写入', async () => {
  const { h, call } = await setup();
  const backend = h.host.services.use.get(storage)!;
  const read = backend.readFile.bind(backend);
  const ownership = holdStep();
  const paused = vi.spyOn(backend, 'readFile').mockImplementation(async (uri, encoding) => {
    if (uri.endsWith('/late.yaml')) await ownership.wait();
    return read(uri, encoding);
  });
  try {
    const refused = expect(call('workflow_define', { yaml: yaml('late') })).rejects.toThrow();
    await ownership.entered;
    const disable = app.plugins.disable(subagent.name);
    await h.tick();
    ownership.release();
    await disable;
    await refused;
    expect(h.files.has('self:/subagent/workflows/late.yaml')).toBe(false);
  } finally {
    ownership.release();
    paused.mockRestore();
  }
});

it('原文件移走后并发补写与同路径新建，只有先提交的定义保存成功并在重载后保留', async () => {
  const { h, call } = await setup({ files: { 'workflows/a.yaml': yaml('sample') } });
  expect(h.files.delete('self:/subagent/workflows/a.yaml')).toBe(true);
  const backend = h.host.services.use.get(storage)!;
  const write = backend.writeFile.bind(backend);
  const saving = holdStep();
  const paused = vi.spyOn(backend, 'writeFile').mockImplementationOnce(async (uri, data, options) => {
    await saving.wait();
    return write(uri, data, options);
  });
  try {
    const first = call('workflow_define', { yaml: yaml('sample') });
    await saving.entered;
    const second = expect(call('workflow_define', { yaml: yaml('a') })).rejects.toThrow('已被工作流 sample 占用');
    await h.tick();
    saving.release();
    expect(await first).toMatchObject({ ok: true, id: 'sample' });
    await second;
    await app.plugins.reload(subagent.name);
    expect((await call('workflow_list')).workflows).toMatchObject([{ id: 'sample' }]);
  } finally {
    saving.release();
    paused.mockRestore();
  }
});

it.each([true, false])('同一编排依次保存和删除，文件、列表与定时触发一致，先保存为 %s', async saveFirst => {
  const { h, call } = await setup({ files: { 'workflows/sample.yaml': yaml('sample') } });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const trigger = `type: once, runAt: "${new Date(Date.now() + 1000).toISOString()}"`;
  const save = () => call('workflow_define', { yaml: yaml('sample').replace('type: manual', trigger) });
  const remove = () => call('workflow_remove', { id: 'sample' });
  const results = await Promise.all(saveFirst ? [save(), remove()] : [remove(), save()]);
  expect(results).toMatchObject([{ ok: true }, { ok: true }]);
  expect(h.files.has('self:/subagent/workflows/sample.yaml')).toBe(!saveFirst);
  const definitions = saveFirst ? [] : [{ id: 'sample', trigger: { type: 'once' } }];
  expect((await call('workflow_list')).workflows).toMatchObject(definitions);
  await vi.advanceTimersByTimeAsync(1100);
  expect((await call('workflow_get_runs')).runs).toHaveLength(saveFirst ? 0 : 1);
  expect(Object.keys(JSON.parse(h.storedRuns()).onceFired)).toEqual(saveFirst ? [] : ['sample']);
  await app.plugins.reload(subagent.name);
  expect((await call('workflow_list')).workflows).toMatchObject(definitions);
});

it('失败的写入不挡住后面的写入；删除按排到时的状态判定', async () => {
  const { h, call } = await setup();
  const results = await Promise.allSettled([
    call('workflow_define', { yaml: yaml('sample').replace('seconds: 0', 'seconds: -1') }),
    call('workflow_define', { yaml: yaml('sample') }),
  ]);
  expect(results).toMatchObject([{ status: 'rejected' }, { status: 'fulfilled', value: { ok: true } }]);
  // 两次删除交判定时它都在，排在后面的那次轮到时它已不在
  const removed = await Promise.all([
    call('workflow_remove', { id: 'sample' }),
    call('workflow_remove', { id: 'sample' }),
  ]);
  expect(removed).toEqual([
    { ok: true, message: '已删除' },
    { ok: false, message: '不存在' },
  ]);
  expect(h.files.has('self:/subagent/workflows/sample.yaml')).toBe(false);
  expect((await call('workflow_list')).workflows).toEqual([]);
});

it('含循环 YAML 引用的定义不能使之后无关的运行记录无法保存', async () => {
  const files = {
    'workflows/a.yaml': `${yaml('a')}\nvars: {x: &x [*x]}`,
    'workflows/b.yaml': yaml('b'),
  };
  const { h, call } = await setup({ files });
  const control = await call('workflow_run', { id: 'b' });
  await h.tick();
  expect(h.storedRuns()).toContain(control.runId);
  await expect(call('workflow_run', { id: 'a' })).rejects.toThrow();
  const b = await call('workflow_run', { id: 'b' });
  expect(b.status).toBe('success');
  await h.tick();
  expect(h.storedRuns()).toContain(b.runId);
});

it('同目录有循环变量的定义，手动执行过的 once 在重载后仍不再触发', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const date = new Date(Date.now() + 10000).toISOString();
  const files = {
    'workflows/a.yaml': `${yaml('a')}\nvars: {x: &x [*x]}`,
    'workflows/b.yaml': yaml('b').replace('type: manual', `type: once, runAt: "${date}"`),
  };
  const { h, call } = await setup({ files });
  const run = async (id: string) => {
    const pending = call('workflow_run', { id });
    await vi.advanceTimersByTimeAsync(5);
    return pending;
  };
  await expect(call('workflow_run', { id: 'a' })).rejects.toThrow();
  expect((await run('b')).status).toBe('success');
  await h.tick();
  await app.plugins.reload(subagent.name);
  await vi.advanceTimersByTimeAsync(11000);
  const result = await call('workflow_get_runs', { workflowId: 'b' });
  expect(result.runs.map((r: { triggerSource: string }) => r.triggerSource)).toEqual(['manual:tool']);
});

it('降低 maxRuns 重载时，读回的历史应遵守新条数上限', async () => {
  const runs = Array.from({ length: 15 }, (_, i) => ({
    runId: `r${i}`,
    workflowId: 'sample',
    triggerSource: 'manual:tool',
    status: 'success',
    startedAt: 100 + i,
    finishedAt: 100 + i,
    nodes: [],
    vars: {},
  }));
  const { h, call } = await setup({
    config: { maxRuns: 10 },
    uris: {
      'pluginData:/subagent/workflow-runs.json': JSON.stringify({ runs }),
    },
  });
  const result = await call('workflow_get_runs', { limit: 20 });
  expect(result.runs.map((r: { runId: string }) => r.runId)).toEqual(
    runs
      .slice(-10)
      .reverse()
      .map(r => r.runId),
  );
  await call('workflow_define', { yaml: yaml('sample') }); // 再次落盘仍按写入顺序保存，查询不改变裁剪顺序
  const stored = JSON.parse(h.storedRuns());
  expect(stored.runs).toEqual(runs.slice(-10));
});

it('编排定义不能把负等待和负超时当成可以执行的时限', async () => {
  const { call } = await setup();
  const invalid = ['type: wait, seconds: -10', 'type: agent, instruction: 工作, timeoutSeconds: -1'];
  for (const item of invalid) {
    const text = yaml('timing').replace('type: wait, seconds: 0', item);
    await expect(call('workflow_define', { yaml: text, persist: false })).rejects.toThrow();
    expect((await call('workflow_define', { yaml: text.replace(/-\d+/, '0'), persist: false })).ok).toBe(true);
  }
});

it('运行时传入的同名变量覆盖定义值，其他默认值随运行保存', async () => {
  const { h, call } = await setup({ files: { 'workflows/vars.yaml': `${yaml('vars')}\nvars: {a: 1, b: 2}` } });
  const run = await call('workflow_run', { id: 'vars', vars: { b: 3 } });
  await h.tick();
  const { runs } = JSON.parse(h.storedRuns());
  expect(runs).toMatchObject([{ runId: run.runId, vars: { a: 1, b: 3 } }]);
});
