import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Judgment } from '../../packages/api-authority/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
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
  startReach,
} from '../fixtures/reach-host.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 沙箱里的命令碰到的几处边角，起真的触及、系统沙箱与系统工具，命令经 exec 在真的 sandbox-exec 里跑（只在 macOS 上测）：
// - 别的终端设备：三个命令在沙箱里跑的档位都读写不了，读不走别的终端里敲的字；/dev/null、/dev/urandom 照常。终端用自建的
//   伪终端代替，不碰别的 /dev/ttys*。
// ════════════════════════════════════════════════════════════

loopbackOnly();

const darwin = process.platform === 'darwin';
const python3 = darwin && spawnSync('python3', ['-c', 'pass'], { timeout: 10_000 }).status === 0;

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];
const cleanups: Array<() => void> = [];

beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const clean of cleanups.splice(0)) clean();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

/** 起触及、系统沙箱与系统工具；项目工作区里一个 owner 的会话，审批一律不批 */
async function start(reachConfig?: Record<string, unknown>) {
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
  await app.plugins.register(sandboxOsPlugin);
  await app.plugins.register(toolSystemPlugin, {});
  await pluginsSettled(app);
  const project = dir(join(dirs.base, 'proj'));
  const session = await projectSession(host.sessionManager.use, project);
  const tier = (value: string) =>
    app
      .bind({ sessionSettings })
      .sessionSettings.use.update({ sessionId: session }, { plugin: reachPlugin.name, key: 'tier', value });
  const cards: Judgment[][] = [];
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`没有登记 ${name}`);
    const out = await tool.handler(args, {
      ...ownerTurn(session),
      approveFor: async judgments => {
        cards.push([...judgments]);
        const asked = judgments.some(each => each.ok && each.ask !== undefined);
        return asked ? { ok: false, reason: '没批' } : { ok: true };
      },
    });
    return JSON.parse(out as string);
  };
  return { app, project, tier, cards, call, sm: host.sessionManager.use, session };
}

/** 自建一个伪终端代替别人开着的终端：主端每 200ms 写一行 secret，相当于有人在那个终端里敲字；交回从端的路径 */
async function ownTerminal(): Promise<string> {
  const feeder = spawn(
    'python3',
    [
      '-c',
      [
        'import os, pty, time',
        'm, s = pty.openpty()',
        'print(os.ttyname(s), flush=True)',
        'for _ in range(150):',
        '    os.write(m, b"secret\\n"); time.sleep(0.2)',
      ].join('\n'),
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  cleanups.push(() => feeder.kill('SIGKILL'));
  return new Promise<string>(resolve => {
    createInterface({ input: feeder.stdout }).once('line', resolve);
  });
}

describe.skipIf(!python3)('别的终端设备', () => {
  it('只读、隔离、工作区档的沙箱里都读写不了别的终端（读不走里面敲的字）；/dev/null、/dev/urandom 照常', async () => {
    const { tier, call } = await start();
    const terminal = await ownTerminal();
    for (const value of ['readonly', 'isolated', 'workspace']) {
      await tier(value);
      const read = await call('exec', { command: `head -c 6 < '${terminal}'` });
      expect(read.stdout, value).toBe('');
      expect(read.stderr, value).toContain('Operation not permitted');
      const write = await call('exec', { command: `printf x > '${terminal}'` });
      expect(write.stderr, value).toContain('Operation not permitted');
      const devices = await call('exec', {
        command: 'head -c 4 /dev/urandom | wc -c | tr -d " "; echo x > /dev/null && echo ok',
      });
      expect(devices, value).toMatchObject({ exitCode: 0, stdout: '4\nok\n' });
    }
  });
});
