import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reach } from '../../packages/api-reach/src/index.js';
import type { PluginDirStorage } from '../../packages/api-storage/src/index.js';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import { WorkflowLoader } from '../../packages/plugin-subagent/src/workflow/loader.js';
import { RunStore } from '../../packages/plugin-subagent/src/workflow/persistence.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { passingReach } from '../fixtures/reach.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 工作流的运行历史（含 once 记录与定义者记录）是整份快照：读不懂时必须拒写，once 也不能据空记录安排。
// 曾经的三处缺口：
// - 「不存在」只看文案：带 EACCES 等 code 但文案含 not found 的错误被当成全新，整份覆盖；
//   读与解析在同一个 try 里，短坏文件的原文（如 `Not Found`）进了解析报错文案，同样被当成全新。
// - 合法 JSON 但结构不对（null、数组、runs 不是数组）静默按空处理，下一次写覆盖。
// - 记录读不出的那次运行里 onceFired 为空，runAt 已过的 once 被补触发——每次重启都重放一次。
// ════════════════════════════════════════════════════════════

const logger = { child: () => logger, debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;
const coded = (code: string, message: string) => Object.assign(new Error(message), { code });

/** 假 storage：readFile 按给定方式失败或返回内容，只数 writeFile 次数 */
function runStoreWith(read: () => Promise<string>) {
  let writes = 0;
  const storage = {
    readFile: read,
    writeFile: async () => {
      writes++;
    },
  } as unknown as PluginDirStorage;
  const store = new RunStore(storage, 100, logger);
  return { store, writes: () => writes };
}

/** init 后触发一次整份写（markOnceFired），等写链落完，返回写入次数与记录可信度 */
async function initAndWrite(read: () => Promise<string>) {
  const { store, writes } = runStoreWith(read);
  await store.init();
  store.markOnceFired('zz-a');
  await store.flushed();
  return { writes: writes(), readable: store.onceLedgerReadable() };
}

describe('RunStore 加载三态', () => {
  it('文件不存在（code ENOENT，文案不含关键词）：按全新照常落盘', async () => {
    const r = await initAndWrite(async () => {
      throw coded('ENOENT', '文件缺失');
    });
    expect(r).toEqual({ writes: 1, readable: true });
  });

  it('非 ENOENT 的 code、文案却含 not found：读不懂，拒写', async () => {
    const r = await initAndWrite(async () => {
      throw coded('EACCES', 'EACCES: credentials not found, open data:/workflow-runs.json');
    });
    expect(r).toEqual({ writes: 0, readable: false });
  });

  it('文件内容恰为 `Not Found`：解析失败不进「不存在」判据，拒写', async () => {
    const r = await initAndWrite(async () => 'Not Found');
    expect(r).toEqual({ writes: 0, readable: false });
  });

  it.each([
    'null',
    '[]',
    '"x"',
    '{"runs":{}}',
    '{"runs":null}',
    '{"onceFired":[1]}',
    '{"onceFired":"x"}',
    '{"definers":[1]}',
    '{"definers":"x"}',
  ])('合法 JSON 但结构不对（%s）：拒写', async content => {
    const r = await initAndWrite(async () => content);
    expect(r).toEqual({ writes: 0, readable: false });
  });

  it('空对象与完整形状照常读入、照常写', async () => {
    expect(await initAndWrite(async () => '{}')).toEqual({ writes: 1, readable: true });
    const full = await initAndWrite(async () =>
      JSON.stringify({
        runs: [],
        onceFired: { 'zz-b': 1 },
        definers: { 'zz-b': { platform: 'onebot', userId: '10001', sha256: 'ab' } },
      }),
    );
    expect(full).toEqual({ writes: 1, readable: true });
  });
});

describe('RunStore 运行历史里的坏条目', () => {
  it('runs 里有 null 与缺字段的条目：只留读得懂的，记一条告警，列出与 once 记录照常', async () => {
    const warns: string[] = [];
    const recording = {
      ...logger,
      warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
    } as Logger;
    const good = {
      runId: 'r1',
      workflowId: 'w',
      status: 'success',
      triggerSource: 'manual',
      startedAt: 1,
      vars: {},
      nodes: [],
    };
    const file = JSON.stringify({
      runs: [null, { runId: 'r2', workflowId: 'w', status: 'success', startedAt: 'yesterday', nodes: [] }, good],
      onceFired: { 'zz-a': 5 },
    });
    const store = new RunStore(
      { readFile: async () => file, writeFile: async () => {} } as unknown as PluginDirStorage,
      100,
      recording,
    );
    await store.init();
    expect(store.list().map(run => run.runId)).toEqual(['r1']);
    expect(store.onceLedgerReadable()).toBe(true);
    expect(warns.filter(line => line.includes('运行历史'))).toHaveLength(1);
  });
});

describe('WorkflowLoader 扫描判据', () => {
  const loaderWith = (listError: unknown) =>
    new WorkflowLoader(
      {
        list: async () => {
          throw listError;
        },
      } as unknown as PluginDirStorage,
      logger,
    );

  it('列目录报错带非 ENOENT 的 code、文案含 not found：扫描失败（不据空集清 once 记录）', async () => {
    expect(await loaderWith(coded('EACCES', 'bucket not found')).loadAll(() => [])).toBe(false);
  });

  it('目录不存在（code ENOENT）：扫描成功、零定义', async () => {
    expect(await loaderWith(coded('ENOENT', '目录缺失')).loadAll(() => [])).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════
// once 记录读不出时本次运行不安排任何 once：真 storage-local + 真 tools + 真插件装卸；跑了几次按运行历史数，工具经放行一切的
// 执行守卫调。
// ════════════════════════════════════════════════════════════

const ONCE_YAML = `id: zz-once
trigger:
  type: once
  runAt: '2020-01-01T00:00:00Z'
nodes:
  - id: a
    type: wait
    seconds: 0
`;

/** 给补触发的 setImmediate 与一次工作流运行留足时间 */
const settle = () => new Promise(r => setTimeout(r, 300));

describe('工作流：once 记录读不出时不安排 once', () => {
  let base: string;
  let app: App;
  /** webui-server 的真实登记表：经闸门调工作流页的动作，看回执 */
  let pages: PageHost;

  const defsDir = () => join(base, 'self', 'subagent', 'workflows');
  const runsPath = () => join(base, 'state', 'plugins', 'subagent', 'workflow-runs.json');
  /** 经放行一切的执行守卫调一个工具，结果按 JSON 读 */
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const tools = app.bind({ tools: toolsService }).tools.use;
    tools.setExecutionGuard(async () => ({ ok: true }));
    return JSON.parse(
      (await tools.execute(name, args, toolRequest({ sessionId: 'internal', platform: 'internal' }))).content,
    );
  };
  /** 跑过几次 */
  const calls = async () => ((await call('workflow_get_runs')).runs as unknown[]).length;

  const boot = async () => {
    app = new App({ logger: silentLogger() });
    await registerHubs(app);
    pages = pageHost();
    app.bind({ provide }).provide.use(webuiServer, pages.service);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocalPlugin);
    // tools 的必需依赖：会话设置的替身，各会话没有自己的值
    await app.plugins.register(sessionValuesPlugin({}));
    await app.plugins.register(toolsPlugin, {});
    await app.plugins.register(cronEnginePlugin, {});
    // 写与删编排定义要交判定：放行一切、照常经执行守卫的替身
    app.bind({ provide }).provide.use(reach, passingReach);
    await app.plugins.register(subagentPlugin, {});
    const state = app.plugins.getPlugin('@aalis/plugin-subagent')?.state;
    if (state !== 'active') throw new Error(`子代理插件未激活（state=${state}）`);
  };

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-wf-ledger-'));
    mkdirSync(join(base, 'state', 'plugins', 'subagent'), { recursive: true });
    mkdirSync(defsDir(), { recursive: true });
    writeFileSync(join(defsDir(), 'zz-once.yaml'), ONCE_YAML);
  });

  afterEach(async () => {
    await app?.stop();
    pages?.dispose();
    rmSync(base, { recursive: true, force: true });
  });

  it('运行历史文件损坏：过期 once 不补触发', async () => {
    writeFileSync(runsPath(), '{"runs":[],"onceFired":{"zz-once":1}');
    await boot();
    await settle();
    expect(await calls(), '记录读不出却补触发了已触发过的 once').toBe(0);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '运行历史文件读不出（EACCES）：过期 once 不补触发',
    async () => {
      writeFileSync(runsPath(), JSON.stringify({ runs: [], onceFired: { 'zz-once': 1 } }));
      chmodSync(runsPath(), 0o000);
      try {
        await boot();
        await settle();
      } finally {
        chmodSync(runsPath(), 0o644);
      }
      expect(await calls()).toBe(0);
    },
  );

  it('运行期定义一个过期 once：记录读不出时同样不触发', async () => {
    rmSync(join(defsDir(), 'zz-once.yaml'));
    writeFileSync(runsPath(), 'null');
    await boot();
    const yaml = ONCE_YAML.replace('zz-once', 'zz-once-rt').replace(
      '2020-01-01T00:00:00Z',
      new Date(Date.now() - 60_000).toISOString(),
    );
    expect(await call('workflow_define', { yaml, persist: false })).toMatchObject({ ok: true });
    await settle();
    expect(await calls()).toBe(0);
  });

  it('记录读不出时 workflow_define 定义 once：回执注明本次运行不会触发，只对写了文件的定义说重启恢复；记录可读时不带附注', async () => {
    rmSync(join(defsDir(), 'zz-once.yaml'));
    const define = (persist: boolean): Promise<{ ok?: boolean; note?: string }> =>
      call('workflow_define', { yaml: ONCE_YAML, persist });
    writeFileSync(runsPath(), 'null');
    await boot();
    const memoryOnly = await define(false);
    expect(memoryOnly.ok).toBe(true);
    expect(memoryOnly.note, '不持久化的定义重启后就没了').toBe(
      'once 记录读取失败（见日志），本次运行不会触发；可用 workflow_run 手动执行',
    );
    const persisted = await define(true);
    expect(persisted.ok).toBe(true);
    expect(persisted.note).toContain('修复运行历史文件后重启恢复');

    await app.stop();
    rmSync(runsPath());
    await boot();
    const readable = await define(false);
    expect(readable.ok).toBe(true);
    expect(readable.note).toBeUndefined();
  });

  it('记录读不出时工作流页保存或启用 once：回执带同一说明（文字对象，按读者语言），只对写了文件的定义说重启恢复；记录可读时不带附注', async () => {
    const replies: unknown[] = [];
    const message = async (action: string, body: Record<string, unknown>) => {
      const reply = await pages.act('workflows', action, body);
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      const { message } = reply.body as { message: never };
      replies.push(message);
      return toSource(message);
    };
    const skipped = 'once 记录读取失败（见日志），本次运行不会触发；可用「立即运行」手动执行';
    writeFileSync(runsPath(), 'null');
    await boot();
    expect(await message('defineWorkflow', { input: { yaml: ONCE_YAML, persist: true } })).toBe(
      `已保存工作流 zz-once；${skipped}，修复运行历史文件后重启恢复`,
    );
    expect(await message('defineWorkflow', { input: { yaml: ONCE_YAML, persist: false } })).toBe(
      `已保存工作流 zz-once；${skipped}`,
    );
    // zz-once 此刻启用：先停用（不涉及触发，无附注），再启用（带附注）
    expect(await message('disableWorkflow', { rowKey: 'zz-once' })).toBe('已停用 zz-once');
    expect(await message('enableWorkflow', { rowKey: 'zz-once' })).toBe(
      `已启用 zz-once；${skipped}，修复运行历史文件后重启恢复`,
    );
    expect(resolveText(replies.at(-1) as never, ['en'])).toBe(
      'Enabled zz-once; reading the once ledger failed (see the logs), so it will not trigger in this run; ' +
        'use “Run now” to run it manually, and restart after fixing the run history file to restore it',
    );
    expect(await calls()).toBe(0);

    await app.stop();
    pages.dispose();
    rmSync(runsPath());
    await boot();
    expect(await message('defineWorkflow', { input: { yaml: ONCE_YAML, persist: false } })).toBe(
      '已保存工作流 zz-once',
    );
  });

  it('对照：运行历史文件不存在时过期 once 照常补触发一次', async () => {
    await boot();
    await expect.poll(calls, { timeout: 2000 }).toBe(1);
  });
});
