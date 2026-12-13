import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { checkpoint } from '../../packages/api-checkpoint/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatResponse } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, definePlugin, lifecycle, optional, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import checkpointPlugin from '../../packages/plugin-checkpoint/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import {
  type IncomingMessage,
  type Message,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { readEntriesOf } from '../fixtures/checkpoint-disk.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { fullCredential, storageDirsIn } from '../fixtures/reach.js';
import { seedRooms } from '../fixtures/rooms.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 连对话回滚按回合认消息：一轮提交时记下属于这一轮的消息。这一轮收下的各条输入按它们记在会话历史里的时间戳认（归档交回的那一条
// 与一到就记下的那一条，群里的输入不带回合 id、记下的时刻也可能早于这一轮开始，不看时间窗）；其余按时间窗里元数据的回合 id 是
// 这一轮的认（工具调用组、回复、回合记录、带回合 id 的出站记录与投递失败记录，经工具发出的照写方的写法同时带回合 id 与调用 id；
// 本机会话的输入也带）。这一轮进行期间同一会话里别人的消息（被触发判定或流控吞掉、影子归档的，不带回合 id）不记进这一轮，回滚时
// 不删。
// ════════════════════════════════════════════════════════════

const PROBE = 'zz_probe';
const SESSION = 'test:checkpoint-turn';
const ROOM = 'onebot:10000:group:20001';
const callProbe: ChatResponse = {
  content: null,
  toolCalls: [{ id: 'call-1', type: 'function', function: { name: PROBE, arguments: '{}' } }],
};

const apps: App[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 让相邻两次落库的时间戳不同：回滚按时间戳删，同一毫秒的会一起删 */
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

describe('连对话回滚只删这一轮的消息', () => {
  it.each([
    ['本机会话', { session: SESSION, room: false }],
    ['群里（话一到就记，输入不带回合 id）', { session: ROOM, room: true }],
  ] as const)('%s：这一轮的输入、工具调用组、回复与带它回合 id 的记录删掉；期间别人的消息留着', async (_name, {
    session,
    room,
  }) => {
    const base = mkdtempSync(join(tmpdir(), 'aalis-cp-turn-'));
    dirs.push(base);
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocalPlugin, {});
    await app.plugins.register(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    await app.plugins.register(
      createMockLLMPlugin({
        responses: request => (request.messages.some(m => m.role === 'tool') ? { content: '<A 的回复>' } : callProbe),
      }),
    );
    await app.plugins.register(toolsPlugin, {});
    await app.plugins.register(memoryInMemoryPlugin);
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
    // 群是会话表里预置的房间记录（旧写法 id）
    if (room) await seedRooms(app.bind({ memory }).memory.use, { [session]: undefined });
    await app.plugins.register(sessionManagerPlugin, {});
    await app.plugins.register(sessionSettingsPlugin, {});
    await pluginsSettled(app);
    for (const name of [checkpointPlugin.name, agentPlugin.name, toolsPlugin.name]) {
      expect(app.plugins.getPlugin(name)?.state, `${name} 未激活`).toBe('active');
    }
    const host = app.bind({ agent: agentService, tools, hooks, memory, messageArchive, checkpoint, events });
    const message = (content: string, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
      content,
      sessionId: session,
      platform: room ? 'onebot' : 'test',
      userId: 'u1',
      ...extra,
    });

    let turnA: string | undefined;
    host.tools.use.register({
      definition: {
        type: 'function',
        function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
      },
      handler: async (_args, ctx: ToolCallContext) => {
        turnA = ctx.turnId;
        const archive = host.messageArchive.use;
        await tick();
        // 经工具发出的附件没送达：平台适配器记一条投递失败记录，带出站消息的回合 id 与调用 id
        await archive.saveMessage(session, {
          role: 'system',
          kind: WellKnownKinds.OutboundDeliveryFailed,
          content: '<投递失败>',
          timestamp: Date.now(),
          metadata: { [WellKnownMetadataKeys.TurnId]: ctx.turnId, [WellKnownMetadataKeys.CallId]: ctx.callId },
        });
        await tick();
        // 这一轮进行期间，同一会话里别人的一句被触发判定吞掉、影子归档
        const other = message('<B>', { userId: 'u2' });
        if (room) await host.agent.use.arrive(other);
        await archive.archiveIncoming(other);
        await tick();
        // 带这一轮回合 id 的出站记录
        await archive.saveMessage(session, {
          role: 'assistant',
          kind: 'outbound-image',
          content: '<发出的图>',
          timestamp: Date.now(),
          metadata: { [WellKnownMetadataKeys.TurnId]: ctx.turnId },
        });
        await tick();
        return 'ok';
      },
      policy: { level: 0, confirm: false },
    });

    const opening = message('<A>');
    if (room) await host.agent.use.arrive(opening);
    await host.agent.use.handleMessage(opening);
    const contents = async () => (await host.memory.use.getHistory(session, 50)).map(m => m.content);
    // 调用在发出时写下，工具执行当中写进存档的几条排在它之后、结果之前
    expect(await contents()).toEqual([
      expect.stringContaining('<A>'),
      '',
      '<投递失败>',
      expect.stringContaining('<B>'),
      '<发出的图>',
      'ok',
      '<A 的回复>',
    ]);

    const before = await host.memory.use.getFullHistory(session, Infinity);
    const result = await host.checkpoint.use.rollback(session, turnA as string, 'code-and-chat');
    expect(result.errors).toEqual([]);
    expect(await contents()).toEqual([expect.stringContaining('<B>')]);
    expect(result.removedMessages, '交出删掉的各条（删之前的样子，按时间先后）').toEqual(
      before?.filter(m => !m.content?.includes('<B>')),
    );
    expect(result.deletedMessages).toBe(result.removedMessages.length);
  });

  it('没有回复的一轮的回合记录（只带记录的事件标记）随这一轮一起删；提交之后告知这个会话能回滚的回合变了', async () => {
    const base = mkdtempSync(join(tmpdir(), 'aalis-cp-turn-'));
    dirs.push(base);
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocalPlugin, {});
    await app.plugins.register(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    await app.plugins.register(createMockLLMPlugin({ responses: [{ content: '' }] }));
    await app.plugins.register(memoryInMemoryPlugin);
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
    await app.plugins.register(sessionManagerPlugin, {});
    await pluginsSettled(app);
    const host = app.bind({ agent: agentService, hooks, memory, checkpoint, events });
    let turnId: string | undefined;
    host.hooks.use.middleware('agent:turn:before', async (data, next) => {
      turnId = data.turnId;
      await next();
    });
    const changed: unknown[] = [];
    host.events.use.on('checkpoint:changed', payload => {
      changed.push(payload);
    });

    await host.agent.use.handleMessage({ content: '<不用回>', sessionId: SESSION, platform: 'test', userId: 'u1' });
    await vi.waitFor(() => expect(changed).toEqual([{ sessionId: SESSION }]));
    expect(await host.checkpoint.use.turns(SESSION)).toEqual([{ turnId, files: false, chat: true, undo: false }]);
    const records = async () =>
      (await host.memory.use.getHistory(SESSION, 50)).flatMap(m => {
        const record = m.metadata?.turnRecord;
        return record === undefined ? [] : [[m.kind, m.metadata?.[WellKnownMetadataKeys.TurnId], record]];
      });
    expect(await records()).toEqual([
      [WellKnownKinds.EventMarker, turnId, { outcome: 'silent', from: expect.any(Number) }],
    ]);

    await host.checkpoint.use.rollback(SESSION, turnId as string, 'code-and-chat');
    expect(await host.memory.use.getHistory(SESSION, 50)).toEqual([]);
  });
});

describe('会话的时钟跑在墙钟前面', () => {
  // 存档按会话错开时间戳，下限是这个会话存着的最后一条：重启之前墙钟偏快、重启之后被校回时，这一轮写下的各条时间戳都晚于此刻
  it('会话里存着时间戳晚于此刻的一条：这一轮的输入与回复的时间戳都晚于这一轮结束时的墙钟，连对话回滚照样删全', async () => {
    const base = mkdtempSync(join(tmpdir(), 'aalis-cp-turn-'));
    dirs.push(base);
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocalPlugin, {});
    await app.plugins.register(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    await app.plugins.register(createMockLLMPlugin({ responses: [{ content: '<回复>' }] }));
    await app.plugins.register(memoryInMemoryPlugin);
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
    await app.plugins.register(sessionManagerPlugin, {});
    await pluginsSettled(app);
    const host = app.bind({ agent: agentService, hooks, memory, checkpoint });
    let turnId: string | undefined;
    host.hooks.use.middleware('agent:turn:before', async (data, next) => {
      turnId = data.turnId;
      await next();
    });
    const earlier: Message = { role: 'user', content: '<上一次运行>', timestamp: Date.now() + 600_000 };
    await host.memory.use.saveMessage(SESSION, earlier);

    await host.agent.use.handleMessage({ content: '<甲>', sessionId: SESSION, platform: 'test', userId: 'u1' });
    const history = () => host.memory.use.getFullHistory(SESSION, Infinity);
    expect((await history())?.map(m => m.content)).toEqual(['<上一次运行>', expect.stringContaining('<甲>'), '<回复>']);

    const result = await host.checkpoint.use.rollback(SESSION, turnId as string, 'code-and-chat');
    expect(result.deletedMessages).toBe(2);
    expect(await history()).toEqual([earlier]);
  });
});

describe('停机时还在跑的回合', () => {
  // memory 的提供者经 optional 依赖又用到 checkpoint；关闭的先后只看 required，checkpoint 对 memory 是 required，它关完 memory
  // 才开始关，拆卸时提交这一轮取得到消息时间戳
  it('memory 提供者经 optional 依赖用到 checkpoint、两者成环：停机时提交照样记下这一轮的消息时间戳', async () => {
    const base = mkdtempSync(join(tmpdir(), 'aalis-cp-turn-'));
    dirs.push(base);
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocalPlugin, {});
    await app.plugins.register(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    const stored: Message[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'zz-memory-cycle',
        uses: { provide, checkpoint: optional(checkpoint) },
        apply(caps) {
          caps.provide.use(memory, { readEntries: readEntriesOf(stored) } as never);
        },
      }),
    );
    await pluginsSettled(app);
    const input = { message: { content: '<A>', sessionId: SESSION, platform: 'test' } };
    // 默认动作记一条这一轮的消息、不落定：这一轮停机时还在跑
    void app
      .bind({ hooks })
      .hooks.use.run('agent:turn:before', { turnId: 'zz-turn', sessionId: SESSION, inputs: [input] }, () => {
        stored.push({
          role: 'user',
          content: '<A>',
          timestamp: Date.now(),
          metadata: { [WellKnownMetadataKeys.TurnId]: 'zz-turn' },
        });
        return new Promise<void>(() => {});
      });
    await tick();

    await app.stop();
    const manifests = readdirSync(base, { recursive: true, encoding: 'utf8' }).filter(p => p.endsWith('manifest.json'));
    expect(manifests, '这一轮没有提交').toHaveLength(1);
    expect(JSON.parse(readFileSync(join(base, manifests[0]), 'utf8')).messageTimestamps).toEqual(
      stored.map(m => m.timestamp),
    );
  });

  // required checkpoint 的插件关完它才开始关：那些插件关的时候 checkpoint 的回合钩子照常包着新开的一轮，这一轮由清理提交
  it('被定下要关之后、开始关之前才开始的一轮：清理时照样提交', async () => {
    const base = mkdtempSync(join(tmpdir(), 'aalis-cp-turn-'));
    dirs.push(base);
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocalPlugin, {});
    await app.plugins.register(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    const stored: Message[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'zz-memory',
        uses: { provide },
        apply(caps) {
          caps.provide.use(memory, { readEntries: readEntriesOf(stored) } as never);
        },
      }),
    );
    const host = app.bind({ hooks });
    const input = { message: { content: '<A>', sessionId: SESSION, platform: 'test' } };
    // 清理里开一轮，等这一轮进了 checkpoint 再返回；默认动作不落定，这一轮停机时还在跑
    await app.plugins.register(
      definePlugin({
        name: 'zz-late-turn',
        uses: { lifecycle, checkpoint },
        apply(caps) {
          caps.lifecycle.use.onDispose(
            () =>
              new Promise<void>(entered => {
                void host.hooks.use.run(
                  'agent:turn:before',
                  { turnId: 'zz-late', sessionId: SESSION, inputs: [input] },
                  () => {
                    stored.push({
                      role: 'user',
                      content: '<A>',
                      timestamp: Date.now(),
                      metadata: { [WellKnownMetadataKeys.TurnId]: 'zz-late' },
                    });
                    entered();
                    return new Promise<void>(() => {});
                  },
                );
              }),
          );
        },
      }),
    );
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('zz-late-turn')?.state).toBe('active');

    await app.stop();
    const manifests = readdirSync(base, { recursive: true, encoding: 'utf8' }).filter(p => p.endsWith('manifest.json'));
    expect(manifests, '这一轮没有提交').toHaveLength(1);
    expect(JSON.parse(readFileSync(join(base, manifests[0]), 'utf8')).messageTimestamps).toEqual(
      stored.map(m => m.timestamp),
    );
  });
});

