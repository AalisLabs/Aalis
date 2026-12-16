import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import i18nPlugin from '../../packages/plugin-i18n/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import { initialNodes, runDag } from '../../packages/plugin-subagent/src/workflow/engine.js';
import type { WorkflowDef, WorkflowRun } from '../../packages/plugin-subagent/src/workflow/spec.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { defineTexts, resolveText } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { i18nSection, setHostLanguage } from '../fixtures/host-language.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { freePort, waitListening, webuiCookie } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 工作流运行的错误原因可以是文字对象：节点失败的那一句在子代理插件的字典里，接住的报错作参数、落盘前截到 200 字。
// 运行历史重启读回时文字对象仍在。WebUI 的工作流页（REST）按全局层的语言渲染运行表与「立即运行」的报错：en 拿英文，
// zh-CN 拿原文；交给模型的运行历史取原文。
// 真的 storage-local、tools、cron-engine、子代理插件、webui-server 与 plugin-i18n，全局语言写在宿主配置文档里 plugin-i18n 的配置段。
// ════════════════════════════════════════════════════════════

const TOKEN = 'zz-workflow-i18n-token-placeholder-0';
const INSTANCE = encodeURIComponent('@aalis/plugin-subagent');
const t = defineTexts({
  ns: '@zz/workflow-i18n',
  language: 'zh-CN',
  source: { quota: '额度用完了' } as const,
  locales: { en: { quota: 'Out of quota' } },
});

const MANUAL_YAML = `id: zz-manual
trigger:
  type: manual
nodes:
  - id: a
    type: tool
    tool: zz_count
`;

/** 落盘的一条运行：原因是文字对象 */
const STORED: WorkflowRun = {
  runId: 'zz-text',
  workflowId: 'zz-manual',
  status: 'failed',
  triggerSource: 'manual:webui',
  startedAt: 1,
  finishedAt: 2,
  vars: {},
  nodes: [{ id: 'a', type: 'tool', status: 'failed', error: t('quota') }],
  error: t('quota'),
};

const apps: App[] = [];
const bases: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

async function boot() {
  const base = mkdtempSync(join(tmpdir(), 'aalis-workflow-i18n-'));
  bases.push(base);
  mkdirSync(join(base, 'self', 'subagent', 'workflows'), { recursive: true });
  writeFileSync(join(base, 'self', 'subagent', 'workflows', 'zz-manual.yaml'), MANUAL_YAML);
  mkdirSync(join(base, 'state', 'plugins', 'subagent'), { recursive: true });
  writeFileSync(join(base, 'state', 'plugins', 'subagent', 'workflow-runs.json'), JSON.stringify({ runs: [STORED] }));
  const port = await freePort();
  const { app } = hostedApp(i18nSection(['en']));
  apps.push(app);
  await registerHubs(app);
  provideHostPaths(app, base);
  await app.plugins.register(storageLocalPlugin);
  // tools 的必需依赖：会话设置的替身，各会话没有自己的值
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(cronEnginePlugin, {});
  const setLanguage = (language: string[]) => setHostLanguage(app, language);
  await app.plugins.register(i18nPlugin);
  await app.plugins.register(subagentPlugin, {});
  await registerNetwork(app);
  await app.plugins.register(webuiServer, {
    port,
    host: '127.0.0.1',
    autoOpen: false,
    tokenMode: 'fixed',
    fixedToken: TOKEN,
  });
  await pluginsSettled(app);
  await waitListening(port);
  const request = async (path: string, method = 'GET', body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/pages/${INSTANCE}/workflows/${path}`, {
      method,
      headers: {
        cookie: webuiCookie(port, TOKEN),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return res.json();
  };
  /** 运行表里预置的那条的状态与原因 */
  const runs = async () => {
    const { data } = (await request('data/runs')) as {
      data: Array<{ runId: string; status: { text: string }; error: string }>;
    };
    return data.filter(r => r.runId.startsWith('zz-')).map(({ runId, status, error }) => ({ runId, status, error }));
  };
  return { app, request, runs, setLanguage };
}

describe('工作流运行的错误原因', () => {
  it('节点失败：原因是本插件字典里的文字对象，接住的报错作参数并截到 200 字', async () => {
    const def: WorkflowDef = { id: 'zz', trigger: { type: 'manual' }, nodes: [{ id: 'a', type: 'tool', tool: 'x' }] };
    const result = await runDag({
      def,
      nodes: initialNodes(def),
      runner: {
        tool: async () => {
          throw new Error('x'.repeat(300));
        },
      } as never,
      logger: silentLogger(),
      runId: 'zz-run',
      vars: {},
      signal: new AbortController().signal,
      onProgress: () => {},
    });
    expect(result.error).toMatchObject({ i18n: '@aalis/plugin-subagent', key: 'nodeFailed' });
    expect(resolveText(result.error as never, ['en'])).toBe(`Node “a” failed: ${'x'.repeat(200)}`);
  });

  it('落盘的原因重启读回：文字对象仍在、按全局层的语言渲染；交给模型的取原文', async () => {
    const { app, runs, setLanguage } = await boot();
    expect(await runs()).toEqual([
      { runId: 'zz-text', status: { text: 'Failed', state: 'error' }, error: 'Out of quota' },
    ]);
    setLanguage(['zh-CN']);
    expect(await runs()).toEqual([{ runId: 'zz-text', status: { text: '失败', state: 'error' }, error: '额度用完了' }]);
    // 运行历史要 2 级：没装权限插件，经放行一切的执行守卫调
    const toolSvc = app.bind({ tools }).tools.use;
    toolSvc.setExecutionGuard(async () => ({ ok: true }));
    const forModel = await toolSvc.execute(
      'workflow_get_runs',
      {},
      toolRequest({ sessionId: 'zz', platform: 'webui', userId: 'console' }),
    );
    const listed = JSON.parse(forModel.content).runs as Array<{ runId: string; error?: unknown }>;
    expect(listed.filter(r => r.runId.startsWith('zz-'))).toMatchObject([{ runId: 'zz-text', error: '额度用完了' }]);
  });

  it('「立即运行」没有成功：报错按全局层的语言', async () => {
    const { app, request, setLanguage } = await boot();
    // 工具服务不在：tool 节点失败，这一次运行以失败收尾
    await app.plugins.unload(toolsPlugin.name);
    expect(await request('actions/runWorkflow', 'POST', { rowKey: 'zz-manual' })).toEqual({
      error: "Run did not succeed (Failed): Node “a” failed: The 'tools' service is unavailable",
    });
    setLanguage(['zh-CN']);
    expect(await request('actions/runWorkflow', 'POST', { rowKey: 'zz-manual' })).toEqual({
      error: '运行没有成功（失败）：节点 "a" 失败：\'tools\' 服务不可用',
    });
  });
});
