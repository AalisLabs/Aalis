import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { checkpoint } from '../../packages/api-checkpoint/src/index.js';
import type { ChatModelRequest, ChatResponse } from '../../packages/api-llm/src/index.js';
import { compression } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { todoList } from '../../packages/api-todo-list/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import checkpointPlugin from '../../packages/plugin-checkpoint/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import memorySummaryPlugin from '../../packages/plugin-memory-summary/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import todoListPlugin from '../../packages/plugin-todo-list/src/index.js';
import toolSearchPlugin from '../../packages/plugin-tool-search/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { skillSource, writeSkill } from '../fixtures/skill-dirs.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 从某一轮回滚到会话末尾之后，上下文与那一轮开始时的一样：把那一轮的话再发一遍，交给模型的消息与工具和当时的逐项相同。途中压缩过
// （回滚到的那一份摘要之后归档的原文回来）、改过待办、加载过技能、用过原先没列出的工具、换过当前目录，都不留痕迹。
// ════════════════════════════════════════════════════════════

const PROBE = 'zz_probe';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

const calls = (...list: Array<[string, unknown]>): ChatResponse => ({
  content: null,
  toolCalls: list.map(([name, args], i) => ({
    id: `c${i}-${name}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  })),
});
const todo = (title: string) => ['manage_todo_list', { todoList: [{ id: 1, title, status: 'not-started' }] }] as const;

async function boot() {
  const base = mkdtempSync(join(tmpdir(), 'aalis-rewind-'));
  const app = new App({ logger: silentLogger() });
  cleanup = async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  };
  for (const name of ['alpha', 'beta']) writeSkill(join(base, 'pack'), name);
  const requests: ChatModelRequest[] = [];
  let summaries = 0;
  const reply = (request: ChatModelRequest): ChatResponse => {
    if (request.purpose === '摘要') return { content: `摘要 ${++summaries}` };
    requests.push(request);
    const last = request.messages.findLast(m => m.role === 'user' || m.role === 'tool')!;
    if (last.role === 'tool') return { content: '做好了' };
    if (last.content?.includes('第一步')) return calls([...todo('甲')], ['load_skill', { name: 'alpha' }]);
    if (last.content?.includes('第三步')) return calls([...todo('乙')], ['load_skill', { name: 'beta' }], [PROBE, {}]);
    return { content: '好' };
  };
  await registerHubs(app);
  provideHostPaths(app, base);
  await app.plugins.register(storageLocalPlugin, {});
  await app.plugins.register(checkpointPlugin, { coverage: 'all' });
  await app.plugins.register(createMockLLMPlugin({ responses: reply, contextLength: 100_000 }));
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(sessionManagerPlugin, {});
  await app.plugins.register(sessionSettingsPlugin, {});
  await app.plugins.register(skillSource('zz-pack', { dirs: () => [{ dir: join(base, 'pack') }] }));
  await app.plugins.register(skillsPlugin, {});
  await app.plugins.register(todoListPlugin, {});
  await app.plugins.register(toolSearchPlugin, {
    maxDirectTools: 1,
    stableDispatch: false,
    alwaysDirectTools: ['manage_todo_list'],
  });
  await app.plugins.register(memorySummaryPlugin, {});
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  await pluginsSettled(app);
  for (const { name, state } of app.plugins.getStatus()) expect(state, `${name} 未激活`).toBe('active');

  const host = app.bind({ agent, checkpoint, compression, sessionManager, todoList, tools });
  const { id: session } = await host.sessionManager.use.createSession({}, { createdFrom: 'webui' });
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
    },
    policy: { level: 0, confirm: false },
    handler: async () => {
      await host.sessionManager.use.setCurrentDir(session, '/elsewhere');
      return 'ok';
    },
  });
  /** 发一句，交回这一轮第一次请求里给模型的消息与工具（这一句上标的时刻除外） */
  async function say(content: string) {
    requests.length = 0;
    await host.agent.use.handleMessage({ content, sessionId: session, platform: 'webui', userId: 'u1' });
    const { messages, tools } = requests[0];
    return {
      messages: messages.map(({ role, content: body, toolCalls, toolCallId, metadata }) => ({
        role,
        body: body?.includes(content) ? content : body,
        toolCalls,
        toolCallId,
        injector: metadata?.injector,
      })),
      tools: tools?.map(tool => tool.function.name),
    };
  }
  return { host, session, say, compress: () => host.compression.use.compress(session, { reason: 'manual' }) };
}

it('回滚到压缩过的会话中间的一轮，再发同一句话：交给模型的与当时相同；撤销回滚之后待办等回到回滚之前', async () => {
  const { host, session, say, compress } = await boot();
  const dir = () => host.sessionManager.use.getSession(session)?.currentDir;
  await say('第一步');
  await say('第二步');
  await compress();
  await say('插一句');

  const original = await say('第三步');
  const all = JSON.stringify(original);
  // 当时的上下文里有的：第一份摘要、压缩之后的原文、加载着的技能；没有的：之后才有的工具
  for (const part of ['摘要 1', '插一句', 'alpha 的正文']) expect(all).toContain(part);
  for (const part of [PROBE, 'beta 的正文']) expect(all).not.toContain(part);
  await compress();
  const later = JSON.stringify(await say('第四步'));
  for (const part of ['摘要 2', PROBE, 'beta 的正文']) expect(later).toContain(part);
  await compress();

  const turns = await host.checkpoint.use.turns(session);
  const { complete, revision } = await host.checkpoint.use.previewRange(session, turns[1].turnId, 'chat');
  expect(complete).toBe(true);
  const result = await host.checkpoint.use.rollbackRange(session, turns[1].turnId, 'chat', revision);
  expect(result.errors).toEqual([]);
  expect((await host.todoList.use.get(session)).map(item => item.title)).toEqual(['甲']);
  expect(dir()).toBeUndefined();

  expect((await host.checkpoint.use.undoRange(session, result.rangeId!)).errors).toEqual([]);
  expect((await host.todoList.use.get(session)).map(item => item.title)).toEqual(['乙']);
  expect(dir()).toBe('/elsewhere');

  const again = await host.checkpoint.use.previewRange(session, turns[1].turnId, 'chat');
  expect((await host.checkpoint.use.rollbackRange(session, turns[1].turnId, 'chat', again.revision)).errors).toEqual(
    [],
  );
  expect(await say('第三步')).toEqual(original);
});

it('只回滚最后一轮：压缩时算进了这一轮的摘要退回，之前的原文回来', async () => {
  const { host, session, say, compress } = await boot();
  await say('第一步');
  const original = await say('第二步');
  await compress();

  const [last] = await host.checkpoint.use.turns(session);
  expect((await host.checkpoint.use.rollback(session, last.turnId, 'chat')).errors).toEqual([]);
  expect(await say('第二步')).toEqual(original);
});
