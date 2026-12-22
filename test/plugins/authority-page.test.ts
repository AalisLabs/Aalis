import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type AuthorityService,
  authority,
  hashedName,
  type OperationPolicy,
  type ScopeContribution,
} from '../../packages/api-authority/src/index.js';
import {
  type CommandBuilder,
  type CommandHandler,
  type CommandMeta,
  type CommandService,
  commands,
} from '../../packages/api-commands/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import type { HostConfig } from '../../packages/api-host-config/src/index.js';
import {
  type SessionFieldEntry,
  type SessionSettingsService,
  sessionSettings,
} from '../../packages/api-session-settings/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type ToolService, tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { type App, definePlugin, hostConfig, type Logger, provide, services } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import { type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { ref } from '../fixtures/service-ref.js';

// ════════════════════════════════════════════════════════════
// 权限的设置页：用户等级、权限组、owner、操作门槛（含整组设门槛）、禁用，都用「动作带输入」。
// 装上真插件，webui-server 的真实登记表下发页面、经闸门调动作：输入按声明的字段校验，调用者只有 owner。
// ════════════════════════════════════════════════════════════

/** 操作门槛读 commands / tools 服务拿操作清单；两半各给一份同形桩 */
interface OpNode {
  name: string;
  pluginName: string;
  policy: OperationPolicy;
  /** 只有工具有：碰哪些范围 */
  touches?: readonly [string, ...string[]];
}

function fakeCommandService(
  nodes: OpNode[],
  handlers: Map<string, CommandHandler>,
  metas: Map<string, CommandMeta | undefined>,
): CommandService {
  return {
    prefix: '/',
    // 每条指令一个 builder：按指令名（DSL 首段）截下处理器与声明，供测试直接调用与核对
    command: (spec: string, _description: unknown, meta?: CommandMeta) => {
      metas.set(spec.split(' ')[0], meta);
      const builder = {} as CommandBuilder;
      Object.assign(builder, {
        option: () => builder,
        action: (handler: CommandHandler) => {
          handlers.set(spec.split(' ')[0], handler);
          return builder;
        },
        usage: () => builder,
        example: () => builder,
      });
      return builder;
    },
    unregister: () => {},
    // 每项都是有处理函数的指令：只有子指令的分组不上权限页。每个名字只有一层，按 alias 执行时的声明与 policy 相同
    getAll: () =>
      nodes.map(({ touches: _touches, ...node }) => ({
        ...node,
        aliasPolicy: node.policy,
        alias: hashedName(node.name, node.pluginName),
        exposed: node.name,
        handler: () => undefined,
        isGroup: false,
      })),
    aliasesOf: (name: string) => nodes.flatMap(node => (node.name === name ? [hashedName(name, node.pluginName)] : [])),
    setExecutionGuard: () => {},
  } as unknown as CommandService;
}

/** 工具与指令的能力键写只指这一条登记的写法（名字加按所属插件算的 hash） */
const toolKey = (name: string, plugin: string) => `tool:${hashedName(name, plugin)}`;
const commandKey = (name: string, plugin: string) => `command:${hashedName(name, plugin)}`;

function fakeToolService(nodes: OpNode[], groups: string[]): ToolService {
  return {
    register: () => () => {},
    registerGroup: () => () => {},
    getGroups: () => groups.map(name => ({ name, label: name, pluginName: 'zz-a' })),
    getAll: () => nodes.map(node => ({ ...node, alias: hashedName(node.name, node.pluginName), exposed: node.name })),
    aliasesOf: (name: string) => nodes.flatMap(node => (node.name === name ? [hashedName(name, node.pluginName)] : [])),
    setExecutionGuard: () => {},
  } as unknown as ToolService;
}

const running: Array<{ app: App; pages: PageHost }> = [];
afterEach(async () => {
  for (const { app, pages } of running.splice(0)) {
    await app.stop();
    pages.dispose();
  }
});

interface BootOptions {
  /** 宿主配置的起始值（owners / deniedCapabilities…） */
  config?: Record<string, unknown>;
  /** 给出即提供 commands / tools 桩，getAll 返回这份清单 */
  operations?: OpNode[];
  /** 给出即用这份真的指令注册表作指令服务，不用桩 */
  registry?: CommandRegistry;
  /** 工具服务桩登记着的工具分组 */
  toolGroups?: string[];
  /** 给出即作为 users.json 原文；缺省按文件不存在处理 */
  usersJson?: string;
  /** 给出即替换 users.json 的写入；缺省照写即成功 */
  writeFile?: () => Promise<void>;
  /** 给出即替换 users.json 的读取（优先于 usersJson） */
  readFile?: () => Promise<string>;
  /** 给出即提供会话设置的桩，getAll 返回这份已登记的设置项 */
  settings?: SessionFieldEntry[];
  /** 会话设置的桩另给的几项：设置项在各层的值 */
  layered?: Pick<SessionSettingsService, 'rows' | 'placements' | 'layers'>;
  /** 给出即装一个实例 zz-scope，把这几份交给贡献点 authority:scope */
  scopes?: Array<ScopeContribution & { id: string }>;
  /** 给出即记下宿主与各插件的告警与错误，每条前面写级别 */
  logs?: string[];
}

/** 把 warn 与 error 记进 lines 的日志器 */
function recording(lines: string[]): Logger {
  const write =
    (level: string) =>
    (...args: unknown[]) =>
      void lines.push(`${level} ${args.map(String).join(' ')}`);
  return { debug() {}, info() {}, warn: write('warn'), error: write('error'), child: () => recording(lines) };
}

async function boot(opts: BootOptions = {}) {
  const { app } = hostedApp(opts.config, opts.logs ? { logger: recording(opts.logs) } : {});
  const pages = pageHost();
  running.push({ app, pages });
  // 可选项来源经贡献点 webui:options 交付
  await registerHubs(app);
  const host = app.bind({ provide, services, hostConfig, contributions });
  const handlers = new Map<string, CommandHandler>();
  const metas = new Map<string, CommandMeta | undefined>();
  host.provide.use(webuiServer, pages.service);
  // 等级表落盘用；多数用例不验持久化，读到「无文件」即空表
  host.provide.use(storage, {
    readFile:
      opts.readFile ??
      (async () => {
        if (opts.usersJson === undefined) throw Object.assign(new Error('不存在'), { code: 'ENOENT' });
        return opts.usersJson;
      }),
    writeFile: opts.writeFile ?? (async () => undefined),
  } as never);
  host.provide.use(commands, opts.registry ?? (fakeCommandService(opts.operations ?? [], handlers, metas) as never));
  host.provide.use(tools, fakeToolService(opts.operations ?? [], opts.toolGroups ?? []) as never);
  const settings = opts.settings;
  if (settings) host.provide.use(sessionSettings, { getAll: () => settings, ...opts.layered } as never);
  const scopes = opts.scopes;
  if (scopes) {
    await app.plugins.register(
      definePlugin({
        name: 'zz-scope',
        uses: { contributions },
        apply(caps) {
          for (const scope of scopes) caps.contributions.use.contribute('authority:scope', scope);
        },
      }),
    );
  }

  await app.plugins.register(authorityPlugin, {});

  const manager = host.services.use.get(authority) as AuthorityManager | undefined;
  if (!manager) throw new Error('authority 服务未注册 —— 插件未启动');
  /** 调一个动作，成功时回那句结果（原文），失败时把状态码与原因抛出来 */
  const act = async (action: string, body: Record<string, unknown> = {}): Promise<string> => {
    const reply = await pages.act('authority', action, body);
    if (reply.status !== 200) {
      throw new Error(`${reply.status} ${toSource((reply.body as { error: string | TextRef }).error)}`);
    }
    return toSource((reply.body as { message: string | TextRef }).message);
  };
  /** 以 platform:userId 的身份直接调指令处理器（不经解析与守卫），回复取原文 */
  const runAs = async (who: string, name: string, ...positionals: unknown[]): Promise<unknown> => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`指令 "${name}" 未登记`);
    const [platform, userId] = who.split(':');
    const session = { sessionId: 's1', platform, userId, people: [{ platform, userId }], raw: `/${name}` };
    return toSource(await handler({ session, options: {} }, ...positionals));
  };
  /** 以 owner（webui:console）身份调指令处理器 */
  const runCommand = (name: string, ...positionals: unknown[]) => runAs('webui:console', name, ...positionals);
  /** 可选项来源 webui:options 里 id 的那一家给出的可选项 */
  const options = async (id: string) => {
    const source = host.contributions.use.collect('webui:options').find(({ spec }) => spec.id === id);
    if (!source) throw new Error(`没有可选项来源 ${id}`);
    return toSource(await source.spec.list());
  };
  return { app, pages, manager, act, runAs, runCommand, options, metas, config: host.hostConfig.use };
}

