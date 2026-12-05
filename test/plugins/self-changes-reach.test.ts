import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Judgment } from '../../packages/api-authority/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import mcpClientPlugin from '../../packages/plugin-mcp-client/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import skillsPlugin, { skills } from '../../packages/plugin-skills/src/index.js';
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
// 改本应用自己的几样经判定：技能的写入与删除按写技能目录的真实路径判，编排定义的写与删按写定义文件的真实路径判（两样都在
// 内容目录里，整个内容目录是落点），开关 MCP 服务器按写主配置文件判（宿主控制面）。起真的触及、本地存储、会话管理与权限，数据目录、安装集与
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

/** 起触及、技能、子代理（含编排）与 MCP 客户端（配一个停用的服务器）；登记一个项目工作区并在里面建一个 owner 的会话 */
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
  await app.plugin(cronEnginePlugin, {});
  await app.plugin(skillsPlugin, {});
  await app.plugin(subagentPlugin, {});
  store.setPluginConfig(MCP, { servers: [{ id: 'zz', command: 'aalis-test-missing-mcp-command', enabled: false }] });
  await registerFromDoc(app, store, mcpClientPlugin);
  await pluginsSettled(app);
  const settings = app.bind({ sessionSettings }).sessionSettings.use;
  const session = await projectSession(host.sessionManager.use, dir(join(dirs.base, 'proj')));
  const cards: Judgment[][] = [];
  let grant = false;
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`没有登记 ${name}`);
    const out = await tool.handler(args, {
      ...ownerTurn(session),
      approveFor: async judgments => {
        cards.push([...judgments]);
        const asked = judgments.find(each => each.ok && each.ask !== undefined);
        return grant || !asked ? { ok: true } : { ok: false, reason: '没批' };
      },
    });
    return typeof out === 'string' && out.startsWith('{') ? JSON.parse(out) : out;
  };
  /** 一张卡上要问的项 */
  const asksOf = (card: Judgment[]) => card.flatMap(each => (each.ok && each.ask ? [String(each.ask)] : []));
  /** 最近一张卡上要问的项 */
  const lastAsks = () => asksOf(cards.at(-1) ?? []);
  const services = app.bind({ skills });
  return {
    app,
    paths,
    store,
    registered,
    cards,
    call,
    asksOf,
    lastAsks,
    skills: services.skills.use,
    tier: (value: string) => settings.update({ sessionId: session }, { plugin: reachPlugin.name, key: 'tier', value }),
    grantAll: () => {
      grant = true;
    },
  };
}

describe('技能的写入与删除', () => {
  it('写入类声明 scoped、只限 owner、不确认（删除也不另确认）', async () => {
    const { registered } = await start();
    for (const name of ['skill_create', 'skill_update', 'skill_delete', 'skill_add_file', 'skill_remove_file']) {
      expect(registered.get(name)?.scoped, name).toBe(true);
      expect(registered.get(name)?.policy, name).toEqual({ level: 'owner', confirm: false });
    }
  });

  it('写之前按写技能目录的真实路径交判定：工作区档是落点、要问，没批不写，批了照写；删除整个换掉；全权档不问；关闭档拒', async () => {
    const { paths, call, cards, asksOf, lastAsks, skills, tier, grantAll } = await start();
    const skill = join(realpathSync(paths.self), 'skills', 'zz-demo');
    const landing = (path: string) => `写 ${path}：这里会被自动执行或用于持久化`;
    expect(await call('skill_create', { name: 'zz-demo', description: '演示' })).toEqual({ error: '没批' });
    expect(lastAsks()).toEqual([landing(skill)]);
    expect(existsSync(skill)).toBe(false);
    grantAll();
    const granted = cards.length;
    expect(await call('skill_create', { name: 'zz-demo', description: '演示' })).toMatchObject({ ok: true });
    expect(skills.getSkill('zz-demo')?.path, '技能带着目录的真实路径').toBe(skill);
    expect(await call('skill_update', { name: 'zz-demo', body: '改过' })).toMatchObject({ ok: true });
    expect(
      await call('skill_add_file', { skill: 'zz-demo', relPath: 'scripts/a.sh', content: 'echo a' }),
    ).toMatchObject({ ok: true });
    expect(await call('skill_remove_file', { skill: 'zz-demo', relPath: 'scripts/a.sh' })).toMatchObject({ ok: true });
    expect(cards.slice(granted).map(asksOf), '建、改、加文件、删文件各问一次').toEqual(Array(4).fill([landing(skill)]));
    await tier('full');
    const before = cards.length;
    expect(await call('skill_update', { name: 'zz-demo', body: '再改' })).toMatchObject({ ok: true });
    expect(cards.slice(before).map(card => card.some(each => each.ok && each.ask))).toEqual([false]);
    await tier('off');
    expect((await call('skill_delete', { name: 'zz-demo' })).error).toMatch(/没有本地效果/);
    expect(existsSync(join(skill, 'SKILL.md'))).toBe(true);
    await tier('workspace');
    expect(await call('skill_delete', { name: 'zz-demo' })).toMatchObject({ ok: true });
    expect(existsSync(skill)).toBe(false);
  });

  it('不存在的技能不交判定', async () => {
    const { call, cards } = await start();
    expect(await call('skill_update', { name: 'zz-none', body: 'x' })).toEqual({ ok: false, message: 'skill 不存在' });
    expect(await call('skill_delete', { name: 'zz-none' })).toEqual({ ok: false, message: 'skill 不存在' });
    expect(cards).toEqual([]);
  });
});

