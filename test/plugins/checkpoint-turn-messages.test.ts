import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { checkpoint } from '../../packages/api-checkpoint/src/index.js';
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
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 连对话回滚按回合认消息：一轮提交时只记时间窗里属于这一轮的消息，即元数据的回合 id 是这一轮的（输入、工具调用组、回复、
// 带回合 id 的出站记录与投递失败记录，经工具发出的照写方的写法同时带回合 id 与调用 id）。这一轮进行期间同一会话里别人的
// 消息（被触发判定或流控吞掉、影子归档的，不带回合 id）不记进这一轮，回滚时不删（以前按时间窗全删）。
// ════════════════════════════════════════════════════════════

const PROBE = 'zz_probe';
const SESSION = 'test:checkpoint-turn';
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
  it('这一轮的输入、工具调用组、回复与带它回合 id 的记录删掉；期间别人的消息留着', async () => {
    const base = mkdtempSync(join(tmpdir(), 'aalis-cp-turn-'));
    dirs.push(base);
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugin(storageLocalPlugin, {});
    await app.plugin(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    await app.plugin(
      createMockLLMPlugin({
        responses: request => (request.messages.some(m => m.role === 'tool') ? { content: '<A 的回复>' } : callProbe),
      }),
    );
    await app.plugin(toolsPlugin, {});
    await app.plugin(memoryInMemoryPlugin);
    await app.plugin(messageArchivePlugin, { debugLogs: false });
    await app.plugin(agentPlugin, { systemPrompt: 'test' });
    await app.plugin(sessionManagerPlugin, {});
    await app.plugin(sessionSettingsPlugin, {});
    for (const name of [checkpointPlugin.name, agentPlugin.name, toolsPlugin.name]) {
      expect(app.plugins.getPlugin(name)?.state, `${name} 未激活`).toBe('active');
    }
    const host = app.bind({ agent: agentService, tools, hooks, memory, messageArchive, checkpoint });
    const message = (content: string, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
      content,
      sessionId: SESSION,
      platform: 'test',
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
        await archive.saveMessage(SESSION, {
          role: 'system',
          kind: WellKnownKinds.OutboundDeliveryFailed,
          content: '<投递失败>',
          timestamp: Date.now(),
          metadata: { [WellKnownMetadataKeys.TurnId]: ctx.turnId, [WellKnownMetadataKeys.CallId]: ctx.callId },
        });
        await tick();
        // 这一轮进行期间，同一会话里别人的一句被触发判定吞掉、影子归档
        await archive.archiveIncoming(message('<B>', { userId: 'u2' }));
        await tick();
        // 带这一轮回合 id 的出站记录
        await archive.saveMessage(SESSION, {
          role: 'assistant',
          kind: 'outbound-image',
          content: '<发出的图>',
          timestamp: Date.now(),
          metadata: { [WellKnownMetadataKeys.TurnId]: ctx.turnId },
        });
        await tick();
        return 'ok';
      },
    });

    await host.agent.use.handleMessage(message('<A>'));
    const contents = async () => (await host.memory.use.getHistory(SESSION, 50)).map(m => m.content);
    expect(await contents()).toEqual([
      expect.stringContaining('<A>'),
      '<投递失败>',
      expect.stringContaining('<B>'),
      '<发出的图>',
      '',
      'ok',
      '<A 的回复>',
    ]);

    const result = await host.checkpoint.use.rollbackWithChat(SESSION, turnA as string);
    expect(result.chatDeleted).toBe(true);
    expect(await contents()).toEqual([expect.stringContaining('<B>')]);
  });

  it('没有回复的一轮的回合记录（只带记录的事件标记）随这一轮一起删', async () => {
    const base = mkdtempSync(join(tmpdir(), 'aalis-cp-turn-'));
    dirs.push(base);
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugin(storageLocalPlugin, {});
    await app.plugin(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    await app.plugin(createMockLLMPlugin({ responses: [{ content: '' }] }));
    await app.plugin(memoryInMemoryPlugin);
    await app.plugin(messageArchivePlugin, { debugLogs: false });
    await app.plugin(agentPlugin, { systemPrompt: 'test' });
    await app.plugin(sessionManagerPlugin, {});
    const host = app.bind({ agent: agentService, hooks, memory, checkpoint });
    let turnId: string | undefined;
    host.hooks.use.middleware('agent:turn:before', async (data, next) => {
      turnId = data.turnId;
      await next();
    });

    await host.agent.use.handleMessage({ content: '<不用回>', sessionId: SESSION, platform: 'test', userId: 'u1' });
    const records = async () =>
      (await host.memory.use.getHistory(SESSION, 50)).flatMap(m => {
        const record = m.metadata?.turnRecord;
        return record === undefined ? [] : [[m.kind, m.metadata?.[WellKnownMetadataKeys.TurnId], record]];
      });
    expect(await records()).toEqual([[WellKnownKinds.EventMarker, turnId, { outcome: 'silent' }]]);

    await host.checkpoint.use.rollbackWithChat(SESSION, turnId as string);
    expect(await host.memory.use.getHistory(SESSION, 50)).toEqual([]);
  });
});

