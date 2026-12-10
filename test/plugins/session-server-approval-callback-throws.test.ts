import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  type ApprovalOutcome,
  type ApprovalRequest,
  type ApprovalSurface,
  approvals,
} from '../../packages/api-approval/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, definePlugin, type Logger, optional, provide } from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';

// ════════════════════════════════════════════════════════════
// 会话服务的审批：发起方给的 canAnswer 在重算在场时抛错。重算在场也发生在取消信号的 abort 监听（会话服务开始关时结算
// 没结的审批）与宽限的定时器回调里，抛错穿出去就是未捕获异常。抛错的按这个客户端不能批算，记一条告警，结算照常进行。
// ════════════════════════════════════════════════════════════

const OWNER = { platform: 'webui', userId: 'console' };
/** 另一个能批某些卡的人 */
const OTHER = { platform: 'onebot', userId: '30001' };
const isOwner = (p: string, u?: string) => p === OWNER.platform && u === OWNER.userId;
/** 在场的面全部消失之后的重连宽限 */
const GRACE_MS = 30_000;

const apps: App[] = [];
const homes: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function setup() {
  /** 记下的 warn 日志，每条是一次调用的参数 */
  const warns: unknown[][] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void warns.push(args),
    error() {},
    child: () => logger,
  };
  const app = new App({ logger });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemoryPlugin);
  const home = mkdtempSync(join(tmpdir(), 'aalis-approval-callback-'));
  homes.push(home);
  provideHostPaths(app, home);
  const host = app.bind({ provide, sessionManager, approvals });
  host.provide.use(storage, memoryStorage(new Map(), home));
  host.provide.use(authority, { isOwner } as never);
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(sessionManagerPlugin, {});
  await app.plugins.register(sessionServerPlugin, {});
  const surfaces: Record<string, ApprovalSurface> = {};
  await app.plugins.register(
    definePlugin({
      name: '@test/webui-surface',
      uses: { approvals: optional(approvals) },
      apply: ({ approvals }) => {
        surfaces.webui = approvals.use.registerSurface('webui');
      },
    }),
  );
  const sessions: string[] = [];
  for (const name of ['甲', '乙']) {
    sessions.push((await host.sessionManager.use.createSession({ name }, { createdFrom: 'webui' })).id);
  }
  /** owner 亲手发起、只有 owner 能批的一张，谁能批由用例给 */
  const request = (sessionId: string, canAnswer: ApprovalRequest['canAnswer']) => {
    const box: { outcome?: ApprovalOutcome } = {};
    void host.approvals.use
      .request({
        sessionId,
        people: [OWNER],
        tool: 'exec',
        alias: 'exec',
        args: { command: 'ls' },
        rule: 'tool:exec 声明需确认',
        canAnswer,
        approver: 'owner',
        reason: '<原因>',
      })
      .then(outcome => {
        box.outcome = outcome;
      });
    return box;
  };
  /** 推出之后改成抛错的 canAnswer：没抛错时只认 allowed（缺省是 owner） */
  const breakable = (allowed = OWNER) => {
    const error = new Error('canAnswer 出错');
    let broken = false;
    const canAnswer = (who: { platform: string; userId: string }) => {
      if (broken) throw error;
      return who.platform === allowed.platform && who.userId === allowed.userId;
    };
    return {
      error,
      canAnswer,
      breakNow() {
        broken = true;
      },
    };
  };
  return { app, surfaces, sessions, request, breakable, warns };
}

it('会话服务开始关时结算同一会话的两张审批，重算在场时队首那张的 canAnswer 抛错：没有未捕获异常，两张都按服务停止撤销，记一条告警', async () => {
  const { app, surfaces, sessions, request, breakable, warns } = await setup();
  surfaces.webui.attend(OWNER, { requested() {}, settled() {} }).presence(true);
  const head = breakable();
  const first = request(sessions[0], head.canAnswer);
  const second = request(sessions[0], who => isOwner(who.platform, who.userId));
  head.breakNow();

  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => void uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  try {
    await app.plugins.disable(sessionServerPlugin.name);
    // abort 监听里抛出的错在下一拍才作为未捕获异常报出
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    process.removeListener('uncaughtException', onUncaught);
  }

  expect(uncaught).toEqual([]);
  expect(first.outcome).toMatchObject({ approved: false, source: 'shutdown' });
  expect(second.outcome).toMatchObject({ approved: false, source: 'shutdown' });
  expect(warns).toContainEqual([expect.stringContaining('canAnswer'), head.error]);
});

it('宽限到期后重算在场，推出着的另一张的 canAnswer 抛错：推进时钟不抛错，到期的那张照常按没人在场结算，记一条告警', async () => {
  const { surfaces, sessions, request, breakable, warns } = await setup();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const sink = { requested() {}, settled() {} };
  const owner = surfaces.webui.attend(OWNER, sink);
  owner.presence(true);
  surfaces.webui.attend(OTHER, sink).presence(true);
  const lapsing = request(sessions[0], who => isOwner(who.platform, who.userId));
  const other = breakable(OTHER);
  const staying = request(sessions[1], other.canAnswer);
  // 只能批第一张的 owner 离开：第一张所在的会话没了覆盖，开始等宽限；第二张仍由在场、能批它的另一个客户端拿着
  owner.presence(false);
  other.breakNow();

  // 假时钟下定时器回调里抛出的错由推进时钟的这一步抛回（真时钟下是未捕获异常）
  await vi.advanceTimersByTimeAsync(GRACE_MS);

  expect(lapsing.outcome).toMatchObject({ approved: false, source: 'absent' });
  expect(staying.outcome).toBeUndefined();
  expect(warns).toContainEqual([expect.stringContaining('canAnswer'), other.error]);
});
