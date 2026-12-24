import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Judgment } from '../../packages/api-authority/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type RegisteredTool, type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import mcpClientPlugin from '../../packages/plugin-mcp-client/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import { registerFromDoc } from '../fixtures/app.js';
import { registerNetwork } from '../fixtures/network.js';
import {
  dir,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 改本应用自己的几样经判定：工作流定义的写与删按写定义文件的真实路径判（在内容目录里，整个内容目录在只有写要批的路径里），开关 MCP 服务器按写
// 主配置文件判（也在只有写要批的路径里）。写技能的判定见 custom-skills 的用例。起真的触及、本地存储、会话管理与权限，数据目录、安装集与
// 操作系统用户的主目录都在一个临时目录里；工具表是记下登记的替身，处理函数直接调，取用判定由用例给（记下每次交来的判定）。
// ════════════════════════════════════════════════════════════

// MCP 服务器启用后也只观察传输层的构造，不起真实命令
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    async start(): Promise<void> {
      throw new Error('测试桩：不启动子进程');
    }
    async close(): Promise<void> {}
    async send(): Promise<void> {}
  },
}));

const MCP = mcpClientPlugin.name;
const WORKFLOW = `id: zz-wf
trigger:
  type: manual
nodes:
  - id: w
    type: wait
    seconds: 0
`;

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];

beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

type Spec = Omit<RegisteredTool, 'pluginName'>;

/** 起触及、子代理（含工作流）与 MCP 客户端（配一个停用的服务器）；登记一个项目工作区并在里面建一个 owner 的会话 */
async function start() {
  const { app, host, paths, store } = await startReach(dirs);
  apps.push(app);
  const registered = new Map<string, Spec>();
  host.provide.use(tools, {
    register: (tool: Spec) => {
      registered.set(tool.definition.function.name, tool);
      return () => registered.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
  } as never);
  await registerNetwork(app);
  await app.plugins.register(cronEnginePlugin, {});
  await app.plugins.register(subagentPlugin, {});
  store.setPluginConfig(MCP, { servers: [{ id: 'zz', command: 'aalis-test-missing-mcp-command', enabled: false }] });
  await registerFromDoc(app, store, mcpClientPlugin);
  await pluginsSettled(app);
  const settings = app.bind({ sessionSettings }).sessionSettings.use;
  const session = await projectSession(host.sessionManager.use, dir(join(dirs.base, 'proj')));
  const cards: Judgment[][] = [];
  let grant = false;
  const call = async (name: string, args: Record<string, unknown>, extra: Partial<ToolCallContext> = {}) => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`没有登记 ${name}`);
    const out = await tool.handler(args, {
      ...ownerTurn(session),
      approveFor: async judgments => {
        cards.push([...judgments]);
        const asked = judgments.find(each => each.ok && each.ask !== undefined);
        return grant || !asked ? { ok: true } : { ok: false, reason: '没批' };
      },
      ...extra,
    });
    return JSON.parse(out as string);
  };
  /** 一张卡上要问的项 */
  const asksOf = (card: Judgment[]) => card.flatMap(each => (each.ok && each.ask ? [String(each.ask)] : []));
  /** 最近一张卡上要问的项 */
  const lastAsks = () => asksOf(cards.at(-1) ?? []);
  return {
    app,
    paths,
    store,
    registered,
    cards,
    call,
    asksOf,
    lastAsks,
    tier: (value: string) => settings.update({ sessionId: session }, { plugin: reachPlugin.name, key: 'tier', value }),
    grantAll: () => {
      grant = true;
    },
  };
}

