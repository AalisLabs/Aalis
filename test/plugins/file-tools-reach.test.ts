import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromptContribution } from '../../packages/api-agent/src/index.js';
import type { Judgment } from '../../packages/api-authority/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { sandbox } from '../../packages/api-sandbox/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import { guardField, protectedNote } from '../../packages/plugin-reach/src/guards.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import {
  dir,
  OWNER_QQ,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  sessionTmpIn,
  startReach,
} from '../fixtures/reach-host.js';
import { openRoom } from '../fixtures/rooms.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 文件工具、cd、cwd 与 exec 用本机的真实路径：相对路径接在会话的当前目录后（没有时是场所的主目录），一次调用要碰的全部目标
// 一起交判定（移动的两端一张卡），过了经存储的本机文件视图读写，回的是真实路径。cd 按读那个目录判、写会话的当前目录，exec 在
// 当前目录里跑。下载同样按写判、存到真实路径。聊天窗口的文件夹第一次要用时才建。触及插件经提示词给模型档位、主目录、附加目录与当前目录。
// 起真的触及插件、本地存储、本地进程与会话管理，数据目录、安装集与操作系统用户的主目录都在一个临时目录里；工具的处理函数直接调，
// 取用判定由用例给（记下每次交来的判定）。
// ════════════════════════════════════════════════════════════

/** 读原文之前、之后另做的一步 */
const reading = vi.hoisted(() => ({ before: () => {}, after: () => {} }));
vi.mock('../../packages/api-storage/src/index.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../packages/api-storage/src/index.js')>();
  const readLocalFileWithin: typeof actual.readLocalFileWithin = async (...args) => {
    reading.before();
    return actual.readLocalFileWithin(...args).finally(() => reading.after());
  };
  return { ...actual, readLocalFileWithin };
});

const REACH = reachPlugin.name;
const OWNER_IM = { platform: 'onebot', userId: OWNER_QQ };

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];

beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});

