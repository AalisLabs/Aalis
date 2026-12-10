import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type ReachService, reach } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { RPC_ERROR_CODES, type SessionPeer, sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, type Logger, provide } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { client, DETACHED_SURFACE } from '../fixtures/session-client.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// session/subscribe 带客户端进程的环境（env）：owner 的连接报的整份交给触及服务的 reportEnv，按订阅的会话 id；不带的不交。
// 别人的连接带了也不交（权限服务不在时没有人算 owner）；触及服务不在时照常订阅。env 的键与值不出现在发出的帧与日志里。
// 触及与权限用替身：这里只看会话服务交没交、交了什么。
// ════════════════════════════════════════════════════════════

const ENV = { PATH: '/zz/bin:/usr/bin', ZZ_ENV_KEY: 'zz-env-value-1f3a' };
const GUEST: Omit<SessionPeer, 'disconnect'> = {
  identity: { platform: 'onebot', userId: '10001' },
  surface: DETACHED_SURFACE,
};

const apps: App[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** 起会话管理与会话服务，默认工作区里有一个会话。withReach、withAuthority 为 false 时不提供对应的服务 */
async function setup({ withReach = true, withAuthority = true } = {}) {
  const logs: string[] = [];
  const log = (...args: unknown[]) => void logs.push(args.map(String).join(' '));
  const logger: Logger = { debug: log, info: log, warn: log, error: log, child: () => logger };
  const { app } = hostedApp({}, { logger });
  apps.push(app);
  const home = mkdtempSync(join(tmpdir(), 'aalis-session-server-env-'));
  homes.push(home);
  provideHostPaths(app, home);
  await registerHubs(app);
  const host = app.bind({ provide, sessionManager, sessionProtocol });
  host.provide.use(memory, fakeMemory() as never);
  host.provide.use(storage, memoryStorage(new Map(), home));
  const reported: Array<[string, Record<string, string>]> = [];
  if (withReach) {
    const stub: Partial<ReachService> = {
      homeOf: () => '/zz-home',
      reportEnv: (sessionId, env) => void reported.push([sessionId, { ...env }]),
    };
    host.provide.use(reach, stub as never);
  }
  if (withAuthority) {
    const isOwner = (platform: string, userId: string) => platform === 'webui' && userId === 'console';
    host.provide.use(authority, { isOwner } as never);
  }
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(sessionServerPlugin, {});
  await pluginsSettled(app);
  const server = host.sessionProtocol.use;
  const sessionId = (await host.sessionManager.use.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
  const connect = async (peer?: Omit<SessionPeer, 'disconnect'>) => {
    const c = client(server, peer);
    await c.init();
    return c;
  };
  return { sessionId, reported, logs, connect };
}

describe('session/subscribe 带客户端的环境', () => {
  it('owner 的连接带 env：按订阅的会话 id 整份交给触及服务；不带 env 的订阅不交，会话不存在的也不交', async () => {
    const { sessionId, reported, connect } = await setup();
    const c = await connect();

    await c.call('session/subscribe', { sessionId });
    expect(reported).toEqual([]);

    const snapshot = await c.call('session/subscribe', { sessionId, env: ENV });
    expect(snapshot.session.id).toBe(sessionId);
    expect(reported).toEqual([[sessionId, ENV]]);

    expect((await c.fail('session/subscribe', { sessionId: 'zz-missing', env: ENV })).data?.code).toBe('not-found');
    expect(reported).toHaveLength(1);
  });

  it('别人的连接带了 env：照常订上，环境不交给触及服务', async () => {
    const { sessionId, reported, connect } = await setup();
    const guest = await connect(GUEST);
    expect((await guest.call('session/subscribe', { sessionId, env: ENV })).session.id).toBe(sessionId);
    expect(reported).toEqual([]);
  });

  it('权限服务不在时没有人算 owner：谁带的 env 都不交', async () => {
    const { sessionId, reported, connect } = await setup({ withAuthority: false });
    const c = await connect();
    expect((await c.call('session/subscribe', { sessionId, env: ENV })).session.id).toBe(sessionId);
    expect(reported).toEqual([]);
  });

  it('触及服务不在：带 env 的订阅照常回快照', async () => {
    const { sessionId, connect } = await setup({ withReach: false });
    const c = await connect();
    expect((await c.call('session/subscribe', { sessionId, env: ENV })).session.id).toBe(sessionId);
  });

  it('env 的值必须是字符串：不是的回参数错误，不交给触及服务', async () => {
    const { sessionId, reported, connect } = await setup();
    const c = await connect();
    for (const env of [{ ZZ_ENV_KEY: 1 }, { ZZ_ENV_KEY: null }, ['zz'], 'zz']) {
      expect((await c.fail('session/subscribe', { sessionId, env })).code).toBe(RPC_ERROR_CODES.invalidParams);
    }
    expect(reported).toEqual([]);
  });

  it('env 的键与值不出现在发出的帧与日志里：订上的、被拒的、参数不对的都一样', async () => {
    const { sessionId, logs, connect } = await setup();
    const c = await connect();
    await c.call('session/subscribe', { sessionId, env: ENV });
    await c.fail('session/subscribe', { sessionId: 'zz-missing', env: ENV });
    await c.fail('session/subscribe', { sessionId, env: { ...ENV, ZZ_OTHER: 1 } });
    const out = JSON.stringify(c.frames) + logs.join('\n');
    for (const secret of ['ZZ_ENV_KEY', ENV.ZZ_ENV_KEY, ENV.PATH]) expect(out).not.toContain(secret);
  });
});
