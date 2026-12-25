import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginDirStorage } from '../../packages/api-storage/src/index.js';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import { RunStore } from '../../packages/plugin-subagent/src/workflow/persistence.js';
import type { WorkflowRun } from '../../packages/plugin-subagent/src/workflow/spec.js';
import { resolveText, type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import { formatTimeLabel } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { registerWorkflowDependencies } from '../fixtures/workflow.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 工作流页：新建或覆盖是带输入的动作（粘贴完整 YAML），「查看 YAML」是定义表格的详情，启用与停用按行状态显示，按定义文件此刻的
// 内容只改启用这一项，文件用不了时报错、不写；只在内存里的定义（含覆盖了写过文件的那一份的）启停只改内存，不写文件、不记定义者。
// 定义表列出
// 定义者，没有定义者的（如手写进定义目录的）写「匿名」。运行表里在跑的运行能「取消运行」（要确认），取消之后照常收尾、留在表里；
// 在跑的不在最近 50 次里也列出，运行历史按上限裁剪时也不裁，运行已经记下终态之后点取消回已经结束。进程没有正常退出时留下的
// 「运行中」载入时收口成被打断。概况的 24 小时失败只数失败的。
// 运行、定义与删除都推 invalidate；删除不存在的回错误。真 storage-local + 真 tools + webui-server 的真实登记表；工具经放行一切的
// 执行守卫调。
// ════════════════════════════════════════════════════════════

const MANUAL_YAML = `id: zz-manual
name: 手动计数
description: 每次运行计一次
trigger:
  type: manual
nodes:
  - id: a
    type: wait
    seconds: 0
`;

/** 停在一小时的等待里：运行一直在跑，直到被取消 */
const SLOW_YAML = `id: zz-slow
name: 慢的
trigger:
  type: manual
nodes:
  - id: w
    type: wait
    seconds: 3600
`;

/** 每小时按触发器跑一次：写进了文件的话，重启后照样载入、到点就跑 */
const MEMORY_YAML = `id: zz-memory
trigger:
  type: interval
  seconds: 3600
nodes:
  - id: w
    type: wait
    seconds: 0
`;

let base: string;
let app: App;
let pages: PageHost;

const defsDir = () => join(base, 'self', 'subagent', 'workflows');

/** 启动之前写进运行历史文件的几条运行 */
function storedRuns(...runs: WorkflowRun[]): void {
  mkdirSync(join(base, 'state', 'plugins', 'subagent'), { recursive: true });
  writeFileSync(join(base, 'state', 'plugins', 'subagent', 'workflow-runs.json'), JSON.stringify({ runs }));
}

/** 落盘的一次 zz-manual：一分钟前开始，结束了的一秒后结束 */
const storedRun = (runId: string, status: WorkflowRun['status']): WorkflowRun => {
  const startedAt = Date.now() - 60_000;
  return {
    runId,
    workflowId: 'zz-manual',
    status,
    triggerSource: 'manual',
    startedAt,
    ...(status === 'running' ? {} : { finishedAt: startedAt + 1000 }),
    vars: {},
    nodes: [],
  };
};

async function boot(config: Record<string, unknown> = {}) {
  app = new App({ logger: silentLogger() });
  await registerHubs(app);
  pages = pageHost();
  await registerWorkflowDependencies(app, pages, base);
  await app.plugins.register(subagentPlugin, config);
  const tools = app.bind({ tools: toolsService }).tools.use;
  tools.setExecutionGuard(async () => ({ ok: true }));
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    JSON.parse((await tools.execute(name, args, toolRequest({ sessionId: 'internal', platform: 'internal' }))).content);
  /** 运行历史（交给模型的那一份），新的在前 */
  const runs = async (id?: string): Promise<Array<{ runId: string; status: string }>> =>
    (await call('workflow_get_runs', { limit: 500, ...(id && { id }) })).runs;
  return {
    call,
    runs,
    listed: async (): Promise<Array<{ id: string; enabled: boolean }>> => (await call('workflow_list')).workflows,
    /** 经工具跑一次（不等它结束），等它记进运行历史，回运行与它的 id */
    start: async (id: string) => {
      const run = call('workflow_run', { id });
      await expect.poll(async () => (await runs(id)).some(r => r.status === 'running')).toBe(true);
      const [{ runId }] = await runs(id);
      return { run, runId };
    },
    cancel: (runId: string) => pages.act('workflows', 'cancelRun', { rowKey: runId }),
  };
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'aalis-wf-page-'));
  mkdirSync(defsDir(), { recursive: true });
  writeFileSync(join(defsDir(), 'zz-manual.yaml'), MANUAL_YAML);
});

