import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import checkpointPlugin from '../../packages/plugin-checkpoint/src/index.js';
import { CheckpointServiceImpl } from '../../packages/plugin-checkpoint/src/service.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import { fullCredential } from '../fixtures/reach.js';
import {
  dir,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { client } from '../fixtures/session-client.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 经会话协议发起的回滚与撤销做到一半时停机，或相关的插件停用、重载：照样做完，之后撤销得回来，不越过会话的档位。凭据由真的触及插件签发，
// 每写一个文件现算一次档位。
// ════════════════════════════════════════════════════════════

let dirs: ReachDirs;
let savedHome: string | undefined;
beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});
afterEach(() => {
  vi.restoreAllMocks();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

const FILES = 40;
const CHECKPOINT = '@aalis/plugin-checkpoint';

type Tables = Partial<Record<'stored' | 'places', Record<string, Record<string, unknown>>>>;

/** 起一次，连上客户端。lines 是记下的告警与错误 */
async function start(tables: Tables = {}) {
  const lines: string[] = [];
  const log = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  const logger = { debug() {}, info() {}, warn: log, error: log, child: () => logger } as unknown as Logger;
  const started = await startReach(dirs, { ...tables, logger });
  await started.app.plugins.register(checkpointPlugin, { coverage: 'all' });
  await started.app.plugins.register(sessionServerPlugin, {});
  await pluginsSettled(started.app);
  const bound = started.app.bind({ hooks, sessionProtocol, sessionSettings, storage });
  const c = client(bound.sessionProtocol.use);
  await c.init();
  return { ...started, bound, c, lines };
}

/** 一轮改过 FILES 个文件：原样 → 改过。tier 是这个会话自己设的档位，outside 是文件在项目外 */
async function changedTurn({ tier, outside }: { tier?: string; outside?: boolean } = {}) {
  const started = await start();
  const { bound, host } = started;
  const project = dir(join(dirs.base, 'proj'));
  const sessionId = await projectSession(host.sessionManager.use, project);
  if (tier)
    await bound.sessionSettings.use.update({ sessionId }, { plugin: '@aalis/plugin-reach', key: 'tier', value: tier });
  const work = outside ? dir(join(dirs.user, 'elsewhere')) : project;
  const paths = Array.from({ length: FILES }, (_, i) => join(work, `f${i}`));
  for (const path of paths) writeFileSync(path, '原样');
  const view = bound.storage.use.local(
    tier === 'readonly' ? fullCredential() : await host.reach.use.forCall(ownerTurn(sessionId)),
  );
  const inputs = [{ message: { platform: 'webui', content: '改', sessionId } }];
  await bound.hooks.use.run('agent:turn:before', { turnId: 't1', sessionId, inputs } as never, async () => {
    for (const path of paths) await view.writeFile(path, '改过');
  });
  /** 内容不是 text 的有几个 */
  const without = (text: string) => paths.filter(path => readFileSync(path, 'utf-8') !== text).length;
  const code = { sessionId, turnId: 't1', scope: 'code' as const };
  return { ...started, paths, without, code, undo: { sessionId, turnId: 't1' } };
}

/** 发一个请求，不看回应：停机时连接先断，回应送不到 */
const send = (c: Awaited<ReturnType<typeof start>>['c'], method: string, params: unknown) =>
  c.call(method as never, params as never).catch(() => {});

/** 从发起到有文件写成了 text，此刻还没写完 */
async function halfway(without: (text: string) => number, text: string) {
  while (without(text) === FILES) await new Promise(setImmediate);
  expect(without(text)).toBeGreaterThan(0);
}

it.each(['重载检查点', '停用再启用检查点', '停机再启动'])('回滚做到一半时%s：照样做完，之后撤销得回来', async what => {
  const { app, c, without, code, undo, memory } = await changedTurn();
  const back = send(c, 'turn/rewind', code);
  await halfway(without, '原样');
  if (what === '重载检查点') await app.plugins.reload(CHECKPOINT);
  if (what === '停用再启用检查点') {
    await app.plugins.disable(CHECKPOINT);
    await app.plugins.enable(CHECKPOINT);
  }
  if (what === '停机再启动') await app.stop();
  await back;
  expect(without('原样')).toBe(0);

  const saved = { stored: Object.fromEntries(memory.meta), places: Object.fromEntries(memory.places) };
  const later = what === '停机再启动' ? (await start(saved)).c : c;
  expect(await later.call('turn/rewind/undo', undo)).toMatchObject({ ok: true, errors: [], conflicts: [] });
  expect(without('改过')).toBe(0);
});

// 每写一个文件现算一次档位，按会话的设置比检查点先关
it('会话自己设了完全放行，改的文件在项目外：回滚与撤销做到一半时停机，照样做完', async () => {
  const { app, c, without, code, undo, memory } = await changedTurn({ tier: 'full', outside: true });
  void send(c, 'turn/rewind', code);
  await halfway(without, '原样');
  await app.stop();
  expect(without('原样')).toBe(0);

  const next = await start({ stored: Object.fromEntries(memory.meta), places: Object.fromEntries(memory.places) });
  void send(next.c, 'turn/rewind/undo', undo);
  await halfway(without, '改过');
  await next.app.stop();
  expect(without('改过')).toBe(0);
});

it('会话自己设了完全放行，改的文件在项目外：回滚做到一半时单独停用会话设置，照样做完', async () => {
  const { app, c, without, code } = await changedTurn({ tier: 'full', outside: true });
  const back = send(c, 'turn/rewind', code);
  await halfway(without, '原样');
  await app.plugins.disable('@aalis/plugin-session-settings');
  await back;
  expect(without('原样')).toBe(0);
});

it('会话设成了只读（缺省的写得了项目）：回滚读清单时停机，一个文件都不写，没写成的进日志', async () => {
  const { app, c, without, code, lines, paths } = await changedTurn({ tier: 'readonly' });
  const begun = deferred();
  const { getManifest } = CheckpointServiceImpl.prototype;
  vi.spyOn(CheckpointServiceImpl.prototype, 'getManifest').mockImplementation(function (
    this: CheckpointServiceImpl,
    ...args
  ) {
    begun.resolve();
    return getManifest.apply(this, args);
  });
  void send(c, 'turn/rewind', code);
  await begun.promise;
  await app.stop();
  expect(without('改过')).toBe(0);
  expect(lines.filter(line => line.includes(paths[0]))).toHaveLength(1);
});

it('撤销时会话调成了只读：没写成的留着撤销记录，调回来再撤销就写回', async () => {
  const { bound, c, without, code, undo } = await changedTurn();
  const set = (value: string) =>
    bound.sessionSettings.use.update(
      { sessionId: code.sessionId },
      { plugin: '@aalis/plugin-reach', key: 'tier', value },
    );
  await c.call('turn/rewind', code);
  await set('readonly');
  expect((await c.call('turn/rewind/undo', undo)).errors).toHaveLength(FILES);
  expect(without('原样')).toBe(0);
  await set('workspace');
  expect(await c.call('turn/rewind/undo', undo)).toMatchObject({ ok: true, errors: [], conflicts: [] });
  expect(without('改过')).toBe(0);
});
