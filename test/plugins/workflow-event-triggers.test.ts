import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reach } from '../../packages/api-reach/src/index.js';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import {
  type TriggerSpec,
  type WorkflowDef,
  type WorkflowService,
  workflow,
} from '../../packages/api-workflow/src/index.js';
import { App, type Logger, LogHub, provide, services } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import workflowPlugin from '../../packages/plugin-workflow/src/index.js';
import { TriggerManager } from '../../packages/plugin-workflow/src/triggers.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { passingReach } from '../fixtures/reach.js';
import { ref } from '../fixtures/service-ref.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// 触发器写错的（触发器校验给得出原因的，如订阅不可作触发源的事件）注册时记一条 warn，不碰事件总线；写对的照常订阅。哪些事件不可
// 作触发源由 test/architecture/event-trigger-sources.test.ts 守。直接驱动 TriggerManager，触发器校验只拒 inbound:message，事件总线
// 只记下订阅了什么。
// ════════════════════════════════════════════════════════════

function manager() {
  const subscribed: string[] = [];
  const warnings: string[] = [];
  const logger = { warn: (msg: string) => warnings.push(msg) } as unknown as Logger;
  const events = {
    on: (event: string) => {
      subscribed.push(event);
      return () => {};
    },
  };
  const triggerError = (trigger: TriggerSpec) =>
    trigger.type === 'event' && trigger.event === 'inbound:message' ? '<原因>' : null;
  const triggers = new TriggerManager(
    { cronEngine: ref(), events: events as never, logger, signal: new AbortController().signal, triggerError },
    () => {},
    {
      onceLedgerReadable: () => true,
      onceFiredAt: () => undefined,
      markOnceFired() {},
    },
  );
  return { triggers, subscribed, warnings };
}

const onEvent = (event: string): WorkflowDef => ({
  id: 'zz-wf',
  trigger: { type: 'event', event },
  nodes: [{ id: 'a', type: 'tool', tool: 'zz_count' }],
});

describe('event 触发器订阅的事件', () => {
  it('触发器校验给得出原因的：不订阅，记一条 warn，写明哪个定义、原因与怎么办', () => {
    const { triggers, subscribed, warnings } = manager();
    triggers.register(onEvent('inbound:message'));
    expect(subscribed).toEqual([]);
    expect(warnings).toEqual([
      'workflow "zz-wf" 的触发器写错了，不注册、不会触发：<原因>；改掉触发器重新保存，或删掉这个定义',
    ]);
  });

  it('校验通过的照常订阅', () => {
    const { triggers, subscribed, warnings } = manager();
    triggers.register(onEvent('scheduler:job:done'));
    expect(subscribed).toEqual(['scheduler:job:done']);
    expect(warnings).toEqual([]);
  });
});

// ════════════════════════════════════════════════════════════
// 定义时就拒：订阅不可作触发源的事件的定义，经 workflow_define、工作流页「新建或覆盖」与编排服务的 defineWorkflow 都报错、
// 写明哪个事件与原因，不保存；已在定义目录里的照常载入，触发器不注册、记 warn 写明怎么办，文件不动，工作流页上写触发源不可用。
// 真 storage-local + 真 tools + webui-server 的真实登记表。
// ════════════════════════════════════════════════════════════

const BLOCKED_YAML = `id: zz-wf
trigger:
  type: event
  event: inbound:message
nodes:
  - id: a
    type: tool
    tool: zz_count
`;
const REFUSED = 'event 触发器订阅的 inbound:message 负载带会话内容（会话 id、平台、正文等），不能当触发源';