const canRestricted = (m: AuthorityService, platform: string, userId: string, cap: string) =>
  m.authorize([{ platform, userId }], { capability: cap, level: 2 }) === null;

describe('权限页的登记', () => {
  it('过登记门槛，放在设置里，五个标签', async () => {
    const { pages } = await boot();
    expect(pages.logs).toEqual([]);
    const view = pages.view('authority');
    expect(toSource(view)).toMatchObject({ title: '权限', placement: 'settings', icon: 'shield' });
    expect('tabs' in view.content && toSource(view.content.tabs.map(tab => tab.title))).toEqual([
      '用户',
      '权限组',
      'Owner',
      '操作门槛',
      '禁用',
    ]);
  });
});

describe('用户', () => {
  it('表格列出登记的用户（owner 不列）；设等级后达标可过受限操作，并推 invalidate', async () => {
    const { pages, manager, act } = await boot({ config: { owners: [{ platform: 'onebot', userId: 'boss' }] } });
    manager.setUserLevel({ platform: 'onebot', userId: '123' }, 1);
    manager.setUserLevel({ platform: 'onebot', userId: 'boss' }, 3);
    expect(toSource(await pages.data('authority', 'users'))).toEqual([
      { identity: 'onebot:123', level: 1, memberOf: '', groups: [], note: '' },
    ]);
    const before = pages.invalidations.length;
    expect(await act('setUserLevel', { rowKey: 'onebot:123', input: { level: 2 } })).toBe(
      '已把 onebot:123 的等级设为 2',
    );
    expect(canRestricted(manager, 'onebot', '123', 'tool:shell.exec')).toBe(true);
    expect(pages.invalidations.slice(before)).toContainEqual({
      instance: '@aalis/plugin-authority',
      pageKey: 'authority',
    });
  });

  it('加用户：平台、用户 ID 与等级都要填，等级要是整数', async () => {
    const { manager, act } = await boot();
    expect(await act('addUser', { input: { platform: 'onebot', userId: 'a', level: -1 } })).toBe(
      '已把 onebot:a 的等级设为 -1',
    );
    expect(manager.listUsers().find(u => u.userId === 'a')?.level).toBe(-1);
    await expect(act('addUser', { input: { platform: 'onebot', userId: 'b', level: 1.5 } })).rejects.toThrow(/^400/);
    await expect(act('addUser', { input: { platform: 'onebot', level: 1 } })).rejects.toThrow(/^400/);
  });

  it('加用户与加 owner 去掉平台与用户 ID 首尾的空白：记在这个人名下，封禁与 owner 都生效', async () => {
    const { manager, act, config } = await boot();
    expect(await act('addUser', { input: { platform: ' onebot', userId: '12345 ', level: -1 } })).toBe(
      '已把 onebot:12345 的等级设为 -1',
    );
    expect(
      manager.authorize([{ platform: 'onebot', userId: '12345' }], { capability: 'tool:x', level: 0 }),
    ).not.toBeNull();
    expect(await act('addOwner', { input: { platform: 'onebot ', userId: '\t678' } })).toBe(
      '已把 onebot:678 加为 owner',
    );
    expect(config.get('owners')).toEqual([{ platform: 'onebot', userId: '678' }]);
    expect(manager.isOwner('onebot', '678')).toBe(true);
  });

  it('删除记录：整条记录删掉', async () => {
    const { manager, act } = await boot();
    manager.setUserLevel({ platform: 'onebot', userId: 'x' }, -5);
    expect(await act('deleteUser', { rowKey: 'onebot:x' })).toBe('onebot:x 的记录已删除');
    expect(manager.listUsers().find(u => u.userId === 'x')).toBeUndefined();
  });
});