afterEach(async () => {
  await app.stop();
  pages.dispose();
  rmSync(base, { recursive: true, force: true });
});

const invalidated = (since: number) => pages.invalidations.slice(since);
const WHOLE_PAGE = { instance: '@aalis/plugin-subagent', pageKey: 'workflows' };

describe('工作流页', () => {
  it('过登记门槛；概况、定义表与运行表，选中一行在详情里看 YAML', async () => {
    await boot();
    expect(pages.logs).toEqual([]);
    expect(toSource(pages.view('workflows'))).toMatchObject({ title: '工作流', placement: 'plugin', icon: 'workflow' });
    expect(toSource(pages.view('workflows').content)).toContainEqual(
      expect.objectContaining({
        id: 'workflows',
        columns: expect.arrayContaining([{ key: 'definedBy', label: '定义者' }]),
      }),
    );
    expect(toSource(await pages.data('workflows', 'summary'))).toEqual([
      { label: '定义', value: 1 },
      { label: '启用', value: 1 },
      { label: '24 小时运行', value: 0 },
      { label: '24 小时失败', value: 0 },
    ]);
    expect(toSource(await pages.data('workflows', 'workflows'))).toEqual([
      {
        id: 'zz-manual',
        name: '手动计数',
        trigger: '手动',
        nodes: 1,
        status: { text: '启用' },
        enabled: true,
        disabled: false,
        description: '每次运行计一次',
        definedBy: '匿名',
      },
    ]);
    const yaml = await pages.data<string>('workflows', 'yaml', { rowKey: 'zz-manual' });
    expect(yaml).toMatch(/^```yaml\n/);
    expect(yaml).toContain('id: zz-manual');
    await expect(pages.data('workflows', 'yaml', { rowKey: 'zz-none' })).rejects.toThrow('500');
  });

  it('立即运行：成功回一句，开始与结束各推一次 invalidate，运行表里有这一次', async () => {
    await boot();
    const before = pages.invalidations.length;
    const reply = await pages.act('workflows', 'runWorkflow', { rowKey: 'zz-manual' });
    expect(reply.status).toBe(200);
    expect(toSource((reply.body as { message: string }).message)).toMatch(/^已运行 zz-manual，用时 \d+秒$/);
    expect(invalidated(before), '运行中与运行完都要让运行表重取').toEqual([WHOLE_PAGE, WHOLE_PAGE]);
    const runs = await pages.data<Array<Record<string, unknown>>>('workflows', 'runs');
    expect(toSource(runs)).toMatchObject([
      { workflowId: 'zz-manual', status: { text: '成功' }, triggerSource: 'manual:webui' },
    ]);
  });

  it('停用与启用：按行状态切换、改写定义文件，回一句并推 invalidate', async () => {
    const { listed } = await boot();
    const before = pages.invalidations.length;
    expect(toSource(await pages.act('workflows', 'disableWorkflow', { rowKey: 'zz-none' }))).toMatchObject({
      status: 500,
      body: { error: '工作流 zz-none 不存在' },
    });
    expect(await pages.act('workflows', 'disableWorkflow', { rowKey: 'zz-manual' })).toEqual({
      status: 200,
      body: { message: expect.objectContaining({ source: '已停用 zz-manual' }) },
    });
    expect(await listed()).toMatchObject([{ id: 'zz-manual', enabled: false }]);
    expect(readFileSync(join(defsDir(), 'zz-manual.yaml'), 'utf8')).toContain('enabled: false');
    expect(toSource(await pages.data('workflows', 'workflows'))).toMatchObject([
      { status: { text: '停用', state: 'inactive' }, enabled: false, disabled: true },
    ]);
    expect(await pages.act('workflows', 'enableWorkflow', { rowKey: 'zz-manual' })).toEqual({
      status: 200,
      body: { message: expect.objectContaining({ source: '已启用 zz-manual' }) },
    });
    expect(invalidated(before)).toContainEqual(WHOLE_PAGE);
  });

  it('载入之后在磁盘上改过的定义，停用时只改启用这一项：改的内容、注释与排版都留着，内存里随之换成文件此刻的定义', async () => {
    const { listed } = await boot();
    const edited = `# 每天跑一次
id:   zz-manual     # id 别改
name: 改过的名字
trigger: { type: manual }   # 先手动
nodes:
- id: a
  type: wait
  seconds: 0
- id: b    # 新加的一步
  type: wait
  deps: [a]
  seconds: 0
enabled: true   # 开着
`;
    writeFileSync(join(defsDir(), 'zz-manual.yaml'), edited);
    expect(toSource(await pages.act('workflows', 'disableWorkflow', { rowKey: 'zz-manual' }))).toEqual({
      status: 200,
      body: { message: '已停用 zz-manual' },
    });
    expect(readFileSync(join(defsDir(), 'zz-manual.yaml'), 'utf8')).toBe(
      edited.replace('enabled: true ', 'enabled: false '),
    );
    expect(await listed()).toMatchObject([{ id: 'zz-manual', name: '改过的名字', nodeCount: 2, enabled: false }]);
  });

  it.each([
    ['按行写', `# 说明\n${MANUAL_YAML}`, `# 说明\nenabled: false\n${MANUAL_YAML}`],
    [
      '整份缩进',
      '  id: zz-manual\n  trigger: { type: manual }\n  nodes: [{ id: a, type: wait, seconds: 0 }]\n',
      '  enabled: false\n  id: zz-manual\n  trigger: { type: manual }\n  nodes: [{ id: a, type: wait, seconds: 0 }]\n',
    ],
    [
      '写成 JSON',
      '{"id":"zz-manual","trigger":{"type":"manual"},"nodes":[{"id":"a","type":"wait","seconds":0}]}',
      '{enabled: false, "id":"zz-manual","trigger":{"type":"manual"},"nodes":[{"id":"a","type":"wait","seconds":0}]}',
    ],
    ['开头带字节顺序标记', `\uFEFF${MANUAL_YAML}`, `\uFEFFenabled: false\n${MANUAL_YAML}`],
  ])('定义文件没写启用这一项（%s）：停用时加上它，别的不动，重启后照样载入、停着', async (_, before, after) => {
    writeFileSync(join(defsDir(), 'zz-manual.yaml'), before);
    await boot();
    expect((await pages.act('workflows', 'disableWorkflow', { rowKey: 'zz-manual' })).status).toBe(200);
    expect(readFileSync(join(defsDir(), 'zz-manual.yaml'), 'utf8')).toBe(after);
    await app.stop();
    pages.dispose();
    const { listed } = await boot();
    expect(await listed()).toMatchObject([{ id: 'zz-manual', enabled: false }]);
  });

  it.each([
    ['删了', undefined, /不存在|ENOENT|no such file/],
    ['写到一半、解析不了', 'id: zz-manual\nnodes: [', /YAML|Flow|line/i],
    ['少了必填的', 'id: zz-manual\n', /缺少必填字段或字段类型不符/],
    ['清空了', '# 待写\n', /缺少必填字段或字段类型不符/],
  ])('定义文件此刻%s：停用报错，写明是哪个文件与原因，文件与内存都不动', async (_, damaged, reason) => {
    const { listed } = await boot();
    const file = join(defsDir(), 'zz-manual.yaml');
    if (damaged === undefined) rmSync(file);
    else writeFileSync(file, damaged);
    const reply = toSource(await pages.act('workflows', 'disableWorkflow', { rowKey: 'zz-manual' })) as {
      status: number;
      body: { error: string };
    };
    expect(reply.status).toBe(500);
    expect(reply.body.error).toContain('没有改动：定义文件 zz-manual.yaml 此刻用不了');
    expect(reply.body.error).toMatch(reason);
    expect(existsSync(file) ? readFileSync(file, 'utf8') : undefined).toBe(damaged);
    expect(await listed()).toMatchObject([{ id: 'zz-manual', enabled: true }]);
  });

  it('停用与启用紧挨着点：按先后各做一次，手改的内容都在', async () => {
    const { listed } = await boot();
    const edited = `${MANUAL_YAML.replace('手动计数', '改过的名字')}# 尾注\n`;
    writeFileSync(join(defsDir(), 'zz-manual.yaml'), edited);
    const replies = await Promise.all(
      ['disableWorkflow', 'enableWorkflow'].map(action => pages.act('workflows', action, { rowKey: 'zz-manual' })),
    );
    expect(replies.map(reply => reply.status)).toEqual([200, 200]);
    expect(readFileSync(join(defsDir(), 'zz-manual.yaml'), 'utf8')).toBe(`enabled: true\n${edited}`);
    expect(await listed()).toMatchObject([{ name: '改过的名字', enabled: true }]);
  });

  it('停用与覆盖撞在一起：后到的停用改的是覆盖之后的那一份', async () => {
    const { listed } = await boot();
    const yaml = MANUAL_YAML.replace('手动计数', '覆盖的名字');
    const replies = await Promise.all([
      pages.act('workflows', 'defineWorkflow', { input: { yaml, persist: true } }),
      pages.act('workflows', 'disableWorkflow', { rowKey: 'zz-manual' }),
    ]);
    expect(replies.map(reply => reply.status)).toEqual([200, 200]);
    expect(await listed()).toMatchObject([{ name: '覆盖的名字', enabled: false }]);
    expect(readFileSync(join(defsDir(), 'zz-manual.yaml'), 'utf8')).toMatch(/覆盖的名字[\s\S]*enabled: false/);
  });

  it('只在内存里的工作流停用、启用只改内存：定义目录里没有它的文件，定义者不写进运行历史文件', async () => {
    const { listed } = await boot();
    const define = await pages.act('workflows', 'defineWorkflow', { input: { yaml: MEMORY_YAML, persist: false } });
    expect(define.status).toBe(200);
    expect((await pages.act('workflows', 'disableWorkflow', { rowKey: 'zz-memory' })).status).toBe(200);
    expect(await listed()).toContainEqual(expect.objectContaining({ id: 'zz-memory', enabled: false }));
    expect((await pages.act('workflows', 'enableWorkflow', { rowKey: 'zz-memory' })).status).toBe(200);
    expect(await listed()).toContainEqual(expect.objectContaining({ id: 'zz-memory', enabled: true }));
    expect(toSource(await pages.data('workflows', 'workflows'))).toContainEqual(
      expect.objectContaining({ id: 'zz-memory', definedBy: 'webui:console' }),
    );
    // 停下之后运行历史的写入都已落盘
    await app.stop();
    expect(readdirSync(defsDir())).toEqual(['zz-manual.yaml']);
    const runs = join(base, 'state', 'plugins', 'subagent', 'workflow-runs.json');
    expect(existsSync(runs) ? readFileSync(runs, 'utf8') : '').not.toContain('zz-memory');
  });

  it('只在内存里的工作流停用、启用之后重启：不再载入', async () => {
    await boot();
    await pages.act('workflows', 'defineWorkflow', { input: { yaml: MEMORY_YAML, persist: false } });
    await pages.act('workflows', 'disableWorkflow', { rowKey: 'zz-memory' });
    await pages.act('workflows', 'enableWorkflow', { rowKey: 'zz-memory' });
    await app.stop();
    pages.dispose();
    const { listed } = await boot();
    expect((await listed()).map(def => def.id)).toEqual(['zz-manual']);
  });

  it('只在内存里的工作流再以写入磁盘的定义覆盖：之后的停用改写文件', async () => {
    await boot();
    await pages.act('workflows', 'defineWorkflow', { input: { yaml: MEMORY_YAML, persist: false } });
    await pages.act('workflows', 'defineWorkflow', { input: { yaml: MEMORY_YAML, persist: true } });
    expect((await pages.act('workflows', 'disableWorkflow', { rowKey: 'zz-memory' })).status).toBe(200);
    expect(readFileSync(join(defsDir(), 'zz-memory.yaml'), 'utf8')).toContain('enabled: false');
  });

  it('写过文件的工作流又以只在内存里的定义覆盖：停用、启用只改这份覆盖，原文件不变，重启后回到文件里的那一份与它的定义者', async () => {
    const { listed } = await boot();
    await pages.act('workflows', 'defineWorkflow', { input: { yaml: MANUAL_YAML, persist: true } });
    const stored = readFileSync(join(defsDir(), 'zz-manual.yaml'), 'utf8');
    const yaml = MANUAL_YAML.replace('name: 手动计数', 'name: 内存里的覆盖');
    await pages.act('workflows', 'defineWorkflow', { input: { yaml, persist: false } });
    expect((await pages.act('workflows', 'disableWorkflow', { rowKey: 'zz-manual' })).status).toBe(200);
    expect((await pages.act('workflows', 'enableWorkflow', { rowKey: 'zz-manual' })).status).toBe(200);
    expect(await listed()).toMatchObject([{ id: 'zz-manual', name: '内存里的覆盖', enabled: true }]);
    expect(readFileSync(join(defsDir(), 'zz-manual.yaml'), 'utf8')).toBe(stored);
    await app.stop();
    pages.dispose();
    const restarted = await boot();
    expect(await restarted.listed()).toMatchObject([{ id: 'zz-manual', name: '手动计数', enabled: true }]);
    expect(toSource(await pages.data('workflows', 'workflows'))).toMatchObject([{ definedBy: 'webui:console' }]);
  });

  it('同一毫秒从页面新建无 id、无名称的工作流，列表用各自的 id 作名称', async () => {
    await boot();
    const yaml = MANUAL_YAML.slice(MANUAL_YAML.indexOf('trigger:'));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let i = 0; i < 2; i++)
        expect((await pages.act('workflows', 'defineWorkflow', { input: { yaml } })).status).toBe(200);
      const rows = await pages.data<Array<{ id: string; name: string }>>('workflows', 'workflows');
      const created = rows.filter(row => row.id.startsWith('wf-'));
      expect(new Set(created.map(row => row.id)).size).toBe(2);
      for (const row of created) expect(row.name).toBe(row.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('新建或覆盖：粘贴 YAML 定义并写入磁盘；YAML 解析不了或定义不完整回错误原因', async () => {
    const { listed } = await boot();
    const before = pages.invalidations.length;
    const yaml = MANUAL_YAML.replace('zz-manual', 'zz-second');
    expect(await pages.act('workflows', 'defineWorkflow', { input: { yaml } })).toEqual({
      status: 200,
      body: { message: expect.objectContaining({ source: '已保存工作流 zz-second' }) },
    });
    expect((await listed()).map(def => def.id)).toContain('zz-second');
    expect(toSource(await pages.data('workflows', 'workflows'))).toContainEqual(
      expect.objectContaining({ id: 'zz-second', definedBy: 'webui:console' }),
    );
    expect(existsSync(join(defsDir(), 'zz-second.yaml'))).toBe(true);
    expect(invalidated(before)).toContainEqual(WHOLE_PAGE);

    const broken = await pages.act('workflows', 'defineWorkflow', { input: { yaml: 'id: [' } });
    expect(broken.status).toBe(500);
    expect(toSource((broken.body as { error: string }).error)).toMatch(/^YAML 解析失败/);
    expect(toSource(await pages.act('workflows', 'defineWorkflow', { input: { yaml: 'id: x' } }))).toEqual({
      status: 500,
      body: { error: '定义不合法：缺少必填字段或字段类型不符' },
    });
  });

  it('删除：定义与文件都不在了并推 invalidate；不存在的回错误，不当成功', async () => {
    const { listed } = await boot();
    const before = pages.invalidations.length;
    expect(toSource(await pages.act('workflows', 'removeWorkflow', { rowKey: 'zz-manual' }))).toEqual({
      status: 200,
      body: { message: '已删除 zz-manual' },
    });
    expect(await listed()).toEqual([]);
    expect(existsSync(join(defsDir(), 'zz-manual.yaml'))).toBe(false);
    expect(invalidated(before)).toContainEqual(WHOLE_PAGE);
    expect(toSource(await pages.act('workflows', 'removeWorkflow', { rowKey: 'zz-manual' }))).toEqual({
      status: 500,
      body: { error: '工作流 zz-manual 不存在' },
    });
  });

  it('取消运行：在跑的运行行上有「取消运行」（要确认），点了之后照常收尾，记录留在运行表里、状态为已取消；结束之后再点回一句已经结束', async () => {
    writeFileSync(join(defsDir(), 'zz-slow.yaml'), SLOW_YAML);
    const { start, cancel } = await boot();
    const { content, actions } = pages.view('workflows');
    expect(toSource(content)).toContainEqual(
      expect.objectContaining({ id: 'runs', rowActions: [{ action: 'cancelRun', visibleWhen: 'running' }] }),
    );
    // 动作名写明取消什么：确认框里关掉框的按钮写「取消」，确认的按钮写动作名，两个不同名
    expect(toSource(actions?.cancelRun)).toMatchObject({
      label: '取消运行',
      effect: 'destructive',
      confirm: expect.stringContaining('记录留在运行历史里'),
    });
    expect(resolveText(actions?.cancelRun.label as TextRef, ['en'])).toBe('Cancel run');
    const { run: slow, runId } = await start('zz-slow');
    /** 运行表里这次运行的那一行 */
    const row = async () =>
      toSource(await pages.data<Array<Record<string, unknown>>>('workflows', 'runs')).find(r => r.runId === runId);
    expect(await row()).toMatchObject({ status: { text: '运行中' }, running: true });
    expect((await row())?.duration, '在跑的用时算到现在').not.toBe('—');

    const before = pages.invalidations.length;
    expect(toSource(await cancel(runId))).toEqual({
      status: 200,
      body: { message: `已取消 ${runId}` },
    });
    expect((await slow).status).toBe('cancelled');
    expect(invalidated(before), '收尾时让运行表重取').toContainEqual(WHOLE_PAGE);
    expect(await row()).toMatchObject({ status: { text: '已取消' }, running: false });
    expect(toSource(await cancel(runId))).toEqual({
      status: 500,
      body: { error: '这次运行已经结束' },
    });
  });

  it('在跑的运行被之后的 50 次挤出最近 50 次时照样列在运行表里，排在最后、带取消', async () => {
    writeFileSync(join(defsDir(), 'zz-slow.yaml'), SLOW_YAML);
    const { call, start, cancel } = await boot();
    const { run: slow, runId } = await start('zz-slow');
    // 之后的 50 次都比它晚开始
    await new Promise(resolve => setTimeout(resolve, 5));
    for (let i = 0; i < 50; i++) await call('workflow_run', { id: 'zz-manual' });
    const rows = toSource(await pages.data<Array<Record<string, unknown>>>('workflows', 'runs'));
    expect(rows).toHaveLength(51);
    expect(rows.at(-1)).toMatchObject({ runId, running: true });
    await cancel(runId);
    expect((await slow).status).toBe('cancelled');
  });

  it('运行历史按上限裁剪时不裁在跑的：上限之内有一次在跑，再运行满上限次数，它仍在历史里，收尾时照常更新', async () => {
    writeFileSync(join(defsDir(), 'zz-slow.yaml'), SLOW_YAML);
    const { call, runs, start, cancel } = await boot({ maxRuns: 10 });
    const { run: slow, runId } = await start('zz-slow');
    for (let i = 0; i < 10; i++) await call('workflow_run', { id: 'zz-manual' });
    expect((await runs()).map(r => r.runId)).toContain(runId);
    expect(await runs(), '裁掉的是最旧的已结束的那一次').toHaveLength(10);
    await cancel(runId);
    expect((await slow).status).toBe('cancelled');
    expect((await runs()).find(r => r.runId === runId)).toMatchObject({ status: 'cancelled' });
    expect(await runs()).toHaveLength(10);
  });

  it('进程没有正常退出时留下的「运行中」：载入时收口成被打断，错误写进程退出时被打断、没有用时，行上不带取消运行；在跑的节点同样记被打断，等着的记跳过', async () => {
    const startedAt = Date.now() - 60_000;
    storedRuns({
      ...storedRun('zz-crashed', 'running'),
      nodes: [
        { id: 'zz-done', type: 'tool', status: 'success', startedAt, finishedAt: startedAt + 1000 },
        { id: 'zz-busy', type: 'tool', status: 'running', startedAt: startedAt + 1000 },
        { id: 'zz-next', type: 'tool', status: 'pending' },
      ],
    });
    // 收口在读回运行历史时做：直接读一遍看收成什么样
    const file = join(base, 'state', 'plugins', 'subagent', 'workflow-runs.json');
    const store = new RunStore(
      { readFile: async () => readFileSync(file, 'utf-8') } as unknown as PluginDirStorage,
      () => 200,
      silentLogger(),
      { notify: () => ({ clear() {} }) },
    );
    await store.init();
    const crashed = store.list().find(r => r.runId === 'zz-crashed');
    expect(crashed).toMatchObject({ status: 'interrupted' });
    expect(resolveText(crashed?.error as TextRef, ['en'])).toBe('Interrupted when the process exited');
    const nodes = crashed?.nodes ?? [];
    expect(nodes.map(({ id, status }) => [id, status])).toEqual([
      ['zz-done', 'success'],
      ['zz-busy', 'interrupted'],
      ['zz-next', 'skipped'],
    ]);
    expect(toSource(nodes[1].error)).toBe('进程退出时被打断');
    const { call } = await boot();
    expect(toSource(await pages.data('workflows', 'runs'))).toEqual([
      expect.objectContaining({
        runId: 'zz-crashed',
        status: { text: '被打断', state: 'inactive' },
        error: '进程退出时被打断',
        duration: '—',
        running: false,
      }),
    ]);
    // 交给模型的运行历史同样不写用时
    const [run] = (await call('workflow_get_runs')).runs as Array<Record<string, unknown>>;
    expect(run).toMatchObject({
      runId: 'zz-crashed',
      status: 'interrupted',
      startedAt: formatTimeLabel(startedAt, Date.now()),
      error: '进程退出时被打断',
    });
    expect(run).not.toHaveProperty('durationMs');
  });

  it('概况的「24 小时失败」只数失败的，不算已取消与被打断的', async () => {
    storedRuns(
      storedRun('zz-failed', 'failed'),
      storedRun('zz-cancelled', 'cancelled'),
      storedRun('zz-interrupted', 'interrupted'),
    );
    await boot();
    expect(toSource(await pages.data('workflows', 'summary'))).toEqual(
      expect.arrayContaining([
        { label: '24 小时运行', value: 3 },
        { label: '24 小时失败', value: 1 },
      ]),
    );
  });
});