describe('停机时还在跑的回合', () => {
  // memory 的提供者经 optional 依赖又用到 checkpoint；关闭的先后只看 required，checkpoint 对 memory 是 required，它关完 memory
  // 才开始关，拆卸时提交这一轮取得到消息时间戳
  it('memory 提供者经 optional 依赖用到 checkpoint、两者成环：停机时提交照样记下这一轮的消息时间戳', async () => {
    const base = mkdtempSync(join(tmpdir(), 'aalis-cp-turn-'));
    dirs.push(base);
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugin(storageLocalPlugin, {});
    await app.plugin(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    const at = Date.now();
    await app.plugin(
      definePlugin({
        name: 'zz-memory-cycle',
        uses: { provide, checkpoint: optional(checkpoint) },
        apply(caps) {
          caps.provide.use(memory, {
            getMessagesBySessionRange: async () => [
              { role: 'user', content: '<A>', timestamp: at, metadata: { [WellKnownMetadataKeys.TurnId]: 'zz-turn' } },
            ],
          } as never);
        },
      }),
    );
    const input = { message: { content: '<A>', sessionId: SESSION, platform: 'test' } };
    // 默认动作不落定：这一轮停机时还在跑
    void app
      .bind({ hooks })
      .hooks.use.run(
        'agent:turn:before',
        { turnId: 'zz-turn', sessionId: SESSION, inputs: [input] },
        () => new Promise<void>(() => {}),
      );
    await tick();

    await app.stop();
    const manifests = readdirSync(base, { recursive: true, encoding: 'utf8' }).filter(p => p.endsWith('manifest.json'));
    expect(manifests, '这一轮没有提交').toHaveLength(1);
    expect(JSON.parse(readFileSync(join(base, manifests[0]), 'utf8')).messageTimestamps).toEqual([at]);
  });

  // required checkpoint 的插件关完它才开始关：那些插件关的时候 checkpoint 的回合钩子照常包着新开的一轮，这一轮由清理提交
  it('被定下要关之后、开始关之前才开始的一轮：清理时照样提交', async () => {
    const base = mkdtempSync(join(tmpdir(), 'aalis-cp-turn-'));
    dirs.push(base);
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugin(storageLocalPlugin, {});
    await app.plugin(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    const at = Date.now();
    await app.plugin(
      definePlugin({
        name: 'zz-memory',
        uses: { provide },
        apply(caps) {
          caps.provide.use(memory, {
            getMessagesBySessionRange: async () => [
              { role: 'user', content: '<A>', timestamp: at, metadata: { [WellKnownMetadataKeys.TurnId]: 'zz-late' } },
            ],
          } as never);
        },
      }),
    );
    const host = app.bind({ hooks });
    const input = { message: { content: '<A>', sessionId: SESSION, platform: 'test' } };
    // 清理里开一轮，等这一轮进了 checkpoint 再返回；默认动作不落定，这一轮停机时还在跑
    await app.plugin(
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
                    entered();
                    return new Promise<void>(() => {});
                  },
                );
              }),
          );
        },
      }),
    );
    expect(app.plugins.getPlugin('zz-late-turn')?.state).toBe('active');

    await app.stop();
    const manifests = readdirSync(base, { recursive: true, encoding: 'utf8' }).filter(p => p.endsWith('manifest.json'));
    expect(manifests, '这一轮没有提交').toHaveLength(1);
    expect(JSON.parse(readFileSync(join(base, manifests[0]), 'utf8')).messageTimestamps).toEqual([at]);
  });
});

