import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TurnInput } from '../../packages/api-agent/src/index.js';
import type { Judgment, Verdict } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { type ReachService, reach } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import processLocalPlugin from '../../packages/plugin-process-local/src/index.js';
import toolSystem from '../../packages/plugin-tool-system/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { registerNetwork } from '../fixtures/network.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { macrotask } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// /diff 判定要问时当面问发指令的 owner（指令服务的 session.confirm）：/diff 排在会话的队里，前面的处理完才执行、才问；
// 本人回 y 才跑 git，回别的、30 秒不回都不跑；问的回复被指令插件截走，不交给 agent。每种结局之后到的话照常开轮，谁都不等住谁。
// 不是 owner 的（owner 把门槛调低了）不问，直接拒。经真实的网关、指令、权限插件与 agent；触及是替身：命令在本机执行，
// 交来的判定都要问（像没有可用的沙箱时那样），没给 approve 的拒；git 是真的，在一个不是仓库的临时目录里跑。
// ════════════════════════════════════════════════════════════

const WEBUI = { sessionId: 'zz-diff-webui', platform: 'webui', userId: 'console' };
const MEMBER = { sessionId: 'onebot:10000:private:30001', platform: 'onebot', userId: '30001' };
const ASK = '<在本机执行>';
const QUESTION = `${ASK}。确认执行 /diff 吗？回复 y 确认，回复其他内容取消；30 秒内不回复也取消。`;
const REFUSED = '<要 owner 批准>';

let cwd: string;
const apps: App[] = [];
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'zz-diff-queue-')));
});
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
  rmSync(cwd, { recursive: true, force: true });
});

/** 跑了 git 的回复：临时目录不是仓库 */
const ran = () =>
  [
    `git 工作树：${cwd}`,
    '$ git status --short',
    'fatal: not a git repository (or any of the parent directories): .git',
  ].join('\n');

const label = (inputs: readonly TurnInput[]) => inputs.map(i => i.message.content).join('+');
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

/**
 * 触及的替身：每次签发同一张凭据，命令在本机的 cwd 里执行；权限守卫读的档位是工作区档、越界要问。asks 为真时交来的判定都要问
 * （像没有可用的沙箱时那样），没给 approve 的拒；为假时都放行
 */
function stubReach(asks: boolean): ReachService {
  const credential = {
    exec: 'host',
    home: cwd,
    cwd,
    sessionTmp: join(cwd, '.zz-tmp'),
    at: (input: string | undefined) => resolve(cwd, input || '.'),
    processEnv: async () => ({ PATH: process.env.PATH ?? '', HOME: cwd, LANG: 'C' }),
    permitted: async (_: string, path: string) => path,
    async require(requests: readonly unknown[], approve?: (judgments: readonly Judgment[]) => Promise<Verdict>) {
      if (!approve) return asks ? { allowed: false, message: REFUSED } : { allowed: true };
      const verdict = await approve(requests.map(() => ({ ok: true, inRange: !asks, ...(asks && { ask: ASK }) })));
      return verdict.ok ? { allowed: true } : { allowed: false, message: toSource(verdict.reason) };
    },
  };
  return {
    forCall: async () => credential,
    boundaryOf: () => ({ tier: 'workspace', onBoundary: 'ask' }),
  } as unknown as ReachService;
}