describe('权限组', () => {
  const GROUPS = { authorityGroups: { search: ['tool:web_*'], ops: ['command:restart', 'tool-group:system'] } };
  const tab = (pages: PageHost) => {
    const view = pages.view('authority');
    return 'tabs' in view.content ? view.content.tabs.find(item => item.key === 'permissionGroups') : undefined;
  };

  it('表格列出组名、放行条目与成员数；说明写明组只加放行与本地效果', async () => {
    const { pages, manager } = await boot({ config: GROUPS });
    manager.setUserGroups({ platform: 'onebot', userId: '1' }, ['search', 'ops']);
    manager.setUserGroups({ platform: 'onebot', userId: '2' }, ['ops']);
    expect(await pages.data('authority', 'permissionGroups')).toEqual([
      { name: 'search', entries: ['tool:web_*'], members: 1 },
      { name: 'ops', entries: ['command:restart', 'tool-group:system'], members: 2 },
    ]);
    const description = toSource(tab(pages)?.content[0].description) ?? '';
    for (const part of ['组只加放行', '不开工具分组闸', '要确认的工具照旧要人批', 'file_read', 'tool-group:']) {
      expect(description).toContain(part);
    }
  });

  it('建组：写进 authorityGroups；坏组名、坏条目与重名当场报错', async () => {
    const { act, config } = await boot({ config: GROUPS });
    expect(await act('createGroup', { input: { name: '群友', entries: ['tool:draw', 'tool-group:search'] } })).toBe(
      '已建权限组 群友',
    );
    expect(config.get('authorityGroups')).toEqual({
      ...GROUPS.authorityGroups,
      群友: ['tool:draw', 'tool-group:search'],
    });
    await expect(act('createGroup', { input: { name: 'a b', entries: ['tool:x'] } })).rejects.toThrow(
      '500 组名只收字母、数字、连字符、下划线与中文，不以连字符开头：a b',
    );
    await expect(act('createGroup', { input: { name: '-ops', entries: ['tool:x'] } })).rejects.toThrow(
      '500 组名只收字母、数字、连字符、下划线与中文，不以连字符开头：-ops',
    );
    await expect(act('createGroup', { input: { name: 'constructor', entries: ['tool:x'] } })).rejects.toThrow(
      '500 constructor 是保留名，不能作组名',
    );
    await expect(
      act('createGroup', { input: { name: 'x', entries: ['tool:x', '*', 'storage:data'] } }),
    ).rejects.toThrow(
      '500 这些放行条目写法不对：*、storage:data；要写成 tool:<工具名>、command:<指令名>（都可用 * 通配）或 tool-group:<工具分组名>',
    );
    await expect(act('createGroup', { input: { name: 'ops', entries: ['tool:x'] } })).rejects.toThrow(
      '500 已经有权限组 ops',
    );
    expect(Object.keys(config.get('authorityGroups') ?? {})).toEqual(['search', 'ops', '群友']);
  });

  it('改条目：整组替换，坏条目报错；没有的组报错', async () => {
    const { act, config } = await boot({ config: GROUPS });
    expect(await act('editGroup', { rowKey: 'search', input: { entries: ['tool:web_search', 'command:*'] } })).toBe(
      '已改权限组 search 的放行条目',
    );
    expect(config.get('authorityGroups')?.search).toEqual(['tool:web_search', 'command:*']);
    await expect(act('editGroup', { rowKey: 'search', input: { entries: ['tool-group:*'] } })).rejects.toThrow(
      '500 这些放行条目写法不对：tool-group:*',
    );
    await expect(act('editGroup', { rowKey: 'none', input: { entries: ['tool:x'] } })).rejects.toThrow(
      '500 没有权限组 none',
    );
  });

  it('删组：成员记录不动、不再放行，用户表标出未定义的组；重建同名组即恢复', async () => {
    const { pages, manager, act, config } = await boot({ config: GROUPS });
    manager.setUserGroups({ platform: 'onebot', userId: '1' }, ['search', 'ops']);
    const canSearch = () =>
      manager.authorize([{ platform: 'onebot', userId: '1' }], { capability: 'tool:web_fetch', level: 2 });
    expect(canSearch()).toBeNull();
    expect(toSource(pages.view('authority').actions?.deleteGroup.confirm)).toBe(
      '删除这个组？成员记录里的组名保留但不再放行；之后建同名组会恢复这些成员。',
    );
    expect(await act('deleteGroup', { rowKey: 'search' })).toBe('已删除权限组 search');
    expect(config.get('authorityGroups')).toEqual({ ops: GROUPS.authorityGroups.ops });
    expect(manager.listUsers().find(u => u.userId === '1')?.groups).toEqual(['search', 'ops']);
    expect(canSearch()).not.toBeNull();
    expect(toSource(await pages.data('authority', 'users'))).toEqual([
      { identity: 'onebot:1', level: 0, memberOf: 'search（未定义）、ops', groups: ['search', 'ops'], note: '' },
    ]);
    await act('createGroup', { input: { name: 'search', entries: ['tool:web_*'] } });
    expect(canSearch()).toBeNull();
    await expect(act('deleteGroup', { rowKey: 'search2' })).rejects.toThrow('500 没有权限组 search2');
  });

  it('设权限组：覆盖式，不选即清空，未定义的组报错并列出已有的组；删除记录的确认语写明组一并清掉', async () => {
    const { pages, manager, act } = await boot({ config: GROUPS });
    manager.setUserLevel({ platform: 'onebot', userId: '1' }, 1);
    expect(await act('setUserGroups', { rowKey: 'onebot:1', input: { groups: ['ops'] } })).toBe(
      '已设 onebot:1 的权限组：ops',
    );
    expect(manager.listUsers().find(u => u.userId === '1')).toMatchObject({ level: 1, groups: ['ops'] });
    expect(await act('setUserGroups', { rowKey: 'onebot:1', input: {} })).toBe('已清空 onebot:1 的权限组');
    expect(manager.listUsers().find(u => u.userId === '1')?.groups).toEqual([]);
    await expect(act('setUserGroups', { rowKey: 'onebot:1', input: { groups: ['zz'] } })).rejects.toThrow(
      '500 没有这些权限组：zz；已有的组：search、ops',
    );
    expect(toSource(pages.view('authority').actions?.deleteUser.confirm)).toBe(
      '删除这条记录？封禁的用户删掉记录就等于解封，所属权限组一并清掉。',
    );
  });

  it('设权限组：原有的组被删掉之后按预填原样保存照收，新加没定义的组报错', async () => {
    const { manager, act } = await boot({ config: GROUPS });
    manager.setUserGroups({ platform: 'onebot', userId: '1' }, ['search', 'ops']);
    await act('deleteGroup', { rowKey: 'search' });
    expect(await act('setUserGroups', { rowKey: 'onebot:1', input: { groups: ['search', 'ops'] } })).toBe(
      '已设 onebot:1 的权限组：search、ops',
    );
    expect(manager.listUsers().find(u => u.userId === '1')?.groups).toEqual(['search', 'ops']);
    await expect(act('setUserGroups', { rowKey: 'onebot:2', input: { groups: ['search'] } })).rejects.toThrow(
      '500 没有这些权限组：search；已有的组：ops',
    );
  });

  it('改条目与设权限组打开即带已有值：行里带与输入项同名的数组，表单按它预填', async () => {
    const { pages, manager } = await boot({ config: GROUPS });
    manager.setUserGroups({ platform: 'onebot', userId: '1' }, ['ops', 'search']);
    const { actions } = pages.view('authority');
    /** 行动作的表单拿到的预填：这一行里与输入项同名的字段 */
    const prefill = async (action: string, table: string) => {
      const keys = Object.keys(actions?.[action].input ?? {});
      const rows = await pages.data<Array<Record<string, unknown>>>('authority', table);
      return rows.map(row => Object.fromEntries(keys.map(key => [key, row[key]])));
    };
    expect(await prefill('editGroup', 'permissionGroups')).toEqual([
      { entries: ['tool:web_*'] },
      { entries: ['command:restart', 'tool-group:system'] },
    ]);
    expect(await prefill('setUserGroups', 'users')).toEqual([{ groups: ['ops', 'search'] }]);
  });

  it('可选项来源：authority-operations 列全部指令与工具的能力键与已登记的工具分组，authority-groups 列组名', async () => {
    const { options } = await boot({
      config: GROUPS,
      operations: [{ name: 'draw', pluginName: 'zz-a', policy: { level: 0, confirm: false } }],
      toolGroups: ['system', 'search'],
    });
    expect(await options('authority-operations')).toEqual([
      { value: commandKey('draw', 'zz-a'), label: commandKey('draw', 'zz-a'), description: '/draw（zz-a）' },
      { value: toolKey('draw', 'zz-a'), label: toolKey('draw', 'zz-a'), description: 'draw（zz-a）' },
      { value: 'tool-group:system', label: 'tool-group:system' },
      { value: 'tool-group:search', label: 'tool-group:search' },
    ]);
    expect(await options('authority-groups')).toEqual([
      { value: 'search', label: 'search' },
      { value: 'ops', label: 'ops' },
    ]);
  });

  it('可选项来源 authority-groups：成员记录里指向的、已删掉的组也列出来，标「（未定义）」', async () => {
    const { manager, act, options } = await boot({ config: GROUPS });
    manager.setUserGroups({ platform: 'onebot', userId: '1' }, ['search', 'ops']);
    manager.setUserGroups({ platform: 'onebot', userId: '2' }, ['search']);
    await act('deleteGroup', { rowKey: 'search' });
    expect(await options('authority-groups')).toEqual([
      { value: 'ops', label: 'ops' },
      { value: 'search', label: 'search（未定义）' },
    ]);
  });
});

describe('/perm 与 /authority', () => {
  const GROUPS = { authorityGroups: { search: ['tool:web_*'], ops: ['command:restart'] } };

  it('/perm 声明只有 owner 能用；覆盖式设组，不给组名即清空；没定义的组回原因并列出已有的组', async () => {
    const { manager, metas, runCommand } = await boot({ config: GROUPS });
    expect(metas.get('perm')?.policy).toEqual({ level: 'owner', confirm: false });
    expect(await runCommand('perm', 'onebot:2', 'ops  search')).toBe('已设 onebot:2 的权限组：ops、search');
    expect(manager.listUsers().find(u => u.userId === '2')?.groups).toEqual(['ops', 'search']);
    expect(await runCommand('perm', 'onebot:2')).toBe('已清空 onebot:2 的权限组');
    // 0 级、没有备注也没有组的记录清掉
    expect(manager.listUsers().find(u => u.userId === '2')).toBeUndefined();
    expect(await runCommand('perm', 'onebot:2', '<x>')).toBe('没有这些权限组：<x>；已有的组：search、ops');
    expect(await runCommand('perm', 'onebot:2', 'ops zz')).toBe('没有这些权限组：zz；已有的组：search、ops');
    expect(await runCommand('perm', 'nobody', 'ops')).toBe('目标格式：<platform:userId>');
  });

  it('/authority 的输出带上所属组，未定义的组标出来；没有组的不多这一行', async () => {
    const { manager, config, runAs, runCommand } = await boot({ config: GROUPS });
    manager.setUserGroups({ platform: 'onebot', userId: '1' }, ['ops', 'search']);
    manager.setUserLevel({ platform: 'onebot', userId: '2' }, 1);
    config.set('authorityGroups', { ops: GROUPS.authorityGroups.ops });
    expect(await runAs('onebot:1', 'authority')).toBe('你的等级：0\n所属权限组：ops、search（未定义）');
    expect(await runCommand('authority', 'onebot:1')).toBe('onebot:1 的等级：0\n所属权限组：ops、search（未定义）');
    expect(await runCommand('authority', 'onebot:2')).toBe('onebot:2 的等级：1');
  });
});

