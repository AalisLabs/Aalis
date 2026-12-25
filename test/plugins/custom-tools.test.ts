import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { hashedName, type Judgment } from '../../packages/api-authority/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { type SandboxCommand, sandbox } from '../../packages/api-sandbox/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type RegisteredTool, type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { type App, definePlugin, logger } from '../../packages/core/src/index.js';
import customToolsPlugin from '../../packages/plugin-custom-tools/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import {
  dir,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { turn } from '../fixtures/skill-dirs.js';
import { handleOf } from '../fixtures/spawn-handle.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { onPlatform } from '../helpers/on-platform.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 用户工具：全局目录（数据目录的 self/custom-tools）与各项目里的 .aalis/tools 下，每个文件夹一个工具，tool.yaml 写名字、说明、
// 参数与命令。合法的经工具注册表登记（让位、项目的限场所），跑起来与 exec 同：经 prepareCommand 交判定、在沙箱里或本机起
// /bin/sh -c，参数只经环境变量 ARG_* 交给命令，TOOL_DIR 是工具文件夹；不合法的不登记、发「需要处理」。「工具编写」组的五个
// 工具建、改、删、提升与查看。起真的触及、本地存储、本地进程与会话管理，工具表是真的注册表（另记下登记进来的声明，处理
// 函数直接调）；监听默认挂不上、每回合比对目录，打开 watching.on 时挂上的是只记开关的替身。沙箱是记下命令的替身；没有沙箱时
// 命令在本机起，只在临时目录里写文件。
// ════════════════════════════════════════════════════════════

/** 监听替身：on 为假时挂不上；为真时挂上，记下挂了几个、关了几个 */
const watching = vi.hoisted(() => ({ on: false, opened: 0, closed: 0 }));

vi.mock('../../packages/util-node-content-dirs/src/files.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../packages/util-node-content-dirs/src/files.ts')>()),
  watchDir() {
    if (!watching.on) throw Object.assign(new Error('测试里不挂监听'), { code: 'ENOSYS' });
    watching.opened++;
    return () => {
      watching.closed++;
    };
  },
}));

const PLUGIN = '@aalis/plugin-custom-tools';
const AUTHORING = [
  'custom_tool_create',
  'custom_tool_update',
  'custom_tool_delete',
  'custom_tool_promote',
  'custom_tool_show',
];

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];
const hosts: PageHost[] = [];

beforeEach(() => {
  Object.assign(watching, { on: false, opened: 0, closed: 0 });
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const host of hosts.splice(0)) host.dispose();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

type Spec = Omit<RegisteredTool, 'pluginName'>;

/** 在 level 下写一个工具文件夹：tool.yaml 写 fields（字符串原样写），files 是同一文件夹里的别的文件；交回文件夹路径 */
function writeTool(
  level: string,
  folder: string,
  fields: Record<string, unknown> | string,
  files: Record<string, string> = {},
) {
  const at = join(level, folder);
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, 'tool.yaml'), typeof fields === 'string' ? fields : stringify(fields));
  for (const [rel, content] of Object.entries(files)) writeFileSync(join(at, rel), content);
  return at;
}

const echo = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: `${name} 的说明`,
  command: 'echo hi',
  ...extra,
});

/** 另一个插件登记的同名工具：zz_shared 与 zz_plugin_tool */
const otherTools = definePlugin({
  name: 'zz-tools',
  uses: { tools },
  apply({ tools }) {
    for (const name of ['zz_shared', 'zz_plugin_tool']) {
      tools.use.register({
        definition: {
          type: 'function',
          function: { name, description: '插件的', parameters: { type: 'object', properties: {} } },
        },
        handler: async () => '插件的',
      });
    }
  },
});

/**
 * 起触及、工具表、带工具的插件 zz-tools、WebUI 测试台与用户工具；登记两个项目工作区 p、q，各建一个 owner 的会话，另有一个默认
 * 工作区的会话。seed 在启动前往全局目录与两个项目里写工具；sandbox 为真时提供一家能用的沙箱替身
 */
async function start({
  seed = () => {},
  withSandbox = false,
  config = {},
}: {
  seed?: (at: { global: string; p: string; q: string }) => void;
  withSandbox?: boolean;
  config?: Record<string, unknown>;
} = {}) {
  const p = dir(join(dirs.base, 'proj-p'));
  const q = dir(join(dirs.base, 'proj-q'));
  const global = join(dirs.data, 'self', 'custom-tools');
  seed({ global, p: join(p, '.aalis', 'tools'), q: join(q, '.aalis', 'tools') });
  const { app, host } = await startReach(dirs);
  apps.push(app);
  const bound = app.bind({ hooks, sessionSettings, logger, tools });
  const sm = host.sessionManager.use;
  const placeOf = (sessionId: string) => sm.placeOf(sessionId).key;
  const registry = makeToolRegistry(bound.logger.use, () => ({ groups: ['*'], switches: {} }), {
    placeOf,
  });
  /** 登记进来的声明：键是名字接场所键 */
  const specs = new Map<string, Spec>();
  const register = registry.register.bind(registry);
  registry.register = (tool, contextId, seat) => {
    const key = `${tool.definition.function.name}\u0000${tool.place ?? ''}`;
    specs.set(key, tool);
    const off = register(tool, contextId, seat);
    return () => {
      if (specs.get(key) === tool) specs.delete(key);
      off();
    };
  };
  host.provide.use(tools, registry);
  const pages = pageHost();
  hosts.push(pages);
  host.provide.use(webuiServer, pages.service);
  const spawned: SandboxCommand[] = [];
  if (withSandbox) {
    host.provide.use(sandbox, {
      status: { available: true },
      async spawn(command: SandboxCommand) {
        spawned.push(command);
        return handleOf(async () => ({ code: 0, signal: null, stdout: 'zz-out', stderr: '' }));
      },
    });
  }
  const sessions = {
    p: await projectSession(sm, p),
    q: await projectSession(sm, q),
    plain: (await sm.createSession({}, { createdFrom: 'webui' })).id,
  };
  await app.plugins.register(otherTools);
  await app.plugins.register(customToolsPlugin, config);
  /** 激活刚完成、还没有任何回合时登记着的 */
  const atStart = [...specs.keys()];
  for (const id of Object.values(sessions)) await turn(bound.hooks, id);
  const cards: Judgment[][] = [];
  let grant = true;
  const context = (sessionId: string) => ({
    ...ownerTurn(sessionId),
    approveFor: async (judgments: readonly Judgment[]) => {
      cards.push([...judgments]);
      const asked = judgments.find(each => each.ok && each.ask !== undefined);
      return grant || !asked ? { ok: true as const } : { ok: false as const, reason: '没批' };
    },
  });
  /** 调一个处理函数（extra 叠在调用上下文上），跑一次这个会话的回合开始，回解析后的结果 */
  const call = async (
    name: string,
    args: Record<string, unknown>,
    sessionId: string,
    place?: string,
    extra: Partial<ToolCallContext> = {},
  ) => {
    const tool = specs.get(`${name}\u0000${place ?? ''}`);
    if (!tool) throw new Error(`没有登记 ${name}（${place ?? '处处可见'}）`);
    const out = await tool.handler(args, { ...context(sessionId), ...extra });
    await turn(bound.hooks, sessionId);
    return JSON.parse(out as string);
  };
  const asksOf = (card: Judgment[] | undefined) =>
    (card ?? []).flatMap(each => (each.ok && each.ask ? [String(each.ask)] : []));
  /** 这个会话看得见的工具名（露出的写法） */
  const visible = (sessionId: string) =>
    registry.getDefinitions({ selection: { groups: ['*'], switches: {} }, sessionId }).map(d => d.function.name);
  return {
    app,
    sm,
    registry,
    specs,
    atStart,
    sessions,
    roots: { p, q, global },
    lateProject(name: string, folder: string, beforeCall: boolean) {
      const root = dir(join(dirs.base, 'late'));
      writeTool(join(root, '.aalis/tools'), folder, echo(name));
      if (beforeCall) sm.addWorkspace(root);
      return vi.fn(async () => {
        sm.addWorkspace(root);
        return { ok: true as const };
      });
    },
    call,
    cards,
    asksOf,
    placeOf,
    visible,
    spawned,
    notices: () => toSource(pages.notices()) as Array<{ id: string; title: string; detail?: string }>,
    deny: () => {
      grant = false;
    },
    tier: (sessionId: string, value: string) =>
      bound.sessionSettings.use.update({ sessionId }, { plugin: reachPlugin.name, key: 'tier', value }),
    turn: (sessionId: string) => turn(bound.hooks, sessionId),
    /** 终端订阅这个会话时交来的环境快照：本机起的命令以它为基础环境 */
    reportEnv: (sessionId: string, env: Record<string, string>) => host.reach.use.reportEnv(sessionId, env),
  };
}

