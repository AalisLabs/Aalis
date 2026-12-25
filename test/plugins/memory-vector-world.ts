import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, type Logger, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import vector from '../../packages/plugin-memory-vector/src/index.js';
import flat from '../../packages/plugin-vectorstore-flat/src/index.js';
import lancedb from '../../packages/plugin-vectorstore-lancedb/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { recordToolCalls } from '../fixtures/tool-call.js';
import { turnInput } from '../fixtures/turn-input.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 向量记忆的一个世界：真的记忆后端与向量库，数据跨运行留着，向量记忆可以停下、再启动。算向量的服务可以停着，盘可以写满

export const A = 'webui:a';
export const B = 'webui:b';

/** 同样的字越多越像 */
function vectorOf(text: string): number[] {
  const vec = new Array<number>(128).fill(0.01);
  for (const char of text) vec[char.codePointAt(0)! % 128]++;
  return vec;
}

export async function newBackend() {
  const app = new App({ logger: silentLogger() });
  await app.plugins.register(memoryInMemory, {});
  return { mem: app.bind({ services }).services.use.get(memory)!, stop: () => app.stop() };
}

export async function createWorld({
  store: kind = 'flat',
  window = 0,
}: {
  store?: 'flat' | 'lancedb';
  window?: number;
} = {}) {
  const backend = await newBackend();
  const dir = mkdtempSync(join(tmpdir(), 'memory-vector-'));
  const files = memoryStorage(new Map(), dir);
  const { writeFile } = files;
  const broken = { full: false };
  files.writeFile = async (uri, data) => {
    if (broken.full) throw new Error('ENOSPC: no space left on device, write');
    return writeFile(uri, data);
  };
  /** 算向量的服务：down 时停着，refused 是一直拒收的字，held 时等它；asked 是它算过的各段 */
  const embedder = {
    modelId: 'model-a',
    down: false,
    refused: '',
    held: undefined as Promise<void> | undefined,
    asked: [] as string[],
    async embed(text: string, options?: { signal?: AbortSignal }) {
      embedder.asked.push(text);
      const aborted = new Promise<never>((_, reject) =>
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true }),
      );
      await Promise.race([embedder.held, aborted]);
      if (embedder.down || (embedder.refused && text.includes(embedder.refused))) throw new Error('算不成');
      return vectorOf(text);
    },
  };
  const warns: string[] = [];
  let mem: MemoryService = backend.mem;
  let switches = 0;
  let run: Awaited<ReturnType<typeof begin>> | undefined;
  let clock = Date.now() - 1_000_000;

  async function begin() {
    const logger = { ...silentLogger(), warn: (text: string) => void warns.push(text), child: () => logger } as Logger;
    const app = new App({ logger });
    await registerHubs(app);
    const host = app.bind({ provide, events, hooks, contributions, services });
    const { service, handlers } = recordToolCalls();
    host.provide.use(tools, service);
    host.provide.use(storage, files);
    host.provide.use(memory, mem);
    host.provide.use(embedding, embedder);
    host.provide.use(sessionManager, sessionTableManager([{ id: A }, { id: B }]));
    await app.plugins.register(kind === 'flat' ? flat : lancedb);
    await app.plugins.register(sessionValuesPlugin({}));
    await app.plugins.register(vector, {
      search: { topK: 5, timeWeight: 0, minScore: 0, perItemMaxChars: 0 },
      contextExpand: { window },
    });
    if (app.plugins.getPlugin(vector.name)?.state !== 'active') throw new Error('向量记忆没有激活');
    // 之后写的都排在向量记忆首次启用的那一刻后面：早于它的是旧历史，不收
    clock = Math.max(clock, Date.now());
    return { app, host, handlers, store: host.services.use.get(vectorstore)! };
  }

  return {
    embedder,
    warns,
    /** 向量库所在的盘写满了没有 */
    disk: broken,
    get mem() {
      return mem;
    },
    get store() {
      return run!.store;
    },
    get plugins(): App['plugins'] {
      return run!.app.plugins;
    },
    /** 换一家记忆后端，与先前那几家并存、优先级更高 */
    switchTo(next: MemoryService) {
      mem = next;
      switches++;
      run!.host.provide.use(memory, next, { priority: switches, entryId: `next-${switches}` });
    },
    async start() {
      run = await begin();
      await this.caughtUp();
    },
    async stop() {
      const stopping = run;
      run = undefined;
      await stopping?.app.stop();
    },
    async close() {
      await run?.app.stop();
      await backend.stop();
      rmSync(dir, { recursive: true, force: true });
    },
    /** 只写进历史，不发通知；交回这一条 */
    async write(
      sessionId: string,
      content: string,
      more: Partial<Message> = {},
    ): Promise<Message & { timestamp: number }> {
      const message = { role: 'user' as const, content, timestamp: ++clock, ...more } as Message & {
        timestamp: number;
      };
      await mem.saveMessage(sessionId, message);
      return message;
    },
    /** 照存档的做法说一句：写进历史、发写入的通知，再发定稿的通知；没定稿的（arrived）不发后一个 */
    async say(sessionId: string, content: string, more: Partial<Message> = {}) {
      const message = await this.write(sessionId, content, more);
      await run?.host.events.use.emit('message-archive:written', { sessionId, message });
      if (!message.metadata?.arrived) await this.settle(sessionId, message);
      return message;
    },
    async settle(sessionId: string, message: Message & { timestamp: number }) {
      if (message.role === 'assistant')
        await run?.host.events.use.emit('assistant:message:archived', { sessionId, message });
      else {
        const incoming = { sessionId, platform: 'webui', content: message.content ?? '' };
        await run?.host.events.use.emit('inbound:message:archived', { sessionId, incoming, archivedMessage: message });
      }
    },
    async rewrite(sessionId: string, message: Message, content: string) {
      await mem.replaceMessageAt(sessionId, message.timestamp!, content, message.metadata ?? {});
      const messages = [{ ...message, content }];
      await run?.host.events.use.emit('memory:messages-rewritten', { sessionId, messages });
    },
    async rollBack(sessionId: string, ...messages: Message[]) {
      const timestamps = messages.map(m => m.timestamp!);
      await mem.deleteMessagesByTimestamps(sessionId, timestamps);
      await run?.host.events.use.emit('memory:messages-deleted', { sessionId, timestamps });
    },
    /** 撤销回滚，把删掉的放回原位 */
    async putBack(sessionId: string, ...messages: (Message & { timestamp: number })[]) {
      for (const message of messages) await mem.saveMessage(sessionId, message);
      const timestamps = messages.map(m => m.timestamp);
      await run?.host.events.use.emit('memory:messages-inserted', { sessionId, timestamps });
    },
    /** 清一个会话，不给 sessionId 时清全部；交回向量那一行，没有时没有 */
    async clear(sessionId?: string, types?: string[]) {
      const results: HookContextMap['memory:clear']['results'] = [];
      const scope = sessionId === undefined ? ('all' as const) : ('session' as const);
      await run!.host.hooks.use.run('memory:clear', { scope, sessionId, types, results }, async () => {
        if (types && !types.includes('context')) return;
        await (sessionId === undefined ? mem.clearAll() : mem.clearSession(sessionId));
        results.push({ source: 'memory', type: 'context', success: true, message: '已清理' });
      });
      return results.find(({ type }) => type === 'vector');
    },
    /** 直接往库里放一条，元数据照给的 */
    async plant(metadata: { content: string } & Record<string, unknown>) {
      await run!.store.add(vectorOf(metadata.content), metadata);
    },
    /** 库里各条的正文，按时间排 */
    async rows(): Promise<string[]> {
      const found = await run!.store.search(vectorOf(''), 10_000);
      return found
        .map(({ metadata }) => metadata as { timestamp: number; content: string })
        .sort((a, b) => a.timestamp - b.timestamp)
        .map(({ content }) => content);
    },
    /** 在会话 A 里开一轮自动带进来的，与 memory_recall 交回的（出错时是它的 error）。place 是这一轮第一条输入的位置 */
    async recall(query: string, sessionId = A, place?: number) {
      const { host, handlers } = run!;
      const { spec } = host.contributions.use.collect('agent:prompt').find(each => each.spec.id === 'memory-vector')!;
      const archived = { role: 'user' as const, content: query };
      const built = await spec.build({
        sessionId,
        platform: 'webui',
        inputs: [turnInput({ sessionId, platform: 'webui', content: query, handedOver: place }, archived)],
        messages: [],
        dryRun: false,
        tools: new Set(),
      });
      const asked = await handlers.get('memory_recall')!({ query }, { sessionId, platform: 'webui' });
      const { results, error } = JSON.parse(asked) as { results?: { text: string }[]; error?: string };
      return { passive: String(built ?? ''), tool: error ?? results!.map(({ text }) => text).join('\n') };
    },
    /** 已经排上的收录都做完了（平面库的几步只绕微任务与一轮宏任务） */
    async caughtUp() {
      for (let i = 0; i < 50; i++) await macrotask();
    },
  };
}
export type World = Awaited<ReturnType<typeof createWorld>>;
