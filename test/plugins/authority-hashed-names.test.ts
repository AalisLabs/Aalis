import { afterEach, describe, expect, it } from 'vitest';
import { authority, hashedName, type OperationPolicy } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { type App, definePlugin, hostConfig, type Logger, provide, services } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { ref } from '../fixtures/service-ref.js';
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

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

/** 给了指令注册表时一并提供 */
async function boot(
  config: Record<string, unknown> = {},
  policy: OperationPolicy = { level: 1, confirm: false },
  registry?: CommandRegistry,
) {
  const { app } = hostedApp(config);
  const pages = pageHost();
  running.push({ app, pages });
  await registerHubs(app);
  const host = app.bind({ provide, services, tools, hostConfig });
  host.provide.use(webuiServer, pages.service);
  host.provide.use(storage, memoryStorage().service as never);
  if (registry) host.provide.use(commands, registry);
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

  it('不带 hash 的覆盖管着这一行时，改这一行的回执写的是守卫实际用的生效声明：留空的项按不带 hash 的覆盖', async () => {
    const { pages, act } = await boot({ authorityOverrides: { 'tool:same': { confirm: true } } });
    expect(await act('setToolPolicy', { rowKey: `tool:${ALIAS_B}`, input: { level: '3' } })).toBe(
      `tool:${ALIAS_B} 现在是：3；要确认`,
    );
    const [rowB] = await rowsOf(pages, B);
    expect(rowB.effective).toMatch(/^3；要确认；.*tool:same/);
  });

  it('不带 hash 的覆盖管着这一行时，全留空的回执写此后的生效声明，不说已恢复插件的声明', async () => {
    const { act, config, manager, run } = await boot(
      { authorityOverrides: { 'tool:same': { level: 1 }, [`tool:${ALIAS_B}`]: { level: 3 } } },
      { level: 'owner', confirm: false },
    );
    manager.setUserLevel(ALICE, 1);
    expect(await act('setToolPolicy', { rowKey: `tool:${ALIAS_B}`, input: {} })).toBe(`tool:${ALIAS_B} 现在是：1`);
    expect(config.get('authorityOverrides')).toEqual({ 'tool:same': { level: 1 } });
    expect(await run(ALIAS_B)).toBe(`来自 ${B}`);
  });

  it('整组留空：有不带 hash 的门槛覆盖管着的写明几项仍按它；那条覆盖没改门槛的照写已恢复', async () => {
    const held = await boot({ authorityOverrides: { 'tool:same': { level: 1 } } }, { level: 'owner', confirm: false });
    await held.app.plugins.register(
      definePlugin({
        name: 'zz-c',
        uses: { tools },
        apply({ tools }) {
          for (const name of ['same', 'other']) {
            tools.use.register({
              policy: { level: 'owner', confirm: false },
              definition: {
                type: 'function',
                function: { name, description: name, parameters: { type: 'object', properties: {} } },
              },
              handler: async () => name,
            });
          }
        },
      }),
      {},
    );
    expect(await held.act('setGroupLevel', { rowKey: 'zz-c', input: {} })).toBe(
      '已去掉 zz-c 的 2 项操作各自设的门槛；其中 1 项仍按不带 hash 的覆盖，没有恢复插件的声明',
    );
    const confirmOnly = await boot({ authorityOverrides: { 'tool:same': { confirm: true } } });
    expect(await confirmOnly.act('setGroupLevel', { rowKey: B, input: {} })).toBe(
      `${B} 的 1 项操作的门槛已恢复插件的声明`,
    );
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
    const { manager } = await boot({ authorityGroups: { one: ['command:x_abcd1234'] } });
    manager.setUserGroups(ALICE, ['one']);
    const request = { capability: 'command:x', alias: 'command:x_abcd1234', level: 2 };
    expect(manager.authorize([ALICE], request)).toBeNull();
    expect(manager.authorize([ALICE], { capability: 'command:x', level: 2 })).not.toBeNull();
    const denied = await boot({ deniedCapabilities: ['command:x_abcd1234'] });
    expect(denied.manager.authorize([{ platform: 'webui', userId: 'console' }], request)).not.toBeNull();
  });

  it('门槛覆盖写 alias 的也作用于带 alias 的裁决', async () => {
    const { manager } = await boot({ authorityOverrides: { 'command:x_abcd1234': { level: 3 } } });
    manager.setUserLevel(ALICE, 2);
    expect(
      manager.authorize([ALICE], { capability: 'command:x', alias: 'command:x_abcd1234', level: 0 }),
    ).not.toBeNull();
    expect(manager.authorize([ALICE], { capability: 'command:x', level: 0 })).toBeNull();
  });
});

describe('authorize 不带 alias：按这个名字此刻登记着的每一条判', () => {
  it('同名两条只收紧一条即不过；那一条卸掉后照剩下的一条判，页上对它的改动与禁用都生效', async () => {
    const { app, manager, act } = await boot({ authorityOverrides: { [`tool:${ALIAS_B}`]: { level: 3 } } });
    manager.setUserLevel(ALICE, 1);
    expect(toSource(manager.authorize([ALICE], { capability: 'tool:same', level: 1 }))).toContain('需等级 3');
    await app.plugins.unload(B);
    expect(manager.authorize([ALICE], { capability: 'tool:same', level: 1 })).toBeNull();

    const request = { capability: 'tool:same', level: 'owner' as const };
    expect(manager.authorize([ALICE], request)).not.toBeNull();
    await act('setToolPolicy', { rowKey: `tool:${ALIAS_A}`, input: { level: '1' } });
    expect(manager.authorize([ALICE], request)).toBeNull();
    await act('denyCapability', { input: { pattern: `tool:${ALIAS_A}` } });
    expect(toSource(manager.authorize([{ platform: 'webui', userId: 'console' }], request))).toContain(
      `tool:${ALIAS_A}`,
    );
  });
});