describe('Owner', () => {
  it('列出配置里的 owner；加 owner 写进配置，重复加被拒；移除后它不再是 owner', async () => {
    const { pages, manager, act, config } = await boot({
      config: { owners: [{ platform: 'onebot', userId: 'boss' }] },
    });
    expect(await pages.data('authority', 'owners')).toEqual([{ identity: 'onebot:boss' }]);
    expect(await act('addOwner', { input: { platform: 'onebot', userId: 'vice' } })).toBe(
      '已把 onebot:vice 加为 owner',
    );
    expect(config.get('owners')).toEqual([
      { platform: 'onebot', userId: 'boss' },
      { platform: 'onebot', userId: 'vice' },
    ]);
    await expect(act('addOwner', { input: { platform: 'onebot', userId: 'vice' } })).rejects.toThrow(
      '500 onebot:vice 已经是 owner',
    );
    expect(await act('removeOwner', { rowKey: 'onebot:boss' })).toBe('已移除 owner onebot:boss');
    expect(manager.isOwner('onebot', 'boss')).toBe(false);
    await expect(act('removeOwner', { rowKey: 'onebot:boss' })).rejects.toThrow('500 onebot:boss 不是 owner');
  });

  it('平台里带冒号的身份不收：表格的行键按第一个冒号拆回，收下就移除不掉、还会与别的身份撞键', async () => {
    const { manager, act, config } = await boot();
    await expect(act('addOwner', { input: { platform: 'onebot:main', userId: '42' } })).rejects.toThrow(/^400/);
    await expect(act('addUser', { input: { platform: 'onebot:main', userId: '42', level: 1 } })).rejects.toThrow(
      /^400/,
    );
    expect(config.get('owners') ?? []).toEqual([]);
    expect(manager.listUsers()).toEqual([]);
  });

  it('平台或用户 ID 只有空白的不收：与带冒号的一样回输入没过校验，写明是哪一项；收下就是平台或用户 ID 为空的身份', async () => {
    const { manager, act, config } = await boot();
    for (const [action, extra] of [
      ['addUser', { level: 5 }],
      ['addOwner', {}],
    ] as const) {
      await expect(act(action, { input: { platform: '   ', userId: 'x', ...extra } })).rejects.toThrow(
        /^400 输入没过校验：platform /,
      );
      await expect(act(action, { input: { platform: 'onebot', userId: '\t ', ...extra } })).rejects.toThrow(
        /^400 输入没过校验：userId /,
      );
    }
    expect(config.get('owners') ?? []).toEqual([]);
    expect(manager.listUsers()).toEqual([]);
  });
});

