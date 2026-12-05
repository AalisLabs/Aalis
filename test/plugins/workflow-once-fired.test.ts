import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import { type WorkflowDef, type WorkflowService, workflow } from '../../packages/api-workflow/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import workflowPlugin from '../../packages/plugin-workflow/src/index.js';
import { type TriggerCaps, TriggerManager } from '../../packages/plugin-workflow/src/triggers.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { ref } from '../fixtures/service-ref.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';

// ════════════════════════════════════════════════════════════
// once 触发器一生只触发一次：firedAt 与运行历史同落 runsFile，
// 重复注册（workflow_define 再来一次）与重启/重建服务实例都不该再跑。
// 曾经只靠内存里的 setTimeout/setImmediate 记状态，于是"时间已过则立即补触发"
// 在每次注册、每次进程启动时都重放一遍——过期的 once 变成了"每次启动都跑"。
// 真 fs storage + 真 tools + 真插件装卸驱动。
// ════════════════════════════════════════════════════════════

const pastOnce = (id: string): WorkflowDef => ({
  id,
  trigger: { type: 'once', runAt: new Date(Date.now() - 60_000).toISOString() },
  nodes: [{ id: 'a', type: 'tool', tool: 'zz_count' }],
});

const waitUntil = async (pred: () => boolean, timeoutMs = 3000): Promise<boolean> => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return true;
    await new Promise(r => setTimeout(r, 20));
  }
  return pred();
};