async function boot({ appConfig = {}, asks = true }: { appConfig?: object; asks?: boolean } = {}) {
  const { app } = hostedApp(appConfig);
  apps.push(app);
  await registerHubs(app);
  const bound = app.bind({ provide });
  bound.provide.use(sessionManager, {
    ...sessionTableManager([]),
    recordInbound: async () => true,
  });
  bound.provide.use(reach, stubReach(asks));
  const model = new StepModel((_request, n) => ({ content: `回${n}` }));
  await app.plugins.register(stepModelPlugin(model));
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(gatewayPlugin);
  await app.plugins.register(commandsPlugin);
  bound.provide.use(storage, memoryStorage().service as never);
  await app.plugins.register(authorityPlugin);
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  await app.plugins.register(processLocalPlugin);
  await registerNetwork(app);
  await app.plugins.register(toolSystem);
  for (const p of [gatewayPlugin, commandsPlugin, authorityPlugin, agentPlugin, toolSystem]) {
    expect(app.plugins.getPlugin(p.name)?.state, `${p.name} 未激活`).toBe('active');
  }
  const host = app.bind({ events, hooks, gateway });
  /** 各轮开始与结束的先后 */
  const order: string[] = [];
  host.hooks.use.middleware('agent:turn:before', async (data, next) => {
    order.push(`开 ${label(data.inputs)}`);
    await next();
  });
  host.hooks.use.middleware('agent:turn:after', async (data, next) => {
    order.push(`结 ${label(data.inputs)}`);
    await next();
  });
  const outbound: OutgoingMessage[] = [];
  host.events.use.on('outbound:message', message => void outbound.push(message));
  return {
    model,
    order,
    /** 经网关入站一条：等它落定（指令执行完并回了话，或它所在的一轮结束） */
    say: (content: string, who: typeof WEBUI = WEBUI) =>
      host.gateway.use.ingressMessage({ content, ...who } as IncomingMessage),
    /** 指令回到会话的话 */
    replies: () => outbound.filter(m => m.source === 'command').map(m => m.content),
  };
}

describe('/diff 要问时当面问发指令的 owner', () => {
  it('一轮在跑时敲的 /diff 排着，这一轮结束才问；本人回 y 才跑 git，回复不交给 agent，之后的话照常开轮', async () => {
    const s = await boot();
    const held = s.model.hold(1);
    const first = s.say('<甲>');
    await held.entered;
    const diff = s.say('/diff');
    await tick();
    expect(s.replies(), '排着，还没问').toEqual([]);
    held.release();
    await first;
    await vi.waitFor(() => expect(s.replies()).toEqual([QUESTION]));
    await s.say('y');
    await diff;
    expect(s.replies()[1]).toBe(ran());
    await s.say('<乙>');
    expect(s.order).toEqual(['开 <甲>', '结 <甲>', '开 <乙>', '结 <乙>']);
  });

  it('回别的：取消，git 不跑，这条回复不交给 agent；之后的话照常开轮', async () => {
    const s = await boot();
    const diff = s.say('/diff');
    await vi.waitFor(() => expect(s.replies()).toEqual([QUESTION]));
    await s.say('算了');
    await diff;
    expect(s.replies()).toEqual([QUESTION, '没有得到确认，没有执行。']);
    await s.say('<乙>');
    expect(s.order).toEqual(['开 <乙>', '结 <乙>']);
  });

  it('30 秒不回：取消，git 不跑；之后的话照常开轮', async () => {
    const s = await boot();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const diff = s.say('/diff');
    // 等问出来：不用 vi.waitFor，它在假定时器下每轮都把钟拨快
    while (s.replies().length === 0) await macrotask();
    expect(s.replies()).toEqual([QUESTION]);
    await vi.advanceTimersByTimeAsync(30_000 - 1);
    expect(s.replies(), '时限之内还在等').toEqual([QUESTION]);
    await vi.advanceTimersByTimeAsync(1);
    await diff;
    expect(s.replies()).toEqual([QUESTION, '没有得到确认，没有执行。']);
    vi.useRealTimers();
    await s.say('<乙>');
    expect(s.order).toEqual(['开 <乙>', '结 <乙>']);
  });

  it('不是 owner（owner 把门槛调低了）：不问，直接拒，git 不跑', async () => {
    const s = await boot({ appConfig: { authorityOverrides: { 'command:diff': { level: 0 } } } });
    await s.say('/diff', MEMBER);
    expect(s.replies()).toEqual([REFUSED]);
  });

  it('判定都放行（不用问）：不问，直接跑', async () => {
    const s = await boot({ asks: false });
    await s.say('/diff');
    expect(s.replies()).toEqual([ran()]);
  });

  it('门槛只有 owner：别人发的由权限守卫拒，不经判定', async () => {
    const s = await boot();
    await s.say('/diff', MEMBER);
    expect(s.replies()).toEqual(['权限不足：「command:diff」只限 owner']);
  });
});