const guarded = (path: string) => `写 ${path}：改要批的位置（会被自动执行或生效的，或你列进来的）`;

describe('tool.yaml 登记成工具', () => {
  it('名字、说明、参数照文件；owner、范围内 0 级、碰本机的读写、命令与联网、sandboxed、可转后台，分组 custom-tools、让位，项目的限场所', async () => {
    const parameters = {
      type: 'object',
      properties: { text: { type: 'string', description: '要说的' } },
      required: ['text'],
    };
    const { specs, atStart, sessions, placeOf, visible } = await start({
      seed: at => {
        writeTool(at.global, 'zz_say', echo('zz_say', { parameters }));
        writeTool(at.p, 'zz_local', echo('zz_local'));
      },
    });
    // 激活等第一遍读完：还没有回合时两级的工具与写工具的工具都已登记
    expect(atStart).toEqual(
      expect.arrayContaining(['zz_say\u0000', `zz_local\u0000${placeOf(sessions.p)}`, 'custom_tool_create\u0000']),
    );
    const say = specs.get('zz_say\u0000');
    expect(say?.definition.function).toEqual({ name: 'zz_say', description: 'zz_say 的说明', parameters });
    expect(say).toMatchObject({
      policy: { level: 'owner', inScope: 0, confirm: false },
      touches: ['local:exec', 'local:read', 'local:write', 'local:network'],
      sandboxed: true,
      background: {},
      groups: ['custom-tools'],
      yields: true,
    });
    expect(say?.place).toBeUndefined();
    const local = specs.get(`zz_local\u0000${placeOf(sessions.p)}`);
    expect(local?.definition.function.parameters).toEqual({ type: 'object', properties: {} });
    expect(visible(sessions.p)).toEqual(expect.arrayContaining(['zz_say', 'zz_local']));
    expect(visible(sessions.q)).not.toContain('zz_local');
  });

  it('工具卡与审批卡的展示：命令写在定义里，是 tool.yaml 的 command 原文，退出码取自结果；改了 command 重新登记后跟着变', async () => {
    const {
      specs,
      roots,
      turn: again,
      sessions,
    } = await start({
      seed: at => writeTool(at.global, 'zz_run', echo('zz_run', { command: 'sh "$TOOL_DIR/run.sh"' })),
    });
    expect(specs.get('zz_run\u0000')?.display).toEqual({
      kind: 'command',
      command: 'sh "$TOOL_DIR/run.sh"',
      result: { exitCode: 'exitCode' },
    });
    writeTool(roots.global, 'zz_run', echo('zz_run', { command: 'make -C "$TOOL_DIR"' }));
    await again(sessions.plain);
    expect(specs.get('zz_run\u0000')?.display).toMatchObject({ kind: 'command', command: 'make -C "$TOOL_DIR"' });
  });

  it('全局目录登记成给命令只读的根：隔离档的沙箱读得到全局工具的脚本', async () => {
    const { app, sessions, roots, tier } = await start();
    await tier(sessions.plain, 'isolated');
    const credential = await app.bind({ reach }).reach.use.forCall(ownerTurn(sessions.plain));
    expect(credential.sandboxPolicy().readWithin).toContain(realpathSync(roots.global));
  });

  it('与插件的工具同名时让位：插件的露出原名，用户工具以 alias 露出', async () => {
    const { registry } = await start({ seed: at => void writeTool(at.global, 'zz_shared', echo('zz_shared')) });
    expect(
      registry
        .getAll()
        .filter(tool => tool.name === 'zz_shared')
        .map(tool => [tool.pluginName, tool.exposed]),
    ).toEqual([
      ['zz-tools', 'zz_shared'],
      [PLUGIN, hashedName('zz_shared', PLUGIN)],
    ]);
  });
});