describe('工作流定义的写与删', () => {
  it('声明碰本机的写，照旧只限 owner、要确认；按写定义文件的真实路径交判定：工作区档改要批、要问，没批不定义、不删，批了照做；全机档不问；关闭档拒', async () => {
    const { paths, registered, call, cards, lastAsks, tier, grantAll } = await start();
    for (const name of ['workflow_define', 'workflow_remove']) {
      expect(registered.get(name)?.touches, name).toEqual(['local:write']);
      expect(registered.get(name)?.policy, name).toEqual({ level: 'owner', confirm: true });
    }
    const file = join(realpathSync(paths.self), 'subagent', 'workflows', 'zz-wf.yaml');
    const guarded = `写 ${file}：改要批的位置（会被自动执行或生效的，或你列进来的）`;
    const ids = async () => (await call('workflow_list', {})).workflows.map((w: { id: string }) => w.id);
    await expect(call('workflow_define', { yaml: WORKFLOW })).rejects.toThrow('没批');
    expect(lastAsks()).toEqual([guarded]);
    expect(existsSync(file)).toBe(false);
    expect(await ids()).toEqual([]);
    await tier('full');
    const before = cards.length;
    expect(await call('workflow_define', { yaml: WORKFLOW })).toMatchObject({ ok: true, id: 'zz-wf' });
    expect(cards.slice(before).map(card => card.some(each => each.ok && each.ask))).toEqual([false]);
    expect(existsSync(file)).toBe(true);
    await tier('workspace');
    await expect(call('workflow_remove', { id: 'zz-wf' })).rejects.toThrow('没批');
    expect(lastAsks()).toEqual([guarded]);
    expect(await ids()).toEqual(['zz-wf']);
    await tier('off');
    await expect(call('workflow_remove', { id: 'zz-wf' })).rejects.toThrow(/没有本地效果/);
    expect(existsSync(file)).toBe(true);
    grantAll();
    await tier('workspace');
    expect(await call('workflow_remove', { id: 'zz-wf' })).toMatchObject({ ok: true });
    expect(existsSync(file)).toBe(false);
    expect(await ids()).toEqual([]);
  });

  it('不存在的工作流不交判定', async () => {
    const { call, cards } = await start();
    expect(await call('workflow_remove', { id: 'zz-none' })).toEqual({ error: '工作流不存在' });
    expect(cards).toEqual([]);
  });

  it('同一步里前面还有没做完的（queued）：删还没有的按新定义会写的文件交判定；id 作不了文件名的照旧回不存在、不交', async () => {
    const { paths, call, cards, lastAsks } = await start();
    const queued = { queued: true } as const;
    await expect(call('workflow_remove', { id: 'zz-none' }, queued)).rejects.toThrow('没批');
    const workflows = join(realpathSync(paths.self), 'subagent', 'workflows');
    expect(lastAsks()).toEqual([
      `写 ${join(workflows, 'zz-none.yaml')}：改要批的位置（会被自动执行或生效的，或你列进来的）`,
    ]);
    expect(await call('workflow_remove', { id: '../zz-none' }, queued)).toEqual({ error: '工作流不存在' });
    expect(cards).toHaveLength(1);
  });

  it('定义文件名与 id 不同的：覆盖只交现在的文件；同一步里前面还有没做完的，连同按 id 起名的一并交', async () => {
    const workflows = dir(join(dirs.data, 'self', 'subagent', 'workflows'));
    writeFileSync(join(workflows, 'other.yaml'), WORKFLOW);
    const { call, lastAsks } = await start();
    const asked = (file: string) =>
      `写 ${join(realpathSync(workflows), file)}：改要批的位置（会被自动执行或生效的，或你列进来的）`;
    await expect(call('workflow_define', { yaml: WORKFLOW })).rejects.toThrow('没批');
    expect(lastAsks()).toEqual([asked('other.yaml')]);
    await expect(call('workflow_define', { yaml: WORKFLOW }, { queued: true })).rejects.toThrow('没批');
    expect(lastAsks()).toEqual([asked('other.yaml'), asked('zz-wf.yaml')]);
  });
});

describe('开关 MCP 服务器', () => {
  it('声明碰本机的写、只限 owner、不确认；改之前按写主配置文件交判定：工作区档要问，没批不改；批了照改、改进配置文档；关闭档拒；没有变化的不交', async () => {
    const { app, paths, registered, call, cards, lastAsks, store, tier, grantAll } = await start();
    const tool = registered.get('mcp_set_server_enabled');
    expect(tool?.touches).toEqual(['local:write']);
    expect(tool?.policy).toEqual({ level: 'owner', confirm: false });
    const enabled = () => (store.getPluginConfig(MCP) as { servers: Array<{ enabled: boolean }> }).servers[0].enabled;
    expect(await call('mcp_set_server_enabled', { id: 'zz', enabled: true })).toEqual({ error: '没批' });
    expect(lastAsks()).toEqual([`写 ${paths.config}：改要批的位置（会被自动执行或生效的，或你列进来的）`]);
    expect(enabled()).toBe(false);
    await tier('off');
    expect(await call('mcp_set_server_enabled', { id: 'zz', enabled: true })).toEqual({
      error: expect.stringContaining('没有本地效果'),
    });
    await tier('workspace');
    grantAll();
    expect(await call('mcp_set_server_enabled', { id: 'zz', enabled: true })).toMatchObject({ ok: true });
    expect(enabled()).toBe(true);
    // 改的是工具自己所在插件的配置：回来时插件还在按新配置重载，等它起来再调
    await pluginsSettled(app);
    const before = cards.length;
    expect(await call('mcp_set_server_enabled', { id: 'zz', enabled: true })).toEqual({
      ok: true,
      message: '无变化：server「zz」当前 enabled=true',
    });
    expect(cards.length).toBe(before);
  });
});
