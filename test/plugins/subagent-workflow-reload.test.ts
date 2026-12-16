import { afterEach, expect, it, vi } from 'vitest';
import type { App } from '../../packages/core/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import { type SubagentHubOptions, startWorkflowSession } from '../fixtures/subagent.js';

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

it('同名创建后立即删除，删除按排到时的状态判定；失败的写入不挡住后面的写入', async () => {
  const { h, call } = await setup();
  const results = await Promise.all([
    call('workflow_define', { yaml: yaml('sample').replace('seconds: 0', 'seconds: -1') }),
    call('workflow_define', { yaml: yaml('sample') }),
    call('workflow_remove', { id: 'sample' }),
  ]);
  expect(results).toMatchObject([{ error: expect.any(String) }, { ok: true }, { ok: true }]);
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
  await call('workflow_run', { id: 'a' });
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
  await run('a');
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
    expect((await call('workflow_define', { yaml: text, persist: false })).ok).not.toBe(true);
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
