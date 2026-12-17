import { afterEach, describe, expect, it } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { type App, provide, services } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideEvents } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';

// ════════════════════════════════════════════════════════════
// 配置 save() 可等待后，管理动作里「内存态变更」与「等落盘」的先后就有了语义：
// 内存里的变更必须在同一同步段完成，再等持久化，否则保存拒绝时变更永不执行。
// 本文件用拒绝落盘的 ConfigProvider 钉住「内存动作不依赖落盘成功」。
// ════════════════════════════════════════════════════════════

const running: Array<{ app: App; pages: PageHost }> = [];
afterEach(async () => {
  for (const { app, pages } of running.splice(0)) {
    await app.stop();
    pages.dispose();
  }
});

/** 工具服务替身登记着的那个工具的声明：2 级、要确认 */
const DECLARED = { level: 2, confirm: true } as const;

/** 一个落盘必拒的 App；工具服务替身登记着 zz-a 的一个工具 */
async function boot() {
  const { app } = hostedApp(
    {},
    {
      provider: {
        save: async () => {
          throw new Error('disk full');
        },
      },
    },
  );
  provideEvents(app);
  const pages = pageHost();
  running.push({ app, pages });
  const host = app.bind({ provide, services });
  host.provide.use(webuiServer, pages.service);
  host.provide.use(storage, {
    readFile: async () => {
      throw Object.assign(new Error('不存在'), { code: 'ENOENT' });
    },
    writeFile: async () => undefined,
  } as never);
  host.provide.use(tools, {
    getAll: () => [
      { name: 'zz_tool', alias: 'zz_tool_0000', exposed: 'zz_tool', pluginName: 'zz-a', policy: DECLARED },
    ],
    getGroups: () => [],
    setExecutionGuard: () => {},
  } as never);

  await app.plugins.register(authorityPlugin, {});

  const manager = host.services.use.get(authority) as AuthorityManager | undefined;
  if (!manager) throw new Error('authority 服务未注册 —— 插件未启动');

  return { manager, pages };
}

describe('权限页的动作：内存态变更不依赖落盘成功', () => {
  it('改操作的确认：保存拒绝时回 500，写明已在本次运行生效、没写进配置文件及原因；改动已生效，页面照样重取', async () => {
    const { manager, pages } = await boot();
    const before = pages.invalidations.length;
    expect(
      toSource(
        await pages.act('authority', 'setToolPolicy', { rowKey: 'tool:zz_tool_0000', input: { confirm: 'no' } }),
      ),
    ).toEqual({
      status: 500,
      body: { error: '已在本次运行中生效，但没写进配置文件：disk full' },
    });
    expect(manager.policyOf('tool:zz_tool_0000', DECLARED)).toEqual({ level: 2, confirm: false });
    expect(pages.invalidations.slice(before), '改动已生效，表格要跟着重取').toEqual([
      { instance: '@aalis/plugin-authority', pageKey: 'authority' },
    ]);
  });
});
