import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reach } from '../../packages/api-reach/src/index.js';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import type { WorkflowDef } from '../../packages/plugin-subagent/src/workflow/spec.js';
import { TriggerManager } from '../../packages/plugin-subagent/src/workflow/triggers.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { passingReach } from '../fixtures/reach.js';
import { ref } from '../fixtures/service-ref.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// once 触发器一生只触发一次：firedAt 与运行历史同落运行历史文件，
// 重复注册（workflow_define 再来一次）与重启/重建服务实例都不该再跑。
// 曾经只靠内存里的 setTimeout/setImmediate 记状态，于是"时间已过则立即补触发"
// 在每次注册、每次进程启动时都重放一遍——过期的 once 变成了"每次启动都跑"。
// 真 fs storage + 真 tools + 真插件装卸驱动；跑了几次按运行历史数，工具经放行一切的执行守卫调。
// ════════════════════════════════════════════════════════════

const pastOnce = (id: string): WorkflowDef => ({
  id,
  trigger: { type: 'once', runAt: new Date(Date.now() - 60_000).toISOString() },
  nodes: [{ id: 'a', type: 'wait', seconds: 0 }],
});

const waitUntil = async (pred: () => boolean, timeoutMs = 3000): Promise<boolean> => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return true;
    await new Promise(r => setTimeout(r, 20));
  }
  return pred();
};

