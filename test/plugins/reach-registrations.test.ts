import { realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ReachCredential, type ReachService, reach } from '../../packages/api-reach/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type App, definePlugin } from '../../packages/core/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { dir, ownerTurn, type ReachDirs, reachDirs, removeDirs, startReach } from '../fixtures/reach-host.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 插件向触及登记的只读根：进隔离档可读的根（判定与沙箱同一份，按真实路径，不可写），别的档位不受影响。不同插件登记同一个，
// 撤回一个还在；同一次激活重复登记只算一次；登记随登记者这次激活撤回；绑定层校验路径。凭据签发时取登记的快照。起触及插件，
// 登记经各插件自己的绑定。
// ════════════════════════════════════════════════════════════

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

/** 起触及，建一个 WebUI 会话 */
async function start() {
  const started = await startReach(dirs);
  apps.push(started.app);
  const webui = (await started.host.sessionManager.use.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
  const svc = started.host.reach.use;
  const credential = () => svc.forCall(ownerTurn(webui));
  const isolate = () =>
    started.app
      .bind({ sessionSettings })
      .sessionSettings.use.update({ sessionId: webui }, { plugin: reachPlugin.name, key: 'tier', value: 'isolated' });
  return { app: started.app, credential, isolate };
}

/** 起一个用触及的插件，交回它的绑定 */
async function registrant(app: App, name: string): Promise<ReachService> {
  let bound: ReachService | undefined;
  await app.plugins.register(
    definePlugin({
      name,
      uses: { reach },
      apply(caps) {
        bound = caps.reach.use;
      },
    }),
  );
  await pluginsSettled(app);
  if (!bound) throw new Error(`${name} 没有激活`);
  return bound;
}

/** 凭据的沙箱策略里读的根 */
const readRoots = async (credential: () => Promise<ReachCredential>) => (await credential()).sandboxPolicy().readWithin;

describe('登记的计数', () => {
  it('两个插件各登记同一个根，撤回一个还在；都撤回后去掉', async () => {
    const { app, credential, isolate } = await start();
    await isolate();
    const root = realpathSync(dir(join(dirs.base, 'opt')));
    const offA = (await registrant(app, 'zz-a')).shareReadRoot(root);
    const offB = (await registrant(app, 'zz-b')).shareReadRoot(root);
    offA();
    expect(await readRoots(credential)).toContain(root);
    offB();
    expect(await readRoots(credential)).not.toContain(root);
  });

  it('同一次激活重复登记同一个根只算一次：撤回一次就去掉', async () => {
    const { app, credential, isolate } = await start();
    await isolate();
    const root = realpathSync(dir(join(dirs.base, 'opt')));
    const a = await registrant(app, 'zz-a');
    a.shareReadRoot(root);
    a.shareReadRoot(root)();
    expect(await readRoots(credential)).not.toContain(root);
  });

  it('凭据签发时取登记的快照：签发之后才登记的，这张凭据的策略里没有', async () => {
    const { app, credential, isolate } = await start();
    await isolate();
    const root = realpathSync(dir(join(dirs.base, 'opt')));
    const a = await registrant(app, 'zz-a');
    const early = await credential();
    a.shareReadRoot(root);
    expect(early.sandboxPolicy().readWithin).not.toContain(root);
    expect(await readRoots(credential)).toContain(root);
  });
});

describe('只读根', () => {
  it('隔离档：登记的根按真实路径进可读的根，不问就能读，写照旧要问', async () => {
    const { app, credential, isolate } = await start();
    await isolate();
    const real = dir(join(dirs.base, 'opt', 'skills'));
    writeFileSync(join(real, 'run.py'), 'print(1)');
    const link = join(dirs.base, 'skills-link');
    symlinkSync(real, link);
    const file = join(realpathSync(real), 'run.py');
    const before = await credential();
    expect((await before.require([{ effect: 'read', path: file }])).allowed).toBe(false);
    (await registrant(app, 'zz-a')).shareReadRoot(link);
    const after = await credential();
    expect(after.sandboxPolicy().readWithin).toContain(realpathSync(real));
    expect(after.sandboxPolicy().write).not.toContain(realpathSync(real));
    expect(await after.require([{ effect: 'read', path: file }])).toEqual({ allowed: true });
    expect((await after.require([{ effect: 'write', path: file }])).allowed).toBe(false);
  });

  it('读不限在围栏内的档位（工作区档）：登记的只读根不改变沙箱策略', async () => {
    const { app, credential } = await start();
    const before = (await credential()).sandboxPolicy();
    (await registrant(app, 'zz-a')).shareReadRoot(dir(join(dirs.base, 'opt')));
    expect((await credential()).sandboxPolicy()).toEqual(before);
  });
});

describe('登记的归属与校验', () => {
  it('登记随登记者这次激活撤回：卸载之后只读根去掉', async () => {
    const { app, credential, isolate } = await start();
    await isolate();
    const root = realpathSync(dir(join(dirs.base, 'opt')));
    const a = await registrant(app, 'zz-a');
    a.shareReadRoot(root);
    expect(await readRoots(credential)).toContain(root);
    await app.plugins.unload('zz-a');
    expect(await readRoots(credential)).not.toContain(root);
  });

  it('绑定层校验：只读根不是绝对路径时抛错，什么都不登记', async () => {
    const { app, credential, isolate } = await start();
    await isolate();
    const before = (await credential()).sandboxPolicy();
    const a = await registrant(app, 'zz-a');
    expect(() => a.shareReadRoot('opt/skills')).toThrow('只读根要给绝对路径');
    expect((await credential()).sandboxPolicy()).toEqual(before);
  });
});