describe('订阅不可作触发源的事件的定义', () => {
  let base: string;
  let app: App;
  let pages: PageHost;
  let warnings: string[];
  const defFile = () => join(base, 'workspace', 'workflows', 'zz-wf.yaml');

  async function boot() {
    const logHub = new LogHub();
    logHub.onEntry(entry => {
      if (entry.level === 'warn') warnings.push(entry.message);
    });
    app = new App({ logLevel: 'warn', logHub });
    await registerHubs(app);
    pages = pageHost();
    app.bind({ provide }).provide.use(webuiServer, pages.service);
    provideHostPaths(app, base);
    await app.plugin(storageLocalPlugin, {
      roots: [
        {
          name: 'workspace',
          path: join(base, 'workspace'),
          label: 'workspace',
          kind: 'workspace',
          browsable: true,
          readable: true,
          writable: true,
          deletable: true,
        },
      ],
    });
    // tools 的必需依赖：会话设置的替身，各会话没有自己的值
    await app.plugin(sessionValuesPlugin({}));
    await app.plugin(toolsPlugin, {});
    await app.plugin(cronEnginePlugin, {});
    // 写与删编排定义要交判定：放行一切、照常经执行守卫的替身
    app.bind({ provide }).provide.use(reach, passingReach);
    await app.plugin(workflowPlugin, {});
    const registry = app.bind({ services }).services.use;
    const toolSvc = registry.get(toolsService);
    if (!toolSvc) throw new Error('tools 服务未注册');
    toolSvc.setExecutionGuard(async () => ({ ok: true })); // workflow_define 要 owner 审批，放行权限闸：这里只看定义口（回执）
    return { svc: registry.get(workflow) as WorkflowService, toolSvc };
  }

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-wf-blocked-'));
    mkdirSync(join(base, 'workspace', 'workflows'), { recursive: true });
    warnings = [];
  });

  afterEach(async () => {
    await app?.stop();
    pages?.dispose();
    rmSync(base, { recursive: true, force: true });
  });

  it.each([
    'workflow_define',
    '新建或覆盖',
    'defineWorkflow',
  ] as const)('经 %s 定义：报错写明哪个事件、为什么，不保存', async via => {
    const { svc, toolSvc } = await boot();
    if (via === 'workflow_define') {
      const res = await toolSvc.execute(
        'workflow_define',
        { yaml: BLOCKED_YAML },
        toolRequest({ sessionId: 'internal', platform: 'internal' }),
      );
      expect(JSON.parse(res.content)).toEqual({ error: REFUSED });
    } else if (via === '新建或覆盖') {
      expect(toSource(await pages.act('workflows', 'defineWorkflow', { input: { yaml: BLOCKED_YAML } }))).toEqual({
        status: 500,
        body: { error: REFUSED },
      });
    } else {
      await expect(svc.defineWorkflow(onEvent('inbound:message'))).rejects.toThrow(REFUSED);
    }
    expect(svc.getWorkflow('zz-wf')).toBeUndefined();
    expect(existsSync(defFile())).toBe(false);
  });

  it('已在定义目录里的：照常载入，触发器不注册、记 warn 写明怎么办，文件不动；停用照常，再启用要重写定义，同样报错', async () => {
    writeFileSync(defFile(), BLOCKED_YAML);
    const { svc } = await boot();
    expect(svc.getWorkflow('zz-wf')).toBeDefined();
    expect(warnings).toContainEqual(
      `workflow "zz-wf" 的触发器写错了，不注册、不会触发：${REFUSED}；改掉触发器重新保存，或删掉这个定义`,
    );
    expect(readFileSync(defFile(), 'utf8')).toBe(BLOCKED_YAML);
    expect(toSource(await pages.act('workflows', 'disableWorkflow', { rowKey: 'zz-wf' }))).toEqual({
      status: 200,
      body: { message: '已停用 zz-wf' },
    });
    expect(readFileSync(defFile(), 'utf8')).toContain('enabled: false');
    expect(toSource(await pages.act('workflows', 'enableWorkflow', { rowKey: 'zz-wf' }))).toEqual({
      status: 500,
      body: { error: REFUSED },
    });
    expect(svc.getWorkflow('zz-wf')?.enabled).toBe(false);
  });

  it('已在定义目录里的：工作流页的状态写触发源不可用与原因，行上不出启用、停用，停用了的同样；订阅别的事件的照常', async () => {
    writeFileSync(defFile(), BLOCKED_YAML);
    writeFileSync(
      join(base, 'workspace', 'workflows', 'zz-ok.yaml'),
      BLOCKED_YAML.replace('zz-wf', 'zz-ok').replace('inbound:message', 'scheduler:job:done'),
    );
    await boot();
    const rows = async () => toSource(await pages.data('workflows', 'workflows'));
    const unavailable = expect.objectContaining({
      id: 'zz-wf',
      status: { text: `触发源不可用：${REFUSED}`, state: 'attention' },
      enabled: false,
      disabled: false,
    });
    const usable = expect.objectContaining({ id: 'zz-ok', status: { text: '启用' }, enabled: true, disabled: false });
    expect(await rows()).toEqual(expect.arrayContaining([unavailable, usable]));
    await pages.act('workflows', 'disableWorkflow', { rowKey: 'zz-wf' });
    expect(await rows()).toEqual(expect.arrayContaining([unavailable, usable]));
  });
});
