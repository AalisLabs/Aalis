import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, type Logger } from '../../packages/core/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { parseConfig } from '../../packages/schema-config/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// 无效 roots 在 createRoot/mkdir 之前拒绝；空数组只检查解析结果，避免在工作区创建默认目录。
const apps: App[] = [];
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aalis-storage-cfg-'));
});
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  rmSync(home, { recursive: true, force: true });
});

async function start(roots: unknown) {
  const app = new App({ logLevel: 'error' });
  apps.push(app);
  provideHostPaths(app, home);
  await app.plugin(storageLocal, { roots });
  await pluginsSettled(app);
  return app.plugins.getStatus().find(p => p.instanceId === storageLocal.name);
}

describe('plugin-storage-local roots 配置', () => {
  it.each([
    [{ name: 'custom', path: false }],
    [{ name: 'custom', path: '/tmp/x', readable: 'false' }],
    [[null]],
  ])('显式坏条目拒绝整个数组，不回落默认根：%j', async roots => {
    const state = await start(roots);
    expect(state?.state).toBe('error');
    expect(state?.error).toContain('roots');
  });

  it('显式空数组保留空值，供插件按原规则使用内部根', () => {
    expect(parseConfig(storageLocal.configSchema!, { roots: [] }).roots).toEqual([]);
  });

  it('语义无效的根只记错误类别，不把配置路径写入日志', async () => {
    const warnings: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: message => void warnings.push(String(message)),
      error() {},
      child: () => logger,
    };
    const app = new App({ logger });
    apps.push(app);
    provideHostPaths(app, home);
    await app.plugin(storageLocal, { roots: [{ name: 'bad/name', path: '/private/canary', readable: true }] });
    // 用户根一个都不剩时照常激活（插件自己的数据在内部根里），只告警缺了文件工具的工作根
    expect(app.plugins.getPlugin(storageLocal.name)?.state).toBe('active');
    expect(warnings.some(w => w.includes('没有可用的用户根'))).toBe(true);
    expect(warnings.some(w => w.includes('非法根名'))).toBe(true);
    expect(warnings.join('\n')).not.toContain('/private/canary');
    expect(warnings.join('\n')).not.toContain('bad/name');
  });

  describe('workspace 根：没写 path 时是数据目录下的 workspace，写了以用户的为准', () => {
    async function start(config: Record<string, unknown>) {
      const app = new App({ logLevel: 'error' });
      apps.push(app);
      const real = realpathSync(home);
      provideHostPaths(app, real);
      await app.plugin(storageLocal, config);
      return { local: app.bind({ storage }).storage.use, real };
    }

    it('roots 没配：缺省的 workspace 根在数据目录下的 workspace', async () => {
      const { local, real } = await start({});
      expect(await local.resolveLocalPath?.('workspace:/')).toBe(join(real, 'workspace'));
    });

    it('roots 里的条目没写 path：同样在数据目录下的 workspace', async () => {
      const { local, real } = await start({
        roots: [{ name: 'workspace', readable: true, writable: true }],
      });
      expect(await local.resolveLocalPath?.('workspace:/')).toBe(join(real, 'workspace'));
    });

    it('roots 里给 workspace 根写了 path：以用户的为准', async () => {
      const { local, real } = await start({
        roots: [{ name: 'workspace', path: 'zz-mine', readable: true, writable: true }],
      });
      expect(await local.resolveLocalPath?.('workspace:/')).toBe(join(real, 'zz-mine'));
    });
  });
});