describe('指令', () => {
  /** A、B 两个插件各登记一条 /status，门槛都是 1 */
  async function bootCommands(config: Record<string, unknown> = {}) {
    const registry = new CommandRegistry(silent, ref(), ref());
    const booted = await boot(config, undefined, registry);
    for (const plugin of [A, B]) {
      registry
        .command('status', `${plugin} 的状态`, {
          pluginName: plugin,
          seat: plugin,
          policy: { level: 1, confirm: false },
        })
        .action(() => `来自 ${plugin}`);
    }
    booted.manager.setUserLevel(ALICE, 1);
    const run = (name: string) =>
      registry.run(name, { sessionId: 's1', ...ALICE, people: [ALICE], args: [], raw: '' }).then(toSource);
    return { ...booted, run };
  }
  const STATUS_A = hashedName('status', A);
  const STATUS_B = hashedName('status', B);

  it('不带 hash 的覆盖管两层；带 hash 的只管那一层，压过不带的', async () => {
    const { run } = await bootCommands({
      authorityOverrides: { 'command:status': { level: 3 }, [`command:${STATUS_B}`]: { level: 1 } },
    });
    expect(await run('status')).toContain('需等级 3');
    expect(await run(STATUS_A)).toContain('需等级 3');
    expect(await run(STATUS_B)).toBe(`来自 ${B}`);
  });

  it('authorize 不带 alias 时每一层各按自己的写法判：只收紧一层即不过，带 alias 的只看那一层', async () => {
    const { manager } = await bootCommands({ authorityOverrides: { [`command:${STATUS_B}`]: { level: 3 } } });
    const request = { capability: 'command:status', level: 1 };
    expect(toSource(manager.authorize([ALICE], request))).toContain('需等级 3');
    expect(manager.authorize([ALICE], { ...request, alias: `command:${STATUS_A}` })).toBeNull();
  });

  it('权限页每层一行，行键 command:<alias>，显示带所属插件；不带 hash 的覆盖同时生效时写明', async () => {
    const { pages } = await bootCommands({ authorityOverrides: { 'command:status': { level: 3 } } });
    const rows = async (plugin: string) =>
      toSource(await pages.data<Array<Record<string, unknown>>>('authority', 'operations', { rowKey: plugin }));
    const [rowA] = await rows(A);
    const [rowB] = await rows(B);
    expect(rowA).toMatchObject({ capability: `command:${STATUS_A}` });
    expect(rowB).toMatchObject({ capability: `command:${STATUS_B}` });
    expect(rowB.display).toContain('/status');
    expect(rowB.display).toContain(B);
    expect(rowB.effective).toMatch(/^3[；;].*command:status/);
  });

  it('两层声明不同：栈顶那一行分开写原名与 alias 两条路，各自对得上按它执行时的；两条路相同时照旧一项', async () => {
    const registry = new CommandRegistry(silent, ref(), ref());
    const { pages, act } = await boot({}, undefined, registry);
    const declared: Array<[string, OperationPolicy]> = [
      [A, { level: 0, confirm: false }],
      [B, { level: 'owner', confirm: true }],
    ];
    for (const [plugin, policy] of declared) {
      registry
        .command('status', `${plugin} 的状态`, { pluginName: plugin, seat: plugin, policy })
        .action(() => `来自 ${plugin}`);
    }
    const run = (name: string) =>
      registry.run(name, { sessionId: 's1', ...ALICE, people: [ALICE], args: [], raw: '' }).then(toSource);
    const row = async (plugin: string) =>
      toSource(await pages.data<Array<Record<string, unknown>>>('authority', 'operations', { rowKey: plugin })).find(
        each => String(each.capability).startsWith('command:'),
      );
    // 0 级的人：原名取两层里最严的，栈顶那层的 alias 只按它自己那层
    expect(await run('status')).toBe('权限不足："command:status" 只限 owner');
    expect(await run(STATUS_A)).toBe(`来自 ${A}`);
    const paths = `/status：只有 owner，要确认；/${STATUS_A}：0`;
    expect(await row(A)).toMatchObject({ declared: paths, effective: paths });
    // 被压住的那层只管它的 alias
    expect(await row(B)).toMatchObject({ declared: '只有 owner；要确认', effective: '只有 owner；要确认' });
    // 只改门槛：两条路只差确认，回执与生效的都分开写
    expect(await act('setCommandPolicy', { rowKey: `command:${STATUS_A}`, input: { level: '1' } })).toBe(
      `command:${STATUS_A} 现在是：/status：1，要确认；/${STATUS_A}：1`,
    );
    expect((await row(A))?.effective).toBe(`/status：1，要确认；/${STATUS_A}：1`);
    // 只改确认：两条路只差门槛，同样分开写
    expect(await act('setCommandPolicy', { rowKey: `command:${STATUS_A}`, input: { confirm: 'no' } })).toBe(
      `command:${STATUS_A} 现在是：/status：只有 owner；/${STATUS_A}：0`,
    );
    expect((await row(A))?.effective).toBe(`/status：只有 owner；/${STATUS_A}：0`);
    // 门槛与确认都改了：两条路相同，照旧一项
    expect(await act('setCommandPolicy', { rowKey: `command:${STATUS_A}`, input: { level: '1', confirm: 'no' } })).toBe(
      `command:${STATUS_A} 现在是：1`,
    );
    expect(await row(A)).toMatchObject({ declared: paths, effective: '1' });
  });
});