describe('操作门槛', () => {
  const PUB = toolKey('pub', 'zz-a');
  const RES = toolKey('res', 'zz-a');
  const SEN = toolKey('sen', 'zz-b');
  const CPUB = commandKey('pub', 'zz-a');
  const CRES = commandKey('res', 'zz-a');
  const OPS: OpNode[] = [
    { name: 'pub', pluginName: 'zz-a', policy: { level: 0, confirm: true } },
    {
      name: 'res',
      pluginName: 'zz-a',
      policy: { level: 'owner', inScope: 0, confirm: false },
      touches: ['local:read'],
    },
    { name: 'sen', pluginName: 'zz-b', policy: { level: 1, confirm: false } },
  ];
  const rowsOf = async (pages: PageHost, plugin: string) =>
    toSource(await pages.data<Array<Record<string, unknown>>>('authority', 'operations', { rowKey: plugin }));

  it('工具那一行列出它碰的范围：按登记的称呼，没登记的写原样；指令与不碰范围的工具空着', async () => {
    const { pages } = await boot({
      operations: [
        {
          name: 'tk',
          pluginName: 'zz-a',
          policy: { level: 'owner', inScope: 0, confirm: false },
          touches: ['local:read', 'zz:poke'],
        },
        { name: 'pl', pluginName: 'zz-a', policy: { level: 0, confirm: false } },
      ],
      scopes: [{ id: 'local:read', label: '读本机文件', rule: '<规则>' }],
    });
    expect((await rowsOf(pages, 'zz-a')).map(row => [row.capability, row.touches])).toEqual([
      [commandKey('tk', 'zz-a'), ''],
      [commandKey('pl', 'zz-a'), ''],
      [toolKey('tk', 'zz-a'), '读本机文件、zz:poke'],
      [toolKey('pl', 'zz-a'), ''],
    ]);
  });

  it('按插件分组；详情里每项带插件的声明与生效的声明（有范围内门槛的分范围内、范围外两行，范围外一律要确认），指令与工具两半都有', async () => {
    const { pages } = await boot({
      operations: OPS,
      config: { authorityOverrides: { [PUB]: { level: 4, confirm: false }, [RES]: { inScope: 2 } } },
    });
    expect(await pages.data('authority', 'groups')).toEqual([
      { plugin: 'zz-a', count: 4, overridden: 2 },
      { plugin: 'zz-b', count: 2, overridden: 0 },
    ]);
    expect((await rowsOf(pages, 'zz-b')).map(row => [row.capability, row.declared, row.effective])).toEqual([
      [commandKey('sen', 'zz-b'), '1', '1'],
      [SEN, '1', '1'],
    ]);
    const zzA = await rowsOf(pages, 'zz-a');
    expect(zzA.find(row => row.capability === PUB)).toMatchObject({
      display: 'pub（zz-a）',
      kind: '工具',
      declared: '0；要确认',
      effective: '4',
      // 表单按这几项预填：只有改过的项才有
      level: '4',
      confirm: 'no',
    });
    expect(zzA.find(row => row.capability === RES)).toMatchObject({
      declared: '范围内 0；范围外 只有 owner，要确认',
      effective: '范围内 2；范围外 只有 owner，要确认',
      inScope: '2',
    });
    expect(zzA.find(row => row.capability === CPUB)).toMatchObject({ display: '/pub（zz-a）', level: undefined });
  });

  it('取一个插件的详情读覆盖的次数不随行数涨', async () => {
    const { app, pages } = await boot({ operations: OPS, config: { authorityOverrides: { [PUB]: { level: 4 } } } });
    const get = vi.spyOn(app.bind({ services }).services.use.get(hostConfig) as HostConfig, 'get');
    const reads = async (plugin: string) => {
      get.mockClear();
      await rowsOf(pages, plugin);
      return get.mock.calls.filter(([key]) => key === 'authorityOverrides').length;
    };
    expect(await reads('zz-a')).toBe(await reads('zz-b'));
  });

  it('改门槛与确认写进 authorityOverrides；留空的项按插件的声明，全留空即删掉这一条；写法不对与不认识的操作回错误', async () => {
    const { act, config } = await boot({ operations: OPS });
    const set = (input: Record<string, string>) => act('setToolPolicy', { rowKey: PUB, input });
    expect(await set({ level: 'owner', confirm: 'no' })).toBe(`${PUB} 现在是：只有 owner`);
    expect(config.get('authorityOverrides')).toEqual({ [PUB]: { level: 'owner', confirm: false } });
    expect(await set({ level: '3' })).toBe(`${PUB} 现在是：3；要确认`);
    expect(config.get('authorityOverrides')).toEqual({ [PUB]: { level: 3 } });
    // 表单里没填的门槛交上来是空串，与没交一样按插件的声明
    expect(await set({ level: '' })).toBe(`${PUB} 已恢复插件的声明`);
    expect(config.get('authorityOverrides')).toEqual({});
    expect(await act('setScopedToolPolicy', { rowKey: RES, input: { inScope: '2' } })).toBe(
      `${RES} 现在是：范围内 2；范围外 只有 owner，要确认`,
    );
    expect(config.get('authorityOverrides')).toEqual({ [RES]: { inScope: 2 } });
    await expect(set({ level: 'abc' })).rejects.toThrow();
    expect(config.get('authorityOverrides')).toEqual({ [RES]: { inScope: 2 } });
    await expect(act('setToolPolicy', { rowKey: 'tool:none', input: { level: '1' } })).rejects.toThrow(
      '500 没有操作 tool:none',
    );
  });

  it('确认管的是范围内那一行：写进 authorityOverrides 的 confirm，表单按它预填，显示在范围内那一行；范围外那一行一律要确认', async () => {
    const { pages, act, config } = await boot({ operations: OPS });
    expect(await act('setScopedToolPolicy', { rowKey: RES, input: { confirm: 'yes' } })).toBe(
      `${RES} 现在是：范围内 0，要确认；范围外 只有 owner，要确认`,
    );
    expect(config.get('authorityOverrides')).toEqual({ [RES]: { confirm: true } });
    expect((await rowsOf(pages, 'zz-a')).find(row => row.capability === RES)).toMatchObject({
      declared: '范围内 0；范围外 只有 owner，要确认',
      effective: '范围内 0，要确认；范围外 只有 owner，要确认',
      confirm: 'yes',
    });
  });

  it('不碰范围的工具只显示守卫用的那一行：声明与覆盖里的范围内门槛都不显示，表单没有这一项，写进来的不生效也不显示', async () => {
    const plain = toolKey('plain', 'zz-a');
    const { pages, act, config } = await boot({
      operations: [{ name: 'plain', pluginName: 'zz-a', policy: { level: 1, inScope: 0, confirm: false } }],
      config: { authorityOverrides: { [plain]: { inScope: 0 } } },
    });
    expect((await rowsOf(pages, 'zz-a')).find(row => row.capability === plain)).toMatchObject({
      declared: '1',
      effective: '1',
      tool: true,
      scopedTool: false,
    });
    await expect(act('setToolPolicy', { rowKey: plain, input: { inScope: '0' } })).rejects.toThrow(/^400 /);
    await expect(act('setScopedToolPolicy', { rowKey: plain, input: { level: '2' } })).rejects.toThrow(
      `500 没有操作 ${plain}`,
    );
    expect(await act('setToolPolicy', { rowKey: plain, input: { level: '2', confirm: 'yes' } })).toBe(
      `${plain} 现在是：2；要确认`,
    );
    expect(config.get('authorityOverrides')).toEqual({ [plain]: { level: 2, confirm: true } });
  });

  it('碰范围、没声明范围内门槛的工具也分两行：范围内按普通门槛', async () => {
    const { pages } = await boot({
      operations: [
        { name: 'tk', pluginName: 'zz-a', policy: { level: 'owner', confirm: false }, touches: ['local:write'] },
      ],
    });
    expect((await rowsOf(pages, 'zz-a')).find(row => row.capability === toolKey('tk', 'zz-a'))).toMatchObject({
      declared: '范围内 只有 owner；范围外 只有 owner，要确认',
    });
  });

  it('每种操作只改得了生效的项：碰范围的工具三项，不碰范围的工具与指令没有范围内那一行，设置项只有门槛；行上只出对应的动作，手写在别处的覆盖项不显示', async () => {
    const { pages, act, config } = await boot({
      operations: OPS,
      settings: [{ plugin: 'zz-a', key: 'llm', label: '模型', minLevel: 1 }],
      config: {
        authorityOverrides: { [CPUB]: { inScope: 1 }, 'setting:zz-a/llm': { inScope: 0, confirm: true } },
      },
    });
    const view = pages.view('authority');
    const tab = 'tabs' in view.content ? view.content.tabs.find(item => item.key === 'operations') : undefined;
    const groups = tab?.content.find(item => item.type === 'table' && item.id === 'groups');
    const detail = groups?.type === 'table' ? groups.detail?.[0] : undefined;
    const rowActions = detail?.type === 'table' ? (detail.rowActions ?? []) : [];
    const rows = await rowsOf(pages, 'zz-a');
    const shown = (capability: string) => {
      const row = rows.find(entry => entry.capability === capability)!;
      return rowActions
        .filter(entry => entry.visibleWhen && row[entry.visibleWhen] === true)
        .map(entry => entry.action);
    };
    expect([shown(PUB), shown(RES), shown(CPUB), shown('setting:zz-a/llm')]).toEqual([
      ['setToolPolicy'],
      ['setScopedToolPolicy'],
      ['setCommandPolicy'],
      ['setSettingLevel'],
    ]);
    expect(rows.find(row => row.capability === CPUB)?.effective).toBe('0；要确认');
    expect(rows.find(row => row.capability === 'setting:zz-a/llm')?.effective).toBe('1');

    await expect(act('setCommandPolicy', { rowKey: CPUB, input: { inScope: '1' } })).rejects.toThrow(/^400 /);
    await expect(act('setSettingLevel', { rowKey: 'setting:zz-a/llm', input: { confirm: 'yes' } })).rejects.toThrow(
      /^400 /,
    );
    await expect(act('setToolPolicy', { rowKey: CPUB, input: { level: '1' } })).rejects.toThrow(`500 没有操作 ${CPUB}`);
    expect(await act('setCommandPolicy', { rowKey: CPUB, input: { level: '2', confirm: 'no' } })).toBe(
      `${CPUB} 现在是：2`,
    );
    expect(config.get('authorityOverrides')?.[CPUB]).toEqual({ level: 2, confirm: false });
  });

  it('整组设门槛：这一组的每项都写入、别的项与别的组不动；留空只去掉这一组的门槛覆盖', async () => {
    const { act, config } = await boot({
      operations: OPS,
      config: { authorityOverrides: { [SEN]: { level: 1 }, [PUB]: { confirm: false } } },
    });
    expect(await act('setGroupLevel', { rowKey: 'zz-a', input: { level: 'owner' } })).toBe(
      'zz-a 的 4 项操作门槛已设为：只有 owner',
    );
    expect(config.get('authorityOverrides')).toEqual({
      [SEN]: { level: 1 },
      [PUB]: { confirm: false, level: 'owner' },
      [CPUB]: { level: 'owner' },
      [CRES]: { level: 'owner' },
      [RES]: { level: 'owner' },
    });
    expect(await act('setGroupLevel', { rowKey: 'zz-a', input: {} })).toBe('zz-a 的 4 项操作的门槛已恢复插件的声明');
    expect(config.get('authorityOverrides')).toEqual({ [SEN]: { level: 1 }, [PUB]: { confirm: false } });
  });

  it('只有子指令、自己没有处理函数的分组不列：操作门槛与放行条目的可选项里都没有它，不算进整组的操作数，改它原先那一行回没有这项操作', async () => {
    const registry = new CommandRegistry(recording([]), ref(), ref());
    const meta = { pluginName: 'zz-a', seat: 'zz-a' };
    const policy = { level: 0, confirm: false };
    // grp 只写说明，同第一方的 /dir、/memory；auto 是登记 auto.leaf 时自动建的分组
    registry.command('grp', '一组指令', meta);
    registry.command('grp.show', '看一眼', { ...meta, policy }).action(() => 'shown');
    registry.command('auto.leaf', '叶子', { ...meta, policy }).action(() => 'leaf');
    const GRP = commandKey('grp', 'zz-a');
    const { pages, act, options } = await boot({
      registry,
      config: { authorityOverrides: { [GRP]: { level: 'owner' } } },
    });
    const listed = [commandKey('auto.leaf', 'zz-a'), commandKey('grp.show', 'zz-a')];
    expect((await rowsOf(pages, 'zz-a')).map(row => row.capability)).toEqual(listed);
    const groups = await pages.data<Array<{ plugin: string }>>('authority', 'groups');
    expect(groups.find(group => group.plugin === 'zz-a')).toEqual({ plugin: 'zz-a', count: 2, overridden: 0 });
    expect(groups.map(group => group.plugin)).not.toContain('unknown');
    const values = (await options('authority-operations')).map(option => option.value);
    expect(values).toEqual(expect.arrayContaining(listed));
    expect(values).not.toContain(GRP);
    expect(values).not.toContain('command:auto');
    await expect(act('setCommandPolicy', { rowKey: GRP, input: { level: '1' } })).rejects.toThrow(
      `500 没有操作 ${GRP}`,
    );
  });

  it('有处理函数、也有子指令的节点照旧列出', async () => {
    const registry = new CommandRegistry(recording([]), ref(), ref());
    const meta = { pluginName: 'zz-a', seat: 'zz-a', policy: { level: 0, confirm: false } };
    registry.command('top', '顶层', meta).action(() => 'top');
    registry.command('top.sub', '下一层', meta).action(() => 'sub');
    const { pages, options } = await boot({ registry });
    const listed = [commandKey('top', 'zz-a'), commandKey('top.sub', 'zz-a')];
    expect((await rowsOf(pages, 'zz-a')).map(row => row.capability)).toEqual(listed);
    expect((await options('authority-operations')).map(option => option.value)).toEqual(expect.arrayContaining(listed));
  });

  it('守卫与帮助按覆盖裁决：写坏的覆盖项不算，按插件的声明', async () => {
    const { manager } = await boot({
      operations: OPS,
      config: {
        authorityOverrides: {
          'tool:pub': { level: 'nobody' as never, confirm: 'off' as never },
          'tool:res': { inScope: 1.5 },
        },
      },
    });
    expect(manager.policyOf('tool:pub', OPS[0].policy)).toEqual({ level: 0, confirm: true });
    expect(manager.policyOf('tool:res', OPS[1].policy)).toEqual(OPS[1].policy);
  });
});

