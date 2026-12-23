import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import checkpointPlugin from '../../packages/plugin-checkpoint/src/index.js';
import { CheckpointServiceImpl } from '../../packages/plugin-checkpoint/src/service.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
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
// 经会话协议发起的回滚与撤销做到一半时停机：做完才停，文件不停在一半。凭据由真的触及插件签发，每写一个文件现算一次档位。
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

const FILES = 60;

it.each<['turn/rewind' | 'turn/rewind/undo', string]>([
  ['turn/rewind', '原样'],
  ['turn/rewind/undo', '改过'],
])('%s 做到一半时停机：每个文件都写回，清单与文件对得上', async (method, wanted) => {
  const { app, host } = await startReach(dirs);
  await app.plugins.register(checkpointPlugin, { coverage: 'all' });
  await app.plugins.register(sessionServerPlugin, {});
  await pluginsSettled(app);
  const bound = app.bind({ hooks, sessionProtocol, storage });
  const project = dir(join(dirs.base, 'proj'));
  const sessionId = await projectSession(host.sessionManager.use, project);
  const paths = Array.from({ length: FILES }, (_, i) => join(project, `f${i}`));
  for (const path of paths) writeFileSync(path, '原样');
  const view = bound.storage.use.local(await host.reach.use.forCall(ownerTurn(sessionId)));
  const inputs = [{ message: { platform: 'webui', content: '改', sessionId } }];
  await bound.hooks.use.run('agent:turn:before', { turnId: 't1', sessionId, inputs } as never, async () => {
    for (const path of paths) await view.writeFile(path, '改过');
  });
  const c = client(bound.sessionProtocol.use);
  await c.init();
  if (method === 'turn/rewind/undo') await c.call('turn/rewind', { sessionId, turnId: 't1', scope: 'code' });

  const begun = deferred();
  const { beforeMutate } = CheckpointServiceImpl.prototype;
  vi.spyOn(CheckpointServiceImpl.prototype, 'beforeMutate').mockImplementation(function (
    this: CheckpointServiceImpl,
    ...args
  ) {
    begun.resolve();
    return beforeMutate.apply(this, args);
  });
  const params = { sessionId, turnId: 't1', ...(method === 'turn/rewind' && { scope: 'code' as const }) };
  void c.call(method, params as never).catch(() => {});
  await begun.promise;
  await app.stop();

  expect(paths.filter(path => readFileSync(path, 'utf-8') !== wanted)).toEqual([]);
  const undoable = readdirSync(dirs.data, { recursive: true, withFileTypes: true })
    .filter(item => item.name === 'manifest.json')
    .map(item => readFileSync(join(item.parentPath, item.name), 'utf-8').includes('"undo"'));
  expect(undoable).toEqual([method === 'turn/rewind']);
});