describe('记忆的提供者在一轮进行中停用', () => {
  // 提交一轮时向 memory 取这一轮消息的时间戳，连对话回滚按它删。提供者在一轮进行中停用时，checkpoint 随之先关、在清理里
  // 提交这一轮，这时 memory 还在；提供者回来之后，连对话回滚删得掉这一轮的消息
  it.each([
    ['改了文件的一轮', true],
    ['只有对话的一轮', false],
  ])('这一轮结束后提供者又启用：连对话回滚删掉这一轮的消息（%s）', async (_name, editsFile) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-cp-turn-')));
    dirs.push(base);
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocalPlugin, {});
    // 消息存在提供者之外（如数据库）的记忆后端：提供者停用再启用，消息还在
    const stored: Array<Message & { timestamp: number }> = [];
    await app.plugins.register(
      definePlugin({
        name: 'zz-memory',
        uses: { provide },
        apply(caps) {
          caps.provide.use(memory, {
            readEntries: readEntriesOf(stored),
            getMessagesBySessionRange: async (_sessionId: string, from: number, to: number) =>
              stored.filter(m => m.timestamp >= from && m.timestamp <= to),
            deleteMessagesByTimestamps: async (_sessionId: string, timestamps: number[]) => {
              const before = stored.length;
              stored.splice(0, before, ...stored.filter(m => !timestamps.includes(m.timestamp)));
              return before - stored.length;
            },
          } as never);
        },
      }),
    );
    await app.plugins.register(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    const host = app.bind({ hooks, storage, checkpoint });
    const credential = fullCredential();
    const input = { message: { content: '<A>', sessionId: SESSION, platform: 'test' } };
    const reached = deferred();
    const ended = deferred();
    const turn = host.hooks.use.run(
      'agent:turn:before',
      { turnId: 'zz-turn', sessionId: SESSION, inputs: [input] },
      async () => {
        if (editsFile)
          await host.storage.use.local!(credential).writeFile(join(storageDirsIn(base).workspace, 'a.txt'), 'x');
        stored.push({
          role: 'user',
          content: '<A>',
          timestamp: Date.now(),
          metadata: { [WellKnownMetadataKeys.TurnId]: 'zz-turn' },
        });
        reached.resolve();
        await ended.promise;
      },
    );
    await reached.promise;

    expect(await app.plugins.disable('zz-memory')).toBe(true);
    ended.resolve();
    await turn;
    expect(await app.plugins.enable('zz-memory')).toBe(true);
    await pluginsSettled(app);
    expect(app.plugins.getPlugin(checkpointPlugin.name)?.state).toBe('active');

    const result = await host.checkpoint.use.rollback(SESSION, 'zz-turn', 'code-and-chat', credential);
    expect(result).toMatchObject({ errors: [], deletedMessages: 1 });
    expect(stored).toEqual([]);
  });
});