describe('操作门槛里的设置项', () => {
  const SETTINGS: SessionFieldEntry[] = [
    { plugin: 'zz-agent', key: 'llm', label: '模型', minLevel: 1 },
    { plugin: 'zz-agent', key: 'groups', label: '工具分组' },
  ];

  it('按实例分组列出，种类为设置项、显示称呼；声明按字段，没写的写「只有 owner」；改过的按改过的', async () => {
    const { pages } = await boot({
      settings: SETTINGS,
      config: { authorityOverrides: { 'setting:zz-agent/groups': { level: 2 } } },
    });
    expect(await pages.data('authority', 'groups')).toEqual([{ plugin: 'zz-agent', count: 2, overridden: 1 }]);
    const rows = toSource(
      await pages.data<Array<Record<string, unknown>>>('authority', 'operations', { rowKey: 'zz-agent' }),
    );
    expect(rows).toEqual([
      expect.objectContaining({
        capability: 'setting:zz-agent/llm',
        display: '模型',
        kind: '设置项',
        declared: '1',
        effective: '1',
      }),
      expect.objectContaining({
        capability: 'setting:zz-agent/groups',
        display: '工具分组',
        kind: '设置项',
        declared: '只有 owner',
        effective: '2',
        level: '2',
      }),
    ]);
  });

  it('设门槛写进 authorityOverrides；设置项不进权限组的放行条目可选项；会话设置不在时这一类为空', async () => {
    const { act, config, options } = await boot({ settings: SETTINGS });
    expect(await act('setSettingLevel', { rowKey: 'setting:zz-agent/groups', input: { level: '1' } })).toBe(
      'setting:zz-agent/groups 现在是：1',
    );
    expect(config.get('authorityOverrides')).toEqual({ 'setting:zz-agent/groups': { level: 1 } });
    expect((await options('authority-operations')).map(o => o.value)).not.toContain('setting:zz-agent/groups');
    const { pages } = await boot();
    expect(await pages.data('authority', 'groups')).toEqual([]);
  });
});

describe('操作门槛里的范围', () => {
  const MODE = {
    type: 'select',
    label: '模式',
    options: [
      { label: '宽', value: 'wide' },
      { label: '窄', value: 'narrow' },
    ],
    default: 'wide',
    session: { prominence: 'common' },
  };
  /** zz-scope 的 mode 在全局是缺省的「宽」，onebot 平台档、它的群另设成「窄」，另有一处场所与一个会话（值写坏了）自己设了；别的项不算 */
  const layered: BootOptions['layered'] = {
    rows: target =>
      'layer' in target && target.layer.scope === 'global'
        ? [{ plugin: 'zz-scope', key: 'mode', field: MODE, prominence: 'common', effective: 'wide' } as never]
        : [],
    placements: plugin =>
      plugin === 'zz-scope'
        ? [
            { key: 'mode', value: 'narrow', at: { layer: { scope: 'platform', platform: 'onebot' } } },
            {
              key: 'mode',
              value: 'narrow',
              at: { layer: { scope: 'platformType', platform: 'onebot', type: 'group' } },
            },
            { key: 'mode', value: 'wide', at: { layer: { scope: 'place', key: 'window:onebot:group:1' } } },
            { key: 'mode', value: 'zz-坏值', at: { sessionId: 's2' } },
            { key: 'other', value: 'x', at: { sessionId: 's3' } },
          ]
        : [],
    layers: () => [{ layer: { scope: 'platformType', platform: 'onebot', type: 'group' }, label: '群' }],
  };
  const SCOPES = [
    { id: 'local', label: '本机', rule: '读写的路径在会话的目录里', field: 'mode', where: '会话设置里的「模式」' },
    { id: 'notice', label: '群公告', rule: '目标是这个会话所在的群' },
  ];

  it('判范围的插件交来的每种一行：规则、去哪改；带设置项的写现在全局与各平台的值，另设过的场所与会话写处数', async () => {
    const { pages } = await boot({ settings: [], layered, scopes: SCOPES });
    expect(toSource(await pages.data('authority', 'scopes'))).toEqual([
      {
        key: 'zz-scope/local',
        label: '本机',
        rule: '读写的路径在会话的目录里',
        current:
          '全局（插件配置）：宽；平台档「onebot」：窄；平台类型档「onebot（群）」：窄；1 处场所另设；1 个会话另设',
        where: '会话设置里的「模式」',
      },
      { key: 'zz-scope/notice', label: '群公告', rule: '目标是这个会话所在的群', current: '', where: '' },
    ]);
  });

  it('设置项哪一层都没设、又没有缺省值时写字段声明的含义；可选项里没有的值原样写', async () => {
    const MODEL = { type: 'string', label: '模型', session: { prominence: 'common', unset: '跟随服务偏好' } };
    const { pages } = await boot({
      settings: [],
      layered: {
        rows: () => [{ plugin: 'zz-scope', key: 'model', field: MODEL, prominence: 'common' } as never],
        placements: () => [{ key: 'model', value: 'zz-m1', at: { layer: { scope: 'platform', platform: 'onebot' } } }],
        layers: () => [],
      },
      scopes: [{ id: 'model', label: '模型', rule: '跟模型走', field: 'model' }],
    });
    const [row] = toSource(await pages.data<Array<Record<string, unknown>>>('authority', 'scopes'));
    expect(row.current).toBe('全局（插件配置）：跟随服务偏好；平台档「onebot」：zz-m1');
  });

  it.each([
    [
      '严格字段另写明不合法、按最严的算',
      { ...MODE, onInvalid: 'error' },
      '全局（插件配置）：宽；平台档「onebot」："zz-坏值"（不合法，按最严的算）；平台档「webui」：["wide"]（不合法，按最严的算）；平台档「cli」：窄',
    ],
    ['别的字段只写值', MODE, '全局（插件配置）：宽；平台档「onebot」：zz-坏值；平台档「webui」：宽；平台档「cli」：窄'],
  ])('平台档里写坏的值原样写，%s', async (_name, field, current) => {
    const at = (platform: string) => ({ layer: { scope: 'platform' as const, platform } });
    const { pages } = await boot({
      settings: [],
      layered: {
        rows: () => [{ plugin: 'zz-scope', key: 'mode', field, prominence: 'common', effective: 'wide' } as never],
        placements: () => [
          { key: 'mode', value: 'zz-坏值', at: at('onebot') },
          { key: 'mode', value: ['wide'], at: at('webui') },
          { key: 'mode', value: 'narrow', at: at('cli') },
        ],
        layers: () => [],
      },
      scopes: SCOPES,
    });
    const [local] = toSource(await pages.data<Array<Record<string, unknown>>>('authority', 'scopes'));
    expect(local.current).toBe(current);
  });

  it('会话设置不在时带设置项的那一行写明读不出', async () => {
    const { pages } = await boot({ scopes: SCOPES });
    const [local, notice] = toSource(await pages.data<Array<Record<string, unknown>>>('authority', 'scopes'));
    expect(local.current).toBe('没有会话设置服务（@aalis/plugin-session-settings 没装、没启用，或会话管理未启动）');
    expect(notice.current).toBe('');
  });

  it('没有插件交来范围时表格为空', async () => {
    const { pages } = await boot();
    expect(await pages.data('authority', 'scopes')).toEqual([]);
  });
});