describe('工作流的 once 触发器只触发一次（真 fs 持久化）', () => {
  let base: string;
  let apps: App[];

  /** 定义目录（self:/subagent/workflows），即数据目录的 self/subagent/workflows */
  const defsDir = () => join(base, 'self', 'subagent', 'workflows');

  const boot = async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    // 写与删工作流定义要交判定：放行一切的替身
    app.bind({ provide }).provide.use(reach, passingReach);
    // 运行历史落在私有目录（数据目录的 state/plugins/subagent/），定义目录在内容目录
    await app.plugins.register(storageLocalPlugin);
    // tools 的必需依赖：会话设置的替身，各会话没有自己的值
    await app.plugins.register(sessionValuesPlugin({}));
    await app.plugins.register(toolsPlugin, {});
    await app.plugins.register(cronEnginePlugin, {});
    await app.plugins.register(subagentPlugin, {});
    // 插件停在 pending（required 依赖缺席）时会让整条用例悄悄空转，装载后当场判死
    for (const id of [
      '@aalis/plugin-storage-local',
      '@aalis/plugin-tools',
      '@aalis/plugin-cron-engine',
      '@aalis/plugin-subagent',
    ]) {
      const state = app.plugins.getPlugin(id)?.state;
      if (state !== 'active') throw new Error(`插件 "${id}" 未激活（state=${state}）`);
    }
    const tools = app.bind({ tools: toolsService }).tools.use;
    tools.setExecutionGuard(async () => ({ ok: true }));
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(
        (await tools.execute(name, args, toolRequest({ sessionId: 'zz', platform: 'webui', userId: 'console' })))
          .content,
      );
    return {
      app,
      define: async (def: WorkflowDef, persist: boolean) =>
        expect(await call('workflow_define', { yaml: JSON.stringify(def), persist })).toMatchObject({ ok: true }),
      remove: (id: string) => call('workflow_remove', { id }),
      run: (id: string) => call('workflow_run', { id }),
      listed: async () => ((await call('workflow_list', {})).workflows as Array<{ id: string }>).map(def => def.id),
      /** 这次激活里跑过几次（内存里的运行历史，文件写不进去时也有） */
      started: async () => (await call('workflow_get_runs', {})).total as number,
    };
  };

  /** 运行历史文件（文件还没落盘视为空） */
  const readRuns = (): { runs?: unknown[]; onceFired?: Record<string, number> } => {
    try {
      return JSON.parse(readFileSync(join(base, 'state', 'plugins', 'subagent', 'workflow-runs.json'), 'utf-8'));
    } catch {
      return {};
    }
  };
  /** 跑过几次（运行开始时就记进运行历史） */
  const calls = () => readRuns().runs?.length ?? 0;
  /** 运行历史文件里的 once 记录 */
  const readLedger = (): Record<string, number> => readRuns().onceFired ?? {};

  /** 等运行历史文件里出现该工作流的 once 记录（落盘是异步串行链） */
  const waitLedger = (id: string) => waitUntil(() => typeof readLedger()[id] === 'number');

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-wf-once-'));
    mkdirSync(join(base, 'state'), { recursive: true });
    mkdirSync(defsDir(), { recursive: true });
    apps = [];
  });

  afterEach(async () => {
    for (const a of apps) await a.stop();
    chmodSync(defsDir(), 0o755);
    rmSync(base, { recursive: true, force: true });
  });

  it('同一工作流注册两次，只跑一次', async () => {
    const { define } = await boot();
    const def = pastOnce('zz-once-twice');

    await define(def, false);
    await define(def, false);

    expect(await waitUntil(() => calls() >= 1)).toBe(true);
    await new Promise(r => setTimeout(r, 200)); // 留出第二次触发的机会
    expect(calls(), '第二次注册不得再触发').toBe(1);
    expect(await waitLedger('zz-once-twice'), 'firedAt 应落进运行历史文件').toBe(true);
  });

  it('重建服务实例（同一持久化）后不再跑', async () => {
    const first = await boot();
    await first.define(pastOnce('zz-once-restart'), true);

    expect(await waitUntil(() => calls() >= 1)).toBe(true);
    expect(await waitLedger('zz-once-restart')).toBe(true);
    await first.app.stop();

    // 定义仍在 self:/subagent/workflows 里，新实例启动时会重新注册这个 once
    await boot();
    await new Promise(r => setTimeout(r, 200));
    expect(calls(), '重建后 once 不得重放').toBe(1);
  });

  it('workflow_run 手动执行没到点的 once：算触发过，记录落进运行历史文件', async () => {
    const id = 'zz-once-manual';
    const { app, define, run } = await boot();
    const runAt = new Date(Date.now() + 60_000).toISOString();
    await define({ id, trigger: { type: 'once', runAt }, nodes: [{ id: 'a', type: 'wait', seconds: 0 }] }, true);

    expect(await run(id)).toMatchObject({ ok: true, status: 'success' });
    await app.stop(); // 拆卸等排队的落盘写完
    expect(calls()).toBe(1);
    expect(readLedger()[id]).toBeTypeOf('number');
  });

  it('手删定义文件后同 id 重建，可再触发一次', async () => {
    const id = 'zz-once-rebuild';
    const first = await boot();
    await first.define(pastOnce(id), true);

    expect(await waitUntil(() => calls() >= 1)).toBe(true);
    expect(await waitLedger(id)).toBe(true);
    await first.app.stop();

    // 绕开 workflow_remove 直接删定义文件：这条路清不掉记录，启动扫描时才补清
    rmSync(join(defsDir(), `${id}.yaml`));

    const second = await boot();
    expect(await waitUntil(() => readLedger()[id] === undefined), '定义不存在，记录应随之清除').toBe(true);

    await second.define(pastOnce(id), true);
    expect(await waitUntil(() => calls() >= 2), '同 id 重建算新工作流，应再触发一次').toBe(true);
  });

  // 私有目录只读：运行历史文件写不进去（EACCES）；root 不受目录权限约束，按 root 跑时跳过
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '运行历史写不进去时 once 不运行：到点与手动运行都不运行，重启后也不补跑出第二次',
    async () => {
      const id = 'zz-once-unwritable';
      const privateDir = join(base, 'state', 'plugins', 'subagent');
      mkdirSync(privateDir, { recursive: true });
      chmodSync(privateDir, 0o555);
      try {
        const first = await boot();
        await first.define(pastOnce(id), true);
        await new Promise(r => setTimeout(r, 200)); // 留出补触发与写运行历史的时间
        expect(await first.started(), '记录没写进去，到点的这次不得运行').toBe(0);
        expect(await first.run(id), '手动运行同样先记后跑').toEqual({
          error: expect.stringContaining('没有写进运行历史'),
        });
        expect(await first.started()).toBe(0);
        await first.app.stop();

        const second = await boot();
        await new Promise(r => setTimeout(r, 200));
        expect(await second.started(), '重启后照样写不进去，仍不运行').toBe(0);
      } finally {
        chmodSync(privateDir, 0o755);
      }
    },
  );

  // 定义写下之后把定义目录改成只读，里面的定义文件删不掉（EACCES）；root 不受目录权限约束，按 root 跑时跳过
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '定义文件删不掉时 workflow_remove 报错，定义与 once 记录都保留，重启不重放；只在内存里的定义照常删除',
    async () => {
      const id = 'zz-once-undeletable';
      const first = await boot();
      await first.define(pastOnce(id), true);
      expect(await waitUntil(() => calls() >= 1)).toBe(true);
      expect(await waitLedger(id)).toBe(true);
      chmodSync(defsDir(), 0o555);

      const failed = { error: expect.stringContaining(`删除工作流文件 ${id}.yaml 失败`) };
      expect(await first.remove(id)).toEqual(failed);
      expect(await first.listed(), '文件还在，定义不得从列表消失').toContain(id);
      // 只在内存里的定义没有文件会被重新载入：定义目录只读也照常删除
      await first.define(
        { id: 'zz-mem', trigger: { type: 'manual' }, nodes: [{ id: 'a', type: 'wait', seconds: 0 }] },
        false,
      );
      expect(await first.remove('zz-mem')).toMatchObject({ ok: true });
      expect(await first.listed()).not.toContain('zz-mem');
      await first.app.stop(); // 拆卸等排队的落盘写完
      expect(readLedger()[id], 'once 记录不得清掉').toBeTypeOf('number');

      // 定义文件还在：新实例重新载入它，记录仍在就不得重放
      const second = await boot();
      await new Promise(r => setTimeout(r, 200));
      expect(calls(), '重启后 once 不得重放').toBe(1);
      // 启动时从文件载入的定义同样算有文件：删不掉照样报错
      expect(await second.remove(id)).toEqual(failed);
    },
  );
});

