import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { type ApprovalSurface, approvals } from '../../packages/api-approval/src/index.js';
import { authority, hashedName } from '../../packages/api-authority/src/index.js';
import {
  type CheckpointTurn,
  checkpoint,
  type RollbackResult,
  type RollbackScope,
} from '../../packages/api-checkpoint/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { type ChatResponse, TransientError } from '../../packages/api-llm/src/index.js';
import { media, sessionAttachmentsUri } from '../../packages/api-media/src/index.js';
import { compression, memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { type PersonaSessionOptions, persona } from '../../packages/api-persona/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { type SessionCreation, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type SessionItem, sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type TodoItem, todoList } from '../../packages/api-todo-list/src/index.js';
import { type ToolCallContext, type ToolDisplay, tools } from '../../packages/api-tools/src/index.js';
import { App, definePlugin, type Logger, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import flowControlPlugin from '../../packages/plugin-flow-control/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import { buildInputMiddleware } from '../../packages/plugin-media/src/input-middleware.js';
import {
  type MediaConfigResolved,
  MediaServiceImpl,
  type VisionSettings,
} from '../../packages/plugin-media/src/service.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import { QUOTE_SPAN } from '../../packages/plugin-session-server/src/marks.js';
import { createTimeline } from '../../packages/plugin-session-server/src/timeline.js';
import { createTurnControl } from '../../packages/plugin-session-server/src/turns.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import type { Localized } from '../../packages/schema-i18n/src/index.js';
import {
  type ContentSegment,
  forwardPlaceholder,
  type IncomingMessage,
  type Message,
  type OutboundDeliveryResult,
  type OutgoingMessage,
  type StreamChunkMessage,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { provideAgent } from '../fixtures/agent.js';
import { provideGateway } from '../fixtures/gateway.js';
import { provideHome } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { createMockLLMPlugin, type MockLLMOptions } from '../fixtures/mock-llm.js';
import { adapterPlugin, seedRooms } from '../fixtures/rooms.js';
import { fixedRef, pngMediaRuntime, visionLLM, visionMediaCaps } from '../fixtures/service-ref.js';
import { client, DETACHED_SURFACE } from '../fixtures/session-client.js';
import { callTool } from '../fixtures/step-llm.js';
import { declareToolSystemDisplays } from '../fixtures/tool-display.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { recordingLogger, silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 会话服务（plugin-session-server）的后一半：订阅与快照、条目推送、历史、回合控制。
// 前几组用合成事件驱动回合（与 agent 发事件的顺序一致），能在任意时刻插进订阅；
// 最后一组接真的 agent 与网关，核回合 id 与工具调用 id 一路贯通。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
/** 每个 App 一个临时数据目录：会话服务的审批审计写在它下面 */
const homes: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

type Outcome = HookContextMap['agent:turn:after']['outcome'];

const ROOM = 'onebot:10000:group:1';

/** 差异里的一行：上下文、删、加 */
const context = (text: string) => ({ op: 'context', text });
const removed = (text: string) => ({ op: 'removed', text });
const added = (text: string) => ({ op: 'added', text });

/**
 * 会话服务连同会话管理、消息归档与内存记忆。checkpoint、待办、agent 与 authority 是替身：
 * 记下调用，按用例给结果。slowHistory 为真时读历史（多于一条的）要等 releaseHistory 放行：存档头一次写某个会话之前只读它最后
 * 一条给时钟定下限，不卡它；给了 beforeWrite 时存储的每次写入先等它（它拒绝则这次写入失败）。日志缺省不记，给了 logger 时记进它。
 */
async function setup({
  slowHistory = false,
  beforeWrite,
  logger = silentLogger(),
}: {
  slowHistory?: boolean;
  beforeWrite?: (uri: string) => Promise<void>;
  logger?: Logger;
} = {}) {
  const app = new App({ logger });
  apps.push(app);
  const home = provideHome(app, homes);
  await registerHubs(app);
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  const host = app.bind({
    provide,
    events,
    hooks,
    sessionManager,
    sessionProtocol,
    messageArchive,
    memory,
    compression,
  });
  const stored: MemoryFiles = new Map();
  const files = memoryStorage(stored, home);
  host.provide.use(storage, {
    ...files,
    async writeFile(uri: string, data: string | Buffer) {
      await beforeWrite?.(uri);
      await files.writeFile(uri, data);
    },
  });

  /** 交给检查点的回滚与撤销：范围（撤销记 undo）、会话、回合 */
  const rewinds: Array<[RollbackScope | 'undo', string, string]> = [];
  const rangeCalls: string[] = [];
  let rangeHold: Promise<void> | undefined;
  /** 各次回滚与撤销交给检查点的凭据，按先后 */
  const rewindCredentials: unknown[] = [];
  /** 删对话时检查点交出的删掉的各条：用例按需填 */
  const removedMessages: Message[] = [];
  /** 各会话能回滚的回合：用例按需填；asked 记下按会话取的先后；holds 里有的，下一次取在开始时定下交什么，等它放行才交 */
  const rewindable = {
    turns: new Map<string, CheckpointTurn[]>(),
    asked: [] as string[],
    holds: [] as Promise<void>[],
  };
  const checkpointProvider = {
    async previewRange(_sessionId: string, _turnId: string, _scope: RollbackScope) {
      rangeCalls.push('preview');
      await rangeHold;
      return { revision: 'r1', turnIds: ['t-1', 't-2'], fileCount: 2, messageCount: 4, complete: true };
    },
    async rollbackRange(_sessionId: string, _turnId: string, _scope: RollbackScope, expectedRevision: string) {
      rangeCalls.push(`rollback:${expectedRevision}`);
      return {
        ok: true,
        restored: [],
        deleted: [],
        errors: [],
        conflicts: [],
        deletedMessages: 4,
        removedMessages: [],
        rangeId: 'range-1',
        turnIds: ['t-1', 't-2'],
      };
    },
    async undoRange(_sessionId: string, rangeId: string) {
      rangeCalls.push(`undo:${rangeId}`);
      return {
        ok: true,
        restored: [],
        deleted: [],
        errors: [],
        conflicts: [],
        deletedMessages: 0,
        removedMessages: [],
        turnIds: ['t-1', 't-2'],
      };
    },
    async turns(sessionId: string): Promise<CheckpointTurn[]> {
      rewindable.asked.push(sessionId);
      const listed = rewindable.turns.get(sessionId) ?? [];
      await rewindable.holds.shift();
      return listed;
    },
    async rollback(
      sessionId: string,
      turnId: string,
      scope: RollbackScope,
      credential?: unknown,
    ): Promise<RollbackResult> {
      rewinds.push([scope, sessionId, turnId]);
      rewindCredentials.push(credential);
      if (scope !== 'code') await host.events.use.emit('history:changed', { sessionId });
      return {
        ok: true,
        restored: scope === 'chat' ? [] : ['/w/a.txt'],
        deleted: [],
        errors: [],
        conflicts: scope === 'chat' ? [] : ['/w/b.txt'],
        deletedMessages: scope === 'code' ? 0 : removedMessages.length,
        removedMessages: scope === 'code' ? [] : removedMessages,
      };
    },
    async undoRollback(sessionId: string, turnId: string, credential?: unknown): Promise<RollbackResult> {
      rewinds.push(['undo', sessionId, turnId]);
      rewindCredentials.push(credential);
      return {
        ok: true,
        restored: ['/w/a.txt'],
        deleted: [],
        errors: [],
        conflicts: [],
        deletedMessages: 0,
        removedMessages: [],
      };
    },
  };
  const withdrawCheckpoint = host.provide.use(checkpoint, checkpointProvider as never);

  const plans = new Map<string, TodoItem[]>();
  host.provide.use(todoList, {
    get: async (sessionId: string) => plans.get(sessionId) ?? [],
    async clear(sessionId: string) {
      plans.delete(sessionId);
      await host.events.use.emit('todo:updated', sessionId, []);
    },
  });
  host.provide.use(authority, { isOwner: (p: string, u?: string) => p === 'webui' && u === 'console' } as never);
  // 网关的替身：turn/send、turn/continue 发的入站消息只有网关收，它不在时回 unsupported；消息经 inbound:message 发出，不调它
  const withdrawGateway = provideGateway(app);

  if (slowHistory) {
    // 改提供者交出的实例本身：业务句柄是转发句柄，在它上面改方法落不到提供者
    const mem = app.bind({ services }).services.use.get(memory)!;
    const read = mem.getFullHistory.bind(mem);
    mem.getFullHistory = async (sessionId, limit) => {
      if (limit !== 1) await gate.promise;
      return read(sessionId, limit);
    };
  }
  const gate = deferred();

  await app.plugins.register(
    adapterPlugin('onebot-a', { platform: 'onebot', canHandle: id => id.startsWith('onebot:10000:') }),
  );
  // 群 ROOM 是会话表里预置的房间记录（旧写法 id，记齐了平台、账号与聊天窗口）
  await seedRooms(host.memory.use, { [ROOM]: '群' });
  await app.plugins.register(sessionManagerPlugin, {});
  await app.plugins.register(sessionServerPlugin, {});
  if (app.plugins.getPlugin(sessionServerPlugin.name)?.state !== 'active') throw new Error('会话服务未激活');
  const sm = host.sessionManager.use;
  const archive = host.messageArchive.use;

  let turns = 0;
  /**
   * 开一轮：agent:turn:before 的默认动作一直未返回，用例经 inside 把动作放进这一轮的异步上下文里执行，
   * finish 发 agent:turn:after 收尾；finish('blocked') 是被下游拦下的一轮，不发 turn:after。
   */
  const openTurn = (sessionId: string, from: Partial<IncomingMessage> = {}) => {
    const turnId = `turn-${++turns}`;
    const room = sessionId.startsWith('onebot:');
    const message: IncomingMessage = {
      content: '<提问>',
      sessionId,
      platform: room ? 'onebot' : 'webui',
      userId: room ? '424242' : 'console',
      ...from,
    };
    const jobs: Array<{ run: () => unknown; done: ReturnType<typeof deferred<void>> }> = [];
    let wake = deferred();
    let finished: { outcome: Outcome | 'blocked' } | undefined;
    const ended = host.hooks.use.run(
      'agent:turn:before',
      { turnId, sessionId: message.sessionId, inputs: [{ message }] },
      async () => {
        for (;;) {
          for (let job = jobs.shift(); job; job = jobs.shift()) {
            try {
              await job.run();
              job.done.resolve(undefined);
            } catch (err) {
              job.done.reject(err);
            }
          }
          if (finished) break;
          await wake.promise;
          wake = deferred();
        }
        const { outcome } = finished;
        if (outcome !== 'blocked') {
          await host.hooks.use.run('agent:turn:after', {
            inputs: [{ message }],
            reply: '',
            outcome,
            sessionId,
            turnId,
          });
        }
      },
    );
    const inside = (run: () => unknown) => {
      const done = deferred();
      jobs.push({ run, done });
      wake.resolve();
      return done.promise;
    };
    const stream = (chunk: Omit<StreamChunkMessage, 'sessionId' | 'turnId' | 'platform'>) =>
      inside(() =>
        host.events.use.emit('outbound:stream', { sessionId, turnId, platform: message.platform, ...chunk }),
      );
    const tool = (
      phase: 'queued' | 'start' | 'end',
      callId: string,
      name: string,
      args: Record<string, unknown>,
      result?: string,
    ) =>
      inside(() =>
        host.events.use.emit('tool:execute', {
          sessionId,
          turnId,
          callId,
          platform: message.platform,
          toolName: name,
          args,
          phase,
          result,
        }),
      );
    return {
      turnId,
      message,
      inside,
      /** agent 在回合开头归档这条提问，带这一轮的回合 id 与进入方式 */
      ask: () => inside(() => archive.archiveIncoming(message, { turnId, entry: 'opened' })),
      text: (contentDelta: string) => stream({ contentDelta }),
      think: (reasoningDelta: string) => stream({ reasoningDelta }),
      /** 别的流式片段，如这次调用思考用的 token */
      stream,
      streamDone: (toolLimitReached = false) => stream({ done: true, toolLimitReached }),
      /** 模型正在生成第 index 个工具调用的参数，已生成 chars 个字 */
      generating: (callId: string, name: string, index = 0, chars = 0) =>
        stream({ toolCallProgress: { index, name, charsAccumulated: chars, callId } }),
      /** 交给了工具服务、还排在同一步里前面几次的后面 */
      toolQueued: (callId: string, name: string, args: Record<string, unknown> = {}) =>
        tool('queued', callId, name, args),
      toolStart: (callId: string, name: string, args: Record<string, unknown> = {}) =>
        tool('start', callId, name, args),
      toolEnd: (callId: string, name: string, result: string, args: Record<string, unknown> = {}) =>
        tool('end', callId, name, args, result),
      /**
       * 工具返回：agent 先跑 agent:tool:after（工具上下文带回合的中止信号），再发结束事件；返回随结果落库的元数据
       */
      toolReturns: async (
        callId: string,
        name: string,
        result: string,
        args: Record<string, unknown> = {},
        signal?: AbortSignal,
      ) => {
        const data = {
          name,
          result,
          toolCallContext: {
            sessionId,
            people: [{ platform: 'webui', userId: 'console' }],
            turnId,
            callId,
            signal,
          },
          metadata: {} as Record<string, unknown>,
        };
        await inside(() => host.hooks.use.run('agent:tool:after', data));
        await tool('end', callId, name, args, result);
        return data.metadata;
      },
      toolOutput: (callId: string, text: string) =>
        inside(() => host.events.use.emit('tool:output', { sessionId, turnId, callId, text })),
      /** 一次定稿校验（persona 等在这里决定要不要重试） */
      replyCheck: () => inside(() => host.hooks.use.run('agent:reply:before', { content: '', sessionId, attempt: 0 })),
      /** 模型回了一次（agent:llm:after）：之后开始的工具调用是这次回复发出的一批 */
      modelReplied: () =>
        inside(() => host.hooks.use.run('agent:llm:after', { response: { content: null }, messages: [] })),
      reply: (content: string, extra: Partial<OutgoingMessage> = {}) => {
        const out: OutgoingMessage = { content, sessionId, platform: message.platform, source: 'agent', ...extra };
        return inside(() => host.events.use.emit('outbound:message', out)).then(() => out);
      },
      /** 把消息写进存档（模拟 agent 落库），带这一轮的 turnId */
      save: (msg: Message) =>
        inside(() => archive.saveMessage(sessionId, { ...msg, metadata: { ...msg.metadata, turnId } })),
      finish: async (outcome: Outcome | 'blocked' = 'replied') => {
        finished = { outcome };
        wake.resolve();
        await ended;
      },
    };
  };

  return {
    app,
    host,
    sm,
    archive,
    /** 存储里的文件：键是完整的存储地址 */
    stored,
    plans,
    rewinds,
    rangeCalls,
    holdRange: (wait: Promise<void>) => {
      rangeHold = wait;
    },
    rewindCredentials,
    removedMessages,
    rewindable,
    openTurn,
    withdrawGateway,
    withdrawCheckpoint,
    releaseHistory: () => gate.resolve(),
    server: () => host.sessionProtocol.use,
    async reloadAndWatch() {
      await app.plugins.reload(sessionServerPlugin.name);
      const c = client(host.sessionProtocol.use);
      await c.init();
      await c.call('sessions/watch', {});
      return c;
    },
  };
}

/** 条目里与比对有关的部分：去掉 id、时间与回合 id */
function shape(item: SessionItem): Record<string, unknown> {
  const { itemId: _id, at: _at, turnId: _turn, ...rest } = item;
  return rest;
}

describe('订阅与快照', () => {
  it('快照：已结束回合的历史加在途回合已产出的条目；之后的推送接上，不重不漏', async () => {
    // 时钟停在同一毫秒：存档把这期间的各条往后错开，上一轮的回复比在途回合开始的时刻晚，在途的条目仍排在它之后
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const { server, sm, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });

    const earlier = openTurn(s.id, { content: '第一问' });
    await earlier.ask();
    await earlier.text('第一答');
    await earlier.replyCheck();
    await earlier.save({ role: 'assistant', content: '第一答', segments: [{ type: 'text', content: '第一答' }] });
    await earlier.reply('第一答');
    await earlier.finish('replied');

    const t = openTurn(s.id, { content: '第二问' });
    await t.ask();
    await t.think('想一想');
    await t.text('我来查');
    await t.toolStart('call-1', 'exec', { command: 'ls' });
    await t.toolOutput('call-1', 'a.txt\n');
    await t.save({
      role: 'assistant',
      content: '我来查',
      toolCalls: [{ id: 'm1', type: 'function', function: { name: 'exec', arguments: '{"command":"ls"}' } }],
    });

    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    expect(sub.snapshot.epoch).toEqual(expect.any(String));
    expect(sub.snapshot.session.id).toBe(s.id);
    // 在途回合落了库的提问与工具调用组不进历史，由在途条目给出；还没写下回合记录，回合条目在这一轮的最下面
    expect(sub.snapshot.items.map(shape)).toEqual([
      expect.objectContaining({ kind: 'user-message', text: '第一问' }),
      { kind: 'agent-message', text: '第一答', attachments: [] },
      expect.objectContaining({ kind: 'user-message', text: '第二问', entry: 'opened' }),
      { kind: 'reasoning', text: '想一想', durationMs: 0 },
      { kind: 'agent-message', text: '我来查', attachments: [] },
      {
        kind: 'tool-call',
        name: 'exec',
        args: { command: 'ls' },
        status: 'running',
        output: 'a.txt\n',
        batch: expect.any(String),
      },
      { kind: 'turn' },
    ]);

    await t.toolOutput('call-1', 'b.txt\n');
    await t.toolEnd('call-1', 'exec', '{"exitCode":0}', { command: 'ls' });
    // 工具结束之后管道里才到的输出不再接到卡片上：结果已经是正本
    await t.toolOutput('call-1', '迟到的输出');
    expect(
      c
        .notifications('item/delta')
        .filter(d => d.itemId === 'call-1')
        .map(d => d.text),
      '订阅之后的输出按增量推',
    ).toEqual(['b.txt\n']);
    await t.text('查好了');
    await t.replyCheck();
    await t.reply('查好了', { modelInfo: { provider: 'p', model: 'm', promptTokens: 1200, cachedPromptTokens: 800 } });
    await t.finish('replied');

    const items = c.timeline(s.id, sub);
    expect(new Set(items.map(i => i.itemId)).size, 'itemId 不重复').toBe(items.length);
    expect(items.slice(2).map(shape)).toEqual([
      expect.objectContaining({ kind: 'user-message', text: '第二问' }),
      { kind: 'reasoning', text: '想一想', durationMs: 0 },
      { kind: 'agent-message', text: '我来查', attachments: [] },
      {
        kind: 'tool-call',
        name: 'exec',
        args: { command: 'ls' },
        status: 'completed',
        output: 'a.txt\nb.txt\n',
        result: '{"exitCode":0}',
        durationMs: expect.any(Number),
        batch: expect.any(String),
      },
      {
        kind: 'agent-message',
        text: '查好了',
        attachments: [],
        model: { provider: 'p', model: 'm', promptTokens: 1200, cachedPromptTokens: 800 },
      },
      expect.objectContaining({ kind: 'turn', outcome: 'replied' }),
    ]);
    expect(items.find(i => i.kind === 'tool-call')?.itemId, 'tool-call 的 itemId 就是 callId').toBe('call-1');
    expect(items.slice(2).every(i => i.turnId === t.turnId)).toBe(true);
  });

  it('读历史期间发生的事：订阅回应之前不推这个会话的条目；之后补上，与历史重叠的按 itemId 合并，按读的期间她那一步落没落库排', async () => {
    const { server, sm, openTurn, archive, releaseHistory } = await setup({ slowHistory: true });
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    // 订阅之前已经在跑的一轮（定时任务开的）
    const running = openTurn(s.id, { source: 'scheduler', userId: undefined });
    await running.text('一半');
    // 订阅在这里拿到快照的 seq，读历史卡在闸口
    const subscribing = c.subscribe(s.id);
    await c.call('sessions/watch', {});

    // 读历史卡住的时候：在跑的那轮说完收尾，一条消息落库，排在它之后的一轮从头执行完毕（同一会话一轮接一轮）
    await running.text('，另一半');
    // 与在跑那轮已产出的条目错开一毫秒以上：在途条目按时间并进历史
    await new Promise(resolve => setTimeout(resolve, 5));
    await archive.archiveIncoming({ content: '插话', sessionId: s.id, platform: 'webui', userId: 'console' });
    await running.replyCheck();
    // agent 先写下回复再发出
    await running.save({ role: 'assistant', content: '一半，另一半' });
    await running.reply('一半，另一半');
    await new Promise(resolve => setTimeout(resolve, 5));
    await archive.archiveIncoming({ content: '又一句', sessionId: s.id, platform: 'webui', userId: 'console' });
    await running.finish('replied');
    const t = openTurn(s.id, { content: '提问' });
    await t.ask();
    await t.text('回答');
    await t.replyCheck();
    await t.save({ role: 'assistant', content: '回答', segments: [{ type: 'text', content: '回答' }] });
    await t.reply('回答');
    await t.finish('replied');

    releaseHistory();
    const sub = await subscribing;
    // 握手、订阅、监听依次发出，监听先回应，订阅的回应才是补推的起点。
    expect(c.frames[sub.from - 1].id).toBe(2);
    // 快照里在跑那轮的正文取在订阅那一刻，读历史期间的增量随后接上，不重复
    const items = c.timeline(s.id, sub);
    expect(new Set(items.map(i => i.itemId)).size, 'itemId 不重复').toBe(items.length);
    // 插话落库时在跑那轮的回复还没落库、又一句落库时已落库：插话排在回复之前、又一句排在它之后，与收尾之后的历史同序。两轮都没写
    // 回合记录（这里不经 agent），回合条目排在这一轮的最下面，在跑时落库的又一句也在它之前。后开的那一轮在订阅那一刻之后才开始：
    // 它的提问不进这份快照的历史，随推送出现
    expect(items.map(i => [i.kind, 'text' in i ? i.text : i.turnId])).toEqual([
      ['user-message', '插话'],
      ['agent-message', '一半，另一半'],
      ['user-message', '又一句'],
      ['turn', running.turnId],
      ['user-message', '提问'],
      ['agent-message', '回答'],
      ['turn', t.turnId],
    ]);
  });

  it('两条连接订阅同一会话：先后订阅，之后收到同样的推送，时间线一致', async () => {
    const { server, sm, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const a = client(server());
    const b = client(server());
    await a.init();
    await b.init();
    const subA = await a.subscribe(s.id);

    const t = openTurn(s.id);
    await t.ask();
    await t.text('一二');
    const subB = await b.subscribe(s.id);
    await t.text('三四');
    await t.toolStart('call-x', 'probe');
    await t.toolEnd('call-x', 'probe', 'ok');
    await t.replyCheck();
    await t.reply('三四');
    await t.finish('replied');

    const pushesAfterB = (frames: typeof a.frames) =>
      frames.filter(f => f.method?.startsWith('item/') && (f.params as { seq: number }).seq > subB.snapshot.seq);
    expect(pushesAfterB(a.frames)).toEqual(pushesAfterB(b.frames));
    expect(pushesAfterB(a.frames).length).toBeGreaterThan(0);
    expect(b.timeline(s.id, subB)).toEqual(a.timeline(s.id, subA));
  });

  it('快照带还在流式的条目：思考在想、她在说时订阅，streaming 里是那一条（之后还有增量与收尾推来）；流收尾之后订阅的没有', async () => {
    const { server, sm, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const t = openTurn(s.id);
    await t.ask();
    const subscribeNow = async () => {
      const c = client(server());
      await c.init();
      return (await c.subscribe(s.id)).snapshot;
    };
    const idOf = (items: SessionItem[], kind: SessionItem['kind']) => items.find(i => i.kind === kind)?.itemId;
    await t.think('想一想');
    const thinking = await subscribeNow();
    expect(thinking.streaming).toEqual([idOf(thinking.items, 'reasoning')]);
    await t.text('我来');
    const saying = await subscribeNow();
    expect(saying.streaming).toEqual([idOf(saying.items, 'agent-message')]);
    await t.streamDone();
    expect((await subscribeNow()).streaming).toEqual([]);
  });

  it.each([false, true])('取快照时会话被删，订阅回 not-found 且不请求用量（同 ID 重建 %s）', async recreate => {
    const { host, server, sm, archive, rewindable } = await setup();
    const { id } = await sm.ensureSession('fixed');
    await archive.saveMessage(id, { role: 'user', content: '删掉的提问' });
    const c = client(server());
    await c.init();
    const requests: string[] = [];
    host.events.use.on('token:request', event => void requests.push(event.sessionId));
    // 历史已经读到，最后一项回滚列表还没返回。
    const gate = deferred();
    rewindable.holds.push(gate.promise);
    const pending = c.fail('session/subscribe', { sessionId: id });
    await vi.waitFor(() => expect(rewindable.asked).toEqual([id]));
    await sm.deleteSession(id);
    if (recreate) await sm.ensureSession(id);
    gate.resolve();
    expect((await pending).data?.code).toBe('not-found');
    expect(requests).toEqual([]);
  });

  it('历史翻页等待期间按同一 ID 补建会话，读到的原会话内容回 not-found', async () => {
    const { app, server, sm } = await setup();
    const { id: sessionId } = await sm.ensureSession('fixed');
    const gate = deferred<Message[]>();
    app.bind({ services }).services.use.get(memory)!.getFullHistory = () => gate.promise;
    const c = client(server());
    await c.init();
    const pending = c.fail('session/history', { sessionId, before: '2' });
    await sm.deleteSession(sessionId);
    await sm.ensureSession(sessionId);
    gate.resolve([
      { role: 'user', content: '上一代的记录', timestamp: 1 },
      { role: 'user', content: '上一页', timestamp: 2 },
    ]);
    expect((await pending).data?.code).toBe('not-found');
  });

  it('取快照时连接关闭，服务不再发出用量请求', async () => {
    const { host, server, releaseHistory } = await setup({ slowHistory: true });
    const requests: string[] = [];
    host.events.use.on('token:request', event => void requests.push(event.sessionId));
    const c = client(server());
    await c.init();
    const pending = c.raw({ jsonrpc: '2.0', id: 2, method: 'session/subscribe', params: { sessionId: ROOM } });
    c.conn.close();
    releaseHistory();
    expect(await pending).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('读历史途中会话被删，即使后端读取失败也回 not-found', async () => {
    const { app, server, sm } = await setup();
    const mem = app.bind({ services }).services.use.get(memory)!;
    const gate = deferred<Message[]>();
    mem.getFullHistory = () => gate.promise;
    const c = client(server());
    await c.init();
    const pending = c.fail('session/subscribe', { sessionId: ROOM });
    await sm.deleteSession(ROOM);
    gate.reject(new Error('历史已删除'));
    expect((await pending).data?.code).toBe('not-found');
  });

  it('删除撤掉所有连接对这个会话的订阅，其他会话仍接收检查点更新', async () => {
    const { host, server, sm, rewindable } = await setup();
    const { id } = await sm.createSession();
    const clients = [client(server()), client(server())];
    for (const c of clients) {
      await c.init();
      await c.subscribe(id);
      await c.subscribe(ROOM);
    }
    await sm.deleteSession(id);
    rewindable.asked.length = 0;
    await host.events.use.emit('checkpoint:changed', {});
    await macrotask();
    expect(rewindable.asked).toEqual([ROOM]);
    for (const c of clients) expect(c.notifications('item/completed').map(p => p.sessionId)).toEqual([ROOM]);
  });

  it('回合中途重载，接手的实例在这一轮结束时通知订阅者重取一次快照', async () => {
    const { app, openTurn, server } = await setup();
    const turn = openTurn(ROOM);
    await turn.ask();
    expect(await app.plugins.reload(sessionServerPlugin.name)).toBe(true);
    const c = client(server());
    await c.init();
    await c.subscribe(ROOM);
    await turn.save({ role: 'assistant', content: '回复', metadata: { turnRecord: { outcome: 'replied' } } });
    await turn.reply('回复', { delivery: Promise.resolve({ ok: true }) });
    await turn.finish();
    expect(c.notifications('session/resync')).toMatchObject([{ sessionId: ROOM }]);
    expect((await c.subscribe(ROOM)).snapshot.items.map(item => item.kind)).toContain('turn');
  });

  it('epoch 每次启动换一个：会话服务重启后旧连接断开，新快照与之后的推送带新的 epoch', async () => {
    const { app, server, sm, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const a = client(server());
    await a.init();
    const first = await a.subscribe(s.id);

    await app.plugins.reload(sessionServerPlugin.name);
    expect(a.disconnects).toHaveLength(1);

    const b = client(server());
    await b.init();
    const second = await b.subscribe(s.id);
    expect(second.snapshot.epoch).not.toBe(first.snapshot.epoch);
    const t = openTurn(s.id);
    await t.text('x');
    await t.finish('silent');
    const pushes = b.notifications('item/completed');
    expect(pushes.length).toBeGreaterThan(0);
    expect(pushes.every(p => p.epoch === second.snapshot.epoch)).toBe(true);
  });

  it('一条连接订阅多个会话，各推各的；退订之后不再推送；订阅不存在的会话回 not-found', async () => {
    const { server, sm, openTurn } = await setup();
    const x = await sm.createSession({ name: 'X' });
    const y = await sm.createSession({ name: 'Y' });
    const c = client(server());
    await c.init();
    await c.subscribe(x.id);
    await c.subscribe(y.id);

    const tx = openTurn(x.id);
    await tx.text('给 X');
    await tx.finish('silent');
    const ty = openTurn(y.id);
    await ty.text('给 Y');
    await ty.finish('silent');
    const sessionsOf = () => new Set(c.notifications('item/completed').map(p => p.sessionId));
    expect(sessionsOf()).toEqual(new Set([x.id, y.id]));

    await c.call('session/unsubscribe', { sessionId: x.id });
    const seen = c.frames.length;
    const again = openTurn(x.id);
    await again.text('退订之后');
    await again.finish('silent');
    expect(c.frames.slice(seen).filter(f => f.method?.startsWith('item/'))).toEqual([]);
    expect((await c.fail('session/subscribe', { sessionId: 'session-nope' })).data?.code).toBe('not-found');
  });

  it('同一连接对同一会话连发两次订阅，先发的那次读历史失败：不撤掉后一次的订阅', async () => {
    const { app, server, sm, host } = await setup();
    const s = await sm.createSession({ name: 'S' });
    // 改提供者交出的实例本身：业务句柄是转发句柄，在它上面改方法落不到提供者
    const mem = app.bind({ services }).services.use.get(memory)!;
    const read = mem.getFullHistory.bind(mem);
    const gate = deferred();
    let reads = 0;
    mem.getFullHistory = async (sessionId, limit) => {
      if (++reads > 1) return read(sessionId, limit);
      await gate.promise;
      throw new Error('记忆后端正在换人');
    };
    const c = client(server());
    await c.init();
    const subscribe = (id: string) =>
      c.raw({ jsonrpc: '2.0', id, method: 'session/subscribe', params: { sessionId: s.id } });
    const first = subscribe('first');
    await subscribe('second');
    gate.resolve();
    await first;
    expect(c.frames.find(f => f.id === 'first')).toHaveProperty('error');
    expect(c.frames.find(f => f.id === 'second')).toHaveProperty('result');
    await host.events.use.emit('history:changed', { sessionId: s.id });
    expect(c.notifications('session/resync').map(p => p.sessionId)).toEqual([s.id]);
  });

  it('/clear 清掉消息历史：订阅这些会话的连接收到 session/resync；只清别的类型、会话已删除时不推', async () => {
    const { server, sm, host } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const t = await sm.createSession({ name: 'T' });
    const c = client(server());
    await c.init();
    await c.subscribe(s.id);
    await c.subscribe(t.id);
    const resynced = () => c.notifications('session/resync').map(p => p.sessionId);
    const clear = (data: Omit<HookContextMap['memory:clear'], 'results'>) =>
      host.hooks.use.run('memory:clear', { ...data, results: [] });

    await clear({ scope: 'session', sessionId: s.id, types: ['vector'] });
    expect(resynced(), '没清消息历史').toEqual([]);
    await clear({ scope: 'session', sessionId: s.id });
    expect(resynced()).toEqual([s.id]);
    await clear({ scope: 'all', types: ['context'] });
    expect(resynced().slice(1).sort()).toEqual([s.id, t.id].sort());
    // 删除会话也经 memory:clear 清它的数据：会话已不在，删除由会话列表的增量告知
    await sm.deleteSession(t.id);
    expect(resynced()).toHaveLength(3);
  });

  it('历史被改写（连对话一起回滚）：订阅这个会话的连接收到 session/resync', async () => {
    const { server, sm, host } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const other = await sm.createSession({ name: 'T' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    await host.events.use.emit('history:changed', { sessionId: other.id });
    await host.events.use.emit('history:changed', { sessionId: s.id });
    expect(c.notifications('session/resync')).toEqual([
      { sessionId: s.id, epoch: sub.snapshot.epoch, seq: expect.any(Number) },
    ]);
  });
});

describe('条目', () => {
  it('存档里的消息被改写（一到就记下的那一条补完）：按同一个 itemId 重推，订着的客户端原地换掉；推送标明只换已有的，客户端没有的不放', async () => {
    const { server, host, archive } = await setup();
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    const said: IncomingMessage = { content: '<到的时候>', sessionId: ROOM, platform: 'onebot', userId: '424242' };
    await archive.recordArrival(said);
    const [arrived] = c.timeline(ROOM, sub);
    await archive.archiveIncoming({ ...said, content: '<补完>' });
    expect(c.timeline(ROOM, sub).map(i => [i.itemId, 'text' in i ? i.text : i.kind])).toEqual([
      [arrived?.itemId, '<补完>'],
    ]);
    // 客户端没有的那一条（更早、没翻出的历史里的）：推送标明只换已有的
    await host.events.use.emit('memory:messages-rewritten', {
      sessionId: ROOM,
      messages: [{ role: 'user', content: '<更早的>', timestamp: 1, metadata: { platform: 'onebot', userId: '1' } }],
    });
    const pushed = c.frames.at(-1);
    expect(pushed).toMatchObject({ method: 'item/completed', params: { item: { itemId: '1' }, replace: true } });
    expect(c.timeline(ROOM, sub)).toHaveLength(1);
  });

  it('撤回通知指回被撤回的那一条：通知带 target（那一条的条目 id，记的不是数字的不带）；刷新后的历史一样', async () => {
    const { server, host, archive } = await setup();
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    await archive.saveMessage(ROOM, {
      role: 'user',
      content: '说错了',
      timestamp: Date.now(),
      metadata: { platform: 'onebot', userId: '7' },
    });
    const [said] = (await host.memory.use.getFullHistory(ROOM, Infinity)) as [Message & { timestamp: number }];
    const recall = (target: unknown) =>
      archive.archiveNotice?.({
        sessionId: ROOM,
        noticeType: 'group_recall',
        content: '[notice/group_recall] 阿七 撤回了一条消息',
        data: { [WellKnownMetadataKeys.RecallTarget]: target },
      });
    await recall(said.timestamp);
    await recall(String(said.timestamp));
    const items = c.timeline(ROOM, sub);
    expect(items.map(item => [item.kind, 'target' in item ? item.target : undefined])).toEqual([
      ['user-message', undefined],
      ['notice', String(said.timestamp)],
      ['notice', undefined],
    ]);
    expect(items[0]).toMatchObject({ itemId: String(said.timestamp), text: '说错了' });
    const fresh = client(server());
    await fresh.init();
    expect((await fresh.subscribe(ROOM)).snapshot.items, '刷新后的历史与实时推送一样').toEqual(items);
  });

  it('补存档补回的提问（存档记了 Backfilled 为 true）带 backfilled，别的提问（含记的不是 true 的）不带', async () => {
    const { server, archive } = await setup();
    await archive.saveMessage(ROOM, {
      role: 'user',
      content: '离线时说的',
      timestamp: Date.now(),
      metadata: { platform: 'onebot', userId: '7', [WellKnownMetadataKeys.Backfilled]: true },
    });
    await archive.saveMessage(ROOM, {
      role: 'user',
      content: '当时收到的',
      timestamp: Date.now(),
      metadata: { platform: 'onebot', userId: '7' },
    });
    await archive.saveMessage(ROOM, {
      role: 'user',
      content: '记的不是 true',
      timestamp: Date.now(),
      metadata: { platform: 'onebot', userId: '7', [WellKnownMetadataKeys.Backfilled]: 'yes' },
    });
    const fresh = client(server());
    await fresh.init();
    const items = (await fresh.subscribe(ROOM)).snapshot.items;
    expect(items.map(item => [item.kind, 'backfilled' in item ? item.backfilled : undefined])).toEqual([
      ['user-message', true],
      ['user-message', undefined],
      ['user-message', undefined],
    ]);
  });

  it('没一到就记的那一条在附件识别落定之后补上落盘的地址与识别描述：按同一个 itemId 重推，订着的客户端原地换掉', async () => {
    const { server, sm, host, archive } = await setup();
    const landed = 'data:/images/s/media/cat.png';
    const recognized = deferred<void>();
    // 媒体服务的替身：识别落定时把内联交来的图落了盘（地址写在附件的 ref 上），识别出的描述写在附件上，描述位带上它们
    host.provide.use(media, {
      async processMessage(message: IncomingMessage) {
        await recognized.promise;
        message.attachments = message.attachments?.map(a => ({
          ...a,
          ref: landed,
          description: '一只橘猫',
          descriptionReused: true,
        }));
        message._attachmentDescriptions = [`[图片: 一只橘猫 | ref:${landed}]`];
        return { total: 1, successCount: 1, items: [{ kind: 'image', description: '一只橘猫' }] };
      },
    } as never);
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    await archive.archiveIncoming({
      content: '看看这个',
      sessionId: s.id,
      platform: 'webui',
      userId: 'console',
      attachments: [{ kind: 'image', name: 'cat.png', data: 'data:image/png;base64,AAAA' }],
    });
    const [asked] = c.timeline(s.id, sub);
    expect(asked).toMatchObject({ kind: 'user-message', attachments: [{ kind: 'image', name: 'cat.png' }] });
    expect((asked as { attachments: Array<{ src?: string }> }).attachments[0].src).toBeUndefined();

    recognized.resolve();
    await vi.waitFor(() =>
      expect(c.timeline(s.id, sub).map(shape)).toEqual([
        {
          kind: 'user-message',
          text: '看看这个',
          attachments: [
            { kind: 'image', name: 'cat.png', src: landed, description: '一只橘猫', descriptionReused: true },
          ],
          speaker: { platform: 'webui', userId: 'console', owner: true },
        },
      ]),
    );
    expect(c.timeline(s.id, sub).map(item => item.itemId)).toEqual([asked?.itemId]);
  });

  it('首次订阅看到的存档也参与补记判定，补写更早的消息时重取快照', async () => {
    const { host, server } = await setup();
    const c = client(server());
    await c.init();
    const save = async (content: string, timestamp: number) => {
      const message: Message = { role: 'user', content, timestamp };
      await host.memory.use.saveMessage(ROOM, message);
      return { sessionId: ROOM, message };
    };
    await save('甲', 100);
    await save('丙', 300);
    expect((await c.subscribe(ROOM)).snapshot.items.map(i => i.itemId)).toEqual(['100', '300']);
    await host.events.use.emit('message-archive:written', await save('乙', 200));
    expect(c.notifications('session/resync')).toHaveLength(1);
    expect((await c.subscribe(ROOM)).snapshot.items.map(i => i.itemId)).toEqual(['100', '200', '300']);
  });

  it('工具结果随调用前移，快照的补记判定仍看最晚的存档时间', async () => {
    const { host, server } = await setup();
    const c = client(server());
    await c.init();
    const save = (message: Message) => host.memory.use.saveMessage(ROOM, message);
    await save({
      role: 'assistant',
      timestamp: 100,
      content: null,
      metadata: { turnId: 't' },
      toolCalls: [{ id: 'm', type: 'function', function: { name: 'query', arguments: '{}' } }],
    });
    await save({ role: 'user', timestamp: 200, content: '群消息' });
    await save({
      role: 'tool',
      timestamp: 400,
      content: 'ok',
      toolCallId: 'm',
      metadata: { turnId: 't', callId: 'c', turnRecord: { outcome: 'silent' } },
    });
    expect((await c.subscribe(ROOM)).snapshot.items.map(i => i.kind)).toEqual(['tool-call', 'turn', 'user-message']);
    await host.events.use.emit('message-archive:written', {
      sessionId: ROOM,
      message: { role: 'user', content: '补记', timestamp: 300 },
    });
    expect(c.notifications('session/resync')).toHaveLength(1);
  });

  it('快照读到的时间早于刚推送的消息时，不回退补记判定的位置', async () => {
    const { host, server } = await setup();
    const c = client(server());
    await c.init();
    await host.memory.use.saveMessage(ROOM, { role: 'user', content: '甲', timestamp: 100 });
    const written = (timestamp: number) =>
      host.events.use.emit('message-archive:written', {
        sessionId: ROOM,
        message: { role: 'user', content: '群消息', timestamp },
      });
    await written(300);
    await c.subscribe(ROOM);
    await written(200);
    expect(c.notifications('session/resync')).toHaveLength(1);
  });

  it('回复带坏回合记录时，随后的群消息仍排在未收尾的回合条目之前', async () => {
    const { openTurn, server, archive } = await setup();
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    const turn = openTurn(ROOM);
    await turn.save({ role: 'assistant', content: '回复', metadata: { turnRecord: false } });
    await archive.saveMessage(ROOM, { role: 'user', content: '群消息' });
    expect(c.timeline(ROOM, sub).map(i => i.kind)).toEqual(['agent-message', 'user-message', 'turn']);
    await turn.finish('replied');
  });

  it('在途回合收到带坏回合记录的提问，实时与快照都保留提问', async () => {
    const { openTurn, server } = await setup();
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    const turn = openTurn(ROOM);
    await turn.save({ role: 'user', content: '提问', metadata: { turnRecord: false } });
    const questions = (items: SessionItem[]) => items.flatMap(i => (i.kind === 'user-message' ? [i.text] : []));
    expect(questions(c.timeline(ROOM, sub))).toEqual(['提问']);
    await turn.finish('silent');
    expect(questions((await c.subscribe(ROOM)).snapshot.items)).toEqual(['提问']);
  });

  it('清消息历史时还在判定里的一句，之后进了一轮、补记在它到的位置（早于已推出的条目）：订着的连接收到 session/resync，重取的历史按到的先后', async () => {
    const { server, host, archive } = await setup();
    const c = client(server());
    await c.init();
    await c.subscribe(ROOM);
    const said = (content: string): IncomingMessage => ({
      content,
      sessionId: ROOM,
      platform: 'onebot',
      userId: '424242',
    });
    const first = said('<甲>');
    await archive.recordArrival(first);
    const data: HookContextMap['memory:clear'] = { scope: 'session', sessionId: ROOM, results: [] };
    await host.hooks.use.run('memory:clear', data, async () => {
      await host.memory.use.clearSession(ROOM);
      data.results.push({ source: 'memory', type: 'context', success: true, message: '' });
    });
    const later = said('<乙>');
    await archive.recordArrival(later);
    await archive.archiveIncoming(later);
    const resynced = () => c.notifications('session/resync').length;
    const before = resynced();
    await archive.archiveIncoming(first, { turnId: 't1', entry: 'opened' });
    expect(resynced()).toBe(before + 1);
    const { items } = await c.call('session/history', { sessionId: ROOM });
    expect(items.map(i => ('text' in i ? i.text : i.kind))).toEqual(['<甲>', '<乙>']);
  });

  it('turn：开始时推出，带这一轮的来源（真人消息开的没有），结束带结局；被下游拦下、没有结局的一轮按 silent 收尾', async () => {
    const { server, openTurn } = await setup();
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    const human = openTurn(ROOM, { nickname: '小明' });
    await vi.waitFor(() => expect(c.timeline(ROOM, sub).map(shape)).toEqual([{ kind: 'turn' }]));
    await human.finish('blocked');
    const scheduled = openTurn(ROOM, { source: 'scheduler', userId: undefined });
    await scheduled.finish('silent');
    expect(c.timeline(ROOM, sub).map(shape)).toEqual([
      { kind: 'turn', outcome: 'silent' },
      { kind: 'turn', source: 'scheduler', outcome: 'silent' },
    ]);
  });

  it('思考：想完时带用时（第一段到最后一段思考文字到的间隔）；这次调用思考用的 token 之后才到，记在最近的一段思考上，想完了的再推一次、还在想的随想完推出', async () => {
    const clock = { now: 1000 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const { server, sm, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const thoughts = () =>
      c.timeline(s.id, sub).flatMap(i => (i.kind === 'reasoning' ? [[i.text, i.durationMs, i.tokens]] : []));
    const pushed = () =>
      c
        .notifications('item/completed')
        .flatMap(({ item }) => (item.kind === 'reasoning' ? [[item.text, item.durationMs, item.tokens]] : []));

    const t = openTurn(s.id);
    await t.ask();
    await t.think('先查');
    clock.now = 1800;
    await t.think('一下');
    expect(thoughts(), '还在想：没有用时').toEqual([['先查一下', undefined, undefined]]);
    clock.now = 2500;
    await t.text('查到了');
    expect(thoughts(), '用时到最后一段思考，不到正文开始').toEqual([['先查一下', 800, undefined]]);
    await t.stream({ reasoningTokens: 42 });
    expect(pushed()).toEqual([
      ['先查一下', 800, undefined],
      ['先查一下', 800, 42],
    ]);

    clock.now = 3000;
    await t.think('再想想');
    clock.now = 3300;
    await t.think('就这样');
    await t.stream({ reasoningTokens: 7 });
    expect(pushed(), '还在想的不另推').toHaveLength(2);
    clock.now = 4000;
    await t.replyCheck();
    expect(thoughts()).toEqual([
      ['先查一下', 800, 42],
      ['再想想就这样', 300, 7],
    ]);
    await t.finish('silent');
  });

  it('看不到文字的思考：开始时推出一条空文字的思考，结束时收尾、用时从开始到结束；之后到的 token 照常记上再推一次', async () => {
    const clock = { now: 1000 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const { server, sm, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const thoughts = () =>
      c.timeline(s.id, sub).flatMap(i => (i.kind === 'reasoning' ? [[i.text, i.durationMs, i.tokens]] : []));
    const started = () =>
      c.notifications('item/started').flatMap(({ item }) => (item.kind === 'reasoning' ? [item.text] : []));

    const t = openTurn(s.id);
    await t.ask();
    await t.stream({ hiddenReasoning: 'start' });
    expect(started()).toEqual(['']);
    expect(thoughts(), '还在想：没有用时').toEqual([['', undefined, undefined]]);
    clock.now = 2200;
    await t.stream({ hiddenReasoning: 'end' });
    expect(thoughts(), '想完：用时到结束').toEqual([['', 1200, undefined]]);
    clock.now = 2500;
    await t.text('查到了');
    await t.stream({ reasoningTokens: 42 });
    expect(thoughts()).toEqual([['', 1200, 42]]);
    await t.finish('silent');
  });

  it('看不到文字的思考没等到结束回合就停了：用时算到停下时', async () => {
    const clock = { now: 1000 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const { server, sm, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);

    const t = openTurn(s.id);
    await t.ask();
    await t.stream({ hiddenReasoning: 'start' });
    clock.now = 4000;
    await t.finish('aborted');
    const thoughts = c.timeline(s.id, sub).flatMap(i => (i.kind === 'reasoning' ? [[i.text, i.durationMs]] : []));
    expect(thoughts).toEqual([['', 3000]]);
  });

  it.each([true, false])('正文之间穿插思考，实时条目与在途快照按历史分段且不重复（房间 %s）', async room => {
    const { server, sm, openTurn } = await setup();
    const sessionId = room ? ROOM : (await sm.createSession()).id;
    const c = client(server());
    await c.init();
    const live = await c.subscribe(sessionId);
    const t = openTurn(sessionId);
    await t.text('甲');
    await t.think('思考');
    await t.text('乙');
    await t.replyCheck();
    await t.streamDone();
    await t.save({
      role: 'assistant',
      content: '甲乙',
      metadata: { turnRecord: { outcome: 'replied' } },
      segments: [
        { type: 'text', content: '甲' },
        { type: 'reasoning_text', content: '思考' },
        { type: 'text', content: '乙' },
      ],
    });
    await t.reply('甲乙', { delivery: Promise.resolve({ ok: true }) });
    const during = (await c.subscribe(sessionId)).snapshot;
    await t.finish();
    const texts = (items: SessionItem[]) => items.flatMap(i => (i.kind === 'agent-message' ? [shape(i)] : []));
    const history = texts((await c.call('session/history', { sessionId })).items);
    expect(history.map(item => item.text)).toEqual(['甲', '乙']);
    expect(texts(c.timeline(sessionId, live))).toEqual(history);
    expect(texts(during.items)).toEqual(history);
  });

  it('她的回复带结构化输出的信封：流式时是原样，回复发出时换成发往平台的正文、raw 带信封原样（回复之前说的别的话不带）；刷新后的快照与历史里同样是存档记的可见正文与信封', async () => {
    const { server, sm, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const envelope = '{"mood":"平静","message":"你好呀"}';
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const said = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'agent-message' ? [i.raw === undefined ? i.text : [i.text, i.raw]] : []));

    const t = openTurn(s.id);
    await t.ask();
    await t.text(envelope);
    expect(said(c.timeline(s.id, sub))).toEqual([envelope]);
    await t.replyCheck();
    await t.save({
      role: 'assistant',
      content: envelope,
      segments: [{ type: 'text', content: envelope }],
      metadata: { [WellKnownMetadataKeys.VisibleContent]: '你好呀' },
    });
    await t.reply('你好呀');
    await t.finish('replied');
    expect(said(c.timeline(s.id, sub))).toEqual([['你好呀', envelope]]);

    const again = client(server());
    await again.init();
    expect(said((await again.subscribe(s.id)).snapshot.items)).toEqual([['你好呀', envelope]]);
    expect(said((await again.call('session/history', { sessionId: s.id })).items)).toEqual([['你好呀', envelope]]);

    const u = openTurn(s.id);
    await u.ask();
    await u.replyCheck();
    await u.save({
      role: 'assistant',
      content: '{"message":"在"}',
      metadata: { [WellKnownMetadataKeys.VisibleContent]: '在' },
    });
    expect(c.timeline(s.id, sub)).toContainEqual(expect.objectContaining({ kind: 'agent-message', text: '在' }));
    await u.reply('在');
    await u.finish('replied');
    const v = openTurn(s.id);
    await v.ask();
    await v.text('来了');
    await v.replyCheck();
    await v.save({ role: 'assistant', content: '来了', segments: [{ type: 'text', content: '来了' }] });
    await v.reply('来了');
    await v.finish('replied');
    expect(said(c.timeline(s.id, sub)).slice(1)).toEqual([['在', '{"message":"在"}'], '来了']);

    // 回复之前另说过一段的一轮（中间隔着思考）：信封只挂在回复那一版上
    const w = openTurn(s.id);
    await w.ask();
    await w.text('先查一下');
    await w.think('想想');
    await w.text('{"message":"查到了"}');
    await w.replyCheck();
    await w.save({
      role: 'assistant',
      content: '{"message":"查到了"}',
      segments: [{ type: 'text', content: '{"message":"查到了"}' }],
      metadata: { [WellKnownMetadataKeys.VisibleContent]: '查到了' },
    });
    await w.reply('查到了');
    await w.finish('replied');
    expect(said(c.timeline(s.id, sub)).slice(3)).toEqual(['先查一下', ['查到了', '{"message":"查到了"}']]);
  });

  /** 人设服务的替身：structured 里的会话的回复经结构化输出；asked 记下每次问的会话与平台 */
  const structuredPersona = (host: Awaited<ReturnType<typeof setup>>['host'], structured: readonly string[]) => {
    const asked: PersonaSessionOptions[] = [];
    host.provide.use(persona, {
      getSystemPrompt: () => '',
      getPersonaName: () => '',
      getReplyReader: (options: PersonaSessionOptions = {}) => {
        asked.push(options);
        const read = (content: string) => ({ content, visibleContent: content, archiveContent: content });
        return structured.includes(options.sessionId ?? '') ? read : undefined;
      },
    });
    return asked;
  };
  /** 她说的话：正文与 pending */
  const pendingOf = (items: SessionItem[]) =>
    items.flatMap(i => (i.kind === 'agent-message' ? [[i.text, i.pending]] : []));

  it('结构化输出的一轮：她说的话成为回复之前带 pending（流式中、定稿校验之后、这时取的快照里都带），发出时换成正文、去掉它；开轮时按这一轮的会话与平台问人设服务，回复不经结构化输出的会话不带、重试丢掉的那版收起时不再推', async () => {
    const { server, sm, host, openTurn } = await setup();
    const s = await sm.createSession({ name: '结构化' });
    const plain = await sm.createSession({ name: '纯文本' });
    const asked = structuredPersona(host, [s.id]);
    const envelope = '{"message":"你好呀"}';
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);

    const t = openTurn(s.id);
    await t.ask();
    await t.text('{"message":');
    await t.text('"你好呀"}');
    expect(pendingOf(c.timeline(s.id, sub))).toEqual([[envelope, true]]);
    await t.replyCheck();
    expect(pendingOf(c.timeline(s.id, sub))).toEqual([[envelope, true]]);
    const midway = client(server());
    await midway.init();
    expect(pendingOf((await midway.subscribe(s.id)).snapshot.items)).toEqual([[envelope, true]]);
    await t.save({
      role: 'assistant',
      content: envelope,
      segments: [{ type: 'text', content: envelope }],
      metadata: { [WellKnownMetadataKeys.VisibleContent]: '你好呀' },
    });
    await t.reply('你好呀');
    expect(pendingOf(c.timeline(s.id, sub))).toEqual([['你好呀', undefined]]);
    await t.finish('replied');

    const other = await c.subscribe(plain.id);
    const p = openTurn(plain.id);
    await p.text('第一版');
    await p.replyCheck();
    await p.text('第二版');
    expect(pendingOf(c.timeline(plain.id, other))).toEqual([
      ['第一版', undefined],
      ['第二版', undefined],
    ]);
    await p.replyCheck();
    await p.reply('第二版');
    await p.finish('replied');
    const [dropped] = c.timeline(plain.id, other).filter(i => i.kind === 'agent-message');
    expect(c.notifications('item/completed').filter(({ item }) => item.itemId === dropped.itemId)).toHaveLength(1);
    expect(asked).toEqual([
      { sessionId: s.id, platform: 'webui' },
      { sessionId: plain.id, platform: 'webui' },
    ]);
  });

  it('结构化输出的一轮里没成为回复的话，收起时去掉 pending、正文留原样（同历史）：工具调用之前说的、重试丢掉的、没回复就收尾的一轮里说的；房间里同样', async () => {
    const { server, sm, host, openTurn } = await setup();
    const s = await sm.createSession({ name: '结构化' });
    structuredPersona(host, [s.id, ROOM]);
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const room = await c.subscribe(ROOM);

    const t = openTurn(s.id);
    await t.text('{"message":"先查一下"}');
    await t.generating('call-1', 'exec');
    expect(pendingOf(c.timeline(s.id, sub)), '生成参数时还是候选的回复').toEqual([['{"message":"先查一下"}', true]]);
    await t.toolStart('call-1', 'exec');
    await t.toolEnd('call-1', 'exec', 'ok');
    await t.text('{"message":"第一版"');
    await t.replyCheck();
    await t.text('{"message":"第二版"}');
    await t.replyCheck();
    await t.reply('第二版');
    await t.finish('replied');
    const quiet = openTurn(s.id);
    await quiet.text('{"message":""}');
    await quiet.replyCheck();
    await quiet.finish('silent');
    expect(pendingOf(c.timeline(s.id, sub))).toEqual([
      ['{"message":"先查一下"}', undefined],
      ['{"message":"第一版"', undefined],
      ['第二版', undefined],
      ['{"message":""}', undefined],
    ]);
    expect(
      c.timeline(s.id, sub).filter(i => i.kind === 'agent-message' && i.undelivered),
      '不是房间的会话不标没发出',
    ).toEqual([]);

    const retried = openTurn(ROOM);
    await retried.text('{"message":"第一版"');
    await retried.replyCheck();
    await retried.text('{"message":"第二版"}');
    await retried.replyCheck();
    await retried.reply('第二版');
    await retried.finish('replied');
    expect(pendingOf(c.timeline(ROOM, room))).toEqual([
      ['{"message":"第一版"', undefined],
      ['第二版', undefined],
    ]);
  });

  it('房间里没发出去的标「未发出」：没过定稿校验的那版写原因（这一版是空的另出一条通知）、静默结束的、平台没收下的；owner 自己的会话不标', async () => {
    const { server, sm, host, openTurn } = await setup();
    const mine = await sm.createSession({ name: '我的' });
    host.events.use.on('outbound:message', msg => {
      if (msg.sessionId === ROOM && !msg.delivery)
        msg.delivery = Promise.resolve({ ok: false, error: '发送失败：群已解散' });
    });
    const c = client(server());
    await c.init();
    const room = await c.subscribe(ROOM);
    const own = await c.subscribe(mine.id);

    const retried = openTurn(ROOM);
    await retried.text('第一版');
    await retried.replyCheck();
    await retried.stream({ rejected: '缺失字段：mood' });
    await retried.text('第二版');
    await retried.replyCheck();
    await retried.reply('第二版');
    await retried.finish('replied');

    const emptied = openTurn(ROOM);
    await emptied.text('第一版不合格');
    await emptied.replyCheck();
    await emptied.stream({ rejected: 'JSON 解析失败' });
    await emptied.replyCheck();
    await emptied.stream({ rejected: '回复是空的' });
    await emptied.finish('silent');

    const quiet = openTurn(ROOM);
    await quiet.text('想说又没说');
    await quiet.replyCheck();
    await quiet.finish('silent');

    await vi.waitFor(() => {
      const messages = c.timeline(ROOM, room).filter(i => i.kind === 'agent-message');
      expect(messages.map(m => [m.text, m.kind === 'agent-message' && m.undelivered?.reason])).toEqual([
        ['第一版', '没有发出：缺失字段：mood'],
        ['第二版', expect.stringContaining('群已解散')],
        ['第一版不合格', '没有发出：JSON 解析失败'],
        ['想说又没说', expect.stringContaining('静默')],
      ]);
      expect(
        c.timeline(ROOM, room).flatMap(i => (i.kind === 'notice' && i.topic === 'rejected' ? [i.text] : [])),
      ).toEqual(['有一版回复是空的，没有发出：回复是空的']);
    });

    const ownTurn = openTurn(mine.id);
    await ownTurn.text('只给自己看');
    await ownTurn.replyCheck();
    await ownTurn.stream({ rejected: 'JSON 解析失败' });
    await ownTurn.replyCheck();
    await ownTurn.stream({ rejected: '回复是空的' });
    await ownTurn.finish('silent');
    const ownMessages = c.timeline(mine.id, own).filter(i => i.kind === 'agent-message');
    expect(ownMessages).toHaveLength(1);
    expect(ownMessages[0]).not.toHaveProperty('undelivered');
    expect(c.timeline(mine.id, own).filter(i => i.kind === 'notice')).toEqual([]);
  });

  it('房间里分条只发出了一部分的回复标「只发出了前 K 条」，不套「没有发出」', async () => {
    const { server, host, openTurn } = await setup();
    host.events.use.on('outbound:message', msg => {
      if (msg.sessionId === ROOM && !msg.delivery)
        msg.delivery = Promise.resolve({ ok: false, error: '<占位原因>', sentPieces: 1 });
    });
    const c = client(server());
    await c.init();
    const room = await c.subscribe(ROOM);
    const turn = openTurn(ROOM);
    await turn.text('第一条。第二条。');
    await turn.replyCheck();
    await turn.reply('第一条。第二条。');
    await turn.finish('replied');
    await vi.waitFor(() => {
      const messages = c.timeline(ROOM, room).filter(i => i.kind === 'agent-message');
      expect(messages.map(m => m.kind === 'agent-message' && m.undelivered?.reason)).toEqual([
        '只发出了前 1 条：<占位原因>',
      ]);
    });
  });

  it('房间里结果未知的回复标「可能已经发出，没等到平台确认」，不套「没有发出」', async () => {
    const { server, host, openTurn } = await setup();
    host.events.use.on('outbound:message', msg => {
      if (msg.sessionId === ROOM && !msg.delivery)
        msg.delivery = Promise.resolve({ ok: false, error: '<占位原因>', unconfirmed: true });
    });
    const c = client(server());
    await c.init();
    const room = await c.subscribe(ROOM);
    const turn = openTurn(ROOM);
    await turn.text('回复');
    await turn.replyCheck();
    await turn.reply('回复');
    await turn.finish('replied');
    await vi.waitFor(() => {
      const messages = c.timeline(ROOM, room).filter(i => i.kind === 'agent-message');
      expect(messages.map(m => m.kind === 'agent-message' && m.undelivered?.reason)).toEqual([
        '可能已经发出，没等到平台确认：<占位原因>',
      ]);
    });
  });

  it('房间里工具调用之前说的话没有发进群，标「未发出」；之后的回复照常；重新订阅后历史里同样标出', async () => {
    const { server, sm, host, openTurn } = await setup();
    const mine = await sm.createSession({ name: '我的' });
    host.events.use.on('outbound:message', msg => {
      if (msg.sessionId === ROOM && !msg.delivery) msg.delivery = Promise.resolve({ ok: true });
    });
    const c = client(server());
    await c.init();
    const room = await c.subscribe(ROOM);
    const own = await c.subscribe(mine.id);

    const replied = openTurn(ROOM);
    await replied.ask();
    await replied.text('我先查一下');
    await replied.toolStart('call-a', 'probe');
    await replied.toolEnd('call-a', 'probe', 'ok');
    await replied.text('查好了');
    await replied.replyCheck();
    await replied.save({
      role: 'assistant',
      content: '查好了',
      segments: [
        { type: 'text', content: '我先查一下' },
        { type: 'tool_call', name: 'probe', args: {}, result: 'ok', callId: 'call-a' },
        { type: 'text', content: '查好了' },
      ],
    });
    await replied.reply('查好了');
    await replied.finish('replied');

    const quiet = openTurn(ROOM);
    await quiet.ask();
    await quiet.text('我再看看');
    await quiet.toolStart('call-b', 'probe');
    await quiet.toolEnd('call-b', 'probe', 'ok');
    await quiet.save({
      role: 'assistant',
      content: '我再看看',
      toolCalls: [{ id: 'm-b', type: 'function', function: { name: 'probe', arguments: '{}' } }],
    });
    await quiet.save({ role: 'tool', content: 'ok', toolCallId: 'm-b', metadata: { callId: 'call-b' } });
    await quiet.finish('silent');

    const said = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'agent-message' ? [[i.text, i.undelivered?.reason]] : []));
    const expected = [
      ['我先查一下', expect.stringContaining('调用工具之前')],
      ['查好了', undefined],
      ['我再看看', expect.stringContaining('调用工具之前')],
    ];
    expect(said(c.timeline(ROOM, room))).toEqual(expected);
    const fresh = client(server());
    await fresh.init();
    const { snapshot } = await fresh.subscribe(ROOM);
    expect(
      snapshot.items.some(i => i.kind === 'turn'),
      '两轮都已收尾，快照全部出自历史',
    ).toBe(false);
    expect(said(snapshot.items)).toEqual(expected);

    const ownTurn = openTurn(mine.id);
    await ownTurn.text('我先查一下');
    await ownTurn.toolStart('call-c', 'probe');
    await ownTurn.finish('silent');
    expect(said(c.timeline(mine.id, own))).toEqual([['我先查一下', undefined]]);
  });

  it('房间的子会话没有窗口：她在里面说的话不交给平台，都不标「未发出」，重新订阅后历史里一样；房间本身照旧标', async () => {
    const { server, sm, openTurn } = await setup();
    const task = await sm.createChildSession(ROOM, { name: '<子会话>' });
    const c = client(server());
    await c.init();
    const room = await c.subscribe(ROOM);
    const sub = await c.subscribe(task.id);
    const said = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'agent-message' ? [[i.text, i.undelivered?.reason]] : []));

    const inTask = openTurn(task.id, { platform: 'onebot', userId: `parent:${ROOM}`, source: 'subtask' });
    await inTask.ask();
    await inTask.text('我先查一下');
    await inTask.toolStart('call-a', 'probe');
    await inTask.toolEnd('call-a', 'probe', 'ok');
    await inTask.text('查好了');
    await inTask.replyCheck();
    await inTask.save({
      role: 'assistant',
      content: '查好了',
      segments: [
        { type: 'text', content: '我先查一下' },
        { type: 'tool_call', name: 'probe', args: {}, result: 'ok', callId: 'call-a' },
        { type: 'text', content: '查好了' },
      ],
    });
    await inTask.reply('查好了');
    await inTask.finish('replied');

    // 对照：房间本身的回复没有适配器接手，标出原因；它标出来时，子会话那一轮的送达结果也早已结算
    const inRoom = openTurn(ROOM);
    await inRoom.text('群里的回复');
    await inRoom.replyCheck();
    await inRoom.reply('群里的回复');
    await inRoom.finish('replied');
    await vi.waitFor(() =>
      expect(said(c.timeline(ROOM, room))).toEqual([['群里的回复', expect.stringContaining('没有平台适配器接手')]]),
    );

    const expected = [
      ['我先查一下', undefined],
      ['查好了', undefined],
    ];
    expect(said(c.timeline(task.id, sub))).toEqual(expected);
    const fresh = client(server());
    await fresh.init();
    expect(said((await fresh.subscribe(task.id)).snapshot.items)).toEqual(expected);
  });

  it.each([
    'session',
    'all',
    'delete',
  ] as const)('清空历史或删除会话后丢弃等待回执的回合和迟到的失败通知（%s）', async scope => {
    const { host, sm, server, openTurn } = await setup();
    const c = client(server());
    await c.init();
    const delivery = deferred<OutboundDeliveryResult>();
    const turn = openTurn(ROOM);
    await turn.save({ role: 'assistant', content: '回复', metadata: { turnRecord: { outcome: 'replied' } } });
    await turn.reply('回复', { delivery: delivery.promise });
    await turn.finish('replied');
    if (scope !== 'all') {
      expect((await c.subscribe(ROOM)).snapshot.items.map(i => i.kind)).toEqual(['agent-message', 'turn']);
    }
    if (scope === 'delete') await sm.deleteSession(ROOM);
    else {
      const data: HookContextMap['memory:clear'] = {
        scope,
        sessionId: scope === 'session' ? ROOM : undefined,
        results: [],
      };
      await host.hooks.use.run('memory:clear', data, async () => {
        await host.memory.use.clearSession(ROOM);
        data.results.push({ source: 'memory', type: 'context', success: true, message: '' });
      });
      expect((await c.subscribe(ROOM)).snapshot.items).toEqual([]);
    }
    const before = c.notifications('item/completed').length;
    delivery.resolve({ ok: false, error: '未送达' });
    await macrotask();
    expect(c.notifications('item/completed')).toHaveLength(before);
  });

  it('清别的会话或清理失败保留回执，清空本会话才撤掉回执的等待计时器', async () => {
    const { host, sm, openTurn } = await setup();
    const other = await sm.createSession();
    const delivery = deferred<OutboundDeliveryResult>();
    const turn = openTurn(ROOM);
    await turn.reply('回复', { delivery: delivery.promise });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clear = (sessionId: string, success: boolean) =>
      host.hooks.use.run('memory:clear', {
        scope: 'session',
        sessionId,
        types: ['context'],
        results: [{ source: 'memory', type: 'context', success, message: '' }],
      });
    await turn.finish('replied');
    const waiting = vi.getTimerCount();
    await clear(other.id, true);
    await clear(ROOM, false);
    expect(vi.getTimerCount()).toBe(waiting);
    await clear(ROOM, true);
    expect(vi.getTimerCount()).toBe(waiting - 1);
    delivery.resolve({ ok: true });
  });

  it('清空时撤掉已结束回合的全部等待，平台已返回但还没处理的回执不推送', async () => {
    const pushed: string[] = [];
    const timeline = createTimeline({
      isRoom: () => true,
      signal: new AbortController().signal,
      notify: (_: string, method: string) => pushed.push(method),
    } as never);
    const turn = timeline.begin('first', ROOM, undefined, false);
    const pending = deferred<OutboundDeliveryResult>();
    const delivery = deferred<OutboundDeliveryResult>();
    await turn.run(async () => {
      for (const reply of [pending, delivery]) {
        timeline.outbound({
          sessionId: ROOM,
          platform: 'onebot',
          source: 'agent',
          content: '回复',
          delivery: reply.promise,
        });
      }
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    timeline.outcome('first', 'replied');
    turn.end();
    const next = timeline.begin('next', ROOM, undefined, false);
    pushed.length = 0;
    delivery.resolve({ ok: false, error: '未送达' });
    await Promise.resolve();
    timeline.clearHistory(ROOM);
    expect(vi.getTimerCount()).toBe(0);
    pending.resolve({ ok: false, error: '未送达' });
    await macrotask();
    expect(pushed).toEqual([]);
    expect(timeline.isRunning(ROOM)).toBe(true);
    next.end();
  });

  it('回合结束之后、送达结果到达之前订阅的连接：迟到的结果落在快照里的同一条回复上，不多出一条', async () => {
    const { server, host, openTurn } = await setup();
    const settle = deferred<OutboundDeliveryResult>();
    host.events.use.on('outbound:message', msg => {
      if (msg.sessionId === ROOM && !msg.delivery) msg.delivery = settle.promise;
    });
    const t = openTurn(ROOM);
    await t.ask();
    await t.text('晚到的回执');
    await t.replyCheck();
    await t.save({ role: 'assistant', content: '晚到的回执', segments: [{ type: 'text', content: '晚到的回执' }] });
    await t.reply('晚到的回执');
    await t.finish('replied');

    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    settle.resolve({ ok: false, error: '群已解散' });
    const replies = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'agent-message' ? [[i.text, i.undelivered?.reason]] : []));
    await vi.waitFor(() =>
      expect(replies(c.timeline(ROOM, sub))).toEqual([['晚到的回执', expect.stringContaining('群已解散')]]),
    );
    // 送达结果到了之后这一轮不再留着：之后的订阅从存档归并，送达结果只在实时推送里
    const late = client(server());
    await late.init();
    expect(replies((await late.subscribe(ROOM)).snapshot.items)).toEqual([['晚到的回执', undefined]]);
  });

  it('平台的送达结果以拒绝结算：回复标「发送出错」，经工具发出的不标，都不留未处理的拒绝', async () => {
    const { server, host, openTurn } = await setup();
    const deliveries: Array<ReturnType<typeof deferred<OutboundDeliveryResult>>> = [];
    host.events.use.on('outbound:message', msg => {
      if (msg.sessionId !== ROOM || msg.delivery) return;
      const pending = deferred<OutboundDeliveryResult>();
      deliveries.push(pending);
      msg.delivery = pending.promise;
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const c = client(server());
      await c.init();
      const sub = await c.subscribe(ROOM);
      const t = openTurn(ROOM);
      await t.toolStart('call-x', 'send_attachment');
      await t.inside(() =>
        host.events.use.emit('outbound:message', {
          content: '',
          sessionId: ROOM,
          platform: 'onebot',
          source: 'agent',
          callId: 'call-x',
          attachments: [{ kind: 'image', data: 'data:/a.png' }],
        }),
      );
      await t.toolEnd('call-x', 'send_attachment', '{"ok":true}');
      await t.text('发好了');
      await t.replyCheck();
      await t.reply('发好了');
      await t.finish('replied');
      for (const pending of deliveries) pending.reject(new Error('适配器内部出错'));
      await vi.waitFor(() =>
        expect(c.timeline(ROOM, sub).flatMap(i => (i.kind === 'agent-message' ? [i.undelivered?.reason] : []))).toEqual(
          [expect.stringContaining('适配器内部出错')],
        ),
      );
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(c.timeline(ROOM, sub).find(i => i.kind === 'tool-call')).not.toHaveProperty('sentToRoom');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('房间里经工具发出、平台收下的消息：工具卡标「已发出」并写进工具结果的元数据；没收下的不标', async () => {
    const { server, host, openTurn } = await setup();
    host.events.use.on('outbound:message', msg => {
      if (msg.sessionId !== ROOM || msg.delivery) return;
      msg.delivery = Promise.resolve(msg.callId === 'call-ok' ? { ok: true } : { ok: false, error: '上传失败' });
    });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    const t = openTurn(ROOM);
    const metadata: Array<Record<string, unknown>> = [];
    for (const callId of ['call-ok', 'call-bad']) {
      await t.toolStart(callId, 'send_attachment');
      const out: OutgoingMessage = {
        content: '',
        sessionId: ROOM,
        platform: 'onebot',
        source: 'agent',
        callId,
        attachments: [{ kind: 'image', data: 'data:/a.png' }],
      };
      await t.inside(async () => {
        await host.events.use.emit('outbound:message', out);
        await out.delivery;
      });
      // 工具结果落库前，会话服务把平台收下了的写进这次结果的元数据，刷新后历史据此还原
      const after = {
        name: 'send_attachment',
        result: '{"ok":true}',
        toolCallContext: {
          sessionId: ROOM,
          people: [{ platform: 'onebot', userId: '30001' }],
          turnId: t.turnId,
          callId,
        },
        metadata: {} as Record<string, unknown>,
      };
      await t.inside(() => host.hooks.use.run('agent:tool:after', after));
      metadata.push(after.metadata);
      await t.toolEnd(callId, 'send_attachment', '{"ok":true}');
    }
    await t.finish('replied');
    expect(metadata).toEqual([{ sentToRoom: true }, {}]);
    await vi.waitFor(() => {
      const calls = c.timeline(ROOM, sub).filter(i => i.kind === 'tool-call');
      expect(calls.map(i => [i.itemId, i.kind === 'tool-call' && i.sentToRoom])).toEqual([
        ['call-ok', true],
        ['call-bad', undefined],
      ]);
    });
  });

  it('工具卡带按工具定义上声明的展示种类解析好的展示：命令与工作目录逐字取自参数、其余参数另列（工作目录不是字符串的不显示、留在其余参数里），改文件的是路径与两侧按行求出的差异（共有的行作上下文，调用没结束时没有行号）；没声明的不给，历史里同样解析', async () => {
    const { app, server, sm, archive, openTurn } = await setup();
    await app.plugins.register(sessionSettingsPlugin, {});
    await app.plugins.register(toolsPlugin, {});
    declareToolSystemDisplays(app.bind({ tools }).tools.use);
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const t = openTurn(s.id);
    await t.toolStart('c1', 'exec', { command: 'ls -a', cwd: 'workspace:/', timeout: 5 });
    await t.toolStart('c2', 'exec', { command: 'pwd', cwd: 7 });
    await t.toolStart('c3', 'file_edit', { path: 'workspace:/a.md', oldText: '旧', newText: '新' });
    await t.toolStart('c4', 'file_write', { path: 'workspace:/b.md', content: '全文' });
    await t.toolStart('c7', 'file_edit', { path: 'workspace:/a.md', oldText: '前\n旧\n后', newText: '前\n新\n后' });
    await t.toolStart('c8', 'file_append', { path: 'workspace:/c.md', content: '一\n二' });
    // 空串的一侧没有行：删掉一段的编辑只有删的行，写入空文件没有块
    await t.toolStart('c9', 'file_edit', { path: 'workspace:/a.md', oldText: '旧', newText: '' });
    await t.toolStart('c10', 'file_write', { path: 'workspace:/d.md', content: '' });
    await t.toolStart('c5', 'probe', { command: 'ls' });
    // 声明的必填字段（命令、路径）不是字符串：解析不出，走通用卡
    await t.toolStart('c6', 'exec', { command: ['ls'] });
    await t.finish('silent');
    expect(c.timeline(s.id, sub).flatMap(i => (i.kind === 'tool-call' ? [[i.itemId, i.display]] : []))).toEqual([
      ['c1', { kind: 'command', command: 'ls -a', cwd: 'workspace:/', params: { timeout: 5 } }],
      ['c2', { kind: 'command', command: 'pwd', params: { cwd: 7 } }],
      [
        'c3',
        {
          kind: 'file-change',
          path: 'workspace:/a.md',
          hunks: [{ lines: [removed('旧'), added('新')] }],
        },
      ],
      ['c4', { kind: 'file-change', path: 'workspace:/b.md', hunks: [{ lines: [added('全文')] }] }],
      [
        'c7',
        {
          kind: 'file-change',
          path: 'workspace:/a.md',
          hunks: [{ lines: [context('前'), removed('旧'), added('新'), context('后')] }],
        },
      ],
      ['c8', { kind: 'file-change', path: 'workspace:/c.md', hunks: [{ lines: [added('一'), added('二')] }] }],
      ['c9', { kind: 'file-change', path: 'workspace:/a.md', hunks: [{ lines: [removed('旧')] }] }],
      ['c10', { kind: 'file-change', path: 'workspace:/d.md', hunks: [] }],
      ['c5', undefined],
      ['c6', undefined],
    ]);
    // 历史里的工具卡按同一份声明解析
    await archive.saveMessage(s.id, {
      role: 'assistant',
      content: '好',
      timestamp: 9,
      segments: [
        { type: 'tool_call', name: 'exec', args: { command: 'pwd' }, result: '/', callId: 'h1' },
        { type: 'text', content: '好' },
      ],
    });
    const history = await c.call('session/history', { sessionId: s.id });
    expect(history.items.find(i => i.itemId === 'h1')).toMatchObject({ display: { kind: 'command', command: 'pwd' } });
  });

  it('改文件的差异：结束了的调用按声明从结果里取起始行（键可以是 a.b），两侧都从这一行编号；结果里取不到的、没声明的没有行号', async () => {
    const { app, server, sm, archive } = await setup();
    await app.plugins.register(sessionSettingsPlugin, {});
    await app.plugins.register(toolsPlugin, {});
    declareToolSystemDisplays(app.bind({ tools }).tools.use);
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const edit = { path: 'workspace:/a.md', oldText: '前\n旧', newText: '前\n新' };
    const calls: Array<[string, string, Record<string, unknown>, string]> = [
      ['h1', 'file_edit', edit, '{"path":"/a.md","editedLines":{"start":7,"count":2}}'],
      ['h2', 'file_edit', edit, '{"error":"在文件中未找到 oldText"}'],
      ['h3', 'file_write', { path: 'workspace:/b.md', content: '一\n二' }, '{"writtenLines":{"start":1,"count":2}}'],
      ['h4', 'file_append', { path: 'workspace:/c.md', content: '三' }, '{"path":"/c.md","size":3}'],
      ['h5', 'file_edit', edit, '{"editedLines":null}'],
    ];
    await archive.saveMessage(s.id, {
      role: 'assistant',
      content: '好',
      timestamp: 9,
      segments: [
        ...calls.map(([callId, name, args, result]) => ({ type: 'tool_call' as const, name, args, result, callId })),
        { type: 'text', content: '好' },
      ],
    });
    const history = await c.call('session/history', { sessionId: s.id });
    const hunks = (itemId: string) => {
      const item = history.items.find(i => i.itemId === itemId);
      return item?.kind === 'tool-call' && item.display?.kind === 'file-change' ? item.display.hunks : undefined;
    };
    const editLines = [context('前'), removed('旧'), added('新')];
    expect(hunks('h1')).toEqual([{ oldStart: 7, newStart: 7, lines: editLines }]);
    expect(hunks('h2')).toEqual([{ lines: editLines }]);
    expect(hunks('h3')).toEqual([{ oldStart: 1, newStart: 1, lines: [added('一'), added('二')] }]);
    expect(hunks('h4')).toEqual([{ lines: [added('三')] }]);
    expect(hunks('h5')).toEqual([{ lines: editLines }]);
  });

  it('改文件的差异：实时的工具卡在调用结束时换成按结果算的展示，带上起始行；行号不进结果的元数据', async () => {
    const { app, server, sm, openTurn } = await setup();
    await app.plugins.register(sessionSettingsPlugin, {});
    await app.plugins.register(toolsPlugin, {});
    declareToolSystemDisplays(app.bind({ tools }).tools.use);
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const edit = { path: 'workspace:/a.md', oldText: '前\n旧', newText: '前\n新' };
    const t = openTurn(s.id);
    await t.toolStart('c1', 'file_edit', edit);
    const recorded = await t.toolReturns('c1', 'file_edit', '{"editedLines":{"start":7,"count":2}}', edit);
    await t.toolStart('c2', 'file_edit', edit);
    await t.toolReturns('c2', 'file_edit', '{"error":"在文件中未找到 oldText"}', edit);
    await t.finish('silent');
    expect(recorded).toEqual({});
    const hunks = (itemId: string) => {
      const item = c.timeline(s.id, sub).find(i => i.itemId === itemId);
      return item?.kind === 'tool-call' && item.display?.kind === 'file-change' ? item.display.hunks : undefined;
    };
    const editLines = [context('前'), removed('旧'), added('新')];
    expect(hunks('c1')).toEqual([{ oldStart: 7, newStart: 7, lines: editLines }]);
    expect(hunks('c2')).toEqual([{ lines: editLines }]);
  });

  it('同名的两条登记：模型按 alias 调用用着原名的那条时，工具卡用那条的展示', async () => {
    const { app, server, sm, openTurn } = await setup();
    await app.plugins.register(sessionSettingsPlugin, {});
    await app.plugins.register(toolsPlugin, {});
    const edit = (name: string, display: ToolDisplay) =>
      definePlugin({
        name,
        uses: { tools },
        apply({ tools }) {
          tools.use.register({
            definition: {
              type: 'function',
              function: { name: 'zz_edit', description: 'zz', parameters: { type: 'object', properties: {} } },
            },
            handler: async () => '',
            display,
          });
        },
      });
    await app.plugins.register(edit('zz-a', { kind: 'command', fields: { command: 'path' } }));
    await app.plugins.register(edit('zz-b', { kind: 'file-change', fields: { path: 'path', added: 'text' } }));
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const args = { path: 'workspace:/a.md', text: '新' };
    const alias = hashedName('zz_edit', 'zz-a');
    const t = openTurn(s.id);
    await t.toolStart('c1', alias, args);
    await t.toolReturns('c1', alias, '{}', args);
    await t.finish('silent');
    const item = c.timeline(s.id, sub).find(i => i.itemId === 'c1');
    expect(item?.kind === 'tool-call' && item.display).toMatchObject({ kind: 'command', command: 'workspace:/a.md' });
  });

  it('调用途中工具撤了登记、结束时解析不出展示的，工具卡留着开始时的展示', async () => {
    const { app, server, sm, openTurn } = await setup();
    await app.plugins.register(sessionSettingsPlugin, {});
    await app.plugins.register(toolsPlugin, {});
    const unregister = app.bind({ tools }).tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'zz_edit', description: 'zz', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => '',
      display: { kind: 'file-change', fields: { path: 'path', added: 'text' } },
    });
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const args = { path: 'workspace:/a.md', text: '新' };
    const t = openTurn(s.id);
    await t.toolStart('c1', 'zz_edit', args);
    unregister();
    await t.toolReturns('c1', 'zz_edit', '{}', args);
    await t.finish('silent');
    const item = c.timeline(s.id, sub).find(i => i.itemId === 'c1');
    expect(item?.kind === 'tool-call' && item.display).toEqual({
      kind: 'file-change',
      path: 'workspace:/a.md',
      hunks: [{ lines: [added('新')] }],
    });
  });

  it('改文件的差异：增删的行数超过上限时不再求差异，整段删、整段加，仍与参数逐字一致', async () => {
    const { app, server, sm, openTurn } = await setup();
    await app.plugins.register(sessionSettingsPlugin, {});
    await app.plugins.register(toolsPlugin, {});
    declareToolSystemDisplays(app.bind({ tools }).tools.use);
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const t = openTurn(s.id);
    const side = (mark: string) => ['同', ...Array.from({ length: 600 }, (_, i) => `${mark}${i}`)];
    await t.toolStart('c1', 'file_edit', {
      path: 'workspace:/a.md',
      oldText: side('旧').join('\n'),
      newText: side('新').join('\n'),
    });
    await t.finish('silent');
    const item = c.timeline(s.id, sub).find(i => i.itemId === 'c1');
    const lines = item?.kind === 'tool-call' && item.display?.kind === 'file-change' ? item.display.hunks[0].lines : [];
    expect(lines).toEqual([...side('旧').map(removed), ...side('新').map(added)]);
  });

  it('工具卡带它所在的一批（batch）：模型同一次回复里发出的调用相同，下一次回复发出的不同；还在生成参数的没有', async () => {
    const { server, sm, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const batchOf = (itemId: string) => {
      const item = c.timeline(s.id, sub).find(i => i.itemId === itemId);
      return item?.kind === 'tool-call' ? item.batch : 'missing';
    };
    const t = openTurn(s.id);
    await t.ask();
    await t.generating('c1', 'probe', 0);
    await t.generating('c2', 'probe', 1);
    expect([batchOf('c1'), batchOf('c2')]).toEqual([undefined, undefined]);
    await t.modelReplied();
    await t.toolStart('c1', 'probe');
    await t.toolStart('c2', 'probe');
    await t.toolEnd('c1', 'probe', 'ok');
    await t.toolEnd('c2', 'probe', 'ok');
    await t.modelReplied();
    await t.toolStart('c3', 'probe');
    await t.toolEnd('c3', 'probe', 'ok');
    await t.finish('silent');
    expect(batchOf('c1')).toEqual(expect.any(String));
    expect(batchOf('c2')).toBe(batchOf('c1'));
    expect(batchOf('c3')).toEqual(expect.any(String));
    expect(batchOf('c3')).not.toBe(batchOf('c1'));
  });

  it('模型生成参数期间工具卡已出现：只有工具名，状态 generating；开始执行时同一张卡转为 running；生成了却没执行的在回合结束时以失败收尾，标 notExecuted、没有结果', async () => {
    const { server, sm, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const t = openTurn(s.id);
    await t.text('我来写');
    // 名字还没生成出来时不出卡；同一个调用的后续进度不再推
    await t.generating('c1', '', 0, 0);
    await t.generating('c1', 'file_write', 0, 10);
    await t.generating('c1', 'file_write', 0, 400);
    await t.generating('c2', 'exec', 1, 5);
    const startedCards = () =>
      c
        .notifications('item/started')
        .map(p => p.item)
        .filter(i => i.kind === 'tool-call')
        .map(i => [i.itemId, i.status, i.name, i.args]);
    expect(startedCards()).toEqual([
      ['c1', 'generating', 'file_write', {}],
      ['c2', 'generating', 'exec', {}],
    ]);
    const other = client(server());
    await other.init();
    const otherSub = await other.subscribe(s.id);
    const cards = otherSub.snapshot.items.filter(i => i.kind === 'tool-call');
    expect(
      cards.map(i => [i.itemId, i.status]),
      '快照里同样有生成中的卡',
    ).toEqual([
      ['c1', 'generating'],
      ['c2', 'generating'],
    ]);

    await t.toolStart('c1', 'file_write', { path: 'workspace:/a.md', content: '全文' });
    expect(startedCards().at(-1)).toEqual([
      'c1',
      'running',
      'file_write',
      { path: 'workspace:/a.md', content: '全文' },
    ]);
    await t.toolEnd('c1', 'file_write', '{"ok":true}', { path: 'workspace:/a.md', content: '全文' });
    await t.finish('silent');
    const items = c.timeline(s.id, sub);
    const toolCards = (timeline: SessionItem[]) =>
      timeline.flatMap(i => (i.kind === 'tool-call' ? [[i.itemId, i.status, i.result, i.notExecuted]] : []));
    expect(toolCards(items)).toEqual([
      ['c1', 'completed', '{"ok":true}', undefined],
      ['c2', 'failed', undefined, true],
    ]);
    expect(toolCards(other.timeline(s.id, otherSub)), '生成中途订阅的连接看到同样的收尾').toEqual(toolCards(items));
    expect(
      items.map(i => i.kind),
      '卡片排在生成它之前说的话后面',
    ).toEqual(['agent-message', 'tool-call', 'tool-call', 'turn']);
  });

  it('房间里达到工具调用上限：生成了、没执行的调用之前说的话就是回复，不标「未发出」；达到上限的通知排在这一步的话与调用之后', async () => {
    const { server, host, openTurn } = await setup();
    host.events.use.on('outbound:message', msg => {
      if (msg.sessionId === ROOM && !msg.delivery) msg.delivery = Promise.resolve({ ok: true });
    });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    const t = openTurn(ROOM);
    await t.text('先说到这');
    await t.generating('c9', 'exec');
    await t.streamDone(true);
    await t.replyCheck();
    await t.reply('先说到这');
    await t.finish('replied');
    const items = c.timeline(ROOM, sub);
    const said = items.filter(i => i.kind === 'agent-message');
    expect(said.map(i => [i.text, i.undelivered])).toEqual([['先说到这', undefined]]);
    expect(items.map(i => i.kind)).toEqual(['agent-message', 'tool-call', 'notice', 'turn']);
  });

  it('工具结果带 error 的记为失败；达到工具调用上限的一轮收尾时给一条可以继续的 notice', async () => {
    const { server, sm, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const t = openTurn(s.id);
    await t.toolStart('call-e', 'file_read', { path: 'x' });
    await t.toolEnd('call-e', 'file_read', '{"error":"没有这个文件"}', { path: 'x' });
    await t.streamDone(true);
    await t.finish('silent');
    const items = c.timeline(s.id, sub);
    expect(items.find(i => i.kind === 'tool-call')).toMatchObject({
      status: 'failed',
      result: '{"error":"没有这个文件"}',
    });
    expect(items.find(i => i.kind === 'notice')).toMatchObject({ topic: 'tool-limit', canContinue: true });
  });

  it('工具登记时声明了 lookup（只为找工具、本身不做事）：工具卡从生成参数起就带 lookup，历史里同样；没声明的没有', async () => {
    const { app, server, sm, archive, openTurn } = await setup();
    await app.plugins.register(sessionSettingsPlugin, {});
    await app.plugins.register(toolsPlugin, {});
    app.bind({ tools }).tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'zz_find', description: 'zz', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => '[]',
      lookup: true,
    });
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const lookupOf = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'tool-call' ? [[i.itemId, i.status, i.lookup]] : []));
    const t = openTurn(s.id);
    await t.generating('c1', 'zz_find');
    expect(lookupOf(c.timeline(s.id, sub))).toEqual([['c1', 'generating', true]]);
    await t.toolStart('c1', 'zz_find');
    await t.toolReturns('c1', 'zz_find', '[]');
    await t.toolStart('c2', 'probe');
    await t.toolReturns('c2', 'probe', 'ok');
    await t.finish('silent');
    const expected = [
      ['c1', 'completed', true],
      ['c2', 'completed', undefined],
    ];
    expect(lookupOf(c.timeline(s.id, sub))).toEqual(expected);

    await archive.saveMessage(s.id, {
      role: 'assistant',
      content: '好',
      timestamp: 9,
      segments: [
        { type: 'tool_call', name: 'zz_find', args: {}, result: '[]', callId: 'c1' },
        { type: 'tool_call', name: 'probe', args: {}, result: 'ok', callId: 'c2' },
        { type: 'text', content: '好' },
      ],
    });
    const history = await c.call('session/history', { sessionId: s.id });
    expect(lookupOf(history.items)).toEqual(expected);
  });

  it('可转后台的工具轮到时工具卡带 canBackground（快照里同样），返回、没批准与停止时还没结束的不再带；生成参数时、排着时与不可转后台的没有', async () => {
    const { app, server, sm, openTurn } = await setup();
    await app.plugins.register(sessionSettingsPlugin, {});
    await app.plugins.register(toolsPlugin, {});
    app.bind({ tools }).tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'zz_bg', description: 'zz', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => 'ok',
      background: {},
      policy: { level: 0, confirm: false },
    });
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const cards = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'tool-call' ? [[i.itemId, i.status, i.canBackground]] : []));
    const t = openTurn(s.id);
    await t.generating('c1', 'zz_bg');
    expect(cards(c.timeline(s.id, sub))).toEqual([['c1', 'generating', undefined]]);
    await t.toolQueued('c1', 'zz_bg');
    expect(cards(c.timeline(s.id, sub))).toEqual([['c1', 'queued', undefined]]);
    await t.toolStart('c1', 'zz_bg');
    await t.toolStart('c2', 'probe');
    await t.toolStart('c3', 'zz_bg');
    await t.toolStart('c4', 'zz_bg');
    const running = [
      ['c1', 'running', true],
      ['c2', 'running', undefined],
      ['c3', 'running', true],
      ['c4', 'running', true],
    ];
    expect(cards(c.timeline(s.id, sub))).toEqual(running);
    const fresh = client(server());
    await fresh.init();
    expect(cards((await fresh.subscribe(s.id)).snapshot.items)).toEqual(running);

    await t.toolReturns('c1', 'zz_bg', '{"taskId":"bg_1","status":"running"}');
    // 没人在场等的审批发起时就按没批准结算
    await t.inside(() =>
      app.bind({ approvals }).approvals.use.request({
        sessionId: s.id,
        turnId: t.turnId,
        callId: 'c3',
        people: [{ platform: 'webui', userId: 'console' }],
        tool: 'zz_bg',
        alias: 'zz_bg',
        args: {},
        rule: '<规则>',
        canAnswer: () => true,
        approver: 'owner',
        reason: '<原因>',
      }),
    );
    expect(cards(c.timeline(s.id, sub))).toEqual([
      ['c1', 'completed', undefined],
      ['c2', 'running', undefined],
      ['c3', 'denied', undefined],
      ['c4', 'running', true],
    ]);
    const stopped = new AbortController();
    stopped.abort();
    await t.toolReturns('c4', 'zz_bg', '{"error":"已中止"}', {}, stopped.signal);
    await t.toolReturns('c2', 'probe', 'ok');
    await t.toolReturns('c3', 'zz_bg', '{"error":"没批准"}');
    await t.finish('aborted');
    expect(cards(c.timeline(s.id, sub))).toEqual([
      ['c1', 'completed', undefined],
      ['c2', 'completed', undefined],
      ['c3', 'denied', undefined],
      ['c4', 'aborted', undefined],
    ]);
  });

  it('命令的退出码按声明从结果里取：不为 0 的记为失败、展示带上退出码，为 0 的完成；结果不是 JSON、没声明取退出码的不看；历史里同样', async () => {
    const { app, server, sm, archive, openTurn } = await setup();
    await app.plugins.register(sessionSettingsPlugin, {});
    await app.plugins.register(toolsPlugin, {});
    const bound = app.bind({ tools }).tools.use;
    declareToolSystemDisplays(bound);
    bound.register({
      definition: {
        type: 'function',
        function: { name: 'zz_cmd_no_exit', description: 'zz', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => '',
      display: { kind: 'command', fields: { command: 'command' } },
    });
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const calls: Array<[string, string, string]> = [
      ['c1', 'exec', '{"exitCode":0,"stdout":"ok","stderr":""}'],
      ['c2', 'exec', '{"exitCode":3,"stdout":"","stderr":"坏了"}'],
      ['c3', 'exec', '不是 JSON'],
      // 声明了命令展示、没声明从结果里取退出码的工具：结果里同名的键不算
      ['c4', 'zz_cmd_no_exit', '{"exitCode":3}'],
    ];
    const t = openTurn(s.id);
    const recorded: Array<Record<string, unknown>> = [];
    for (const [callId, name, result] of calls) {
      await t.toolStart(callId, name, { command: 'make' });
      recorded.push(await t.toolReturns(callId, name, result, { command: 'make' }));
    }
    await t.finish('silent');
    // 取到的退出码随结果落库
    expect(recorded).toEqual([{ exitCode: 0 }, { exitCode: 3 }, {}, {}]);
    const expected = [
      ['c1', 'completed', { kind: 'command', command: 'make', exitCode: 0 }],
      ['c2', 'failed', { kind: 'command', command: 'make', exitCode: 3 }],
      ['c3', 'completed', { kind: 'command', command: 'make' }],
      ['c4', 'completed', { kind: 'command', command: 'make' }],
    ];
    const cards = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'tool-call' ? [[i.itemId, i.status, i.display]] : []));
    expect(cards(c.timeline(s.id, sub))).toEqual(expected);

    // 存档里没记下退出码的（结果落库时会话服务没在跑）从结果里取
    await archive.saveMessage(s.id, {
      role: 'assistant',
      content: '好',
      timestamp: 9,
      segments: [
        ...calls.map(([callId, name, result]) => ({
          type: 'tool_call' as const,
          name,
          args: { command: 'make' },
          result,
          callId,
        })),
        { type: 'text', content: '好' },
      ],
    });
    const history = await c.call('session/history', { sessionId: s.id });
    expect(cards(history.items)).toEqual(expected);
  });

  it('命令写在定义里的工具按退出码标失败，参数形如文字对象也逐字保留，历史按落库时的命令原文还原', async () => {
    const { app, server, sm, openTurn } = await setup();
    await app.plugins.register(sessionSettingsPlugin, {});
    await app.plugins.register(toolsPlugin, {});
    const bound = app.bind({ tools }).tools.use;
    const declare = (command: string) =>
      bound.register({
        definition: {
          type: 'function',
          function: { name: 'zz_deploy', description: 'zz', parameters: { type: 'object', properties: {} } },
        },
        handler: async () => '',
        display: { kind: 'command', command, result: { exitCode: 'exitCode' } },
      });
    const first = declare('sh ./deploy.sh');
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const t = openTurn(s.id);
    const args = { i18n: 'demo', key: 'title', source: '标题', undefined: '未声明的工作目录' };
    const result = '{"exitCode":2,"stdout":"","stderr":"坏了"}';
    await t.toolStart('c1', 'zz_deploy', args);
    const running = c.timeline(s.id, sub).find(i => i.itemId === 'c1');
    expect(running?.kind === 'tool-call' && running.args).toEqual(args);
    expect(running?.kind === 'tool-call' && running.display).toEqual({
      kind: 'command',
      command: 'sh ./deploy.sh',
      params: args,
    });
    const recorded = await t.toolReturns('c1', 'zz_deploy', result, args);
    await t.save({
      role: 'assistant',
      content: null,
      toolCalls: [{ id: 'm1', type: 'function', function: { name: 'zz_deploy', arguments: JSON.stringify(args) } }],
    });
    await t.save({ role: 'tool', content: result, toolCallId: 'm1', metadata: { callId: 'c1', ...recorded } });
    await t.finish('silent');
    expect(recorded).toEqual({ exitCode: 2, command: 'sh ./deploy.sh' });
    const card = ['c1', 'failed', { kind: 'command', command: 'sh ./deploy.sh', exitCode: 2, params: args }];
    const cards = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'tool-call' ? [[i.itemId, i.status, i.display]] : []));
    expect(cards(c.timeline(s.id, sub))).toEqual([card]);
    const history = async () => cards((await c.call('session/history', { sessionId: s.id })).items);
    first();
    const changed = declare('<改过的命令>');
    expect(await history()).toEqual([card]);
    changed();
    expect(await history()).toEqual([card]);
  });

  it('工具卡按会话看得见的登记取展示与 lookup：两个项目各有一个同名的，命令取自不同的参数、只有一个声明了 lookup，各自的会话里按各自的声明，生成参数、执行、返回与历史里都一样', async () => {
    const { app, server, sm, archive, openTurn } = await setup();
    await app.plugins.register(sessionSettingsPlugin, {});
    await app.plugins.register(toolsPlugin, {});
    const bound = app.bind({ tools }).tools.use;
    const c = client(server());
    await c.init();
    const args = { first: '<a 的命令>', second: '<b 的命令>' };
    const result = '{"exitCode":3}';
    const cards = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'tool-call' ? [[i.status, i.lookup, i.display]] : []));
    for (const [name, param, other] of [
      ['a', 'first', 'second'],
      ['b', 'second', 'first'],
    ] as const) {
      const { workspace } = sm.addWorkspace(`/zz-${name}`);
      bound.register({
        definition: {
          type: 'function',
          function: { name: 'zz_deploy', description: 'zz', parameters: { type: 'object', properties: {} } },
        },
        handler: async () => '',
        display: { kind: 'command', fields: { command: param }, result: { exitCode: 'exitCode' } },
        ...(name === 'a' && { lookup: true }),
        place: `workspace:${workspace.id}`,
      });
      const session = (await sm.createSession({ name }, { createdFrom: 'webui', workspace: workspace.id })).id;
      const sub = await c.subscribe(session);
      const t = openTurn(session);
      const callId = `c-${name}`;
      await t.generating(callId, 'zz_deploy');
      const generating = cards(c.timeline(session, sub));
      await t.toolStart(callId, 'zz_deploy', args);
      const running = cards(c.timeline(session, sub));
      await t.toolReturns(callId, 'zz_deploy', result, args);
      await t.finish('silent');
      const ended = cards(c.timeline(session, sub));
      await archive.saveMessage(session, {
        role: 'assistant',
        content: '好',
        timestamp: 9,
        segments: [{ type: 'tool_call', name: 'zz_deploy', args, result, callId }],
      });
      const history = cards((await c.call('session/history', { sessionId: session })).items);
      const lookup = name === 'a' ? true : undefined;
      const display = { kind: 'command', command: args[param], params: { [other]: args[other] } };
      expect([generating, running, ended, history]).toEqual([
        [['generating', lookup, undefined]],
        [['running', lookup, display]],
        [['failed', lookup, { ...display, exitCode: 3 }]],
        [['failed', lookup, { ...display, exitCode: 3 }]],
      ]);
    }
  });

  it('回合被停止：停止时还没结束的调用落成 aborted，不管之后返回了什么，并写进工具结果的元数据；生成了没执行的同样；停止之前结束的照旧', async () => {
    const { app, server, sm, openTurn } = await setup();
    await app.plugins.register(sessionSettingsPlugin, {});
    await app.plugins.register(toolsPlugin, {});
    declareToolSystemDisplays(app.bind({ tools }).tools.use);
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const t = openTurn(s.id);
    const turn = new AbortController();
    const returns = (callId: string, name: string, result: string) =>
      t.toolReturns(callId, name, result, { command: 'make' }, turn.signal);
    await t.toolStart('c1', 'exec', { command: 'make' });
    const settled = await returns('c1', 'exec', '{"exitCode":0}');
    await t.toolStart('c2', 'exec', { command: 'make' });
    await t.toolStart('c3', 'probe', { command: 'make' });
    await t.generating('c4', 'exec', 2);
    turn.abort();
    const killed = await returns('c2', 'exec', '{"aborted":true,"message":"命令已中止","exitCode":-1}');
    const finished = await returns('c3', 'probe', '{"ok":true}');
    await t.finish('aborted');
    expect([settled, killed, finished]).toEqual([{ exitCode: 0 }, { aborted: true, exitCode: -1 }, { aborted: true }]);
    expect(
      c
        .timeline(s.id, sub)
        .flatMap(i => (i.kind === 'tool-call' ? [[i.itemId, i.status, i.result, i.notExecuted]] : [])),
    ).toEqual([
      ['c1', 'completed', '{"exitCode":0}', undefined],
      ['c2', 'aborted', '{"aborted":true,"message":"命令已中止","exitCode":-1}', undefined],
      ['c3', 'aborted', '{"ok":true}', undefined],
      ['c4', 'aborted', undefined, true],
    ]);
  });

  it('入站与她发出的附件按存档推送：用户消息带说话人，宿主通知是 notice（带通知的 id 与给界面的事实），发出的图片是只有附件的消息', async () => {
    const { server, host, archive } = await setup();
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    await archive.archiveIncoming({
      content: '大家好',
      sessionId: ROOM,
      platform: 'onebot',
      userId: '7',
      nickname: '阿七',
    });
    await archive.archiveIncoming({
      content: '报告任务完成',
      sessionId: ROOM,
      platform: 'onebot',
      source: 'zz-reporter:1',
      hostNotice: { kind: 'zz-report', id: 'n1' },
    });
    await archive.archiveIncoming({
      content: '写给模型的那句话',
      sessionId: ROOM,
      platform: 'onebot',
      source: 'bg:bg_1',
      hostNotice: { kind: 'zz-kind', id: 'bg_1', facts: { tool: 'zz_tool', status: 'completed', durationMs: 1500 } },
    });
    await archive.saveMessage(ROOM, {
      role: 'assistant',
      kind: 'outbound-image',
      content: '[图片: 一只猫 | ref:data:/cat.png]',
      timestamp: Date.now(),
    });
    // 她的普通回复不经这条路推（在回合里推）
    await host.events.use.emit('assistant:message:archived', {
      sessionId: ROOM,
      message: { role: 'assistant', content: '不该推', timestamp: Date.now() },
    });
    expect(c.timeline(ROOM, sub).map(shape)).toEqual([
      {
        kind: 'user-message',
        text: '大家好',
        attachments: [],
        speaker: { platform: 'onebot', userId: '7', nickname: '阿七', owner: false },
      },
      { kind: 'notice', topic: 'zz-report', text: '报告任务完成', attachments: [], noticeId: 'n1' },
      {
        kind: 'notice',
        topic: 'zz-kind',
        text: '写给模型的那句话',
        attachments: [],
        noticeId: 'bg_1',
        facts: { tool: 'zz_tool', status: 'completed', durationMs: 1500 },
      },
      {
        kind: 'agent-message',
        text: '',
        attachments: [{ kind: 'image', src: 'data:/cat.png', description: '一只猫' }],
      },
    ]);
    const fresh = client(server());
    await fresh.init();
    const snap = await fresh.subscribe(ROOM);
    expect(snap.snapshot.items, '实时推送与快照里的历史是同一批条目').toEqual(c.timeline(ROOM, sub));
  });

  it('插件发的一条带文字与两张图的出站：实时推送与刷新后的历史都是三条通知，后两条各带一张图', async () => {
    const { server, sm, host, archive } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const out: OutgoingMessage = {
      sessionId: s.id,
      platform: 'webui',
      content: '本周的图表',
      source: 'command',
      attachments: [
        { kind: 'image', data: 'data:/images/a.png' },
        { kind: 'image', data: 'https://example.invalid/b.png' },
      ],
    };
    await host.events.use.emit('outbound:message', out);
    await archive.recordOutbound(out);
    const live = c.timeline(s.id, sub).map(shape);
    expect(live).toEqual([
      { kind: 'notice', topic: 'command-reply', text: '本周的图表', attachments: [] },
      { kind: 'notice', topic: 'command-reply', text: '', attachments: [{ kind: 'image', src: 'data:/images/a.png' }] },
      {
        kind: 'notice',
        topic: 'command-reply',
        text: '',
        attachments: [{ kind: 'image', src: 'https://example.invalid/b.png' }],
      },
    ]);
    const fresh = client(server());
    await fresh.init();
    expect((await fresh.subscribe(s.id)).snapshot.items.map(shape)).toEqual(live);
  });

  it('发出的图、语音与视频带描述的：条目里的附件带上描述；文件的描述位是文件名，不当描述', async () => {
    const { server, sm, host, archive } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const out: OutgoingMessage = {
      sessionId: s.id,
      platform: 'webui',
      content: '',
      source: 'agent',
      attachments: [
        { kind: 'image', data: 'data:/images/cat.png', description: '一只橘猫' },
        { kind: 'file', data: 'https://example.invalid/r.pdf', name: '报告.pdf' },
      ],
    };
    await host.events.use.emit('outbound:message', out);
    await archive.recordOutbound(out);
    const live = c.timeline(s.id, sub).map(shape);
    expect(live).toEqual([
      {
        kind: 'agent-message',
        text: '',
        attachments: [{ kind: 'image', src: 'data:/images/cat.png', description: '一只橘猫' }],
      },
      {
        kind: 'agent-message',
        text: '',
        attachments: [{ kind: 'file', src: 'https://example.invalid/r.pdf', name: '报告.pdf' }],
      },
    ]);
    const fresh = client(server());
    await fresh.init();
    expect((await fresh.subscribe(s.id)).snapshot.items.map(shape)).toEqual(live);
  });

  it('插件发的没有地址的附件：实时推送与刷新后的历史都是存档记的那一句通知，不带附件', async () => {
    const { server, sm, host, archive } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const out: OutgoingMessage = {
      sessionId: s.id,
      platform: 'webui',
      content: '',
      source: 'system',
      attachments: [
        { kind: 'image', data: 'data:image/png;base64,iVBORw0KGgo=' },
        { kind: 'file', data: 'file:///tmp/zz/report.pdf', name: '报告.pdf' },
      ],
    };
    await host.events.use.emit('outbound:message', out);
    await archive.recordOutbound(out);
    const live = c.timeline(s.id, sub).map(shape);
    expect(live).toEqual([
      { kind: 'notice', topic: 'event-marker', text: '[图片]', attachments: [] },
      { kind: 'notice', topic: 'event-marker', text: '[文件] 报告.pdf', attachments: [] },
    ]);
    const fresh = client(server());
    await fresh.init();
    expect((await fresh.subscribe(s.id)).snapshot.items.map(shape)).toEqual(live);
  });

  it('回合里经工具发出的附件带这一轮的 id：还没收尾时订阅的快照里有它，收尾之后的历史里同样只有一条', async () => {
    const { server, sm, archive, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const t = openTurn(s.id, { content: '发张图' });
    await t.ask();
    await t.toolStart('call-1', 'send_attachment', { kind: 'image' });
    await t.inside(() =>
      archive.recordOutbound({
        sessionId: s.id,
        platform: 'webui',
        content: '',
        source: 'agent',
        turnId: t.turnId,
        callId: 'call-1',
        attachments: [{ kind: 'image', data: 'data:/images/cat.png' }],
      }),
    );
    const sent = { kind: 'agent-message', text: '', attachments: [{ kind: 'image', src: 'data:/images/cat.png' }] };
    const c = client(server());
    await c.init();
    const during = (await c.subscribe(s.id)).snapshot.items;
    expect(during.map(shape).filter(item => item.kind === 'agent-message')).toEqual([sent]);
    expect(during.find(item => item.kind === 'agent-message')?.turnId).toBe(t.turnId);
    await t.toolEnd('call-1', 'send_attachment', '{"ok":true}', { kind: 'image' });
    await t.finish('silent');
    const fresh = client(server());
    await fresh.init();
    const after = (await fresh.subscribe(s.id)).snapshot.items;
    expect(after.map(shape).filter(item => item.kind === 'agent-message')).toEqual([sent]);
  });

  it('别的会话的出站带了这一轮的 id：不并进这一轮，这一轮还没收尾时那个会话的快照里照样有它', async () => {
    const { server, sm, archive, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const other = await sm.createSession({ name: 'O' });
    const t = openTurn(s.id, { content: '给 O 发张图' });
    await t.ask();
    await t.inside(() =>
      archive.recordOutbound({
        sessionId: other.id,
        platform: 'webui',
        content: '',
        source: 'agent',
        turnId: t.turnId,
        attachments: [{ kind: 'image', data: 'data:/images/cat.png' }],
      }),
    );
    const sent = { kind: 'agent-message', text: '', attachments: [{ kind: 'image', src: 'data:/images/cat.png' }] };
    const c = client(server());
    await c.init();
    const own = (await c.subscribe(s.id)).snapshot.items;
    expect(own.map(shape).filter(item => item.kind === 'agent-message')).toEqual([]);
    const theirs = (await c.subscribe(other.id)).snapshot.items;
    expect(theirs.map(shape).filter(item => item.kind === 'agent-message')).toEqual([sent]);
    await t.finish('silent');
  });

  it('带文件与图片的提问归档后：实时推送与快照里的正文只有发言人写的话，文件是带句柄的卡片、图片按地址；预处理写的附件描述（file-reader 之外的写法也一样）不进正文', async () => {
    const { server, sm, archive } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const message = await archive.archiveIncoming({
      content: '看看这两个',
      sessionId: s.id,
      platform: 'webui',
      userId: 'console',
      attachments: [
        { kind: 'file', name: '报告.txt', data: 'workspace:/up/报告.txt' },
        { kind: 'image', name: 'cat.png', data: 'data:image/png;base64,AAAA', ref: 'data:/images/s/media/cat.png' },
      ],
      // 第三方插件预处理文件时写的描述，与媒体识别落盘后按附件引用写的描述（落盘的地址在附件的 ref 上）
      _attachmentDescriptions: [
        '〔附件 报告.txt：三页的周报，ID 9f〕',
        '[图片: 一只橘猫 | ref:data:/images/s/media/cat.png]',
      ],
    });
    if (!message) throw new Error('没落档');
    expect(message.content, '归档正文照旧带附件描述，给模型看').toContain('〔附件 报告.txt');
    const asked = c.timeline(s.id, sub).map(shape);
    expect(asked).toEqual([
      {
        kind: 'user-message',
        text: '看看这两个',
        attachments: [
          { kind: 'file', name: '报告.txt', src: expect.any(String) },
          { kind: 'image', name: 'cat.png', src: 'data:/images/s/media/cat.png' },
        ],
        speaker: { platform: 'webui', userId: 'console', owner: true },
      },
    ]);
    const fresh = client(server());
    await fresh.init();
    expect((await fresh.subscribe(s.id)).snapshot.items.map(shape)).toEqual(asked);
  });

  it('plan：待办整份替换；快照带当前计划；plan/clear 清空并推空计划', async () => {
    const { server, sm, host, plans } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const items: TodoItem[] = [{ id: 1, title: '写用例', status: 'in-progress' }];
    plans.set(s.id, items);
    await host.events.use.emit('todo:updated', s.id, items);
    expect(c.timeline(s.id, sub).map(shape)).toEqual([{ kind: 'plan', entries: items }]);

    const late = client(server());
    await late.init();
    expect((await late.subscribe(s.id)).snapshot.items.map(shape)).toEqual([{ kind: 'plan', entries: items }]);

    await c.call('plan/clear', { sessionId: s.id });
    expect(c.timeline(s.id, sub).map(shape)).toEqual([{ kind: 'plan', entries: [] }]);
    expect(plans.has(s.id)).toBe(false);
  });

  it('rewind：快照带这个会话能回滚的回合，没有时不带；checkpoint:changed 给订阅了那个会话的连接推最新一份，不带会话的推给每个被订阅的会话，没人订阅的不去取', async () => {
    const { server, sm, host, rewindable } = await setup();
    const [a, b, idle] = [
      await sm.createSession({ name: 'A' }),
      await sm.createSession({ name: 'B' }),
      await sm.createSession({ name: 'C' }),
    ];
    const listed: CheckpointTurn[] = [{ turnId: 't1', files: true, chat: true, undo: false }];
    rewindable.turns.set(a.id, listed);
    const ca = client(server());
    await ca.init();
    const cb = client(server());
    await cb.init();
    const subA = await ca.subscribe(a.id);
    expect(subA.snapshot.items.map(shape)).toEqual([{ kind: 'rewind', turns: listed }]);
    const subB = await cb.subscribe(b.id);
    expect(subB.snapshot.items, '没有能回滚的回合时不带').toEqual([]);

    rewindable.asked.length = 0;
    const changed: CheckpointTurn[] = [{ turnId: 't2', files: false, chat: true, undo: false }, ...listed];
    rewindable.turns.set(a.id, changed);
    await host.events.use.emit('checkpoint:changed', { sessionId: a.id });
    await vi.waitFor(() => expect(ca.timeline(a.id, subA).map(shape)).toEqual([{ kind: 'rewind', turns: changed }]));
    expect(cb.timeline(b.id, subB)).toEqual([]);
    await host.events.use.emit('checkpoint:changed', { sessionId: idle.id });
    await host.events.use.emit('checkpoint:changed', {});
    await vi.waitFor(() => expect(cb.timeline(b.id, subB).map(shape)).toEqual([{ kind: 'rewind', turns: [] }]));
    await vi.waitFor(() => expect(rewindable.asked.toSorted()).toEqual([a.id, a.id, b.id].toSorted()));
  });

  it('会话删除后，正在读取的回滚列表不再推给订阅者', async () => {
    const { server, sm, host, rewindable } = await setup();
    const { id: sessionId } = await sm.createSession();
    const c = client(server());
    await c.init();
    await c.subscribe(sessionId);
    const slow = deferred();
    rewindable.holds.push(slow.promise);
    rewindable.asked.length = 0;
    await host.events.use.emit('checkpoint:changed', { sessionId });
    expect(rewindable.asked).toContain(sessionId);
    await sm.deleteSession(sessionId);
    slow.resolve();
    await macrotask();
    expect(c.notifications('item/completed').filter(p => p.item.kind === 'rewind')).toEqual([]);
  });

  it.each([
    '原连接关闭',
    '原连接仍在',
    '检查点停用',
  ])('订阅时重读在途的回滚清单，迟到的一份不覆盖新清单（%s）', async mode => {
    const { server, host, rewindable, withdrawCheckpoint } = await setup();
    const first = client(server());
    await first.init();
    await first.subscribe(ROOM);
    const slow = deferred();
    rewindable.holds.push(slow.promise);
    rewindable.turns.set(ROOM, [{ turnId: 't1', chat: true, files: false, undo: false }]);
    await host.events.use.emit('checkpoint:changed', { sessionId: ROOM });
    if (mode === '原连接关闭') first.conn.close();
    if (mode === '检查点停用') withdrawCheckpoint();
    rewindable.turns.delete(ROOM);
    const next = client(server());
    await next.init();
    const sub = await next.subscribe(ROOM);
    slow.resolve();
    await macrotask();
    expect(rewindable.asked).toHaveLength(mode === '检查点停用' ? 2 : 3);
    await next.subscribe(ROOM);
    const lists = first.notifications('item/completed').flatMap(p => (p.item.kind === 'rewind' ? [p.item.turns] : []));
    expect(lists).toEqual(mode === '原连接仍在' ? [[]] : []);
    expect(next.timeline(ROOM, sub).flatMap(item => (item.kind === 'rewind' ? item.turns : []))).toEqual([]);
  });

  it('rewind：同一会话先开始取的一份后取完时不推，不盖掉之后开始取的新的一份', async () => {
    const { server, sm, host, rewindable } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const older: CheckpointTurn[] = [{ turnId: 't1', files: true, chat: true, undo: false }];
    const newer: CheckpointTurn[] = [{ turnId: 't1', files: true, chat: true, undo: true }];
    const slow = deferred();
    rewindable.holds.push(slow.promise);
    rewindable.turns.set(s.id, older);
    await host.events.use.emit('checkpoint:changed', { sessionId: s.id });
    rewindable.turns.set(s.id, newer);
    await host.events.use.emit('checkpoint:changed', { sessionId: s.id });
    await vi.waitFor(() => expect(c.timeline(s.id, sub).map(shape)).toEqual([{ kind: 'rewind', turns: newer }]));
    slow.resolve();
    await new Promise(resolve => setTimeout(resolve, 5));
    const pushed = c.notifications('item/completed').map(p => p.item);
    expect(pushed.filter(item => item.kind === 'rewind').map(shape), '旧的一份取完时不推').toEqual([
      { kind: 'rewind', turns: newer },
    ]);
  });

  it('rewind：取能回滚的回合出错时错误照旧交给调用方（记一条告警），之后的回滚照常推出', async () => {
    const warns: string[] = [];
    const logger: Logger = {
      ...silentLogger(),
      warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
    };
    logger.child = () => logger;
    const { server, sm, host, rewindable } = await setup({ logger });
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const failing = deferred();
    rewindable.holds.push(failing.promise);
    await host.events.use.emit('checkpoint:changed', { sessionId: s.id });
    failing.reject(new Error('检查点读不出'));
    await vi.waitFor(() => expect(warns.join('\n')).toContain('检查点读不出'));
    await c.subscribe(s.id);
    expect(c.timeline(s.id, sub)).toEqual([]);
    const listed: CheckpointTurn[] = [{ turnId: 't1', files: true, chat: true, undo: false }];
    rewindable.turns.set(s.id, listed);
    await host.events.use.emit('checkpoint:changed', { sessionId: s.id });
    await vi.waitFor(() => expect(c.timeline(s.id, sub).map(shape)).toEqual([{ kind: 'rewind', turns: listed }]));
  });

  it('rewind：先开始取的一份出错时，之后开始取的新的一份照常推出', async () => {
    const { server, sm, host, rewindable } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const failing = deferred();
    const slow = deferred();
    rewindable.holds.push(failing.promise, slow.promise);
    await host.events.use.emit('checkpoint:changed', { sessionId: s.id });
    const newer: CheckpointTurn[] = [{ turnId: 't1', files: true, chat: true, undo: true }];
    rewindable.turns.set(s.id, newer);
    await host.events.use.emit('checkpoint:changed', { sessionId: s.id });
    failing.reject(new Error('检查点读不出'));
    await new Promise(resolve => setTimeout(resolve, 5));
    slow.resolve();
    await vi.waitFor(() => expect(c.timeline(s.id, sub).map(shape)).toEqual([{ kind: 'rewind', turns: newer }]));
  });

  it('usage：推最新的用量，分项照 token:usage 原样放进条目；快照带上；没有用量的会话订阅后请求一次', async () => {
    const { server, sm, host } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const requests: Array<{ sessionId: string; platform?: string }> = [];
    host.events.use.on('token:request', req => void requests.push(req));
    const c = client(server());
    await c.init();
    await c.subscribe(s.id);
    await vi.waitFor(() => expect(requests).toEqual([{ sessionId: s.id, platform: 'webui' }]));

    const usage = {
      sessionId: s.id,
      turnId: 'turn-u',
      platform: 'webui',
      contextWindow: 1000,
      maxTokens: 100,
      tokenBudget: 800,
      used: 200,
      usageRatio: 0.25,
      trimmed: false,
      untrimmedHistory: 100,
      reply: 0,
      historyMessages: 0,
      historyLimit: 0,
      breakdown: {
        system: 1,
        persona: 2,
        memorySummary: 0,
        memoryVector: 0,
        skills: 0,
        platform: 0,
        systemOther: 5,
        injectors: { notes: 5 },
        history: 100,
        toolResults: 0,
        toolDefs: 92,
        reservedForReply: 0,
      },
      parts: [
        { label: '历史消息', tokens: 100 },
        { label: '工具定义', tokens: 92 },
        { label: '人设', tokens: 2 },
        { label: '其余系统提示', tokens: 5, injectors: { notes: 5 } },
      ],
    };
    await host.events.use.emit('token:usage', usage);
    const usageOf = async () => {
      const late = client(server());
      await late.init();
      return (await late.subscribe(s.id)).snapshot.items.find(i => i.kind === 'usage');
    };
    const item = await usageOf();
    expect(item).toMatchObject({ turnId: 'turn-u', used: 200, parts: usage.parts });
    expect(item).not.toHaveProperty('breakdown');
    expect(item, '没有压缩服务就没有压缩线').not.toHaveProperty('compressAt');
    expect(requests, '有用量就不再请求').toHaveLength(1);

    // 压缩线按会话与用量事件上的平台取压缩服务给的，取快照与推送的那一刻现取；不按用量压缩（undefined）时没有
    const never = host.provide.use(compression, { compressAt: () => undefined, compress: async () => {} });
    expect(await usageOf()).not.toHaveProperty('compressAt');
    never();
    const asked: Array<[string, string | undefined]> = [];
    host.provide.use(compression, {
      compressAt(sessionId, platform) {
        asked.push([sessionId, platform]);
        return sessionId === s.id ? 0.7 : 0.3;
      },
      compress: async () => {},
    });
    expect(await usageOf()).toMatchObject({ compressAt: 0.7 });
    const c2 = client(server());
    await c2.init();
    const sub = await c2.subscribe(s.id);
    await host.events.use.emit('token:usage', { ...usage, used: 300 });
    expect(c2.timeline(s.id, sub).find(i => i.kind === 'usage')).toMatchObject({ used: 300, compressAt: 0.7 });
    const other = await sm.createSession({ name: 'O' });
    const otherSub = await c2.subscribe(other.id);
    await host.events.use.emit('token:usage', { ...usage, sessionId: other.id, platform: 'cli' });
    expect(c2.timeline(other.id, otherSub).find(i => i.kind === 'usage')).toMatchObject({ compressAt: 0.3 });
    expect(new Set(asked.map(pair => pair.join()))).toEqual(new Set([`${s.id},webui`, `${other.id},cli`]));
    // 裁剪预算放不下这条压缩线时，不到裁剪预算就压缩（见 compressionLine）：条目给实际的那条线
    await host.events.use.emit('token:usage', { ...usage, used: 300, tokenBudget: 640 });
    expect(c2.timeline(s.id, sub).find(i => i.kind === 'usage')).toMatchObject({ compressAt: 0.6 });
    // 不知道窗口（contextWindow 为 0）时裁剪预算占窗口的比例算不出：给压缩线本身
    await host.events.use.emit('token:usage', { ...usage, contextWindow: 0, usageRatio: 0 });
    expect(c2.timeline(s.id, sub).find(i => i.kind === 'usage')).toMatchObject({ compressAt: 0.7 });

    // 只清别的类型（摘要、召回的记忆）时聊天记录没变，提示里的内容变了：请 agent 重报，不让客户端重取历史
    requests.length = 0;
    await host.hooks.use.run('memory:clear', {
      scope: 'session',
      sessionId: s.id,
      types: ['summary'],
      results: [{ source: 'summary', type: 'summary', success: true, message: '' }],
    });
    expect(requests).toEqual([{ sessionId: s.id, platform: 'webui' }]);
    expect(c2.notifications('session/resync')).toEqual([]);

    // 没人看着的会话先不请：下一次有人打开时再请
    requests.length = 0;
    const quiet = await sm.createSession({ name: 'Q' });
    await host.events.use.emit('token:usage', { ...usage, sessionId: quiet.id });
    await host.hooks.use.run('memory:clear', {
      scope: 'session',
      sessionId: quiet.id,
      types: ['summary'],
      results: [{ source: 'summary', type: 'summary', success: true, message: '' }],
    });
    expect(requests).toEqual([]);
    await c2.subscribe(quiet.id);
    expect(requests).toEqual([{ sessionId: quiet.id, platform: 'webui' }]);
  });

  it('房间的用量按出生平台算：订阅之后、压缩做完之后请求用量都不填平台', async () => {
    const { server, host } = await setup();
    const requests: Array<{ sessionId: string; platform?: string }> = [];
    host.events.use.on('token:request', req => void requests.push(req));
    const c = client(server());
    await c.init();
    await c.subscribe(ROOM);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await host.events.use.emit('token:usage', {
      sessionId: ROOM,
      platform: 'test',
      contextWindow: 1000,
      maxTokens: 100,
      tokenBudget: 800,
      used: 200,
      usageRatio: 0.2,
      trimmed: false,
      untrimmedHistory: 100,
      reply: 0,
      historyMessages: 0,
      historyLimit: 0,
      breakdown: {} as never,
      parts: [],
    });
    await host.events.use.emit('session:step', {
      sessionId: ROOM,
      stepId: 'c',
      kind: 'compress',
      status: 'done',
      text: '',
    });
    expect(requests).toStrictEqual([{ sessionId: ROOM }, { sessionId: ROOM }]);
  });

  it('session/compress 调压缩服务，压完才回；没压成回错误', async () => {
    const { server, sm, host } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const calls: unknown[] = [];
    let failure: string | undefined;
    host.provide.use(compression, {
      compressAt: () => 0.7,
      async compress(sessionId, request) {
        calls.push([sessionId, request]);
        if (failure) throw new Error(failure);
      },
    });
    const c = client(server());
    await c.init();
    await c.subscribe(s.id);
    await c.call('session/compress', { sessionId: s.id });
    expect(calls).toEqual([[s.id, { reason: 'manual' }]]);

    failure = '摘要模型不在';
    expect((await c.fail('session/compress', { sessionId: s.id })).message).toContain('摘要模型不在');
  });

  it('会话历史的结构变了（压缩做完、清空消息历史、history:changed）：有人订阅、手上有用量的会话请 agent 重报一次，平台取那次用量的', async () => {
    const { server, sm, host } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const watched = await sm.createSession({ name: 'W' });
    const unseen = await sm.createSession({ name: 'U' });
    const c = client(server());
    await c.init();
    await c.subscribe(s.id);
    await c.subscribe(watched.id);
    const usage = (sessionId: string, platform: string) =>
      host.events.use.emit('token:usage', {
        sessionId,
        platform,
        contextWindow: 1000,
        maxTokens: 100,
        tokenBudget: 800,
        used: 200,
        usageRatio: 0.2,
        trimmed: false,
        untrimmedHistory: 100,
        reply: 0,
        historyMessages: 0,
        historyLimit: 0,
        breakdown: {} as never,
        parts: [],
      });
    await usage(s.id, 'cli');
    await usage(unseen.id, 'cli');
    const requests: Array<{ sessionId: string; platform?: string }> = [];
    host.events.use.on('token:request', req => void requests.push(req));
    const step = (sessionId: string, kind: string, status: 'start' | 'done' | 'error') =>
      host.events.use.emit('session:step', { sessionId, stepId: `${kind}-${status}`, kind, status, text: '' });

    await step(s.id, 'compress', 'start');
    await step(s.id, 'compress', 'error');
    await step(s.id, 'media', 'done');
    expect(requests, '没压成、别的步骤不算').toEqual([]);
    await step(s.id, 'compress', 'done');
    expect(requests).toEqual([{ sessionId: s.id, platform: 'cli' }]);
    await host.events.use.emit('history:changed', { sessionId: s.id });
    await host.hooks.use.run('memory:clear', { scope: 'session', sessionId: s.id, results: [] });
    expect(requests).toHaveLength(3);
    await host.hooks.use.run('memory:clear', { scope: 'all', results: [] });
    expect(requests, '全部清空：只请有人订阅、手上有用量的').toEqual([
      { sessionId: s.id, platform: 'cli' },
      { sessionId: s.id, platform: 'cli' },
      { sessionId: s.id, platform: 'cli' },
      { sessionId: s.id, platform: 'cli' },
    ]);
    await step(unseen.id, 'compress', 'done');
    await step(watched.id, 'compress', 'done');
    await host.events.use.emit('history:changed', { sessionId: unseen.id });
    expect(requests).toHaveLength(4);

    const sessionId = unseen.id;
    for (const change of [
      () => step(sessionId, 'compress', 'done'),
      () => host.events.use.emit('history:changed', { sessionId }),
      () => host.hooks.use.run('memory:clear', { scope: 'session', sessionId, results: [] }),
      () => host.hooks.use.run('memory:clear', { scope: 'all', results: [] }),
    ]) {
      await usage(sessionId, 'cli');
      expect((await c.subscribe(sessionId)).snapshot.items.some(i => i.kind === 'usage')).toBe(true);
      await c.call('session/unsubscribe', { sessionId });
      requests.length = 0;
      await change();
      const asked = () => requests.filter(req => req.sessionId === sessionId);
      expect(asked()).toEqual([]);
      const { snapshot } = await c.subscribe(sessionId);
      expect(snapshot.items.some(i => i.kind === 'usage')).toBe(false);
      await vi.waitFor(() => expect(asked()).toEqual([{ sessionId, platform: 'webui' }]));
      await c.call('session/unsubscribe', { sessionId });
    }
  });

  it('会话里的一步（session:step）：notice 从开始推到结束、结束时换成结果那一句，带 step（在做的为 running，做完、出错的为 ended）；回合里开始的算这一轮的条目，回合外的不挂回合；没开始过的结束不推；这一轮被停下时还在做的照旧在做', async () => {
    const { server, sm, host, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const step = (stepId: string, status: 'start' | 'done' | 'error', text: string) =>
      host.events.use.emit('session:step', { sessionId: s.id, stepId, kind: 'media', status, text });

    // 回合外
    await step('a', 'start', '正在识别附件');
    const started = c.notifications('item/started').map(p => p.item);
    expect(started.map(shape)).toEqual([
      { kind: 'notice', topic: 'media', text: '正在识别附件', attachments: [], step: 'running' },
    ]);
    expect(started[0].turnId).toBeUndefined();
    // 进行中的一步在之后订阅的客户端的快照里
    const late = client(server());
    await late.init();
    const lateSub = await late.subscribe(s.id);
    expect(late.timeline(s.id, lateSub).filter(i => i.kind === 'notice')).toMatchObject([{ step: 'running' }]);
    await step('a', 'done', '附件识别完了');
    await step('missing', 'done', '没开始过');
    expect(
      c
        .timeline(s.id, sub)
        .filter(i => i.kind === 'notice')
        .map(i => 'text' in i && i.text),
    ).toEqual(['附件识别完了']);

    // 回合里
    const turn = openTurn(s.id);
    await turn.inside(() => step('b', 'start', '正在识别附件'));
    await turn.think('想一下');
    await turn.inside(() => step('b', 'error', '识别失败'));
    const inTurn = c.timeline(s.id, sub).filter(i => i.turnId === turn.turnId);
    expect(inTurn.map(i => i.kind)).toEqual(['notice', 'reasoning', 'turn']);
    expect(inTurn[0]).toMatchObject({ topic: 'media', text: '识别失败', step: 'ended' });
    await turn.finish('silent');
    // 这一轮被停下时还在做的一步：照旧显示在做，做完时才收尾
    const stopped = openTurn(s.id);
    await stopped.inside(() => step('c', 'start', '正在识图'));
    await stopped.finish('aborted');
    const row = () => c.timeline(s.id, sub).find(i => i.itemId === 'step/c');
    expect(row()).toMatchObject({ step: 'running', turnId: stopped.turnId });
    await step('c', 'done', '识图完成');
    expect(row()).toMatchObject({ text: '识图完成', step: 'ended', turnId: stopped.turnId });
    // 做完的一步不在之后的快照里
    const after = client(server());
    await after.init();
    const afterSub = await after.subscribe(s.id);
    expect(after.timeline(s.id, afterSub).filter(i => i.kind === 'notice')).toEqual([]);
  });

  it('会话里的一步：两个会话用同一个 stepId 时各算各的，结束换的是自己会话那一行', async () => {
    const { server, sm, host } = await setup();
    const a = await sm.createSession({ name: 'A' });
    const b = await sm.createSession({ name: 'B' });
    const c = client(server());
    await c.init();
    const subs = { [a.id]: await c.subscribe(a.id), [b.id]: await c.subscribe(b.id) };
    const step = (sessionId: string, status: 'start' | 'done', text: string) =>
      host.events.use.emit('session:step', { sessionId, stepId: 'same', kind: 'compress', status, text });
    await step(a.id, 'start', '<A 在做>');
    await step(b.id, 'start', '<B 在做>');
    await step(a.id, 'done', '<A 做完>');
    await step(b.id, 'done', '<B 做完>');
    const rows = (id: string) =>
      c
        .timeline(id, subs[id])
        .filter(i => i.kind === 'notice')
        .map(i => ['text' in i && i.text, 'step' in i && i.step]);
    expect(rows(a.id)).toEqual([['<A 做完>', 'ended']]);
    expect(rows(b.id)).toEqual([['<B 做完>', 'ended']]);
  });

  it('会话里的一步：这一轮报出结局之后才开始的（回合结束时起头的后台工作）不挂这一轮', async () => {
    const { server, sm, host, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    host.hooks.use.middleware('agent:turn:after', async (_data, next) => {
      await next();
      await host.events.use.emit('session:step', {
        sessionId: s.id,
        stepId: 'after',
        kind: 'compress',
        status: 'start',
        text: '正在压缩',
      });
    });
    await openTurn(s.id).finish('replied');
    const row = c.timeline(s.id, sub).find(i => i.itemId === 'step/after');
    expect(row).toMatchObject({ step: 'running' });
    expect(row).not.toHaveProperty('turnId');
  });

  it('会话里的一步：在一个会话的回合里报别的会话的一步，不挂这一轮', async () => {
    const { server, sm, host, openTurn } = await setup();
    const a = await sm.createSession({ name: 'A' });
    const b = await sm.createSession({ name: 'B' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(b.id);
    const turn = openTurn(a.id);
    await turn.inside(() =>
      host.events.use.emit('session:step', {
        sessionId: b.id,
        stepId: 'other',
        kind: 'media',
        status: 'start',
        text: '正在识图',
      }),
    );
    const row = c.timeline(b.id, sub).find(i => i.itemId === 'step/other');
    expect(row).toMatchObject({ step: 'running' });
    expect(row).not.toHaveProperty('turnId');
    await turn.finish('silent');
  });

  it('会话里的一步：还在做的按开始的时刻并进快照，与早就开着的连接看到的先后一样', async () => {
    const { server, host, archive, openTurn } = await setup();
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    const t = openTurn(ROOM, { content: '<开轮>' });
    await t.inside(() =>
      host.events.use.emit('session:step', {
        sessionId: ROOM,
        stepId: 'see',
        kind: 'media',
        status: 'start',
        text: '正在识图',
      }),
    );
    // 与这一步错开一毫秒以上：按时间并
    await new Promise(resolve => setTimeout(resolve, 5));
    await archive.archiveIncoming({ ...t.message, userId: '424243', content: '<别人的话>' });
    await archive.archiveIncoming({ ...t.message, userId: '424244', content: '<下一句>' });
    const visible = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'user-message' || i.kind === 'notice' ? [i.text] : []));
    const late = client(server());
    await late.init();
    const lateSub = await late.subscribe(ROOM);
    expect(visible(c.timeline(ROOM, sub))).toEqual(['正在识图', '<别人的话>', '<下一句>']);
    expect(visible(late.timeline(ROOM, lateSub))).toEqual(['正在识图', '<别人的话>', '<下一句>']);
  });
});

describe('输入与回合', () => {
  const inputsOf = (items: SessionItem[]) =>
    items.flatMap(i => (i.kind === 'user-message' || i.kind === 'notice' ? [[i.text, i.turnId, i.entry]] : []));

  it('进了一轮的输入（提问与通知）带回合 id 与进入方式（开轮的 opened、插进来的 joined），线上不带是否被点名；实时推送与刷新后的历史一致', async () => {
    const { server, archive, openTurn } = await setup();
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    const group = openTurn(ROOM, { content: '<点名>', triggerType: 'immediate' });
    await group.ask();
    await group.inside(() =>
      archive.archiveIncoming(
        { ...group.message, content: '<插话>', userId: '424243', triggerType: 'interval' },
        { turnId: group.turnId, entry: 'joined' },
      ),
    );
    await group.inside(() =>
      archive.archiveIncoming(
        {
          content: '<通知>',
          sessionId: ROOM,
          platform: 'onebot',
          source: 'zz-reporter:1',
          hostNotice: { kind: 'zz-report', id: 'n1' },
        },
        { turnId: group.turnId, entry: 'joined' },
      ),
    );
    await group.finish('silent');

    const expected = [
      ['<点名>', group.turnId, 'opened'],
      ['<插话>', group.turnId, 'joined'],
      ['<通知>', group.turnId, 'joined'],
    ];
    const live = c.timeline(ROOM, sub);
    const { items } = await c.call('session/history', { sessionId: ROOM });
    expect(inputsOf(live)).toEqual(expected);
    expect(inputsOf(items)).toEqual(expected);
    // 过 schema 之前的原始帧：schema 会丢掉不认识的键
    expect(JSON.stringify(c.frames)).not.toContain('"addressed"');
  });

  it('不在回合里的输入（被触发判定或流控吞掉、影子归档的）不带回合 id，也不带进入方式', async () => {
    const { server, archive, openTurn } = await setup();
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    const t = openTurn(ROOM, { content: '<进了这一轮>', triggerType: 'immediate' });
    await t.ask();
    // 这一轮进行期间群里别人点名她的一句过了触发判定、被流控吞掉：影子归档带着触发类型，不带回合
    await archive.archiveIncoming({ ...t.message, userId: '424243', content: '<被吞掉>', triggerType: 'immediate' });
    await t.finish('silent');
    const expected = [
      ['<进了这一轮>', t.turnId, 'opened'],
      ['<被吞掉>', undefined, undefined],
    ];
    expect(inputsOf(c.timeline(ROOM, sub))).toEqual(expected);
    expect(inputsOf((await c.call('session/history', { sessionId: ROOM })).items)).toEqual(expected);
  });

  it('经网关真被触发判定吞掉的一条（这一轮在跑时群里别人没点名她的话）：群里的话一到就记、不带回合 id，开轮的与被吞的实时与刷新后都在这一轮之外、按到的先后', async () => {
    const entered = deferred();
    const release = deferred();
    const { app, c } = await startAgent([callProbe, { content: '完成' }], async () => {
      entered.resolve();
      await release.promise;
      return 'ok';
    });
    // 固定间隔 100 条：没点名的话不会被频率挑中
    await app.plugins.register(triggerPolicyPlugin, { intervalMode: 'fixed', fixedInterval: 100 });
    const gw = app.bind({ gateway }).gateway.use;
    const group = { sessionId: ROOM, platform: 'onebot', selfId: '10000', sessionType: 'group', groupId: '1' };
    const say = (content: string, userId: string) => gw.ingressMessage({ ...group, content, userId });
    const opened = say('<at self id="10000">Aalis</at> <点名>', '424242');
    await entered.promise;
    const sub = await c.subscribe(ROOM);
    await say('<没点名>', '424243');
    release.resolve();
    await opened;

    const turnId = c.timeline(ROOM, sub).find(i => i.kind === 'turn')?.turnId;
    expect(turnId).toEqual(expect.any(String));
    const expected = [
      [expect.stringContaining('<点名>'), undefined, undefined],
      ['<没点名>', undefined, undefined],
    ];
    expect(inputsOf(c.timeline(ROOM, sub))).toEqual(expected);
    expect(inputsOf((await c.call('session/history', { sessionId: ROOM })).items)).toEqual(expected);
  });

  it('经网关真被流控吞掉的一条（冷却中、这一轮在跑时群里过了频率闸的话）：群里的话一到就记、不带回合 id，开轮的与被吞的实时与刷新后都在这一轮之外、按到的先后', async () => {
    const entered = deferred();
    const release = deferred();
    const { app, c } = await startAgent([{ content: '<回一句>' }, callProbe, { content: '完成' }], async () => {
      entered.resolve();
      await release.promise;
      return 'ok';
    });
    // 固定间隔 1 条：每句都被频率挑中；回过一句之后冷却，只有点名她的穿透
    await app.plugins.register(triggerPolicyPlugin, { intervalMode: 'fixed', fixedInterval: 1 });
    await app.plugins.register(flowControlPlugin, { cooldownSeconds: 600 });
    const gw = app.bind({ gateway }).gateway.use;
    const group = { sessionId: ROOM, platform: 'onebot', selfId: '10000', sessionType: 'group', groupId: '1' };
    const say = (content: string, userId: string) => gw.ingressMessage({ ...group, content, userId });
    await say('<先说一句>', '424243');
    const opened = say('<at self id="10000">Aalis</at> <点名>', '424242');
    await entered.promise;
    const sub = await c.subscribe(ROOM);
    await say('<冷却中>', '424243');
    release.resolve();
    await opened;

    const [, second] = c.timeline(ROOM, sub).flatMap(i => (i.kind === 'turn' ? [i.turnId] : []));
    expect(second).toEqual(expect.any(String));
    const expected = [
      ['<先说一句>', undefined, undefined],
      [expect.stringContaining('<点名>'), undefined, undefined],
      ['<冷却中>', undefined, undefined],
    ];
    expect(inputsOf(c.timeline(ROOM, sub))).toEqual(expected);
    expect(inputsOf((await c.call('session/history', { sessionId: ROOM })).items)).toEqual(expected);
  });

  it('回合在跑时重连：这一轮的输入从在途条目给出、只出现一次，次序与之后的历史一致', async () => {
    const { server, sm, archive, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const t = openTurn(s.id, { content: '<开轮>' });
    await t.ask();
    await t.toolStart('call-1', 'probe');
    await t.save({
      role: 'assistant',
      content: null,
      toolCalls: [{ id: 'm1', type: 'function', function: { name: 'probe', arguments: '{}' } }],
    });
    await t.toolEnd('call-1', 'probe', 'ok');
    await t.save({ role: 'tool', content: 'ok', toolCallId: 'm1', metadata: { callId: 'call-1' } });
    // 工具之后插进来的一句
    await t.inside(() =>
      archive.archiveIncoming({ ...t.message, content: '<插进来>' }, { turnId: t.turnId, entry: 'joined' }),
    );

    const visible = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'user-message' ? [i.text] : i.kind === 'tool-call' ? [i.kind] : []));
    const c = client(server());
    await c.init();
    const { snapshot } = await c.subscribe(s.id);
    expect(visible(snapshot.items)).toEqual(['<开轮>', 'tool-call', '<插进来>']);
    expect(snapshot.items.filter(i => i.kind === 'user-message').map(i => i.turnId)).toEqual([t.turnId, t.turnId]);

    await t.finish('silent');
    const fresh = client(server());
    await fresh.init();
    expect(visible((await fresh.subscribe(s.id)).snapshot.items)).toEqual(['<开轮>', 'tool-call', '<插进来>']);
  });

  it('房间里回合在跑时重连：她这一轮还没有输出时别人说的话夹在它的条目中间，快照与这一轮收尾之后的历史同序', async () => {
    const { server, archive, openTurn } = await setup();
    const t = openTurn(ROOM, { content: '<开轮>' });
    await t.ask();
    await later();
    // 这一轮进行期间群里别人的一句被吞掉、影子归档（不带回合）
    await archive.archiveIncoming({ ...t.message, userId: '424243', content: '<之后别人的话>' });
    await later();
    await t.toolStart('call-1', 'probe');
    await t.save({
      role: 'assistant',
      content: null,
      toolCalls: [{ id: 'm1', type: 'function', function: { name: 'probe', arguments: '{}' } }],
    });
    await t.toolEnd('call-1', 'probe', 'ok');
    await t.save({ role: 'tool', content: 'ok', toolCallId: 'm1', metadata: { callId: 'call-1' } });

    const visible = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'user-message' ? [i.text] : i.kind === 'tool-call' ? [i.kind] : []));
    const c = client(server());
    await c.init();
    const { snapshot } = await c.subscribe(ROOM);
    await t.finish('silent');
    const fresh = client(server());
    await fresh.init();
    const settled = visible((await fresh.subscribe(ROOM)).snapshot.items);
    expect(settled).toEqual(['<开轮>', '<之后别人的话>', 'tool-call']);
    expect(visible(snapshot.items)).toEqual(settled);
  });

  /** 房间里的一轮与看它的几种办法：实时（一直开着的连接）与此刻新订阅取的快照，条目按 visible 列出 */
  async function watchRoom(visible: (items: Localized<SessionItem>[]) => string[]) {
    const started = await setup();
    const c = client(started.server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    return {
      ...started,
      live: () => visible(c.timeline(ROOM, sub)),
      fresh: async () => {
        const other = client(started.server());
        await other.init();
        return visible((await other.subscribe(ROOM)).snapshot.items);
      },
      /** 群里有人说了一句：记进存档，不带回合 */
      said: (content: string, userId: string) =>
        started.archive.archiveIncoming({ content, sessionId: ROOM, platform: 'onebot', userId }),
    };
  }
  /** 时间线按时间排：前后两条错开一毫秒以上 */
  const later = () => new Promise(resolve => setTimeout(resolve, 5));

  it('房间里她这一步的输出还没落库时别人说的话排在这一步之前，回合条目在这一轮的最下面、写下回合记录时落定：实时、这一轮在跑时取的快照、收尾之后的历史三处同序', async () => {
    const { openTurn, live, fresh, said } = await watchRoom(items =>
      items.flatMap(i =>
        i.kind === 'user-message' || i.kind === 'agent-message' || i.kind === 'reasoning'
          ? [i.text]
          : i.kind === 'tool-call'
            ? [i.itemId]
            : i.kind === 'turn'
              ? [`turn:${i.outcome ?? ''}`]
              : [],
      ),
    );
    await said('<甲>', '30001');
    await later();
    const t = openTurn(ROOM, { content: '<甲>', userId: '30001' });
    await t.think('想');
    await later();
    await t.text('我先查一下');
    await later();
    // 思考与正文还在流
    await said('<乙>', '30002');
    expect(live()).toEqual(['<甲>', '<乙>', '想', '我先查一下', 'turn:']);
    expect(await fresh()).toEqual(live());
    await t.generating('call-1', 'probe');
    // 发出调用：带调用的那条回复写下，这一步（思考、正文与调用）落定
    await t.save({
      role: 'assistant',
      content: '我先查一下',
      reasoningContent: '想',
      toolCalls: [{ id: 'm1', type: 'function', function: { name: 'probe', arguments: '{}' } }],
    });
    await t.toolStart('call-1', 'probe');
    await later();
    // 工具在跑：之后说的话接在这一步后面
    await said('<丙>', '30003');
    expect(live()).toEqual(['<甲>', '<乙>', '想', '我先查一下', 'call-1', '<丙>', 'turn:']);
    expect(await fresh()).toEqual(live());
    await t.toolEnd('call-1', 'probe', 'ok');
    await t.save({ role: 'tool', content: 'ok', toolCallId: 'm1', metadata: { callId: 'call-1' } });
    await later();
    // 结果写下之后说的话同样接在后面
    await said('<丁>', '30004');
    await later();
    expect(live()).toEqual(['<甲>', '<乙>', '想', '我先查一下', 'call-1', '<丙>', '<丁>', 'turn:']);
    expect(await fresh()).toEqual(live());
    await t.text('查好了');
    await later();
    // 回复还在流
    await said('<戊>', '30005');
    expect(live()).toEqual(['<甲>', '<乙>', '想', '我先查一下', 'call-1', '<丙>', '<丁>', '<戊>', '查好了', 'turn:']);
    expect(await fresh()).toEqual(live());
    // agent 的收尾：定稿校验、结束流、落库回复，再经出站的中间件发出
    await t.replyCheck();
    await t.streamDone();
    await t.save({ role: 'assistant', content: '查好了', metadata: { turnRecord: { outcome: 'replied' } } });
    await later();
    // 回复连同回合记录已落库、还没发出
    await said('<己>', '30006');
    await later();
    expect(live()).toEqual([
      '<甲>',
      '<乙>',
      '想',
      '我先查一下',
      'call-1',
      '<丙>',
      '<丁>',
      '<戊>',
      '查好了',
      'turn:',
      '<己>',
    ]);
    expect(await fresh()).toEqual(live());
    await t.reply('查好了');
    await later();
    // 回复发出之后，这一轮收尾之前
    await said('<庚>', '30007');
    const settled = ['<甲>', '<乙>', '想', '我先查一下', 'call-1', '<丙>', '<丁>', '<戊>', '查好了'];
    expect(live()).toEqual([...settled, 'turn:', '<己>', '<庚>']);
    expect(await fresh()).toEqual(live());
    await t.finish('replied');
    expect(live()).toEqual([...settled, 'turn:replied', '<己>', '<庚>']);
    expect(await fresh()).toEqual(live());
  });

  /** 存储写正文含 marker 的那一条时卡住，等 release 放行 */
  function holdSave(app: App, marker: string) {
    const gate = deferred();
    const mem = app.bind({ services }).services.use.get(memory);
    if (!mem) throw new Error('应有记忆服务');
    const save = mem.saveMessage.bind(mem);
    mem.saveMessage = async (sessionId, message) => {
      if (String(message.content).includes(marker)) await gate.promise;
      return save(sessionId, message);
    };
    return { release: () => gate.resolve() };
  }
  const userTextsAndCalls = (items: SessionItem[]) =>
    items.flatMap(i => (i.kind === 'user-message' ? [i.text] : i.kind === 'tool-call' ? [i.itemId] : []));
  type OpenTurn = ReturnType<Awaited<ReturnType<typeof setup>>['openTurn']>;
  /** agent 发出调用：写下带调用的那条回复 */
  const issue = (t: OpenTurn) =>
    t.save({
      role: 'assistant',
      content: null,
      toolCalls: [{ id: 'm1', type: 'function', function: { name: 'probe', arguments: '{}' } }],
    });
  /** 这次调用返回之后写下它的结果 */
  const result = (t: OpenTurn) =>
    t.save({ role: 'tool', content: 'ok', toolCallId: 'm1', metadata: { callId: 'call-1' } });

  it('群里一句话的时间戳取在她这一步写库之前、存储写得慢：她这一步等存档真写下才落定，实时、在跑时的快照与收尾之后的历史同序', async () => {
    const { app, openTurn, live, fresh, said } = await watchRoom(userTextsAndCalls);
    const slow = holdSave(app, '<慢>');
    const t = openTurn(ROOM, { content: '<开轮>' });
    await t.generating('call-1', 'probe');
    const saying = said('<慢>', '30002');
    await later();
    // agent 发出调用：带调用的那条回复的时间戳取在慢的那一条之后
    const issuing = issue(t);
    await later();
    slow.release();
    await saying;
    await issuing;
    await t.toolStart('call-1', 'probe');
    await t.toolEnd('call-1', 'probe', 'ok');
    await result(t);
    expect(live()).toEqual(['<慢>', 'call-1']);
    expect(await fresh()).toEqual(live());
    await t.finish('silent');
    expect(live()).toEqual(['<慢>', 'call-1']);
    expect(await fresh()).toEqual(live());
  });

  it('她这一步的工具都返回了、agent 还没写下结果时别人说的话：调用已写下，排在这一步之后，三处同序', async () => {
    const { openTurn, live, fresh, said } = await watchRoom(userTextsAndCalls);
    const t = openTurn(ROOM, { content: '<开轮>' });
    await t.generating('call-1', 'probe');
    await issue(t);
    await t.toolStart('call-1', 'probe');
    await t.toolEnd('call-1', 'probe', 'ok');
    await later();
    await said('<返回之后>', '30002');
    await later();
    await result(t);
    expect(live()).toEqual(['call-1', '<返回之后>']);
    expect(await fresh()).toEqual(live());
    await t.finish('silent');
    expect(await fresh()).toEqual(live());
  });

  it('调用写进存档之后才出的卡（没报生成进度的调用）落在调用那一条处：执行当中写进存档的条目排在它之后，实时、在跑时的快照与收尾之后的历史同序', async () => {
    const { openTurn, live, fresh, said } = await watchRoom(userTextsAndCalls);
    const t = openTurn(ROOM, { content: '<开轮>' });
    await t.save({
      role: 'assistant',
      content: null,
      toolCalls: [{ id: 'm1', type: 'function', function: { name: 'probe', arguments: '{}' } }],
    });
    await later();
    await t.toolStart('call-1', 'probe');
    await later();
    await said('<执行当中>', '30002');
    await later();
    expect(live()).toEqual(['call-1', '<执行当中>']);
    expect(await fresh()).toEqual(live());
    await t.toolEnd('call-1', 'probe', 'ok');
    await t.save({ role: 'tool', content: 'ok', toolCallId: 'm1', metadata: { callId: 'call-1' } });
    await t.finish('silent');
    expect(live()).toEqual(['call-1', '<执行当中>']);
    expect(await fresh()).toEqual(live());
  });

  it('调用与结果在工具都返回之后才一起写下的写法（别的 agent 实现可以这样写）：下一步开始执行时出的卡不落在上一步的结果处，执行当中别人说的话排在它之前，三处同序', async () => {
    const { openTurn, live, fresh, said } = await watchRoom(userTextsAndCalls);
    const t = openTurn(ROOM, { content: '<开轮>' });
    await t.toolStart('call-1', 'probe');
    await t.toolEnd('call-1', 'probe', 'ok');
    await issue(t);
    await result(t);
    await later();
    await t.toolStart('call-2', 'probe');
    await later();
    await said('<第二步当中>', '30002');
    await later();
    expect(live()).toEqual(['call-1', '<第二步当中>', 'call-2']);
    expect(await fresh()).toEqual(live());
    await t.toolEnd('call-2', 'probe', 'ok');
    await t.save({
      role: 'assistant',
      content: null,
      toolCalls: [{ id: 'm2', type: 'function', function: { name: 'probe', arguments: '{}' } }],
    });
    await t.save({ role: 'tool', content: 'ok', toolCallId: 'm2', metadata: { callId: 'call-2' } });
    await t.finish('silent');
    expect(live()).toEqual(['call-1', '<第二步当中>', 'call-2']);
    expect(await fresh()).toEqual(live());
  });

  it('上一轮的回复送达得慢、下一轮先送达收尾：这时打开的快照与实时、之后的历史同序', async () => {
    const { openTurn, live, fresh, said } = await watchRoom(items =>
      items.flatMap(i => (i.kind === 'user-message' || i.kind === 'agent-message' ? [i.text] : [])),
    );
    const answer = async (t: ReturnType<typeof openTurn>, text: string, delivery: Promise<OutboundDeliveryResult>) => {
      await t.text(text);
      await t.replyCheck();
      await t.streamDone();
      await t.save({ role: 'assistant', content: text, metadata: { turnRecord: { outcome: 'replied' } } });
      await t.reply(text, { delivery });
      await t.finish('replied');
    };
    const slowDelivery = deferred<OutboundDeliveryResult>();
    await said('<一问>', '30001');
    await later();
    await answer(openTurn(ROOM, { content: '<一问>', userId: '30001' }), '<一回>', slowDelivery.promise);
    await later();
    await said('<二问>', '30002');
    await later();
    await answer(openTurn(ROOM, { content: '<二问>', userId: '30002' }), '<二回>', Promise.resolve({ ok: true }));
    await later();
    const order = ['<一问>', '<一回>', '<二问>', '<二回>'];
    expect(live()).toEqual(order);
    expect(await fresh()).toEqual(order);
    slowDelivery.resolve({ ok: true });
    await later();
    expect(await fresh()).toEqual(order);
  });

  it('没有流式输出的回复（只报不答的宿主通知那一轮）在写下时出现：写下与发出之间别人说的话排在它之后，三处同序', async () => {
    const { openTurn, live, fresh, said } = await watchRoom(items =>
      items.flatMap(i => (i.kind === 'user-message' || i.kind === 'agent-message' ? [i.text] : [])),
    );
    const t = openTurn(ROOM, { content: '<通知>', source: 'host' });
    await t.streamDone();
    await t.save({ role: 'assistant', content: '<转述>', metadata: { turnRecord: { outcome: 'replied' } } });
    await later();
    await said('<写下之后>', '30001');
    await t.reply('<转述>');
    expect(live()).toEqual(['<转述>', '<写下之后>']);
    expect(await fresh()).toEqual(live());
    await t.finish('replied');
    expect(await fresh()).toEqual(live());
  });

  it('不是她回复的外发（指令的回复）在派发与送达之间别人说了话：送达记进存档时才出现，实时与刷新之后同序', async () => {
    const { host, archive, live, fresh, said } = await watchRoom(items =>
      items.flatMap(i => (i.kind === 'user-message' || i.kind === 'notice' ? [String(i.text)] : [])),
    );
    const out: OutgoingMessage = { sessionId: ROOM, platform: 'onebot', content: '<指令的回复>', source: 'command' };
    await host.events.use.emit('outbound:message', out);
    await later();
    await said('<别人的话>', '30001');
    await later();
    await archive.recordOutbound(out);
    expect(live()).toEqual(['<别人的话>', '<指令的回复>']);
    expect(await fresh()).toEqual(live());
  });

  it('她这一步还没落库时出现的别的条目（宿主提示与指令的回复、会话里的一步）同样排在这一步之前，调用写下之后这次调用发出的图排在它之后：实时与这一轮在跑时取的快照同序，收尾之后的历史里落了库的几条同序', async () => {
    const { host, archive, openTurn, live, fresh } = await watchRoom(items =>
      items.flatMap(i =>
        i.kind === 'tool-call'
          ? [i.itemId]
          : i.kind === 'agent-message' && i.text === ''
            ? ['<图>']
            : i.kind === 'user-message' || i.kind === 'agent-message' || i.kind === 'notice'
              ? [String(i.text)]
              : [],
      ),
    );
    /** 发出即推给界面，送达之后记进存档 */
    const send = async (out: OutgoingMessage) => {
      await host.events.use.emit('outbound:message', out);
      await archive.recordOutbound(out);
    };
    const t = openTurn(ROOM, { content: '<开轮>' });
    await t.text('我发张图');
    await t.generating('call-1', 'send_image');
    await later();
    const base = { sessionId: ROOM, platform: 'onebot', turnId: t.turnId };
    await t.inside(() => send({ ...base, content: '<宿主提示>', source: 'system' }));
    await later();
    await send({ sessionId: ROOM, platform: 'onebot', content: '<指令的回复>', source: 'command' });
    await later();
    const step = (status: 'start' | 'done', text: string) =>
      host.events.use.emit('session:step', { sessionId: ROOM, stepId: 'see', kind: 'media', status, text });
    await step('start', '正在识图');
    await later();
    await archive.archiveIncoming({ content: '<别人的话>', sessionId: ROOM, platform: 'onebot', userId: '30001' });
    const during = ['<宿主提示>', '<指令的回复>', '正在识图', '<别人的话>', '我发张图', 'call-1'];
    expect(live()).toEqual(during);
    expect(await fresh()).toEqual(during);

    // 发出调用：这一步落定，这次调用发出的图排在它之后
    await t.save({
      role: 'assistant',
      content: '我发张图',
      toolCalls: [{ id: 'm1', type: 'function', function: { name: 'send_image', arguments: '{}' } }],
    });
    await t.toolStart('call-1', 'send_image');
    await later();
    await t.inside(() =>
      send({
        ...base,
        content: '',
        source: 'agent',
        callId: 'call-1',
        attachments: [{ kind: 'image', data: 'https://example.invalid/cat.png' }],
      }),
    );
    await later();
    expect(live()).toEqual([...during, '<图>']);
    expect(await fresh()).toEqual(live());

    await step('done', '识图完成');
    await t.toolEnd('call-1', 'send_image', '{"ok":true}');
    await t.save({ role: 'tool', content: '{"ok":true}', toolCallId: 'm1', metadata: { callId: 'call-1' } });
    await t.finish('silent');
    // 会话里的一步做完了不留
    expect(await fresh()).toEqual(live().filter(text => text !== '识图完成'));
  });

  it('一步里并行的几次调用：调用写下之后，先返回一次、另一次还在跑或已被停下还没返回时别人说的话排在这一步之后；结果写下之后的同样接在后面', async () => {
    const { host, openTurn, live, fresh, said } = await watchRoom(items =>
      items.flatMap(i => (i.kind === 'user-message' ? [i.text] : i.kind === 'tool-call' ? [i.itemId] : [])),
    );
    const t = openTurn(ROOM, { content: '<开轮>' });
    await t.generating('call-a', 'probe', 0);
    await t.generating('call-b', 'probe', 1);
    await t.save({
      role: 'assistant',
      content: null,
      toolCalls: ['a', 'b'].map(x => ({
        id: `m${x}`,
        type: 'function' as const,
        function: { name: 'probe', arguments: '{}' },
      })),
    });
    await t.toolStart('call-a', 'probe');
    await t.toolStart('call-b', 'probe');
    await later();
    await t.toolEnd('call-b', 'probe', 'b');
    await said('<乙>', '30002');
    await later();
    expect(live()).toEqual(['call-a', 'call-b', '<乙>']);
    // 这一轮被停下：a 的结果过了 agent:tool:after（卡片落成 aborted），还没返回
    const stop = new AbortController();
    stop.abort();
    await t.inside(() =>
      host.hooks.use.run('agent:tool:after', {
        name: 'probe',
        result: 'a',
        toolCallContext: {
          sessionId: ROOM,
          people: [{ platform: 'webui', userId: 'console' }],
          turnId: t.turnId,
          callId: 'call-a',
          signal: stop.signal,
        },
        metadata: {},
      }),
    );
    await said('<丙>', '30003');
    await later();
    expect(live()).toEqual(['call-a', 'call-b', '<乙>', '<丙>']);
    expect(await fresh()).toEqual(live());
    await t.toolEnd('call-a', 'probe', 'a');
    for (const x of ['a', 'b'])
      await t.save({ role: 'tool', content: x, toolCallId: `m${x}`, metadata: { callId: `call-${x}` } });
    await later();
    await said('<丁>', '30004');
    expect(live()).toEqual(['call-a', 'call-b', '<乙>', '<丙>', '<丁>']);
    expect(await fresh()).toEqual(live());
  });

  it('没写进聊天记录的话在存档写下这一轮的回合记录时落定：出错收尾的一轮，之前别人说的话排在它前面，之后送达的出错通知排在它后面；实时与快照同序', async () => {
    const { host, archive, openTurn, live, fresh, said } = await watchRoom(items =>
      items.flatMap(i =>
        i.kind === 'user-message' || i.kind === 'agent-message' || i.kind === 'notice' ? [String(i.text)] : [],
      ),
    );
    const t = openTurn(ROOM, { content: '<开轮>' });
    await t.text('说到一半');
    await later();
    await said('<乙>', '30002');
    await later();
    // agent 出错收尾：结束流，发出出错的通知（这一轮的系统消息），写下回合记录；通知送达之后记进存档
    await t.streamDone();
    const failed: OutgoingMessage = {
      sessionId: ROOM,
      platform: 'onebot',
      content: '<出错了>',
      source: 'system',
      turnId: t.turnId,
    };
    await t.inside(() => host.events.use.emit('outbound:message', failed));
    expect(live()).toEqual(['<乙>', '说到一半']);
    await t.save({
      role: 'system',
      kind: WellKnownKinds.EventMarker,
      content: '',
      metadata: { turnRecord: { outcome: 'error' } },
    });
    await later();
    await said('<丙>', '30003');
    await archive.recordOutbound(failed);
    expect(live()).toEqual(['<乙>', '说到一半', '<丙>', '<出错了>']);
    expect(await fresh()).toEqual(live());
    await t.finish('error');
    expect(live()).toEqual(['<乙>', '说到一半', '<丙>', '<出错了>']);
    expect(await fresh()).toEqual(['<乙>', '<丙>', '<出错了>']);
  });

  it.each([
    'aborted',
    'interrupted',
    'error',
    'silent',
  ] as const)('群里一轮没有任何输出就收尾（%s）、这期间别人说了一句：回合条目在实时、在跑时的快照与收尾之后的历史里同一个位置', async outcome => {
    const { openTurn, live, fresh, said } = await watchRoom(items =>
      items.flatMap(i => (i.kind === 'user-message' ? [i.text] : i.kind === 'turn' ? [`turn:${i.outcome ?? ''}`] : [])),
    );
    await said('<甲>', '30001');
    await later();
    const t = openTurn(ROOM, { content: '<甲>', userId: '30001' });
    await later();
    await said('<乙>', '30002');
    await later();
    const during = await fresh();
    expect(during).toEqual(live());
    // agent 收尾：写下回合记录（没有落库的回复，另落一条只带记录的事件标记），再发 agent:turn:after
    await t.save({
      role: 'system',
      kind: WellKnownKinds.EventMarker,
      content: '',
      metadata: { turnRecord: { outcome } },
    });
    await t.finish(outcome);
    expect(live()).toEqual(['<甲>', '<乙>', `turn:${outcome}`]);
    expect(await fresh()).toEqual(live());
    expect(during).toEqual(['<甲>', '<乙>', 'turn:']);
  });

  it('房间里被打断的一轮说过的话写「没有发出：这一轮被打断」；生成了没执行的调用落成 aborted、标 notExecuted', async () => {
    const { server, openTurn } = await setup();
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    const t = openTurn(ROOM);
    await t.text('说到一半');
    await t.generating('c1', 'exec', 0, 5);
    await t.finish('interrupted');
    const items = c.timeline(ROOM, sub);
    expect(items.flatMap(i => (i.kind === 'agent-message' ? [i.undelivered?.reason] : []))).toEqual([
      '没有发出：这一轮被打断',
    ]);
    expect(items.flatMap(i => (i.kind === 'tool-call' ? [[i.itemId, i.status, i.notExecuted]] : []))).toEqual([
      ['c1', 'aborted', true],
    ]);
  });

  it('房间里被停下的一轮说过的话写「没有发出：这一轮已停止」', async () => {
    const { server, openTurn } = await setup();
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    const t = openTurn(ROOM);
    await t.text('说到一半');
    await t.finish('aborted');
    expect(c.timeline(ROOM, sub).flatMap(i => (i.kind === 'agent-message' ? [i.undelivered?.reason] : []))).toEqual([
      '没有发出：这一轮已停止',
    ]);
  });

  it('没有回复的一轮的模型与 token 从写下的回合记录取：实时、快照与历史相同；没完成的请求一并标明，形状不对的不认；回复了的只标在回复上', async () => {
    const { server, sm, openTurn } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(s.id);
    const model = { provider: 'p', model: 'm', promptTokens: 1200, cachedPromptTokens: 800, completionTokens: 40 };
    const marker = (turnRecord: unknown, modelInfo?: unknown): Message => ({
      role: 'system',
      kind: WellKnownKinds.EventMarker,
      content: '',
      metadata: { turnRecord, modelInfo },
    });
    const stopped = openTurn(s.id);
    await stopped.save(marker({ outcome: 'aborted', from: 0, unfinishedRequest: true }, model));
    await stopped.finish('aborted');
    const odd = openTurn(s.id);
    await odd.save(marker({ outcome: 'error', from: 0, unfinishedRequest: 'zz' }, 'zz'));
    await odd.finish('error');
    const replied = openTurn(s.id);
    await replied.save({
      role: 'assistant',
      content: '<答>',
      metadata: { turnRecord: { outcome: 'replied', from: 0 }, modelInfo: model },
    });
    await replied.reply('<答>', { modelInfo: model });
    await replied.finish('replied');

    const turns = (items: readonly SessionItem[]) =>
      items.flatMap(i => (i.kind === 'turn' ? [[i.outcome, i.model, i.unfinishedRequest]] : []));
    const expected = [
      ['aborted', model, true],
      ['error', undefined, undefined],
      ['replied', undefined, undefined],
    ];
    expect(turns(c.timeline(s.id, sub))).toEqual(expected);
    const late = client(server());
    await late.init();
    expect(turns((await late.subscribe(s.id)).snapshot.items)).toEqual(expected);
    expect(turns((await late.call('session/history', { sessionId: s.id })).items)).toEqual(expected);
  });

  it('历史按回合记录给出回合条目（结局与来源）：记在回复上的排在回复之后；只带记录的事件标记不出别的条目，记得不对的不认', async () => {
    const { server, sm, archive } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const save = (m: Message) => archive.saveMessage(s.id, m);
    await save({
      role: 'user',
      content: '<问>',
      timestamp: 1,
      metadata: { platform: 'webui', userId: 'console', turnId: 't1', turnEntry: 'opened' },
    });
    await save({
      role: 'assistant',
      content: '<答>',
      timestamp: 2,
      metadata: { turnId: 't1', turnRecord: { outcome: 'replied' } },
    });
    const marker = (turnId: string, timestamp: number, turnRecord: unknown): Message => ({
      role: 'system',
      kind: WellKnownKinds.EventMarker,
      content: '',
      timestamp,
      metadata: { turnId, turnRecord },
    });
    await save(marker('t2', 3, { outcome: 'silent', source: 'idle-trigger' }));
    await save(marker('t3', 4, { outcome: 'zz-unknown' }));
    await save({ role: 'system', kind: WellKnownKinds.EventMarker, content: '', timestamp: 5 });
    const c = client(server());
    await c.init();
    const { items } = await c.call('session/history', { sessionId: s.id });
    expect(items.map(shape)).toEqual([
      expect.objectContaining({ kind: 'user-message', text: '<问>' }),
      { kind: 'agent-message', text: '<答>', attachments: [] },
      { kind: 'turn', outcome: 'replied' },
      { kind: 'turn', outcome: 'silent', source: 'idle-trigger' },
      { kind: 'notice', topic: 'event-marker', text: '', attachments: [] },
      { kind: 'notice', topic: 'event-marker', text: '', attachments: [] },
    ]);
    expect(items.filter(i => i.kind === 'turn').map(i => [i.itemId, i.turnId])).toEqual([
      ['t1', 't1'],
      ['t2', 't2'],
    ]);
  });
});

describe('历史', () => {
  async function historyPages(c: ReturnType<typeof client>, sessionId: string, limit: number) {
    const pages: SessionItem[][] = [];
    let before: string | undefined;
    do {
      const page = await c.call('session/history', { sessionId, limit, before });
      pages.unshift(page.items);
      before = page.before;
    } while (before !== undefined);
    return pages;
  }

  it('最近一页只有在途回合的提问时，跳过已展示的提问，读到上一轮记录即可定界', async () => {
    const { app, server, sm, openTurn, host } = await setup();
    const { id: sessionId } = await sm.createSession();
    const c = client(server());
    await c.init();
    const stored: Message[] = [];
    for (const i of [9998, 9999]) {
      const metadata = { turnId: `t${i}` };
      stored.push(
        { role: 'user', timestamp: i * 2 + 1, content: '问', metadata },
        {
          role: 'assistant',
          timestamp: i * 2 + 2,
          content: '答',
          metadata: { ...metadata, turnRecord: { outcome: 'replied' } },
        },
      );
    }
    const reads: number[] = [];
    app.bind({ services }).services.use.get(memory)!.getFullHistory = async (_, n = Infinity) => {
      reads.push(n);
      return stored.slice(-n);
    };
    const turn = openTurn(sessionId);
    await turn.think('思考');
    const message: Message = { role: 'user', timestamp: 20001, content: '新问题', metadata: { turnId: turn.turnId } };
    stored.push(message);
    await host.events.use.emit('message-archive:written', { sessionId, message });
    const page = await c.call('session/history', { sessionId, limit: 1 });
    await turn.finish();
    expect(page.items).toEqual([]);
    expect(page.before).toBeDefined();
    expect(Math.max(...reads)).toBeLessThanOrEqual(4);
  });

  it.each(['普通分页', '在途回合的快照'])('长会话的%s不读到头，内容和游标与交回全部存档时一致', async mode => {
    const { app, server, openTurn } = await setup();
    const c = client(server());
    await c.init();
    const stored: Message[] = Array.from({ length: 600 }, (_, timestamp) => ({
      role: 'assistant',
      content: String(timestamp),
      timestamp,
      metadata: { turnId: `t${timestamp}`, turnRecord: { outcome: 'replied' } },
    }));
    const turn = mode === '在途回合的快照' ? openTurn(ROOM) : undefined;
    if (turn) {
      await turn.think('思考');
      stored.push({ role: 'user', content: '提问', timestamp: 600, metadata: { turnId: turn.turnId } });
      for (let i = 1; i <= 105; i++) stored.push({ role: 'user', content: '群消息', timestamp: 600 + i });
    }
    const mem = app.bind({ services }).services.use.get(memory)!;
    let readAll = false;
    mem.getFullHistory = async (_, limit = Infinity) => {
      readAll ||= limit >= stored.length;
      return stored.slice(-limit);
    };
    const page = async () =>
      turn ? (await c.subscribe(ROOM)).snapshot : c.call('session/history', { sessionId: ROOM });
    const actual = await page();
    mem.getFullHistory = async () => stored;
    expect(actual).toEqual(await page());
    await turn?.finish();
    expect(readAll).toBe(false);
  });

  it('群消息隔开工具组与整轮回复时，页内每一轮都从头读，拼页与整读的条目和编号一致', async () => {
    const { server, archive } = await setup();
    const save = (message: Message) => archive.saveMessage(ROOM, message);
    await save({ role: 'user', content: '更早' });
    await save({ role: 'user', content: '甲', metadata: { turnId: 'a' } });
    await save({ role: 'assistant', ...callTool('test', {}, 'model'), metadata: { turnId: 'b' } });
    await save({ role: 'tool', toolCallId: 'model', content: 'ok', metadata: { callId: 'c', turnId: 'b' } });
    await save({ role: 'user', content: '乙', metadata: { turnId: 'a' } });
    await save({ role: 'user', content: '路过' });
    await save({
      role: 'assistant',
      content: '答',
      metadata: { turnId: 'b' },
      segments: [
        { type: 'tool_call', callId: 'c', name: 'test', args: {}, result: 'ok', startTime: 7, endTime: 10 },
        { type: 'text', content: '答' },
      ],
    });
    const c = client(server());
    await c.init();
    const page = (limit: number, before?: string) => c.call('session/history', { sessionId: ROOM, limit, before });
    const whole = await page(100);
    expect(whole.items.filter(item => item.kind === 'tool-call')).toMatchObject([{ itemId: 'c', durationMs: 3 }]);
    for (const limit of [1, 2, 3]) {
      const last = await page(limit);
      expect(last.before).toBe(whole.items[1].itemId);
      const first = await page(limit, last.before);
      expect([...first.items, ...last.items]).toEqual(whole.items);
    }
  });

  it('等待回执的回复与新回合隔着一页群消息，快照和上一页按顺序各显示一次', async () => {
    const { server, archive, openTurn } = await setup();
    const slow = deferred<OutboundDeliveryResult>();
    const reply = async (
      content: string,
      delivery: Promise<OutboundDeliveryResult> = Promise.resolve({ ok: true }),
    ) => {
      const turn = openTurn(ROOM);
      await turn.save({ role: 'assistant', content, metadata: { turnRecord: { outcome: 'replied' } } });
      await turn.reply(content, { delivery });
      await turn.finish();
    };
    await archive.saveMessage(ROOM, { role: 'user', content: '最早' });
    const live = client(server());
    await live.init();
    await live.subscribe(ROOM);
    await reply('第一轮', slow.promise);
    const first = live.notifications('item/completed').find(({ item }) => item.kind === 'agent-message')!;
    for (let i = 0; i < 101; i++) {
      if (i === 2) await reply('第二轮');
      await archive.saveMessage(ROOM, { role: 'user', content: '群消息' });
    }
    await reply('第三轮');
    expect(live.notifications('session/resync')).toEqual([]);
    const c = client(server());
    await c.init();
    const { snapshot } = await c.subscribe(ROOM);
    slow.resolve({ ok: true });
    await macrotask();
    expect(snapshot.items.find(item => item.kind === 'agent-message')?.itemId).toBe(first.item.itemId);
    expect(snapshot.before).toBeDefined();
    const earlier = await c.call('session/history', { sessionId: ROOM, before: snapshot.before });
    const items = [...earlier.items, ...snapshot.items];
    expect(items.filter(item => item.kind === 'user-message')).toHaveLength(102);
    expect(items.filter(item => item.kind === 'agent-message').map(i => i.text)).toEqual([
      '第一轮',
      '第二轮',
      '第三轮',
    ]);
  });

  it('仍在跑的回合即使已写下回合记录，清掉存档也保留实时条目', async () => {
    const { server, host, openTurn } = await setup();
    const turn = openTurn(ROOM);
    await turn.save({ role: 'assistant', content: '回复', metadata: { turnRecord: { outcome: 'replied' } } });
    await host.memory.use.clearSession(ROOM);
    const c = client(server());
    await c.init();
    expect((await c.subscribe(ROOM)).snapshot.items.map(i => i.kind)).toEqual(['agent-message', 'turn']);
    await turn.finish();
  });

  it('回滚删掉已结束回合的存档后，快照不再显示等待回执的回复和结局', async () => {
    const { server, host, openTurn } = await setup();
    const slow = deferred<OutboundDeliveryResult>();
    const turn = openTurn(ROOM);
    await turn.save({ role: 'assistant', content: '回复', metadata: { turnRecord: { outcome: 'replied' } } });
    await turn.reply('回复', { delivery: slow.promise });
    await turn.finish();
    const c = client(server());
    await c.init();
    expect((await c.subscribe(ROOM)).snapshot.items.map(i => i.kind)).toEqual(['agent-message', 'turn']);
    await host.memory.use.clearSession(ROOM);
    await host.events.use.emit('history:changed', { sessionId: ROOM });
    expect(c.notifications('session/resync')).toHaveLength(1);
    expect((await c.subscribe(ROOM)).snapshot.items).toEqual([]);
    const count = c.notifications('item/completed').length;
    slow.resolve({ ok: false, error: '未送达' });
    await macrotask();
    expect(c.notifications('item/completed')).toHaveLength(count);
  });

  it('只回滚等待回执的那一轮、之后的消息还在：往前翻的一页同样不带它的回复和结局', async () => {
    const { server, host, archive, openTurn } = await setup();
    await archive.saveMessage(ROOM, { role: 'user', content: '之前' });
    const slow = deferred<OutboundDeliveryResult>();
    const turn = openTurn(ROOM);
    await turn.save({ role: 'assistant', content: '回复', metadata: { turnRecord: { outcome: 'replied' } } });
    await turn.reply('回复', { delivery: slow.promise });
    await turn.finish();
    for (const content of ['之后 1', '之后 2']) await archive.saveMessage(ROOM, { role: 'user', content });
    const stored = await host.memory.use.getFullHistory(ROOM, Infinity);
    const own = stored.filter(m => m.metadata?.turnId === turn.turnId).map(m => m.timestamp as number);
    expect(own).toHaveLength(1);
    await host.memory.use.deleteMessagesByTimestamps(ROOM, own);
    const c = client(server());
    await c.init();
    const latest = await c.call('session/history', { sessionId: ROOM, limit: 1 });
    const earlier = await c.call('session/history', { sessionId: ROOM, limit: 5, before: latest.before });
    expect([...earlier.items, ...latest.items].map(i => ('text' in i ? i.text : i.kind))).toEqual([
      '之前',
      '之后 1',
      '之后 2',
    ]);
    slow.resolve({ ok: true });
  });

  it('快照延伸到在途回合的开头，收尾后往前翻不会再读到这一轮的思考', async () => {
    const { server, archive, openTurn } = await setup();
    const say = (content: string) => archive.saveMessage(ROOM, { role: 'user', content });
    await say('更早');
    const turn = openTurn(ROOM);
    await turn.think('思考');
    await turn.save({ role: 'assistant', ...callTool('test', {}, 'model'), reasoningContent: '思考' });
    await turn.toolStart('c', 'test');
    await turn.toolEnd('c', 'test', 'ok');
    await turn.save({ role: 'tool', toolCallId: 'model', content: 'ok', metadata: { callId: 'c' } });
    for (let i = 0; i < 101; i++) await say('群消息');
    const c = client(server());
    await c.init();
    const { snapshot } = await c.subscribe(ROOM);
    await turn.save({
      role: 'assistant',
      content: '答',
      segments: [
        { type: 'reasoning_text', content: '思考' },
        { type: 'tool_call', callId: 'c', name: 'test', args: {}, result: 'ok' },
        { type: 'text', content: '答' },
      ],
    });
    await turn.finish();
    expect(snapshot.before).toBeDefined();
    const earlier = await c.call('session/history', { sessionId: ROOM, before: snapshot.before });
    expect(earlier.items).toMatchObject([{ kind: 'user-message', text: '更早' }]);
    expect(snapshot.items.filter(i => i.kind === 'reasoning')).toMatchObject([{ text: '思考' }]);
    expect(snapshot.items.filter(i => i.kind === 'user-message')).toHaveLength(101);
  });

  // 一轮存档 841 条：提问与 420 次调用（各是带调用的回复与结果），按读到的切页时读到的最早一条是第 16 次调用；第 200 次调用之前
  // 多一条别人的话时是第 16 次的结果，页首挪到第 17 次调用，收尾之后重新订阅时这一轮在最新一页里被它隔成两组
  it.each([
    ['页首是她被思考分成两段的一句话落定的那次调用', false, 'c16'],
    ['读到的最早一条是调用在更早处的工具结果', true, 'c17'],
  ])('订阅时在跑的一轮长过定界的上限（%s）：快照只给页首之后的部分，收尾前后往前翻到头、收尾之后重新订阅再往前翻到头，每个条目都只出现一次', async (_, extra, head) => {
    const { server, sm, archive, openTurn } = await setup();
    const { id: sessionId } = await sm.createSession({ name: 'S' });
    const earlier = openTurn(sessionId);
    await earlier.ask();
    await earlier.save({ role: 'assistant', content: '上一轮', metadata: { turnRecord: { outcome: 'replied' } } });
    await earlier.finish();

    const turn = openTurn(sessionId);
    await turn.ask();
    const segments: ContentSegment[] = [];
    for (let i = 0; i < 420; i++) {
      if (extra && i === 200) await archive.saveMessage(sessionId, { role: 'user', content: '路过' });
      const spoken: Array<['text' | 'reasoning_text', string]> =
        i === 0
          ? [
              ['reasoning_text', '想一想'],
              ['text', '第一步'],
            ]
          : i === 16
            ? [
                ['text', '前半'],
                ['reasoning_text', '中间想'],
                ['text', '后半'],
              ]
            : [];
      for (const [type, content] of spoken) {
        await (type === 'text' ? turn.text(content) : turn.think(content));
        segments.push({ type, content });
      }
      const of = (type: string) => spoken.flatMap(([kind, content]) => (kind === type ? [content] : []));
      await turn.generating(`c${i}`, 'probe');
      await turn.save({
        role: 'assistant',
        ...callTool('probe', {}, `m${i}`),
        content: of('text').join('') || null,
        reasoningContent: of('reasoning_text').join('') || undefined,
      });
      await turn.toolStart(`c${i}`, 'probe');
      await turn.toolEnd(`c${i}`, 'probe', 'ok');
      await turn.save({ role: 'tool', content: 'ok', toolCallId: `m${i}`, metadata: { callId: `c${i}` } });
      segments.push({ type: 'tool_call', callId: `c${i}`, name: 'probe', args: {}, result: 'ok' });
    }
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(sessionId);
    expect(sub.snapshot.items.find(item => item.kind === 'tool-call')?.itemId).toBe(head);

    /** 快照加上之后的推送，前面接上从快照的 before 往前翻到头的各页：条目 id 不重；这一轮的条目按种类收起来 */
    const ofTurn = async (reader = c, from = sub) => {
      const seen = reader.timeline(sessionId, from);
      for (let before = from.snapshot.before; before !== undefined; ) {
        const page = await reader.call('session/history', { sessionId, before });
        seen.unshift(...page.items);
        before = page.before;
      }
      expect(new Set(seen.map(item => item.itemId)).size).toBe(seen.length);
      const mine = seen.filter(item => item.turnId === turn.turnId);
      return {
        asks: mine.filter(item => item.kind === 'user-message').length,
        turns: mine.filter(item => item.kind === 'turn').length,
        said: mine.flatMap(item => (item.kind === 'agent-message' ? [item.text] : [])).join(''),
        thought: mine.flatMap(item => (item.kind === 'reasoning' ? [item.text] : [])).join(''),
        cards: mine.flatMap(item => (item.kind === 'tool-call' ? [`${item.itemId}:${item.result}`] : [])),
      };
    };
    const cards = Array.from({ length: 420 }, (_, i) => `c${i}:ok`);
    expect(await ofTurn()).toEqual({ asks: 1, turns: 1, said: '第一步前半后半', thought: '想一想中间想', cards });

    await turn.save({
      role: 'assistant',
      content: '做完了',
      segments: [...segments, { type: 'text', content: '做完了' }],
      metadata: { turnRecord: { outcome: 'replied' } },
    });
    await turn.finish();
    await macrotask();
    expect(await ofTurn()).toEqual({ asks: 1, turns: 1, said: '第一步前半后半做完了', thought: '想一想中间想', cards });

    // 收尾之后重新订阅：最新一页同样按读到的切开，带整轮时间线的回复只画调用在这一页里的那部分
    const again = client(server());
    await again.init();
    const fresh = await again.subscribe(sessionId);
    expect(fresh.snapshot.before).toBeDefined();
    expect(await ofTurn(again, fresh)).toEqual({
      asks: 1,
      turns: 1,
      said: '第一步前半后半做完了',
      thought: '想一想中间想',
      cards,
    });
  });

  /**
   * 拿到切过的快照的客户端：手里是快照加之后的推送；往前翻到头时把各页（limit 条一页）接在前面，之后的推送叠在这一整份上（翻之前
   * 推来的、手里没有的已经丢掉）
   */
  const scroller = (
    c: ReturnType<typeof client>,
    sessionId: string,
    sub: Awaited<ReturnType<ReturnType<typeof client>['subscribe']>>,
  ) => {
    let view = sub;
    return {
      async pageBack(limit?: number) {
        const items = c.timeline(sessionId, view);
        for (let before = sub.snapshot.before; before !== undefined; ) {
          const page = await c.call('session/history', { sessionId, before, limit });
          items.unshift(...page.items);
          before = page.before;
        }
        view = { snapshot: { ...sub.snapshot, items }, from: c.frames.length };
        return items;
      },
      /** 手里的条目：条目 id 不重；这一轮的按种类写成一个标签，别的条目连成一段的记一个「别人」 */
      labels(turnId: string) {
        const items = c.timeline(sessionId, view);
        expect(new Set(items.map(item => item.itemId)).size).toBe(items.length);
        return items
          .map(item =>
            item.turnId !== turnId
              ? '别人'
              : item.kind === 'tool-call'
                ? `${item.itemId}:${item.status}:${item.result}`
                : item.kind === 'agent-message'
                  ? item.text
                  : item.kind,
          )
          .filter((label, i, all) => label !== '别人' || all[i - 1] !== '别人');
      },
    };
  };
  const probeCall = (id: string) => ({ id, type: 'function' as const, function: { name: 'probe', arguments: '{}' } });
  type Turn = ReturnType<Awaited<ReturnType<typeof setup>>['openTurn']>;
  /** 工具返回，结果连同 agent:tool:after 写下的元数据落库 */
  const returned = async (turn: Turn, callId: string, toolCallId: string, result: string) => {
    const metadata = await turn.toolReturns(callId, 'probe', result);
    return () => turn.save({ role: 'tool', content: result, toolCallId, metadata: { ...metadata, callId } });
  };

  // 一批两次调用：a 先返回；b 等审批（没人在场，发起时就按没批准结算），返回之后才写下这一批的结果。它们开始执行后会话里进了 810 条
  // 别的消息再订阅，页首落在这些消息里：这一轮的提问、她说的话与两张卡都在页首之前，快照里没有。往前翻一页 10 条
  it.each([
    ['这一轮结束之前往前翻，a 在往前翻之后才结束', ['page', 'a', 'b', 'end']],
    ['这一轮结束之前往前翻，a 在往前翻之前结束、这一批的结果还没写下', ['a', 'page', 'b', 'end']],
    ['这一轮结束之后往前翻', ['a', 'b', 'end', 'page']],
  ] as const)('快照切掉的工具卡之后再推只换掉客户端已有的，不接到末尾；往前翻到头时它只出现一次、在原处、带着结果（%s）', async (_, steps) => {
    const { app, server, sm, archive, openTurn } = await setup();
    const { id: sessionId } = await sm.createSession({ name: 'S' });
    const turn = openTurn(sessionId);
    await turn.ask();
    await turn.text('先看看');
    await turn.generating('a', 'probe', 0);
    await turn.generating('b', 'probe', 1);
    await turn.save({ role: 'assistant', content: '先看看', toolCalls: [probeCall('ma'), probeCall('mb')] });
    await turn.toolStart('a', 'probe');
    await turn.toolStart('b', 'probe');
    for (let i = 0; i < 810; i++) await archive.saveMessage(sessionId, { role: 'user', content: `路过 ${i}` });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(sessionId);
    expect(sub.snapshot.items.filter(item => item.turnId === turn.turnId).map(item => item.kind)).toEqual(['turn']);
    await turn.inside(() =>
      app.bind({ approvals }).approvals.use.request({
        sessionId,
        turnId: turn.turnId,
        callId: 'b',
        people: [{ platform: 'webui', userId: 'console' }],
        tool: 'probe',
        alias: 'probe',
        args: {},
        rule: '<规则>',
        canAnswer: () => true,
        approver: 'owner',
        reason: '<原因>',
      }),
    );
    const view = scroller(c, sessionId, sub);
    let saveA: (() => Promise<void>) | undefined;
    for (const step of steps) {
      if (step === 'page') {
        const paged = await view.pageBack(10);
        // 翻出的一页里还在跑的是在跑的样子，结束了的带着结果
        expect(paged.find(item => item.itemId === 'a')).toMatchObject(
          saveA ? { status: 'completed', result: 'ok-a' } : { status: 'running' },
        );
      } else if (step === 'a') {
        saveA = await returned(turn, 'a', 'ma', 'ok-a');
      } else if (step === 'b') {
        const saveB = await returned(turn, 'b', 'mb', '没批准');
        await saveA?.();
        await saveB();
      } else {
        await turn.text('做完了');
        await turn.save({
          role: 'assistant',
          content: '做完了',
          segments: [
            { type: 'text', content: '先看看' },
            { type: 'tool_call', callId: 'a', name: 'probe', args: {}, result: 'ok-a' },
            { type: 'tool_call', callId: 'b', name: 'probe', args: {}, result: '没批准' },
            { type: 'text', content: '做完了' },
          ],
          metadata: { turnRecord: { outcome: 'replied' } },
        });
        await turn.reply('做完了');
        await turn.finish();
        await macrotask();
      }
    }
    expect(view.labels(turn.turnId)).toEqual([
      'user-message',
      '先看看',
      'a:completed:ok-a',
      'b:denied:没批准',
      '别人',
      '做完了',
      'turn',
    ]);
  });

  // 写下这一步或这一轮的产出之后、下一件事之前（执行前的钩子、外发之前的钩子还没放行）进了 810 条别的消息再订阅：还在流式的那一条、
  // 写下了回合记录的回合条目都在页首之前。这一轮结束之后重新订阅，最新一页里带时间线的回复只画最后一次调用之后的话
  it.each([
    [
      '调用写下之后、开始执行之前',
      async (turn: Turn) => {
        await turn.text('第一步');
        await turn.generating('a', 'probe');
        await turn.save({ role: 'assistant', content: '第一步', toolCalls: [probeCall('ma')] });
      },
      async (turn: Turn) => {
        await turn.toolStart('a', 'probe');
        await (await returned(turn, 'a', 'ma', 'ok-a'))();
        await turn.text('做完了');
        await turn.save({
          role: 'assistant',
          content: '做完了',
          segments: [
            { type: 'text', content: '第一步' },
            { type: 'tool_call', callId: 'a', name: 'probe', args: {}, result: 'ok-a' },
            { type: 'text', content: '做完了' },
          ],
          metadata: { turnRecord: { outcome: 'replied' } },
        });
        await turn.reply('做完了');
      },
      ['user-message', '第一步', 'a:completed:ok-a', '别人', '做完了', 'turn'],
    ],
    [
      '回复写下之后、发出之前',
      async (turn: Turn) => {
        await turn.text('回答');
        await turn.save({ role: 'assistant', content: '回答', metadata: { turnRecord: { outcome: 'replied' } } });
      },
      async (turn: Turn) => {
        await turn.reply('回答');
      },
      ['user-message', '回答', 'turn', '别人'],
    ],
  ])('%s进了长过定界上限的别的消息再订阅：快照与 streaming 不带页首之前的条目，它们之后再推不接到末尾，往前翻到头时各出现一次；结束之后重新订阅也一样', async (_, before, after, expected) => {
    const { server, sm, archive, openTurn } = await setup();
    const { id: sessionId } = await sm.createSession({ name: 'S' });
    const turn = openTurn(sessionId);
    await turn.ask();
    await before(turn);
    for (let i = 0; i < 810; i++) await archive.saveMessage(sessionId, { role: 'user', content: `路过 ${i}` });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(sessionId);
    expect(sub.snapshot.items.some(item => item.turnId === turn.turnId && item.kind !== 'turn')).toBe(false);
    expect(sub.snapshot.streaming).toEqual([]);
    await after(turn);
    await turn.finish();
    await macrotask();
    const view = scroller(c, sessionId, sub);
    await view.pageBack();
    expect(view.labels(turn.turnId)).toEqual(expected);

    const again = client(server());
    await again.init();
    const fresh = scroller(again, sessionId, await again.subscribe(sessionId));
    await fresh.pageBack();
    expect(fresh.labels(turn.turnId)).toEqual(expected);
  });

  // 房间里一轮说了话、调用了一次，之后进了 810 条别的消息再订阅：页首落在这些消息里。这一轮结束、回复还在等送达结果时往前翻，
  // 翻出的这一轮的条目与一直订阅着的客户端收到的一样
  it('一轮长过定界的上限、已经结束、还在等房间的送达结果时往前翻：这一轮的条目与快照一样取自实时记录、itemId 相同', async () => {
    const { server, archive, openTurn } = await setup();
    const watcher = client(server());
    await watcher.init();
    const watched = await watcher.subscribe(ROOM);
    const turn = openTurn(ROOM);
    await turn.ask();
    await turn.text('先看看');
    await turn.generating('a', 'probe');
    await turn.save({ role: 'assistant', content: '先看看', toolCalls: [probeCall('ma')] });
    await turn.toolStart('a', 'probe');
    await (await returned(turn, 'a', 'ma', 'ok-a'))();
    for (let i = 0; i < 810; i++) await archive.saveMessage(ROOM, { role: 'user', content: `路过 ${i}` });
    const c = client(server());
    await c.init();
    const sub = await c.subscribe(ROOM);
    expect(sub.snapshot.items.filter(item => item.turnId === turn.turnId).map(item => item.kind)).toEqual(['turn']);
    const slow = deferred<OutboundDeliveryResult>();
    await turn.text('做完了');
    await turn.save({
      role: 'assistant',
      content: '做完了',
      segments: [
        { type: 'text', content: '先看看' },
        { type: 'tool_call', callId: 'a', name: 'probe', args: {}, result: 'ok-a' },
        { type: 'text', content: '做完了' },
      ],
      metadata: { turnRecord: { outcome: 'replied' } },
    });
    await turn.reply('做完了', { delivery: slow.promise });
    await turn.finish();
    await macrotask();
    const mine = (items: SessionItem[]) => items.filter(item => item.turnId === turn.turnId);
    const paged = await scroller(c, ROOM, sub).pageBack(10);
    expect(mine(paged)).toEqual(mine(watcher.timeline(ROOM, watched)));
    slow.resolve({ ok: true });
  });

  it('存档消息的条目 id 只取时间戳：一到就记下的那一条补写之后，指向它的翻页游标照样有效、条目 id 不变', async () => {
    const { server, archive } = await setup();
    const c = client(server());
    await c.init();
    const said = (content: string): IncomingMessage => ({
      content,
      sessionId: ROOM,
      platform: 'onebot',
      userId: '424242',
    });
    const first = said('<甲>');
    await archive.recordArrival(first);
    const later = said('<乙>');
    await archive.recordArrival(later);
    const page = await c.call('session/history', { sessionId: ROOM, limit: 1 });
    expect(page.items.map(i => ('text' in i ? i.text : i.kind))).toEqual(['<乙>']);
    await archive.archiveIncoming({ ...later, content: '<乙改>' });
    const earlier = await c.call('session/history', { sessionId: ROOM, limit: 1, before: page.before });
    expect(earlier.items.map(i => ('text' in i ? i.text : i.kind))).toEqual(['<甲>']);
    const again = await c.call('session/history', { sessionId: ROOM, limit: 1 });
    expect(again.items.map(i => [i.itemId, 'text' in i ? i.text : i.kind])).toEqual([[page.items[0].itemId, '<乙改>']]);
  });

  it('同一时间戳有几条（不经存档直接写进记忆的）：条目 id 按存储里的先后加序号，各种页长翻页都一样', async () => {
    const { server, sm, host } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const asked = (content: string, timestamp: number): Message => ({
      role: 'user',
      content,
      timestamp,
      metadata: { platform: 'webui', userId: 'console' },
    });
    for (const m of [asked('<一>', 10), asked('<二>', 10), asked('<三>', 10), asked('<四>', 11)]) {
      await host.memory.use.saveMessage(s.id, m);
    }
    const c = client(server());
    await c.init();
    const whole = (await c.call('session/history', { sessionId: s.id })).items;
    const ids = whole.map(i => i.itemId);
    expect(new Set(ids).size).toBe(4);
    for (const limit of [1, 2, 3]) {
      const pages = await historyPages(c, s.id, limit);
      expect(
        pages.flat().map(i => i.itemId),
        `页长 ${limit}`,
      ).toEqual(ids);
    }
  });

  it('按时间戳读历史的存储把插进来的输入排进了工具调用组（调用与结果之间）：归并时挪到组后，工具卡带着结果；各种页长翻页都不拆开这一组，拼起来与整读相同', async () => {
    const { server, sm, archive } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const save = (m: Message) => archive.saveMessage(s.id, m);
    const asked = (content: string, timestamp: number, turn: Record<string, string> = {}): Message => ({
      role: 'user',
      content,
      timestamp,
      metadata: { platform: 'webui', userId: 'console', ...turn },
    });
    // 存储的次序就是按时间戳读回的次序：组的结果按 T0+1 记时间戳，组写完之后插进来的输入时间戳更早，排在调用与结果之间
    await save(asked('<更早一>', 1));
    await save(asked('<更早二>', 2));
    await save(asked('<问>', 3, { turnId: 't1', turnEntry: 'opened' }));
    await save({
      role: 'assistant',
      content: null,
      timestamp: 4,
      metadata: { turnId: 't1' },
      toolCalls: [{ id: 'm1', type: 'function', function: { name: 'probe', arguments: '{}' } }],
    });
    await save(asked('<插进来>', 4, { turnId: 't1', turnEntry: 'joined' }));
    await save({
      role: 'tool',
      content: 'ok',
      toolCallId: 'm1',
      timestamp: 5,
      metadata: { turnId: 't1', callId: 'c1' },
    });
    await save({ role: 'assistant', content: '<答>', timestamp: 6, metadata: { turnId: 't1' } });
    const c = client(server());
    await c.init();
    const whole = (await c.call('session/history', { sessionId: s.id })).items;
    expect(whole.map(i => [i.kind, 'text' in i ? i.text : i.kind === 'tool-call' ? [i.status, i.result] : ''])).toEqual(
      [
        ['user-message', '<更早一>'],
        ['user-message', '<更早二>'],
        ['user-message', '<问>'],
        ['tool-call', ['completed', 'ok']],
        ['user-message', '<插进来>'],
        ['agent-message', '<答>'],
      ],
    );
    for (const limit of [1, 2, 3]) {
      const pages = await historyPages(c, s.id, limit);
      expect(pages.flat(), `页长 ${limit}`).toEqual(whole);
    }
  });

  it('一轮里工具执行当中写进存档的条目把她的输出隔成几组：每组按这一轮的时间线画出自己那一段（思考与工具带用时），执行当中的条目排在调用之后', async () => {
    const { server, sm, archive } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const save = (m: Message) => archive.saveMessage(s.id, m);
    const issue = (timestamp: number, content: string, reasoningContent: string, ...ids: string[]): Message => ({
      role: 'assistant',
      content,
      reasoningContent,
      timestamp,
      metadata: { turnId: 't1' },
      toolCalls: ids.map(id => ({ id, type: 'function', function: { name: 'probe', arguments: '{}' } })),
    });
    const result = (timestamp: number, toolCallId: string, callId: string): Message => ({
      role: 'tool',
      content: 'ok',
      toolCallId,
      timestamp,
      metadata: { turnId: 't1', callId },
    });
    const meanwhile = (timestamp: number, content: string): Message => ({
      role: 'user',
      content,
      timestamp,
      metadata: { platform: 'webui', userId: 'console' },
    });
    const call = (callId: string, startTime: number) =>
      ({
        type: 'tool_call',
        name: 'probe',
        args: {},
        result: 'ok',
        startTime,
        endTime: startTime + 600,
        callId,
      }) as const;
    await save({ role: 'user', content: '<问>', timestamp: 1, metadata: { turnId: 't1', turnEntry: 'opened' } });
    // 第一步并行两次调用，第二步一次；两步执行当中各有一条写进存档
    await save(issue(2, '先查两处', '想', 'm1', 'm2'));
    await save(meanwhile(3, '<第一步当中>'));
    await save(result(4, 'm1', 'c1'));
    await save(result(5, 'm2', 'c2'));
    await save(issue(6, '再查一处', '再想', 'm3'));
    await save(meanwhile(7, '<第二步当中>'));
    await save(result(8, 'm3', 'c3'));
    await save({
      role: 'assistant',
      content: '<答>',
      timestamp: 9,
      metadata: { turnId: 't1', turnRecord: { outcome: 'replied' } },
      segments: [
        { type: 'reasoning_text', content: '想', startTime: 1000, endTime: 1500, tokens: 7 },
        { type: 'text', content: '先查两处' },
        call('c1', 2000),
        call('c2', 2000),
        { type: 'reasoning_text', content: '再想', startTime: 3000, endTime: 3200 },
        { type: 'text', content: '再查一处' },
        call('c3', 4000),
        { type: 'reasoning_text', content: '想好了', startTime: 5000, endTime: 5100 },
        { type: 'text', content: '<答>' },
      ],
    });
    const c = client(server());
    await c.init();
    const { items } = await c.call('session/history', { sessionId: s.id });
    expect(
      items.flatMap(i =>
        i.kind === 'reasoning'
          ? [['reasoning', i.text, i.durationMs, i.tokens]]
          : i.kind === 'tool-call'
            ? [['tool-call', i.itemId, i.durationMs]]
            : i.kind === 'user-message' || i.kind === 'agent-message'
              ? [[i.kind, i.text]]
              : [],
      ),
    ).toEqual([
      ['user-message', '<问>'],
      ['reasoning', '想', 500, 7],
      ['agent-message', '先查两处'],
      ['tool-call', 'c1', 600],
      ['tool-call', 'c2', 600],
      ['user-message', '<第一步当中>'],
      ['reasoning', '再想', 200, undefined],
      ['agent-message', '再查一处'],
      ['tool-call', 'c3', 600],
      ['user-message', '<第二步当中>'],
      ['reasoning', '想好了', 100, undefined],
      ['agent-message', '<答>'],
    ]);
  });

  it('存档里看不到文字的思考（空文字、记了开始与结束）：照样是一条思考，带用时与 token；没记时刻的空思考不画', async () => {
    const { server, sm, archive } = await setup();
    const s = await sm.createSession({ name: 'S' });
    await archive.saveMessage(s.id, {
      role: 'user',
      content: '<问>',
      timestamp: 1,
      metadata: { turnId: 't1', turnEntry: 'opened' },
    });
    await archive.saveMessage(s.id, {
      role: 'assistant',
      content: '<答>',
      timestamp: 2,
      metadata: { turnId: 't1', turnRecord: { outcome: 'replied' } },
      segments: [
        { type: 'reasoning_text', content: '', startTime: 1000, endTime: 1800, tokens: 42 },
        { type: 'text', content: '先说一句' },
        { type: 'reasoning_text', content: '' },
        { type: 'text', content: '<答>' },
      ],
    });
    const c = client(server());
    await c.init();
    const { items } = await c.call('session/history', { sessionId: s.id });
    expect(
      items.flatMap(i =>
        i.kind === 'reasoning'
          ? [['reasoning', i.text, i.durationMs, i.tokens]]
          : i.kind === 'user-message' || i.kind === 'agent-message'
            ? [[i.kind, i.text]]
            : [],
      ),
    ).toEqual([
      ['user-message', '<问>'],
      ['reasoning', '', 800, 42],
      ['agent-message', '先说一句'],
      ['agent-message', '<答>'],
    ]);
  });

  it('历史里的工具卡同样分批：发出它的那条带工具调用的回复相同的一批（模型在后一步重用了调用 id 也按发出它的那一步认），别的组里同一位次的一步另成一批，新旧两种存档格式一样；没记调用 id 的没有', async () => {
    const { server, sm, archive } = await setup();
    const step = (id: string, ...calls: string[]): Message => ({
      role: 'assistant',
      content: '',
      metadata: { turnId: id },
      toolCalls: calls.map(call => ({ id: call, type: 'function', function: { name: 'probe', arguments: '{}' } })),
    });
    const result = (turnId: string, toolCallId: string, callId?: string): Message => ({
      role: 'tool',
      content: 'ok',
      toolCallId,
      metadata: { turnId, ...(callId === undefined ? {} : { callId }) },
    });
    const reply = (turnId: string, timeline: boolean, segments: ContentSegment[]): Message => ({
      role: 'assistant',
      content: '好了',
      metadata: { turnId },
      ...(timeline && { segments: [...segments, { type: 'text', content: '好了' }] }),
    });
    const sessions: Record<string, Message[]> = {};
    for (const timeline of [true, false]) {
      const s = await sm.createSession({ name: timeline ? '新格式' : '旧格式' });
      const turnId = `t-${s.id}`;
      const next = `t2-${s.id}`;
      const messages: Message[] = [
        step(turnId, 'm1', 'm2'),
        result(turnId, 'm1', 'c1'),
        result(turnId, 'm2', 'c2'),
        step(turnId, 'm1'),
        result(turnId, 'm1', 'c3'),
        step(turnId, 'm9'),
        result(turnId, 'm9'),
        reply(turnId, timeline, [
          { type: 'tool_call', name: 'probe', args: {}, result: 'ok', callId: 'c1' },
          { type: 'tool_call', name: 'probe', args: {}, result: 'ok', callId: 'c2' },
          { type: 'tool_call', name: 'probe', args: {}, result: 'ok', callId: 'c3' },
          { type: 'tool_call', name: 'probe', args: {}, result: 'ok' },
        ]),
        step(next, 'm1'),
        result(next, 'm1', 'c5'),
        reply(next, timeline, [{ type: 'tool_call', name: 'probe', args: {}, result: 'ok', callId: 'c5' }]),
      ];
      for (const [index, message] of messages.entries())
        await archive.saveMessage(s.id, { ...message, timestamp: index + 1 });
      sessions[s.id] = messages;
    }
    const c = client(server());
    await c.init();
    for (const sessionId of Object.keys(sessions)) {
      const { items } = await c.call('session/history', { sessionId });
      const batches = items.flatMap(i => (i.kind === 'tool-call' ? [i.batch] : []));
      expect(batches, sessionId).toHaveLength(5);
      const [first, second, third, fourth, fifth] = batches;
      expect(first).toEqual(expect.any(String));
      expect(second).toBe(first);
      expect(third).toEqual(expect.any(String));
      expect(third).not.toBe(first);
      expect(fourth).toBeUndefined();
      expect(fifth).toEqual(expect.any(String));
      expect(fifth, '下一轮那一组的第一步').not.toBe(first);
    }
  });

  it('session/history 由存档归并：before 往前翻页，一轮的工具调用组不拆在两页；会话不存在回 not-found', async () => {
    const { server, sm, archive } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const save = (m: Message) => archive.saveMessage(s.id, m);
    for (let i = 0; i < 3; i++) {
      await save({
        role: 'user',
        content: `问 ${i}`,
        timestamp: 10 * i + 1,
        metadata: { platform: 'webui', userId: 'console' },
      });
      await save({
        role: 'assistant',
        content: null,
        timestamp: 10 * i + 2,
        toolCalls: [{ id: `c${i}`, type: 'function', function: { name: 'probe', arguments: '{}' } }],
      });
      await save({ role: 'tool', content: `结果 ${i}`, toolCallId: `c${i}`, timestamp: 10 * i + 3 });
      await save({ role: 'assistant', content: `答 ${i}`, timestamp: 10 * i + 4 });
    }
    const c = client(server());
    await c.init();
    const whole = await c.call('session/history', { sessionId: s.id });
    expect(whole.before).toBeUndefined();
    const pages = await historyPages(c, s.id, 3);
    expect(pages.length).toBeGreaterThan(2);
    expect(pages.flat()).toEqual(whole.items);
    expect(whole.items.map(i => [i.kind, 'text' in i ? i.text : 'name' in i ? i.name : ''])).toEqual(
      [0, 1, 2].flatMap(i => [
        ['user-message', `问 ${i}`],
        ['tool-call', 'probe'],
        ['agent-message', `答 ${i}`],
      ]),
    );
    expect((await c.fail('session/history', { sessionId: 'session-nope' })).data?.code).toBe('not-found');
    const expired = await c.fail('session/history', { sessionId: s.id, before: 'missing-cursor' });
    expect(expired.data?.code).toBe('not-found');
    expect(expired.message).toContain('missing-cursor');
  });

  it('重试的各版正文各成一条：房间里最后一版是回复，没过校验的那版标「没有发出」与原因（原因是文字对象）；owner 自己的会话不标', async () => {
    const { server, sm, archive } = await setup();
    const mine = await sm.createSession({ name: '我的' });
    for (const sessionId of [ROOM, mine.id]) {
      await archive.saveMessage(sessionId, {
        role: 'assistant',
        content: '第二版',
        timestamp: 5,
        metadata: { turnId: `t-${sessionId}` },
        segments: [
          { type: 'reasoning_text', content: '想一想' },
          { type: 'text', content: '第一版' },
          { type: 'rejected', reason: { i18n: 'zz-test', key: 'missing', source: '缺失字段：mood' } },
          { type: 'text', content: '第二版' },
        ],
      });
    }
    const c = client(server());
    await c.init();
    const said = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'agent-message' ? [[i.text, i.undelivered?.reason]] : []));
    expect(said((await c.call('session/history', { sessionId: ROOM })).items)).toEqual([
      ['第一版', '没有发出：缺失字段：mood'],
      ['第二版', undefined],
    ]);
    expect(said((await c.call('session/history', { sessionId: mine.id })).items)).toEqual([
      ['第一版', undefined],
      ['第二版', undefined],
    ]);
  });

  it('相邻两轮之间没有提问：各归各的回合，前一轮按旧格式落库的工具调用不被后一轮的时间线盖掉', async () => {
    const { server, sm, archive } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const save = (m: Message) => archive.saveMessage(s.id, m);
    await save({
      role: 'assistant',
      content: '先看看',
      timestamp: 1,
      metadata: { turnId: 't1' },
      toolCalls: [{ id: 'm1', type: 'function', function: { name: 'probe', arguments: '{}' } }],
    });
    await save({
      role: 'tool',
      content: 'ok',
      toolCallId: 'm1',
      timestamp: 2,
      metadata: { turnId: 't1', callId: 'c1' },
    });
    await save({
      role: 'assistant',
      content: '好了',
      timestamp: 3,
      metadata: { turnId: 't2' },
      segments: [
        { type: 'tool_call', name: 'probe', args: {}, result: 'ok', callId: 'c2' },
        { type: 'text', content: '好了' },
      ],
    });
    const c = client(server());
    await c.init();
    const { items } = await c.call('session/history', { sessionId: s.id });
    expect(items.map(i => [i.kind, i.turnId, i.itemId])).toEqual([
      ['agent-message', 't1', expect.any(String)],
      ['tool-call', 't1', 'c1'],
      ['tool-call', 't2', 'c2'],
      ['agent-message', 't2', expect.any(String)],
    ]);
  });

  it('刷新后仍在：平台没收下的回复按投递失败记录标出，已发出与审批的结局按工具结果的元数据还原', async () => {
    const { server, archive } = await setup();
    const save = (m: Message) => archive.saveMessage(ROOM, m);
    const settlement = { state: 'expired', source: 'absent', at: 7 } as const;
    await save({
      role: 'assistant',
      content: null,
      timestamp: 1,
      metadata: { turnId: 't1' },
      toolCalls: [
        { id: 'm1', type: 'function', function: { name: 'send_attachment', arguments: '{}' } },
        { id: 'm2', type: 'function', function: { name: 'exec', arguments: '{"command":"ls"}' } },
      ],
    });
    await save({
      role: 'tool',
      content: '{"ok":true}',
      toolCallId: 'm1',
      timestamp: 2,
      metadata: { turnId: 't1', callId: 'c1', sentToRoom: true },
    });
    await save({
      role: 'tool',
      content: '{"error":"需要批准的操作没有执行"}',
      toolCallId: 'm2',
      timestamp: 3,
      metadata: { turnId: 't1', callId: 'c2', approval: { id: 'ap-1', ...settlement } },
    });
    await save({
      role: 'assistant',
      content: '发好了',
      timestamp: 4,
      metadata: { turnId: 't1' },
      segments: [
        { type: 'tool_call', name: 'send_attachment', args: {}, result: '{"ok":true}', callId: 'c1' },
        { type: 'tool_call', name: 'exec', args: { command: 'ls' }, result: '{"error":"x"}', callId: 'c2' },
        { type: 'text', content: '发好了' },
      ],
    });
    await save({
      role: 'system',
      kind: WellKnownKinds.OutboundDeliveryFailed,
      content: '[投递回报] 没送达',
      timestamp: 5,
      metadata: { turnId: 't1', error: '群已解散' },
    });
    // 经工具发出的失败（带 callId）不算到这一轮的回复上，记在后面也一样
    await save({
      role: 'system',
      kind: WellKnownKinds.OutboundDeliveryFailed,
      content: '[投递回报] 没送达',
      timestamp: 6,
      metadata: { turnId: 't1', callId: 'c1', error: '上传失败' },
    });
    const c = client(server());
    await c.init();
    const { items } = await c.call('session/history', { sessionId: ROOM });
    expect(items.map(shape)).toEqual([
      expect.objectContaining({ kind: 'tool-call', name: 'send_attachment', status: 'completed', sentToRoom: true }),
      expect.objectContaining({ kind: 'tool-call', name: 'exec', status: 'denied', approvalId: 'ap-1', settlement }),
      {
        kind: 'agent-message',
        text: '发好了',
        attachments: [],
        undelivered: { reason: '没有发出：平台没收下（群已解散）' },
      },
    ]);
  });

  it('刷新后仍在：投递失败记录带已发出条数时，回复标「只发出了前 K 条」', async () => {
    const { server, archive } = await setup();
    await archive.saveMessage(ROOM, {
      role: 'assistant',
      content: '第一条。第二条。',
      timestamp: 1,
      metadata: { turnId: 't1' },
    });
    await archive.saveMessage(ROOM, {
      role: 'system',
      kind: WellKnownKinds.OutboundDeliveryFailed,
      content: '[投递回报] 前 1 条已经发出',
      timestamp: 2,
      metadata: { turnId: 't1', error: '<占位原因>', [WellKnownMetadataKeys.SentPieces]: 1 },
    });
    const c = client(server());
    await c.init();
    const { items } = await c.call('session/history', { sessionId: ROOM });
    expect(items.map(shape)).toEqual([
      {
        kind: 'agent-message',
        text: '第一条。第二条。',
        attachments: [],
        undelivered: { reason: '只发出了前 1 条：<占位原因>' },
      },
    ]);
  });

  it('刷新后仍在：投递失败记录列着结果未知的项时，回复标「可能已经发出，没等到平台确认」', async () => {
    const { server, archive } = await setup();
    await archive.saveMessage(ROOM, { role: 'assistant', content: '回复', timestamp: 1, metadata: { turnId: 't1' } });
    await archive.saveMessage(ROOM, {
      role: 'system',
      kind: WellKnownKinds.OutboundDeliveryFailed,
      content: '[投递回报] 这些已发出但没等到确认',
      timestamp: 2,
      metadata: { turnId: 't1', error: '<占位原因>', [WellKnownMetadataKeys.Unconfirmed]: ['消息（第 1 条）'] },
    });
    const c = client(server());
    await c.init();
    const { items } = await c.call('session/history', { sessionId: ROOM });
    expect(items.map(shape)).toEqual([
      {
        kind: 'agent-message',
        text: '回复',
        attachments: [],
        undelivered: { reason: '可能已经发出，没等到平台确认：<占位原因>' },
      },
    ]);
  });

  describe('没有适配器接手的出站：网关记投递失败', () => {
    /** 撤下网关的替身、换上真的网关，交回它：出站经它派发 */
    const realGateway = async ({ app, withdrawGateway }: { app: App; withdrawGateway: () => void }) => {
      withdrawGateway();
      await app.plugins.register(gatewayPlugin);
      return app.bind({ gateway }).gateway.use;
    };
    const said = (items: SessionItem[]) =>
      items.flatMap(i => (i.kind === 'agent-message' ? [[i.text, i.undelivered?.reason]] : []));
    const reply = (turnId: string): OutgoingMessage => ({
      content: '回复',
      sessionId: ROOM,
      platform: 'onebot',
      source: 'agent',
      turnId,
    });
    /** 记下告警的日志器 */
    const capturing = () => {
      const warns: unknown[][] = [];
      const logger: Logger = {
        ...silentLogger(),
        warn: (...args: unknown[]) => void warns.push(args),
        child: () => logger,
      };
      return { logger, warns };
    };

    it('群里的回复没有适配器接手：实时标出，刷新之后历史里标的与实时一字不差', async () => {
      const env = await setup();
      const dispatch = await realGateway(env);
      const c = client(env.server());
      await c.init();
      const live = await c.subscribe(ROOM);
      const turn = env.openTurn(ROOM);
      await turn.ask();
      await turn.text('回复');
      await turn.replyCheck();
      await turn.save({
        role: 'assistant',
        content: '回复',
        metadata: { [WellKnownMetadataKeys.TurnRecord]: { outcome: 'replied' } },
      });
      await turn.inside(() => dispatch.dispatchOutbound(reply(turn.turnId)));
      await turn.finish('replied');
      await macrotask();
      const unclaimed = said(c.timeline(ROOM, live));
      expect(unclaimed).toEqual([['回复', '没有发出：没有平台适配器接手这条消息']]);
      const fresh = client(env.server());
      await fresh.init();
      expect(said((await fresh.subscribe(ROOM)).snapshot.items)).toEqual(unclaimed);
    });

    it('没装消息存档：照旧只实时标，刷新之后不标，网关不告警', async () => {
      const { logger, warns } = capturing();
      const env = await setup({ logger });
      await env.app.plugins.disable(messageArchivePlugin.name);
      const dispatch = await realGateway(env);
      const c = client(env.server());
      await c.init();
      const live = await c.subscribe(ROOM);
      const turn = env.openTurn(ROOM);
      await turn.text('回复');
      await turn.replyCheck();
      await turn.inside(() =>
        env.host.memory.use.saveMessage(ROOM, {
          role: 'assistant',
          content: '回复',
          timestamp: Date.now(),
          metadata: { turnId: turn.turnId, [WellKnownMetadataKeys.TurnRecord]: { outcome: 'replied' } },
        }),
      );
      await turn.inside(() => dispatch.dispatchOutbound(reply(turn.turnId)));
      await turn.finish('replied');
      await macrotask();
      expect(said(c.timeline(ROOM, live))).toEqual([['回复', expect.stringContaining('没有平台适配器接手')]]);
      const fresh = client(env.server());
      await fresh.init();
      expect(said((await fresh.subscribe(ROOM)).snapshot.items)).toEqual([['回复', undefined]]);
      expect(warns).toEqual([]);
    });

    it('只记房间里她发出、没有适配器接手的，记进存档才返回；有适配器接手的、她以外发的与 owner 会话里的不记', async () => {
      const env = await setup();
      const dispatch = await realGateway(env);
      const mine = (await env.sm.createSession({ name: 'S' })).id;
      env.host.events.use.on('outbound:message', m => {
        if (m.turnId === 't-claimed') m.delivery = Promise.resolve({ ok: true });
      });
      await dispatch.dispatchOutbound(reply('t-claimed'));
      await dispatch.dispatchOutbound({ ...reply('t-system'), content: '[错误] <占位>', source: 'system' });
      await dispatch.dispatchOutbound({ ...reply('t-owner'), sessionId: mine, platform: 'webui' });
      await dispatch.dispatchOutbound({ ...reply('t-tool'), callId: 'c-1' });

      // 改提供者交出的实例本身：投递失败记录写进存档要等 gate 放行
      const archive = env.app.bind({ services }).services.use.get(messageArchive)!;
      const save = archive.saveMessage.bind(archive);
      const gate = deferred();
      archive.saveMessage = async (sessionId, message) => {
        await gate.promise;
        return save(sessionId, message);
      };
      let returned = false;
      const dispatched = dispatch.dispatchOutbound(reply('t-reply')).then(() => {
        returned = true;
      });
      await macrotask();
      expect(returned).toBe(false);
      gate.resolve();
      await dispatched;

      const failures = async (sessionId: string) =>
        (await env.host.memory.use.getFullHistory(sessionId, Infinity))
          .filter(m => m.kind === WellKnownKinds.OutboundDeliveryFailed)
          .map(m => [m.metadata?.[WellKnownMetadataKeys.TurnId], m.metadata?.[WellKnownMetadataKeys.CallId]]);
      expect(await failures(ROOM)).toEqual([
        ['t-tool', 'c-1'],
        ['t-reply', undefined],
      ]);
      expect(await failures(mine)).toEqual([]);
    });

    it('会话管理不在：判不出是不是房间，不记、不告警', async () => {
      const { logger, warns } = capturing();
      const app = new App({ logger });
      apps.push(app);
      await registerHubs(app);
      await app.plugins.register(memoryInMemoryPlugin);
      await app.plugins.register(messageArchivePlugin, { debugLogs: false });
      await app.plugins.register(gatewayPlugin);
      const host = app.bind({ gateway, memory });
      await host.gateway.use.dispatchOutbound(reply('t-reply'));
      expect(await host.memory.use.getFullHistory(ROOM, Infinity)).toEqual([]);
      expect(warns).toEqual([]);
    });

    it('写不进存档：告警一次，出站钩子链照常走完', async () => {
      const { logger, warns } = capturing();
      const env = await setup({ logger });
      const dispatch = await realGateway(env);
      const archive = env.app.bind({ services }).services.use.get(messageArchive)!;
      archive.saveMessage = async () => {
        throw new Error('<写不进>');
      };
      const after: unknown[] = [];
      env.host.hooks.use.middleware('outbound:dispatch', async (data, next) => {
        await next();
        after.push(data.message.turnId);
      });
      await dispatch.dispatchOutbound(reply('t-reply'));
      expect(after).toEqual(['t-reply']);
      expect(warns).toEqual([[expect.stringContaining('<写不进>')]]);
    });
  });

  it('历史里元数据记着停止时还没结束的调用落成 aborted；没有结果的调用（重启或被打断）同样，不算失败', async () => {
    const { server, sm, archive } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const save = (m: Message) => archive.saveMessage(s.id, m);
    await save({
      role: 'assistant',
      content: null,
      timestamp: 1,
      metadata: { turnId: 't1' },
      toolCalls: [
        { id: 'm1', type: 'function', function: { name: 'exec', arguments: '{"command":"make"}' } },
        { id: 'm2', type: 'function', function: { name: 'exec', arguments: '{"command":"ls"}' } },
        { id: 'm3', type: 'function', function: { name: 'exec', arguments: '{"command":"pwd"}' } },
        { id: 'm4', type: 'function', function: { name: 'exec', arguments: '{"command":"rm"}' } },
      ],
    });
    await save({
      role: 'tool',
      content: '{"aborted":true,"exitCode":-1}',
      toolCallId: 'm1',
      timestamp: 2,
      metadata: { turnId: 't1', callId: 'c1', aborted: true },
    });
    await save({
      role: 'tool',
      content: '{"exitCode":0}',
      toolCallId: 'm2',
      timestamp: 3,
      metadata: { turnId: 't1', callId: 'c2' },
    });
    // 等着批准时被停下：审批随之撤销，停止在前，按停止算
    await save({
      role: 'tool',
      content: '{"error":"需要批准的操作没有执行"}',
      toolCallId: 'm4',
      timestamp: 4,
      metadata: {
        turnId: 't1',
        callId: 'c4',
        aborted: true,
        approval: { id: 'ap-1', state: 'cancelled', source: 'turn-ended', at: 3 },
      },
    });
    const c = client(server());
    await c.init();
    const { items } = await c.call('session/history', { sessionId: s.id });
    expect(items.flatMap(i => (i.kind === 'tool-call' ? [[i.args.command, i.status]] : []))).toEqual([
      ['make', 'aborted'],
      ['ls', 'completed'],
      ['pwd', 'aborted'],
      ['rm', 'aborted'],
    ]);
  });
});

describe('房间里她的话带 @ 与引用标记', () => {
  const heard = (messageId: string, content: string, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
    content,
    messageId,
    sessionId: ROOM,
    platform: 'onebot',
    userId: '424242',
    nickname: '小明',
    ...extra,
  });
  const said = (items: SessionItem[]) => items.flatMap(i => (i.kind === 'agent-message' ? [i.text] : []));
  const read = async (c: ReturnType<typeof client>, sessionId = ROOM) =>
    said((await c.call('session/history', { sessionId })).items);
  /** 她在一轮里流式说完、落库、发出；segments 是这一轮的时间线，不给时只有这句话 */
  const say = async (
    turn: ReturnType<Awaited<ReturnType<typeof setup>>['openTurn']>,
    content: string,
    segments: ContentSegment[] = [{ type: 'text', content }],
  ) => {
    await turn.text(content);
    await turn.replyCheck();
    await turn.save({ role: 'assistant', content, segments });
    return turn.reply(content, { delivery: Promise.resolve({ ok: true }) });
  };

  it('引用各在各的位置写成单独一行，@ 写成「@名字」，没有名字的写账号；实时、快照与历史一样；存档与发往平台的不变', async () => {
    const { server, host, archive, openTurn } = await setup();
    await archive.archiveIncoming(heard('m-1', '<at id="424243">小红</at> 今天几点开会？'));
    await archive.archiveIncoming(heard('m-2', ' 记得\n带  电脑 ', { userId: '424243', nickname: undefined }));
    const c = client(server());
    await c.init();
    const live = await c.subscribe(ROOM);
    const written =
      "<reply id='m-1'/>三点\n" +
      '<reply id="m-2" />好，<at id=\'424243\'>小红</at>、<at id="424244"></at>、<at>424245</at> 和 <at id=\'all\'>全体成员</at> 都带上';
    const drawn =
      '> 引用 小明：@小红 今天几点开会？\n\n三点\n\n' +
      '> 引用 424243：记得 带 电脑\n\n好，@小红、@424244、@424245 和 @all 都带上';

    const turn = openTurn(ROOM);
    const out = await say(turn, written);
    await vi.waitFor(() => expect(said(c.timeline(ROOM, live))).toEqual([drawn]));
    expect(said((await c.subscribe(ROOM)).snapshot.items), '这一轮还没收尾时的快照').toEqual([drawn]);
    await turn.finish();
    expect(said(c.timeline(ROOM, live))).toEqual([drawn]);
    const fresh = client(server());
    await fresh.init();
    expect(said((await fresh.subscribe(ROOM)).snapshot.items), '刷新之后').toEqual([drawn]);
    expect(await read(fresh)).toEqual([drawn]);
    expect(out.content).toBe(written);
    expect((await host.memory.use.getFullHistory(ROOM, 1))[0]).toMatchObject({
      content: written,
      segments: [{ type: 'text', content: written }],
    });
  });

  it('只有 @ 的不读存档，推出收全的那一条时就写好了；引用的读一次存档，换掉的那次推送只换已有的', async () => {
    const { app, server, archive, openTurn } = await setup();
    await archive.archiveIncoming(heard('m-1', '在吗'));
    const mem = app.bind({ services }).services.use.get(memory)!;
    const c = client(server());
    await c.init();
    const live = await c.subscribe(ROOM);
    const first = openTurn(ROOM);
    const reads = vi.spyOn(mem, 'getFullHistory');
    await say(first, "<at id='424242'>小明</at> 在");
    const last = () => c.notifications('item/completed').filter(({ item }) => item.kind === 'agent-message');
    expect(last().map(({ item }) => 'text' in item && item.text)).toEqual([
      "<at id='424242'>小明</at> 在", // 定稿校验时流式的那条收尾
      '@小明 在',
    ]);
    await first.finish();
    expect(reads).not.toHaveBeenCalled();

    const second = openTurn(ROOM);
    await say(second, "<reply id='m-1'/>在的<reply id='m-1'/>怎么了");
    await vi.waitFor(() =>
      expect(said(c.timeline(ROOM, live)).at(-1)).toBe('> 引用 小明：在吗\n\n在的\n\n> 引用 小明：在吗\n\n怎么了'),
    );
    expect(reads).toHaveBeenCalledTimes(1);
    expect(last().at(-1)).toMatchObject({ replace: true });
    await second.finish();
    expect(reads, '之后的推送不再读').toHaveBeenCalledTimes(1);
  });

  it('只有图片、语音、文件、转发的写成是什么；有字的只写字，太长的截断；找不到的写明，不显示编号', async () => {
    const { server, archive } = await setup();
    const attachment = (kind: 'image' | 'audio' | 'video' | 'file', name: string) => ({
      kind,
      data: `attachments:/room/${name}`,
      name,
    });
    await archive.archiveIncoming(heard('图', '', { attachments: [attachment('image', 'a.png')] }));
    await archive.archiveIncoming(
      heard('几样', '', {
        attachments: [attachment('audio', 'b.wav'), attachment('file', 'c.pdf'), attachment('file', 'd.pdf')],
      }),
    );
    await archive.archiveIncoming(
      heard('转发', forwardPlaceholder('F1'), { forwards: [{ id: 'F1', content: '<展开>' }] }),
    );
    await archive.archiveIncoming(heard('图文', '看这个', { attachments: [attachment('video', 'e.mp4')] }));
    await archive.archiveIncoming(heard('长', `${'一'.repeat(59)}😀尾巴`));
    const c = client(server());
    await c.init();
    const quotes = ['图', '几样', '转发', '图文', '长', '404'];
    await archive.saveMessage(ROOM, { role: 'assistant', content: quotes.map(id => `<reply id='${id}'/>`).join('') });
    expect(await read(c)).toEqual([
      [
        '> 引用 小明：[图片]',
        '> 引用 小明：[语音]、[文件]',
        '> 引用 小明：[聊天记录]',
        '> 引用 小明：看这个',
        `> 引用 小明：${'一'.repeat(59)}…`,
        '> 引用了一条找不到的消息',
      ].join('\n\n'),
    ]);
  });

  it('没有编号的、字段不对的记录与通知不当成被引的那条；同一编号有几条时取最近的', async () => {
    const { server, host, archive } = await setup();
    await archive.archiveIncoming(heard('m-1', '<没有编号>', { messageId: undefined }));
    await archive.saveMessage(ROOM, { role: 'notice', content: '<通知>', metadata: { messageId: '通知' } });
    const bad = { role: 'user', content: 5, timestamp: 1, metadata: { messageId: '坏' } };
    await host.memory.use.saveMessage(ROOM, bad as unknown as Message);
    await archive.archiveIncoming(heard('同', '<先>'));
    await archive.archiveIncoming(heard('同', '后'));
    const quotes = ['undefined', '通知', '坏', '同'];
    await archive.saveMessage(ROOM, { role: 'assistant', content: quotes.map(id => `<reply id='${id}'/>`).join('') });
    const c = client(server());
    await c.init();
    const missing = '> 引用了一条找不到的消息';
    expect(await read(c)).toEqual([[missing, missing, missing, '> 引用 小明：后'].join('\n\n')]);
  });

  it('往前翻页时被引的不在这一页里也认得出；一页里引用再多，读存档只多一次', async () => {
    const { app, server, archive } = await setup();
    for (let i = 0; i < 30; i++) await archive.archiveIncoming(heard(`m-${i}`, `第 ${i} 句`));
    for (let i = 0; i < 30; i++) {
      await archive.saveMessage(ROOM, {
        role: 'assistant',
        content: `<reply id='m-${i}'/>答<reply id='404'/>`,
        metadata: { turnId: `t${i}`, turnRecord: { outcome: 'replied' } },
      });
    }
    const c = client(server());
    await c.init();
    const latest = await c.call('session/history', { sessionId: ROOM, limit: 10 });
    const mem = app.bind({ services }).services.use.get(memory)!;
    const reads = vi.spyOn(mem, 'getFullHistory');
    const page = await c.call('session/history', { sessionId: ROOM, limit: 10, before: latest.before });
    expect(said(page.items)).toEqual(
      Array.from({ length: 10 }, (_, i) => `> 引用 小明：第 ${i + 10} 句\n\n答\n\n> 引用了一条找不到的消息`),
    );
    const own = reads.mock.calls.length - 1;
    const wants = reads.mock.calls.map(([, limit]) => limit);
    expect(wants.slice(0, own), '历史自己的读法不变').toEqual([11, 22].slice(0, own));
    expect(wants.slice(own)).toEqual([2 * (QUOTE_SPAN + 1)]);
  });

  it.each([
    'replied',
    'silent',
  ] as const)('只往前找这么多条存档：正好在界上的认得出，再早一条的写成找不到；实时与刷新后一样（%s）', async outcome => {
    const { server, archive, openTurn } = await setup();
    await archive.archiveIncoming(heard('早', '<早一条>'));
    await archive.archiveIncoming(heard('界', '<界上>'));
    for (let i = 3; i < QUOTE_SPAN; i++) await archive.saveMessage(ROOM, { role: 'user', content: '群聊' });
    // 同一页里她更早的一句引用了界外那条：两句各从自己往前数
    await archive.saveMessage(ROOM, { role: 'assistant', content: "<reply id='早'/>乙" });
    await archive.saveMessage(ROOM, { role: 'user', content: '群聊' });
    const c = client(server());
    await c.init();
    const live = await c.subscribe(ROOM);
    const turn = openTurn(ROOM);
    const text = "<reply id='早'/><reply id='界'/>甲";
    if (outcome === 'replied') {
      await say(turn, text);
    } else {
      await turn.text(text);
      await turn.replyCheck();
      await archive.saveMessage(ROOM, {
        role: 'system',
        kind: WellKnownKinds.EventMarker,
        content: '',
        segments: [{ type: 'text', content: text }],
        metadata: { turnId: turn.turnId, turnRecord: { outcome } },
      });
    }
    await turn.finish(outcome);
    const drawn = ['> 引用 小明：\\<早一条>\n\n乙', '> 引用了一条找不到的消息\n\n> 引用 小明：\\<界上>\n\n甲'];
    await vi.waitFor(() => expect(said(c.timeline(ROOM, live))).toEqual(drawn));
    // 之后再来多少条都不改变它
    for (let i = 0; i < 20; i++) await archive.saveMessage(ROOM, { role: 'user', content: '群聊' });
    expect(await read(c)).toEqual(drawn);
  });

  it('一轮里写进存档的条数很多：各句话从自己写进存档的那一刻往前找，实时与刷新后一样', async () => {
    const { server, host, archive, openTurn } = await setup();
    await archive.archiveIncoming(heard('m-1', '都查一遍'));
    const c = client(server());
    await c.init();
    const live = await c.subscribe(ROOM);
    const turn = openTurn(ROOM);
    const mark = "<reply id='m-1'/>";
    const segments: ContentSegment[] = [];
    /** 说一句，同时调用 count 个工具 */
    const step = async (content: string, count: number) => {
      const ids = Array.from({ length: count }, (_, i) => `${content}-${i}`);
      await turn.text(content);
      const toolCalls = ids.map(id => ({ id, type: 'function' as const, function: { name: 'q', arguments: '{}' } }));
      await turn.save({ role: 'assistant', content, toolCalls });
      await turn.toolStart(ids[0], 'q');
      for (const id of ids) await turn.save({ role: 'tool', content: 'ok', toolCallId: id, metadata: { callId: id } });
      segments.push({ type: 'text', content });
      for (const callId of ids) segments.push({ type: 'tool_call', name: 'q', args: {}, result: 'ok', callId });
    };
    await step(`${mark}我查`, 1);
    await step(`${mark}再查`, QUOTE_SPAN);
    await say(turn, `${mark}查完了`, [...segments, { type: 'text', content: `${mark}查完了` }]);
    await turn.finish();

    const quoted = '> 引用 小明：都查一遍';
    const drawn = [`${quoted}\n\n我查`, `${quoted}\n\n再查`, '> 引用了一条找不到的消息\n\n查完了'];
    await vi.waitFor(() => expect(said(c.timeline(ROOM, live))).toEqual(drawn));
    const { items } = await c.call('session/history', { sessionId: ROOM });
    expect(said(items)).toEqual(drawn);
    const stored = (await host.memory.use.getFullHistory(ROOM, Infinity)).filter(({ role }) => role === 'assistant');
    expect(items.flatMap(i => (i.kind === 'agent-message' ? [i.at] : []))).toEqual(stored.map(m => m.timestamp));
  });

  it('没发出去的话同样写好：工具调用之前说的、被思考分开的几段、静默结束的；思考与工具卡照原文', async () => {
    const { server, archive, openTurn } = await setup();
    await archive.archiveIncoming(heard('m-1', '在吗'));
    const c = client(server());
    await c.init();
    const live = await c.subscribe(ROOM);
    const mark = "<reply id='m-1'/>";
    const at = "<at id='424242'>小明</at>";
    const quoted = '> 引用 小明：在吗\n\n';

    const turn = openTurn(ROOM);
    await turn.think(`${mark}想`);
    await turn.text(`${mark}我查`);
    const toolCalls = [{ id: 'm1', type: 'function' as const, function: { name: 'exec', arguments: `{"a":"${at}"}` } }];
    await turn.save({ role: 'assistant', content: `${mark}我查`, toolCalls });
    await turn.toolStart('call-1', 'exec', { a: at });
    await turn.toolEnd('call-1', 'exec', at, { a: at });
    await turn.save({ role: 'tool', content: at, toolCallId: 'm1', metadata: { callId: 'call-1' } });
    await turn.text(`${at} 甲`);
    await turn.think('再想');
    await turn.text(`${mark}乙`);
    await turn.replyCheck();
    const segments: ContentSegment[] = [
      { type: 'reasoning_text', content: `${mark}想` },
      { type: 'text', content: `${mark}我查` },
      { type: 'tool_call', name: 'exec', args: { a: at }, result: at, callId: 'call-1' },
      { type: 'text', content: `${at} 甲` },
      { type: 'reasoning_text', content: '再想' },
      { type: 'text', content: `${mark}乙` },
    ];
    const content = `${at} 甲${mark}乙`;
    await turn.save({ role: 'assistant', content, segments, metadata: { turnRecord: { outcome: 'replied' } } });
    await turn.reply(content, { delivery: Promise.resolve({ ok: true }) });
    await turn.finish();
    const quiet = openTurn(ROOM);
    await quiet.text(`${mark}算了 ${at}`);
    await quiet.replyCheck();
    await quiet.finish('silent');
    await archive.saveMessage(ROOM, {
      role: 'system',
      kind: WellKnownKinds.EventMarker,
      content: '',
      segments: [{ type: 'text', content: `${mark}算了 ${at}` }],
      metadata: { turnId: quiet.turnId, turnRecord: { outcome: 'silent' } },
    });

    const told = (items: SessionItem[]) =>
      items.flatMap((i): unknown[][] => {
        if (i.kind === 'tool-call') return [[i.kind, i.args, i.result]];
        return i.kind === 'agent-message' || i.kind === 'reasoning' ? [[i.kind, i.text]] : [];
      });
    const expected = [
      ['reasoning', `${mark}想`],
      ['agent-message', `${quoted}我查`],
      ['tool-call', { a: at }, at],
      ['agent-message', '@小明 甲'],
      ['reasoning', '再想'],
      ['agent-message', `${quoted}乙`],
      ['agent-message', `${quoted}算了 @小明`],
    ];
    await vi.waitFor(() => expect(told(c.timeline(ROOM, live))).toEqual(expected));
    expect(told((await c.call('session/history', { sessionId: ROOM })).items)).toEqual(expected);
  });

  it('没有给出原因、也不是信封的一版（没经外发就收尾）里的 @ 同样写好', async () => {
    const { server, openTurn } = await setup();
    const c = client(server());
    await c.init();
    const live = await c.subscribe(ROOM);
    const turn = openTurn(ROOM);
    await turn.text("<at id='424242'>小明</at>");
    await turn.replyCheck();
    await turn.finish('replied');
    expect(said(c.timeline(ROOM, live))).toEqual(['@小明']);
  });

  it('经结构化输出的回复：正文写好，raw 照旧是信封原样；不在回合里发出的同样写好', async () => {
    const { server, host, archive, openTurn } = await setup();
    await archive.archiveIncoming(heard('m-1', '在吗'));
    const c = client(server());
    await c.init();
    const live = await c.subscribe(ROOM);
    const visible = "<reply id='m-1'/>在，<at id='424242'>小明</at>";
    const envelope = JSON.stringify({ message: visible });
    const drawn = '> 引用 小明：在吗\n\n在，@小明';
    const turn = openTurn(ROOM);
    await turn.text(envelope);
    await turn.replyCheck();
    await turn.save({
      role: 'assistant',
      content: envelope,
      segments: [{ type: 'text', content: envelope }],
      metadata: { [WellKnownMetadataKeys.VisibleContent]: visible },
    });
    await turn.reply(visible);
    await turn.finish();
    const both = (items: SessionItem[]) => items.flatMap(i => (i.kind === 'agent-message' ? [[i.text, i.raw]] : []));
    await vi.waitFor(() => expect(both(c.timeline(ROOM, live))).toEqual([[drawn, envelope]]));
    expect(both((await c.call('session/history', { sessionId: ROOM })).items)).toEqual([[drawn, envelope]]);

    await host.events.use.emit('outbound:message', {
      content: visible,
      sessionId: ROOM,
      platform: 'onebot',
      source: 'agent',
    });
    await vi.waitFor(() => expect(said(c.timeline(ROOM, live))).toEqual([drawn, drawn]));
  });

  it('存档的时钟走在系统时钟前面时，还没写进存档的话照样认得出刚来的那一条', async () => {
    const { server, host, archive, openTurn } = await setup();
    await host.memory.use.saveMessage(ROOM, { role: 'user', content: '前一条', timestamp: Date.now() + 60_000 });
    await archive.archiveIncoming(heard('m-1', '在吗'));
    const c = client(server());
    await c.init();
    const live = await c.subscribe(ROOM);
    const text = "<reply id='m-1'/>算了";
    const turn = openTurn(ROOM);
    await turn.text(text);
    await turn.replyCheck();
    await turn.finish('silent');
    await host.events.use.emit('outbound:message', {
      content: text,
      sessionId: ROOM,
      platform: 'onebot',
      source: 'agent',
    });
    const drawn = '> 引用 小明：在吗\n\n算了';
    await vi.waitFor(() => expect(said(c.timeline(ROOM, live))).toEqual([drawn, drawn]));
  });

  it('不是房间的会话照原文：owner 自己的会话、房间的子会话', async () => {
    const { server, sm, archive, openTurn } = await setup();
    await archive.archiveIncoming(heard('m-1', '在吗'));
    const c = client(server());
    await c.init();
    const text = "写成 <reply id='m-1'/> 与 <at id='424242'>小明</at>";
    for (const session of [await sm.createSession(), await sm.createSession({ parentId: ROOM })]) {
      const live = await c.subscribe(session.id);
      const turn = openTurn(session.id);
      await say(turn, text);
      await turn.finish();
      expect(said(c.timeline(session.id, live))).toEqual([text]);
      expect(await read(c, session.id)).toEqual([text]);
    }
  });

  it('读不出存档时实时的照原文留着，记一条告警', async () => {
    const logger = recordingLogger();
    const warn = vi.spyOn(logger, 'warn');
    const { app, server, openTurn } = await setup({ logger });
    const c = client(server());
    await c.init();
    const live = await c.subscribe(ROOM);
    const mem = app.bind({ services }).services.use.get(memory)!;
    const turn = openTurn(ROOM);
    // 存档写之前只读最后一条给时钟定下限，不拦它
    const read = mem.getFullHistory.bind(mem);
    mem.getFullHistory = async (sessionId, limit) => {
      if (limit !== 1) throw new Error('<读不出>');
      return read(sessionId, limit);
    };
    await say(turn, "<reply id='m-1'/>在");
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining(ROOM), expect.any(Error)));
    expect(said(c.timeline(ROOM, live))).toEqual(["<reply id='m-1'/>在"]);
    await turn.finish();
  });
});

/** PNG 的文件头（签名加 IHDR 块头）：会话服务按内容判定附件种类 */
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const PNG_DATA_URL = `data:image/png;base64,${PNG_HEAD.toString('base64')}`;
/** WAV 的文件头（RIFF 块头加 WAVE 形式类型） */
const WAV_HEAD = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')]);

/** 会话服务把客户端发来的附件存成会话附件：文件名是「原文件名.内容 SHA-256 的前 16 位.扩展名」，没给名字的按种类起名 */
const uploaded = (sessionId: string, stem: string, bytes: Buffer, ext: string) =>
  `${sessionAttachmentsUri(sessionId)}/${stem}.${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.${ext}`;

describe('回合控制', () => {
  const rangeRequests = (sessionId: string, turnId: string) =>
    [
      ['turn/rewind/preview', { sessionId, turnId, scope: 'chat' }],
      ['turn/rewind', { sessionId, turnId, scope: 'chat', expectedRevision: 'r1' }],
      ['turn/rewind/undo', { sessionId, turnId, rangeId: 'range-1' }],
    ] as const;

  it('子孙回合计入后台工作时，父会话的范围预览、执行与撤销都回 conflict', async () => {
    const { sm, server, openTurn, rangeCalls } = await setup();
    const { id: sessionId } = await sm.createSession({}, { createdFrom: 'webui' });
    const child = await sm.createChildSession(sessionId);
    const leaf = await sm.createChildSession(child.id);
    const c = client(server());
    await c.init();
    const turn = openTurn(leaf.id);
    await turn.think('思考');
    try {
      expect((await c.summary(sessionId)).background).toBe(1);
      for (const [method, params] of rangeRequests(sessionId, 't'))
        expect((await c.fail(method, params)).data?.code).toBe('conflict');
      expect(rangeCalls).toEqual([]);
    } finally {
      await turn.finish();
    }
  });

  it('重载时按 agent 的空闲通知接手在跑的会话，拒绝范围预览，空闲后推一次摘要', async () => {
    const { sm, host, openTurn, reloadAndWatch } = await setup();
    const { id: sessionId } = await sm.createSession({}, { createdFrom: 'webui' });
    const gate = deferred();
    const idle = vi.fn((id: string) => (id === sessionId ? gate.promise : Promise.resolve()));
    host.provide.use(agentService, { idle } as never);
    const turn = openTurn(sessionId);
    await turn.think('思考');
    const c = await reloadAndWatch();
    try {
      expect((await c.summary(sessionId)).running).toBe(true);
      expect((await c.summary(ROOM)).running).toBe(false);
      expect(idle.mock.calls.flat().sort()).toEqual([sessionId, ROOM].sort());
      const params = { sessionId, turnId: 't', scope: 'code-and-chat' } as const;
      expect((await c.fail('turn/rewind/preview', params)).data?.code).toBe('conflict');
    } finally {
      await turn.finish();
    }
    expect((await c.summary(sessionId)).running).toBe(true);
    const from = c.notifications('sessions/changed').length;
    gate.resolve();
    await macrotask();
    expect(c.notifications('sessions/changed').slice(from)).toMatchObject([
      { upserts: [{ id: sessionId, running: false }] },
    ]);
    expect((await c.summary(sessionId)).running).toBe(false);
  });

  it('接手的会话删除后按同一 ID 补建，运行状态与空闲通知都不带到新会话', async () => {
    const { host, sm, reloadAndWatch } = await setup();
    const { id } = await sm.ensureSession('fixed');
    const gate = deferred();
    host.provide.use(agentService, {
      idle: (key: string) => (key === id ? gate.promise : Promise.resolve()),
      clearing: (_ids: string[], clear: () => Promise<void>) => clear(),
    } as never);
    const c = await reloadAndWatch();
    expect((await c.summary(id)).running).toBe(true);
    await sm.deleteSession(id);
    await sm.ensureSession(id);
    const running = (await c.summary(id)).running;
    const from = c.notifications('sessions/changed').length;
    gate.resolve();
    await macrotask();
    expect(running).toBe(false);
    expect(c.notifications('sessions/changed').slice(from)).toEqual([]);
  });

  it('接手的会话在服务撤回时才空闲，不再向列表推送', async () => {
    const { app, host, reloadAndWatch } = await setup();
    const gate = deferred();
    host.provide.use(agentService, { idle: () => gate.promise } as never);
    const c = await reloadAndWatch();
    expect((await c.summary(ROOM)).running).toBe(true);
    host.sessionProtocol.follow(() => () => gate.resolve());
    await app.plugins.disable(sessionServerPlugin.name);
    await gate.promise;
    expect(c.notifications('sessions/changed')).toEqual([]);
  });

  it('网关还在处理入站消息时重载会话管理，清理保留附件及元信息，交接后两者都删', async () => {
    const { app, sm, server, host, stored, withdrawGateway } = await setup();
    const { id: sessionId } = await sm.createSession({}, { createdFrom: 'webui' });
    const waiting = deferred<string>();
    const proceed = deferred();
    const handed = deferred();
    host.provide.use(agentService, {
      idle: async () => {},
      arrive: async () => {},
      handleMessage: async () => handed.resolve(),
    } as never);
    withdrawGateway();
    await app.plugins.register(gatewayPlugin);
    host.hooks.use.middleware('inbound:command', async ({ message }, next) => {
      waiting.resolve(message.attachments![0].data!);
      await proceed.promise;
      await next();
    });
    const c = client(server());
    await c.init();
    await c.call('turn/send', {
      sessionId,
      content: '附件',
      attachments: [{ name: 'notes.txt', data: 'data:text/plain;base64,bm90ZXM=' }],
    });
    const uri = await waiting.promise;
    const clear = () =>
      host.hooks.use.run('memory:clear', { scope: 'session', sessionId, types: ['file'], results: [] });
    const exists = () => [stored.has(uri), stored.has(`${uri}.json`)];
    await app.plugins.reload(sessionManagerPlugin.name);
    expect(host.sessionManager.use.getSession(sessionId)).toBeDefined();
    expect(exists()).toEqual([true, true]);
    await clear();
    const during = exists();
    proceed.resolve();
    await handed.promise;
    await macrotask();
    await clear();
    expect(during).toEqual([true, true]);
    expect(exists()).toEqual([false, false]);
  });

  it('turn/send 以连接的身份发入站消息；只有附件、没写文字的照常发出；会话不存在回 not-found', async () => {
    const { server, sm, host } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const inbound: IncomingMessage[] = [];
    host.events.use.on('inbound:message', msg => void inbound.push(msg));
    const c = client(server());
    await c.init();
    await c.call('turn/send', { sessionId: s.id, content: '  你好  ' });
    const image = { data: PNG_DATA_URL, name: 'a.png' };
    await c.call('turn/send', { sessionId: s.id, content: '', attachments: [image] });
    await c.call('turn/continue', { sessionId: s.id });
    await vi.waitFor(() => expect(inbound).toHaveLength(3));
    expect(inbound[0]).toEqual({ content: '你好', sessionId: s.id, platform: 'webui', userId: 'console' });
    expect(inbound[1]).toEqual({
      content: '',
      sessionId: s.id,
      platform: 'webui',
      userId: 'console',
      attachments: [
        { kind: 'image', data: uploaded(s.id, 'a', PNG_HEAD, 'png'), mimeType: 'image/png', name: 'a.png' },
      ],
    });
    expect(inbound[2]).toMatchObject({ sessionId: s.id, platform: 'webui', userId: 'console' });
    expect(inbound[2]?.content).toContain('继续');
    expect((await c.fail('turn/send', { sessionId: 'session-nope', content: 'x' })).data?.code).toBe('not-found');
    expect((await c.fail('turn/send', { sessionId: s.id, content: '' })).code).toBe(-32602);
  });

  it('turn/send 的附件不分种类先存成会话附件（带上客户端给的文件名），交出的附件 data 是存储地址，种类与类型按内容定、不信浏览器报的类型；存档的附件清单记下这些地址，历史里图片与音频按地址显示；data 不是 base64 的 data URL 回不合参数', async () => {
    const { server, sm, host, archive, stored } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const inbound: IncomingMessage[] = [];
    host.events.use.on('inbound:message', msg => void inbound.push(msg));
    const c = client(server());
    await c.init();
    const source = Buffer.from('const a: number = 1;\n');
    await c.call('turn/send', {
      sessionId: s.id,
      content: '',
      attachments: [
        { data: `data:video/mp2t;base64,${source.toString('base64')}`, name: 'a.ts' },
        { data: `data:application/octet-stream;base64,${PNG_HEAD.toString('base64')}`, name: 'shot' },
        { data: `data:application/octet-stream;base64,${WAV_HEAD.toString('base64')}`, name: 'voice' },
      ],
    });
    const file = uploaded(s.id, 'a', source, 'ts');
    const image = uploaded(s.id, 'shot', PNG_HEAD, 'png');
    const audio = uploaded(s.id, 'voice', WAV_HEAD, 'wav');
    expect(inbound).toHaveLength(1);
    expect(inbound[0]?.attachments).toEqual([
      { kind: 'file', data: file, mimeType: 'application/octet-stream', name: 'a.ts' },
      { kind: 'image', data: image, mimeType: 'image/png', name: 'shot' },
      { kind: 'audio', data: audio, mimeType: 'audio/wav', name: 'voice' },
    ]);
    expect([file, image, audio].map(uri => Buffer.from(stored.get(uri) ?? ''))).toEqual([source, PNG_HEAD, WAV_HEAD]);
    // 元信息记入口与发来的人：连接的平台与账号
    expect(JSON.parse(String(stored.get(`${file}.json`)))).toMatchObject({
      name: 'a.ts',
      kind: 'file',
      format: 'TEXT',
      from: 'webui',
      sender: 'console',
    });

    // 存档的附件清单记下各附件的存储地址；刷新之后的历史按它还原，图片与音频按地址显示
    const archived = await archive.archiveIncoming(inbound[0] as IncomingMessage);
    expect(archived?.metadata?.[WellKnownMetadataKeys.Attachments]).toEqual([
      { kind: 'file', name: 'a.ts', ref: file },
      { kind: 'image', name: 'shot', ref: image },
      { kind: 'audio', name: 'voice', ref: audio },
    ]);
    const { items } = await c.call('session/history', { sessionId: s.id });
    expect(
      items.flatMap(item => (item.kind === 'user-message' ? item.attachments : [])).filter(a => a.kind !== 'file'),
    ).toEqual([
      { kind: 'image', name: 'shot', src: image },
      { kind: 'audio', name: 'voice', src: audio },
    ]);

    const refused = await c.fail('turn/send', {
      sessionId: s.id,
      content: '看看',
      attachments: [{ data: 'data:/x.txt' }],
    });
    expect(refused.code).toBe(-32602);
    expect(inbound).toHaveLength(1);
  });

  it('附件正文的字符、填充或长度不合 base64 时整条回参数错误，不存附件也不发消息', async () => {
    const { server, sm, host, stored } = await setup();
    const { id: sessionId } = await sm.createSession();
    const c = client(server());
    await c.init();
    const inbound = vi.fn();
    host.events.use.on('inbound:message', inbound);
    const before = new Map(stored);
    for (const body of ['%%%', 'AA%A', 'AA A', 'AA-A', 'A===', 'AA=A', 'AA', 'AAAA=', 'AAAA\n']) {
      const bad = { data: `data:text/plain;base64,${body}` };
      const attachments = body === '%%%' ? [bad] : [{ data: PNG_DATA_URL }, bad];
      expect((await c.fail('turn/send', { sessionId, content: '', attachments })).code, body).toBe(-32602);
    }
    expect(stored).toEqual(before);
    expect(inbound).not.toHaveBeenCalled();
  });

  it('附件交接完成到入站发出之间开始关闭，请求失败且消息不交给网关', async () => {
    const stop = new AbortController();
    const emit = vi.fn();
    const receipt = {
      async handOver() {
        stop.abort();
        return true;
      },
      dropped() {},
    };
    const { handlers } = createTurnControl({
      requireSession: () => ({ id: 'r' }),
      gateway: { present: true },
      signal: stop.signal,
      events: { emit },
      attachments: { receive: () => receipt },
    } as never);
    const request = handlers['turn/send'](
      { sessionId: 'r', content: '消息' },
      { peer: { identity: { platform: 'test', userId: 'test' } } } as never,
      {} as never,
    );
    await expect(request).rejects.toThrow();
    expect(emit).not.toHaveBeenCalled();
  });

  it('同一会话连发的几条按发来的先后交出：前一条的附件还没存完，后发的（不论带不带附件）等它交出；别的会话不等', async () => {
    const slow = deferred();
    const { server, sm, host, stored } = await setup({
      beforeWrite: uri => (uri.endsWith('.png') ? slow.promise : Promise.resolve()),
    });
    const s = await sm.createSession({ name: 'S' });
    const other = await sm.createSession({ name: 'O' });
    const inbound: IncomingMessage[] = [];
    host.events.use.on('inbound:message', msg => void inbound.push(msg));
    const c = client(server());
    await c.init();
    const source = Buffer.from('<文件>');
    const sends = [
      c.call('turn/send', { sessionId: s.id, content: '<看图>', attachments: [{ data: PNG_DATA_URL, name: 'a.png' }] }),
      c.call('turn/send', { sessionId: s.id, content: '<后一句>' }),
      c.call('turn/send', {
        sessionId: s.id,
        content: '<再发个文件>',
        attachments: [{ data: `data:text/plain;base64,${source.toString('base64')}`, name: 'b.txt' }],
      }),
    ];
    await c.call('turn/send', { sessionId: other.id, content: '<别的会话>' });
    expect(inbound.map(message => message.content)).toEqual(['<别的会话>']);

    slow.resolve();
    await Promise.all(sends);
    expect(inbound.map(message => message.content)).toEqual(['<别的会话>', '<看图>', '<后一句>', '<再发个文件>']);
    expect(inbound[1]?.attachments?.[0]?.data).toBe(uploaded(s.id, 'a', PNG_HEAD, 'png'));
    expect(stored.has(uploaded(s.id, 'b', source, 'txt'))).toBe(true);
  });

  it('附件存不下来时照原样交出：data 仍是内联数据（类型头换成按内容定的类型），同一条里存得下的照存，消息照常交出', async () => {
    const { server, sm, host } = await setup({
      beforeWrite: async uri => {
        if (uri.endsWith('.png')) throw new Error('<磁盘满>');
      },
    });
    const s = await sm.createSession({ name: 'S' });
    const inbound: IncomingMessage[] = [];
    host.events.use.on('inbound:message', msg => void inbound.push(msg));
    const c = client(server());
    await c.init();
    const source = Buffer.from('<文件>');
    await c.call('turn/send', {
      sessionId: s.id,
      content: '<两个附件>',
      attachments: [
        { data: `data:application/octet-stream;base64,${PNG_HEAD.toString('base64')}`, name: 'shot' },
        { data: `data:text/plain;base64,${source.toString('base64')}`, name: 'b.txt' },
      ],
    });
    expect(inbound.map(message => message.attachments)).toEqual([
      [
        { kind: 'image', data: PNG_DATA_URL, mimeType: 'image/png', name: 'shot' },
        {
          kind: 'file',
          data: uploaded(s.id, 'b', source, 'txt'),
          mimeType: 'application/octet-stream',
          name: 'b.txt',
        },
      ],
    ]);
  });

  it('会话服务开始关时还没交出的不再交出：附件存完时已经停用，这一条不进网关（连接已断，客户端的这次发送按失败算）', async () => {
    const slow = deferred();
    const { app, server, sm, host, stored } = await setup({
      beforeWrite: uri => (uri.endsWith('.png') ? slow.promise : Promise.resolve()),
    });
    const s = await sm.createSession({ name: 'S' });
    const inbound: IncomingMessage[] = [];
    host.events.use.on('inbound:message', msg => void inbound.push(msg));
    const c = client(server());
    await c.init();
    const sent = c.call('turn/send', {
      sessionId: s.id,
      content: '<看图>',
      attachments: [{ data: PNG_DATA_URL, name: 'a.png' }],
    });
    await app.plugins.disable(sessionServerPlugin.name);
    expect(c.disconnects).toEqual(['会话服务已停止']);

    slow.resolve();
    await expect(sent, '连接已断，收不到回应').rejects.toThrow('turn/send 没有回应');
    expect(stored.has(uploaded(s.id, 'a', PNG_HEAD, 'png'))).toBe(true);
    expect(inbound).toEqual([]);
  });

  it('附件还在算哈希时删除会话并停用会话服务，清理后不留下文件与元信息', async () => {
    const { app, server, sm, stored } = await setup();
    const { id: sessionId } = await sm.ensureSession('fixed');
    const c = client(server());
    await c.init();
    const sent = c.call('turn/send', { sessionId, content: '', attachments: [{ data: PNG_DATA_URL }] });
    const deleting = sm.deleteSession(sessionId);
    await app.plugins.disable(sessionServerPlugin.name);
    await expect(sent).rejects.toThrow('turn/send 没有回应');
    await deleting;
    expect([...stored.keys()].filter(uri => uri.startsWith(sessionAttachmentsUri(sessionId)))).toEqual([]);
  });

  it('存附件期间删了这个会话：不交出，回 not-found；这次存下的附件删掉（删会话时的清理可能已经跑过）', async () => {
    const slow = deferred();
    const { server, sm, host, stored } = await setup({
      beforeWrite: uri => (uri.endsWith('.png') ? slow.promise : Promise.resolve()),
    });
    const s = await sm.createSession({ name: 'S' });
    const inbound: IncomingMessage[] = [];
    host.events.use.on('inbound:message', msg => void inbound.push(msg));
    const c = client(server());
    await c.init();
    const sent = c.fail('turn/send', {
      sessionId: s.id,
      content: '<看图>',
      attachments: [{ data: PNG_DATA_URL, name: 'a.png' }],
    });
    await new Promise(resolve => setTimeout(resolve, 5));
    // 删除一开始就换代；清这个会话的附件要等正在写的这一份写完
    const deleting = sm.deleteSession(s.id);
    slow.resolve();
    await deleting;
    expect((await sent).data?.code).toBe('not-found');
    expect(inbound).toEqual([]);
    await vi.waitFor(() => expect(stored.has(uploaded(s.id, 'a', PNG_HEAD, 'png'))).toBe(false));
  });

  it('存附件期间网关停了：不交出，回 unsupported；这次存下的附件不再算在路上，这个会话的清理照常删掉', async () => {
    const slow = deferred();
    const { server, sm, host, stored, withdrawGateway } = await setup({
      beforeWrite: uri => (uri.endsWith('.png') ? slow.promise : Promise.resolve()),
    });
    const s = await sm.createSession({ name: 'S' });
    const inbound: IncomingMessage[] = [];
    host.events.use.on('inbound:message', msg => void inbound.push(msg));
    const c = client(server());
    await c.init();
    const sent = c.fail('turn/send', {
      sessionId: s.id,
      content: '<看图>',
      attachments: [{ data: PNG_DATA_URL, name: 'a.png' }],
    });
    await new Promise(resolve => setTimeout(resolve, 5));
    withdrawGateway();
    slow.resolve();
    expect((await sent).data?.code).toBe('unsupported');
    expect(inbound).toEqual([]);
    const image = uploaded(s.id, 'a', PNG_HEAD, 'png');
    expect(stored.has(image)).toBe(true);
    await host.hooks.use.run('memory:clear', { scope: 'session', sessionId: s.id, types: ['image'], results: [] });
    expect(stored.has(image)).toBe(false);
  });

  it('交给网关之后、交接完之前（还在判定里）会话服务重载：随后清这个会话的图片不删这一张；交接完了照常删', async () => {
    const { app, server, sm, host, stored } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const inbound: IncomingMessage[] = [];
    host.events.use.on('inbound:message', msg => void inbound.push(msg));
    const c = client(server());
    await c.init();
    await c.call('turn/send', {
      sessionId: s.id,
      content: '<看图>',
      attachments: [{ data: PNG_DATA_URL, name: 'a.png' }],
    });
    const image = uploaded(s.id, 'a', PNG_HEAD, 'png');
    expect(inbound[0]?.attachments?.[0]?.data).toBe(image);
    expect(await app.plugins.reload(sessionServerPlugin.name)).toBe(true);
    const clear = () =>
      host.hooks.use.run('memory:clear', { scope: 'session', sessionId: s.id, types: ['image'], results: [] });
    await clear();
    expect(stored.has(image), '还在路上').toBe(true);
    (inbound[0] as IncomingMessage).handedOver = Date.now();
    await clear();
    expect(stored.has(image), '交接完了').toBe(false);
  });

  it('turn/rewind 把三种范围原样交给检查点、回结果；turn/rewind/undo 交给撤销', async () => {
    const { server, sm, rewinds } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const missing = { sessionId: 'missing', turnId: 't' };
    expect((await c.fail('turn/rewind', { ...missing, scope: 'code' })).data?.code).toBe('not-found');
    expect((await c.fail('turn/rewind/undo', missing)).data?.code).toBe('not-found');
    const code = await c.call('turn/rewind', { sessionId: s.id, turnId: 't-1', scope: 'code' });
    expect(code).toEqual({
      ok: true,
      restored: ['/w/a.txt'],
      deleted: [],
      errors: [],
      conflicts: ['/w/b.txt'],
      deletedMessages: 0,
    });
    expect(await c.call('turn/rewind', { sessionId: s.id, turnId: 't-2', scope: 'chat' })).toEqual({
      ok: true,
      restored: [],
      deleted: [],
      errors: [],
      conflicts: [],
      deletedMessages: 0,
    });
    await c.call('turn/rewind', { sessionId: s.id, turnId: 't-3', scope: 'code-and-chat' });
    expect(await c.call('turn/rewind/undo', { sessionId: s.id, turnId: 't-1' })).toEqual({
      ok: true,
      restored: ['/w/a.txt'],
      deleted: [],
      errors: [],
      conflicts: [],
      deletedMessages: 0,
    });
    expect(rewinds).toEqual([
      ['code', s.id, 't-1'],
      ['chat', s.id, 't-2'],
      ['code-and-chat', s.id, 't-3'],
      ['undo', s.id, 't-1'],
    ]);
  });

  it('范围回滚先预览，再按相同 revision 执行并按 rangeId 撤销；群里的范围预览、执行与撤销被服务端拒绝，单轮撤销不受限', async () => {
    const { server, sm, rangeCalls } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    expect(await c.call('turn/rewind/preview', { sessionId: s.id, turnId: 't-1', scope: 'code-and-chat' })).toEqual({
      revision: 'r1',
      turnIds: ['t-1', 't-2'],
      fileCount: 2,
      messageCount: 4,
      complete: true,
    });
    expect(
      await c.call('turn/rewind', { sessionId: s.id, turnId: 't-1', scope: 'code-and-chat', expectedRevision: 'r1' }),
    ).toMatchObject({ rangeId: 'range-1', turnIds: ['t-1', 't-2'] });
    expect(await c.call('turn/rewind/undo', { sessionId: s.id, turnId: 't-1', rangeId: 'range-1' })).toMatchObject({
      turnIds: ['t-1', 't-2'],
    });
    expect(rangeCalls).toEqual(['preview', 'rollback:r1', 'undo:range-1']);
    const forbidden = await c.fail('turn/rewind/preview', { sessionId: ROOM, turnId: 't-1', scope: 'chat' });
    expect(forbidden.data?.code).toBe('forbidden');
    expect(forbidden.message).toBe('范围回滚只限 owner 自己的会话');
    for (const [method, params] of [
      ['turn/rewind', { sessionId: ROOM, turnId: 't-1', scope: 'chat', expectedRevision: 'r1' }],
      ['turn/rewind/undo', { sessionId: ROOM, turnId: 't-1', rangeId: 'range-1' }],
    ] as const) {
      expect((await c.fail(method, params)).data?.code, method).toBe('forbidden');
    }
    expect((await c.call('turn/rewind/undo', { sessionId: ROOM, turnId: 't-1' })).ok).toBe(true);
  });

  it('范围回滚只限 owner 在自己的会话里：不是 owner 的人、子会话里的预览、执行与撤销都回 forbidden，不转给检查点', async () => {
    const { server, sm, rangeCalls } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const child = await sm.createSession({ name: '子', parentId: s.id });
    const owner = client(server());
    const guest = client(server(), { identity: { platform: 'webui', userId: 'zz-guest' }, surface: DETACHED_SURFACE });
    await owner.init();
    await guest.init();
    for (const [c, sessionId] of [
      [guest, s.id],
      [owner, child.id],
    ] as const) {
      for (const [method, params] of rangeRequests(sessionId, 't-1')) {
        const refused = await c.fail(method, params);
        expect(refused.data?.code, method).toBe('forbidden');
        expect(refused.message, method).toBe('范围回滚只限 owner 自己的会话');
      }
    }
    expect(rangeCalls).toEqual([]);
  });

  it('范围预览等待期间阻止发送、压缩、单轮回滚与撤销和第二次范围操作', async () => {
    const { server, sm, rangeCalls, holdRange } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const gate = deferred<void>();
    holdRange(gate.promise);
    const preview = c.call('turn/rewind/preview', { sessionId: s.id, turnId: 't-1', scope: 'chat' });
    await vi.waitFor(() => expect(rangeCalls).toEqual(['preview']));
    const blocked = await c.fail('turn/send', { sessionId: s.id, content: 'late' });
    expect(blocked.data?.code).toBe('conflict');
    expect(blocked.message).toBe('范围回滚正在进行');
    expect((await c.fail('session/compress', { sessionId: s.id })).data?.code).toBe('conflict');
    expect((await c.fail('turn/rewind', { sessionId: s.id, turnId: 't-1', scope: 'chat' })).data?.code).toBe(
      'conflict',
    );
    expect((await c.fail('turn/rewind/undo', { sessionId: s.id, turnId: 't-1' })).data?.code).toBe('conflict');
    expect((await c.fail('turn/rewind/preview', { sessionId: s.id, turnId: 't-1', scope: 'chat' })).data?.code).toBe(
      'conflict',
    );
    gate.resolve();
    expect((await preview).complete).toBe(true);
  });

  it('手动压缩没完时再压当场回 conflict、不调压缩服务；被拒的这一次不撤掉在压的标记，范围预览仍回 conflict，第一次压完之后照常', async () => {
    const { server, sm, host, rangeCalls } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const first = deferred<void>();
    const calls: string[] = [];
    let summarizing = false;
    host.provide.use(compression, {
      compressAt: () => undefined,
      async compress(sessionId) {
        calls.push(sessionId);
        // 与参考实现一样：同一会话在压时当场拒绝
        if (summarizing) throw new Error('正在压缩');
        summarizing = true;
        try {
          await first.promise;
        } finally {
          summarizing = false;
        }
      },
    });
    const c = client(server());
    await c.init();
    const compressing = c.call('session/compress', { sessionId: s.id });
    await vi.waitFor(() => expect(calls).toEqual([s.id]));
    const again = await c.fail('session/compress', { sessionId: s.id });
    expect(again.data?.code).toBe('conflict');
    expect(again.message).toBe('压缩正在进行');
    expect(calls, '第二次不调压缩服务').toEqual([s.id]);
    expect((await c.fail('turn/rewind/preview', { sessionId: s.id, turnId: 't-1', scope: 'chat' })).data?.code).toBe(
      'conflict',
    );
    expect(rangeCalls).toEqual([]);

    first.resolve();
    await compressing;
    expect((await c.call('turn/rewind/preview', { sessionId: s.id, turnId: 't-1', scope: 'chat' })).complete).toBe(
      true,
    );
    expect(rangeCalls).toEqual(['preview']);
  });

  it('turn/rewind 按发起回滚的那条连接（入口平台与身份）经触及签发凭据交给检查点写回；触及不在时不给', async () => {
    const { app, server, sm, rewindCredentials } = await setup();
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    await c.call('turn/rewind', { sessionId: s.id, turnId: 't-1', scope: 'code' });
    const issued: unknown[] = [];
    const credential = Object.freeze({});
    app.bind({ provide }).provide.use(reach, {
      async forCall(call: unknown) {
        issued.push(call);
        return credential;
      },
    } as never);
    await c.call('turn/rewind', { sessionId: s.id, turnId: 't-2', scope: 'code' });
    await c.call('turn/rewind', { sessionId: s.id, turnId: 't-3', scope: 'code-and-chat' });
    await c.call('turn/rewind/undo', { sessionId: s.id, turnId: 't-2' });
    expect(rewindCredentials).toEqual([undefined, credential, credential, credential]);
    const call = { sessionId: s.id, platform: 'webui', people: [{ platform: 'webui', userId: 'console' }] };
    expect(issued).toEqual([call, call, call]);
  });

  it.each([
    ['房间里（群里的输入不带回合 id）', ROOM, false],
    ['工作区会话（输入带回合 id）', undefined, true],
  ] as const)('删对话的回滚：%s，结果带回删掉的输入里 owner 发的各条文字，空行连起来；删掉的消息本身不上线', async (_name, room, local) => {
    const { server, sm, removedMessages } = await setup();
    const sessionId = room ?? (await sm.createSession({ name: 'S' })).id;
    const turnId = local ? { [WellKnownMetadataKeys.TurnId]: 't-1' } : {};
    const owner = { [WellKnownMetadataKeys.Platform]: 'webui', [WellKnownMetadataKeys.UserId]: 'console', ...turnId };
    removedMessages.push(
      {
        role: 'user',
        content: '[我]: 把配置改成生产的',
        timestamp: 1,
        metadata: { ...owner, [WellKnownMetadataKeys.SpokenContent]: '把配置改成生产的' },
      },
      {
        role: 'user',
        content: '别人插的话',
        timestamp: 2,
        metadata: { [WellKnownMetadataKeys.Platform]: 'onebot', [WellKnownMetadataKeys.UserId]: '20001' },
      },
      { role: 'user', content: '顺便把日志级别也调低', timestamp: 3, metadata: owner },
      { role: 'assistant', content: '改好了', timestamp: 4, metadata: { [WellKnownMetadataKeys.TurnId]: 't-1' } },
    );
    const c = client(server());
    await c.init();
    const chat = await c.call('turn/rewind', { sessionId, turnId: 't-1', scope: 'code-and-chat' });
    expect(chat.prompt).toBe('把配置改成生产的\n\n顺便把日志级别也调低');
    expect((await c.call('turn/rewind', { sessionId, turnId: 't-1', scope: 'chat' })).prompt, '只回对话同样交回').toBe(
      '把配置改成生产的\n\n顺便把日志级别也调低',
    );
    expect(JSON.stringify(c.frames.at(-1))).not.toContain('改好了');
  });

  it('连对话回滚删掉的输入里没有 owner 发的：结果不带 prompt', async () => {
    const { server, sm, removedMessages } = await setup();
    const s = await sm.createSession({ name: 'S' });
    removedMessages.push({
      role: 'user',
      content: '别人的话',
      timestamp: 1,
      metadata: { platform: 'onebot', userId: '2' },
    });
    const c = client(server());
    await c.init();
    expect(await c.call('turn/rewind', { sessionId: s.id, turnId: 't-1', scope: 'code-and-chat' })).not.toHaveProperty(
      'prompt',
    );
  });

  it('没有网关、agent、检查点、待办服务时，对应的方法回 unsupported；网关不在时不发入站消息', async () => {
    const warned: string[] = [];
    const logger: Logger = { ...silentLogger(), warn: message => void warned.push(message), child: () => logger };
    const app = new App({ logger });
    apps.push(app);
    const home = provideHome(app, homes);
    await registerHubs(app);
    await app.plugins.register(memoryInMemoryPlugin);
    const host = app.bind({ provide, events, sessionManager, sessionProtocol });
    host.provide.use(storage, memoryStorage(new Map(), home));
    // 范围预览先核 owner 与会话种类，再看检查点在不在
    host.provide.use(authority, { isOwner: (p: string, u?: string) => p === 'webui' && u === 'console' } as never);
    await app.plugins.register(sessionManagerPlugin, {});
    await app.plugins.register(sessionServerPlugin, {});
    const s = await host.sessionManager.use.createSession({ name: 'S' });
    const inbound: IncomingMessage[] = [];
    host.events.use.on('inbound:message', msg => void inbound.push(msg));
    const c = client(host.sessionProtocol.use);
    await c.init();
    for (const [method, params] of [
      ['turn/send', { sessionId: s.id, content: '你好' }],
      ['turn/continue', { sessionId: s.id }],
      ['turn/resume', { sessionId: s.id }],
      ['turn/abort', { sessionId: s.id }],
      ['turn/rewind/preview', { sessionId: s.id, turnId: 't', scope: 'chat' }],
      ['turn/rewind', { sessionId: s.id, turnId: 't', scope: 'code' }],
      ['turn/rewind/undo', { sessionId: s.id, turnId: 't' }],
      ['session/compress', { sessionId: s.id }],
      ['plan/clear', { sessionId: s.id }],
    ] as const) {
      expect((await c.fail(method, params)).data?.code, method).toBe('unsupported');
    }
    expect(inbound).toEqual([]);
    // 没有检查点服务：快照不带能回滚的回合，checkpoint:changed 也不推、不去取
    const sub = await c.subscribe(s.id);
    await host.events.use.emit('checkpoint:changed', { sessionId: s.id });
    await host.events.use.emit('checkpoint:changed', {});
    await new Promise(resolve => setTimeout(resolve, 5));
    expect([...sub.snapshot.items, ...c.timeline(s.id, sub)].filter(item => item.kind === 'rewind')).toEqual([]);
    expect(warned.filter(line => line.includes('能回滚的回合'))).toEqual([]);
  });

  it('功能位：握手回发送、回滚、压缩、会话设置、登记工作区与改动六项，发送看对话、回滚与改动看检查点、压缩与会话设置看各自的服务在不在；服务上下线时推 features/changed', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    const home = provideHome(app, homes);
    await registerHubs(app);
    await app.plugins.register(memoryInMemoryPlugin);
    const host = app.bind({ provide, sessionProtocol });
    host.provide.use(storage, memoryStorage(new Map(), home));
    await app.plugins.register(sessionManagerPlugin, {});
    await app.plugins.register(sessionServerPlugin, {});
    const c = client(host.sessionProtocol.use);
    const hello = await c.init();
    expect(hello.features).toEqual({
      send: false,
      rewind: false,
      compress: false,
      settings: false,
      workspaces: false,
      changes: false,
    });

    const pushed = () => c.notifications('features/changed').map(p => p.features);
    const offCheckpoint = host.provide.use(checkpoint, {} as never);
    await vi.waitFor(() =>
      expect(pushed()).toEqual([
        {
          send: false,
          rewind: true,
          compress: false,
          settings: false,
          workspaces: false,
          changes: true,
        },
      ]),
    );
    const offCompression = host.provide.use(compression, { compressAt: () => undefined, compress: async () => {} });
    await vi.waitFor(() =>
      expect(pushed().at(-1)).toEqual({
        send: false,
        rewind: true,
        compress: true,
        settings: false,
        workspaces: false,
        changes: true,
      }),
    );
    offCheckpoint();
    await vi.waitFor(() =>
      expect(pushed().at(-1)).toEqual({
        send: false,
        rewind: false,
        compress: true,
        settings: false,
        workspaces: false,
        changes: false,
      }),
    );
    offCompression();
    await vi.waitFor(() =>
      expect(pushed().at(-1)).toEqual({
        send: false,
        rewind: false,
        compress: false,
        settings: false,
        workspaces: false,
        changes: false,
      }),
    );
    // 已有检查点时再来一个提供者、又撤掉：功能位没变，不推
    const first = host.provide.use(checkpoint, {} as never);
    await vi.waitFor(() => expect(pushed()).toHaveLength(5));
    const second = host.provide.use(checkpoint, {} as never);
    second();
    first();
    await vi.waitFor(() =>
      expect(pushed().at(-1)).toEqual({
        send: false,
        rewind: false,
        compress: false,
        settings: false,
        workspaces: false,
        changes: false,
      }),
    );
    expect(pushed()).toEqual([
      {
        send: false,
        rewind: true,
        compress: false,
        settings: false,
        workspaces: false,
        changes: true,
      },
      {
        send: false,
        rewind: true,
        compress: true,
        settings: false,
        workspaces: false,
        changes: true,
      },
      {
        send: false,
        rewind: false,
        compress: true,
        settings: false,
        workspaces: false,
        changes: false,
      },
      {
        send: false,
        rewind: false,
        compress: false,
        settings: false,
        workspaces: false,
        changes: false,
      },
      {
        send: false,
        rewind: true,
        compress: false,
        settings: false,
        workspaces: false,
        changes: true,
      },
      {
        send: false,
        rewind: false,
        compress: false,
        settings: false,
        workspaces: false,
        changes: false,
      },
    ]);

    const later = client(host.sessionProtocol.use);
    host.provide.use(compression, { compressAt: () => undefined, compress: async () => {} });
    expect((await later.init()).features, '握手给的是当前的功能位').toEqual({
      send: false,
      rewind: false,
      compress: true,
      settings: false,
      workspaces: false,
      changes: false,
    });
  });
});

describe('接着做被打断的一轮（turn/resume）', () => {
  /** 网关换成记下注入的替身：ingressMessage 记下这一条，交回的 Promise 等用例落定它（续的那一轮结束，或在入站相位被挡下）；agent 在场 */
  function ingressGateway(app: App, withdraw: () => void) {
    withdraw();
    provideAgent(app.bind({ provide }).provide.use);
    const injected: Array<{ message: IncomingMessage; settle: (error?: Error) => void }> = [];
    app.bind({ provide }).provide.use(gateway, {
      dispatchOutbound: async () => {},
      ingressMessage: (message: IncomingMessage) =>
        new Promise<void>((resolve, reject) =>
          injected.push({ message, settle: error => (error ? reject(error) : resolve()) }),
        ),
    } as never);
    return injected;
  }

  it('最近一轮被打断、没在跑：以那一轮的事实注入一条宿主通知，不等续的那一轮跑完就回；会话不在回 not-found', async () => {
    const { app, server, sm, openTurn, withdrawGateway } = await setup();
    const injected = ingressGateway(app, withdrawGateway);
    const s = await sm.createSession({ name: 'S' });
    await openTurn(s.id).finish('interrupted');
    const origin = sm.getSession(s.id)?.lastTurn?.origin;
    expect(origin).toEqual({
      platform: 'webui',
      userId: 'console',
      people: [{ platform: 'webui', userId: 'console' }],
    });
    const c = client(server());
    await c.init();

    expect(await c.call('turn/resume', { sessionId: s.id })).toEqual({});
    expect(injected.map(({ message }) => message)).toEqual([
      {
        content: expect.stringMatching(/^\[接着做\] /),
        sessionId: s.id,
        platform: 'webui',
        source: 'session-server:resume',
        fromTurn: origin,
        hostNotice: { kind: 'turn-resume', text: expect.objectContaining({ i18n: '@aalis/plugin-session-server' }) },
      },
    ]);
    expect((await c.fail('turn/resume', { sessionId: 'session-nope' })).data?.code).toBe('not-found');
  });

  it('房间里被打断的一轮：续的那一轮按原来那一轮的平台与人算，不按点「继续」的连接', async () => {
    const { app, server, openTurn, withdrawGateway } = await setup();
    const injected = ingressGateway(app, withdrawGateway);
    await openTurn(ROOM).finish('interrupted');
    const c = client(server());
    await c.init();
    await c.call('turn/resume', { sessionId: ROOM });
    expect(injected.map(({ message }) => [message.platform, message.fromTurn])).toEqual([
      ['onebot', { platform: 'onebot', userId: '424242', people: [{ platform: 'onebot', userId: '424242' }] }],
    ]);
  });

  it('最近一轮不是被打断、正在跑、点过还没落定时回 conflict，不注入；落定之后最近一轮还是被打断的可以再点', async () => {
    const { app, server, sm, openTurn, withdrawGateway } = await setup();
    const injected = ingressGateway(app, withdrawGateway);
    const s = await sm.createSession({ name: 'S' });
    const c = client(server());
    await c.init();
    const conflict = async () => (await c.fail('turn/resume', { sessionId: s.id })).data?.code;

    expect(await conflict(), '还没有一轮').toBe('conflict');
    await openTurn(s.id).finish('aborted');
    expect(await conflict(), '最近一轮被停下').toBe('conflict');
    await openTurn(s.id).finish('interrupted');
    const running = openTurn(s.id);
    await running.ask();
    expect(await conflict(), '正在跑').toBe('conflict');
    await running.finish('interrupted');

    const [first, second] = await Promise.all([
      c.call('turn/resume', { sessionId: s.id }),
      c.fail('turn/resume', { sessionId: s.id }),
    ]);
    expect([first, second.data?.code]).toEqual([{}, 'conflict']);
    expect(await conflict(), '续的那一轮还没落定').toBe('conflict');
    expect(injected).toHaveLength(1);
    // 在入站相位被挡下：这一轮没开，最近一轮还是被打断的
    injected[0].settle();
    await vi.waitFor(async () => expect(await c.call('turn/resume', { sessionId: s.id })).toEqual({}));
    expect(injected).toHaveLength(2);
  });

  it('交出之后网关报错：记一条告警，可以再点', async () => {
    const warned: string[] = [];
    const logger: Logger = { ...silentLogger(), warn: message => void warned.push(message), child: () => logger };
    const { app, server, sm, openTurn, withdrawGateway } = await setup({ logger });
    const injected = ingressGateway(app, withdrawGateway);
    const s = await sm.createSession({ name: 'S' });
    await openTurn(s.id).finish('interrupted');
    const c = client(server());
    await c.init();
    await c.call('turn/resume', { sessionId: s.id });
    injected[0].settle(new Error('<网关出错>'));
    await vi.waitFor(() => expect(warned.filter(line => line.includes(s.id))).toHaveLength(1));
    expect(await c.call('turn/resume', { sessionId: s.id })).toEqual({});
  });

  /** 被打断的会话，一条附件还没存完的消息排在前面，之后点「继续」 */
  async function behindSlowSend() {
    const slow = deferred();
    const s0 = await setup({ beforeWrite: uri => (uri.endsWith('.png') ? slow.promise : Promise.resolve()) });
    const injected = ingressGateway(s0.app, s0.withdrawGateway);
    const s = await s0.sm.createSession({ name: 'S' });
    await s0.openTurn(s.id).finish('interrupted');
    const inbound: string[] = [];
    s0.host.events.use.on('inbound:message', msg => void inbound.push(String(msg.content)));
    const c = client(s0.server());
    await c.init();
    const sent = c.call('turn/send', { sessionId: s.id, content: '<看图>', attachments: [{ data: PNG_DATA_URL }] });
    const resumed = c.call('turn/resume', { sessionId: s.id });
    await c.call('sessions/list', {});
    return { ...s0, slow, injected, inbound, sent, resumed };
  }

  it('与发消息排在同一队里：前面那条交出之后才核、才注入', async () => {
    const { slow, injected, inbound, sent, resumed } = await behindSlowSend();
    expect(injected).toEqual([]);
    slow.resolve();
    await Promise.all([sent, resumed]);
    expect(inbound).toEqual(['<看图>']);
    expect(injected).toHaveLength(1);
  });

  it('会话服务开始关时还排着的不再注入（连接已断，客户端按没成算）', async () => {
    const { app, slow, injected, sent, resumed } = await behindSlowSend();
    await app.plugins.disable(sessionServerPlugin.name);
    slow.resolve();
    await expect(resumed).rejects.toThrow('turn/resume 没有回应');
    await expect(sent).rejects.toThrow('turn/send 没有回应');
    expect(injected).toEqual([]);
  });
});

// ════════════════════════════════════════════════════════════
// 接真的 agent 与网关
// ════════════════════════════════════════════════════════════

const PROBE = 'zz_timeline_probe';
const callProbe: ChatResponse = {
  content: '先查一下',
  toolCalls: [{ id: 'model-id', type: 'function', function: { name: PROBE, arguments: '{"q":1}' } }],
};

/**
 * 媒体服务（识图模型在 gate 落定之前不返回），连同它挂在输入阶段的中间件；visionMode 是看图方式。存储里的图读出来都是一张 PNG
 */
function provideRecognition(app: App, gate: Promise<void>, visionMode: VisionSettings['visionMode'] = 'auto') {
  const host = app.bind({ provide, events, hooks });
  const cfg = {
    recognitionTimeoutMs: 60_000,
    vision: { recognizeOnArrival: true, background: true, maxTokens: 300, prompt: '' },
    audio: { mode: 'disabled' },
    video: { mode: 'disabled' },
    animatedImage: { maxFrames: 4 },
    contextHistory: { enabled: false, maxMessages: 0 },
  } as unknown as MediaConfigResolved;
  pngMediaRuntime();
  const eye = visionLLM('zz/gated-vision', async () => {
    await gate;
    return '一只橘猫';
  });
  const svc = new MediaServiceImpl(
    { ...visionMediaCaps(silentLogger(), [eye], { visionMode }), events: fixedRef(host.events.use) },
    cfg,
  );
  host.provide.use(media, svc);
  host.hooks.use.middleware('agent:input:before', buildInputMiddleware(svc));
}

/** 时间线里识别附件那一步（session:step，kind 为 media）的各条 */
const mediaSteps = (items: SessionItem[]) => items.filter(i => i.kind === 'notice' && i.topic === 'media');

async function startAgent(
  responses: MockLLMOptions['responses'],
  probe: (ctx: ToolCallContext) => Promise<string>,
  display?: ToolDisplay,
  /** 会话 S 的创建来源：不给即没有（受众判为 internal） */
  creation?: Pick<SessionCreation, 'createdFrom'>,
) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  const home = provideHome(app, homes);
  await registerHubs(app);
  await app.plugins.register(createMockLLMPlugin({ responses }));
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(gatewayPlugin);
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  const host = app.bind({ provide, tools, sessionManager, sessionProtocol, hooks, agent: agentService, memory });
  const stored: MemoryFiles = new Map();
  host.provide.use(storage, memoryStorage(stored, home));
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
    },
    handler: (_args, ctx) => probe(ctx),
    display,
    policy: { level: 0, confirm: false },
  });
  await seedRooms(host.memory.use, { [ROOM]: '群' });
  await app.plugins.register(sessionManagerPlugin, {});
  await app.plugins.register(sessionSettingsPlugin, {});
  await app.plugins.register(sessionServerPlugin, {});
  await pluginsSettled(app);
  for (const name of [agentPlugin.name, gatewayPlugin.name, sessionServerPlugin.name]) {
    expect(app.plugins.getPlugin(name)?.state, `${name} 未激活`).toBe('active');
  }
  const inputs: IncomingMessage[] = [];
  host.hooks.use.middleware('agent:input:before', async (data, next) => {
    inputs.push(data.message);
    await next();
  });
  const sm = host.sessionManager.use;
  const s = await sm.createSession({ name: 'S' }, creation);
  // 有标题就不在第一条消息时调模型起标题，预设的模型回复只给 agent 用
  await sm.updateSessionTitle(s.id, 'S');
  const c = client(host.sessionProtocol.use);
  expect((await c.init()).features.send, '有对话服务就能发送').toBe(true);
  const sub = await c.subscribe(s.id);
  const turnItems = () => c.timeline(s.id, sub).filter(i => i.kind === 'turn');
  return { app, host, s, c, sub, inputs, turnItems, stored };
}

describe('接 agent 与网关', () => {
  it('清消息历史期间网页往同一会话发的带图的话：清完照常进一轮、图还在；清理开始时已在 agent 通道里排着、被放掉的那条，图随清理删掉', async () => {
    const tool = deferred<string>();
    const { host, s, c, inputs, stored } = await startAgent([callProbe, { content: '看到了' }], () => tool.promise);
    const queued = Buffer.concat([PNG_HEAD, Buffer.from([1])]);
    const during = Buffer.concat([PNG_HEAD, Buffer.from([2])]);
    const dataUrl = (bytes: Buffer) => `data:image/png;base64,${bytes.toString('base64')}`;
    await c.call('turn/send', { sessionId: s.id, content: '<开轮>' });
    await vi.waitFor(() => expect(inputs.map(m => m.content)).toEqual(['<开轮>']));
    await c.call('turn/send', { sessionId: s.id, content: '<排着的图>', attachments: [{ data: dataUrl(queued) }] });
    await vi.waitFor(() => expect(inputs.map(m => m.content)).toContain('<排着的图>'));
    const clearing = host.agent.use.clearing([s.id], () =>
      host.hooks.use.run('memory:clear', { scope: 'session', sessionId: s.id, types: ['image'], results: [] }),
    );
    await c.call('turn/send', { sessionId: s.id, content: '<清理中发的图>', attachments: [{ data: dataUrl(during) }] });
    tool.resolve('ok');
    await clearing;
    expect(stored.has(uploaded(s.id, 'image', queued, 'png')), '被放掉的那条的图').toBe(false);
    expect(stored.has(uploaded(s.id, 'image', during, 'png')), '清完照常处理的那条的图').toBe(true);
    await vi.waitFor(() =>
      expect(inputs.find(m => m.content === '<清理中发的图>')?.attachments?.[0]?.data).toBe(
        uploaded(s.id, 'image', during, 'png'),
      ),
    );
  });

  it('经 agent 跑的一轮：模型一次回复里发出的两个调用同一批，下一次回复发出的另成一批；刷新后的历史分得一样', async () => {
    const twoCalls: ChatResponse = {
      content: '',
      toolCalls: [
        { id: 'a', type: 'function', function: { name: PROBE, arguments: '{"q":1}' } },
        { id: 'b', type: 'function', function: { name: PROBE, arguments: '{"q":2}' } },
      ],
    };
    const { host, s, c, sub, turnItems } = await startAgent(
      [twoCalls, callProbe, { content: '查好了' }],
      async () => 'ok',
    );
    await c.call('turn/send', { sessionId: s.id, content: '帮我查' });
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'replied' }));
    const batches = (items: SessionItem[]) => items.flatMap(i => (i.kind === 'tool-call' ? [i.batch] : []));
    const grouping = (items: SessionItem[]) => {
      const [first, second, third] = batches(items);
      return [first === second, second === third];
    };
    const live = c.timeline(s.id, sub);
    expect(batches(live)).toEqual([expect.any(String), expect.any(String), expect.any(String)]);
    expect(grouping(live)).toEqual([true, false]);
    const fresh = client(host.sessionProtocol.use);
    await fresh.init();
    const history = (await fresh.subscribe(s.id)).snapshot.items;
    expect(batches(history)).toEqual([expect.any(String), expect.any(String), expect.any(String)]);
    expect(grouping(history)).toEqual([true, false]);
  });

  /** 模型一次回复里叫两次 PROBE */
  const twice: ChatResponse = {
    content: '',
    toolCalls: [1, 2].map(q => ({
      id: `m${q}`,
      type: 'function' as const,
      function: { name: PROBE, arguments: JSON.stringify({ q }) },
    })),
  };
  type Card = Extract<SessionItem, { kind: 'tool-call' }>;
  const cardsIn = (items: SessionItem[]) => items.filter((i): i is Card => i.kind === 'tool-call');

  it('同一步里叫的两次：后一次的卡先是 queued（带参数与同一批，途中订阅的同样），轮到了转为 running；用时从轮到算起，刷新后一样', async () => {
    const gate = deferred<string>();
    let ran = 0;
    const { host, s, c, sub, turnItems } = await startAgent([twice, { content: '好了' }], async () =>
      ran++ === 0 ? gate.promise : 'ok',
    );
    await c.call('turn/send', { sessionId: s.id, content: '跑两次' });
    const connected = async () => {
      const other = client(host.sessionProtocol.use);
      await other.init();
      return cardsIn((await other.subscribe(s.id)).snapshot.items);
    };
    const stateOf = (cards: Card[]) => cards.map(card => [card.status, card.args]);
    const waiting = [
      ['running', { q: 1 }],
      ['queued', { q: 2 }],
    ];
    await vi.waitFor(() => expect(stateOf(cardsIn(c.timeline(s.id, sub)))).toEqual(waiting));
    const seen = await connected();
    expect(stateOf(seen)).toEqual(waiting);
    expect(seen[1].batch).toBe(seen[0].batch);
    await new Promise(resolve => setTimeout(resolve, 200));
    gate.resolve('ok');
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'replied' }));
    for (const cards of [cardsIn(c.timeline(s.id, sub)), await connected()]) {
      expect(cards.map(card => card.status)).toEqual(['completed', 'completed']);
      expect(cards[0].durationMs).toBeGreaterThanOrEqual(190);
      expect(cards[1].durationMs).toBeLessThan(150);
      expect(cards[1].at - cards[0].at).toBeGreaterThanOrEqual(190);
    }
  });

  it.each([
    ['这一轮停下', 'aborted', '回合已中止，未执行'],
    ['工具服务停用', 'failed', '工具注册表正在停用，未执行'],
  ])('排着时%s：卡收成 %s，结果写明没有执行，不留在排队中；刷新后一样', async (what, status, said) => {
    const { app, host, s, c, sub, turnItems } = await startAgent(
      [twice, { content: '好了' }],
      ctx => new Promise(resolve => ctx.signal?.addEventListener('abort', () => resolve('停了'), { once: true })),
    );
    await c.call('turn/send', { sessionId: s.id, content: '跑两次' });
    await vi.waitFor(() => expect(cardsIn(c.timeline(s.id, sub))[1]?.status).toBe('queued'));
    if (what === '这一轮停下') host.agent.use.abort(s.id);
    else await app.plugins.disable(toolsPlugin.name);
    await vi.waitFor(() => expect(turnItems().at(-1)?.outcome).toEqual(expect.any(String)));
    const live = cardsIn(c.timeline(s.id, sub))[1];
    const other = client(host.sessionProtocol.use);
    await other.init();
    const refreshed = cardsIn((await other.subscribe(s.id)).snapshot.items)[1];
    for (const card of [live, refreshed])
      expect(card).toMatchObject({ itemId: live.itemId, status, result: JSON.stringify({ error: said }) });
  });

  it('turn/send 进 agent：回合 id 贯通各条目，tool-call 的 itemId 就是工具上下文的 callId；结束后新快照的历史与实时条目一致，回复带的模型与这一轮的 token 也一致', async () => {
    const ctxs: ToolCallContext[] = [];
    const { host, s, c, sub, turnItems } = await startAgent(
      [
        { ...callProbe, usage: { promptTokens: 1200, completionTokens: 30, totalTokens: 1230 } },
        { content: '查好了', usage: { promptTokens: 1500, completionTokens: 40, totalTokens: 1540 } },
      ],
      async ctx => {
        ctxs.push(ctx);
        return '{"found":true}';
      },
    );
    await c.call('turn/send', { sessionId: s.id, content: '帮我查' });
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'replied' }));

    const live = c.timeline(s.id, sub);
    const turnId = turnItems()[0]?.turnId;
    expect(turnId).toEqual(expect.any(String));
    expect(ctxs.map(ctx => ctx.turnId)).toEqual([turnId]);
    const call = live.find(i => i.kind === 'tool-call');
    expect(call?.itemId).toBe(ctxs[0]?.callId);
    // 模型生成参数时卡片已出现，用的就是执行时的 callId：开始执行时同一张卡转为 running
    expect(
      c
        .notifications('item/started')
        .flatMap(p => (p.item.kind === 'tool-call' ? [[p.item.itemId, p.item.status]] : [])),
    ).toEqual([
      [ctxs[0]?.callId, 'generating'],
      [ctxs[0]?.callId, 'running'],
    ]);
    expect(live.filter(i => i.kind !== 'user-message' && i.kind !== 'usage').every(i => i.turnId === turnId)).toBe(
      true,
    );

    // 回合结束后新订阅：历史由存档归并，内容与实时条目一致，条目带同一个回合 id
    const fresh = client(host.sessionProtocol.use);
    await fresh.init();
    const history = (await fresh.subscribe(s.id)).snapshot.items;
    const content = (items: SessionItem[]): Array<Record<string, unknown>> =>
      items.flatMap(
        (i): Array<Record<string, unknown>> =>
          i.kind === 'tool-call'
            ? [{ kind: i.kind, name: i.name, args: i.args, status: i.status, result: i.result }]
            : i.kind === 'agent-message' || i.kind === 'reasoning' || i.kind === 'user-message'
              ? [{ kind: i.kind, text: i.text, ...(i.kind === 'agent-message' ? { model: i.model } : {}) }]
              : [],
      );
    expect(content(history)).toEqual(content(live));
    expect(history.find(i => i.kind === 'tool-call')?.itemId, '历史里的工具卡同样以 callId 为 id').toBe(
      ctxs[0]?.callId,
    );
    expect(content(live)).toEqual([
      { kind: 'user-message', text: '帮我查' },
      { kind: 'agent-message', text: '先查一下', model: undefined },
      { kind: 'tool-call', name: PROBE, args: { q: 1 }, status: 'completed', result: '{"found":true}' },
      {
        kind: 'agent-message',
        text: '查好了',
        // 输入取这一轮最后一次调用的上下文，输出是这一轮各次调用的合计
        model: {
          provider: '@aalis/test-fixture-mock-llm',
          model: 'mock-model',
          promptTokens: 1500,
          completionTokens: 70,
        },
      },
    ]);
    expect(history.filter(i => i.kind !== 'user-message').every(i => i.turnId === turnId)).toBe(true);
  });

  it('没回复就收尾的一轮（只按工具调用组落库）：历史里的工具卡同样以 callId 为 id', async () => {
    const ctxs: ToolCallContext[] = [];
    const { host, s, c, turnItems } = await startAgent([callProbe, { content: '' }], async ctx => {
      ctxs.push(ctx);
      return 'ok';
    });
    await c.call('turn/send', { sessionId: s.id, content: '查一下就好' });
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'silent' }));
    const fresh = client(host.sessionProtocol.use);
    await fresh.init();
    const calls = (await fresh.subscribe(s.id)).snapshot.items.filter(i => i.kind === 'tool-call');
    expect(calls.map(i => i.itemId)).toEqual([ctxs[0]?.callId]);
  });

  it('只有附件、没写文字的消息照常进 agent', async () => {
    const { s, c, inputs, turnItems } = await startAgent([{ content: '看到了' }], async () => 'ok');
    const image = { data: PNG_DATA_URL, name: 'a.png' };
    await c.call('turn/send', { sessionId: s.id, content: '', attachments: [image] });
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'replied' }));
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({
      content: '',
      attachments: [expect.objectContaining({ kind: 'image', name: 'a.png' })],
    });
  });

  /** 存档里的停下标记：回合 id 与正文 */
  const stoppedNotes = async (host: Awaited<ReturnType<typeof startAgent>>['host'], sessionId: string) =>
    (await host.memory.use.getHistory(sessionId, 100))
      .filter(m => m.kind === WellKnownKinds.TurnStopped)
      .map(m => [m.metadata?.[WellKnownMetadataKeys.TurnId], m.content]);
  /** 条目的种类，去重排序 */
  const kinds = (items: SessionItem[]) => [...new Set(items.map(i => i.kind))].sort();

  it('turn/abort：turnId 对不上回 expected-turn-mismatch，这一轮照常；对得上的停下这一轮，存档里给下一轮的模型留一条写着连接账号的停下标记，时间线与快照不多出条目', async () => {
    const entered = deferred();
    const release = deferred();
    const { host, s, c, sub, turnItems } = await startAgent([callProbe, { content: '完成' }], async () => {
      entered.resolve();
      await release.promise;
      return 'ok';
    });
    await c.call('turn/send', { sessionId: s.id, content: '跑一个慢的' });
    await entered.promise;
    const turnId = turnItems()[0]?.turnId as string;
    expect((await c.fail('turn/abort', { sessionId: s.id, turnId: 'not-this-turn' })).data?.code).toBe(
      'expected-turn-mismatch',
    );
    expect(turnItems().at(-1)).not.toHaveProperty('outcome');
    const before = kinds(c.timeline(s.id, sub));
    await c.call('turn/abort', { sessionId: s.id, turnId });
    release.resolve();
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ turnId, outcome: 'aborted' }));
    expect(c.timeline(s.id, sub).filter(i => i.kind === 'turn')).toHaveLength(1);
    // 会话没有创建来源（受众判为 internal）：写停下的人，即连接身份的账号
    expect(await stoppedNotes(host, s.id)).toEqual([[turnId, expect.stringContaining('被 console 叫停')]]);
    expect(kinds(c.timeline(s.id, sub)), '停下标记不成条').toEqual(before);
    const fresh = client(host.sessionProtocol.use);
    await fresh.init();
    expect(kinds((await fresh.subscribe(s.id)).snapshot.items), '刷新后同样').toEqual(before);
    await c.call('turn/abort', { sessionId: s.id });
  });

  it('turn/abort 停下 WebUI 新建的会话（受众只有 owner）里的一轮：停下标记不写是谁', async () => {
    const entered = deferred();
    const release = deferred();
    const { host, s, c, turnItems } = await startAgent(
      [callProbe, { content: '完成' }],
      async () => {
        entered.resolve();
        await release.promise;
        return 'ok';
      },
      undefined,
      { createdFrom: 'webui' },
    );
    await c.call('turn/send', { sessionId: s.id, content: '跑一个慢的' });
    await entered.promise;
    await c.call('turn/abort', { sessionId: s.id });
    release.resolve();
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'aborted' }));
    expect((await stoppedNotes(host, s.id)).map(([, content]) => content)).toEqual([
      expect.stringContaining('就被停下了'),
    ]);
  });

  it('群里的图一到就开始识别、主模型不能看图、开轮之后等它：识图是这一轮里的一步，带这一轮的回合 id；开轮之前不显示', async () => {
    const { app, c } = await startAgent([{ content: '回1' }, { content: '回2' }], async () => 'ok');
    const gate = deferred();
    provideRecognition(app, gate.promise);
    const gw = app.bind({ gateway }).gateway.use;
    const group = { sessionId: ROOM, platform: 'onebot', selfId: '10000', sessionType: 'group', groupId: '1' };
    await gw.ingressMessage({ ...group, userId: '424242', content: '<先说一句>' });
    const sub = await c.subscribe(ROOM);
    const picture = 'data:/images/onebot_10000_group_1/onebot/turn-step-1.jpg';
    const beforeOpen: number[] = [];
    app.bind({ hooks }).hooks.use.middleware('agent:turn:before', async (_data, next) => {
      beforeOpen.push(mediaSteps(c.timeline(ROOM, sub)).length);
      await next();
    });
    try {
      const sent = gw.ingressMessage({
        ...group,
        userId: '424242',
        content: `<看图> [图片 | ref:${picture}]`,
        attachments: [{ kind: 'image', data: picture }],
      });
      await vi.waitFor(() => expect(mediaSteps(c.timeline(ROOM, sub))).toHaveLength(1));
      await vi.waitFor(() => expect(beforeOpen).toHaveLength(1));
      gate.resolve();
      await sent;
    } finally {
      gate.resolve();
    }

    const items = c.timeline(ROOM, sub);
    const turnId = items.filter(i => i.kind === 'turn').at(-1)?.turnId;
    expect(turnId).toEqual(expect.any(String));
    expect(mediaSteps(items)).toEqual([expect.objectContaining({ turnId, step: 'ended' })]);
    expect(beforeOpen, '开轮之前不显示').toEqual([0]);
  });

  it('本机会话开轮的话带图、看图方式设成识图模型：输入阶段等它的识别时，识图是这一轮里的一步，等的时候就显示', async () => {
    const { app, s, c, sub } = await startAgent([{ content: '看到了' }], async () => 'ok');
    const gate = deferred();
    provideRecognition(app, gate.promise, 'model');
    let waiting: SessionItem[] = [];
    try {
      void c.call('turn/send', {
        sessionId: s.id,
        content: '<看图>',
        attachments: [
          { data: `data:image/png;base64,${Buffer.concat([PNG_HEAD, Buffer.from([8])]).toString('base64')}` },
        ],
      });
      await vi.waitFor(() => expect(mediaSteps(c.timeline(s.id, sub))).toHaveLength(1));
      waiting = mediaSteps(c.timeline(s.id, sub));
      gate.resolve();
      await vi.waitFor(() =>
        expect(
          c
            .timeline(s.id, sub)
            .filter(i => i.kind === 'turn')
            .at(-1),
        ).toHaveProperty('outcome'),
      );
    } finally {
      gate.resolve();
    }

    const items = c.timeline(s.id, sub);
    const turnId = items.filter(i => i.kind === 'turn').at(-1)?.turnId;
    expect(turnId).toEqual(expect.any(String));
    expect(waiting).toEqual([expect.objectContaining({ turnId, step: 'running' })]);
    expect(mediaSteps(items)).toEqual([expect.objectContaining({ turnId, step: 'ended' })]);
  });

  it('本机会话一轮在跑时插进来带图的话、主模型不能看图：插入点等它的识别时，识图是这一轮里的一步', async () => {
    const tools = [deferred<string>(), deferred<string>()];
    let calls = 0;
    const { app, host, s, c, sub } = await startAgent([callProbe, callProbe, { content: '看到了' }], () => {
      const tool = tools[calls++];
      return tool ? tool.promise : Promise.resolve('ok');
    });
    const gate = deferred();
    provideRecognition(app, gate.promise);
    const inputs: string[] = [];
    host.hooks.use.middleware('agent:input:before', async (data, next) => {
      inputs.push(data.message.content);
      await next();
    });
    let waited: SessionItem[] = [];
    try {
      void c.call('turn/send', { sessionId: s.id, content: '<开轮>' });
      await vi.waitFor(() => expect(calls).toBe(1));
      await c.call('turn/send', {
        sessionId: s.id,
        content: '<看图>',
        attachments: [
          { data: `data:image/png;base64,${Buffer.concat([PNG_HEAD, Buffer.from([7])]).toString('base64')}` },
        ],
      });
      await vi.waitFor(() => expect(inputs).toContain('<看图>'));
      await new Promise(resolve => setTimeout(resolve, 20));
      waited = mediaSteps(c.timeline(s.id, sub));
      tools[0].resolve('ok');
      await vi.waitFor(() => expect(calls).toBe(2));
      await vi.waitFor(() => expect(mediaSteps(c.timeline(s.id, sub))).toHaveLength(1));
      gate.resolve();
      await new Promise(resolve => setTimeout(resolve, 20));
      tools[1].resolve('ok');
      await vi.waitFor(() =>
        expect(
          c
            .timeline(s.id, sub)
            .filter(i => i.kind === 'turn')
            .at(-1),
        ).toHaveProperty('outcome'),
      );
    } finally {
      gate.resolve();
      for (const tool of tools) tool.resolve('ok');
    }

    const items = c.timeline(s.id, sub);
    const turns = items.filter(i => i.kind === 'turn');
    expect(turns).toHaveLength(1);
    expect(mediaSteps(items)).toEqual([expect.objectContaining({ turnId: turns[0].turnId, step: 'ended' })]);
    expect(waited, '这一轮的插入点还没等它时不显示').toEqual([]);
  });

  it('输入还在逐条处理（等识别）时这一轮已经在跑：会话显示在跑，turn/abort 按回合 id 停得下；处理完的输入带着处理结果归进这一轮，这一轮以中止收尾', async () => {
    const reached = deferred();
    const gate = deferred();
    const { host, s, c, turnItems } = await startAgent([{ content: '看到了' }], async () => 'ok');
    host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
      reached.resolve();
      await gate.promise;
      message._attachmentDescriptions = ['<图的描述>'];
      await next();
    });
    await c.call('turn/send', { sessionId: s.id, content: '看这张图' });
    await reached.promise;
    await vi.waitFor(() => expect(turnItems()).toHaveLength(1));
    const turnId = turnItems()[0]?.turnId as string;
    expect(turnItems()[0]).not.toHaveProperty('outcome');
    expect((await c.summary(s.id)).running).toBe(true);
    await c.call('turn/abort', { sessionId: s.id, turnId });
    gate.resolve();
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ turnId, outcome: 'aborted' }));

    expect((await c.summary(s.id)).running).toBe(false);
    const history = await host.memory.use.getHistory(s.id, 100);
    const [input] = history.filter(m => m.role === 'user');
    expect(input?.metadata?.[WellKnownMetadataKeys.TurnId]).toBe(turnId);
    expect(input?.content).toContain('<图的描述>');
  });

  it('命令的结果过长被 agent 截断：退出码取自截断之前的结果，工具卡照样记为失败、带退出码；刷新后历史里同样', async () => {
    const runTests: ChatResponse = {
      content: '跑一下测试',
      toolCalls: [{ id: 'model-id', type: 'function', function: { name: PROBE, arguments: '{"command":"npm test"}' } }],
    };
    const { host, s, c, sub, turnItems } = await startAgent(
      [runTests, { content: '测试没过' }],
      async () => JSON.stringify({ exitCode: 1, stdout: 'x'.repeat(10_000), stderr: '' }),
      { kind: 'command', fields: { command: 'command' }, result: { exitCode: 'exitCode' } },
    );
    await c.call('turn/send', { sessionId: s.id, content: '跑测试' });
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'replied' }));
    const card = (items: SessionItem[]) => items.find(i => i.kind === 'tool-call');
    const expected = {
      status: 'failed',
      display: { kind: 'command', command: 'npm test', exitCode: 1 },
      result: expect.stringContaining('[工具输出已截断'),
    };
    expect(card(c.timeline(s.id, sub))).toMatchObject(expected);
    const fresh = client(host.sessionProtocol.use);
    await fresh.init();
    expect(card((await fresh.subscribe(s.id)).snapshot.items)).toMatchObject(expected);
  });

  it('停止键停下的一轮：停止时在途的工具调用落成 aborted，工具之后照常返回也不改；刷新后历史里同样', async () => {
    const entered = deferred();
    const release = deferred();
    const { host, s, c, sub, turnItems } = await startAgent([callProbe, { content: '完成' }], async () => {
      entered.resolve();
      await release.promise;
      return '{"ok":true}';
    });
    await c.call('turn/send', { sessionId: s.id, content: '跑一个慢的' });
    await entered.promise;
    await c.call('turn/abort', { sessionId: s.id });
    release.resolve();
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'aborted' }));
    const card = (items: SessionItem[]) => items.find(i => i.kind === 'tool-call');
    expect(card(c.timeline(s.id, sub))).toMatchObject({ status: 'aborted', result: '{"ok":true}' });
    const fresh = client(host.sessionProtocol.use);
    await fresh.init();
    expect(card((await fresh.subscribe(s.id)).snapshot.items)).toMatchObject({ status: 'aborted' });
  });

  /** 时间线上看得到的：输入、她的话与回合条目（结局与来源） */
  const visible = (items: Localized<SessionItem>[]) =>
    items.flatMap(i =>
      i.kind === 'turn'
        ? [['turn', i.outcome, i.source]]
        : i.kind === 'user-message' || i.kind === 'agent-message'
          ? [[i.kind, i.text]]
          : [],
    );

  it('没有回复的一轮：刷新之后历史里照样有回合条目，结局 silent，排在这一轮的输入之后', async () => {
    const { host, s, c, sub, turnItems } = await startAgent([{ content: '' }], async () => 'ok');
    await c.call('turn/send', { sessionId: s.id, content: '<不用回>' });
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'silent' }));
    const fresh = client(host.sessionProtocol.use);
    await fresh.init();
    const history = (await fresh.subscribe(s.id)).snapshot.items;
    expect(visible(history)).toEqual([
      ['user-message', '<不用回>'],
      ['turn', 'silent', undefined],
    ]);
    expect(visible(c.timeline(s.id, sub)), '实时与刷新之后同序').toEqual(visible(history));
  });

  it('空闲开话题开的一轮（输入不归档）：回合条目带来源，刷新之后历史里同样', async () => {
    const { host, s, c, sub, turnItems } = await startAgent([{ content: '<开个话题>' }], async () => 'ok');
    await host.agent.use.handleMessage({
      content: '<空闲提示>',
      sessionId: s.id,
      platform: 'webui',
      source: 'idle-trigger',
      triggerType: 'idle',
    });
    expect(turnItems().map(i => [i.outcome, i.source])).toEqual([['replied', 'idle-trigger']]);
    const fresh = client(host.sessionProtocol.use);
    await fresh.init();
    const history = (await fresh.subscribe(s.id)).snapshot.items;
    expect(visible(history)).toEqual([
      ['agent-message', '<开个话题>'],
      ['turn', 'replied', 'idle-trigger'],
    ]);
    expect(visible(c.timeline(s.id, sub)), '实时与刷新之后同序').toEqual(visible(history));
  });

  /** 排着的消息那一条 */
  const queued = (items: SessionItem[]) =>
    items.find((i): i is Extract<SessionItem, { kind: 'queue' }> => i.kind === 'queue');

  it('排着的消息：排队与待插入时推 queue 条目（说话人、写的话、附件个数），进了一轮从列表移走、出现在时间线上；重连的快照带着这份列表', async () => {
    const entered = deferred();
    const release = deferred();
    const { host, s, c, sub } = await startAgent([callProbe, { content: '完成' }], async () => {
      entered.resolve();
      await release.promise;
      return 'ok';
    });
    await c.call('turn/send', { sessionId: s.id, content: '<先跑一个慢的>' });
    await entered.promise;
    const image = { data: PNG_DATA_URL, name: 'a.png' };
    await c.call('turn/send', { sessionId: s.id, content: '<排着的>', attachments: [image] });
    const entry = {
      // 这套装配没有权限服务：没有人是 owner
      speaker: { platform: 'webui', userId: 'console', owner: false },
      text: '<排着的>',
      attachments: 1,
    };
    await vi.waitFor(() => expect(queued(c.timeline(s.id, sub))?.entries).toEqual([entry]));
    const again = client(host.sessionProtocol.use);
    await again.init();
    const reconnected = queued((await again.subscribe(s.id)).snapshot.items);
    expect(reconnected?.entries).toEqual([entry]);

    release.resolve();
    await vi.waitFor(() => expect(queued(c.timeline(s.id, sub))).toMatchObject({ entries: [] }));
    expect(
      c
        .timeline(s.id, sub)
        .filter(i => i.kind === 'user-message')
        .map(i => i.text),
    ).toEqual(['<先跑一个慢的>', '<排着的>']);
    const fresh = client(host.sessionProtocol.use);
    await fresh.init();
    expect(queued((await fresh.subscribe(s.id)).snapshot.items), '列表空了，快照不带').toBeUndefined();
  });

  it('排着的宿主通知与平台事件合成的入站：列表里写给人看的那句，不写给模型的正文；随提问转发来的聊天记录与按附件计数的附件不露出占位', async () => {
    const entered = deferred();
    const release = deferred();
    const { host, s, c, sub } = await startAgent([callProbe, { content: '完成' }], async () => {
      entered.resolve();
      await release.promise;
      return 'ok';
    });
    await c.call('turn/send', { sessionId: s.id, content: '<先跑一个慢的>' });
    await entered.promise;
    const notice = host.agent.use.handleMessage({
      content: '<写给模型的>',
      sessionId: s.id,
      platform: 'webui',
      source: 'bg:1',
      hostNotice: { kind: 'background', id: '1', text: { i18n: '@zz/queue', key: 'done', source: '<给人看的那句>' } },
    });
    const event = host.agent.use.handleMessage({
      content: '<写给模型的事件>',
      sessionId: s.id,
      platform: 'webui',
      userId: 'console',
      text: { i18n: '@zz/queue', key: 'poke', source: '<平台事件那句>' },
    });
    const forwarded = host.agent.use.handleMessage({
      content: '看<forward id="F1">[合并转发消息]</forward>',
      forwards: [{ id: 'F1', content: '<信封占位>' }],
      sessionId: s.id,
      platform: 'webui',
      userId: 'console',
    });
    // 附件的地址同存档记附件清单：data 是地址时取它（ref 上另有落盘地址也一样），内联数据取 ref 上的落盘地址；根不是存储根的
    // 不算地址，占位留着
    const pictured = host.agent.use.handleMessage({
      content:
        '图在这 [图片 | ref:attachments:/s/image.a.jpg] [图片 | ref:https://example.com/b.jpg] ' +
        '[图片 | ref:attachments:/s/image.c.jpg] [图片 | ref:https://example.com/e.jpg] [文件 | ref:nope:/x.txt] ' +
        '[图片 | ref:attachments:/s/image.d.jpg]',
      attachments: [
        { kind: 'image', data: 'attachments:/s/image.a.jpg' },
        { kind: 'image', data: 'https://example.com/b.jpg' },
        { kind: 'image', data: PNG_DATA_URL, ref: 'attachments:/s/image.c.jpg' },
        { kind: 'image', data: 'https://example.com/e.jpg', ref: 'attachments:/s/image.e.jpg' },
        { kind: 'file', data: 'nope:/x.txt', name: 'x.txt' },
      ],
      sessionId: s.id,
      platform: 'webui',
      userId: 'console',
    });
    await vi.waitFor(() =>
      expect(queued(c.timeline(s.id, sub))?.entries.map(e => [e.text, e.attachments])).toEqual([
        ['<给人看的那句>', 0],
        ['<平台事件那句>', 0],
        ['看', 0],
        ['图在这     [文件 | ref:nope:/x.txt] [图片 | ref:attachments:/s/image.d.jpg]', 5],
      ]),
    );
    release.resolve();
    await Promise.all([notice, event, forwarded, pictured]);
  });

  /** 实时与刷新后逐条比对的：输入与她的话（正文与附件），工具卡的 id、状态、结果与审批结算 */
  const sequence = (items: SessionItem[]) =>
    items.flatMap(
      (i): Array<Record<string, unknown>> =>
        i.kind === 'tool-call'
          ? [{ kind: i.kind, itemId: i.itemId, status: i.status, result: i.result, settled: i.settlement?.state }]
          : i.kind === 'user-message' || i.kind === 'agent-message'
            ? [{ kind: i.kind, text: i.text, attachments: i.attachments }]
            : [],
    );

  type Started = Awaited<ReturnType<typeof startAgent>>;
  /** 在 PROBE 的处理函数里发起一张审批 */
  const ask = ({ app }: Started, ctx: ToolCallContext) =>
    app.bind({ approvals }).approvals.use.request(
      {
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        callId: ctx.callId,
        people: [{ platform: 'webui', userId: 'console' }],
        tool: PROBE,
        alias: PROBE,
        args: { q: 1 },
        rule: '<规则>',
        canAnswer: () => true,
        approver: 'owner',
        reason: '<原因>',
      },
      ctx.signal,
    );
  /** 接一个在场的 owner：审批推给它 */
  const present = async ({ app, host }: Started) => {
    const surfaces: Record<string, ApprovalSurface> = {};
    await app.plugins.register(
      definePlugin({
        name: '@zz/timeline-surface',
        uses: { approvals },
        apply: ({ approvals }) => {
          surfaces.webui = approvals.use.registerSurface('webui');
        },
      }),
    );
    const owner = client(host.sessionProtocol.use, {
      identity: { platform: 'webui', userId: 'console' },
      surface: surfaces.webui as ApprovalSurface,
    });
    await owner.init();
    await owner.call('presence/update', { active: true });
    return owner;
  };

  it('等审批时 owner 又发的一句按拒绝结了那张卡、并入这一轮，这一轮以带时间线的回复收尾：刷新后的历史与实时逐条一致，前半段不重出，工具卡只一张、带着审批结算', async () => {
    const started = await startAgent([callProbe, { content: '<收到>' }], async ctx => {
      const outcome = await ask(started, ctx);
      return outcome.approved ? '{"ok":true}' : 'denied';
    });
    const { host, s, c, sub, turnItems } = started;
    const owner = await present(started);

    await c.call('turn/send', { sessionId: s.id, content: '<先跑一下>' });
    await vi.waitFor(() => expect(owner.notifications('approval/requested')).toHaveLength(1));
    const { approval } = owner.notifications('approval/requested')[0]!;
    await c.call('turn/send', { sessionId: s.id, content: '<补一句>' });
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'replied' }));
    expect(owner.notifications('approval/settled')).toMatchObject([
      { approvalId: approval.id, state: 'denied', source: 'next-message' },
    ]);

    const timeline = c.timeline(s.id, sub);
    expect(timeline.flatMap(i => (i.kind === 'user-message' ? [i.entry] : []))).toEqual(['opened', 'joined']);
    const live = sequence(timeline);
    expect(live).toEqual([
      { kind: 'user-message', text: '<先跑一下>', attachments: [] },
      { kind: 'agent-message', text: '先查一下', attachments: [] },
      { kind: 'tool-call', itemId: approval.callId, status: 'denied', result: 'denied', settled: 'denied' },
      { kind: 'user-message', text: '<补一句>', attachments: [] },
      { kind: 'agent-message', text: '<收到>', attachments: [] },
    ]);
    const fresh = client(host.sessionProtocol.use);
    await fresh.init();
    expect(sequence((await fresh.subscribe(s.id)).snapshot.items)).toEqual(live);
  });

  it('一步里三次都要批，头一张卡在等时 owner 说了别的话：三次都按这句话拒，只出过一张卡；她看过这句话之后再叫的照常出卡', async () => {
    const thrice: ChatResponse = {
      content: '',
      toolCalls: [...twice.toolCalls!, { ...twice.toolCalls![0], id: 'm3' }],
    };
    const refusals: string[] = [];
    const started = await startAgent([thrice, callProbe, { content: '<收到>' }], async ctx => {
      const outcome = await ask(started, ctx);
      if (!outcome.approved) refusals.push(outcome.message);
      return 'ok';
    });
    const { s, c, sub, turnItems } = started;
    const owner = await present(started);
    const shown = () => owner.notifications('approval/requested').map(({ approval }) => approval.callId);
    const cards = () => cardsIn(c.timeline(s.id, sub));
    await c.call('turn/send', { sessionId: s.id, content: '<删三个>' });
    await vi.waitFor(() => expect(shown()).toHaveLength(1));
    await c.call('turn/send', { sessionId: s.id, content: '<先别删>' });
    await vi.waitFor(() => expect(cards()).toHaveLength(4));
    await vi.waitFor(() => expect(shown()).toEqual([cards()[0].itemId, cards()[3].itemId]));
    expect(refusals).toEqual(Array(3).fill(expect.stringContaining('说了「<先别删>」，按拒绝算')));
    expect(cards().map(card => card.settlement?.source)).toEqual([...Array(3).fill('next-message'), undefined]);
    const { approval } = owner.notifications('approval/requested')[1]!;
    await owner.call('approval/respond', {
      approvalId: approval.id,
      decision: 'approve',
      contentHash: approval.contentHash,
    });
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'replied' }));
    expect(refusals).toHaveLength(3);
  });

  it('第二次工具调用发出的附件在这次调用写下之后、结果写下之前记进存档：排在第二张工具卡之后，刷新后前半段不重出，工具卡各一张，与实时逐条一致', async () => {
    const calls: ToolCallContext[] = [];
    const picture = { kind: 'image' as const, data: 'https://example.invalid/cat.png' };
    const started = await startAgent(
      [
        callProbe,
        {
          content: '再发图',
          toolCalls: [{ id: 'model-id-2', type: 'function', function: { name: PROBE, arguments: '{"q":2}' } }],
        },
        { content: '好了' },
      ],
      async ctx => {
        calls.push(ctx);
        if (calls.length === 2) {
          // 发图的工具：出站推给界面，送达之后记进存档（message-archive 在 outbound:delivered 上做的同一件事）
          const out: OutgoingMessage = {
            sessionId: ctx.sessionId,
            platform: 'webui',
            content: '',
            source: 'agent',
            turnId: ctx.turnId,
            callId: ctx.callId,
            attachments: [picture],
          };
          const bus = started.app.bind({ events, messageArchive });
          await bus.events.use.emit('outbound:message', out);
          await bus.messageArchive.use.recordOutbound(out);
        }
        return `{"call":${calls.length}}`;
      },
    );
    const { host, s, c, sub, turnItems } = started;
    await c.call('turn/send', { sessionId: s.id, content: '<找张图发来>' });
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'replied' }));

    const live = sequence(c.timeline(s.id, sub));
    const fresh = client(host.sessionProtocol.use);
    await fresh.init();
    const history = sequence((await fresh.subscribe(s.id)).snapshot.items);
    // 发出的图在第二次调用写下之后、结果写下之前落库：实时与刷新后都排在第二张工具卡之后
    expect(live).toEqual([
      { kind: 'user-message', text: '<找张图发来>', attachments: [] },
      { kind: 'agent-message', text: '先查一下', attachments: [] },
      { kind: 'tool-call', itemId: calls[0]?.callId, status: 'completed', result: '{"call":1}', settled: undefined },
      { kind: 'agent-message', text: '再发图', attachments: [] },
      { kind: 'tool-call', itemId: calls[1]?.callId, status: 'completed', result: '{"call":2}', settled: undefined },
      { kind: 'agent-message', text: '', attachments: [{ kind: 'image', src: picture.data }] },
      { kind: 'agent-message', text: '好了', attachments: [] },
    ]);
    expect(history).toEqual(live);
  });

  it('断网被打断的一轮：摘要标出被打断与原因；turn/resume 开的一轮由被打断那一轮的人续、类别随它，做完之后不再是被打断', async () => {
    const reason = { i18n: 'test', key: 'k', source: '<断网>' };
    let calls = 0;
    const ctxs: ToolCallContext[] = [];
    const { host, s, c, inputs, turnItems } = await startAgent(
      () => {
        calls += 1;
        if (calls === 1) throw new TransientError(reason);
        return calls === 2 ? callProbe : { content: '接着做完了' };
      },
      async ctx => {
        ctxs.push(ctx);
        return 'ok';
      },
    );
    await c.call('turn/send', { sessionId: s.id, content: '帮我查' });
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'interrupted' }));
    // 文字对象按连接的语言渲染成文字交出
    await vi.waitFor(async () =>
      expect(await c.summary(s.id)).toMatchObject({ interrupted: true, reason: reason.source }),
    );
    const origin = host.sessionManager.use.getSession(s.id)?.lastTurn?.origin;

    await c.call('turn/resume', { sessionId: s.id });
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'replied' }));
    expect(inputs.at(-1)).toMatchObject({
      source: 'session-server:resume',
      fromTurn: origin,
      hostNotice: { kind: 'turn-resume' },
    });
    expect(ctxs.map(ctx => [ctx.people, ctx.inbound?.fromTurn])).toEqual([[origin?.people, origin]]);
    await vi.waitFor(async () => expect(await c.summary(s.id)).toMatchObject({ interrupted: false }));
    expect(await c.summary(s.id)).not.toHaveProperty('reason');
  });

  it('agent 停用时打断的一轮：它停着时 turn/resume 当场回 unsupported，回来之后照常接着做', async () => {
    const { app, s, c, turnItems } = await startAgent([callProbe, { content: '接着做完了' }], async ({ signal }) => {
      await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
      return 'ok';
    });
    await c.call('turn/send', { sessionId: s.id, content: '帮我查' });
    await vi.waitFor(async () => expect(await c.summary(s.id)).toMatchObject({ running: true }));
    await app.plugins.disable(agentPlugin.name);
    await vi.waitFor(async () => expect(await c.summary(s.id)).toMatchObject({ interrupted: true }));
    for (let i = 0; i < 2; i++) {
      expect(await c.fail('turn/resume', { sessionId: s.id })).toMatchObject({
        message: '没有 agent 服务，被打断的那一轮接不上',
        data: { code: 'unsupported' },
      });
    }
    await app.plugins.enable(agentPlugin.name);
    await c.call('turn/resume', { sessionId: s.id });
    await vi.waitFor(() => expect(turnItems().at(-1)).toMatchObject({ outcome: 'replied' }));
  });
});
