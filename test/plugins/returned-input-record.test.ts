import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import checkpointPlugin from '../../packages/plugin-checkpoint/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memorySqlitePlugin from '../../packages/plugin-memory-sqlite/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { provideHome } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { client } from '../fixtures/session-client.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// agent 停下时排着的话照到的样子记进历史，等它回来由网关再交、再答。答过之后历史里的那一条与没停过的一样：是最终的样子，回滚那一轮时
// 放回输入框。整套都是真的：sqlite 记忆（重载之后历史还在）、网关、agent、检查点、会话服务
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** 该发生的都发生完 */
const quiet = () => new Promise(resolve => setTimeout(resolve, 40));

/** 一个 owner 自己的会话，第一句的一轮停在调模型上 */
async function setup() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  provideHome(app, homes);
  const model = new StepModel(() => ({ content: '<回复>' }));
  const first = model.hold(1);
  const modelPlugin = stepModelPlugin(model);
  const host = app.bind({ provide, events, hooks, gateway, sessionManager, memory, sessionProtocol });
  host.provide.use(authority, {
    isOwner: (platform: string, userId?: string) => platform === 'webui' && userId === 'console',
    policies: () => new Map(),
    getUserLevel: () => 5,
    resolve: () => ({ level: 5 }),
  } as never);
  await app.plugins.register(storageLocalPlugin, {});
  await app.plugins.register(modelPlugin);
  await app.plugins.register(toolsPlugin);
  await app.plugins.register(memorySqlitePlugin, {});
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(sessionSettingsPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(gatewayPlugin);
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  await app.plugins.register(checkpointPlugin, { rootDir: 'data:/checkpoints', coverage: 'all', keepSessions: 0 });
  await app.plugins.register(sessionServerPlugin, {});
  await pluginsSettled(app);
  const { id: sessionId } = await host.sessionManager.use.createSession({ name: '<会话>' });
  const turns: Array<{ turnId: string; said: string; outcome: string }> = [];
  host.hooks.follow(current => {
    current.middleware('agent:turn:after', async ({ inputs, outcome, turnId }, next) => {
      turns.push({ turnId, said: inputs.map(({ message }) => message.content).join(), outcome });
      await next();
    });
  });
  /** 发过「入站已归档」的各条 */
  const archived: unknown[] = [];
  host.events.follow(current => {
    current.on('inbound:message:archived', ({ incoming }) => void archived.push(incoming.content));
  });
  const send = (content: string, source?: string) =>
    void host.gateway.use.ingressMessage({
      content,
      sessionId,
      platform: 'webui',
      ...(source ? { source } : { userId: 'console' }),
    });
  send('<先说的>');
  await first.entered;
  const answered = (said: string) => vi.waitFor(() => expect(turns.map(turn => turn.said).join()).toContain(said));
  const history = () => host.memory.use.getFullHistory(sessionId, Infinity);
  return { app, host, model, modelPlugin, sessionId, turns, archived, send, answered, history };
}

describe('重载时排着、回来之后答的那句', () => {
  /** 范围回滚回答 said 的那一轮，交回放回输入框的文字 */
  async function rewind({ host, sessionId, turns, history }: Awaited<ReturnType<typeof setup>>, said: string) {
    const c = client(host.sessionProtocol.use);
    await c.init();
    const target = { sessionId, turnId: turns.find(turn => turn.said === said)!.turnId, scope: 'chat' as const };
    // 检查点在这一轮收尾之后才落盘
    const { revision, complete } = await vi.waitFor(() => c.call('turn/rewind/preview', target));
    expect(complete).toBe(true);
    const { prompt } = await c.call('turn/rewind', { ...target, expectedRevision: revision });
    expect((await history()).map(message => message.content).join()).not.toContain(said);
    return prompt;
  }

  it('回滚那一轮：放回输入框', async () => {
    const s = await setup();
    s.send('<后说的>');
    await quiet();
    await s.app.plugins.reload(s.modelPlugin.name);
    await s.answered('<后说的>');
    await quiet();
    expect(await rewind(s, '<后说的>')).toBe('<后说的>');
  });

  it('接连重载两次，后面还有一句也是重载时排着的：回滚前一轮只放回前一句', async () => {
    const s = await setup();
    const second = s.model.hold(2);
    s.send('<后说一>');
    await quiet();
    await s.app.plugins.reload(s.modelPlugin.name);
    await second.entered;
    s.send('<后说二>');
    await quiet();
    await s.app.plugins.reload(s.modelPlugin.name);
    await s.answered('<后说二>');
    await quiet();
    expect(s.turns.map(turn => turn.said)).toEqual(['<先说的>', '<后说一>', '<后说二>']);
    expect(await rewind(s, '<后说一>')).toBe('<后说一>');
  });
});

it.each([
  ['记忆后端', memorySqlitePlugin.name],
  ['它靠的存储', storageLocalPlugin.name],
])('重载%s时排着的话与注入：回来之后答了，历史里各一条，都是最终的样子', async (_name, plugin) => {
  const { app, archived, send, answered, history } = await setup();
  send('<排着的>');
  send('<排着的提醒>', 'scheduler');
  await quiet();
  await app.plugins.reload(plugin);
  await answered('<排着的>');
  await answered('<排着的提醒>');
  await quiet();
  const inputs = (await history()).filter(({ content }) => content?.includes('<排着的'));
  expect(inputs.map(({ content, metadata }) => [content, metadata?.[WellKnownMetadataKeys.Arrived]])).toEqual([
    ['[console]: <排着的>', undefined],
    ['<排着的提醒>', undefined],
  ]);
  expect(archived.slice(-2).sort()).toEqual(['<排着的>', '<排着的提醒>'].sort());
});
