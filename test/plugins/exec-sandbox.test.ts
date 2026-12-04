import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Judgment } from '../../packages/api-authority/src/index.js';
import { type ReachService, reach } from '../../packages/api-reach/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type RegisteredTool, type SandboxEscape, tools } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin } from '../../packages/core/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import sandboxOsPlugin from '../../packages/plugin-sandbox-os/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import {
  dir,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  sessionTmpIn,
  startReach,
} from '../fixtures/reach-host.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// exec 按档位在哪跑：沙箱档且沙箱能用时在沙箱里（写只进可写的范围，临时目录是本会话临时区），交的判定不问，隔离档里在围栏内；
// 全权档在本机，不问；沙箱不在时沙箱档的每条命令要问「在沙箱外执行」，批了在本机执行。调用里申请出沙箱的（读、写、在本机
// 执行）随命令一起问，批了只管这一条命令。起真的触及、系统工具插件与（要沙箱时）系统沙箱插件；工具的处理函数直接调，出沙箱的
// 申请与取用判定由用例给（记下每次交来的判定）。插件登记的只读根与本机端口经一个探针插件登记。在沙箱里跑的只在 macOS 上测
// ════════════════════════════════════════════════════════════

const darwin = process.platform === 'darwin';

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];
const servers: Server[] = [];

beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

