import { describe, expect, it } from 'vitest';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// once 记录按「现存定义集」清理：列目录失败那次启动看到的是空集，曾据此把记录全清——
// 下次启动所有过期 once 全部重放。目录不存在（ENOENT）是真正的零定义，照常清。
// ════════════════════════════════════════════════════════════

const RUNS_FILE = 'pluginData:/subagent/workflow-runs.json';

function fakeStorage(listCode: string) {
  const files = new Map<string, string>();
  files.set(RUNS_FILE, JSON.stringify({ runs: [], onceFired: { 'zz-old': 1 } }));
  return {
    files,
    service: {
      async list(uri: string): Promise<never> {
        throw Object.assign(new Error(`${listCode}: scandir ${uri}`), { code: listCode });
      },
      async readFile(uri: string) {
        const v = files.get(uri);
        if (v === undefined) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
        return v;
      },
      async writeFile(uri: string, data: string | Buffer) {
        files.set(uri, typeof data === 'string' ? data : data.toString('utf-8'));
      },
    },
  };
}

/** 启动一次子代理插件再停掉（dispose 等落盘），返回运行历史文件里的 once 记录 */
async function bootOnce(listCode: string): Promise<Record<string, number>> {
  const store = fakeStorage(listCode);
  const app = new App({ logger: silentLogger() });
  await registerHubs(app);
  // 宿主侧提供桩 storage：只实现本用例走到的那几个方法
  app.bind({ provide }).provide.use(storage, store.service as never);
  await app.plugins.register(cronEnginePlugin, {});
  await app.plugins.register(subagentPlugin, {});
  // 插件停在 pending（required 依赖缺席）时，"没清掉记录" 会因为根本没启动而恒真
  for (const id of ['@aalis/plugin-cron-engine', '@aalis/plugin-subagent']) {
    const state = app.plugins.getPlugin(id)?.state;
    if (state !== 'active') throw new Error(`插件 "${id}" 未激活（state=${state}）`);
  }
  await app.stop();
  return (JSON.parse(store.files.get(RUNS_FILE) as string) as { onceFired: Record<string, number> }).onceFired;
}

describe('workflow once 记录与定义扫描', () => {
  it('列目录失败（EACCES）那次启动不清掉记录', async () => {
    expect(await bootOnce('EACCES')).toEqual({ 'zz-old': 1 });
  });

  it('目录不存在（ENOENT）= 零定义，记录照常清', async () => {
    expect(await bootOnce('ENOENT')).toEqual({});
  });
});
