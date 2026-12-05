import { afterEach, describe, expect, it } from 'vitest';
import { authority, hashedName, type OperationPolicy } from '../../packages/api-authority/src/index.js';
import { hostConfig } from '../../packages/api-host-config/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { type App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// 权限设置认两种写法：`tool:<名字>` 管所有叫这个名字的，`tool:<名字_hash>` 只管那一条。全局禁用与权限组放行任一个命中即算，
// 门槛覆盖带 hash 的压过不带的。权限页每条登记一行，行键是带 hash 的写法，改了存它。
// ════════════════════════════════════════════════════════════

const ALICE = { platform: 'onebot', userId: 'alice' };
const A = 'zz-a';
const B = 'zz-b';
const ALIAS_A = hashedName('same', A);
const ALIAS_B = hashedName('same', B);

/** 一个插件登记一条叫 same 的工具，回自己的名字 */
const sameTool = (name: string, policy: OperationPolicy) =>
  definePlugin({
    name,
    uses: { tools },
    apply({ tools }) {
      tools.use.register({
        policy,
        definition: {
          type: 'function',
          function: { name: 'same', description: '同名', parameters: { type: 'object', properties: {} } },
        },
        handler: async () => `来自 ${name}`,
      });
    },
  });

const running: Array<{ app: App; pages: PageHost }> = [];
afterEach(async () => {
  for (const { app, pages } of running.splice(0)) {
    await app.stop();
    pages.dispose();
  }
});

async function boot(config: Record<string, unknown> = {}, policy: OperationPolicy = { level: 1, confirm: false }) {
  const { app } = hostedApp(config);
  const pages = pageHost();
  running.push({ app, pages });
  await registerHubs(app);
  const host = app.bind({ provide, services, tools, hostConfig });
  host.provide.use(webuiServer, pages.service);
  host.provide.use(storage, memoryStorage().service as never);
  await app.plugins.register(sessionValuesPlugin({}), {});
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(authorityPlugin, {});
  await app.plugins.register(sameTool(A, policy), {});
  await app.plugins.register(sameTool(B, policy), {});
  const manager = host.services.use.get(authority) as AuthorityManager;
  const run = async (name: string) =>
    (await host.tools.use.execute(name, {}, toolRequest({ sessionId: 's1', inbound: {}, ...ALICE }))).content;
  const act = async (action: string, body: Record<string, unknown>) => {
    const reply = await pages.act('authority', action, body);
    if (reply.status !== 200) throw new Error(`${reply.status} ${toSource((reply.body as { error: TextRef }).error)}`);
    return toSource((reply.body as { message: TextRef }).message);
  };
  return { app, pages, manager, run, act, config: host.hostConfig.use };
}

describe('全局禁用', () => {
  it('写原名：两条同名的都拒（含以 alias 露出的）；写 alias：只拒那一条', async () => {
    const byName = await boot({ deniedCapabilities: ['tool:same'] }, { level: 0, confirm: false });
    expect(await byName.run('same')).toContain('已被系统禁用');
    expect(await byName.run(ALIAS_B)).toContain('已被系统禁用：tool:same');

    const byAlias = await boot({ deniedCapabilities: [`tool:${ALIAS_B}`] }, { level: 0, confirm: false });
    expect(await byAlias.run('same')).toBe(`来自 ${A}`);
    expect(await byAlias.run(ALIAS_B)).toContain(`已被系统禁用：tool:${ALIAS_B}`);
  });
});

describe('门槛覆盖', () => {
  it('不带 hash 的管两条；带 hash 的压过不带的', async () => {
    const { manager, run } = await boot({
      authorityOverrides: { 'tool:same': { level: 3 }, [`tool:${ALIAS_B}`]: { level: 1 } },
    });
    manager.setUserLevel(ALICE, 1);
    expect(await run('same')).toContain('需等级 3');
    expect(await run(ALIAS_B)).toBe(`来自 ${B}`);
  });
});

describe('权限组放行', () => {
  it('条目写 alias 只放那一条', async () => {
    const { manager, run } = await boot({ authorityGroups: { one: [`tool:${ALIAS_B}`] } });
    manager.setUserGroups(ALICE, ['one']);
    expect(await run('same')).toContain('需等级 1');
    expect(await run(ALIAS_B)).toBe(`来自 ${B}`);
  });
});

describe('权限页「操作门槛」', () => {
  const rowsOf = async (pages: PageHost, plugin: string) =>
    toSource(await pages.data<Array<Record<string, unknown>>>('authority', 'operations', { rowKey: plugin }));

  it('工具每条登记一行，行键是 tool:<alias>，显示带所属插件；改了存 alias 键，「恢复」删它', async () => {
    const { pages, act, config } = await boot();
    const [rowA] = await rowsOf(pages, A);
    const [rowB] = await rowsOf(pages, B);
    expect(rowA).toMatchObject({ capability: `tool:${ALIAS_A}` });
    expect(rowB).toMatchObject({ capability: `tool:${ALIAS_B}` });
    expect(rowB.display).toContain('same');
    expect(rowB.display).toContain(B);
    expect(await act('setToolPolicy', { rowKey: `tool:${ALIAS_B}`, input: { level: '3' } })).toBe(
      `tool:${ALIAS_B} 现在是：3`,
    );
    expect(config.get('authorityOverrides')).toEqual({ [`tool:${ALIAS_B}`]: { level: 3 } });
    expect(await act('setToolPolicy', { rowKey: `tool:${ALIAS_B}`, input: {} })).toBe(
      `tool:${ALIAS_B} 已恢复插件的声明`,
    );
    expect(config.get('authorityOverrides')).toEqual({});
  });

  it('不带 hash 的覆盖同时生效时，这一行的门槛照它算，并写明另有管所有同名的覆盖', async () => {
    const { pages } = await boot({ authorityOverrides: { 'tool:same': { level: 3 } } });
    const [rowB] = await rowsOf(pages, B);
    expect(rowB.effective).toMatch(/^3[；;].*tool:same/);
  });

  it('卸掉排前的一家后，页面存的 alias 键不落到另一家头上', async () => {
    const { app, act, manager, run } = await boot();
    manager.setUserLevel(ALICE, 1);
    await act('setToolPolicy', { rowKey: `tool:${ALIAS_A}`, input: { level: 'owner' } });
    expect(await run('same')).toContain('只限 owner');
    await app.plugins.unload(A);
    expect(await run('same')).toBe(`来自 ${B}`);
  });
});

describe('authorize 带 alias', () => {
  it('两种写法都认：放行条目与禁用写 alias 的也命中', async () => {
    const { manager } = await boot({ authorityGroups: { one: ['command:x_abcd'] } });
    manager.setUserGroups(ALICE, ['one']);
    const request = { capability: 'command:x', alias: 'command:x_abcd', level: 2 };
    expect(manager.authorize([ALICE], request)).toBeNull();
    expect(manager.authorize([ALICE], { capability: 'command:x', level: 2 })).not.toBeNull();
    const denied = await boot({ deniedCapabilities: ['command:x_abcd'] });
    expect(denied.manager.authorize([{ platform: 'webui', userId: 'console' }], request)).not.toBeNull();
  });

  it('门槛覆盖写 alias 的也作用于带 alias 的裁决', async () => {
    const { manager } = await boot({ authorityOverrides: { 'command:x_abcd': { level: 3 } } });
    manager.setUserLevel(ALICE, 2);
    expect(manager.authorize([ALICE], { capability: 'command:x', alias: 'command:x_abcd', level: 0 })).not.toBeNull();
    expect(manager.authorize([ALICE], { capability: 'command:x', level: 0 })).toBeNull();
  });
});
