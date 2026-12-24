import type { Logger } from '@aalis/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reach } from '../../packages/api-reach/src/index.js';
import { toolFailed, tools } from '../../packages/api-tools/src/index.js';
import { App, type ConfigDocument, ConfigSaveRefusedError, provide } from '../../packages/core/src/index.js';
import mcpClient from '../../packages/plugin-mcp-client/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerNetwork } from '../fixtures/network.js';
import { passingReach } from '../fixtures/reach.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// mcp_set_server_enabled 改的是 mcp-client 自己的配置：reload 换配置只改运行态并重启本插件，
// 工具随后自己写配置文档并落盘，重启后开关不回退。

const NAME = '@aalis/plugin-mcp-client';
// 启用后也只观察 Transport 构造，绝不启动真实命令或连接外部服务。
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    async start(): Promise<void> {
      throw new Error('测试桩：不启动子进程');
    }
    async close(): Promise<void> {}
    async send(): Promise<void> {}
  },
}));
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

type Servers = { servers: Array<{ id: string; enabled?: boolean }> };

/** 开关按写主配置文件交判定：给宿主路径与放行一切的触及替身 */
function passReach(app: App): void {
  provideHostPaths(app, '/zz');
  app.bind({ provide }).provide.use(reach, passingReach);
}

describe('mcp-client 自服务开关落盘', () => {
  it('切换 enabled：reload 自己后运行态与配置文档一致，且落盘一次', async () => {
    const saved: ConfigDocument[] = [];
    // enabled=true 的条目 reload 后会尝试连接；Transport 测试桩直接拒绝
    const server = { id: 'a', command: 'aalis-test-missing-mcp-command', enabled: false };
    const { app, store } = hostedApp(
      { plugins: { [NAME]: { servers: [server] } } },
      {
        provider: {
          save: snapshot => {
            saved.push(structuredClone(snapshot));
          },
        },
      },
    );
    apps.push(app);
    const registry = makeToolRegistry(silent);
    // 测的是工具自身行为而非鉴权：放行守卫代替 plugin-authority（没有守卫时需要鉴权的工具一律被拒）
    registry.setExecutionGuard(async () => ({ ok: true }));
    app.bind({ provide }).provide.use(tools, registry);
    await registerNetwork(app);
    passReach(app);
    await registerFromDoc(app, store, mcpClient);
    await pluginsSettled(app);
    expect(app.plugins.getPlugin(NAME)?.state).toBe('active');

    const out = await registry.execute(
      'mcp_set_server_enabled',
      { id: 'a', enabled: true },
      toolRequest({ sessionId: 't' }),
    );
    expect(JSON.parse(out.content)).toEqual({
      ok: true,
      message: '已将 server「a」设置为 enabled=true，插件正在重载、重载后生效',
    });
    await pluginsSettled(app);

    expect((app.plugins.getPlugin(NAME)?.config as Servers).servers[0].enabled).toBe(true);
    expect((store.getPluginConfig(NAME) as Servers).servers[0].enabled).toBe(true);
    expect(saved).toHaveLength(1);
    // 以配置文档为底改写：解析时补上的 args / env / visibility 默认值不写进文件
    expect((saved[0].plugins[NAME] as Servers).servers[0]).toEqual({ ...server, enabled: true });

    // 按落盘文档重建：开关不回退
    const rebuilt = hostedApp(structuredClone(saved[0]));
    apps.push(rebuilt.app);
    rebuilt.app.bind({ provide }).provide.use(tools, makeToolRegistry(silent));
    await registerNetwork(rebuilt.app);
    await registerFromDoc(rebuilt.app, rebuilt.store, mcpClient);
    await pluginsSettled(rebuilt.app);
    expect((rebuilt.app.plugins.getPlugin(NAME)?.config as Servers).servers[0].enabled).toBe(true);
  });

  it('不加引号的数字 id：解析按字符串收，开关按同一口径找到条目，文档里的原值不动', async () => {
    const server = { id: 7, command: 'aalis-test-missing-mcp-command', enabled: false };
    const { app, store } = hostedApp({ plugins: { [NAME]: { servers: [server] } } });
    apps.push(app);
    const registry = makeToolRegistry(silent);
    registry.setExecutionGuard(async () => ({ ok: true }));
    app.bind({ provide }).provide.use(tools, registry);
    await registerNetwork(app);
    passReach(app);
    await registerFromDoc(app, store, mcpClient);
    await pluginsSettled(app);

    const out = await registry.execute(
      'mcp_set_server_enabled',
      { id: '7', enabled: true },
      toolRequest({ sessionId: 't' }),
    );
    expect(JSON.parse(out.content).message).toContain('已将 server「7」设置为 enabled=true');
    await pluginsSettled(app);
    expect((store.getPluginConfig(NAME) as { servers: unknown[] }).servers[0]).toEqual({ ...server, enabled: true });
  });

  it('trim 后的 id 能找到文档原条目，写回只改变 enabled', async () => {
    const server = { id: '  fs  ', command: 'node', args: [''], env: { TOKEN: 'x' }, enabled: false, extra: 42 };
    const { app, store } = hostedApp({ plugins: { [NAME]: { servers: [server], extraTop: true } } });
    apps.push(app);
    const registry = makeToolRegistry(silent);
    registry.setExecutionGuard(async () => ({ ok: true }));
    app.bind({ provide }).provide.use(tools, registry);
    await registerNetwork(app);
    passReach(app);
    await registerFromDoc(app, store, mcpClient);
    await pluginsSettled(app);

    const listed = await registry.execute('mcp_list_servers', {}, toolRequest({ sessionId: 't' }));
    expect(JSON.parse(listed.content)[0].id).toBe('fs');
    const out = await registry.execute(
      'mcp_set_server_enabled',
      { id: 'fs', enabled: true },
      toolRequest({ sessionId: 't' }),
    );
    expect(out.content).toContain('enabled=true');
    await pluginsSettled(app);
    // 插件写回时原样带着 extraTop，它在 schema 外，宿主按裁剪政策当场裁掉；数组元素里的 extra 不在裁剪范围内
    expect(store.getPluginConfig(NAME)).toEqual({ servers: [{ ...server, enabled: true }] });
  });

  it('落盘被拒：回执说明运行态已切换、插件正在重载，配置文件没写进去与原因', async () => {
    const server = { id: 'a', command: 'aalis-test-missing-mcp-command', enabled: false };
    const { app, store } = hostedApp(
      { plugins: { [NAME]: { servers: [server] } } },
      {
        provider: {
          save: () => {
            throw new ConfigSaveRefusedError('配置文件有尚未生效的外部修改，为免覆盖已拒绝本次保存');
          },
        },
      },
    );
    apps.push(app);
    const registry = makeToolRegistry(silent);
    registry.setExecutionGuard(async () => ({ ok: true }));
    app.bind({ provide }).provide.use(tools, registry);
    await registerNetwork(app);
    passReach(app);
    await registerFromDoc(app, store, mcpClient);
    await pluginsSettled(app);

    const out = await registry.execute(
      'mcp_set_server_enabled',
      { id: 'a', enabled: true },
      toolRequest({ sessionId: 't' }),
    );
    await pluginsSettled(app);

    // 运行态确已切换：只回一个错误的话，agent 会以为什么都没发生
    expect((app.plugins.getPlugin(NAME)?.config as Servers).servers[0].enabled).toBe(true);
    expect(JSON.parse(out.content)).toEqual({
      ok: true,
      message:
        '已将 server「a」设置为 enabled=true（插件正在重载、重载后生效）；写入配置文件失败：配置文件有尚未生效的外部修改，' +
        '为免覆盖已拒绝本次保存。配置文件里仍是原值，重启或配置重新载入后可能回退',
    });
  });

  // 配置文档与运行态不一致时，改成的值可能正是运行态的值：宿主不重载、只写文档与落盘，回执不说重载
  it('运行态已是要改成的值：不重载，回执写明；落盘被拒时另写原因', async () => {
    const server = { id: 'a', command: 'aalis-test-missing-mcp-command', enabled: false };
    let refuse = true;
    const { app, store } = hostedApp(
      { plugins: { [NAME]: { servers: [server] } } },
      {
        provider: {
          save: () => {
            if (refuse) throw new ConfigSaveRefusedError('配置文件有尚未生效的外部修改，为免覆盖已拒绝本次保存');
          },
        },
      },
    );
    apps.push(app);
    const registry = makeToolRegistry(silent);
    registry.setExecutionGuard(async () => ({ ok: true }));
    app.bind({ provide }).provide.use(tools, registry);
    await registerNetwork(app);
    passReach(app);
    await registerFromDoc(app, store, mcpClient);
    await pluginsSettled(app);
    let stateNotices = 0;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    app.plugins.watch(() => void stateNotices++);
    const disable = async () => {
      store.setPluginConfig(NAME, { servers: [{ ...server, enabled: true }] });
      const out = await registry.execute(
        'mcp_set_server_enabled',
        { id: 'a', enabled: false },
        toolRequest({ sessionId: 't' }),
      );
      return JSON.parse(out.content).message;
    };

    expect(await disable()).toBe(
      '已将 server「a」设置为 enabled=false（运行态已是这个值，不用重载）；写入配置文件失败：配置文件有尚未生效的外部修改，' +
        '为免覆盖已拒绝本次保存。配置文件里仍是原值，重启或配置重新载入后可能回退',
    );
    refuse = false;
    expect(await disable()).toBe('已将 server「a」设置为 enabled=false，运行态已是这个值，不用重载');
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(stateNotices).toBe(0);
  });

  it('同时开关两台：两台都改成；等判定期间这一条被删掉的回没有这台，不再写回去', async () => {
    const mk = (id: string) => ({ id, command: 'aalis-test-missing-mcp-command', enabled: true });
    const { app, store } = hostedApp({ plugins: { [NAME]: { servers: [mk('a'), mk('b'), mk('c')] } } });
    apps.push(app);
    const registry = makeToolRegistry(silent);
    registry.setExecutionGuard(async () => ({ ok: true }));
    app.bind({ provide }).provide.use(tools, registry);
    await registerNetwork(app);
    passReach(app);
    await registerFromDoc(app, store, mcpClient);
    await pluginsSettled(app);
    const disable = async (id: string) => {
      const args = { id, enabled: false };
      const { content } = await registry.execute('mcp_set_server_enabled', args, toolRequest({ sessionId: 't' }));
      return JSON.parse(content);
    };
    const enabledOf = ({ servers }: Servers) => Object.fromEntries(servers.map(s => [s.id, s.enabled]));

    expect(await Promise.all([disable('a'), disable('b')])).toEqual([
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ ok: true }),
    ]);
    await pluginsSettled(app);
    const expected = { a: false, b: false, c: true };
    expect(enabledOf(store.getPluginConfig(NAME) as Servers)).toEqual(expected);
    expect(enabledOf(app.plugins.getPlugin(NAME)?.config as Servers)).toEqual(expected);

    // 判定挂着的时候配置文档里删掉了这一条
    registry.setExecutionGuard(async () => {
      store.setPluginConfig(NAME, { servers: [mk('a')] });
      return { ok: true };
    });
    expect(await disable('c')).toEqual({ error: '没有 id="c" 的 server，请先用 mcp_list_servers 查看' });
    expect((store.getPluginConfig(NAME) as Servers).servers.map(s => s.id)).toEqual(['a']);
  });

  it('先开关一台引起重载时，另一台的判定还没回来：回工具已撤回登记、没有改；重载之后再调一次就改成', async () => {
    const mk = (id: string) => ({ id, command: 'aalis-test-missing-mcp-command', enabled: true });
    const { app, store } = hostedApp({ plugins: { [NAME]: { servers: [mk('a'), mk('b')] } } });
    apps.push(app);
    const registry = makeToolRegistry(silent);
    const late = deferred();
    let signal: AbortSignal | undefined;
    registry.setExecutionGuard(async ({ args, signal: given }) => {
      if (args?.id === 'b' && !signal) {
        signal = given;
        await late.promise;
      }
      return { ok: true };
    });
    app.bind({ provide }).provide.use(tools, registry);
    await registerNetwork(app);
    passReach(app);
    await registerFromDoc(app, store, mcpClient);
    await pluginsSettled(app);
    const disable = async (id: string) => {
      const args = { id, enabled: false };
      const { content } = await registry.execute('mcp_set_server_enabled', args, toolRequest({ sessionId: 't' }));
      return JSON.parse(content);
    };
    const enabled = () => (store.getPluginConfig(NAME) as Servers).servers.map(s => s.enabled);

    const [first, second] = [disable('a'), disable('b')];
    expect(await first).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    late.resolve();
    expect(await second).toEqual({
      error: '工具 mcp_set_server_enabled 已撤回登记（所属插件停用或重载），未执行',
    });
    await pluginsSettled(app);
    expect(enabled()).toEqual([false, true]);
    expect(await disable('b')).toMatchObject({ ok: true });
    expect(enabled()).toEqual([false, false]);
  });

  it('同一步里先后开关两台：前一台改完就重载，后一台轮到时工具已撤下，回同一句、没有改；下一步再叫就改成', async () => {
    const mk = (id: string) => ({ id, command: 'aalis-test-missing-mcp-command', enabled: true });
    const { app, store } = hostedApp({ plugins: { [NAME]: { servers: [mk('a'), mk('b')] } } });
    apps.push(app);
    const registry = makeToolRegistry(silent);
    registry.setExecutionGuard(async () => ({ ok: true }));
    app.bind({ provide }).provide.use(tools, registry);
    await registerNetwork(app);
    passReach(app);
    await registerFromDoc(app, store, mcpClient);
    await pluginsSettled(app);
    const disable = async (id: string) => {
      const request = toolRequest({ sessionId: 't', turnId: 'zz-turn', callId: id });
      return JSON.parse(
        (await registry.execute('mcp_set_server_enabled', { id, enabled: false }, request)).content,
      ) as object;
    };
    const enabled = () => (store.getPluginConfig(NAME) as Servers).servers.map(s => s.enabled);

    expect(await Promise.all([disable('a'), disable('b')])).toEqual([
      expect.objectContaining({ ok: true }),
      { error: '工具 mcp_set_server_enabled 已撤回登记（所属插件停用或重载），未执行' },
    ]);
    await pluginsSettled(app);
    expect(enabled()).toEqual([false, true]);
    expect(await disable('b')).toMatchObject({ ok: true });
    expect(enabled()).toEqual([false, false]);
  });

  it('没改成的按失败回：宿主不受理重载时配置文档不变，配置文档里已经没有这个 server 时写明', async () => {
    const server = { id: 'a', command: 'aalis-test-missing-mcp-command', enabled: false };
    const { app, store } = hostedApp({ plugins: { [NAME]: { servers: [server] } } });
    apps.push(app);
    const registry = makeToolRegistry(silent);
    registry.setExecutionGuard(async () => ({ ok: true }));
    app.bind({ provide }).provide.use(tools, registry);
    await registerNetwork(app);
    passReach(app);
    await registerFromDoc(app, store, mcpClient);
    await pluginsSettled(app);
    const enable = async () => {
      const args = { id: 'a', enabled: true };
      const { content } = await registry.execute('mcp_set_server_enabled', args, toolRequest({ sessionId: 't' }));
      return JSON.parse(content);
    };

    const reload = vi.spyOn(app.plugins, 'reload').mockReturnValue(false);
    expect(await enable()).toEqual({ error: '插件当前不接受配置更新（停机中或正在卸载）' });
    reload.mockRestore();
    expect((store.getPluginConfig(NAME) as Servers).servers[0].enabled).toBe(false);

    store.setPluginConfig(NAME, { servers: [] });
    expect(await enable()).toEqual({ error: '没有 id="a" 的 server，请先用 mcp_list_servers 查看' });
  });

  it('宿主没有配置文档服务：直接返回失败，运行态配置不变，也不 reload', async () => {
    // 不经 hostedApp：宿主不装配置文档，插件的 host-config 可选依赖为空；plugins 服务照常在场
    const app = new App({ logger: silent });
    apps.push(app);
    const host = app.bind({ provide });
    const registry = makeToolRegistry(silent);
    registry.setExecutionGuard(async () => ({ ok: true }));
    host.provide.use(tools, registry);
    await registerNetwork(app);
    await app.plugins.register(mcpClient, {
      servers: [{ id: 'a', command: 'aalis-test-missing-mcp-command', enabled: false }],
    });
    await pluginsSettled(app);
    expect(app.plugins.getPlugin(NAME)?.state).toBe('active');
    // reload 会拆掉重建、插件状态随之变化：这之后不该再有插件状态的通知
    let stateNotices = 0;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    app.plugins.watch(() => void stateNotices++);

    const set = async (id: string) =>
      (await registry.execute('mcp_set_server_enabled', { id, enabled: true }, toolRequest({ sessionId: 't' })))
        .content;
    const out = await set('a');
    expect(JSON.parse(out)).toEqual({ error: '没有配置文档服务' });
    expect(toolFailed(out)).toBe(true);
    expect(toolFailed(await set('missing')), '列表里没有的 id').toBe(true);
    await pluginsSettled(app);

    // 改了却存不下，重启后会悄悄回退：运行态必须原样不动
    expect((app.plugins.getPlugin(NAME)?.config as Servers).servers[0].enabled).toBe(false);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(stateNotices, '换配置会重启本插件，随之有插件状态的通知').toBe(0);
  });
});