describe('禁用', () => {
  it('表里列出禁用的能力；加的写进 deniedCapabilities，重复加被拒', async () => {
    const { pages, act, config } = await boot({ config: { deniedCapabilities: ['tool:shell.exec'] } });
    const view = pages.view('authority');
    const rulesTab = 'tabs' in view.content ? view.content.tabs.find(tab => tab.key === 'rules') : undefined;
    expect(toSource(rulesTab?.content[0])).toMatchObject({
      description: '禁用压过一切，连 owner 也拒。可写通配，如 tool:*。',
    });
    expect(await pages.data('authority', 'rules')).toEqual([{ rule: 'tool:shell.exec' }]);
    expect(await act('denyCapability', { input: { pattern: ' tool:* ' } })).toBe('已把 tool:* 加进禁用清单');
    expect(config.get('deniedCapabilities')).toEqual(['tool:shell.exec', 'tool:*']);
    await expect(act('denyCapability', { input: { pattern: 'tool:*' } })).rejects.toThrow(
      '500 tool:* 已经在禁用清单里',
    );
  });

  it('移除：从禁用清单里删掉；没有这条回错误', async () => {
    const { act, config } = await boot({ config: { deniedCapabilities: ['tool:x', 'tool:y'] } });
    expect(await act('removeRule', { rowKey: 'tool:x' })).toBe('已把 tool:x 移出禁用清单');
    expect(config.get('deniedCapabilities')).toEqual(['tool:y']);
    await expect(act('removeRule', { rowKey: 'tool:x' })).rejects.toThrow('500 没有这条规则：tool:x');
  });
});

// 等级改动没写进 users.json 时，三个等级管理入口的回执必须如实注明，否则 owner 看到的是「成功」，
// 封禁或提权在重启后静默消失。加载失败时整程拒写；写盘失败时改动留在内存，等下次保存重写。
describe('未落盘时的等级管理回执', () => {
  const NOTE = '仅本次运行生效，未写入 users.json';

  it('users.json 非 v5 而拒写：/level、设等级、删除记录的回执都注明未落盘', async () => {
    const legacy = JSON.stringify({ version: 4, users: { 'onebot:777': { tier: 'blocked' } } });
    const { act, runCommand } = await boot({ usersJson: legacy });

    expect(await runCommand('level', 'onebot:777', -1)).toContain(NOTE);
    expect(await act('setUserLevel', { rowKey: 'onebot:777', input: { level: -1 } })).toContain(NOTE);
    expect(await act('deleteUser', { rowKey: 'onebot:777' })).toContain(NOTE);
  });

  it('写 users.json 失败：三个入口的回执注明未写入，写成功后附注消失', async () => {
    const SAVE_NOTE = '未写入 users.json（写入失败，见日志）';
    let failing = true;
    const { act, runCommand } = await boot({
      writeFile: async () => {
        if (failing) throw new Error('未知存储根: data');
      },
    });

    expect(await runCommand('level', 'onebot:777', -1)).toContain(SAVE_NOTE);
    expect(await act('setUserLevel', { rowKey: 'onebot:777', input: { level: -2 } })).toContain(SAVE_NOTE);
    expect(await act('deleteUser', { rowKey: 'onebot:777' })).toContain(SAVE_NOTE);

    failing = false;
    expect(await runCommand('level', 'onebot:777', -3)).toBe('已把 onebot:777 的等级设为 -3');
  });

  it('users.json 正常：回执不带该附注', async () => {
    const { act, runCommand } = await boot();

    expect(await runCommand('level', 'onebot:777', -1)).toBe('已把 onebot:777 的等级设为 -1');
    expect(await act('setUserLevel', { rowKey: 'onebot:777', input: { level: -1 } })).not.toContain(NOTE);
    expect(await act('deleteUser', { rowKey: 'onebot:777' })).not.toContain(NOTE);
  });
});

// users.json 读不出来时拒写，文件里的封禁与等级也没载入：只记一行日志 owner 看不到，要发 error 提示写明怎么修，
// 读好之后撤回。/level 的回执同样写明怎么修
describe('users.json 读不出来时的提示', () => {
  const NOTICE = {
    instance: authorityPlugin.name,
    id: 'users-load',
    level: 'error',
    title: '用户等级表 users.json 读不出来，文件里的封禁与等级没有载入',
    detail:
      '修好数据目录里的 state/users.json 后重启：要能读取，是 version 5 的完好 JSON；旧版本不迁移，不要里面的记录就把它移走再重启。' +
      '修好之前改的等级只在本次运行生效。原因：不是有效的 v5 结构（version: 4）',
  };

  it('发 error 提示写明修法；/level 回执写明怎么修；换上读得出的 storage、重读成功后提示撤回', async () => {
    const legacy = JSON.stringify({ version: 4, users: { 'onebot:777': { tier: 'blocked' } } });
    const { app, pages, runCommand } = await boot({ usersJson: legacy });

    expect(toSource(pages.notices())).toEqual([NOTICE]);
    expect(await runCommand('level', 'onebot:777', -1)).toBe(
      '已把 onebot:777 的等级设为 -1；仅本次运行生效，未写入 users.json：它读不出来，修好数据目录里的 state/users.json 后重启',
    );

    // 排在前面的 storage 提供者上线：follow 换人即重读
    app.bind({ provide }).provide.use(
      storage,
      {
        readFile: async () => JSON.stringify({ version: 5, users: {} }),
        writeFile: async () => undefined,
      } as never,
      { priority: 1 },
    );
    await expect.poll(() => pages.notices()).toEqual([]);
  });

  it.each([
    ['解析不了', { usersJson: '{"version":5,' }, /^JSON 解析失败：\S/],
    ['version 为 null', { usersJson: '{"version":null,"users":{}}' }, /^不是有效的 v5 结构（version: 未知）$/],
    [
      '读不出来',
      { readFile: () => Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })) },
      /^EACCES: permission denied$/,
    ],
  ])('%s：提示末尾带出原因', async (_label, opts, reason) => {
    const { pages } = await boot(opts);
    const [notice] = pages.notices();
    expect(toSource(notice?.detail)?.split('原因：')[1]).toMatch(reason);
  });

  it('users.json 正常或不存在：不发提示', async () => {
    const { pages } = await boot();
    expect(pages.notices()).toEqual([]);
  });
});

