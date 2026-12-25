import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TurnInput } from '../../packages/api-agent/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { IncomingMessage, Message, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';

// ════════════════════════════════════════════════════════════
// 指令也排队：一个会话里的指令与消息按到的先后处理。指令等排在它前面的都处理完（在跑的一轮结束、排着的输入开的几轮结束）
// 才执行，它执行完之前后到的话不交给 agent（不插进在跑的一轮、不跟着前面的输入一起开轮）。不排队的只有 /stop。
// 等的期间会话被删了，指令不执行。经真实的网关、指令、权限插件与 agent，模型是能阻塞某一次调用的替身。
// ════════════════════════════════════════════════════════════

const WEBUI = { sessionId: 'zz-in-order-webui', platform: 'webui', userId: 'console' };

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const label = (inputs: readonly TurnInput[]) => inputs.map(i => i.message.content).join('+');
const text = (m: Message) => (typeof m.content === 'string' ? m.content : '');
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

async function boot({ whileBusy }: { whileBusy?: 'queue' } = {}) {
  const { app } = hostedApp();
  apps.push(app);
  await registerHubs(app);
  const table = sessionTableManager([{ id: WEBUI.sessionId, children: [] }]);
  let deleted = false;
  app.bind({ provide }).provide.use(sessionManager, {
    ...table,
    recordInbound: async () => true,
    getSession: (id: string) => (deleted ? undefined : table.getSession(id)),
    generationOf: () => Number(deleted),
  });
  const model = new StepModel((_request, n) => ({ content: `回${n}` }));
  await app.plugins.register(stepModelPlugin(model));
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(gatewayPlugin);
  await app.plugins.register(commandsPlugin);
  app.bind({ provide }).provide.use(storage, memoryStorage().service as never);
  await app.plugins.register(authorityPlugin);
  await app.plugins.register(agentPlugin, { systemPrompt: 'test', ...(whileBusy && { whileBusy }) });
  for (const p of [gatewayPlugin, commandsPlugin, authorityPlugin, agentPlugin]) {
    expect(app.plugins.getPlugin(p.name)?.state, `${p.name} 未激活`).toBe('active');
  }
  const host = app.bind({ events, hooks, gateway, memory, commands });
  /** 各轮开始与结束、指令执行的先后 */
  const order: string[] = [];
  host.hooks.use.middleware('agent:turn:before', async (data, next) => {
    order.push(`开 ${label(data.inputs)}`);
    await next();
  });
  host.hooks.use.middleware('agent:turn:after', async (data, next) => {
    order.push(`结 ${label(data.inputs)}`);
    await next();
  });
  host.commands.use.command('probe', '探针指令', { policy: { level: 0, confirm: false } }).action(() => {
    order.push('指令');
    return '<回执>';
  });
  const outbound: OutgoingMessage[] = [];
  host.events.use.on('outbound:message', message => void outbound.push(message));
  const waiting = new Map<string, number>();
  host.events.use.on('agent:queue', state => void waiting.set(state.sessionId, state.waiting.length));
  return {
    model,
    order,
    /** 经网关入站一条：等它落定（指令执行完并回了话，或它所在的一轮结束） */
    say: (content: string) => host.gateway.use.ingressMessage({ content, ...WEBUI } as IncomingMessage),
    /** 指令回到会话的话 */
    replies: () => outbound.filter(m => m.source === 'command').map(m => m.content),
    untilWaiting: (count: number) => vi.waitFor(() => expect(waiting.get(WEBUI.sessionId)).toBe(count)),
    history: async () => (await host.memory.use.getHistory(WEBUI.sessionId, 100)).map(text),
    /** 会话管理开始删这个会话：换它的代号 */
    retire: () => {
      deleted = true;
    },
  };
}

describe('指令也排队', () => {
  it('一轮在跑时敲的指令等这一轮结束才执行；之后到的话不插进这一轮，指令执行完才开下一轮', async () => {
    const s = await boot();
    const held = s.model.hold(1);
    const first = s.say('<甲>');
    await held.entered;
    const command = s.say('/probe');
    const later = s.say('<乙>');
    await tick();
    expect(s.order).toEqual(['开 <甲>']);
    expect(s.replies()).toEqual([]);
    held.release();
    await Promise.all([first, command, later]);
    expect(s.order).toEqual(['开 <甲>', '结 <甲>', '指令', '开 <乙>', '结 <乙>']);
    expect(s.replies()).toEqual(['<回执>']);
  });

  it('排在指令之前交给 agent、排着的输入先开轮；指令在它们都结束之后执行', async () => {
    const s = await boot({ whileBusy: 'queue' });
    const held = s.model.hold(1);
    const first = s.say('<甲>');
    await held.entered;
    const queued = s.say('<乙>');
    await s.untilWaiting(1);
    const command = s.say('/probe');
    const later = s.say('<丙>');
    await tick();
    held.release();
    await Promise.all([first, queued, command, later]);
    expect(s.order).toEqual(['开 <甲>', '结 <甲>', '开 <乙>', '结 <乙>', '指令', '开 <丙>', '结 <丙>']);
  });

  it('/clear 排着时：清的是它之前的，之后发的话清完照常处理、不被清掉', async () => {
    const s = await boot();
    const held = s.model.hold(1);
    const first = s.say('<甲>');
    await held.entered;
    const clear = s.say('/clear');
    const later = s.say('<乙>');
    await tick();
    expect(s.replies()).toEqual([]);
    held.release();
    await first;
    // /clear 要确认：轮到它时才问
    await vi.waitFor(() => expect(s.replies()).toHaveLength(1));
    await s.say('y');
    await Promise.all([clear, later]);
    expect(await s.history()).toEqual(['[console]: <乙>', '回2']);
  });

  it('等的期间会话被删了：指令不执行，也不回话', async () => {
    const s = await boot();
    const held = s.model.hold(1);
    const first = s.say('<甲>');
    await held.entered;
    const command = s.say('/probe');
    await tick();
    s.retire();
    held.release();
    await Promise.all([first, command]);
    expect(s.order).toEqual(['开 <甲>', '结 <甲>']);
    expect(s.replies()).toEqual([]);
  });
});