describe('不合法的 tool.yaml', () => {
  it.each([Infinity, -Infinity, NaN])('数值参数枚举含 %s 时不登记工具，并提示无法序列化为 JSON', async value => {
    const parameters = {
      type: 'object',
      properties: { amount: { type: 'number', enum: [value] } },
    };
    const { specs, notices } = await start({
      seed: at => void writeTool(at.global, 'demo', echo('demo', { parameters })),
    });
    expect(specs.has('demo\u0000')).toBe(false);
    expect(notices()).toMatchObject([{ detail: expect.stringContaining('parameters 无法序列化为 JSON') }]);
  });

  it.each([
    [{ type: 'string', enum: 'fast' }, 'count'],
    [{ properties: { child: { enum: [] } } }, 'count.child'],
    [{ items: { enum: null } }, 'count.items'],
    [{ type: 123 }, 'count'],
    [{ type: 'object', properties: { text: 'string' } }, 'count.text'],
    [{ type: 'array', items: 'string' }, 'count.items'],
    [{ items: [{}] }, 'count.items'],
    [{ type: 'int' }, 'count'],
    [{ type: [] }, 'count'],
    [{ type: ['integer', 'integer'] }, 'count'],
    [{ type: ['string', false] }, 'count'],
    [{ properties: { child: { items: { type: 'wrong' } } } }, 'count.child.items'],
    [{ items: { properties: { leaf: { type: null } } } }, 'count.items.leaf'],
  ] as const)('参数表 %j 写法无效时不登记，提示指出参数 %s', async (schema, path) => {
    const parameters = { type: 'object', properties: { count: schema } };
    const { specs, notices, call, sessions } = await start({
      seed: at => void writeTool(at.global, 'demo', echo('demo', { parameters })),
    });
    expect(specs.has('demo\u0000')).toBe(false);
    expect(notices()[0]?.detail).toContain(path);
    expect((await call('custom_tool_create', echo('bad', { parameters }), sessions.plain)).error).toContain(path);
  });

  it('两个参数名只差大小写时不登记，提示点名这两个参数（Windows 的环境变量名不分大小写，两个 ARG_ 是同一个）；对象参数里的属性名不是环境变量，不查', async () => {
    const parameters = { type: 'object', properties: { path: { type: 'string' }, Path: { type: 'string' } } };
    const nested = {
      type: 'object',
      properties: { opts: { type: 'object', properties: { a: { type: 'string' }, A: { type: 'string' } } } },
    };
    const { specs, notices, call, sessions } = await start({
      seed: at => {
        writeTool(at.global, 'demo', echo('demo', { parameters }));
        writeTool(at.global, 'nested', echo('nested', { parameters: nested }));
      },
    });
    expect(specs.has('nested\u0000')).toBe(true);
    expect(specs.has('demo\u0000')).toBe(false);
    expect(notices()[0]?.detail).toContain('参数名 path 与 Path 只差大小写');
    expect((await call('custom_tool_create', echo('bad', { parameters }), sessions.plain)).error).toContain(
      '参数名 path 与 Path 只差大小写',
    );
  });

  it('参数支持七种类型的组合、嵌套数组和省略类型的描述', async () => {
    const parameters = {
      type: 'object',
      properties: {
        choice: {
          type: ['string', 'number', 'object', 'array', 'boolean', 'integer', 'null'],
          items: { properties: { nested: { type: 'number' } } },
        },
        free: { description: '不限' },
        mode: { type: 'string', enum: ['fast'] },
        amount: { type: 'number', enum: [-1.5, 0, 2] },
      },
    };
    const { specs } = await start({ seed: at => void writeTool(at.global, 'demo', echo('demo', { parameters })) });
    expect(specs.get('demo\u0000')?.definition.function.parameters).toEqual(parameters);
  });
  it('不登记，「需要处理」写明文件与原因；改对之后清掉并登记上', async () => {
    const bad = {
      zz_anchor:
        'name: zz_anchor\ndescription: 说明\ncommand: echo\nparameters: &p {type: object, properties: {x: *p}}',
      zz_nocmd: echo('zz_nocmd', { command: '' }),
      zz_badparam: echo('zz_badparam', {
        parameters: { type: 'object', properties: { 'bad-name': { type: 'string' } } },
      }),
      zz_array: echo('zz_array', { parameters: { type: 'array', properties: {} } }),
      zz_reserved: echo('zz_reserved', {
        parameters: { type: 'object', properties: { _approval: { type: 'object' } } },
      }),
      zz_big: echo('zz_big', { description: 'x'.repeat(400) }),
      zz_nodesc: echo('zz_nodesc', { description: ' ' }),
      zz_noprops: echo('zz_noprops', { parameters: { type: 'object' } }),
      zz_shorthand: echo('zz_shorthand', { parameters: { type: 'object', properties: { text: 'string' } } }),
      'bad name': echo('bad name'),
    };
    const {
      specs,
      notices,
      roots,
      turn: again,
      sessions,
    } = await start({
      seed: at => {
        for (const [folder, fields] of Object.entries(bad)) writeTool(at.global, folder, fields);
        // 没有 tool.yaml 的文件夹不是工具，不报
        mkdirSync(join(at.global, 'zz_notool'), { recursive: true });
        writeFileSync(join(at.global, 'zz_notool', 'run.sh'), 'echo hi');
      },
      config: { maxFileBytes: 300 },
    });
    for (const folder of Object.keys(bad)) expect(specs.has(`${folder}\u0000`), folder).toBe(false);
    const reasons = Object.fromEntries(notices().map(notice => [notice.title, notice.detail ?? '']));
    const of = (folder: string) =>
      reasons[Object.keys(reasons).find(title => title.includes(join(folder, 'tool.yaml'))) ?? ''];
    expect(of('zz_anchor')).toContain('不收锚点');
    expect(of('zz_nocmd')).toContain('command');
    expect(of('zz_badparam')).toContain('bad-name');
    expect(of('zz_array')).toContain('parameters');
    expect(of('zz_reserved')).toContain('_approval');
    expect(of('zz_big')).toContain('超出大小上限');
    expect(of('zz_nodesc')).toContain('description');
    expect(of('zz_noprops')).toContain('parameters');
    expect(of('zz_shorthand')).toContain('text');
    expect(of('bad name')).toContain('name');
    expect(notices()).toHaveLength(10);

    writeTool(roots.global, 'zz_nocmd', echo('zz_nocmd'));
    await again(sessions.plain);
    expect(specs.has('zz_nocmd\u0000')).toBe(true);
    expect(notices()).toHaveLength(9);
  });

  it('同一级两个文件夹写了同一个名字：登记文件夹名在前的，后一个「需要处理」', async () => {
    const { specs, notices } = await start({
      seed: at => {
        writeTool(at.global, 'a', echo('zz_dup', { description: '前一个' }));
        writeTool(at.global, 'b', echo('zz_dup', { description: '后一个' }));
      },
    });
    expect(specs.get('zz_dup\u0000')?.definition.function.description).toBe('前一个');
    expect(notices().map(notice => notice.title)).toEqual([expect.stringContaining(join('b', 'tool.yaml'))]);
  });
});