/** 起触及与系统工具插件，withSandbox 时另起系统沙箱插件；项目工作区里一个 owner 的会话，项目外另有一个目录 */
async function start(withSandbox: boolean, reachConfig?: Record<string, unknown>) {
  const { app, host } = await startReach(dirs, { reach: reachConfig });
  apps.push(app);
  const registered = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
  host.provide.use(tools, {
    register: (tool: Omit<RegisteredTool, 'pluginName'>) => {
      registered.set(tool.definition.function.name, tool);
      return () => registered.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
  } as never);
  await registerNetwork(app);
  if (withSandbox) await app.plugin(sandboxOsPlugin);
  await app.plugin(toolSystemPlugin, {});
  await pluginsSettled(app);
  const project = dir(join(dirs.base, 'proj'));
  const outside = dir(join(dirs.base, 'outside'));
  const session = await projectSession(host.sessionManager.use, project);
  const tier = (value: string) =>
    app
      .bind({ sessionSettings })
      .sessionSettings.use.update({ sessionId: session }, { plugin: reachPlugin.name, key: 'tier', value });
  const cards: Judgment[][] = [];
  let grant = false;
  const exec = async (command: string, request?: SandboxEscape): Promise<Record<string, unknown>> => {
    const tool = registered.get('exec');
    if (!tool) throw new Error('没有登记 exec');
    const out = await tool.handler(
      { command },
      {
        ...ownerTurn(session),
        ...(request && { escape: request }),
        approveFor: async judgments => {
          cards.push([...judgments]);
          const asked = judgments.some(each => each.ok && each.ask !== undefined);
          return grant || !asked ? { ok: true } : { ok: false, reason: '没批' };
        },
      },
    );
    return JSON.parse(out as string);
  };
  /** 起一个用触及的探针插件，交回它的绑定（登记归属这个探针） */
  const registrant = async (): Promise<ReachService> => {
    let bound: ReachService | undefined;
    await app.plugin(
      definePlugin({
        name: 'zz-registrant',
        uses: { reach },
        apply(caps) {
          bound = caps.reach.use;
        },
      }),
    );
    await pluginsSettled(app);
    if (!bound) throw new Error('探针没有激活');
    return bound;
  };
  return {
    project,
    outside,
    session,
    tier,
    cards,
    exec,
    registrant,
    grantAll: () => {
      grant = true;
    },
  };
}

/** 在本机回环上起一个只接受连接的服务，交回端口 */
async function listening(): Promise<number> {
  const server = createServer(socket => socket.end());
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

describe('沙箱不在、全权档：命令在本机执行', () => {
  it('沙箱不在：沙箱档的命令要问在沙箱外执行；没批不执行，批了在本机执行', async () => {
    const { outside, cards, exec, grantAll } = await start(false);
    const marker = join(outside, 'host.txt');
    expect(await exec(`touch '${marker}'`)).toMatchObject({ error: '没批' });
    expect(existsSync(marker)).toBe(false);
    expect(cards).toEqual([
      [
        {
          ok: true,
          inRange: false,
          ask: '在沙箱外执行命令：没有可用的沙箱（没有插件提供沙箱：装上并启用提供沙箱的插件），要在本机直接执行',
        },
      ],
    ]);
    grantAll();
    expect(await exec(`touch '${marker}'`)).toMatchObject({ exitCode: 0 });
    expect(existsSync(marker)).toBe(true);
  });

  it('全权档：在本机执行，交的判定不问、不在围栏内', async () => {
    const { outside, tier, cards, exec } = await start(true);
    await tier('full');
    const marker = join(outside, 'full.txt');
    expect(await exec(`touch '${marker}'`)).toMatchObject({ exitCode: 0 });
    expect(existsSync(marker)).toBe(true);
    expect(cards).toEqual([[{ ok: true, inRange: false }]]);
  });
});

describe.skipIf(!darwin)('沙箱档、沙箱能用：命令在沙箱里执行', () => {
  it('工作区档：不问；写项目内照写，写项目外被沙箱拒；临时目录是本会话临时区', async () => {
    const { project, outside, session, cards, exec } = await start(true);
    const inside = join(project, 'in.txt');
    expect(await exec(`touch '${inside}' && printf %s "$TMPDIR"`)).toMatchObject({
      exitCode: 0,
      stdout: sessionTmpIn(dirs.data, session),
    });
    expect(existsSync(inside)).toBe(true);
    const marker = join(outside, 'out.txt');
    expect((await exec(`touch '${marker}'`)).exitCode).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(cards).toEqual([[{ ok: true, inRange: false }], [{ ok: true, inRange: false }]]);
  });

  it('隔离档：交的判定在围栏内（别人的一轮按范围内门槛），HOME 是本会话临时区', async () => {
    const { session, tier, cards, exec } = await start(true);
    await tier('isolated');
    expect(await exec('printf %s "$HOME"')).toMatchObject({ exitCode: 0, stdout: sessionTmpIn(dirs.data, session) });
    expect(cards).toEqual([[{ ok: true, inRange: true }]]);
  });

  it('工作区档申请写项目外的目录：随命令一起问，批了这条命令写得进，下一条照样写不进', async () => {
    const { outside, cards, exec, grantAll } = await start(true);
    grantAll();
    const marker = join(outside, 'granted.txt');
    expect(await exec(`touch '${marker}'`, { write: [outside] })).toMatchObject({ exitCode: 0 });
    expect(existsSync(marker)).toBe(true);
    expect(cards[0]).toEqual([
      { ok: true, inRange: false },
      { ok: true, inRange: false, ask: `写 ${realpathSync(outside)}：超出了可写范围` },
    ]);
    const again = join(outside, 'again.txt');
    expect((await exec(`touch '${again}'`)).exitCode).not.toBe(0);
    expect(existsSync(again)).toBe(false);
  });

  it('隔离档申请读项目外的文件：没批不执行，批了读得到', async () => {
    const { outside, tier, exec, grantAll } = await start(true);
    await tier('isolated');
    const file = join(outside, 'note.txt');
    writeFileSync(file, 'hello');
    expect(await exec(`cat '${file}'`, { read: [file] })).toMatchObject({ error: '没批' });
    grantAll();
    expect(await exec(`cat '${file}'`, { read: [file] })).toMatchObject({ exitCode: 0, stdout: 'hello' });
  });

  it('申请在本机执行：问在沙箱外执行，批了在本机执行（写项目外照写）', async () => {
    const { outside, cards, exec, grantAll } = await start(true);
    grantAll();
    const marker = join(outside, 'host.txt');
    expect(await exec(`touch '${marker}'`, { host: true })).toMatchObject({ exitCode: 0 });
    expect(existsSync(marker)).toBe(true);
    expect(cards).toEqual([[{ ok: true, inRange: false, ask: '在沙箱外执行命令：要在沙箱外执行' }]]);
  });

  it('隔离档：插件登记的只读根，命令读得到、写不进；没登记时读不到', async () => {
    const { outside, tier, exec, registrant } = await start(true);
    await tier('isolated');
    const file = join(outside, 'run.py');
    writeFileSync(file, 'print(1)');
    expect((await exec(`cat '${file}'`)).exitCode).not.toBe(0);
    (await registrant()).shareReadRoot(outside);
    expect(await exec(`cat '${file}'`)).toMatchObject({ exitCode: 0, stdout: 'print(1)' });
    expect((await exec(`touch '${join(outside, 'new.txt')}'`)).exitCode).not.toBe(0);
    expect(existsSync(join(outside, 'new.txt'))).toBe(false);
  });

  it('工作区档：登记的本机端口直连被拒，没登记的连得上', async () => {
    const { exec, registrant } = await start(true);
    const guarded = await listening();
    const open = await listening();
    (await registrant()).guardLocalPort(guarded);
    expect((await exec(`nc -z -w 2 127.0.0.1 ${guarded}`)).exitCode).not.toBe(0);
    expect((await exec(`nc -z -w 2 127.0.0.1 ${open}`)).exitCode).toBe(0);
  });

  it('隔离档的上限：单个文件写不过上限；本会话临时区合计超了上限，下一条命令不执行', async () => {
    const { tier, exec } = await start(true, { limitFolderMegabytes: 1 });
    await tier('isolated');
    expect(await exec('head -c 2000000 /dev/zero > "$TMPDIR/big"; wc -c < "$TMPDIR/big"')).toMatchObject({
      stdout: expect.stringMatching(/^\s*1048576\n$/),
    });
    expect(await exec('head -c 900000 /dev/zero > "$TMPDIR/more"')).toMatchObject({ exitCode: 0 });
    expect(await exec('true')).toMatchObject({ exitCode: -1, error: expect.stringContaining('超过上限 1.0 MB') });
  });
});