// ════════════════════════════════════════════════════════════
// 直接驱动 TriggerManager（once 分支只用 logger），配假时钟：
// - 远期 once：setTimeout 的 delay 超过 2^31-1ms（约 24.8 天）会溢出成立即触发，
//   把"一个月后跑"变成"注册时就跑"。分段重排后必须在真正到点前一次都不触发、不记录。
// - runAt 已过的 once 注册时排一次补触发：注销或拆卸要把它一并撤掉，否则它在拆卸之后才触发，
//   记录与运行历史落在 app.stop() 返回之后。
// ════════════════════════════════════════════════════════════

const DAY = 86_400_000;

/** once 分支只排自己的定时器：cron-engine 与事件总线一旦被碰就当场报错，免得哪天走岔了路还静默通过 */
function onceManager(
  fired: string[],
  ledger: Map<string, number>,
  markOnceFired = async (id: string): Promise<boolean> => {
    if (!ledger.has(id)) ledger.set(id, Date.now());
    return true;
  },
): TriggerManager {
  const unusable = (what: string) => (): never => {
    throw new Error(`once 触发器不应使用 ${what}`);
  };
  return new TriggerManager(
    {
      cronEngine: ref(),
      events: { on: unusable('事件总线'), emit: unusable('事件总线') },
      logger: silentLogger(),
      signal: new AbortController().signal,
      // 这里的 runAt 都写对了：触发器校验一律放行
      triggerError: () => null,
    },
    id => {
      fired.push(id);
    },
    {
      onceLedgerReadable: () => true,
      onceFiredAt: id => ledger.get(id),
      markOnceFired,
    },
  );
}