describe('跑用户工具', () => {
  it('沙箱能用：经沙箱起 /bin/sh -c 命令，工作目录是会话的当前目录；参数只经 ARG_* 交给命令，TOOL_DIR 是工具文件夹', async () => {
    const parameters = {
      type: 'object',
      properties: {
        text: { type: 'string' },
        count: { type: 'number' },
        tags: { type: 'array' },
        note: { type: 'string' },
      },
    };
    const { call, sessions, spawned, roots, placeOf } = await start({
      withSandbox: true,
      seed: at => void writeTool(at.p, 'zz_say', echo('zz_say', { command: 'printf %s "$ARG_text"', parameters })),
      config: { maxOutputSize: 4 },
    });
    const controller = new AbortController();
    const out = await call(
      'zz_say',
      { text: 'a b; rm -rf /', count: 3, tags: ['x'], zz_undeclared: 'x' },
      sessions.p,
      placeOf(sessions.p),
      { signal: controller.signal },
    );
    // 输出按本插件的 maxOutputSize 给开头与末尾
    expect(out).toMatchObject({ exitCode: 0, stdout: expect.stringMatching(/^zz\n….*中间略去.*…\n/) });
    expect(spawned).toHaveLength(1);
    const [command] = spawned;
    expect([command.cmd, ...command.args]).toEqual(['/bin/sh', '-c', 'printf %s "$ARG_text"']);
    expect(command.cwd).toBe(realpathSync(roots.p));
    expect(command.signal).toBe(controller.signal);
    // 参数表里没有的不进环境；声明了、这次没给的写成不设，沙箱的环境里有同名的也去掉
    expect(command.env).toStrictEqual({
      TOOL_DIR: join(realpathSync(roots.p), '.aalis', 'tools', 'zz_say'),
      ARG_text: 'a b; rm -rf /',
      ARG_count: '3',
      ARG_tags: '["x"]',
      ARG_note: undefined,
    });
  });

  it('没给的参数在命令的环境里是没设的：终端交来的环境里有同名的 ARG_ 也不带进来', async () => {
    const parameters = { type: 'object', properties: { text: { type: 'string' } } };
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 是 shell 的参数展开，变量没设时取缺省
    const command = 'printf %s "${ARG_text-<没设>}" > "$TOOL_DIR/out.txt"';
    const { call, sessions, roots, placeOf, reportEnv } = await start({
      seed: at => void writeTool(at.p, 'zz_echo', echo('zz_echo', { command, parameters })),
    });
    reportEnv(sessions.p, { PATH: '/usr/bin:/bin', HOME: dirs.user, ARG_text: '<终端里留着的旧值>' });
    const out = join(roots.p, '.aalis', 'tools', 'zz_echo', 'out.txt');
    await call('zz_echo', {}, sessions.p, placeOf(sessions.p));
    expect(readFileSync(out, 'utf-8')).toBe('<没设>');
    await call('zz_echo', { text: '' }, sessions.p, placeOf(sessions.p));
    expect(readFileSync(out, 'utf-8')).toBe('');
  });

  it('Windows 上与 exec 同一种写法交给 cmd：引号原样，几行的不执行', async () => {
    const { call, sessions, spawned } = await start({
      seed: at => {
        writeTool(at.global, 'zz_quoted', echo('zz_quoted', { command: 'node "%TOOL_DIR%\\run.mjs"' }));
        writeTool(at.global, 'zz_lines', echo('zz_lines', { command: 'echo a\necho b' }));
      },
      withSandbox: true,
    });
    const onWindows = (name: string) => onPlatform('win32', () => call(name, {}, sessions.p));
    expect(await onWindows('zz_quoted')).toMatchObject({ exitCode: 0 });
    expect(spawned[0]).toMatchObject({
      cmd: 'cmd.exe',
      env: {
        EXEC_COMMAND: 'cmd.exe /d /s /c "node "%TOOL_DIR%\\run.mjs""',
        TOOL_DIR: expect.stringContaining('zz_quoted'),
      },
      verbatim: true,
    });
    expect(await onWindows('zz_lines')).toMatchObject({ error: expect.stringContaining('只执行一行') });
    expect(spawned).toHaveLength(1);
  });

  it('没有沙箱：按「在沙箱外执行」交判定，没批不起；批了在本机起，命令从环境变量取参数', async () => {
    const parameters = { type: 'object', properties: { text: { type: 'string' } } };
    const { call, sessions, cards, asksOf, deny, roots, placeOf, tier } = await start({
      seed: at =>
        void writeTool(
          at.p,
          'zz_write',
          echo('zz_write', { command: 'printf %s "$ARG_text" > "$TOOL_DIR/out.txt" && printf done', parameters }),
        ),
    });
    const at = join(roots.p, '.aalis', 'tools', 'zz_write');
    const place = placeOf(sessions.p);
    const chunks: string[] = [];
    const out = await call('zz_write', { text: '写进来的' }, sessions.p, place, { output: text => chunks.push(text) });
    expect(asksOf(cards.at(-1))).toEqual([expect.stringContaining('在沙箱外执行')]);
    expect(readFileSync(join(at, 'out.txt'), 'utf-8')).toBe('写进来的');
    // 输出边跑边写进调用给的输出口
    expect(out).toMatchObject({ exitCode: 0, stdout: 'done' });
    expect(chunks.join('')).toBe('done');
    // 放不进单条结果的上限：留下全文，写明怎么取
    const small = { resultMaxTokens: 1, keep: async () => '取法' };
    expect(await call('zz_write', { text: '写进来的' }, sessions.p, place, small)).toMatchObject({ hint: '取法' });
    rmSync(join(at, 'out.txt'));
    deny();
    expect((await call('zz_write', { text: '不该写' }, sessions.p, place)).error).toBe('没批');
    expect(existsSync(join(at, 'out.txt'))).toBe(false);
    await tier(sessions.p, 'off');
    expect((await call('zz_write', { text: '不该写' }, sessions.p, place)).error).toContain('没有本地效果');
  });
});

describe('目录变动', () => {
  it('改了 tool.yaml 下一回合换成新定义，没改的不重登；删掉文件夹撤回登记；项目取消登记撤回它的工具与「需要处理」', async () => {
    const {
      specs,
      roots,
      turn: again,
      sessions,
      placeOf,
      notices,
      app,
    } = await start({
      seed: at => {
        writeTool(at.global, 'zz_one', echo('zz_one'));
        writeTool(at.q, 'zz_q', echo('zz_q'));
        writeTool(at.q, 'zz_qbad', echo('zz_qbad', { command: '' }));
      },
    });
    // 同一级别的文件夹变了要重读这一级：tool.yaml 没变的那条还是原来的登记（重登会中止它在跑的调用）
    const one = specs.get('zz_one\u0000');
    writeTool(roots.global, 'zz_two', echo('zz_two'));
    await again(sessions.plain);
    expect(specs.has('zz_two\u0000')).toBe(true);
    expect(specs.get('zz_one\u0000')).toBe(one);
    writeTool(roots.global, 'zz_one', echo('zz_one', { description: '改过的' }));
    await again(sessions.plain);
    expect(specs.get('zz_one\u0000')?.definition.function.description).toBe('改过的');
    rmSync(join(roots.global, 'zz_one'), { recursive: true });
    await again(sessions.plain);
    expect(specs.has('zz_one\u0000')).toBe(false);

    // 只比对这个会话看得见的各级：别的项目的改动等到它的会话的回合才读
    const qPlace = placeOf(sessions.q);
    writeTool(join(roots.q, '.aalis', 'tools'), 'zz_q', echo('zz_q', { description: '改过的' }));
    await again(sessions.plain);
    expect(specs.get(`zz_q\u0000${qPlace}`)?.definition.function.description).toBe('zz_q 的说明');
    await again(sessions.q);
    expect(specs.get(`zz_q\u0000${qPlace}`)?.definition.function.description).toBe('改过的');

    expect(notices()).toHaveLength(1);
    await app.bind({ sessionManager }).sessionManager.use.removeWorkspace(qPlace.slice('workspace:'.length));
    await again(sessions.plain);
    expect(specs.has(`zz_q\u0000${qPlace}`)).toBe(false);
    expect(notices()).toEqual([]);
  });

  it('激活之后登记的项目，它的会话的回合里接上', async () => {
    const { specs, sm, turn: again } = await start();
    const r = dir(join(dirs.base, 'proj-r'));
    writeTool(join(r, '.aalis', 'tools'), 'zz_r', echo('zz_r'));
    const { workspace } = sm.addWorkspace(r);
    const session = (await sm.createSession({ name: r }, { createdFrom: 'webui', workspace: workspace.id })).id;
    await again(session);
    expect(specs.has(`zz_r\u0000workspace:${workspace.id}`)).toBe(true);
  });

  it('挂得上监听的各级：取消登记的项目与停用时关掉监听', async () => {
    watching.on = true;
    const {
      app,
      sessions,
      placeOf,
      turn: again,
    } = await start({
      seed: at => [at.p, at.q].forEach(level => void dir(level)),
    });
    // 全局与 p、q 两个项目各挂一个
    expect(watching).toMatchObject({ opened: 3, closed: 0 });
    await app
      .bind({ sessionManager })
      .sessionManager.use.removeWorkspace(placeOf(sessions.q).slice('workspace:'.length));
    await again(sessions.plain);
    expect(watching.closed).toBe(1);
    await app.stop();
    expect(watching.closed).toBe(3);
  });
});