// 配置文件里的 owners、deniedCapabilities、authorityOverrides 是外来数据：写坏的部分不算，裁决与页面读的都是校验之后的值。有写坏的
// 记一条告警、发一条「需要处理」的提示，三项读到的值变了才再报，裁决与取数不报；改对之后撤回提示
describe('配置文件里写坏的权限设置', () => {
  const ANON = { platform: 'onebot', userId: 'anon' };
  const allowed = (m: AuthorityService, capability: string) => m.authorize([ANON], { capability, level: 0 }) === null;
  const configWarns = (logs: string[]) =>
    logs.filter(line => line.startsWith('warn') && line.includes('权限设置有写坏的'));

  it('owners 写成单个对象：判 owner 不抛错、按没有登记的 owner 算，本机控制台照旧；Owner 表取数不出错，加 owner 写回的是正常列表', async () => {
    const boss = { platform: 'onebot', userId: 'boss' };
    const { manager, pages, act, config } = await boot({ config: { owners: boss } });
    expect(manager.isOwner('onebot', 'boss')).toBe(false);
    expect(manager.isOwner('webui', 'console')).toBe(true);
    expect(manager.ownerOn('onebot')).toBeUndefined();
    expect(allowed(manager, 'tool:a')).toBe(true);
    expect(await pages.data('authority', 'owners')).toEqual([]);
    expect(await act('addOwner', { input: boss })).toBe('已把 onebot:boss 加为 owner');
    expect(config.get('owners')).toEqual([boss]);
    expect(manager.isOwner('onebot', 'boss')).toBe(true);
  });

  it('owners 里写坏的项（缺字符串的 platform 或 userId）不算，写对的照常算', async () => {
    const boss = { platform: 'onebot', userId: 'boss' };
    const { manager, pages } = await boot({
      config: {
        owners: [
          { platform: 'onebot' },
          { platform: 'onebot', userId: 7 },
          { platform: 3, userId: 'boss' },
          'onebot:x',
          null,
          boss,
        ],
      },
    });
    expect(manager.isOwner('onebot', 'boss')).toBe(true);
    expect(manager.ownerOn('onebot')).toEqual(boss);
    expect(await pages.data('authority', 'owners')).toEqual([{ identity: 'onebot:boss' }]);
  });

  it('deniedCapabilities 写成字符串：按没有禁用算，不逐字拆开匹配；禁用表取数不出错，加一条写回的是正常列表', async () => {
    const { manager, pages, act, config } = await boot({ config: { deniedCapabilities: 'tool:*' } });
    expect(allowed(manager, 'tool:a')).toBe(true);
    expect(allowed(manager, 'command:b')).toBe(true);
    expect(await pages.data('authority', 'rules')).toEqual([]);
    expect(await act('denyCapability', { input: { pattern: 'tool:x' } })).toBe('已把 tool:x 加进禁用清单');
    expect(config.get('deniedCapabilities')).toEqual(['tool:x']);
    expect(allowed(manager, 'tool:x')).toBe(false);
  });

  it('deniedCapabilities 里不是字符串的项不算，别的照常禁用', async () => {
    const { manager, pages } = await boot({ config: { deniedCapabilities: [5, { rule: 'tool:y' }, 'tool:x'] } });
    expect(allowed(manager, 'tool:x')).toBe(false);
    expect(allowed(manager, 'tool:y')).toBe(true);
    expect(await pages.data('authority', 'rules')).toEqual([{ rule: 'tool:x' }]);
  });

  it('authorityOverrides：不是映射的按空；不是映射的条目、条目里不认的键与写法不对的项不算，写对的项照常生效', async () => {
    const declared = { level: 0, confirm: false };
    const { manager, pages, config } = await boot({
      config: {
        authorityOverrides: { 'tool:x': { level: 2, confirm: 'yes', levle: 1, inScope: 1 }, 'tool:y': 'owner' },
      },
    });
    expect(manager.policyOf('tool:x', declared)).toEqual({ level: 2, inScope: 1, confirm: false });
    expect(manager.policyOf('tool:y', declared)).toEqual(declared);
    expect(toSource(pages.notices()[0]?.detail)).toBe(
      '在配置文件里改对：authorityOverrides 的 tool:x 里 confirm 写得不对（level、inScope 写整数或 owner，confirm 写 true 或 false），' +
        '这一项不算；authorityOverrides 的 tool:x 里 levle 写得不对（level、inScope 写整数或 owner，confirm 写 true 或 false），' +
        '这一项不算；authorityOverrides 的 tool:y 要写成映射，这一条不算',
    );
    config.set('authorityOverrides', ['tool:x'] as never);
    expect(manager.policyOf('tool:x', declared)).toEqual(declared);
    await expect
      .poll(() => toSource(pages.notices()[0]?.detail))
      .toBe('在配置文件里改对：authorityOverrides 要写成映射，整项不算');
  });

  it('改操作门槛时基于校验之后的覆盖写回：写坏的部分不写回', async () => {
    const pub = toolKey('pub', 'zz-a');
    const { act, config } = await boot({
      operations: [{ name: 'pub', pluginName: 'zz-a', policy: { level: 0, confirm: false } }],
      config: { authorityOverrides: { [pub]: { level: 'x' }, 'tool:y': 'owner' } },
    });
    await act('setToolPolicy', { rowKey: pub, input: { level: '2' } });
    expect(config.get('authorityOverrides')).toEqual({ [pub]: { level: 2 } });
  });

  it('建组、改条目与删组基于校验之后的组写回：authorityGroups 不是映射的不拆开写回，条目不是列表的组不写回', async () => {
    for (const authorityGroups of ['helpers', [['tool:y']]]) {
      const { act, config } = await boot({ config: { authorityGroups } });
      await act('createGroup', { input: { name: 'ops', entries: ['tool:x'] } });
      expect(config.get('authorityGroups')).toEqual({ ops: ['tool:x'] });
    }
    const groups = { search: ['tool:web_*'], ops: ['command:restart'], broken: 'tool:*' };
    const edited = await boot({ config: { authorityGroups: groups } });
    await edited.act('editGroup', { rowKey: 'search', input: { entries: ['tool:web_search'] } });
    expect(edited.config.get('authorityGroups')).toEqual({ search: ['tool:web_search'], ops: ['command:restart'] });
    const deleted = await boot({ config: { authorityGroups: groups } });
    await deleted.act('deleteGroup', { rowKey: 'ops' });
    expect(deleted.config.get('authorityGroups')).toEqual({ search: ['tool:web_*'] });
  });

  it('写坏时记一条告警、发一条提示，写明哪一项、怎么坏的；之后的裁决与取数不再报；改成另一种写坏的再报一次；改对之后撤回提示、不再报', async () => {
    const warns: string[] = [];
    const { manager, pages, config } = await boot({
      logs: warns,
      config: {
        owners: { platform: 'onebot', userId: 'boss' },
        deniedCapabilities: ['tool:x', 5],
        authorityOverrides: { 'tool:x': { confirm: 'yes' } },
      },
    });
    const problems =
      'owners 要写成列表，整项不算；deniedCapabilities 的第 2 项不是字符串，这一项不算；authorityOverrides 的 tool:x 里 confirm ' +
      '写得不对（level、inScope 写整数或 owner，confirm 写 true 或 false），这一项不算';
    expect(configWarns(warns)).toEqual([expect.stringContaining(`写坏的部分不算：${problems}`)]);
    expect(toSource(pages.notices())).toEqual([
      {
        instance: authorityPlugin.name,
        id: 'config-invalid',
        level: 'action',
        title: '配置文件里的权限设置有 3 处写坏了，写坏的部分不算',
        detail: `在配置文件里改对：${problems}`,
      },
    ]);
    for (let i = 0; i < 3; i++) {
      manager.isOwner('onebot', 'boss');
      allowed(manager, 'tool:y');
      manager.policyOf('tool:x', { level: 0, confirm: false });
      await pages.data('authority', 'rules');
      await pages.data('authority', 'owners');
    }
    expect(configWarns(warns)).toHaveLength(1);

    config.set('owners', [{ platform: 'onebot' }] as never);
    await expect.poll(() => configWarns(warns)).toHaveLength(2);
    expect(configWarns(warns)[1]).toContain('owners 的第 1 项要有字符串的 platform 与 userId，这一项不算');
    expect(toSource(pages.notices()[0]?.title)).toBe('配置文件里的权限设置有 3 处写坏了，写坏的部分不算');

    // 只改了别的键：三项读到的值没变，不再报
    config.set('authorityGroups', { ops: ['tool:x'] });
    await new Promise(resolve => setImmediate(resolve));
    expect(configWarns(warns)).toHaveLength(2);
    expect(warns.filter(line => line.startsWith('error'))).toEqual([]);

    config.set('owners', []);
    config.set('deniedCapabilities', ['tool:x']);
    config.set('authorityOverrides', { 'tool:x': { confirm: true } });
    await expect.poll(() => pages.notices()).toEqual([]);
    expect(configWarns(warns)).toHaveLength(2);
  });

  it('三项都写对、没写或写成 null：按空，不记告警、不发提示', async () => {
    const warns: string[] = [];
    const { manager, pages } = await boot({
      logs: warns,
      config: { owners: [{ platform: 'onebot', userId: 'boss' }], deniedCapabilities: null, authorityOverrides: null },
    });
    expect(allowed(manager, 'tool:a')).toBe(true);
    expect(await pages.data('authority', 'rules')).toEqual([]);
    expect(configWarns(warns)).toEqual([]);
    expect(pages.notices()).toEqual([]);
    const second = await boot({ logs: warns, config: { owners: null } });
    expect(second.manager.isOwner('onebot', 'boss')).toBe(false);
    expect(configWarns(warns)).toEqual([]);
    expect(second.pages.notices()).toEqual([]);
  });
});