describe('once 触发器的定时（假时钟）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('runAt = +30 天：推进 25 天不触发不记录，到点才触发一次', () => {
    const fired: string[] = [];
    const ledger = new Map<string, number>();
    const tm = onceManager(fired, ledger);

    const runAt = new Date(Date.now() + 30 * DAY).toISOString();
    tm.register({
      id: 'zz-once-far',
      trigger: { type: 'once', runAt },
      nodes: [{ id: 'a', type: 'wait', seconds: 0 }],
    } as WorkflowDef);

    const start = Date.now();
    vi.advanceTimersToNextTimer();
    expect(Date.now() - start).toBe(2 ** 31 - 1);
    vi.advanceTimersByTime(25 * DAY - (Date.now() - start));
    expect(fired, '未到 runAt 不得触发').toEqual([]);
    expect(ledger.has('zz-once-far'), '未触发就不得记录').toBe(false);

    vi.advanceTimersByTime(5 * DAY);
    expect(fired).toEqual(['zz-once-far']);
    expect(ledger.get('zz-once-far')).toBeTypeOf('number');

    // 到点后不再有残留 timer 重复触发
    vi.advanceTimersByTime(5 * DAY);
    expect(fired).toEqual(['zz-once-far']);
    tm.dispose();
  });

  it('runAt 只写日期：到进程时区那天的零点触发，不按 UTC', () => {
    vi.stubEnv('TZ', 'Asia/Shanghai');
    vi.setSystemTime(new Date(2026, 11, 30, 20, 0));
    const fired: string[] = [];
    const tm = onceManager(fired, new Map());
    tm.register({ ...pastOnce('zz-once-day'), trigger: { type: 'once', runAt: '2026-12-31' } });
    vi.advanceTimersByTime(4 * 3_600_000 - 1);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual(['zz-once-day']);
  });

  it('没到点时手动执行、记录没写成：到点照常触发', async () => {
    const fired: string[] = [];
    const tm = onceManager(fired, new Map(), async () => false);
    const armed: WorkflowDef = {
      ...pastOnce('zz-once-manual-unwritten'),
      trigger: { type: 'once', runAt: new Date(Date.now() + DAY).toISOString() },
    };
    tm.register(armed);

    expect(await tm.ranManually(armed)).toBe(false);
    vi.advanceTimersByTime(2 * DAY);
    expect(fired).toEqual(['zz-once-manual-unwritten']);
  });

  it('没到点时手动执行：当场记录，到点不再触发；触发时间写错、没排上的也记；停用的与别的触发器不记', () => {
    const fired: string[] = [];
    const ledger = new Map<string, number>();
    const tm = onceManager(fired, ledger);
    const once = (id: string, runAt: string, enabled = true): WorkflowDef => ({
      id,
      enabled,
      trigger: { type: 'once', runAt },
      nodes: [{ id: 'a', type: 'wait', seconds: 0 }],
    });
    const later = new Date(Date.now() + DAY).toISOString();
    const armed = once('zz-once-manual', later);
    tm.register(armed);

    tm.ranManually(armed);
    tm.ranManually(once('zz-once-misspelt', '明天上午九点'));
    tm.ranManually(once('zz-once-disabled', later, false));
    tm.ranManually({ ...armed, id: 'zz-manual', trigger: { type: 'manual' } });
    expect([...ledger.keys()]).toEqual(['zz-once-manual', 'zz-once-misspelt']);
    vi.advanceTimersByTime(2 * DAY);
    expect(fired).toEqual([]);
  });

  it('runAt 已过：注册即排补触发；紧接着 unregister 或 dispose 的，补触发不再执行、不记录', () => {
    const fired: string[] = [];
    const ledger = new Map<string, number>();
    const tm = onceManager(fired, ledger);

    tm.register(pastOnce('zz-kept'));
    tm.register(pastOnce('zz-recorded'));
    ledger.set('zz-recorded', 0);
    vi.runAllTimers();
    expect(ledger.get('zz-recorded')).toBe(0);
    expect(fired, '对照：不撤的照常补触发').toEqual(['zz-kept']);

    tm.register(pastOnce('zz-unregistered'));
    tm.unregister('zz-unregistered');
    tm.register(pastOnce('zz-disposed'));
    tm.dispose();
    vi.runAllTimers();
    expect(fired).toEqual(['zz-kept']);
    expect([...ledger.keys()]).toEqual(['zz-recorded', 'zz-kept']);
  });
});