describe('管理页的钩子', () => {
  it('登记带文件夹：位置是真实路径，全局的不能提升；删除删掉整个文件夹、做完时登记已撤回', async () => {
    const { specs, roots } = await start({ seed: at => void writeTool(at.global, 'zz_g', echo('zz_g')) });
    const folder = specs.get('zz_g\u0000')?.folder;
    expect(folder?.dir).toBe(join(realpathSync(roots.global), 'zz_g'));
    expect(folder?.promote).toBeUndefined();
    await folder?.remove();
    expect(existsSync(join(roots.global, 'zz_g'))).toBe(false);
    expect(specs.has('zz_g\u0000')).toBe(false);
  });

  it.each(['管理页', '工具', '工具等待时'])('%s提升前等新登记的项目读完，发现同名工具就不挪', async when => {
    const { lateProject, specs, placeOf, sessions, roots, call } = await start({
      seed: at => void writeTool(at.p, 'source', echo('demo')),
    });
    const folder = specs.get(`demo\u0000${placeOf(sessions.p)}`)!.folder!;
    const approveFor = lateProject('demo', 'other', when !== '工具等待时');
    if (when === '管理页') {
      await expect(folder.promote!()).rejects.toThrow('已有同名的工具 demo');
    } else {
      const result = await call('custom_tool_promote', { name: 'demo' }, sessions.p, undefined, { approveFor });
      expect(result.error).toContain('已有同名的工具 demo');
      expect(approveFor).toHaveBeenCalledTimes(when === '工具等待时' ? 1 : 0);
    }
    expect(existsSync(folder.dir)).toBe(true);
    expect(existsSync(join(roots.global, 'source'))).toBe(false);
  });

  it.each(['管理页', '工具'])('%s提升时同级另有同名定义未登记，拒绝提升并保留原登记', async via => {
    const { specs, placeOf, sessions, roots, call, turn } = await start({
      seed: at => {
        for (const folder of ['a', 'b']) writeTool(at.p, folder, echo('demo'));
      },
    });
    const key = `demo\u0000${placeOf(sessions.p)}`;
    const folder = specs.get(key)!.folder!;
    if (via === '管理页') {
      await expect(folder.promote!()).rejects.toThrow('同名');
      await turn(sessions.p);
    } else expect((await call('custom_tool_promote', { name: 'demo' }, sessions.p)).error).toContain('同名');
    expect(specs.get(key)?.folder?.dir).toBe(folder.dir);
    expect(existsSync(folder.dir)).toBe(true);
    expect(existsSync(join(roots.global, 'a'))).toBe(false);
  });

  it('提升时跳过同级的空目录、无效定义与不同名的工具', async () => {
    const { sessions, call, roots } = await start({
      seed: at => {
        writeTool(at.p, 'a', echo('demo'));
        mkdirSync(join(at.p, 'empty'));
        writeTool(at.p, 'invalid', { name: 'demo' });
        writeTool(at.p, 'other', echo('another'));
      },
    });
    expect(await call('custom_tool_promote', { name: 'demo' }, sessions.p)).toMatchObject({ ok: true });
    expect(existsSync(join(roots.global, 'a', 'tool.yaml'))).toBe(true);
  });

  it('提升只排除工具自身，同一项目由其他插件登记的同名工具仍算撞名', async () => {
    const { specs, registry, sessions, placeOf, roots } = await start({
      seed: at => void writeTool(at.p, 'demo', echo('demo')),
    });
    const place = placeOf(sessions.p);
    const tool = specs.get(`demo\u0000${place}`);
    if (!tool?.folder?.promote) throw new Error('未登记项目工具的提升操作');
    registry.register({ definition: tool.definition, place, handler: async () => '' }, 'zz-other', 'zz-other');
    await expect(tool.folder.promote()).rejects.toThrow('已有同名的工具 demo（来自 zz-other');
    expect(existsSync(tool.folder.dir)).toBe(true);
    expect(existsSync(join(roots.global, 'demo'))).toBe(false);
  });

  it('提升：项目的挪到全局，做完时已换成处处可见的登记；全局或别的项目已有同名的报错、不挪', async () => {
    const { specs, roots, sessions, placeOf } = await start({
      seed: at => {
        writeTool(at.p, 'zz_up', echo('zz_up'));
        writeTool(at.p, 'zz_both', echo('zz_both'));
        writeTool(at.q, 'zz_both', echo('zz_both'));
      },
    });
    const p = placeOf(sessions.p);
    await specs.get(`zz_up\u0000${p}`)?.folder?.promote?.();
    expect(existsSync(join(roots.p, '.aalis', 'tools', 'zz_up'))).toBe(false);
    expect(existsSync(join(roots.global, 'zz_up', 'tool.yaml'))).toBe(true);
    expect([specs.has(`zz_up\u0000${p}`), specs.get('zz_up\u0000')?.folder?.dir]).toEqual([
      false,
      join(realpathSync(roots.global), 'zz_up'),
    ]);
    await expect(specs.get(`zz_both\u0000${p}`)?.folder?.promote?.()).rejects.toThrow('已有同名的工具 zz_both');
    expect(existsSync(join(roots.p, '.aalis', 'tools', 'zz_both'))).toBe(true);
    expect(existsSync(join(roots.global, 'zz_both'))).toBe(false);
  });
});