afterEach(async () => {
  Object.assign(reading, { before: () => {}, after: () => {} });
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

type Spec = Omit<RegisteredTool, 'pluginName'>;

/**
 * 起触及与系统工具插件（工具表是记下登记的替身）；登记一个项目工作区并在里面建一个 owner 的会话，项目外另有一个目录
 */
async function start() {
  const { app, host, paths } = await startReach(dirs);
  apps.push(app);
  const registered = new Map<string, Spec>();
  host.provide.use(tools, {
    register: (tool: Spec) => {
      registered.set(tool.definition.function.name, tool);
      return () => registered.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
  } as never);
  // 下载的用例连本机的测试服务器
  await registerNetwork(app, { policy: { blockPrivate: false } });
  await app.plugins.register(toolSystemPlugin, {});
  await pluginsSettled(app);
  const bound = app.bind({ provide, sessionSettings, contributions });
  const sm = host.sessionManager.use;
  const project = dir(join(dirs.base, 'proj'));
  const outside = dir(join(dirs.base, 'outside'));
  const session = await projectSession(sm, project);
  /** 改一个会话的档位（它自己那一层） */
  const tier = (value: string, sessionId = session) =>
    bound.sessionSettings.use.update({ sessionId }, { plugin: REACH, key: 'tier', value });
  /** 每次取用判定交来的判定；grant 为真时都准，否则有要问的就不准 */
  const cards: Judgment[][] = [];
  let grant = false;
  const call = async (
    name: string,
    args: Record<string, unknown>,
    turn = ownerTurn(session),
  ): Promise<Record<string, unknown>> => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`没有登记 ${name}`);
    const out = await tool.handler(args, {
      ...turn,
      approveFor: async judgments => {
        cards.push([...judgments]);
        const asked = judgments.find(each => each.ok && each.ask !== undefined);
        return grant || !asked ? { ok: true } : { ok: false, reason: '没批' };
      },
    });
    return JSON.parse(out as string);
  };
  /** 每张卡上要问的项 */
  const asks = () =>
    cards.map(card => card.flatMap(each => (each.ok && each.ask !== undefined ? [String(each.ask)] : [])));
  return {
    app,
    host,
    paths,
    sm,
    bound,
    registered,
    project,
    outside,
    session,
    tier,
    cards,
    asks,
    call,
    grantAll: () => {
      grant = true;
    },
  };
}

describe('相对路径、真实路径与声明', () => {
  it('相对路径接在场所的主目录后，回的是真实路径；读回同一份', async () => {
    const { project, call } = await start();
    const written = await call('file_write', { path: 'notes/a.md', content: 'hello' });
    expect(written).toMatchObject({ path: join(project, 'notes', 'a.md') });
    expect(readFileSync(join(project, 'notes', 'a.md'), 'utf-8')).toBe('hello');
    expect(await call('file_read', { path: join(project, 'notes', 'a.md') })).toMatchObject({
      path: join(project, 'notes', 'a.md'),
      content: '1\thello',
    });
  });

  it('经链接给的路径：目录搜索与目录树按真实目录算相对路径，结果里的路径都是真实路径', async () => {
    const { project, call } = await start();
    writeFileSync(join(dir(join(project, 'src')), 'a.ts'), 'needle');
    writeFileSync(join(project, 'b.md'), 'b');
    const link = join(dirs.base, 'link');
    symlinkSync(project, link);
    for (const root of [project, link]) {
      const found = await call('file_search', { path: root, pattern: 'needle', include: ['src/*.ts'] });
      expect(found, root).toMatchObject({
        path: project,
        matchCount: 1,
        matches: [{ path: join(project, 'src', 'a.ts') }],
      });
      const tree = await call('file_tree', { path: root, exclude: ['src/**'] });
      expect(tree, root).toMatchObject({ path: project });
      expect(String(tree.tree), root).not.toContain('a.ts');
      expect(await call('file_list', { path: root }), root).toMatchObject({ path: project });
    }
    expect(await call('file_move', { from: join(link, 'b.md'), to: join(link, 'c.md') })).toMatchObject({
      from: join(project, 'b.md'),
      to: join(project, 'c.md'),
    });
    expect(await call('file_delete', { path: join(link, 'c.md') })).toMatchObject({ path: join(project, 'c.md') });
    expect(await call('cd', { target: link })).toMatchObject({ cwd: project });
    expect(await call('cwd', {})).toMatchObject({ cwd: project });
  });

  it('目录树按真实路径去重：指回上层的链接列出来，不往下展开，同一个目录只列一次', async () => {
    const { project, call } = await start();
    const d = dir(join(project, 'd'));
    for (const n of [1, 2, 3, 4]) symlinkSync('..', join(d, `up${n}`));
    const tree = await call('file_tree', { path: project, maxDepth: 9 });
    expect(String(tree.tree).split('\n')).toEqual([
      'proj',
      '└── d/',
      '    ├── up1/',
      '    ├── up2/',
      '    ├── up3/',
      '    └── up4/',
    ]);
  });

  it('文件工具都声明碰的范围（touches），都不声明确认；参数说明里没有存储地址', async () => {
    const { registered } = await start();
    const names = [
      'file_read',
      'file_write',
      'file_move',
      'file_mkdir',
      'file_edit',
      'file_append',
      'file_delete',
      'file_list',
      'file_info',
      'file_search',
      'file_tree',
      'cd',
    ];
    for (const name of names) {
      const tool = registered.get(name);
      expect(tool?.touches, name).toBeDefined();
      expect(tool?.policy?.confirm, name).toBe(false);
      expect(JSON.stringify(tool?.definition), name).not.toMatch(/storage URI|workspace:\//);
    }
  });
});

describe('一次调用的全部目标一起交判定', () => {
  it('准了写的，动手之前逐个告诉沙箱（移动的两端都是），写完再说一声，没写成的也说，移成了的移到的那一端先说、说从哪里移来；没准的与只读的不告诉；不收的沙箱照常写', async () => {
    const { bound, project, call, grantAll } = await start();
    const told: Array<[path: string, there: boolean]> = [];
    const wrote: Array<[path: string, there: boolean, from?: string]> = [];
    const status = { available: true } as const;
    const spawn = () => Promise.reject(new Error('用例里不起命令'));
    const withdraw = bound.provide.use(sandbox, {
      status,
      spawn,
      expectWrite: path => {
        told.push([path, existsSync(path)]);
        return from => wrote.push([path, existsSync(path), from]);
      },
    });
    const [envrc, moved] = [join(project, '.envrc'), join(project, 'a.txt')];
    await call('file_write', { path: envrc, content: 'x' });
    expect([existsSync(envrc), told]).toEqual([false, []]);
    grantAll();
    await call('file_write', { path: envrc, content: 'x' });
    expect([told, wrote]).toEqual([[[envrc, false]], [[envrc, true, undefined]]]);
    told.length = 0;
    wrote.length = 0;
    await call('file_read', { path: envrc });
    expect(told).toEqual([]);
    await call('file_move', { from: envrc, to: moved });
    expect(told).toEqual(
      expect.arrayContaining([
        [envrc, true],
        [moved, false],
      ]),
    );
    expect(wrote).toEqual([
      [moved, true, envrc],
      [envrc, false, undefined],
    ]);
    // 目标已经在：移不过去
    await call('file_write', { path: envrc, content: 'z' });
    told.length = 0;
    wrote.length = 0;
    await call('file_move', { from: envrc, to: moved });
    expect([told.length, wrote.map(([, , from]) => from)]).toEqual([2, [undefined, undefined]]);
    withdraw();
    bound.provide.use(sandbox, { status, spawn });
    await call('file_write', { path: envrc, content: 'y' });
    expect(readFileSync(envrc, 'utf-8')).toBe('y');
  });

  it('隔离档里碰项目外：读的问读，改的问读与写，移动两端一张卡；批了就做', async () => {
    const { outside, tier, asks, cards, call, grantAll } = await start();
    await tier('isolated');
    writeFileSync(join(outside, 'f.txt'), 'x\n');
    grantAll();
    const f = join(outside, 'f.txt');
    const g = join(outside, 'g.txt');
    const sub = join(outside, 'sub');
    const read = (path: string) => `读 ${path}：不在这个会话可读的范围里`;
    const write = (path: string) => `写 ${path}：超出了可写范围`;

    expect(await call('file_read', { path: f })).toMatchObject({ content: '1\tx' });
    expect(await call('file_info', { path: f })).toMatchObject({ type: 'file' });
    expect(await call('file_list', { path: outside })).toMatchObject({ total: 1 });
    expect(await call('file_search', { path: outside, pattern: 'x' })).toMatchObject({ matchCount: 1 });
    expect(await call('file_tree', { path: outside })).toMatchObject({ summary: '0 个目录，1 个文件' });
    expect(await call('file_append', { path: f, content: 'y' })).not.toHaveProperty('error');
    expect(await call('file_edit', { path: f, oldText: 'y', newText: 'z' })).not.toHaveProperty('error');
    expect(await call('file_write', { path: g, content: 'g' })).not.toHaveProperty('error');
    expect(await call('file_mkdir', { path: sub })).not.toHaveProperty('error');
    expect(await call('file_move', { from: g, to: join(sub, 'g.txt') })).toMatchObject({ to: join(sub, 'g.txt') });
    expect(await call('file_delete', { path: sub })).not.toHaveProperty('error');
    expect(readFileSync(f, 'utf-8')).toBe('x\nz');
    expect(existsSync(sub)).toBe(false);

    expect(asks()).toEqual([
      [read(f)],
      [read(f)],
      [read(outside)],
      [read(outside)],
      [read(outside)],
      [read(f), write(f)],
      [read(f), write(f)],
      [write(g)],
      [write(sub)],
      [write(g), write(join(sub, 'g.txt'))],
      [write(sub)],
    ]);
    expect(cards.every(card => card.every(each => each.ok && !each.inRange))).toBe(true);
  });

  it('隔离档里项目内的不问，判定标为在围栏内', async () => {
    const { project, tier, cards, call } = await start();
    await tier('isolated');
    expect(await call('file_write', { path: 'a.txt', content: 'a' })).toMatchObject({ path: join(project, 'a.txt') });
    expect(cards).toEqual([[{ ok: true, inRange: true }]]);
  });

  it('要问的没批：不做，回不准的原因', async () => {
    const { outside, tier, call } = await start();
    await tier('isolated');
    expect(await call('file_write', { path: join(outside, 'g.txt'), content: 'g' })).toEqual({ error: '没批' });
    expect(existsSync(join(outside, 'g.txt'))).toBe(false);
  });

  it('在别的档位 cd 过、再改成关闭档：cwd 回错误，exec 不执行，文件工具不碰本机', async () => {
    const { project, tier, call } = await start();
    const sub = dir(join(project, 'sub'));
    await call('cd', { target: 'sub' });
    await tier('off');
    expect(String((await call('cwd', {})).error)).toContain('没有本地效果');
    const marker = join(sub, 'ran.txt');
    expect(String((await call('exec', { command: `touch ${marker}` })).error)).toContain(
      '这个会话关掉了本机的读写与执行，没有本地效果',
    );
    expect(existsSync(marker)).toBe(false);
    expect(String((await call('file_list', {})).error)).toContain('没有本地效果');
  });

  it('调用上下文不带入口平台时按 unknown 读档位，与执行器交给守卫的写法相同', async () => {
    const { bound, session, call } = await start();
    await bound.sessionSettings.use.update(
      { layer: { scope: 'platform', platform: 'unknown' } },
      { plugin: REACH, key: 'tier', value: 'off' },
    );
    const noPlatform = { ...ownerTurn(session), platform: undefined } as never;
    expect(String((await call('file_list', {}, noPlatform)).error)).toContain('没有本地效果');
    expect(await call('file_list', {})).not.toHaveProperty('error');
  });

  it('整个换掉装着只有写要批的具体位置的目录（删除、移走）要问，它在围栏里也一样', async () => {
    const { project, sm, session, call } = await start();
    // 安装集目录本身不在清单里，它下面的 node_modules 在只有写要批的路径里（本应用的程序）；当附加目录放进围栏
    await sm.setExtraRoots(sm.placeOf(session), [dirs.app]);
    expect(await call('file_delete', { path: dirs.app })).toEqual({ error: '没批' });
    // 目标在主目录里，不问
    expect(await call('file_move', { from: dirs.app, to: join(project, 'app-moved') })).toEqual({ error: '没批' });
    expect(existsSync(join(dirs.app, 'node_modules'))).toBe(true);
  });

  it('关闭档一律拒，不交判定', async () => {
    const { tier, cards, call } = await start();
    await tier('off');
    const result = await call('file_read', { path: 'a.txt' });
    expect(String(result.error)).toContain('没有本地效果');
    expect(cards).toEqual([]);
  });
});

describe('一批里同时改同一个文件：读原文、改、写回中间不夹别的改动', () => {
  it('两次编辑都落盘，两次追加都在、原文不丢', async () => {
    const { project, call } = await start();
    const path = join(project, 'a.ts');
    writeFileSync(path, 'head\nAAA\nBBB\ntail\n');
    const edited = await Promise.all([
      call('file_edit', { path, oldText: 'AAA', newText: 'A1' }),
      call('file_edit', { path, oldText: 'BBB', newText: 'B1' }),
    ]);
    expect(edited.map(result => result.error)).toEqual([undefined, undefined]);
    expect(readFileSync(path, 'utf-8')).toBe('head\nA1\nB1\ntail\n');
    await Promise.all(['x', 'y'].map(content => call('file_append', { path, content })));
    expect(['head\nA1\nB1\ntail\nxy', 'head\nA1\nB1\ntail\nyx']).toContain(readFileSync(path, 'utf-8'));
  });

  it('两次追加到同一个还没有的文件：先到的新建，后到的接在后面', async () => {
    const { project, call } = await start();
    const path = join(project, 'log');
    const added = await Promise.all(['x', 'y'].map(content => call('file_append', { path, content })));
    expect(added.map(result => result.error)).toEqual([undefined, undefined]);
    expect(['xy', 'yx']).toContain(readFileSync(path, 'utf-8'));
  });

  it('追加：没有原文的新建；读原文的那一刻它的目录被挪开、随即挪回来的，不当成没有原文，原文不丢', async () => {
    const { project, call } = await start();
    const path = join(dir(join(project, 'd')), 'a');
    expect(await call('file_append', { path, content: '头一段' })).toMatchObject({ path, size: 9 });
    const away = join(project, 'away');
    reading.before = () => renameSync(join(project, 'd'), away);
    reading.after = () => renameSync(away, join(project, 'd'));
    expect((await call('file_append', { path, content: '，加的' })).error).toEqual(expect.any(String));
    expect(readFileSync(path, 'utf-8')).toBe('头一段');
  });

  it('追加：原文读不了的，报的是读不了，原文不动', async () => {
    const { project, call } = await start();
    const path = join(project, 'a');
    writeFileSync(path, '头一段');
    reading.before = () => {
      throw new Error('zz 读不了');
    };
    expect(await call('file_append', { path, content: '，加的' })).toEqual({
      error: expect.stringContaining('zz 读不了'),
    });
    expect(readFileSync(path, 'utf-8')).toBe('头一段');
  });

  it.each<[string, [string, Record<string, unknown>][], string[]]>([
    [
      '编辑与整份重写',
      [
        ['file_edit', { path: 'a', oldText: '旧', newText: '新' }],
        ['file_write', { path: 'a', content: '整份' }],
      ],
      ['a=整份'],
    ],
    [
      '追加与移走',
      [
        ['file_append', { path: 'a', content: '，加的' }],
        ['file_move', { from: 'a', to: 'b' }],
      ],
      ['b=旧，加的', 'a=，加的 b=旧'],
    ],
    [
      '编辑与移走它的目录',
      [
        ['file_edit', { path: 'd/a', oldText: '旧', newText: '新' }],
        ['file_move', { from: 'd', to: 'e' }],
      ],
      ['e/a=新', 'e/a=旧'],
    ],
  ])('%s：做完的样子同一件接一件做', async (_name, batch, serial) => {
    const { project, call } = await start();
    const nested = 'path' in batch[0][1] && batch[0][1].path === 'd/a';
    for (let i = 0; i < 20; i++) {
      for (const name of ['a', 'b', 'd', 'e']) rmSync(join(project, name), { recursive: true, force: true });
      writeFileSync(join(nested ? dir(join(project, 'd')) : project, 'a'), '旧');
      await Promise.all(batch.map(([name, args]) => call(name, args)));
      const left = ['a', 'b', 'd/a', 'e/a'].filter(name => existsSync(join(project, name)));
      expect(serial).toContain(left.map(name => `${name}=${readFileSync(join(project, name), 'utf-8')}`).join(' '));
    }
  });
});

describe('读写都要批的不带出', () => {
  it('列目录、目录树、搜索不带出 .env（显示隐藏文件时一样）；读它要问', async () => {
    const { project, asks, call } = await start();
    writeFileSync(join(project, '.env'), 'TOKEN=zz-secret\n');
    writeFileSync(join(project, 'a.txt'), 'plain\n');

    const listed = await call('file_list', { showHidden: true });
    expect((listed.entries as Array<{ name: string }>).map(entry => entry.name)).toEqual(['a.txt']);
    expect(String((await call('file_tree', { showHidden: true })).tree)).not.toContain('.env');
    expect(await call('file_search', { path: project, pattern: 'zz-secret', exclude: [] })).toMatchObject({
      matchCount: 0,
    });
    expect(await call('file_read', { path: '.env' })).toHaveProperty('error');
    expect(asks().at(-1)?.[0]).toContain('读写都要批的位置');
  });
});

// 每一格真读写：没批的做不成，批了的做得成（目录连它下面），旁边的还在。受保护的取用户主目录下的 .ssh（写成具体位置）与项目里
// 的 .env.d（按名字匹配，在围栏里）
describe('范围外与受保护的目录：没批做不成，批了连它下面一起做', () => {
  const spots = {
    范围外的目录: () => join(dirs.base, 'outside', 'd'),
    受保护的目录: () => join(dirs.user, '.ssh'),
    项目里受保护的目录: () => join(dirs.base, 'proj', '.env.d'),
  };
  const body = (path: string) => readFileSync(path, 'utf-8');
  /** 每个工具怎么调、做成了看什么；target 下有 sub/x，内容是 old */
  const acts: Record<
    string,
    {
      effect: 'read' | 'write';
      run: [string, (target: string) => Record<string, unknown>];
      done: (out: Record<string, unknown>, target: string) => boolean;
    }
  > = {
    读文件: {
      effect: 'read',
      run: ['file_read', t => ({ path: `${t}/sub/x` })],
      done: out => out.content === '1\told',
    },
    列目录: {
      effect: 'read',
      run: ['file_list', t => ({ path: t })],
      done: out => JSON.stringify(out.entries ?? '').includes('"sub"'),
    },
    目录树: { effect: 'read', run: ['file_tree', t => ({ path: t })], done: out => String(out.tree).includes('x') },
    搜目录: {
      effect: 'read',
      run: ['file_search', t => ({ path: t, pattern: 'old' })],
      done: out => out.matchCount === 1,
    },
    写文件: {
      effect: 'write',
      run: ['file_write', t => ({ path: `${t}/sub/x`, content: 'new' })],
      done: (_, t) => body(`${t}/sub/x`) === 'new',
    },
    改文件: {
      effect: 'write',
      run: ['file_edit', t => ({ path: `${t}/sub/x`, oldText: 'old', newText: 'new' })],
      done: (_, t) => body(`${t}/sub/x`) === 'new',
    },
    建目录: {
      effect: 'write',
      run: ['file_mkdir', t => ({ path: `${t}/a/b` })],
      done: (_, t) => existsSync(`${t}/a/b`),
    },
    删目录: {
      effect: 'write',
      run: ['file_delete', t => ({ path: t, recursive: true })],
      done: (_, t) => !existsSync(t),
    },
    移目录: {
      effect: 'write',
      run: ['file_move', t => ({ from: t, to: `${t}-moved` })],
      done: (_, t) => !existsSync(t) && body(`${t}-moved/sub/x`) === 'old',
    },
  };
  const cells = ['readonly', 'isolated', 'workspace'].flatMap(tier =>
    Object.keys(acts).flatMap(act =>
      Object.keys(spots).map(spot => [tier, act, spot] as [string, string, keyof typeof spots]),
    ),
  );

  it.each(cells)('%s 档 %s：%s', async (tier, act, spot) => {
    const { tier: setTier, call, asks, grantAll } = await start();
    await setTier(tier);
    const target = spots[spot]();
    writeFileSync(join(dir(join(target, 'sub')), 'x'), 'old');
    const beside = join(target, '..', 'beside');
    writeFileSync(beside, 'old');
    const { effect, run, done } = acts[act];
    const attempt = async () => done(await call(run[0], run[1](target)), target);
    // 只读档与工作区档读整台机器，范围外的读本来就不用批
    const free = effect === 'read' && tier !== 'isolated' && spot === '范围外的目录';
    expect(await attempt(), '没批').toBe(free);
    expect(asks()[0].length > 0, '要不要问').toBe(!free);
    grantAll();
    expect(await attempt(), '批了').toBe(true);
    expect(body(beside)).toBe('old');
  });
});

// 遍历成环时目录搜索一直走下去；打开命名管道要等写入方，等不到就一直挂着，占着的线程停下也放不开
describe.skipIf(process.platform === 'win32')('指回上层的链接与命名管道', () => {
  it('目录里有指回上层、指到别处的链接：每个目录按真实路径只走一次，每个文件只扫一次', async () => {
    const { project, session, call } = await start();
    const src = dir(join(project, 'src'));
    writeFileSync(join(src, 'a.txt'), 'needle\n');
    symlinkSync(project, join(src, 'up'));
    // 按名字排在 src 之前，先经它走进 src
    symlinkSync(src, join(project, 'lib'));
    const ac = new AbortController();
    const turn = { ...ownerTurn(session), signal: ac.signal };
    try {
      const found = await within(call('file_search', { path: project, pattern: 'needle' }, turn), 5000);
      expect(found).toMatchObject({ scannedFiles: 1, matchCount: 1, matches: [{ path: join(src, 'a.txt') }] });
    } finally {
      // 走不完时停下它
      ac.abort();
    }
  });

  it('目录里有命名管道：搜索不打开它，算读不出的文件；直接读它、搜它回错误', async () => {
    const { project, call } = await start();
    writeFileSync(join(project, 'a.txt'), 'needle\n');
    const fifo = join(project, 'pipe');
    execFileSync('mkfifo', [fifo]);
    try {
      expect(await within(call('file_search', { path: project, pattern: 'needle' }), 5000)).toMatchObject({
        scannedFiles: 2,
        skippedFiles: 1,
        matchCount: 1,
      });
      expect(await within(call('file_read', { path: fifo }), 5000)).toEqual({
        error: '不是普通文件（命名管道、设备等），不读',
      });
      expect(await within(call('file_search', { path: fifo, pattern: 'x' }), 5000)).toEqual({
        error: '不是普通文件（命名管道、设备等），不读',
      });
    } finally {
      // 打开了它、等着写入方的读端：开一次写端放开它（没人等时打开报错，不管）
      try {
        closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {}
    }
  });
});

describe('cd、cwd 与 exec', () => {
  it('cd 写会话的当前目录；之后相对路径与 exec 都用它；cwd 回当前目录与主目录', async () => {
    const { project, sm, session, call, grantAll } = await start();
    // 没起沙箱插件：exec 要在沙箱外执行，批了在本机跑
    grantAll();
    const sub = dir(join(project, 'sub'));
    expect(await call('cd', { target: 'sub' })).toMatchObject({ cwd: sub });
    expect(sm.getSession(session)?.currentDir).toBe(sub);
    expect(await call('cwd', {})).toEqual({ cwd: sub, home: project });
    expect(await call('file_write', { path: 'x.txt', content: 'x' })).toMatchObject({ path: join(sub, 'x.txt') });
    expect(await call('exec', { command: 'pwd' })).toMatchObject({ exitCode: 0, stdout: `${sub}\n` });
    expect(await call('exec', { command: 'pwd', cwd: '..' })).toMatchObject({ stdout: `${project}\n` });
  });

  it('cd 到文件报错、当前目录不变；隔离档里 cd 到项目外要问', async () => {
    const { project, outside, sm, session, tier, asks, call } = await start();
    writeFileSync(join(project, 'f.txt'), '');
    expect(await call('cd', { target: 'f.txt' })).toHaveProperty('error');
    expect(sm.getSession(session)?.currentDir).toBeUndefined();
    await tier('isolated');
    expect(await call('cd', { target: outside })).toHaveProperty('error');
    expect(asks().at(-1)).toEqual([`读 ${outside}：不在这个会话可读的范围里`]);
  });
});

describe('下载', () => {
  let server: Server;
  let base: string;
  let requested = 0;
  beforeAll(async () => {
    server = createServer((_req, res) => {
      requested++;
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end('zz-body');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('存到相对当前目录的路径，按写判、回真实路径；工作区档存到围栏外要问，没批不写、也不下；关闭档拒', async () => {
    const { project, outside, call, asks, tier } = await start();
    requested = 0;
    expect(await call('http_download', { url: `${base}/f`, savePath: 'dl/a.bin' })).toMatchObject({
      path: join(project, 'dl', 'a.bin'),
      size: 7,
    });
    expect(readFileSync(join(project, 'dl', 'a.bin'), 'utf-8')).toBe('zz-body');
    expect(await call('http_download', { url: `${base}/f`, savePath: join(outside, 'b.bin') })).toMatchObject({
      error: expect.stringContaining('没批'),
    });
    expect(asks().at(-1)).toHaveLength(1);
    expect(existsSync(join(outside, 'b.bin'))).toBe(false);
    expect(requested, '判定没过就不下').toBe(1);
    await tier('off');
    expect(await call('http_download', { url: `${base}/f`, savePath: 'dl/c.bin' })).toHaveProperty('error');
    expect(existsSync(join(project, 'dl', 'c.bin'))).toBe(false);
  });

  it('另按联网判：档位不许可联网的（隔离档）要问，没批不下；存在围栏里的那一项照常在范围内', async () => {
    const { call, asks, tier } = await start();
    requested = 0;
    await tier('isolated');
    const result = await call('http_download', { url: `${base}/f`, savePath: 'dl/d.bin' });
    expect(result).toMatchObject({ error: expect.stringContaining('没批') });
    expect(asks().at(-1)).toEqual(['联网：这个会话默认不联网']);
    expect(requested, '判定没过就不下').toBe(0);
  });
});

describe('读环境变量', () => {
  it('env_get 声明碰本机的读、只限 owner、不确认；读之前交判定：工作区档要问，没批不读，批了照读；全机档不问；关闭档拒', async () => {
    const { registered, call, asks, tier, grantAll } = await start();
    const tool = registered.get('env_get');
    expect(tool?.touches).toEqual(['local:read']);
    expect(tool?.policy).toEqual({ level: 'owner', confirm: false });
    process.env.ZZ_ENV_PROBE = 'probe';
    try {
      expect(await call('env_get', { names: ['ZZ_ENV_PROBE'] })).toEqual({ error: '没批' });
      expect(asks().at(-1)).toEqual([expect.stringMatching(/^读环境变量：读写都要批的位置/)]);
      grantAll();
      expect(await call('env_get', { names: ['ZZ_ENV_PROBE'] })).toEqual({ variables: { ZZ_ENV_PROBE: 'probe' } });
      await tier('full');
      const before = asks().length;
      expect(await call('env_get', { names: ['ZZ_ENV_PROBE'] })).toEqual({ variables: { ZZ_ENV_PROBE: 'probe' } });
      expect(asks().slice(before)).toEqual([[]]);
      await tier('off');
      expect((await call('env_get', { names: ['ZZ_ENV_PROBE'] })).error).toMatch(/没有本地效果/);
    } finally {
      delete process.env.ZZ_ENV_PROBE;
    }
  });
});

describe('聊天窗口的文件夹', () => {
  it('第一次要用时才建', async () => {
    const { host, sm, call } = await start();
    const room = await openRoom(sm, 'onebot:10000:group:20001');
    const home = host.reach.use.homeOf(sm.placeOf(room));
    expect(existsSync(home)).toBe(false);
    const turn = { sessionId: room, ...OWNER_IM, people: [OWNER_IM], inbound: {} };
    expect(await call('file_list', {}, turn)).toMatchObject({ path: home, total: 0 });
    expect(existsSync(home)).toBe(true);
  });

  it('建不出来时（一段超过文件名的上限）报错', async () => {
    const { host, sm, call } = await start();
    const room = await openRoom(sm, `onebot:10000:group:${'9'.repeat(300)}`);
    const home = host.reach.use.homeOf(sm.placeOf(room));
    const turn = { sessionId: room, ...OWNER_IM, people: [OWNER_IM], inbound: {} };
    expect(await call('file_write', { path: 'a.txt', content: 'a' }, turn)).toHaveProperty('error');
    expect(existsSync(home)).toBe(false);
  });
});

describe('给模型的环境说明', () => {
  /**
   * 命令在沙箱里跑的档位在档位之后写的受保护的路径（两项配置取默认）与碰到时怎么申请；按配置写的内容见 reach-guards 的用例
   */
  const PROTECTED = toSource(
    protectedNote(
      {
        guardReadWrite: guardField('guardReadWrite', process.platform).default,
        guardWrite: guardField('guardWrite', process.platform).default,
      },
      process.platform,
    ),
  );

  /** 触及插件交给提示词的一块（按贡献的 id 找）：交回它的槽与按这个会话建出的内容 */
  async function contributed(started: Awaited<ReturnType<typeof start>>, id: string, sessionId?: string) {
    const entry = started.bound.contributions.use
      .collect('agent:prompt')
      .find(each => each.key.startsWith(`${REACH}`) && each.key.endsWith(`/${id}`));
    const spec = entry?.spec as PromptContribution | undefined;
    return {
      anchor: spec?.anchor,
      text: await spec?.build({
        sessionId,
        platform: 'webui',
        inputs: [],
        dryRun: false,
        tools: new Set(),
        messages: [],
      }),
    };
  }
  const environment = async (started: Awaited<ReturnType<typeof start>>, sessionId: string) =>
    (await contributed(started, 'environment', sessionId)).text;
  const currentDir = async (started: Awaited<ReturnType<typeof start>>, sessionId: string) =>
    (await contributed(started, 'current-dir', sessionId)).text;

  it('没有会话的提示词不给环境说明与当前目录', async () => {
    const started = await start();
    expect((await contributed(started, 'environment')).text).toBeNull();
    expect((await contributed(started, 'current-dir')).text).toBeNull();
  });

  it('环境说明放在历史之前，当前目录随 cd 变、单独一块放在历史之后（一 cd 历史之前的部分就对不上服务商的前缀缓存）', async () => {
    const started = await start();
    expect((await contributed(started, 'environment', started.session)).anchor).toBe('context');
    expect((await contributed(started, 'current-dir', started.session)).anchor).toBe('turn-context');
  });

  it('档位、受保护的路径、没有可用的沙箱（没起沙箱插件）、主目录、附加目录与本会话临时区各一行，当前目录另一块；关闭档只有档位、没有当前目录', async () => {
    const started = await start();
    const { project, sm, session, call, tier } = started;
    const notes = dir(join(dirs.base, 'notes'));
    await sm.setExtraRoots(sm.placeOf(session), [notes]);
    const sub = dir(join(project, 'sub'));
    await call('cd', { target: 'sub' });
    expect(await environment(started, session)).toBe(
      [
        '档位：工作区——命令在沙箱里跑，默认联网；能读整台机器（受保护的除外）；会话的目录里不问就能写，别处要问',
        PROTECTED,
        '没有可用的沙箱（没有插件提供沙箱：装上并启用提供沙箱的插件）：每条命令都要批准，批了在本机直接执行',
        `主目录：${project}`,
        `附加目录：${notes}`,
        `临时区：${sessionTmpIn(dirs.data, session)}（一次性的文件放这里，会话删了随之删）`,
      ].join('\n'),
    );
    expect(await currentDir(started, session)).toBe(`当前目录：${sub}`);
    await tier('off');
    expect(await environment(started, session)).toBe('档位：关闭——不读写本机的文件，不跑命令');
    expect(await currentDir(started, session)).toBeNull();
  });

  it('命令在沙箱里跑的三档在档位之后一行写出受保护的几类与碰到时怎么申请；关闭档与全机档不写', async () => {
    const started = await start();
    for (const value of ['readonly', 'isolated', 'workspace']) {
      await started.tier(value);
      expect(String(await environment(started, started.session)).split('\n')[1]).toBe(PROTECTED);
    }
    for (const value of ['off', 'full']) {
      await started.tier(value);
      expect(await environment(started, started.session)).not.toContain(PROTECTED);
    }
  });

  it('隔离档那一行写明默认不联网', async () => {
    const started = await start();
    await started.tier('isolated');
    const [head] = String(await environment(started, started.session)).split('\n');
    expect(head).toMatch(/^档位：隔离——命令在沙箱里跑，默认不联网；/);
  });

  it('没有附加目录时不写那一行，当前目录没设过时是主目录', async () => {
    const started = await start();
    const { project, session } = started;
    expect(await environment(started, session)).toBe(
      [
        '档位：工作区——命令在沙箱里跑，默认联网；能读整台机器（受保护的除外）；会话的目录里不问就能写，别处要问',
        PROTECTED,
        '没有可用的沙箱（没有插件提供沙箱：装上并启用提供沙箱的插件）：每条命令都要批准，批了在本机直接执行',
        `主目录：${project}`,
        `临时区：${sessionTmpIn(dirs.data, session)}（一次性的文件放这里，会话删了随之删）`,
      ].join('\n'),
    );
    expect(await currentDir(started, session)).toBe(`当前目录：${project}`);
  });
});
