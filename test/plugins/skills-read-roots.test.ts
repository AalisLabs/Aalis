import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import customSkillsPlugin from '../../packages/plugin-custom-skills/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import {
  dir,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { turn, writeSkill } from '../fixtures/skill-dirs.js';

// ════════════════════════════════════════════════════════════
// 技能目录与隔离档：处处可见的技能目录登记成给命令只读的根，别的场所的会话也读得到；项目的 .aalis/skills 只在那个项目的
// 会话里可见，不登记，它在那个项目的会话的围栏里，别的场所的隔离档会话读它要问。
// ════════════════════════════════════════════════════════════

vi.mock('../../packages/util-content-dirs/src/files.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../packages/util-content-dirs/src/files.ts')>()),
  watchDir() {
    throw Object.assign(new Error('测试里不挂监听'), { code: 'ENOSYS' });
  },
}));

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

/** 路径在不在沙箱放读的某个目录下 */
const sandboxReads = (readWithin: readonly string[], path: string) =>
  readWithin.some(root => path === root || path.startsWith(`${root}/`));

it('隔离档的会话读得到自己项目与全局的技能，读不到别的项目工作区里的 .aalis/skills；判定与沙箱一致', async () => {
  const p = dir(join(dirs.base, 'proj-p'));
  const q = dir(join(dirs.base, 'proj-q'));
  const own = join(writeSkill(join(p, '.aalis', 'skills'), 'zz-own'), 'SKILL.md');
  const other = join(writeSkill(join(q, '.aalis', 'skills'), 'zz-deploy'), 'SKILL.md');
  // 用户技能插件的全局目录：内容目录 self/<插件名去掉 @aalis/plugin- 前缀>
  const global = join(writeSkill(join(dirs.data, 'self', 'custom-skills'), 'zz-global'), 'SKILL.md');
  const { app, host } = await startReach(dirs);
  apps.push(app);
  host.provide.use(tools, {
    register: () => () => {},
    registerGroup: () => () => {},
    selectionOf: () => ({ groups: [], switches: {} }),
    getDefinitions: () => [],
  } as never);
  const sm = host.sessionManager.use;
  const inP = await projectSession(sm, p);
  await projectSession(sm, q);
  await app.plugins.register(skillsPlugin, {});
  await app.plugins.register(customSkillsPlugin, {});
  const bound = app.bind({ hooks, sessionSettings });
  await turn(bound.hooks, inP);
  await bound.sessionSettings.use.update(
    { sessionId: inP },
    { plugin: reachPlugin.name, key: 'tier', value: 'isolated' },
  );
  const credential = await host.reach.use.forCall(ownerTurn(inP));
  // 隔离档读限在围栏内，策略里一定有 readWithin；没有时下面放读自己项目与全局技能的两条不成立
  const readWithin = credential.sandboxPolicy().readWithin ?? [];

  expect((await credential.require([{ effect: 'read', path: other }])).allowed).toBe(false);
  expect(sandboxReads(readWithin, other)).toBe(false);
  for (const path of [own, global]) {
    expect((await credential.require([{ effect: 'read', path }])).allowed, path).toBe(true);
    expect(sandboxReads(readWithin, path), path).toBe(true);
  }
});