describe('workflow once 触发器只触发一次（真 fs 持久化）', () => {
  let base: string;
  let apps: App[];
  let calls: number;

  /** 定义目录（workspace:/workflows），即数据目录的 workspace/workflows */
  const defsDir = () => join(base, 'workspace', 'workflows');

  const boot = async (): Promise<{ app: App; svc: WorkflowService }> => {
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    // runsFile 落在 data 根（数据目录的 state/），定义目录在 workspace 根
    await app.plugin(storageLocalPlugin);
    // tools 的必需依赖：会话设置的替身，各会话没有自己的值
    await app.plugin(sessionValuesPlugin({}));
    await app.plugin(toolsPlugin, {});
    await app.plugin(cronEnginePlugin, {});
    // 宿主侧登记测试工具：与插件同一套描述符装配，登记归属根激活
    app.bind({ tools: toolsService }).tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'zz_count', description: '计数', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => {
        calls++;
        return { content: 'ok' };
      },
      policy: { level: 0, confirm: false },
    });
    await app.plugin(workflowPlugin, { enableTools: false });
    // 插件停在 pending（required 依赖缺席）时会让整条用例悄悄空转，装载后当场判死
    for (const id of [
      '@aalis/plugin-storage-local',
      '@aalis/plugin-tools',
      '@aalis/plugin-cron-engine',
      '@aalis/plugin-workflow',
    ]) {
      const state = app.plugins.getPlugin(id)?.state;
      if (state !== 'active') throw new Error(`插件 "${id}" 未激活（state=${state}）`);
    }
    return { app, svc: app.bind({ services }).services.use.get(workflow) as WorkflowService };
  };

  /** 读 runsFile 里的 once 记录（文件还没落盘视为空） */
  const readLedger = (): Record<string, number> => {
    try {
      const raw = JSON.parse(readFileSync(join(base, 'state', 'workflow-runs.json'), 'utf-8')) as {
        onceFired?: Record<string, number>;
      };
      return raw.onceFired ?? {};
    } catch {
      return {};
    }
  };

  /** 等 runsFile 里出现该 workflow 的 once 记录（落盘是异步串行链） */
  const waitLedger = (id: string) => waitUntil(() => typeof readLedger()[id] === 'number');

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-wf-once-'));
    mkdirSync(join(base, 'state'), { recursive: true });
    mkdirSync(defsDir(), { recursive: true });
    apps = [];
    calls = 0;
  });

  afterEach(async () => {
    for (const a of apps) await a.stop();
    chmodSync(defsDir(), 0o755);
    rmSync(base, { recursive: true, force: true });
  });

  it('同一 workflow 注册两次，只跑一次', async () => {
    const { svc } = await boot();
    const def = pastOnce('zz-once-twice');

    await svc.defineWorkflow(def, { persist: false });
    await svc.defineWorkflow(def, { persist: false });

    expect(await waitUntil(() => calls >= 1)).toBe(true);
    await new Promise(r => setTimeout(r, 200)); // 留出第二次触发的机会
    expect(calls, '第二次注册不得再触发').toBe(1);
    expect(await waitLedger('zz-once-twice'), 'firedAt 应落进 runsFile').toBe(true);
  });

  it('重建服务实例（同一持久化）后不再跑', async () => {
    const first = await boot();
    await first.svc.defineWorkflow(pastOnce('zz-once-restart'), { persist: true });

    expect(await waitUntil(() => calls >= 1)).toBe(true);
    expect(await waitLedger('zz-once-restart')).toBe(true);
    await first.app.stop();

    // 定义仍在 workspace:/workflows 里，新实例启动时会重新注册这个 once
    await boot();
    await new Promise(r => setTimeout(r, 200));
    expect(calls, '重建后 once 不得重放').toBe(1);
  });

  it('runWorkflow 手动执行没到点的 once：算触发过，记录落进 runsFile', async () => {
    const id = 'zz-once-manual';
    const { app, svc } = await boot();
    const runAt = new Date(Date.now() + 60_000).toISOString();
    await svc.defineWorkflow(
      { id, trigger: { type: 'once', runAt }, nodes: [{ id: 'a', type: 'tool', tool: 'zz_count' }] },
      { persist: true },
    );

    await svc.runWorkflow(id, {}, 'manual:zz');
    expect(calls).toBe(1);
    await app.stop(); // 拆卸等排队的落盘写完
    expect(readLedger()[id]).toBeTypeOf('number');
  });

  it('手删定义文件后同 id 重建，可再触发一次', async () => {
    const id = 'zz-once-rebuild';
    const first = await boot();
    await first.svc.defineWorkflow(pastOnce(id), { persist: true });

    expect(await waitUntil(() => calls >= 1)).toBe(true);
    expect(await waitLedger(id)).toBe(true);
    await first.app.stop();

    // 绕开 removeWorkflow 直接删定义文件：这条路清不掉记录，启动扫描时才补清
    rmSync(join(defsDir(), `${id}.yaml`));

    const second = await boot();
    expect(await waitUntil(() => readLedger()[id] === undefined), '定义不存在，记录应随之清除').toBe(true);

    await second.svc.defineWorkflow(pastOnce(id), { persist: true });
    expect(await waitUntil(() => calls >= 2), '同 id 重建算新工作流，应再触发一次').toBe(true);
  });

  // 定义写下之后把定义目录改成只读，里面的定义文件删不掉（EACCES）；root 不受目录权限约束，按 root 跑时跳过
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '定义文件删不掉时 removeWorkflow 报错，定义与 once 记录都保留，重启不重放；只在内存里的定义照常删除',
    async () => {
      const id = 'zz-once-undeletable';
      const first = await boot();
      await first.svc.defineWorkflow(pastOnce(id), { persist: true });
      expect(await waitUntil(() => calls >= 1)).toBe(true);
      expect(await waitLedger(id)).toBe(true);
      chmodSync(defsDir(), 0o555);

      const removing = first.svc.removeWorkflow(id);
      await expect(removing).rejects.toThrow(`删除 workflow 文件 ${id}.yaml 失败`);
      await expect(removing).rejects.toMatchObject({ text: { key: 'deleteFileFailed' } });
      expect(first.svc.getWorkflow(id), '文件还在，定义不得从列表消失').toBeDefined();
      // 只在内存里的定义没有文件会被重新载入：定义目录只读也照常删除
      await first.svc.defineWorkflow(
        { id: 'zz-mem', trigger: { type: 'manual' }, nodes: [{ id: 'a', type: 'tool', tool: 'zz_count' }] },
        { persist: false },
      );
      expect(await first.svc.removeWorkflow('zz-mem')).toBe(true);
      expect(first.svc.getWorkflow('zz-mem')).toBeUndefined();
      await first.app.stop(); // 拆卸等排队的落盘写完
      expect(readLedger()[id], 'once 记录不得清掉').toBeTypeOf('number');

      // 定义文件还在：新实例重新载入它，记录仍在就不得重放
      const second = await boot();
      await new Promise(r => setTimeout(r, 200));
      expect(calls, '重启后 once 不得重放').toBe(1);
      // 启动时从文件载入的定义同样算有文件：删不掉照样报错
      await expect(second.svc.removeWorkflow(id)).rejects.toThrow(`删除 workflow 文件 ${id}.yaml 失败`);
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
function onceManager(fired: string[], ledger: Map<string, number>): TriggerManager {
  const noopLogger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
  const unusable = (what: string) => (): never => {
    throw new Error(`once 触发器不应使用 ${what}`);
  };
  const caps: TriggerCaps = {
    cronEngine: ref(),
    events: { on: unusable('事件总线'), emit: unusable('事件总线') },
    logger: noopLogger,
    signal: new AbortController().signal,
    // 这里的 runAt 都写对了：触发器校验一律放行
    triggerError: () => null,
  };
  return new TriggerManager(
    caps,
    id => {
      fired.push(id);
    },
    {
      onceLedgerReadable: () => true,
      onceFiredAt: id => ledger.get(id),
      markOnceFired: id => {
        ledger.set(id, Date.now());
      },
    },
  );
}

describe('once 触发器的定时（假时钟）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runAt = +30 天：推进 25 天不触发不记录，到点才触发一次', () => {
    const fired: string[] = [];
    const ledger = new Map<string, number>();
    const tm = onceManager(fired, ledger);

    const runAt = new Date(Date.now() + 30 * DAY).toISOString();
    tm.register({
      id: 'zz-once-far',
      trigger: { type: 'once', runAt },
      nodes: [{ id: 'a', type: 'tool', tool: 'zz_count' }],
    } as WorkflowDef);

    // 25 天已越过 setTimeout 上限（24.8 天）：溢出写法在这里就已经触发过了
    vi.advanceTimersByTime(25 * DAY);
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

  it('没到点时手动执行：当场记录、撤掉定时器，到点不再触发；没排着 once 的手动执行不记录', () => {
    const fired: string[] = [];
    const ledger = new Map<string, number>();
    const tm = onceManager(fired, ledger);
    tm.register({
      id: 'zz-once-manual',
      trigger: { type: 'once', runAt: new Date(Date.now() + DAY).toISOString() },
      nodes: [{ id: 'a', type: 'tool', tool: 'zz_count' }],
    } as WorkflowDef);

    tm.ranManually('zz-once-manual');
    tm.ranManually('zz-not-registered');
    expect([...ledger.keys()]).toEqual(['zz-once-manual']);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(2 * DAY);
    expect(fired).toEqual([]);
  });

  it('runAt 已过：注册即排补触发；紧接着 unregister 或 dispose 的，补触发不再执行、不记录', () => {
    const fired: string[] = [];
    const ledger = new Map<string, number>();
    const tm = onceManager(fired, ledger);

    tm.register(pastOnce('zz-kept'));
    vi.runAllTimers();
    expect(fired, '对照：不撤的照常补触发').toEqual(['zz-kept']);

    tm.register(pastOnce('zz-unregistered'));
    tm.unregister('zz-unregistered');
    tm.register(pastOnce('zz-disposed'));
    tm.dispose();
    vi.runAllTimers();
    expect(fired).toEqual(['zz-kept']);
    expect([...ledger.keys()]).toEqual(['zz-kept']);
  });
});