describe('记忆的提供者在一轮进行中停用', () => {
  // 提交一轮时向 memory 取这一轮消息的时间戳，连对话回滚按它删。提供者在一轮进行中停用时，checkpoint 随之先关、在清理里
  // 提交这一轮，这时 memory 还在；提供者回来之后，连对话回滚删得掉这一轮的消息
  it.each([
    ['改了文件的一轮', true],
    ['只有对话的一轮', false],
  ])('这一轮结束后提供者又启用：连对话回滚删掉这一轮的消息（%s）', async (_name, editsFile) => {
    const base = mkdtempSync(join(tmpdir(), 'aalis-cp-turn-'));
    dirs.push(base);
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugin(storageLocalPlugin, {});
    // 消息存在提供者之外（如数据库）的记忆后端：提供者停用再启用，消息还在
    const stored: Array<Message & { timestamp: number }> = [];
    await app.plugin(
      definePlugin({
        name: 'zz-memory',
        uses: { provide },
        apply(caps) {
          caps.provide.use(memory, {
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
    await app.plugin(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    const host = app.bind({ hooks, storage, checkpoint });
    const input = { message: { content: '<A>', sessionId: SESSION, platform: 'test' } };
    const reached = deferred();
    const ended = deferred();
    const turn = host.hooks.use.run(
      'agent:turn:before',
      { turnId: 'zz-turn', sessionId: SESSION, inputs: [input] },
      async () => {
        if (editsFile) await host.storage.use.writeFile('workspace:/a.txt', 'x');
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

    const result = await host.checkpoint.use.rollbackWithChat(SESSION, 'zz-turn');
    expect(result).toMatchObject({ chatDeleted: true, deletedMessages: 1 });
    expect(stored).toEqual([]);
  });
});

describe('记忆的提供者自己撤回登记', () => {
  // 撤回当场生效，checkpoint 随后被拿下，这期间 memory 取不到。回合的清单与备份存在 storage 里，不靠 memory：
  // 提交照样写下清单，连对话回滚照样把文件回滚完、把删不了消息报在结果里

  /** 存储、一个能自己撤回登记的记忆提供者与 checkpoint；消息存在提供者之外 */
  async function world() {
    const base = mkdtempSync(join(tmpdir(), 'aalis-cp-turn-'));
    dirs.push(base);
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugin(storageLocalPlugin, {});
    const stored: Array<Message & { timestamp: number }> = [];
    let withdraw = (): void => {};
    await app.plugin(
      definePlugin({
        name: 'zz-memory',
        uses: { provide },
        apply(caps) {
          withdraw = caps.provide.use(memory, {
            getMessagesBySessionRange: async (_sessionId: string, from: number, to: number) =>
              stored.filter(m => m.timestamp >= from && m.timestamp <= to),
            deleteMessagesByTimestamps: async () => 0,
          } as never);
        },
      }),
    );
    await app.plugin(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
    const host = app.bind({ hooks, storage, checkpoint });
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
          await host.storage.use.writeFile('workspace:/a.txt', 'x');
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
    return { app, host, turn, written, withdraw: () => withdraw() };
  }

  it('一轮进行中撤回：这一轮的清单照样落盘，提供者回来之后改过的文件回滚得了', async () => {
    const { app, host, turn, written, withdraw } = await world();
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
    const result = await host.checkpoint.use.rollbackWithChat(SESSION, 'zz-turn');
    expect(result.ok).toBe(true);
    expect(await written()).toBe(false);
  });

  it('连对话回滚途中撤回：文件照样回滚完，删不了消息报在结果里，不抛', async () => {
    const { host, turn, written, withdraw } = await world();
    await turn(Promise.resolve()).done;
    expect(await written()).toBe(true);

    const rolling = host.checkpoint.use.rollbackWithChat(SESSION, 'zz-turn');
    withdraw();
    const result = await rolling;
    expect(result).toMatchObject({ ok: false, chatDeleted: false, deletedMessages: 0 });
    expect(toSource(result.errors)).toEqual([{ uri: '', reason: expect.stringContaining('删除消息失败') }]);
    expect(await written()).toBe(false);
  });
});