describe('编排定义的写与删', () => {
  it('声明 scoped，照旧只限 owner、要确认；按写定义文件的真实路径交判定：工作区档是落点、要问，没批不定义、不删，批了照做；全权档不问；关闭档拒', async () => {
    const { paths, registered, call, cards, lastAsks, tier, grantAll } = await start();
    for (const name of ['workflow_define', 'workflow_remove']) {
      expect(registered.get(name)?.scoped, name).toBe(true);
      expect(registered.get(name)?.policy, name).toEqual({ level: 'owner', confirm: true });
    }
    const file = join(realpathSync(paths.self), 'subagent', 'workflows', 'zz-wf.yaml');
    const landing = `写 ${file}：这里会被自动执行或用于持久化`;
    const ids = async () => (await call('workflow_list', {})).workflows.map((w: { id: string }) => w.id);
    expect(await call('workflow_define', { yaml: WORKFLOW })).toEqual({ error: '没批' });
    expect(lastAsks()).toEqual([landing]);
    expect(existsSync(file)).toBe(false);
    expect(await ids()).toEqual([]);
    await tier('full');
    const before = cards.length;
    expect(await call('workflow_define', { yaml: WORKFLOW })).toMatchObject({ ok: true, id: 'zz-wf' });
    expect(cards.slice(before).map(card => card.some(each => each.ok && each.ask))).toEqual([false]);
    expect(existsSync(file)).toBe(true);
    await tier('workspace');
    expect(await call('workflow_remove', { id: 'zz-wf' })).toEqual({ error: '没批' });
    expect(lastAsks()).toEqual([landing]);
    expect(await ids()).toEqual(['zz-wf']);
    await tier('off');
    expect((await call('workflow_remove', { id: 'zz-wf' })).error).toMatch(/没有本地效果/);
    expect(existsSync(file)).toBe(true);
    grantAll();
    await tier('workspace');
    expect(await call('workflow_remove', { id: 'zz-wf' })).toMatchObject({ ok: true });
    expect(existsSync(file)).toBe(false);
    expect(await ids()).toEqual([]);
  });

  it('不存在的编排不交判定', async () => {
    const { call, cards } = await start();
    expect(await call('workflow_remove', { id: 'zz-none' })).toEqual({ ok: false, message: '不存在' });
    expect(cards).toEqual([]);
  });
});

describe('开关 MCP 服务器', () => {
  it('声明 scoped、只限 owner、不确认；改之前按写主配置文件交判定：工作区档要问，没批不改；批了照改、改进配置文档；关闭档拒；没有变化的不交', async () => {
    const { paths, registered, call, cards, lastAsks, store, tier, grantAll } = await start();
    const tool = registered.get('mcp_set_server_enabled');
    expect(tool?.scoped).toBe(true);
    expect(tool?.policy).toEqual({ level: 'owner', confirm: false });
    const enabled = () => (store.getPluginConfig(MCP) as { servers: Array<{ enabled: boolean }> }).servers[0].enabled;
    expect(await call('mcp_set_server_enabled', { id: 'zz', enabled: true })).toBe('失败：没批');
    expect(lastAsks()).toEqual([`写 ${paths.config}：这是本应用自己的配置、数据或运行中的代码`]);
    expect(enabled()).toBe(false);
    await tier('off');
    expect(await call('mcp_set_server_enabled', { id: 'zz', enabled: true })).toMatch(/^失败：.*没有本地效果/);
    await tier('workspace');
    grantAll();
    expect(await call('mcp_set_server_enabled', { id: 'zz', enabled: true })).toMatch(/^已将 server "zz"/);
    expect(enabled()).toBe(true);
    const before = cards.length;
    expect(await call('mcp_set_server_enabled', { id: 'zz', enabled: true })).toMatch(/^无变化/);
    expect(cards.length).toBe(before);
  });
});
