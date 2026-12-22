import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reach } from '../../packages/api-reach/src/index.js';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { passingReach } from '../fixtures/reach.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 子代理插件的工作流依赖的服务晚于本插件上线或中途下线：
// - storage 是 required：它上线之前本插件不激活，下线时随之停下，重新上线后定义与运行历史按文件重新读回。
// - 运行历史与 once 记录同文件整份重写。init 读失败（非「文件不存在」）曾只记 warn 按空状态跑，
//   第一次运行就用 {runs:[新], onceFired:{}} 覆盖文件——下次启动所有过期 once 全部重放。
// - AI 工具经 tools 登记口挂上：提供者晚上线时登记先记下、上线后补挂；曾用 tools.current
//   判在场，tools 晚于本插件上线时工具永不出现。
// 真 storage-local，运行历史落在私有目录（数据目录的 state/plugins/subagent/）；工具经放行一切的执行守卫调。
// ════════════════════════════════════════════════════════════

const MANUAL = 'id: zz-manual\ntrigger:\n  type: manual\nnodes:\n  - id: a\n    type: wait\n    seconds: 0\n';
/** 被拒的写不会有任何可等的信号：给一次本地落盘足够的时间再读 */
const settle = () => new Promise(r => setTimeout(r, 150));

describe('工作流：依赖晚于本插件上线或中途下线', () => {
  let base: string;
  let app: App;

  const registerStorage = () => app.plugins.register(storageLocalPlugin);
  /** 经放行一切的执行守卫调一个工具，结果按 JSON 读 */
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const tools = app.bind({ tools: toolsService }).tools.use;
    tools.setExecutionGuard(async () => ({ ok: true }));
    const result = await tools.execute(
      name,
      args,
      toolRequest({ sessionId: 'zz', platform: 'webui', userId: 'console' }),
    );
    return JSON.parse(result.content);
  };
  const listed = async () => ((await call('workflow_list')).workflows as Array<{ id: string }>).map(def => def.id);
  const runsFile = () => join(base, 'state', 'plugins', 'subagent', 'workflow-runs.json');

  /** 定义一个只在内存里的手动工作流（一个 wait 节点）跑一次，等它执行完毕 */
  const runOnce = async () => {
    expect(await call('workflow_define', { yaml: MANUAL, persist: false })).toMatchObject({ ok: true });
    const run = await call('workflow_run', { id: 'zz-manual' });
    expect(run.status, '工作流没跑成，本用例没测到落盘').toBe('success');
  };

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'aalis-wf-late-'));
    mkdirSync(join(base, 'state', 'plugins', 'subagent'), { recursive: true });
    mkdirSync(join(base, 'self', 'subagent'), { recursive: true });
    app = new App({ logger: silentLogger() });
    await registerHubs(app);
    provideHostPaths(app, base);
    // 写与删工作流定义要交判定：放行一切的替身
    app.bind({ provide }).provide.use(reach, passingReach);
    // tools 的必需依赖：会话设置的替身，各会话没有自己的值
    await app.plugins.register(sessionValuesPlugin({}));
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('storage 晚于本插件上线：定义与运行历史照常读回，新的运行追加进去、once 记录保留', async () => {
    mkdirSync(join(base, 'self', 'subagent', 'workflows'));
    writeFileSync(
      join(base, 'self', 'subagent', 'workflows', 'zz-saved.yaml'),
      'id: zz-saved\ntrigger:\n  type: manual\nnodes:\n  - id: a\n    type: wait\n    seconds: 0\n',
    );
    const old = {
      runId: 'zz-old-run',
      workflowId: 'zz-old',
      status: 'success',
      triggerSource: 'manual',
      startedAt: 1,
      vars: {},
      nodes: [],
    };
    writeFileSync(runsFile(), JSON.stringify({ runs: [old], onceFired: { 'zz-saved': 1 } }));

    await app.plugins.register(toolsPlugin, {});
    await app.plugins.register(cronEnginePlugin, {});
    await app.plugins.register(subagentPlugin, {});
    await registerStorage();
    await pluginsSettled(app);
    expect(await listed(), '定义目录里的定义没有载入').toContain('zz-saved');

    await runOnce();
    await expect
      .poll(() => {
        const saved = JSON.parse(readFileSync(runsFile(), 'utf-8')) as {
          runs: Array<{ workflowId: string }>;
          onceFired: Record<string, number>;
        };
        return { runs: saved.runs.map(run => run.workflowId), onceFired: saved.onceFired };
      })
      .toEqual({ runs: ['zz-old', 'zz-manual'], onceFired: { 'zz-saved': 1 } });
  });

  it('运行历史文件损坏（解析失败）：跑工作流不覆盖原文件', async () => {
    const broken = '{"runs":[],"onceFired":{"zz-once":1}';
    writeFileSync(runsFile(), broken);

    await registerStorage();
    await app.plugins.register(toolsPlugin, {});
    await app.plugins.register(cronEnginePlugin, {});
    await app.plugins.register(subagentPlugin, {});

    await runOnce();
    await settle();

    expect(readFileSync(runsFile(), 'utf-8')).toBe(broken);
  });

  it('storage 下线：本插件随之停下；重新上线后重新激活，存下的定义照常载入', async () => {
    await registerStorage();
    await app.plugins.register(toolsPlugin, {});
    await app.plugins.register(cronEnginePlugin, {});
    await app.plugins.register(subagentPlugin, {});
    expect(await call('workflow_define', { yaml: MANUAL.replace('zz-manual', 'zz-kept') })).toMatchObject({ ok: true });

    await app.plugins.disable('@aalis/plugin-storage-local');
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('@aalis/plugin-subagent')?.state).toBe('pending');
    await app.plugins.enable('@aalis/plugin-storage-local');
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('@aalis/plugin-subagent')?.state).toBe('active');
    expect(await listed()).toContain('zz-kept');
  });

  it('tools 晚于本插件上线：AI 工具随后出现', async () => {
    await registerStorage();
    await app.plugins.register(cronEnginePlugin, {});
    await app.plugins.register(subagentPlugin, {});
    expect(app.plugins.getPlugin('@aalis/plugin-subagent')?.state).toBe('active');

    await app.plugins.register(toolsPlugin, {});
    await pluginsSettled(app);

    const names = app
      .bind({ tools: toolsService })
      .tools.use.getAll()
      .map(t => t.name);
    expect(names).toContain('workflow_define');
    expect(names).toContain('workflow_run');
  });
});