describe('记忆的提供者自己撤回登记', () => {
  // 撤回当场生效，checkpoint 随后被拿下，这期间 memory 取不到。回合的清单与备份存在 storage 里，不靠 memory：
  // 提交照样写下清单，连对话回滚照样把文件回滚完、把删不了消息报在结果里

  /** 存储、一个能自己撤回登记的记忆提供者与 checkpoint；消息存在提供者之外 */
  async function world() {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-cp-turn-')));
    dirs.push(base);
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    const file = join(storageDirsIn(base).workspace, 'a.txt');
    await app.plugins.register(storageLocalPlugin, {});
    const stored: Array<Message & { timestamp: number }> = [];
    let withdraw = (): void => {};
    await app.plugins.register(
      definePlugin({
        name: 'zz-memory',
        uses: { provide },
        apply(caps) {
          withdraw = caps.provide.use(memory, {
            readEntries: readEntriesOf(stored),
            getMessagesBySessionRange: async (_sessionId: string, from: number, to: number) =>
              stored.filter(m => m.timestamp >= from && m.timestamp <= to),
            deleteMessagesByTimestamps: async () => 0,
          } as never);
        },
      }),
    );
    await app.plugins.register(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    const host = app.bind({ hooks, storage, checkpoint });
    const credential = fullCredential();
    /** 跑一轮：写一个文件、记一条属于这一轮的消息，到 gate 落定才结束 */
    const turn = (gate: Promise<void>, reached = deferred()) => ({
      reached: reached.promise,
      done: host.hooks.use.run(
        'agent:turn:before',
        {
          turnId: 'zz-turn',
          sessionId: SESSION,
          inputs: [{ message: { content: '<A>', sessionId: SESSION, platform: 'test' } }],
        },
        async () => {
          await host.storage.use.local!(credential).writeFile(file, 'x');
          stored.push({
            role: 'user',
            content: '<A>',
            timestamp: Date.now(),
            metadata: { [WellKnownMetadataKeys.TurnId]: 'zz-turn' },
          });
          reached.resolve();
          await gate;
        },
      ),
    });
    /** 那一轮写的文件还在不在 */
    const written = () =>
      host.storage.use.stat('workspace:/a.txt').then(
        () => true,
        () => false,
      );
    return { app, host, credential, turn, written, withdraw: () => withdraw() };
  }

  it('一轮进行中撤回：这一轮的清单照样落盘，提供者回来之后改过的文件回滚得了；提交时没取到这一轮的消息，对话不报删成', async () => {
    const { app, host, credential, turn, written, withdraw } = await world();
    const ended = deferred();
    const running = turn(ended.promise);
    await running.reached;

    withdraw();
    ended.resolve();
    await running.done;
    await pluginsSettled(app);
    expect(app.plugins.getPlugin(checkpointPlugin.name)?.state).toBe('pending');

    expect(await app.plugins.reload('zz-memory')).toBe(true);
    await pluginsSettled(app);
    expect(app.plugins.getPlugin(checkpointPlugin.name)?.state).toBe('active');
    expect(await written()).toBe(true);
    const result = await host.checkpoint.use.rollback(SESSION, 'zz-turn', 'code-and-chat', credential);
    expect(result).toMatchObject({ ok: false, deletedMessages: 0 });
    expect(toSource(result.errors)).toEqual([{ path: '', reason: expect.stringContaining('没取到这一轮的消息') }]);
    expect(await written()).toBe(false);
  });

  it('连对话回滚途中撤回：文件照样回滚完，删不了消息报在结果里，不抛', async () => {
    const { host, credential, turn, written, withdraw } = await world();
    await turn(Promise.resolve()).done;
    expect(await written()).toBe(true);

    const rolling = host.checkpoint.use.rollback(SESSION, 'zz-turn', 'code-and-chat', credential);
    withdraw();
    const result = await rolling;
    expect(result).toMatchObject({ ok: false, deletedMessages: 0 });
    expect(toSource(result.errors)).toEqual([{ path: '', reason: expect.stringContaining('删除消息失败') }]);
    expect(await written()).toBe(false);
  });
});

describe('连对话回滚读要删的各条', () => {
  /**
   * 存储、记忆提供者与 checkpoint；消息存在提供者之外。range.limit 是按时间段取消息截到按时间升序的前几条（同 sqlite 与 mongodb 的
   * rangeQueryLimit），range.throws 为真时提交回合读这一轮的消息被拒
   */
  async function world(range: { limit?: number; throws?: boolean } = {}) {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-cp-turn-')));
    dirs.push(base);
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    const file = join(storageDirsIn(base).workspace, 'a.txt');
    await app.plugins.register(storageLocalPlugin, {});
    const stored: Array<Message & { timestamp: number }> = [];
    const readEntries = readEntriesOf(stored);
    await app.plugins.register(
      definePlugin({
        name: 'zz-memory',
        uses: { provide },
        apply(caps) {
          caps.provide.use(memory, {
            readEntries: range.throws
              ? async () => {
                  throw new Error('抓取被拒');
                }
              : readEntries,
            getMessagesBySessionRange: async (_sessionId: string, from: number, to: number) =>
              stored.filter(m => m.timestamp >= from && m.timestamp <= to).slice(0, range.limit ?? Infinity),
            deleteMessagesByTimestamps: async (_sessionId: string, timestamps: number[]) => {
              const before = stored.length;
              stored.splice(0, before, ...stored.filter(m => !timestamps.includes(m.timestamp)));
              return before - stored.length;
            },
          } as never);
        },
      }),
    );
    await app.plugins.register(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    const host = app.bind({ hooks, storage, checkpoint });
    const credential = fullCredential();
    /** 跑一轮：输入是 inputs（带归档的那一条），轮里写一个文件，再做 during */
    const turn = (inputs: Array<{ message: IncomingMessage; archived?: Message }>, during: () => void = () => {}) =>
      host.hooks.use.run('agent:turn:before', { turnId: 'zz-turn', sessionId: SESSION, inputs }, async () => {
        await host.storage.use.local!(credential).writeFile(file, 'x');
        during();
      });
    return { host, credential, stored, turn, file };
  }
  const say = (content: string): IncomingMessage => ({ content, sessionId: SESSION, platform: 'test' });

  it('要删的各条之间隔着超过按时间段一次取得到的条数：删掉的各条照样都在结果里', async () => {
    const { host, credential, stored, turn } = await world({ limit: 3 });
    // 群里的输入一到就记，比这一轮开始早得多；之后别人又说了几句，都在这一轮开始之前
    const early = Date.now() - 10_000;
    const input = { role: 'user' as const, content: '<A>', timestamp: early };
    stored.push(input);
    for (let i = 1; i <= 4; i++) stored.push({ role: 'user', content: `<别人${i}>`, timestamp: early + i });
    const reply = {
      role: 'assistant' as const,
      content: '<回复>',
      metadata: { [WellKnownMetadataKeys.TurnId]: 'zz-turn' },
    };
    await turn([{ message: say('<A>'), archived: input }], () => stored.push({ ...reply, timestamp: Date.now() }));

    const result = await host.checkpoint.use.rollback(SESSION, 'zz-turn', 'code-and-chat', credential);
    expect(result.errors).toEqual([]);
    expect(result.removedMessages.map(m => m.content)).toEqual(['<A>', '<回复>']);
    expect(stored.map(m => m.content)).toEqual(['<别人1>', '<别人2>', '<别人3>', '<别人4>']);
  });

  it('一到就记下的输入补写失败（只有 recordedAt、没有归档的那一条）：按记下的时间戳照样删掉，不多删别人的', async () => {
    const { host, credential, stored, turn } = await world();
    const early = Date.now() - 10_000;
    stored.push({ role: 'user', content: '<A>', timestamp: early });
    stored.push({ role: 'user', content: '<别人>', timestamp: early + 1 });
    await turn([{ message: { ...say('<A>'), recordedAt: early } }]);

    const result = await host.checkpoint.use.rollback(SESSION, 'zz-turn', 'code-and-chat', credential);
    expect(result.errors).toEqual([]);
    expect(result.removedMessages.map(m => m.content)).toEqual(['<A>']);
    expect(stored.map(m => m.content)).toEqual(['<别人>']);
  });

  it('提交时没取到这一轮的消息（抓取被拒）：对话不报删成，写明原因；文件照样回滚', async () => {
    const { host, credential, turn, file } = await world({ throws: true });
    await turn([{ message: say('<A>') }]);
    const result = await host.checkpoint.use.rollback(SESSION, 'zz-turn', 'code-and-chat', credential);
    expect(result).toMatchObject({ ok: false, deletedMessages: 0, restored: [] });
    expect(result.deleted).toEqual([file]);
    expect(toSource(result.errors)).toEqual([{ path: '', reason: expect.stringContaining('没取到这一轮的消息') }]);
  });

  it('这一轮没有消息：对话报删成，删了 0 条', async () => {
    const { host, credential, turn } = await world();
    await turn([{ message: say('<A>') }]);
    const result = await host.checkpoint.use.rollback(SESSION, 'zz-turn', 'code-and-chat', credential);
    expect(result).toMatchObject({ ok: true, deletedMessages: 0, errors: [] });
  });
});