describe('写工具的工具', () => {
  it.each(['update', 'delete', 'show', 'promote'])('%s 找不到工具时不申请审批，不动其他工具', async action => {
    const { call, sessions, roots, cards } = await start({ seed: at => void writeTool(at.p, 'demo', echo('demo')) });
    const path = join(roots.p, '.aalis/tools/demo/tool.yaml');
    const before = readFileSync(path, 'utf8');
    const result = await call(`custom_tool_${action}`, { name: 'missing' }, sessions.p);
    expect(result).toEqual({ error: '工具不存在' });
    expect(cards).toHaveLength(0);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  async function setupShow(maxFileBytes: number) {
    watching.on = true;
    const { call, roots, sessions } = await start({
      config: { maxFileBytes },
      seed: at => void writeTool(at.global, 'demo', echo('demo')),
    });
    const shown = () => call('custom_tool_show', { name: 'demo' }, sessions.plain);
    return { path: join(roots.global, 'demo/tool.yaml'), shown };
  }

  it('查看期间定义改名，提示重新查看且不交回别的工具定义', async () => {
    const { call, sessions, roots } = await start({ seed: at => void writeTool(at.global, 'demo', echo('demo')) });
    const result = await call('custom_tool_show', { name: 'demo' }, sessions.plain, undefined, {
      approveFor: async () => {
        writeTool(roots.global, 'demo', echo('other'));
        return { ok: true };
      },
    });
    expect(result).toEqual({ error: '工具定义已变化，请重新查看' });
  });

  it.each([
    ['正好到上限的', 'a', { yaml: `${'字'.repeat(33)}a` }],
    ['超出一个字节的', 'ab', { error: expect.stringContaining('101B > 100B') }],
  ])('监听尚未通知时，查看工具也按字节限制本次读到的定义：%s', async (_which, tail, shows) => {
    const { path, shown } = await setupShow(100);
    writeFileSync(path, '字'.repeat(33) + tail);
    expect(await shown()).toMatchObject(shows);
  });

  it('查看定义时累计多个读取分块的字节数', async () => {
    const { path, shown } = await setupShow(100000);
    writeFileSync(path, 'a'.repeat(100001));
    expect((await shown()).error).toContain('超出大小上限');
  });

  it('全局和项目同时新建同名工具只登记并写入一份', async () => {
    const { call, sessions, roots, specs } = await start();
    const results = await Promise.all(
      [sessions.plain, sessions.p].map(id => call('custom_tool_create', echo('demo'), id)),
    );
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(results.find(r => !r.ok)?.error).toContain('已有同名的工具 demo');
    expect(
      [roots.global, join(roots.p, '.aalis/tools')].filter(root => existsSync(join(root, 'demo/tool.yaml'))),
    ).toHaveLength(1);
    expect([...specs.values()].filter(t => t.definition.function.name === 'demo')).toHaveLength(1);
  });

  it('removeFiles 里有一个是目录时整批拒绝，保留定义与附件；上级是文件的不在，跳过', async () => {
    const { call, sessions, roots } = await start({ seed: at => void writeTool(at.global, 'demo', echo('demo')) });
    const dir = join(roots.global, 'demo');
    mkdirSync(join(dir, 'assets'));
    const files = ['assets/keep.txt', 'keep.txt'];
    for (const file of files) writeFileSync(join(dir, file), 'keep');
    const update = (removeFiles: string[]) =>
      call('custom_tool_update', { name: 'demo', description: '新说明', removeFiles }, sessions.plain);
    expect((await update(['keep.txt', 'assets'])).error).toMatch(/removeFiles 只能删除文件，.*assets 是目录/);
    expect(readFileSync(join(dir, 'tool.yaml'), 'utf8')).toContain('demo 的说明');
    expect(await update(['keep.txt/file'])).toMatchObject({ ok: true });
    for (const file of files) expect(readFileSync(join(dir, file), 'utf8')).toBe('keep');
  });

  it('removeFiles 里是链接的删链接本身：指到读不得的文件、目录、不在了的都删得掉，经链接到的上级里的也是', async () => {
    const { call, sessions, roots } = await start({ seed: at => void writeTool(at.global, 'demo', echo('demo')) });
    const at = join(roots.global, 'demo');
    const secret = join(dir(join(dirs.user, '.ssh')), 'zz');
    writeFileSync(secret, '不动');
    const assets = dir(join(dirs.data, 'self', 'assets'));
    symlinkSync(assets, join(at, 'assets'));
    for (const folder of [at, assets]) {
      symlinkSync(secret, join(folder, 'file'));
      symlinkSync(dir(join(dirs.base, 'elsewhere')), join(folder, 'dir'));
      symlinkSync(join(dirs.base, 'none'), join(folder, 'broken'));
    }
    const names = ['file', 'dir', 'broken'];
    const removeFiles = [...names, ...names.map(name => `assets/${name}`)];
    expect(await call('custom_tool_update', { name: 'demo', removeFiles }, sessions.plain)).toMatchObject({ ok: true });
    expect([readdirSync(at).sort(), readdirSync(assets)]).toEqual([['assets', 'tool.yaml'], []]);
    expect([readFileSync(secret, 'utf-8'), existsSync(join(dirs.base, 'elsewhere'))]).toEqual(['不动', true]);
  });

  it('监听尚未通知时，新建、修改、提升和删除后下一回合都能看到最新登记', async () => {
    watching.on = true;
    const { call, sessions, specs, placeOf } = await start();
    const run = (name: string, args: object) => call(`custom_tool_${name}`, { name: 'demo', ...args }, sessions.p);
    const project = `demo\u0000${placeOf(sessions.p)}`;
    expect(await run('create', echo('demo'))).toMatchObject({ ok: true });
    expect(specs.get(project)?.definition.function.description).toBe('demo 的说明');
    expect(await run('update', { description: '新说明' })).toMatchObject({ ok: true });
    expect(specs.get(project)?.definition.function.description).toBe('新说明');
    expect(await run('promote', {})).toMatchObject({ ok: true });
    expect(specs.has(project)).toBe(false);
    expect(specs.has('demo\u0000')).toBe(true);
    expect(await run('delete', {})).toMatchObject({ ok: true });
    expect(specs.has('demo\u0000')).toBe(false);
  });
  it('别名只在本会话看得见的登记中查找', async () => {
    const { call, sessions, placeOf, cards } = await start({
      seed: at => void writeTool(at.p, 'local', echo('local')),
    });
    const name = hashedName('local', `${PLUGIN}\u0000${placeOf(sessions.p)}`);
    expect(await call('custom_tool_show', { name }, sessions.q)).toEqual({ error: '工具不存在' });
    expect(cards).toHaveLength(0);
    expect(await call('custom_tool_show', { name }, sessions.p)).toMatchObject({ name: 'local' });
  });

  it.each([
    'update',
    'delete',
    'promote',
  ])('%s 等待审批时管理页能先删除，批准后报工具已不在且不重建目录', async action => {
    const { call, sessions, specs, placeOf, roots } = await start({
      seed: at => void writeTool(at.p, 'demo', echo('demo')),
    });
    const key = `demo\u0000${placeOf(sessions.p)}`;
    const folder = specs.get(key)?.folder;
    if (!folder) throw new Error('未登记工具目录');
    const result = await call(`custom_tool_${action}`, { name: 'demo', description: '新说明' }, sessions.p, undefined, {
      approveFor: async () => {
        await within(folder.remove(), 1000);
        expect(specs.has(key)).toBe(false);
        expect(existsSync(folder.dir)).toBe(false);
        return { ok: true };
      },
    });
    expect(result.error).toContain('工具已不在');
    expect(existsSync(folder.dir)).toBe(false);
    expect(existsSync(join(roots.global, 'demo'))).toBe(false);
  });

  it.each(['create', 'promote'])('%s 在审批期间被占名时不覆盖、不挪动工具', async action => {
    const { call, sessions, roots } = await start({
      seed: at => {
        if (action === 'promote') writeTool(at.p, 'demo', echo('demo'));
      },
    });
    const other = action === 'create' ? sessions.p : sessions.q;
    const result = await call(`custom_tool_${action}`, echo('demo'), sessions.p, undefined, {
      approveFor: async () => {
        const created = await within(call('custom_tool_create', echo('demo', { description: '占名' }), other), 1000);
        expect(created.ok).toBe(true);
        return { ok: true };
      },
    });
    expect(result.error).toContain('已有同名的工具 demo');
    const path = join(roots.p, '.aalis/tools/demo/tool.yaml');
    expect(readFileSync(path, 'utf8')).toContain(action === 'create' ? '占名' : 'demo 的说明');
    expect(existsSync(join(roots.global, 'demo'))).toBe(false);
  });

  it.each([
    '写附件',
    '删附件',
    '删除',
    '提升',
    '管理页删除',
    '管理页提升',
  ])('%s 前目录中的工具被替换时，不动另一份工具和附件', async action => {
    const { call, sessions, specs, placeOf, roots } = await start({
      seed: at => void writeTool(at.p, 'demo', echo('demo'), { data: 'keep' }),
    });
    const folder = specs.get(`demo\u0000${placeOf(sessions.p)}`)!.folder!;
    const replace = () => writeTool(join(roots.p, '.aalis/tools'), 'demo', echo('other'));
    if (action.startsWith('管理页')) {
      replace();
      await expect(action === '管理页删除' ? folder.remove() : folder.promote!()).rejects.toThrow('工具定义已变化');
    } else {
      const tool = action === '删除' ? 'delete' : action === '提升' ? 'promote' : 'update';
      const args = {
        name: 'demo',
        ...(action === '写附件' && { files: [{ relPath: 'data', content: 'changed' }] }),
        ...(action === '删附件' && { removeFiles: ['data'] }),
      };
      const result = await call(`custom_tool_${tool}`, args, sessions.p, undefined, {
        approveFor: async () => {
          replace();
          return { ok: true };
        },
      });
      expect(result.error).toContain('工具定义已变化');
    }
    expect(readFileSync(join(folder.dir, 'data'), 'utf8')).toBe('keep');
    expect(readFileSync(join(folder.dir, 'tool.yaml'), 'utf8')).toContain('name: other');
    expect(existsSync(join(roots.global, 'demo'))).toBe(false);
  });

  it('五个工具在「工具编写」组，看的声明碰本机的读、其余碰本机的写，只限 owner、不确认', async () => {
    const { specs } = await start();
    for (const name of AUTHORING) {
      const spec = specs.get(`${name}\u0000`);
      expect(spec?.groups, name).toEqual(['tool-authoring']);
      expect(spec?.touches, name).toEqual([name === 'custom_tool_show' ? 'local:read' : 'local:write']);
      expect(spec?.policy, name).toEqual({ level: 'owner', confirm: false });
    }
  });

  it.each(['调用前', '等待时'])('全局新建等%s登记的项目读完后拒绝同名工具', async when => {
    const { lateProject, call, sessions, roots } = await start();
    const approveFor = lateProject('shared', 'folder', when === '调用前');
    const result = await call('custom_tool_create', echo('shared'), sessions.plain, undefined, { approveFor });
    expect(result.error).toContain('已有同名的工具 shared');
    expect(approveFor).toHaveBeenCalledTimes(when === '调用前' ? 0 : 1);
    expect(existsSync(join(roots.global, 'shared'))).toBe(false);
  });

  it('回合开始后登记的项目里新建工具，文件落在该项目目录', async () => {
    const { sm, call, roots } = await start();
    const root = dir(join(dirs.base, 'late'));
    const session = await projectSession(sm, root);
    expect((await call('custom_tool_create', echo('late'), session)).ok).toBe(true);
    expect(existsSync(join(root, '.aalis/tools/late/tool.yaml'))).toBe(true);
    expect(existsSync(join(roots.global, 'late'))).toBe(false);
  });

  it('新建：项目的会话里落这个项目的 .aalis/tools，别的落全局；每个文件各交一项写（改要批）；下一回合登记上', async () => {
    const { call, sessions, roots, cards, asksOf, specs, placeOf } = await start();
    expect(existsSync(roots.global)).toBe(true);
    const created = await call(
      'custom_tool_create',
      { name: 'zz_new', description: '新的', command: 'sh run.sh', files: [{ relPath: 'run.sh', content: 'echo hi' }] },
      sessions.p,
    );
    expect(created).toMatchObject({ ok: true });
    expect(created.message).toContain('下一回合生效');
    const at = join(realpathSync(roots.p), '.aalis', 'tools', 'zz_new');
    expect(asksOf(cards.at(-1))).toEqual([guarded(join(at, 'tool.yaml')), guarded(join(at, 'run.sh'))]);
    expect(readFileSync(join(at, 'run.sh'), 'utf-8')).toBe('echo hi');
    expect(specs.get(`zz_new\u0000${placeOf(sessions.p)}`)?.definition.function.description).toBe('新的');
    expect(await call('custom_tool_create', echo('zz_g'), sessions.plain)).toMatchObject({ ok: true });
    expect(specs.has('zz_g\u0000')).toBe(true);
  });

  it('tool.yaml 太长的不解析：盘上的不登记，新建的报错不写；附件照旧只看单个文件的上限', async () => {
    const keys = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`k${i}`, { type: 'string' }]));
    const long = { parameters: { type: 'object', properties: keys } };
    const { call, sessions, roots, notices, specs } = await start({
      seed: at => writeTool(at.global, 'zz_long', echo('zz_long', long)),
    });
    const reason = '超过上限 8192';
    expect(specs.has('zz_long\u0000')).toBe(false);
    expect(notices()).toMatchObject([{ detail: expect.stringContaining(reason) }]);
    expect((await call('custom_tool_create', echo('zz_new', long), sessions.plain)).error).toContain(reason);
    expect(existsSync(join(roots.global, 'zz_new'))).toBe(false);
    const files = [{ relPath: 'data.txt', content: 'x'.repeat(10_000) }];
    expect(await call('custom_tool_create', { ...echo('zz_big'), files }, sessions.plain)).toMatchObject({ ok: true });
  });

  it('新建的校验：不合法的定义与超过上限的文件报错不写', async () => {
    const { call, sessions, roots } = await start({ config: { maxFileBytes: 300 } });
    const bad = await call(
      'custom_tool_create',
      echo('zz_bad', { parameters: { type: 'object', properties: { 'a-b': {} } } }),
      sessions.plain,
    );
    expect(bad.error).toContain('a-b');
    const big = await call(
      'custom_tool_create',
      { ...echo('zz_big'), files: [{ relPath: 'data.txt', content: 'x'.repeat(400) }] },
      sessions.plain,
    );
    expect(big.error).toContain('超出大小上限');
    const bigYaml = await call(
      'custom_tool_create',
      echo('zz_bigyaml', { description: 'x'.repeat(400) }),
      sessions.plain,
    );
    expect(bigYaml.error).toContain('超出大小上限');
    // 大小写不敏感的文件系统上 Tool.yaml 就是 tool.yaml
    const sneaky = await call(
      'custom_tool_create',
      { ...echo('zz_sneaky'), files: [{ relPath: 'Tool.yaml', content: 'name: x' }] },
      sessions.plain,
    );
    expect(sneaky.error).toContain('tool.yaml');
    for (const name of ['zz_bad', 'zz_big', 'zz_bigyaml', 'zz_sneaky']) {
      expect(existsSync(join(roots.global, name)), name).toBe(false);
    }
  });

  it('Windows 上命令里直接展开参数的（%ARG_x%，参数里的引号与 & 会被 cmd 当成命令）：不登记，写明由脚本自己读', async () => {
    const { call, sessions, roots } = await start();
    const parameters = { type: 'object', properties: { text: { type: 'string' } } };
    const create = (name: string, command: string) =>
      onPlatform('win32', () => call('custom_tool_create', echo(name, { command, parameters }), sessions.plain));
    for (const command of ['python say.py "%ARG_text%"', 'echo %arg_text:~0,3%'])
      expect((await create('zz_expand', command)).error).toContain('环境变量 ARG_');
    expect(existsSync(join(roots.global, 'zz_expand'))).toBe(false);
    expect((await create('zz_script', 'python "%TOOL_DIR%\\say.py"')).error).toBeUndefined();
    const elsewhere = await call('custom_tool_create', echo('zz_text', { command: 'echo %ARG_text%' }), sessions.plain);
    expect(elsewhere.error).toBeUndefined();
  });

  it('新建不覆盖已有的 tool.yaml：没登记上的（不合法的）同名文件夹也报错', async () => {
    const { call, sessions, roots } = await start({
      seed: at => void writeTool(at.global, 'zz_broken', echo('zz_broken', { command: '' })),
    });
    const before = readFileSync(join(roots.global, 'zz_broken', 'tool.yaml'), 'utf-8');
    expect((await call('custom_tool_create', echo('zz_broken'), sessions.plain)).error).toBeDefined();
    expect(readFileSync(join(roots.global, 'zz_broken', 'tool.yaml'), 'utf-8')).toBe(before);
  });

  it('撞名：插件的、全局的、同一项目的报错不写；别的项目的不算；落全局时任何项目的都算', async () => {
    const { call, sessions, roots, cards, placeOf } = await start({
      seed: at => {
        writeTool(at.global, 'zz_g', echo('zz_g'));
        writeTool(at.p, 'zz_p', echo('zz_p'));
        writeTool(at.q, 'zz_q', echo('zz_q'));
      },
    });
    for (const name of ['zz_plugin_tool', 'zz_g', 'zz_p']) {
      const { error } = await call('custom_tool_create', echo(name), sessions.p);
      expect(error).toContain(`已有同名的工具 ${name}`);
      if (name === 'zz_p') expect(error).toContain(`只在 ${placeOf(sessions.p)}`);
      else expect(error).not.toContain('只在');
    }
    expect(cards).toHaveLength(0);
    expect(await call('custom_tool_create', echo('zz_q'), sessions.p)).toMatchObject({ ok: true });
    for (const name of ['zz_p', 'zz_q']) {
      expect((await call('custom_tool_create', echo(name), sessions.plain)).error, name).toContain(name);
      expect(existsSync(join(roots.global, name))).toBe(false);
    }
  });

  it('改、删、查看只认自己的：插件的回只读，不存在的回不存在；按 alias 也找得到', async () => {
    const { call, sessions, roots, specs, cards, asksOf } = await start({
      seed: at => {
        writeTool(at.global, 'zz_shared', echo('zz_shared'), { 'old.txt': '旧的' });
        writeTool(at.global, 'zz_g', echo('zz_g'));
      },
    });
    for (const [tool, args] of [
      ['custom_tool_update', { name: 'zz_plugin_tool', command: 'x' }],
      ['custom_tool_delete', { name: 'zz_plugin_tool' }],
      ['custom_tool_show', { name: 'zz_plugin_tool' }],
      ['custom_tool_promote', { name: 'zz_plugin_tool' }],
    ] as const) {
      const out = await call(tool, args, sessions.plain);
      expect(out.error, tool).toContain('只读');
      expect(out.error, tool).toContain('zz-tools');
    }
    for (const name of ['zz_none', 'custom_tool_delete']) {
      expect(await call('custom_tool_delete', { name }, sessions.plain)).toEqual({ error: '工具不存在' });
    }

    const alias = hashedName('zz_shared', PLUGIN);
    const updated = await call(
      'custom_tool_update',
      {
        name: alias,
        description: '改过的',
        files: [{ relPath: 'new.txt', content: '新的' }],
        removeFiles: ['old.txt', 'none.txt'],
      },
      sessions.plain,
    );
    expect(updated).toMatchObject({ ok: true });
    const at = join(realpathSync(roots.global), 'zz_shared');
    expect(asksOf(cards.at(-1))).toEqual([
      guarded(join(at, 'tool.yaml')),
      guarded(join(at, 'new.txt')),
      guarded(join(at, 'old.txt')),
      guarded(join(at, 'none.txt')),
    ]);
    expect(specs.get('zz_shared\u0000')?.definition.function.description).toBe('改过的');
    expect(existsSync(join(at, 'old.txt'))).toBe(false);
    expect(readFileSync(join(at, 'new.txt'), 'utf-8')).toBe('新的');
    // 只改文件的不碰 tool.yaml
    await call(
      'custom_tool_update',
      { name: alias, files: [{ relPath: 'more.txt', content: '再加' }] },
      sessions.plain,
    );
    expect(asksOf(cards.at(-1))).toEqual([guarded(join(at, 'more.txt'))]);
    // 按原名找时自己的优先：插件的那条露出原名，按原名看的仍是用户工具
    expect(await call('custom_tool_show', { name: 'zz_shared' }, sessions.plain)).toMatchObject({ path: at });

    const shown = await call('custom_tool_show', { name: 'zz_g' }, sessions.plain);
    const g = join(realpathSync(roots.global), 'zz_g');
    expect(shown).toMatchObject({ name: 'zz_g', path: g, files: ['tool.yaml'] });
    expect(shown.yaml).toContain('command: echo hi');
    expect(cards.at(-1)?.map(each => each.ok)).toEqual([true]);

    expect(await call('custom_tool_delete', { name: 'zz_g' }, sessions.plain)).toMatchObject({ ok: true });
    expect(asksOf(cards.at(-1))).toEqual([guarded(g)]);
    expect(existsSync(g)).toBe(false);
    expect(specs.has('zz_g\u0000')).toBe(false);
  });

  it('提升：项目的挪到全局，判定交源与目标两项整个换掉；全局或任何项目已有同名的报错；已在全局的报错', async () => {
    const { call, sessions, roots, cards, asksOf, specs, placeOf } = await start({
      seed: at => {
        writeTool(at.global, 'zz_g', echo('zz_g'));
        writeTool(at.p, 'zz_up', echo('zz_up'));
        writeTool(at.p, 'zz_g', echo('zz_g'));
        writeTool(at.p, 'zz_both', echo('zz_both'));
        writeTool(at.q, 'zz_both', echo('zz_both'));
      },
    });
    const from = join(realpathSync(roots.p), '.aalis', 'tools', 'zz_up');
    const to = join(realpathSync(roots.global), 'zz_up');
    expect(await call('custom_tool_promote', { name: 'zz_up' }, sessions.p)).toMatchObject({ ok: true });
    expect(asksOf(cards.at(-1))).toEqual([guarded(from), guarded(to)]);
    expect(existsSync(join(to, 'tool.yaml'))).toBe(true);
    expect(existsSync(from)).toBe(false);
    expect(specs.has('zz_up\u0000')).toBe(true);
    expect(specs.has(`zz_up\u0000${placeOf(sessions.p)}`)).toBe(false);

    cards.length = 0;
    const alias = hashedName('zz_g', `${PLUGIN}\u0000${placeOf(sessions.p)}`);
    expect((await call('custom_tool_promote', { name: alias }, sessions.p)).error).toContain('zz_g');
    expect((await call('custom_tool_promote', { name: 'zz_both' }, sessions.p)).error).toContain('zz_both');
    expect((await call('custom_tool_promote', { name: 'zz_g' }, sessions.plain)).error).toContain('已经在全局');
    expect((await call('custom_tool_promote', { name: 'zz_up' }, sessions.p)).error).toContain('已经在全局');
    expect(cards).toHaveLength(0);
  });

  it('激活与每回合比对不在项目里建 .aalis', async () => {
    const { roots, sessions, turn: again } = await start();
    await again(sessions.p);
    expect(existsSync(join(roots.p, '.aalis'))).toBe(false);
    expect(existsSync(join(roots.q, '.aalis'))).toBe(false);
  });
});
