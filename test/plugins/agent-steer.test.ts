import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService, type TokenUsageEvent, type TurnInput } from '../../packages/api-agent/src/index.js';
import { authority, type UserIdentity } from '../../packages/api-authority/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { flowControl } from '../../packages/api-flow-control/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatModelRequest, ChatResponse } from '../../packages/api-llm/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { type SessionManagerService, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import { SessionQueues } from '../../packages/plugin-agent/src/session-queue.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import flowControlPlugin from '../../packages/plugin-flow-control/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import toolSearch from '../../packages/plugin-tool-search/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import {
  type IncomingMessage,
  type Message,
  type OutgoingMessage,
  type TurnRecord,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { command, hanging, withCommands } from '../fixtures/clearing.js';
import { idleGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { sessionInfoOf } from '../fixtures/rooms.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { callTool, StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 通道层：默认的进来方式下新消息从不打断在跑的一轮（另两种进来方式在文件末尾）。每个会话同一时刻最多一轮；真人消息插进由真人消息开、还收输入的一轮（每次调用模型之前，
// 贡献组装与 agent:llm:before 之后、调用之前），插不进的排队；一轮结束后队首是真人消息时，队里的真人消息一起开下一轮，
// 后面说明是上一轮进行期间到的；带来源的注入各自成一轮；一轮的工具调用按此刻已进了这一轮的各条输入拼这一轮的人，几个人的话同在时
// 是这几个人的名单。逐条处理是一轮的第一步（见「逐条处理是这一轮的第一步」那一组）。
// 输入在进入一轮时归档。能停下一轮的只有停止与设成打断时新来的话（都只停在跑的一轮）、
// 连同排队项的停止（禁言、停机、会话删除、清消息历史），放掉的输入在那一轮收尾时归档（会话删除与清消息历史不归档，也不等
// 还在逐条处理的；停机时同样归档）；/clear
// 经 agent 先停下并按住会话再跑整条清理，清的期间到的输入清完再处理，不看各家清理中间件在链上排在 agent 之前还是之后；停在等着
// 别处的工具（subagent_wait、workflow_run）里的一轮随中止不再等。读历史时夹进工具调用组的别的消息挪到组后，结果没找齐的组与
// 不在任何组里的结果不发给模型。
// 模型是能阻塞某一次调用的替身（step-llm），工具是探针；会话管理是按 id 现造记录的替身（onebot 的房间带出生平台与聊天窗口）；
// 要挂住某次写入的用例在内存后端外面包一层（test/fixtures/wrap-memory.ts）；看工具调用按谁算的用例装真的权限插件。
// ════════════════════════════════════════════════════════════

const PROBE = 'zz_steer_probe';
const QUEUED_NOTE = '上面最后几条是你上一轮进行期间到的';
const JOINED_NOTE = '上面最后几条是你这一轮进行期间到的。';
const PNG = 'data:image/png;base64,iVBORw0KGgo=';
/** 没有停下的人时停下标记的那一句 */
const STOPPED_NOTE = '就被停下了';

const WEBUI = { sessionId: 'zz-steer-webui', platform: 'webui', userId: 'console' };
const GROUP_ID = 'onebot:10000:group:20001';
const GROUP = { sessionId: GROUP_ID, platform: 'onebot', userId: '30001', sessionType: 'group', groupId: '20001' };

type Where = Pick<IncomingMessage, 'sessionId' | 'platform' | 'userId' | 'sessionType' | 'groupId'>;

const text = (m: Message) => (typeof m.content === 'string' ? m.content : '');
/** 用例里每条输入的正文是一个尖括号记号，取出它（前面是时间与发送者标注） */
const token = (s: string) => s.match(/<[^<>\s]+>/)?.[0] ?? s;
/**
 * 历史与请求里的一条：输入取记号，工具调用组写 call / result，没有落库回复的一轮的回合记录写结局，停下标记写「停下标记」，回复与
 * 说明取正文
 */
const shape = (m: Message) =>
  m.role === 'user' || m.role === 'notice'
    ? token(text(m))
    : m.role === 'tool'
      ? 'result'
      : m.toolCalls?.length
        ? 'call'
        : m.kind === WellKnownKinds.EventMarker && m.metadata?.[WellKnownMetadataKeys.TurnRecord]
          ? `结局 ${(m.metadata[WellKnownMetadataKeys.TurnRecord] as TurnRecord).outcome}`
          : m.kind === WellKnownKinds.TurnStopped
            ? '停下标记'
            : text(m);
const label = (inputs: readonly TurnInput[]) => inputs.map(i => i.message.content).join('+');
/** 让排着的微任务与 I/O 回调执行完毕：逐条处理之后的入队在这之前落定 */
const settle = () => new Promise(resolve => setImmediate(resolve));

const apps: App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
});

interface Turn {
  turnId: string;
  inputs: readonly TurnInput[];
  outcome?: string;
}

async function boot(
  opts: {
    decide?: (request: ChatModelRequest, n: number) => ChatResponse;
    /** 会话管理的替身：会话记录按 id 现造，代号由 deleteSession 换；不给时换成空会话表的替身 */
    sessions?: boolean;
    /** 装在 agent 之后的插件 */
    after?: (app: App) => Promise<void>;
    /** 各会话启用的工具分组（不在分组里的探针总能用） */
    toolGroups?: string[];
    /** 装上权限插件（它读宿主配置，应用按宿主的装配建），这几个身份登记这些等级 */
    levels?: ReadonlyArray<readonly [UserIdentity, number]>;
    /** agent 的「新消息进来的方式」：不给即默认（处理时追加） */
    whileBusy?: 'queue' | 'interrupt';
    /** 各会话本会话层的设置：会话 id → 这一层的值 */
    values?: Record<string, Record<string, unknown>>;
  } = {},
) {
  const app = opts.levels ? hostedApp().app : new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const model = new StepModel(opts.decide ?? ((_request, n) => ({ content: `回${n}` })));
  const host = app.bind({ provide, events, hooks, contributions, agent: agentService, memory, tools, services });
  const generations = new Map<string, number>();
  const clearedAt = new Map<string, number>();
  if (opts.sessions) {
    host.provide.use(sessionManager, {
      getSession: (id: string) => ({ ...sessionInfoOf(id), historyClearedAt: clearedAt.get(id) }),
      recordInbound: async () => true,
      generationOf: (id: string) => generations.get(id) ?? 0,
      isRetired: () => false,
      betweenClears: (_id: string, step: Promise<unknown> | (() => Promise<unknown>)) =>
        typeof step === 'function' ? step() : step,
      isClearing: () => false,
    } as unknown as SessionManagerService);
  } else {
    host.provide.use(sessionManager, sessionTableManager([]));
  }
  await app.plugins.register(stepModelPlugin(model));
  await app.plugins.register(sessionValuesPlugin(opts.values ?? {}));
  await app.plugins.register(toolsPlugin, { enabledToolGroups: opts.toolGroups ?? ['other'] });
  if (opts.levels) {
    host.provide.use(storage, memoryStorage(new Map()));
    await app.plugins.register(authorityPlugin);
  }
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(agentPlugin, {
    systemPrompt: 'test',
    ...(opts.whileBusy && { whileBusy: opts.whileBusy }),
  });
  await opts.after?.(app);
  await pluginsSettled(app);
  for (const name of [toolsPlugin.name, agentPlugin.name, ...(opts.levels ? [authorityPlugin.name] : [])]) {
    expect(app.plugins.getPlugin(name)?.state, `${name} 未激活`).toBe('active');
  }
  for (const [who, level] of opts.levels ?? [])
    (app.bind({ authority }).authority.use as AuthorityManager).setUserLevel(who, level);

  const turns: Turn[] = [];
  /** 各轮开始与结束的先后 */
  const order: string[] = [];
  host.hooks.use.middleware('agent:turn:before', async (data, next) => {
    turns.push({ turnId: data.turnId, inputs: data.inputs });
    order.push(`开 ${label(data.inputs)}`);
    await next();
  });
  host.hooks.use.middleware('agent:turn:after', async (data, next) => {
    const turn = turns.find(t => t.turnId === data.turnId);
    if (turn) turn.outcome = data.outcome;
    order.push(`结 ${label(data.inputs)}`);
    await next();
  });
  const outbound: OutgoingMessage[] = [];
  host.events.use.on('outbound:message', message => void outbound.push(message));
  /** 各会话此刻排着与待插入的输入 */
  const waiting = new Map<string, readonly IncomingMessage[]>();
  host.events.use.on('agent:queue', state => void waiting.set(state.sessionId, state.waiting));
  const agent = host.agent.use;
  return {
    app,
    host,
    model,
    agent,
    turns,
    order,
    outbound,
    /** 各轮的输入与结局 */
    outcomes: () => turns.map(t => [label(t.inputs), t.outcome]),
    /** 等到这个会话有 count 条排着或待插入的输入（逐条处理慢的输入用它等入队） */
    untilWaiting: (sessionId: string, count: number) =>
      vi.waitFor(() => expect(waiting.get(sessionId)?.length).toBe(count)),
    /** 登记探针工具 */
    tool(handler: (ctx: ToolCallContext) => Promise<string>) {
      host.tools.use.register({
        definition: {
          type: 'function',
          function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
        },
        handler: (_args, ctx) => handler(ctx),
        policy: { level: 0, confirm: false },
      });
    },
    say: (where: Where, content: string, extra: Partial<IncomingMessage> = {}) =>
      agent.handleMessage({ content, ...where, ...extra }),
    /** 这个会话的宿主通知（带来源的注入） */
    notice: (sessionId: string, content: string, id = '1', extra: Partial<IncomingMessage> = {}) =>
      agent.handleMessage({
        content,
        sessionId,
        platform: 'webui',
        source: `bg:${id}`,
        hostNotice: { kind: 'background', id },
        ...extra,
      }),
    /** 会话管理的替身删会话（不经 clearing）：开始删除时换这个会话的代号，叫停会话名下的事、等它们停完，再发 session:deleted */
    async deleteSession(sessionId: string) {
      generations.set(sessionId, (generations.get(sessionId) ?? 0) + 1);
      await Promise.all(host.contributions.use.collect('session:holdings').map(({ spec }) => spec.stop([sessionId])));
      await host.events.use.emit('session:deleted', sessionId);
    },
    /** 清消息历史，清成了：会话管理的替身记下时刻，历史本身不动，看得出这一次之前写了什么 */
    clear: (sessionIds?: readonly string[]) =>
      agent.clearing(sessionIds, async () => {
        for (const id of sessionIds ?? [WEBUI.sessionId]) clearedAt.set(id, Date.now());
      }),
    history: (sessionId: string) => host.memory.use.getHistory(sessionId, 100),
  };
}

type Booted = Awaited<ReturnType<typeof boot>>;

/** 换上包着内存后端的存储：onSave 在每次写入之前跑（可以阻塞它） */
function tapMemory(s: Booted, onSave: (message: Message) => Promise<void>) {
  const inner = s.host.services.use.get(memory) as MemoryService;
  const saveMessage = async (sessionId: string, message: Message) => {
    await onSave(message);
    return inner.saveMessage(sessionId, message);
  };
  s.host.provide.use(memory, wrapMemory(inner, { saveMessage }), { priority: 1000 });
}

/**
 * 正文是 content 的输入在逐条处理里等着（如等附件识别）：到了那一步时落定 reached，release 放它往下走；给了 description 时
 * 放行之后写进这条的附件描述（处理的结果，归档正文里带上它）
 */
function slowInput(s: Booted, content: string, description?: string) {
  const reached = deferred();
  const gate = deferred();
  s.host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
    if (message.content === content) {
      reached.resolve();
      await gate.promise;
      if (description) message._attachmentDescriptions = [description];
    }
    await next();
  });
  return { reached: reached.promise, release: () => gate.resolve() };
}

/** 正文是 content 的输入在逐条处理里等着，放行之后被丢掉（中间件不往下走）或处理出错 */
function failingInput(s: Booted, content: string, end: 'drop' | 'throw') {
  const reached = deferred();
  const gate = deferred();
  s.host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
    if (message.content !== content) return next();
    reached.resolve();
    await gate.promise;
    if (end === 'throw') throw new Error('<识别出错>');
  });
  return { reached: reached.promise, release: () => gate.resolve() };
}

/** 这个会话每次报出的等候集合（各条取正文），与上一次相同的不记：看集合怎么变，不看报了几次 */
function waitsOf(s: Booted, sessionId: string) {
  const waits: string[][] = [];
  s.host.events.use.on('agent:queue', ({ sessionId: id, waiting }) => {
    const contents = waiting.map(message => message.content);
    if (id === sessionId && contents.join('\n') !== waits.at(-1)?.join('\n')) waits.push(contents);
  });
  return waits;
}

/** 正文含 content 的那条写进聊天记录时挂住：开始写时落定 entered，release 放它写 */
function holdWrite(s: Booted, content: string) {
  const entered = deferred();
  const gate = deferred();
  tapMemory(s, async message => {
    if (!text(message).includes(content)) return;
    entered.resolve();
    await gate.promise;
  });
  return { entered: entered.promise, release: () => gate.resolve() };
}

/**
 * 一轮在跑时先发图（识别慢）、再说一句，那一轮答完之后两条一起开下一轮：停在下一轮已经开出、图还在处理时，交出放行图的处理与
 * 三条的 handleMessage
 */
async function gathering(s: Booted) {
  const slow = slowInput(s, '<图>');
  const held = s.model.hold(1);
  const a = s.say(WEBUI, '<甲>');
  await held.entered;
  const image = s.say(WEBUI, '<图>');
  await slow.reached;
  const words = s.say(WEBUI, '<文>');
  await s.untilWaiting(WEBUI.sessionId, 1);
  held.release();
  await vi.waitFor(() => expect(s.turns).toHaveLength(2));
  await settle();
  return { release: slow.release, handled: Promise.all([a, image, words]) };
}

/** 不归档的停止：清消息历史与删会话 */
const discards = [
  ['清这个会话的消息历史', (s: Booted) => s.clear([WEBUI.sessionId])],
  ['清全部会话的消息历史', (s: Booted) => s.clear()],
  ['删会话（不经清消息历史）', (s: Booted) => s.deleteSession(WEBUI.sessionId)],
] as const;

/** handleMessage 的结局：返回了为 ok，抛错时是错误消息 */
const outcomeOf = (handled: Promise<unknown>) =>
  handled.then(
    () => 'ok',
    (error: Error) => error.message,
  );

/** 停在工具里的探针：第 n 次调用进来时落定 entered，放行之后回 result */
function heldTool(result = '<工具结果>') {
  const entered = deferred();
  const release = deferred();
  const contexts: ToolCallContext[] = [];
  return {
    entered: entered.promise,
    release: () => release.resolve(),
    contexts,
    handler: async (ctx: ToolCallContext) => {
      contexts.push(ctx);
      if (contexts.length === 1) {
        entered.resolve();
        await release.promise;
      }
      return result;
    },
  };
}

describe.each([
  ['WebUI 会话', WEBUI, false],
  ['onebot 群会话', GROUP, true],
] as const)('会话一视同仁：%s', (_kind, where, sessions) => {
  it('不打断：唯一一次模型调用期间先后到的 B、C 排着，这一轮照常回；之后合成一轮、各一条，后面说明是上一轮进行期间到的', async () => {
    const s = await boot({ sessions });
    const held = s.model.hold(1);
    const a = s.say(where, '<甲>');
    await held.entered;
    const b = s.say(where, '<乙>');
    const c = s.say(where, '<丙>');
    await settle();
    held.release();
    await Promise.all([a, b, c]);

    expect(s.outcomes()).toEqual([
      ['<甲>', 'replied'],
      ['<乙>+<丙>', 'replied'],
    ]);
    expect(s.outbound.map(m => m.content)).toEqual(['回1', '回2']);
    const second = s.model.requests[1].messages;
    const note = second.findIndex(m => m.role === 'system' && text(m).includes(QUEUED_NOTE));
    expect(note, '由排着的真人消息开的一轮写明它们是上一轮进行期间到的').toBeGreaterThan(0);
    expect(second.slice(0, note).slice(-2).map(shape)).toEqual(['<乙>', '<丙>']);
    expect(second.slice(note + 1).filter(m => m.role !== 'system')).toEqual([]);
    expect((await s.history(where.sessionId)).map(shape)).toEqual(['<甲>', '回1', '<乙>', '<丙>', '回2']);
  });

  it('叠加，第一次调用之前：A 卡在贡献构建里时到的 B（带图）插进第一次调用，图经 media 规范化过，整轮一条回复', async () => {
    const entered = deferred();
    const build = deferred();
    const s = await boot({
      sessions,
      after: async app => {
        const root = app.bind({ provide });
        root.provide.use(processService, {} as never);
        root.provide.use(storage, {} as never);
        await registerNetwork(app);
        await app.plugins.register(mediaPlugin, { vision: { delivery: 'describe', recognizeOnArrival: false } });
        await app.plugins.register(
          definePlugin({
            name: 'zz-slow-contribution',
            uses: { contributions },
            apply: ({ contributions }) => {
              contributions.use.contribute('agent:prompt', {
                id: 'slow',
                anchor: 'turn-context',
                build: async () => {
                  entered.resolve();
                  await build.promise;
                  return null;
                },
              });
            },
          }),
        );
      },
    });
    expect(s.app.plugins.getPlugin(mediaPlugin.name)?.state).toBe('active');
    const a = s.say(where, '<甲>');
    await entered.promise;
    const b = s.say(where, '<乙>', { attachments: [{ kind: 'image', data: PNG }] });
    await s.untilWaiting(where.sessionId, 1);
    build.resolve();
    await Promise.all([a, b]);

    expect(s.model.requests).toHaveLength(1);
    const users = s.model.requests[0].messages.filter(m => m.role === 'user');
    expect(users.map(shape)).toEqual(['<甲>', '<乙>']);
    expect(users[1].images, '插进来之后重跑的 agent:llm:before 里经 media 规范化（describe 交付清空）').toEqual([]);
    expect(s.outcomes()).toEqual([['<甲>+<乙>', 'replied']]);
    expect(s.outbound.map(m => m.content)).toEqual(['回1']);
  });

  it('叠加，工具之后：A 卡在工具里时 A 再发的一条（带文件）插在工具结果之后，过了逐条处理；历史里排在工具调用组之后，组完整', async () => {
    const s = await boot({ sessions, decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }) });
    const tool = heldTool();
    s.tool(tool.handler);
    // 逐条输入的两个消费方：按正文记录的中间件（关系分用的就是这个钩子），与读文件的中间件（写进附件描述）
    const seen: string[] = [];
    s.host.hooks.use.middleware('agent:input:before', async (data, next) => {
      seen.push(token(data.message.content));
      await next();
    });
    s.host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
      const file = message.attachments?.find(att => att.kind === 'file');
      if (file) message._attachmentDescriptions = [`[文件: ${file.name}]\n<文件正文>`];
      await next();
    });

    const a = s.say(where, '<甲>');
    await tool.entered;
    const b = s.say(where, '<乙>', { attachments: [{ kind: 'file', data: 'data:/files/x.txt', name: 'x.txt' }] });
    await settle();
    tool.release();
    await Promise.all([a, b]);

    expect(s.outcomes()).toEqual([['<甲>+<乙>', 'replied']]);
    expect(seen).toEqual(['<甲>', '<乙>']);
    const second = s.model.requests[1].messages;
    const result = second.findIndex(m => m.role === 'tool');
    const joined = second.findIndex(m => m.role === 'user' && text(m).includes('<乙>'));
    expect(joined, '插进来的排在工具结果之后').toBeGreaterThan(result);
    expect(text(second[joined])).toContain('<文件正文>');
    expect((await s.history(where.sessionId)).map(shape)).toEqual(['<甲>', 'call', 'result', '<乙>', '回2']);
  });
});

describe('插入与排队', () => {
  it('历史里夹在工具调用组的调用与结果之间的消息（组写入期间别的写入插了进来）：交给模型时挪到组后，组完整', async () => {
    const s = await boot();
    const call = { id: 'call-1', type: 'function' as const, function: { name: PROBE, arguments: '{}' } };
    const stored: Message[] = [
      { role: 'user', content: '<甲>', timestamp: 1 },
      { role: 'assistant', content: null, toolCalls: [call], timestamp: 2 },
      { role: 'user', content: '<乙>', timestamp: 3 },
      { role: 'tool', content: '<工具结果>', toolCallId: 'call-1', timestamp: 4 },
      { role: 'assistant', content: '回2', timestamp: 5 },
    ];
    for (const message of stored) await s.host.memory.use.saveMessage(WEBUI.sessionId, message);
    await s.say(WEBUI, '<丙>');

    expect(s.model.requests[0].messages.filter(m => m.role !== 'system').map(shape)).toEqual([
      '<甲>',
      'call',
      'result',
      '<乙>',
      '回2',
      '<丙>',
    ]);
  });

  it('读历史：结果没找齐的工具调用组照发，没找到的那次补一条结果；不在任何组里的结果不发给模型', async () => {
    const s = await boot();
    const call = (id: string) => ({ id, type: 'function' as const, function: { name: PROBE, arguments: '{}' } });
    const stored: Message[] = [
      { role: 'user', content: '<甲>', timestamp: 1 },
      { role: 'assistant', content: null, toolCalls: [call('call-1'), call('call-2')], timestamp: 2 },
      { role: 'tool', content: '<找到的结果>', toolCallId: 'call-1', timestamp: 3 },
      { role: 'tool', content: '<组外的结果>', toolCallId: 'call-gone', timestamp: 4 },
      { role: 'assistant', content: '<答>', timestamp: 5 },
    ];
    for (const message of stored) await s.host.memory.use.saveMessage(WEBUI.sessionId, message);
    await s.say(WEBUI, '<乙>');

    const sent = s.model.requests[0].messages.filter(m => m.role !== 'system');
    expect(sent.map(shape)).toEqual(['<甲>', 'call', 'result', 'result', '<答>', '<乙>']);
    expect(sent.filter(m => m.role === 'tool').map(m => m.toolCallId)).toEqual(['call-1', 'call-2']);
  });

  it('时间标注取归档时刻：归档之后过了一分钟才组装，标注与「对谁说的」里都写归档那一分钟，下一轮历史里同一条的标注不变', async () => {
    const s = await boot({ sessions: true });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 9, 24, 10, 0, 30) });
    let archived = false;
    tapMemory(s, async message => {
      // 这一轮的输入带着归档时刻写下，之后的组装在下一分钟
      if (archived || message.role !== 'user') return;
      archived = true;
      vi.setSystemTime(Date.now() + 61_000);
    });
    await s.say(GROUP, '<甲>');
    await s.say(GROUP, '<乙>');
    vi.useRealTimers();

    const [first, second] = s.model.requests.map(request => request.messages.filter(m => m.role === 'user'));
    expect(text(first[0])).toContain('(10/24 10:00) ');
    const aims = s.model.requests[0].messages.find(m => m.metadata?.injector === 'aim-guidance');
    expect(text(aims!)).toContain('\n- (10/24 10:00) 30001：');
    expect(text(second[0]), '之后进历史时是同一个标注').toBe(text(first[0]));
  });

  it('注入各自成一轮：真人回合在跑时到的定时任务、宿主通知、工作流节点各自在它之后单独一轮；注入回合在跑时到的真人消息排在它之后', async () => {
    const s = await boot();
    const first = s.model.hold(1);
    const second = s.model.hold(2);
    const { sessionId } = WEBUI;
    const a = s.say(WEBUI, '<甲>');
    await first.entered;
    const injected = [
      s.agent.handleMessage({ content: '<定时>', sessionId, platform: 'webui', source: 'scheduler' }),
      s.notice(sessionId, '<通知一>', '1'),
      s.agent.handleMessage({
        content: '<工作流>',
        sessionId,
        platform: 'workflow',
        source: 'workflow:zz:a',
        triggerType: 'proactive',
      }),
      s.notice(sessionId, '<通知二>', '2'),
    ];
    await settle();
    first.release();
    await second.entered;
    const human = s.say(WEBUI, '<乙>');
    await settle();
    second.release();
    await Promise.all([a, ...injected, human]);

    expect(s.order).toEqual(
      ['<甲>', '<定时>', '<通知一>', '<工作流>', '<通知二>', '<乙>'].flatMap(input => [`开 ${input}`, `结 ${input}`]),
    );
  });

  it('排着的注入不进先开的一轮：队里依次是真人 B、宿主通知 X 时，B 那一轮的请求里没有 X；之后的历史里 X 排在 B 那一轮的回复之后', async () => {
    const s = await boot();
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const b = s.say(WEBUI, '<乙>');
    const x = s.notice(WEBUI.sessionId, '<通知>');
    await settle();
    held.release();
    await Promise.all([a, b, x]);

    expect(s.model.requests[1].messages.some(m => text(m).includes('<通知>'))).toBe(false);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', '回1', '<乙>', '回2', '<通知>', '回3']);
  });

  it('排着的几个人的话一起开下一轮：按到达先后，后面写明是上一轮进行期间到的', async () => {
    const s = await boot();
    const held = s.model.hold(1);
    const where = { sessionId: 'zz-steer-room', platform: 'test' };
    const opener = s.say({ ...where, userId: 'u3' }, '<丙>');
    await held.entered;
    const later = [
      s.say({ ...where, userId: 'u1' }, '<甲一>'),
      s.say({ ...where, userId: 'u2' }, '<乙一>'),
      s.say({ ...where, userId: 'u1' }, '<甲二>'),
    ];
    await settle();
    held.release();
    await Promise.all([opener, ...later]);

    expect(s.outcomes()).toEqual([
      ['<丙>', 'replied'],
      ['<甲一>+<乙一>+<甲二>', 'replied'],
    ]);
    const second = s.model.requests[1].messages;
    const note = second.findIndex(m => m.role === 'system' && text(m).includes(QUEUED_NOTE));
    expect(note).toBeGreaterThan(0);
    expect(second.slice(0, note).slice(-3).map(shape)).toEqual(['<甲一>', '<乙一>', '<甲二>']);
    expect(note).toBe(second.length - 1);
  });

  it('这一轮的工具调用按谁算：乙的话叠进来之前的调用按甲，之后的是甲、乙两人的名单；叠进来不另开一轮', async () => {
    const u1 = { platform: 'test', userId: 'u1' };
    const u2 = { platform: 'test', userId: 'u2' };
    const s = await boot({
      decide: (_r, n) => (n <= 2 ? callTool(PROBE) : { content: `回${n}` }),
      levels: [
        [u1, 2],
        [u2, 1],
      ],
    });
    const tool = heldTool();
    s.tool(tool.handler);
    const where = { sessionId: 'zz-steer-room', platform: 'test' };
    const a = s.say({ ...where, ...u1 }, '<甲>');
    await tool.entered;
    const b = s.say({ ...where, ...u2 }, '<乙>');
    await settle();
    tool.release();
    await Promise.all([a, b]);

    expect(s.outcomes()).toEqual([['<甲>+<乙>', 'replied']]);
    expect(s.outbound).toHaveLength(1);
    expect(tool.contexts.map(ctx => ctx.people)).toEqual([[u1], [u1, u2]]);
  });

  it('中间件替换消息数组后，插话在本轮后续每次工具调用后都出现一次', async () => {
    const s = await boot({ decide: (_, n) => (n < 3 ? callTool(PROBE, {}, `id${n}`) : { content: '答' }) });
    s.tool(async () => '结果');
    s.host.hooks.use.middleware('agent:llm:before', async (data, next) => {
      data.messages = [...data.messages];
      await next();
    });
    const gate = s.model.hold(1);
    const first = s.say(WEBUI, '<甲>');
    await gate.entered;
    const joined = s.say(WEBUI, '<乙>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    gate.release();
    await Promise.all([first, joined]);
    expect(
      s.model.requests.map(r => r.messages.filter(m => m.role === 'user' && m.content?.includes('<乙>')).length),
    ).toEqual([0, 1, 1]);
  });

  it('插话触发工具重新筛选时，模型仍能用调度工具', async () => {
    const s = await boot({
      after: async app => {
        await app.plugins.register(toolSearch, { stableDispatch: true, maxDirectTools: 0 });
      },
    });
    s.tool(async () => '结果');
    await s.say(WEBUI, '对照');
    await Promise.all([s.say(WEBUI, '<甲>'), s.say(WEBUI, '<乙>')]);
    const sent = s.model.requests.map(r => r.tools?.map(t => t.function.name));
    expect(sent[0]).toContain('dispatch_tool');
    expect(sent).toEqual([sent[0], sent[0]]);
  });

  it('中间件原地筛选工具时，插话和工具返回后都从完整列表开始', async () => {
    const s = await boot({ decide: (_, n) => (n === 1 ? callTool(PROBE) : { content: '答' }) });
    s.tool(async () => '结果');
    const available: boolean[] = [];
    s.host.hooks.use.middleware('agent:llm:before', async (data, next) => {
      available.push(data.tools.some(tool => tool.function.name === PROBE));
      data.tools.length = 0;
      await next();
    });
    await Promise.all([s.say(WEBUI, '<甲>'), s.say(WEBUI, '<乙>')]);
    expect(available).toEqual([true, true, true]);
  });

  it('historyMessages 按追加计入插进来的输入', async () => {
    const s = await boot({ decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }) });
    const tool = heldTool();
    s.tool(tool.handler);
    const usages: TokenUsageEvent[] = [];
    s.host.events.use.on('token:usage', usage => void usages.push(usage));
    const a = s.say(WEBUI, '<甲>');
    await tool.entered;
    const b = s.say(WEBUI, '<乙>');
    await settle();
    tool.release();
    await Promise.all([a, b]);

    expect(usages).toHaveLength(2);
    expect(usages[1].historyMessages, '工具调用组两条，加插进来的一条').toBe(usages[0].historyMessages + 3);
  });

  it('agent:queue：输入排队、待插入时发，进了一轮时再发，列表按入队先后', async () => {
    const s = await boot();
    const waits: string[][] = [];
    s.host.events.use.on('agent:queue', ({ sessionId, waiting }) => {
      if (sessionId === WEBUI.sessionId) waits.push(waiting.map(message => message.content));
    });
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const b = s.say(WEBUI, '<乙>');
    await settle();
    const x = s.notice(WEBUI.sessionId, '<通知>');
    await settle();
    held.release();
    await Promise.all([a, b, x]);

    expect(waits).toEqual([['<乙>'], ['<乙>', '<通知>'], ['<通知>'], []]);
  });

  it('agent:queue 只报已过逐条处理的：还在处理的不在列表里，处理完时再报，列表按交给通道的先后', async () => {
    const s = await boot();
    const waits: string[][] = [];
    s.host.events.use.on('agent:queue', ({ sessionId, waiting }) => {
      if (sessionId === WEBUI.sessionId) waits.push(waiting.map(message => message.content));
    });
    const slow = slowInput(s, '<图>');
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    const words = s.say(WEBUI, '<文>');
    await settle();
    expect(waits).toEqual([['<文>']]);
    slow.release();
    await vi.waitFor(() => expect(waits.at(-1)).toEqual(['<图>', '<文>']));
    held.release();
    await Promise.all([a, image, words]);
    expect(waits, '两条一起开下一轮，各自写进聊天记录才移走').toEqual([['<文>'], ['<图>', '<文>'], ['<文>'], []]);
  });

  it('agent:queue：开轮的一批里处理完的，在同批还有没处理完的期间仍在列表里；开轮时还没处理完的那条处理完也不报进去', async () => {
    const s = await boot();
    const waits = waitsOf(s, WEBUI.sessionId);
    const { release, handled } = await gathering(s);
    expect(waits, '图还在处理：话仍在列表里').toEqual([['<文>']]);
    release();
    await handled;
    expect(waits).toEqual([['<文>'], []]);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', '回1', '<图>', '<文>', '回2']);
  });

  it('agent:queue：开轮的一批还有没处理完的时这一轮被拦下，处理完的当场移走', async () => {
    const s = await boot();
    const gate = deferred();
    s.host.hooks.use.middleware('agent:turn:before', async (data, next) => {
      if (data.inputs.some(input => input.message.content === '<图>')) await gate.promise;
      else await next();
    });
    const waits = waitsOf(s, WEBUI.sessionId);
    const { release, handled } = await gathering(s);
    expect(waits).toEqual([['<文>']]);
    gate.resolve();
    await vi.waitFor(() => expect(waits).toEqual([['<文>'], []]));
    release();
    await handled;
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', '回1']);
  });

  it('agent:queue：不归档的停止当场把开轮这一批移出列表，不等这一轮落定（agent:turn:before 还没放行时）', async () => {
    const s = await boot();
    const gate = deferred();
    const gated = deferred();
    s.host.hooks.use.middleware('agent:turn:before', async (data, next) => {
      if (data.inputs.some(input => input.message.content === '<图>')) {
        gated.resolve();
        await gate.promise;
      }
      await next();
    });
    const waits = waitsOf(s, WEBUI.sessionId);
    const { release, handled } = await gathering(s);
    await gated.promise;
    expect(waits).toEqual([['<文>']]);
    const stopping = s.agent.clearing([WEBUI.sessionId], async () => {});
    await settle();
    expect(waits.at(-1)).toEqual([]);
    gate.resolve();
    release();
    await Promise.all([handled, stopping]);
  });

  it('agent:queue：被拦下的一轮落定时已有下一批排着，拦下的那几条当场移走，下一批列到它们记进聊天记录', async () => {
    const s = await boot({ whileBusy: 'queue' });
    const gate = deferred();
    const gated = deferred();
    const noticeTurn = deferred();
    const noticeGate = deferred();
    s.host.hooks.use.middleware('agent:turn:before', async (data, next) => {
      if (data.inputs.some(input => input.message.content === '<乙>')) {
        gated.resolve();
        // 拦下：不放行
        await gate.promise;
        return;
      }
      if (data.inputs.some(input => input.message.content === '<通知>')) {
        noticeTurn.resolve();
        await noticeGate.promise;
      }
      await next();
    });
    const waits = waitsOf(s, WEBUI.sessionId);
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const b = s.say(WEBUI, '<乙>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    held.release();
    await gated.promise;
    const x = s.notice(WEBUI.sessionId, '<通知>');
    await s.untilWaiting(WEBUI.sessionId, 2);
    gate.resolve();
    await noticeTurn.promise;
    await settle();
    expect(waits.at(-1)).toEqual(['<通知>']);
    noticeGate.resolve();
    await Promise.all([a, b, x]);
  });

  it.each(discards)('agent:queue：开轮的一批还有没处理完的时%s，这一批作废，处理完的当场移走', async (_name, stop) => {
    const s = await boot();
    const waits = waitsOf(s, WEBUI.sessionId);
    const { release, handled } = await gathering(s);
    expect(waits).toEqual([['<文>']]);
    await stop(s);
    expect(waits).toEqual([['<文>'], []]);
    release();
    await handled;
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', '回1']);
  });

  it.each([
    ['停止键', (s: Booted) => s.agent.abort(WEBUI.sessionId, { turnId: s.turns[1].turnId })],
    ['连同排队项停下（禁言、全部停止）', (s: Booted) => s.agent.abort(WEBUI.sessionId, { queued: true })],
  ] as const)('agent:queue：开轮的一批还有没处理完的时%s，处理完的仍在列表里，照常归档，记进聊天记录才移走', async (_name, stop) => {
    const s = await boot();
    const waits = waitsOf(s, WEBUI.sessionId);
    const { release, handled } = await gathering(s);
    expect(stop(s)).toBe(true);
    await settle();
    expect(waits).toEqual([['<文>']]);
    release();
    await handled;
    expect(waits).toEqual([['<文>'], []]);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual([
      '<甲>',
      '回1',
      '<图>',
      '<文>',
      '停下标记',
      '结局 aborted',
    ]);
  });

  it('agent:queue：列进去的一直列到它记进聊天记录：同批前面那条正在写进聊天记录时，后面那条仍在列表里', async () => {
    const s = await boot();
    const waits = waitsOf(s, WEBUI.sessionId);
    const write = holdWrite(s, '<图>');
    const { release, handled } = await gathering(s);
    release();
    await write.entered;
    await settle();
    expect(waits.at(-1), '图正在写：话还没写进聊天记录').toEqual(['<文>']);
    write.release();
    await handled;
    expect(waits).toEqual([['<文>'], []]);
  });

  it('agent:queue：由排着的输入开的一轮，开轮时这一批都已处理完：agent:turn:before 放行之前与逐条写进聊天记录期间都在列表里', async () => {
    const s = await boot({ whileBusy: 'queue' });
    const waits = waitsOf(s, WEBUI.sessionId);
    const gate = deferred();
    const gated = deferred();
    s.host.hooks.use.middleware('agent:turn:before', async (data, next) => {
      if (data.inputs.some(input => input.message.content === '<乙>')) {
        gated.resolve();
        await gate.promise;
      }
      await next();
    });
    const write = holdWrite(s, '<乙>');
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const b = s.say(WEBUI, '<乙>');
    const c = s.say(WEBUI, '<丙>');
    await s.untilWaiting(WEBUI.sessionId, 2);
    held.release();
    await gated.promise;
    await settle();
    expect(waits.at(-1), '中间件还没放行').toEqual(['<乙>', '<丙>']);
    gate.resolve();
    await write.entered;
    await settle();
    expect(waits.at(-1), '乙正在写').toEqual(['<乙>', '<丙>']);
    write.release();
    await Promise.all([a, b, c]);
    expect(waits).toEqual([['<乙>'], ['<乙>', '<丙>'], ['<丙>'], []]);
  });

  it('agent:queue：待插入的被取进这一轮之后，写进聊天记录才从列表移走', async () => {
    const s = await boot({ decide: (_request, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }) });
    const tool = heldTool();
    s.tool(tool.handler);
    const waits = waitsOf(s, WEBUI.sessionId);
    const write = holdWrite(s, '<乙>');
    const a = s.say(WEBUI, '<甲>');
    await tool.entered;
    const b = s.say(WEBUI, '<乙>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    tool.release();
    await write.entered;
    await settle();
    expect(waits.at(-1), '乙正在写').toEqual(['<乙>']);
    write.release();
    await Promise.all([a, b]);
    expect(waits).toEqual([['<乙>'], []]);
  });

  it('agent:queue：插进来的话记进聊天记录就从列表移走，不等这一轮结束', async () => {
    const s = await boot({ decide: (_request, n) => (n <= 2 ? callTool(PROBE) : { content: `回${n}` }) });
    const tool = heldTool();
    s.tool(tool.handler);
    const waits = waitsOf(s, WEBUI.sessionId);
    const a = s.say(WEBUI, '<甲>');
    await tool.entered;
    const b = s.say(WEBUI, '<乙>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    // 乙插进去、记进聊天记录之后，这一轮停在第二次工具调用里
    const second = deferred();
    let calls = 0;
    s.host.hooks.use.middleware('agent:tool:before', async (_data, next) => {
      calls++;
      if (calls === 1) await second.promise;
      await next();
    });
    tool.release();
    await vi.waitFor(() => expect(calls).toBe(1));
    await settle();
    expect(waits.at(-1)).toEqual([]);
    second.resolve();
    await Promise.all([a, b]);
  });

  it.each(discards)('不归档的停止：放掉的、处理完还没归档的，收尾归档期间%s时作废', async (_name, stop) => {
    const s = await boot({ sessions: true });
    const write = holdWrite(s, '<乙>');
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const b = s.say(WEBUI, '<乙>');
    const c = s.say(WEBUI, '<丙>');
    await s.untilWaiting(WEBUI.sessionId, 2);
    expect(s.agent.abort(WEBUI.sessionId, { queued: true })).toBe(true);
    await write.entered;
    const stopping = stop(s);
    await settle();
    write.release();
    await Promise.all([a, b, c, stopping]);
    expect((await s.history(WEBUI.sessionId)).map(shape), '乙已经在写，照样写完').toEqual([
      '<甲>',
      '停下标记',
      '结局 aborted',
      '<乙>',
    ]);
  });

  it.each(discards)('插入点取走的这一批逐条归档当中%s：同开轮那一批，取走的照样归档完', async (_name, stop) => {
    const s = await boot({
      sessions: true,
      decide: (_request, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }),
    });
    const tool = heldTool();
    s.tool(tool.handler);
    const write = holdWrite(s, '<乙>');
    const a = s.say(WEBUI, '<甲>');
    await tool.entered;
    const b = s.say(WEBUI, '<乙>');
    const c = s.say(WEBUI, '<丙>');
    await s.untilWaiting(WEBUI.sessionId, 2);
    tool.release();
    await write.entered;
    const stopping = stop(s);
    await settle();
    write.release();
    await Promise.all([a, b, c, stopping]);
    const inputs = (await s.history(WEBUI.sessionId)).map(shape).filter(item => item.startsWith('<'));
    expect(inputs).toEqual(['<甲>', '<乙>', '<丙>']);
  });

  /** 「对谁说的」里的各条：发送者账号与对谁说 */
  const aimsIn = (messages: Message[]) =>
    messages
      .filter(m => m.metadata?.injector === 'aim-guidance')
      .map(m => [...text(m).matchAll(/^- \(.+?\) (\S+)：(.+)$/gm)].map(([, who, aim]) => `${who} ${aim}`));

  it('排着的一起开下一轮时，对谁说的按这一批处理完留下的逐条写：叫了她名字的那条在逐条处理里被丢掉的不列', async () => {
    const s = await boot({ sessions: true });
    const gate = failingInput(s, '<丢>', 'drop');
    const held = s.model.hold(1);
    const a = s.say(GROUP, '<开>', { triggerType: 'immediate' });
    await held.entered;
    const dropped = s.say(GROUP, '<丢>', { userId: '30002', triggerType: 'immediate' });
    await gate.reached;
    const kept = [
      s.say(GROUP, '<留>', { userId: '30003', triggerType: 'interval' }),
      s.say(GROUP, '<at id="30001">甲</at><留>', { userId: '30004', triggerType: 'interval' }),
    ];
    await settle();
    held.release();
    // 下一轮开出时叫了她的那条还在处理，开轮的一批是三条
    await vi.waitFor(() => expect(s.turns).toHaveLength(2));
    gate.release();
    await Promise.all([a, dropped, ...kept]);
    expect(aimsIn(s.model.requests[0].messages)).toEqual([['30001 提到你']]);
    expect(aimsIn(s.model.requests[1].messages)).toEqual([['30003 没写对谁说', '30004 对别人说']]);
  });

  it('多方按会话记下的：owner 从 WebUI 往群里发的话开的一轮，之后插进来的另列一块，只列插进来的；群友自己设的名字不写', async () => {
    const s = await boot({
      sessions: true,
      decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }),
    });
    const tool = heldTool();
    s.tool(tool.handler);
    const a = s.say({ sessionId: GROUP_ID, platform: 'webui', userId: 'console' }, '<甲>');
    await tool.entered;
    const b = s.say(GROUP, '<乙>', { userId: '30002', nickname: '<小明>', triggerType: 'immediate' });
    await settle();
    tool.release();
    await Promise.all([a, b]);

    const [first, second] = s.model.requests.map(request => request.messages);
    expect(aimsIn(first)).toEqual([['console 对你说']]);
    expect(aimsIn(second)).toEqual([['console 对你说'], ['30002 提到你']]);
    expect(
      second
        .filter(m => m.metadata?.injector === 'aim-guidance')
        .map(text)
        .join(),
    ).not.toContain('<小明>');
  });

  it('一对一的会话里插进来的不写对谁说的', async () => {
    const s = await boot({ decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }) });
    const tool = heldTool();
    s.tool(tool.handler);
    const a = s.say(WEBUI, '<甲>');
    await tool.entered;
    const b = s.say(WEBUI, '<乙>');
    await settle();
    tool.release();
    await Promise.all([a, b]);
    expect(s.model.requests[1].messages.slice(-2).map(shape)).toEqual(['<乙>', JOINED_NOTE]);
    expect(aimsIn(s.model.requests[1].messages)).toEqual([]);
  });

  it('多方房间里插进来的：对谁说的不改旧的那块，在说明之后另加一块，下一次请求以上一次请求为前缀', async () => {
    const s = await boot({
      sessions: true,
      decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }),
    });
    const tool = heldTool();
    s.tool(tool.handler);
    const a = s.say(GROUP, '<甲>', { triggerType: 'immediate' });
    await tool.entered;
    const b = s.say(GROUP, '<乙>', { userId: '30002', triggerType: 'immediate' });
    await settle();
    tool.release();
    await Promise.all([a, b]);

    const [first, second] = s.model.requests.map(request => request.messages);
    expect(first.some(m => m.metadata?.injector === 'aim-guidance')).toBe(true);
    expect(second.slice(0, first.length)).toEqual(first);
    const aimOrShape = (m: Message) => (m.metadata?.injector === 'aim-guidance' ? 'aim' : shape(m));
    expect(second.slice(first.length).map(aimOrShape)).toEqual(['call', 'result', '<乙>', JOINED_NOTE, 'aim']);
  });

  it('turn-hint 按各自那几条输入给：插进来的在它们之后另有一份，只写插进来的；开轮的那份不动，下一次请求以上一次请求为前缀', async () => {
    const s = await boot({
      sessions: true,
      decide: (_r, n) => (n <= 2 ? callTool(PROBE) : { content: `回${n}` }),
    });
    for (const [id, anchor] of [
      ['hint', 'turn-hint'],
      ['context', 'turn-context'],
    ] as const) {
      s.host.contributions.use.contribute('agent:prompt', {
        id,
        anchor,
        build: ({ inputs }) => `${id} ${label(inputs)}`,
      });
    }
    const gates = [deferred(), deferred()];
    const reached = [deferred(), deferred()];
    let calls = 0;
    s.tool(async () => {
      const n = calls++;
      reached[n].resolve();
      await gates[n].promise;
      return '<工具结果>';
    });
    // 开轮之后、第一次调用模型之前插进来的一样
    const opening = deferred();
    const opened = deferred();
    s.host.hooks.use.middleware('agent:turn:before', async (_data, next) => {
      opened.resolve();
      await opening.promise;
      await next();
    });
    const said = [s.say(GROUP, '<甲>')];
    await opened.promise;
    said.push(s.say(GROUP, '<乙>'));
    await s.untilWaiting(GROUP_ID, 1);
    opening.resolve();
    for (const [n, contents] of [['<丙>', '<丁>'], ['<戊>']].entries()) {
      await reached[n].promise;
      for (const content of contents) said.push(s.say(GROUP, content));
      await s.untilWaiting(GROUP_ID, contents.length);
      gates[n].resolve();
    }
    await Promise.all(said);

    const requests = s.model.requests.map(request => request.messages);
    const hintsOrShape = (m: Message) => (m.metadata?.injector === 'aim-guidance' ? 'aim' : shape(m));
    expect(requests[0].slice(1).map(hintsOrShape)).toEqual([
      '<甲>',
      'context <甲>',
      'aim',
      'hint <甲>',
      '<乙>',
      JOINED_NOTE,
      'aim',
      'hint <乙>',
    ]);
    const added = [
      ['call', 'result', '<丙>', '<丁>', JOINED_NOTE, 'aim', 'hint <丙>+<丁>'],
      ['call', 'result', '<戊>', JOINED_NOTE, 'aim', 'hint <戊>'],
    ];
    for (const [i, expected] of added.entries()) {
      const [before, after] = [requests[i], requests[i + 1]];
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after.slice(before.length).map(hintsOrShape)).toEqual(expected);
    }
  });

  it('带来源的注入不是谁说的话：群里定时任务开的一轮不写对谁说的', async () => {
    const s = await boot({ sessions: true });
    await s.agent.handleMessage({ content: '<定时>', sessionId: GROUP_ID, platform: 'onebot', source: 'scheduler' });

    expect(s.outcomes()).toEqual([['<定时>', 'replied']]);
    expect(s.model.requests[0].messages.some(m => m.metadata?.injector === 'aim-guidance')).toBe(false);
  });
});

describe('能停下一轮的', () => {
  it('停止：abort(会话) 停掉在跑的一轮，不落库回复、不外发，结局为 aborted；待插入与排队的照常开下一轮；turnId 对不上时返回 false', async () => {
    const s = await boot();
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const b = s.say(WEBUI, '<乙>');
    const x = s.notice(WEBUI.sessionId, '<通知>');
    await settle();
    expect(s.agent.abort(WEBUI.sessionId, { turnId: 'not-this-turn' })).toBe(false);
    expect(s.agent.abort(WEBUI.sessionId)).toBe(true);
    await Promise.all([a, b, x]);

    expect(s.outcomes()).toEqual([
      ['<甲>', 'aborted'],
      ['<乙>', 'replied'],
      ['<通知>', 'replied'],
    ]);
    expect(s.outbound.map(m => m.content)).toEqual(['回2', '回3']);
    // 停下的一轮没有落库回复：先落给下一轮的模型看的停下标记，再落回合记录；没有停下的人，标记里不写是谁
    const sent = s.model.requests[1].messages;
    const at = sent.map(shape).indexOf('<甲>');
    expect(sent.slice(at, at + 2).map(shape)).toEqual(['<甲>', '停下标记']);
    expect(sent[at + 1].content).toContain(STOPPED_NOTE);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual([
      '<甲>',
      '停下标记',
      '结局 aborted',
      '<乙>',
      '回2',
      '<通知>',
      '回3',
    ]);
    expect(s.agent.abort(WEBUI.sessionId), '没有在跑的一轮').toBe(false);
  });

  it('停止：在 agent:llm:before 期间停下，已在待插入的与停下之后才到的真人消息都不进被停的那一轮，照常开下一轮', async () => {
    const s = await boot();
    const entered = deferred();
    const gate = deferred();
    let first = true;
    s.host.hooks.use.middleware('agent:llm:before', async (_data, next) => {
      if (first) {
        first = false;
        entered.resolve();
        await gate.promise;
      }
      await next();
    });
    const a = s.say(WEBUI, '<甲>');
    await entered.promise;
    const b = s.say(WEBUI, '<乙>');
    await settle();
    expect(s.agent.abort(WEBUI.sessionId)).toBe(true);
    const c = s.say(WEBUI, '<丙>');
    await settle();
    gate.resolve();
    await Promise.all([a, b, c]);

    expect(s.outcomes()).toEqual([
      ['<甲>', 'aborted'],
      ['<乙>+<丙>', 'replied'],
    ]);
  });

  it('停止：停在 subagent_wait 里的一轮不再等子代理，工具回已中止，排着的消息马上开轮', async () => {
    const child = 'zz-steer-child';
    // 网关的替身：送进子代理的消息一直不落定，子代理就一直在忙
    const held = deferred();
    const s = await boot({
      decide: (_r, n) => (n === 1 ? callTool('subagent_wait', { ids: [child] }) : { content: `回${n}` }),
      after: async app => {
        const { provide: host } = app.bind({ provide });
        host.use(storage, memoryStorage(new Map()));
        host.use(gateway, { ...idleGateway, ingressMessage: () => held.promise });
        await app.plugins.register(cronEnginePlugin, {});
        await app.plugins.register(subagentPlugin, {});
      },
      toolGroups: ['subagent'],
    });
    // 会话管理的替身：子代理是这个会话的直接子会话
    s.host.provide.use(
      sessionManager,
      {
        getSession: (id: string) => ({
          ...sessionInfoOf(id, id === child ? WEBUI.sessionId : undefined),
          children: id === WEBUI.sessionId ? [child] : [],
        }),
        canAccess: () => ({ ok: true, inRange: true }),
        listSessions: () => [],
        recordInbound: async () => true,
        generationOf: () => 0,
        isRetired: () => false,
      } as unknown as SessionManagerService,
      { priority: 1000 },
    );
    // 没装权限插件：放行这一次调用（只看等待，不看权限）
    s.host.tools.use.setExecutionGuard(async () => ({ ok: true }));
    const request = toolRequest({
      sessionId: WEBUI.sessionId,
      platform: 'webui',
      selection: { groups: ['subagent'], switches: {} },
    });
    await s.host.tools.use.execute('session_send', { to: child, message: '<话>' }, request);
    await stopInTool(s, 'subagent_wait');
    held.resolve();
  });

  it('停止：停在 workflow_run 里的一轮不再等这次运行，工具回已中止，排着的消息马上开轮；运行不取消', async () => {
    const s = await boot({
      decide: (_r, n) => (n === 1 ? callTool('workflow_run', { id: 'zz-steer-wait' }) : { content: `回${n}` }),
      after: async app => {
        const { provide: host } = app.bind({ provide });
        host.use(storage, { ...memoryStorage(new Map()), resolveLocalPath: async (uri: string) => `/zz/${uri}` });
        host.use(reach, { forCall: async () => ({ require: async () => ({ allowed: true }) }) } as never);
        await app.plugins.register(cronEnginePlugin, {});
        await app.plugins.register(subagentPlugin, {});
      },
      toolGroups: ['workflow'],
    });
    // 没装权限插件：放行这些调用（只看等待，不看权限）
    s.host.tools.use.setExecutionGuard(async () => ({ ok: true }));
    const request = toolRequest({ sessionId: 'zz-definer', platform: 'webui' });
    const yaml = 'id: zz-steer-wait\ntrigger:\n  type: manual\nnodes:\n  - id: w\n    type: wait\n    seconds: 600\n';
    await s.host.tools.use.execute('workflow_define', { yaml, persist: false }, request);
    await stopInTool(s, 'workflow_run');
    const listed = await s.host.tools.use.execute('workflow_get_runs', { limit: 1 }, request);
    expect(JSON.parse(listed.content).runs.map((run: { status: string }) => run.status)).toEqual(['running']);
  });

  it('连同排队项：abort(会话, { queued: true }) 停掉在跑的一轮，排队与待插入的不开轮、handleMessage 都返回，在那一轮收尾时归档、不带回合 id', async () => {
    const s = await boot();
    const waits: string[][] = [];
    s.host.events.use.on('agent:queue', ({ waiting }) => void waits.push(waiting.map(message => message.content)));
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const b = s.say(WEBUI, '<乙>');
    const x = s.notice(WEBUI.sessionId, '<通知>');
    await settle();
    expect(s.agent.abort(WEBUI.sessionId, { queued: true })).toBe(true);
    await Promise.all([a, b, x]);

    expect(s.outcomes()).toEqual([['<甲>', 'aborted']]);
    expect(waits.at(-1), '放掉之后没有排着的').toEqual([]);
    const turnId = s.turns[0].turnId;
    expect((await s.history(WEBUI.sessionId)).map(m => [shape(m), m.metadata?.turnId])).toEqual([
      ['<甲>', turnId],
      ['停下标记', turnId],
      ['结局 aborted', turnId],
      ['<乙>', undefined],
      ['<通知>', undefined],
    ]);
  });

  it('禁言：点名她之后、生成期间 setMuted(>0)，这一轮不外发、不落库回复，结局为 aborted，排着的不开轮；setMuted(0) 不停', async () => {
    const s = await boot({
      after: async app => {
        app.bind({ provide }).provide.use(storage, memoryStorage(new Map()));
        await app.plugins.register(flowControlPlugin, {});
      },
    });
    const flow = s.app.bind({ flowControl }).flowControl.use;
    const held = s.model.hold(1);
    const a = s.say(GROUP_FREE, '<甲>', { triggerType: 'immediate' });
    await held.entered;
    const b = s.say(GROUP_FREE, '<乙>', { triggerType: 'immediate' });
    const x = s.notice(GROUP_FREE.sessionId, '<通知>');
    await settle();
    flow.setMuted(GROUP_FREE.sessionId, 60, 'test');
    await Promise.all([a, b, x]);
    expect(s.outcomes()).toEqual([['<甲>', 'aborted']]);
    expect(s.outbound).toEqual([]);
    expect((await s.history(GROUP_FREE.sessionId)).map(shape)).toEqual([
      '<甲>',
      '停下标记',
      '结局 aborted',
      '<乙>',
      '<通知>',
    ]);

    flow.setMuted(GROUP_FREE.sessionId, 0);
    const next = s.model.hold(2);
    const c = s.say(GROUP_FREE, '<丙>', { triggerType: 'immediate' });
    await next.entered;
    flow.setMuted(GROUP_FREE.sessionId, 0);
    next.release();
    await c;
    expect(s.outcomes().at(-1)).toEqual(['<丙>', 'replied']);
    const stopped = s.model.requests[1].messages.find(m => m.kind === WellKnownKinds.TurnStopped);
    expect(stopped?.content, '禁言停下的一轮不写是谁').toContain(STOPPED_NOTE);
  });

  it('连同排队项（禁言、全部停止）：放掉的还在逐条处理时等它处理完，带着处理的结果按交给通道的先后归档、不带回合 id；这一轮在这之后才落定', async () => {
    const s = await boot();
    const slow = slowInput(s, '<图>', '<图的描述>');
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    const words = s.say(WEBUI, '<文>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    expect(s.agent.abort(WEBUI.sessionId, { queued: true })).toBe(true);
    let settled = false;
    void a.then(() => {
      settled = true;
    });
    await settle();
    expect(settled, '放掉的图还在处理：这一轮等它归档完才落定').toBe(false);
    slow.release();
    await Promise.all([a, image, words]);

    expect(s.outcomes()).toEqual([['<甲>', 'aborted']]);
    const turnId = s.turns[0].turnId;
    const history = await s.history(WEBUI.sessionId);
    expect(history.map(m => [shape(m), m.metadata?.turnId])).toEqual([
      ['<甲>', turnId],
      ['停下标记', turnId],
      ['结局 aborted', turnId],
      ['<图>', undefined],
      ['<文>', undefined],
    ]);
    expect(text(history[3])).toContain('<图的描述>');
  });

  it.each([
    [
      '按回合 id 停（停止键）',
      async (s: Booted) => expect(s.agent.abort(WEBUI.sessionId, { turnId: s.turns[0].turnId })).toBe(true),
    ],
    ['/stop', async (s: Booted) => expect(await command(s.app, WEBUI.sessionId, '/stop')).toBe('已停下这一轮')],
  ] as const)('逐条处理期间%s停得下：不调模型，图处理完连同处理结果归档，停下标记与回合结束照发，这一轮落定之后才开下一轮', async (_how, stop) => {
    const s = await boot({ after: withCommands });
    const slow = slowInput(s, '<图>', '<图的描述>');
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    expect(s.outcomes(), '图还在处理，这一轮已经开出').toEqual([['<图>', undefined]]);
    await stop(s);
    const words = s.say(WEBUI, '<文>');
    await settle();
    expect(s.turns, '停下的一轮落定之前不开下一轮').toHaveLength(1);
    slow.release();
    await Promise.all([image, words]);

    expect(s.outcomes()).toEqual([
      ['<图>', 'aborted'],
      ['<文>', 'replied'],
    ]);
    expect(s.model.requests, '停下的一轮不调模型').toHaveLength(1);
    const [first, second] = s.turns.map(turn => turn.turnId);
    const history = await s.history(WEBUI.sessionId);
    expect(history.map(m => [shape(m), m.metadata?.turnId])).toEqual([
      ['<图>', first],
      ['停下标记', first],
      ['结局 aborted', first],
      ['<文>', second],
      ['回1', second],
    ]);
    expect(text(history[0])).toContain('<图的描述>');
  });

  it('逐条处理期间停下的一轮归档完就收尾：这时解析不到模型的同样以 aborted 收尾，不往会话里发「[系统]」那一句，流结束标记照发', async () => {
    // 这个会话的模型指向不在的模型：读了设置就解析不出
    const s = await boot({ values: { [WEBUI.sessionId]: { llm: { provider: '<不在>', model: '<不在>' } } } });
    const done: string[] = [];
    s.host.events.use.on('outbound:stream', chunk => void (chunk.done && done.push(chunk.turnId)));
    const slow = slowInput(s, '<图>');
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    expect(s.agent.abort(WEBUI.sessionId)).toBe(true);
    slow.release();
    await image;
    expect(s.outcomes()).toEqual([['<图>', 'aborted']]);
    expect(s.outbound).toEqual([]);
    expect(done).toEqual([s.turns[0].turnId]);
  });

  const queuedNotice = ['notice', '<通知>'] as const;
  const joiningUser = ['user', '<乙>'] as const;
  it.each([
    { pending: [queuedNotice] },
    { pending: [joiningUser] },
    { pending: [queuedNotice, joiningUser] },
  ])('连同排队项停下时，$pending 按交给通道的先后归档，不开下一轮', async ({ pending }) => {
    const s = await boot();
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const sent = pending.map(([role, text]) =>
      role === 'notice' ? s.notice(WEBUI.sessionId, text) : s.say(WEBUI, text),
    );
    await s.untilWaiting(WEBUI.sessionId, pending.length);
    expect(s.agent.abort(WEBUI.sessionId, { queued: true })).toBe(true);
    await Promise.all([a, ...sent]);
    expect(s.outcomes()).toEqual([['<甲>', 'aborted']]);
    const saved = (await s.history(WEBUI.sessionId)).slice(-pending.length);
    expect(saved.map(m => [m.role, shape(m)])).toEqual(pending);
  });

  it('连同排队项只放掉这个会话的：别的会话还在逐条处理的输入照常开轮', async () => {
    const s = await boot();
    const slow = slowInput(s, '<图>');
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    s.agent.abort('zz-steer-other', { queued: true });
    slow.release();
    await image;
    expect(s.outcomes()).toEqual([['<图>', 'replied']]);
  });

  it('只停在跑的一轮的停止（停止键、/stop）不放掉还在逐条处理的输入：它处理完照常开下一轮', async () => {
    const s = await boot();
    const slow = slowInput(s, '<图>');
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    expect(s.agent.abort(WEBUI.sessionId)).toBe(true);
    await a;
    slow.release();
    await image;
    expect(s.outcomes()).toEqual([
      ['<甲>', 'aborted'],
      ['<图>', 'replied'],
    ]);
  });

  it('停下之后才到的话等停下的那一轮落定：图识别完、记进聊天记录之后才开下一轮，历史按到的先后', async () => {
    const s = await boot();
    const slow = slowInput(s, '<图>');
    const writing = deferred();
    const written = deferred();
    tapMemory(s, async message => {
      if (!text(message).includes('<图>')) return;
      writing.resolve();
      await written.promise;
    });
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    s.agent.abort(WEBUI.sessionId, { queued: true });
    const words = s.say(WEBUI, '<文>');
    slow.release();
    await writing.promise;
    await settle();
    expect(s.outcomes(), '图还没归档完，后到的话不开轮').toEqual([['<图>', undefined]]);
    written.resolve();
    await Promise.all([image, words]);
    expect(s.outcomes()).toEqual([
      ['<图>', 'aborted'],
      ['<文>', 'replied'],
    ]);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<图>', '停下标记', '结局 aborted', '<文>', '回1']);
  });

  /** 另加一种：带归档的停止紧接着不归档的停止，两种叠在同一轮上 */
  const discarding = [
    ...discards,
    [
      '先连同排队项停下、又清消息历史',
      async (s: Booted) => {
        s.agent.abort(WEBUI.sessionId, { queued: true });
        await s.clear([WEBUI.sessionId]);
      },
    ],
  ] as const;

  it.each(discarding)('%s：不等开轮的那一条逐条处理，它处理完不调模型、不归档', async (_name, stop) => {
    const s = await boot();
    const slow = slowInput(s, '<图>');
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    await stop(s);
    slow.release();
    await image;
    expect(s.turns).toHaveLength(1);
    expect(s.model.requests).toEqual([]);
    expect(await s.history(WEBUI.sessionId)).toEqual([]);
  });

  it.each(discarding)('%s：不等放掉的待插入那一条逐条处理，它处理完不归档', async (_name, stop) => {
    const s = await boot();
    const slow = slowInput(s, '<图>');
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    await stop(s);
    slow.release();
    await Promise.all([a, image]);
    expect(s.outcomes()).toEqual([['<甲>', 'aborted']]);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', '停下标记', '结局 aborted']);
  });

  it.each(discarding)('%s：开轮的一批里已经处理完的那一条同样不归档，这一轮不调模型', async (_name, stop) => {
    const s = await boot({ whileBusy: 'queue' });
    const slow = slowInput(s, '<图>');
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const words = s.say(WEBUI, '<文>');
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    await s.untilWaiting(WEBUI.sessionId, 1);
    held.release();
    await vi.waitFor(() => expect(s.turns).toHaveLength(2));
    await stop(s);
    slow.release();
    await Promise.all([a, words, image]);
    expect(s.model.requests).toHaveLength(1);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', '回1']);
  });

  it.each(
    discards,
  )('连同排队项停下的一轮已经在收尾、等着放掉的那一条处理完，这时%s：不等它，它处理完不归档', async (_name, stop) => {
    const s = await boot();
    const slow = slowInput(s, '<图>');
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    s.agent.abort(WEBUI.sessionId, { queued: true });
    await vi.waitFor(() => expect(s.outcomes()).toEqual([['<甲>', 'aborted']]));
    await settle();
    await stop(s);
    slow.release();
    await Promise.all([a, image]);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', '停下标记', '结局 aborted']);
  });

  it.each(
    discards,
  )('连同排队项停下时放掉了几条，头一条正写进历史，这时%s：它写完，后面的不归档，各条都落定，之后说的照常答', async (_name, stop) => {
    const s = await boot();
    const [writing, written] = [deferred(), deferred()];
    tapMemory(s, async message => {
      if (!text(message).includes('<乙>')) return;
      writing.resolve();
      await written.promise;
    });
    const held = s.model.hold(1);
    const said = [s.say(WEBUI, '<甲>')];
    await held.entered;
    said.push(s.say(WEBUI, '<乙>'), s.say(WEBUI, '<丙>'), s.notice(WEBUI.sessionId, '<通知>'));
    await settle();
    s.agent.abort(WEBUI.sessionId, { queued: true });
    await writing.promise;
    const stopping = stop(s);
    await settle();
    written.resolve();
    await Promise.all([stopping, ...said]);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', '停下标记', '结局 aborted', '<乙>']);
    await s.say(WEBUI, '<丁>');
    expect(s.outcomes()).toEqual([
      ['<甲>', 'aborted'],
      ['<丁>', 'replied'],
    ]);
  });

  it('清消息历史时开轮的那一条还没开始逐条处理（这一轮的中间件还没放行）：之后也不处理它', async () => {
    const s = await boot();
    const entered = deferred();
    const gate = deferred();
    s.host.hooks.use.middleware('agent:turn:before', async (_data, next) => {
      entered.resolve();
      await gate.promise;
      await next();
    });
    const processed: string[] = [];
    s.host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
      processed.push(message.content);
      await next();
    });
    const a = s.say(WEBUI, '<甲>');
    await entered.promise;
    const clearing = s.agent.clearing([WEBUI.sessionId], async () => {});
    await settle();
    gate.resolve();
    await Promise.all([a, clearing]);
    expect(processed).toEqual([]);
    expect(s.model.requests).toEqual([]);
  });

  it('停机：app.stop 时在跑的一轮以 interrupted 收尾，排着的放掉、归档，不开轮；停机之后才交来的那条（调用方之前取到了 agent 的实例）在这一轮落定之后照到的样子记下', async () => {
    const s = await boot();
    const inner = s.host.services.use.get(memory) as MemoryService;
    let late: Promise<unknown> | undefined;
    // 停机一开始 agent 就撤下服务，经服务找它的调用方这时找不到它；之前取到它的实例的照样交得进来
    const pinned = s.host.services.use.get(agentService);
    s.host.hooks.use.middleware('agent:turn:after', async (data, next) => {
      await next();
      // 停机已经关了通道、放掉了排着的输入：这时才到的一条
      if (data.outcome === 'interrupted') late = pinned?.handleMessage({ content: '<迟>', ...WEBUI });
    });
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const b = s.say(WEBUI, '<乙>');
    const x = s.notice(WEBUI.sessionId, '<通知>');
    await settle();
    apps.splice(apps.indexOf(s.app), 1);
    await s.app.stop();
    await Promise.all([a, b, x, late]);

    expect(s.outcomes()).toEqual([['<甲>', 'interrupted']]);
    const archived = await inner.getHistory(WEBUI.sessionId, 100);
    expect(archived.map(shape)).toEqual(['<甲>', '停下标记', '结局 interrupted', '<乙>', '<通知>', '<迟>']);
  });

  it('会话删除（会话管理换代号、叫停会话名下的事再发 session:deleted，不经 clearing）：在跑的一轮停下、排队项放掉不归档，删除等它落定；之后同一 id 再来的消息照常开轮', async () => {
    const s = await boot({
      sessions: true,
    });
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const b = s.say(WEBUI, '<乙>');
    const x = s.notice(WEBUI.sessionId, '<通知>');
    await settle();
    await s.deleteSession(WEBUI.sessionId);
    expect(s.outcomes(), '删除等在跑的一轮落定').toEqual([['<甲>', 'aborted']]);
    await Promise.all([a, b, x]);
    await s.say(WEBUI, '<戊>');

    expect(s.outcomes()).toEqual([
      ['<甲>', 'aborted'],
      ['<戊>', 'replied'],
    ]);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', '停下标记', '结局 aborted', '<戊>', '回2']);
  });

  it.each([
    ['/clear', '这个会话', WEBUI],
    ['/clear all', '别的会话', { ...WEBUI, sessionId: 'zz-steer-other' }],
  ] as const)('清消息历史的 %s 先停下%s在跑的一轮（aborted），排着与待插入的不开轮、不归档，等它落定再跑清理链（排在 agent 之前的一家也在这之后）；带 -t vector 的不停也不碰', async (line, _whose, where) => {
    /** 清理链上排在 agent 之前的一家清理（插件 id 以数字开头，码元在 @ 之前）：记下它跑的那一刻最近一轮的结局 */
    const seen: Array<string | undefined> = [];
    let latest = (): string | undefined => undefined;
    const recorder = definePlugin({
      name: '00-clear-recorder',
      uses: { hooks },
      apply: ({ hooks }) => {
        hooks.use.middleware('memory:clear', async (_data, next) => {
          seen.push(latest());
          await next();
        });
      },
    });
    const s = await boot({
      after: async app => {
        await app.plugins.register(recorder);
        await withCommands(app);
        await app.plugins.register(vectorType);
      },
    });
    latest = () => s.turns.at(-1)?.outcome;
    const held = s.model.hold(1);
    const a = s.say(where, '<甲>');
    await held.entered;
    const b = s.say(where, '<乙>');
    const x = s.notice(where.sessionId, '<通知>');
    await settle();
    await command(s.app, WEBUI.sessionId, line);
    expect(seen, '清理链跑之前这一轮已经停下并落定').toEqual(['aborted']);
    await Promise.all([a, b, x]);
    expect(s.outcomes()).toEqual([['<甲>', 'aborted']]);
    expect(await s.history(where.sessionId)).toEqual([]);

    const next = s.model.hold(2);
    const c = s.say(where, '<丙>');
    await next.entered;
    await command(s.app, WEBUI.sessionId, `${line} -t vector`);
    expect(seen, '不清消息历史的不停').toEqual(['aborted', undefined]);
    next.release();
    await c;
    expect(s.outcomes().at(-1)).toEqual(['<丙>', 'replied']);
  });

  it.each([
    '/clear',
    '/clear all',
  ])('%s，先清再调 next 的一家清理排在 agent 之前：清的期间到的输入等清完再处理，不开轮、不被清掉，清完照常开轮', async line => {
    const cleaner = hanging('memory:clear');
    const s = await boot({
      after: async app => {
        await cleaner.install(app);
        await withCommands(app);
      },
    });
    await s.say(WEBUI, '<甲>');
    const clear = command(s.app, WEBUI.sessionId, line);
    await cleaner.entered;
    const b = s.say(WEBUI, '<乙>');
    await settle();
    expect(s.turns, '清的期间没开新的一轮').toHaveLength(1);
    cleaner.release();
    await clear;
    await b;

    expect(s.outcomes()).toEqual([
      ['<甲>', 'replied'],
      ['<乙>', 'replied'],
    ]);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<乙>', '回2']);
  });
});

/** 登记一个不清消息历史的清理类型 vector（/clear -t vector 才认得） */
const vectorType = definePlugin({
  name: 'zz-vector-type',
  uses: { contributions },
  apply: ({ contributions }) => void contributions.use.contribute('memory:clear-type', { id: 'vector', label: '向量' }),
});

/**
 * 开轮的那次调用里调 name 这个一直等着的工具：它开始之后真人消息排着，停止键停下这一轮，期望工具马上回已中止、这一轮随即落定，
 * 排着的那条马上开轮（不等工具自己的时限）
 */
async function stopInTool(s: Booted, name: string) {
  const started = deferred();
  s.host.events.use.on('tool:execute', event => {
    if (event.toolName === name && event.phase === 'start') started.resolve();
  });
  const a = s.say(WEBUI, '<甲>');
  // 开始之后让它过守卫、进处理函数
  await started.promise;
  await settle();
  const b = s.say(WEBUI, '<乙>');
  await s.untilWaiting(WEBUI.sessionId, 1);
  expect(s.agent.abort(WEBUI.sessionId)).toBe(true);
  await vi.waitFor(() =>
    expect(s.outcomes()).toEqual([
      ['<甲>', 'aborted'],
      ['<乙>', 'replied'],
    ]),
  );
  await Promise.all([a, b]);
  const result = (await s.history(WEBUI.sessionId)).find(m => m.role === 'tool');
  expect(JSON.parse(text(result as Message))).toEqual({ error: '调用已中止，不再等' });
}

describe('回合记录', () => {
  it('一轮只写一条：回复带着记录落库之后 agent:turn:after 的中间件抛错，不再补一条出错的记录', async () => {
    const s = await boot();
    let thrown = false;
    s.host.hooks.use.middleware('agent:turn:after', async (_data, next) => {
      await next();
      if (thrown) return;
      thrown = true;
      throw new Error('<下游出错>');
    });
    await s.say(WEBUI, '<甲>');
    const records = (await s.history(WEBUI.sessionId)).flatMap(m => {
      const record = m.metadata?.[WellKnownMetadataKeys.TurnRecord] as TurnRecord | undefined;
      return record ? [[shape(m), record.outcome]] : [];
    });
    expect(records).toEqual([['回1', 'replied']]);
  });
});

// ════════════════════════════════════════════════════════════
// 新消息进来的方式（agent 的按会话设置 whileBusy）：没设时是上面各组的行为（处理时追加）。结束后追加：在跑的一轮不收新来的
// 话，答完之后它们开下一轮。打断：新来的真人消息停下由真人消息开的、在跑的一轮（与停止键、/stop 同一条路，什么时候还停得下
// 也相同，停下它的人是说这句话的人），自己开下一轮，先排着的注入在它之后；注入开的一轮不被打断，带来源的注入不打断别的一轮。
// ════════════════════════════════════════════════════════════

describe('新消息进来的方式', () => {
  it('结束后追加：这一轮停在工具里时到的话不插进它之后的调用，答完之后开下一轮', async () => {
    const s = await boot({
      whileBusy: 'queue',
      decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }),
    });
    const tool = heldTool();
    s.tool(tool.handler);
    const a = s.say(WEBUI, '<甲>');
    await tool.entered;
    const b = s.say(WEBUI, '<乙>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    tool.release();
    await Promise.all([a, b]);

    expect(s.outcomes()).toEqual([
      ['<甲>', 'replied'],
      ['<乙>', 'replied'],
    ]);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', 'call', 'result', '回2', '<乙>', '回3']);
  });

  it('打断：新来的话停下在跑的一轮，它不发回复；这句话开下一轮，历史里被停下的一轮留着停下标记', async () => {
    const s = await boot({ whileBusy: 'interrupt' });
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const b = s.say(WEBUI, '<乙>');
    await Promise.all([a, b]);

    expect(s.outcomes()).toEqual([
      ['<甲>', 'aborted'],
      ['<乙>', 'replied'],
    ]);
    expect(s.outbound.map(m => m.content)).toEqual(['回2']);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', '停下标记', '结局 aborted', '<乙>', '回2']);
  });

  it('打断看这一轮还停不停得下（同停止键），不看它还收不收输入：最后的回复已经在写时到的话同样停下它，那条回复不发出', async () => {
    const s = await boot({ whileBusy: 'interrupt' });
    const entered = deferred();
    const gate = deferred();
    let first = true;
    s.host.hooks.use.middleware('agent:reply:before', async (_data, next) => {
      if (first) {
        first = false;
        entered.resolve();
        await gate.promise;
      }
      await next();
    });
    const a = s.say(WEBUI, '<甲>');
    await entered.promise;
    const b = s.say(WEBUI, '<乙>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    gate.resolve();
    await Promise.all([a, b]);

    expect(s.outcomes()).toEqual([
      ['<甲>', 'aborted'],
      ['<乙>', 'replied'],
    ]);
    expect(s.outbound.map(m => m.content)).toEqual(['回2']);
  });

  it('打断的那句自己开下一轮：这一轮在跑时先排着的宿主通知排在它之后', async () => {
    const s = await boot({ whileBusy: 'interrupt' });
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const x = s.notice(WEBUI.sessionId, '<通知>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    const b = s.say(WEBUI, '<乙>');
    await Promise.all([a, x, b]);

    expect(s.outcomes()).toEqual([
      ['<甲>', 'aborted'],
      ['<乙>', 'replied'],
      ['<通知>', 'replied'],
    ]);
  });

  it('这一轮已经被停止键停下、还没落定时到的话：同样排在先排着的宿主通知之前', async () => {
    const s = await boot({
      whileBusy: 'interrupt',
      decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }),
    });
    const tool = heldTool();
    s.tool(tool.handler);
    const a = s.say(WEBUI, '<甲>');
    await tool.entered;
    const x = s.notice(WEBUI.sessionId, '<通知>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    expect(s.agent.abort(WEBUI.sessionId, { reason: '停止键' })).toBe(true);
    const b = s.say(WEBUI, '<乙>');
    await s.untilWaiting(WEBUI.sessionId, 2);
    tool.release();
    await Promise.all([a, x, b]);

    expect(s.outcomes()).toEqual([
      ['<甲>', 'aborted'],
      ['<乙>', 'replied'],
      ['<通知>', 'replied'],
    ]);
  });

  it('打断的那句排到了先排着的宿主通知之前，这时连排着的一起停：等候的列表与历史里照样按到的先后', async () => {
    const s = await boot({ whileBusy: 'interrupt', decide: () => callTool(PROBE) });
    const waits: string[][] = [];
    s.host.events.use.on('agent:queue', ({ waiting }) => void waits.push(waiting.map(message => message.content)));
    const tool = heldTool();
    s.tool(tool.handler);
    const a = s.say(WEBUI, '<甲>');
    await tool.entered;
    const x = s.notice(WEBUI.sessionId, '<通知>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    const b = s.say(WEBUI, '<乙>');
    await s.untilWaiting(WEBUI.sessionId, 2);
    expect(waits.at(-1)).toEqual(['<通知>', '<乙>']);
    s.agent.abort(WEBUI.sessionId, { queued: true });
    tool.release();
    await Promise.all([a, x, b]);

    expect(s.outcomes()).toEqual([['<甲>', 'aborted']]);
    expect((await s.history(WEBUI.sessionId)).slice(-2).map(shape)).toEqual(['<通知>', '<乙>']);
  });

  /** 这几句先到了 agent（arrive；还没交进通道，如在网关里排在前一句后面），交回各条，之后由用例逐条交进通道 */
  async function arrived(s: Booted, ...contents: string[]): Promise<IncomingMessage[]> {
    const messages = contents.map(content => ({ content, ...WEBUI }));
    for (const message of messages) await s.agent.arrive(message);
    return messages;
  }

  it.each(['queue', 'interrupt'] as const)('%s 下开轮前已到的消息经展开拷贝仍合进这一轮', async whileBusy => {
    const s = await boot({ whileBusy });
    const [a, b] = await arrived(s, '<甲>', '<乙>');
    await Promise.all([s.agent.handleMessage(a), s.agent.handleMessage({ ...b })]);
    expect(s.outcomes()).toEqual([['<甲>+<乙>', 'replied']]);
    expect(s.model.requests.map(r => r.messages.filter(m => m.role === 'user').length)).toEqual([2]);
  });

  it('打断只认这一轮开出之后才到的话：开轮之前已经到了 agent、交进通道晚的（在网关里排在前一句后面）插进这一轮，不停下它；开出之后才到的照旧打断', async () => {
    const s = await boot({ whileBusy: 'interrupt' });
    const [image, a, b] = await arrived(s, '<图>', '<甲>', '<乙>');
    const held = s.model.hold(1);
    const handled = [image, a, b].map(message => s.agent.handleMessage(message));
    await held.entered;
    const late = s.say(WEBUI, '<后到>');
    await Promise.all([...handled, late]);
    expect(s.outcomes()).toEqual([
      ['<图>+<甲>+<乙>', 'aborted'],
      ['<后到>', 'replied'],
    ]);
  });

  it('排着的一批开轮时也一样：开轮之前到了 agent、开出之后才交进通道的不打断这一轮', async () => {
    const s = await boot({ whileBusy: 'interrupt' });
    const first = s.model.hold(1);
    const notice = s.notice(WEBUI.sessionId, '<通知>');
    await first.entered;
    const b = s.say(WEBUI, '<乙>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    const [c] = await arrived(s, '<丙>');
    const second = s.model.hold(2);
    first.release();
    await second.entered;
    const handled = s.agent.handleMessage(c);
    await s.untilWaiting(WEBUI.sessionId, 1);
    second.release();
    await Promise.all([notice, b, handled]);
    expect(s.outcomes()).toEqual([
      ['<通知>', 'replied'],
      ['<乙>', 'replied'],
      ['<丙>', 'replied'],
    ]);
  });

  it.each([
    ['处理时追加', undefined, [['<甲>+<乙>', 'replied']]],
    [
      '打断',
      'interrupt',
      [
        ['<甲>', 'aborted'],
        ['<乙>', 'replied'],
      ],
    ],
  ] as const)('被按住期间（清消息历史）到的两句：放开之后按到的先后交给通道，第一句开轮，第二句照新消息进来的方式走（%s）', async (_mode, whileBusy, outcomes) => {
    const s = await boot(whileBusy ? { whileBusy } : {});
    const gate = deferred();
    const clearing = s.agent.clearing([WEBUI.sessionId], () => gate.promise);
    const a = s.say(WEBUI, '<甲>');
    const b = s.say(WEBUI, '<乙>');
    await settle();
    expect(s.turns, '按住期间不开轮').toEqual([]);
    gate.resolve();
    await Promise.all([clearing, a, b]);
    expect(s.outcomes()).toEqual(outcomes);
    expect(s.model.requests, '两句同一轮时调一次；打断时被打断的那一轮不调模型').toHaveLength(1);
  });

  it('几处同时按住同一个会话：先按住的放开、后按住的还没放开，这期间到的话不开轮，都放开之后才开', async () => {
    const s = await boot();
    const first = deferred();
    const second = deferred();
    const one = s.agent.clearing([WEBUI.sessionId], () => first.promise);
    const a = s.say(WEBUI, '<甲>');
    const other = s.agent.clearing([WEBUI.sessionId], () => second.promise);
    await settle();
    first.resolve();
    await one;
    await settle();
    expect(s.turns, '后按住的那一处还没放开').toEqual([]);
    second.resolve();
    await Promise.all([other, a]);
    expect(s.outcomes()).toEqual([['<甲>', 'replied']]);
  });

  it('结束后追加同样只对这一轮开出之后才到的话起作用：开轮之前到了 agent 的插进这一轮，开出之后才到的排到下一轮', async () => {
    const s = await boot({
      whileBusy: 'queue',
      decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }),
    });
    const tool = heldTool();
    s.tool(tool.handler);
    const [image, words] = await arrived(s, '<图>', '<文>');
    const first = s.agent.handleMessage(image);
    await tool.entered;
    const second = s.agent.handleMessage(words);
    await s.untilWaiting(WEBUI.sessionId, 1);
    const late = s.say(WEBUI, '<后到>');
    await s.untilWaiting(WEBUI.sessionId, 2);
    tool.release();
    await Promise.all([first, second, late]);
    expect(s.outcomes()).toEqual([
      ['<图>+<文>', 'replied'],
      ['<后到>', 'replied'],
    ]);
  });

  it('群里打断：停下标记写说这句话的人；被停下的一轮落定之前又到的话不改它，与打断的那一句一起开下一轮', async () => {
    const s = await boot({
      sessions: true,
      whileBusy: 'interrupt',
      decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }),
    });
    const tool = heldTool();
    s.tool(tool.handler);
    const a = s.say(GROUP, '<甲>');
    await tool.entered;
    const b = s.say({ ...GROUP, userId: '30002' }, '<乙>');
    await s.untilWaiting(GROUP_ID, 1);
    const c = s.say({ ...GROUP, userId: '30003' }, '<丙>');
    await s.untilWaiting(GROUP_ID, 2);
    expect(s.outcomes(), '工具还没返回，被停下的一轮没落定').toEqual([['<甲>', undefined]]);
    tool.release();
    await Promise.all([a, b, c]);

    expect(s.outcomes()).toEqual([
      ['<甲>', 'aborted'],
      ['<乙>+<丙>', 'replied'],
    ]);
    const stopped = s.model.requests[1].messages.filter(m => m.kind === WellKnownKinds.TurnStopped).map(text);
    expect(stopped).toEqual([expect.stringContaining('被 30002 叫停')]);
  });

  it('注入开的一轮不被打断：这期间到的话排着，它答完之后开下一轮', async () => {
    const s = await boot({ whileBusy: 'interrupt' });
    const held = s.model.hold(1);
    const x = s.notice(WEBUI.sessionId, '<通知>');
    await held.entered;
    const b = s.say(WEBUI, '<乙>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    held.release();
    await Promise.all([x, b]);

    expect(s.outcomes()).toEqual([
      ['<通知>', 'replied'],
      ['<乙>', 'replied'],
    ]);
  });

  it('带来源的注入不打断真人消息开的一轮：照旧排着，各自成一轮', async () => {
    const s = await boot({ whileBusy: 'interrupt' });
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const x = s.notice(WEBUI.sessionId, '<通知>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    held.release();
    await Promise.all([a, x]);

    expect(s.outcomes()).toEqual([
      ['<甲>', 'replied'],
      ['<通知>', 'replied'],
    ]);
  });
});

// ════════════════════════════════════════════════════════════
// 逐条处理是这一轮的第一步：一条输入到 agent 就交给通道（会话空闲的当场开这一轮，有一轮在跑的照新消息进来的方式），每条的逐条
// 处理（agent:input:before）在交给通道之后开始。开轮的一批先处理完再归档、调模型；待插入的处理完才在调用模型之前取走，取走的先后
// 是交给通道的先后；排着的处理先做着，轮到它们开轮时同样先等这一批。被中间件丢掉或处理出错的从所在的一轮、待插入或排队里撤出，
// 不归档，不挡后面的。逐条处理期间这一轮就是在跑的一轮。
// ════════════════════════════════════════════════════════════

/** 一次请求里的对话（系统提示与各种系统块之外的消息，停下标记照留），形状同 shape */
const conversation = (request: ChatModelRequest) =>
  request.messages.filter(m => m.role !== 'system' || m.kind === WellKnownKinds.TurnStopped).map(shape);

describe('逐条处理是这一轮的第一步', () => {
  it('先发图再说一句（处理时追加）：图开这一轮，话插进同一轮；图处理完之前不调模型，第一次调用两条都在，先后是到的先后', async () => {
    const s = await boot();
    const slow = slowInput(s, '<图>', '<图的描述>');
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    const words = s.say(WEBUI, '<文>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    expect(s.outcomes(), '图开了这一轮').toEqual([['<图>', undefined]]);
    expect(s.model.requests).toEqual([]);
    slow.release();
    await Promise.all([image, words]);

    expect(s.outcomes()).toEqual([['<图>+<文>', 'replied']]);
    expect(s.model.requests).toHaveLength(1);
    const users = s.model.requests[0].messages.filter(m => m.role === 'user');
    expect(users.map(shape)).toEqual(['<图>', '<文>']);
    expect(text(users[0])).toContain('<图的描述>');
  });

  it.each([
    [
      '结束后追加',
      'queue',
      [
        ['<图>', 'replied'],
        ['<文>', 'replied'],
      ],
      [['<图>'], ['<图>', '回1', '<文>']],
    ],
    [
      '打断',
      'interrupt',
      [
        ['<图>', 'aborted'],
        ['<文>', 'replied'],
      ],
      [['<图>', '停下标记', '<文>']],
    ],
  ] as const)('逐条处理期间到的话照新消息进来的方式走（%s）', async (_mode, whileBusy, outcomes, requests) => {
    const s = await boot({ whileBusy });
    const slow = slowInput(s, '<图>');
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    const words = s.say(WEBUI, '<文>');
    await settle();
    slow.release();
    await Promise.all([image, words]);
    expect(s.outcomes()).toEqual(outcomes);
    expect(s.model.requests.map(conversation)).toEqual(requests);
  });

  it('待插入的按交给通道的先后取：前面一条还没处理完时，后面处理完的也等它；都处理完之后在下一次调用模型之前一起取走', async () => {
    const s = await boot({ decide: (_r, n) => (n <= 2 ? callTool(PROBE) : { content: `回${n}` }) });
    const tool = heldTool();
    s.tool(tool.handler);
    const slow = slowInput(s, '<图>');
    const second = s.model.hold(2);
    const a = s.say(WEBUI, '<甲>');
    await tool.entered;
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    const words = s.say(WEBUI, '<文>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    tool.release();
    await second.entered;
    slow.release();
    await s.untilWaiting(WEBUI.sessionId, 2);
    second.release();
    await Promise.all([a, image, words]);

    expect(s.outcomes()).toEqual([['<甲>+<图>+<文>', 'replied']]);
    const [, before, after] = s.model.requests.map(conversation);
    expect(before, '图还在处理：处理完的文也不先插').toEqual(['<甲>', 'call', 'result']);
    expect(after).toEqual(['<甲>', 'call', 'result', 'call', 'result', '<图>', '<文>']);
  });

  it('排队的那一批（结束后追加）：处理先做着，轮到它们开轮时这一轮先等这一批处理完，两条按到的先后一起开', async () => {
    const s = await boot({ whileBusy: 'queue' });
    const { release, handled } = await gathering(s);
    expect(s.model.requests, '下一轮先等图处理完').toHaveLength(1);
    release();
    await handled;

    expect(s.outcomes()).toEqual([
      ['<甲>', 'replied'],
      ['<图>+<文>', 'replied'],
    ]);
    expect(conversation(s.model.requests[1]).slice(-2)).toEqual(['<图>', '<文>']);
  });

  it('逐条处理期间到的宿主通知：图开的一轮就是在跑的一轮，通知排在它之后单独成一轮', async () => {
    const s = await boot();
    const slow = slowInput(s, '<图>');
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    const notice = s.notice(WEBUI.sessionId, '<通知>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    slow.release();
    await Promise.all([image, notice]);
    expect(s.order).toEqual(['开 <图>', '结 <图>', '开 <通知>', '结 <通知>']);
  });

  it('不同会话互不等待：一个会话的图还在逐条处理时，另一个会话的话照常开轮', async () => {
    const s = await boot();
    const slow = slowInput(s, '<图>');
    const image = s.say(WEBUI, '<图>');
    await slow.reached;
    await s.say({ ...WEBUI, sessionId: 'zz-steer-other' }, '<文>');
    expect(s.outcomes()).toEqual([
      ['<图>', undefined],
      ['<文>', 'replied'],
    ]);
    slow.release();
    await image;
  });

  it('排队的那一批开轮时 agent:turn:before 的中间件抛错：开轮那一条的调用也先等自己的逐条处理做完，再交出这个错', async () => {
    const s = await boot({ whileBusy: 'queue' });
    const slow = slowInput(s, '<图>');
    s.host.hooks.use.middleware('agent:turn:before', async (data, next) => {
      if (data.inputs.some(input => input.message.content === '<图>')) throw new Error('<拦下出错>');
      await next();
    });
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    let outcome: string | undefined;
    const image = outcomeOf(s.say(WEBUI, '<图>')).then(result => (outcome = result));
    await slow.reached;
    held.release();
    await a;
    await settle();
    expect(outcome, '处理还没做完').toBeUndefined();
    slow.release();
    await image;
    expect(outcome).toBe('<拦下出错>');
  });

  describe.each(['drop', 'throw'] as const)('输入被丢掉与处理出错（%s）：撤出、不归档、不挡后面的', end => {
    /** 被丢掉的那一条的 handleMessage：返回，或抛处理时的错 */
    const expected = end === 'drop' ? 'ok' : '<识别出错>';

    it('开轮的一批全部：这一轮不调模型、不归档、不发回合结束，照被拦下收尾，流结束标记照发；之后的照常开轮', async () => {
      const s = await boot();
      const done: string[] = [];
      s.host.events.use.on('outbound:stream', chunk => void (chunk.done && done.push(chunk.turnId)));
      const gate = failingInput(s, '<乙>', end);
      const b = outcomeOf(s.say(WEBUI, '<乙>'));
      await gate.reached;
      gate.release();
      expect(await b).toBe(expected);
      expect(s.outcomes()).toEqual([['', undefined]]);
      expect(done).toEqual([s.turns[0].turnId]);

      await s.say(WEBUI, '<丙>');
      expect(s.outcomes()).toEqual([
        ['', undefined],
        ['<丙>', 'replied'],
      ]);
      expect(s.model.requests).toHaveLength(1);
      expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<丙>', '回1']);
    });

    it('开轮的一批全部、这期间到的话：那一轮什么也没留下，由这句话开的下一轮不带「上一轮进行期间到的」那段说明', async () => {
      const s = await boot();
      const gate = failingInput(s, '<图>', end);
      const image = outcomeOf(s.say(WEBUI, '<图>'));
      await gate.reached;
      const words = s.say(WEBUI, '<文>');
      await settle();
      gate.release();
      expect(await image).toBe(expected);
      await words;

      expect(s.outcomes()).toEqual([
        ['', undefined],
        ['<文>', 'replied'],
      ]);
      const notes = s.model.requests[0].messages.filter(m => m.role === 'system' && text(m).includes(QUEUED_NOTE));
      expect(notes).toEqual([]);
      expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<文>', '回1']);
    });

    it('开轮的一批里的一条：其余的照常归档、调模型', async () => {
      const s = await boot();
      const gate = failingInput(s, '<乙>', end);
      const held = s.model.hold(1);
      const a = s.say(WEBUI, '<甲>');
      await held.entered;
      const b = outcomeOf(s.say(WEBUI, '<乙>'));
      await gate.reached;
      const c = s.say(WEBUI, '<丙>');
      await s.untilWaiting(WEBUI.sessionId, 1);
      held.release();
      await vi.waitFor(() => expect(s.turns).toHaveLength(2));
      expect(s.model.requests, '下一轮先等这一批处理完').toHaveLength(1);
      gate.release();
      expect(await b).toBe(expected);
      await Promise.all([a, c]);

      expect(s.outcomes()).toEqual([
        ['<甲>', 'replied'],
        ['<丙>', 'replied'],
      ]);
      expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', '回1', '<丙>', '回2']);
    });

    it('待插入的：不插进这一轮，也不挡后面处理完的', async () => {
      const s = await boot({ decide: (_r, n) => (n === 1 ? callTool(PROBE) : { content: `回${n}` }) });
      const tool = heldTool();
      s.tool(tool.handler);
      const gate = failingInput(s, '<乙>', end);
      const a = s.say(WEBUI, '<甲>');
      await tool.entered;
      const b = outcomeOf(s.say(WEBUI, '<乙>'));
      await gate.reached;
      const c = s.say(WEBUI, '<丙>');
      await s.untilWaiting(WEBUI.sessionId, 1);
      gate.release();
      expect(await b).toBe(expected);
      tool.release();
      await Promise.all([a, c]);

      expect(s.outcomes()).toEqual([['<甲>+<丙>', 'replied']]);
      expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', 'call', 'result', '<丙>', '回2']);
    });

    it('排队的：撤出，不进下一轮', async () => {
      const s = await boot({ whileBusy: 'queue' });
      const gate = failingInput(s, '<乙>', end);
      const held = s.model.hold(1);
      const a = s.say(WEBUI, '<甲>');
      await held.entered;
      const b = outcomeOf(s.say(WEBUI, '<乙>'));
      await gate.reached;
      const c = s.say(WEBUI, '<丙>');
      await s.untilWaiting(WEBUI.sessionId, 1);
      gate.release();
      expect(await b).toBe(expected);
      held.release();
      await Promise.all([a, c]);

      expect(s.outcomes()).toEqual([
        ['<甲>', 'replied'],
        ['<丙>', 'replied'],
      ]);
      expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(['<甲>', '回1', '<丙>', '回2']);
    });
  });
});

describe('等会话空闲（idle）', () => {
  it('没有在跑的一轮时当场落定；有时等它与排着的输入开的几轮都结束', async () => {
    const s = await boot({ whileBusy: 'queue' });
    let settled = false;
    await s.agent.idle(WEBUI.sessionId);
    const held = s.model.hold(1);
    const a = s.say(WEBUI, '<甲>');
    await held.entered;
    const b = s.say(WEBUI, '<乙>');
    await s.untilWaiting(WEBUI.sessionId, 1);
    const idle = s.agent.idle(WEBUI.sessionId).then(() => {
      settled = true;
      s.order.push('空闲');
    });
    await settle();
    expect(settled).toBe(false);
    held.release();
    await Promise.all([a, b, idle]);
    expect(s.order).toEqual(['开 <甲>', '结 <甲>', '开 <乙>', '结 <乙>', '空闲']);
  });

  it('等待空闲时开始清理，等清理期间交来的输入处理完才落定', async () => {
    const s = await boot();
    const first = s.model.hold(1);
    const second = s.model.hold(2);
    const a = s.say(WEBUI, '<甲>');
    await first.entered;
    const idle = s.agent.idle(WEBUI.sessionId).then(() => void s.order.push('空闲'));
    const gate = deferred();
    const clearing = s.agent.clearing([WEBUI.sessionId], () => gate.promise);
    const b = s.say(WEBUI, '<乙>');
    await a;
    await settle();
    gate.resolve();
    await second.entered;
    second.release();
    await Promise.all([clearing, b, idle]);
    expect(s.order).toEqual(['开 <甲>', '结 <甲>', '开 <乙>', '结 <乙>', '空闲']);
  });

  it('清消息历史期间交来、还没交进通道的输入也等：清完交进通道、它开的一轮结束才落定', async () => {
    const s = await boot();
    const gate = deferred();
    const clearing = s.agent.clearing([WEBUI.sessionId], () => gate.promise);
    const a = s.say(WEBUI, '<甲>');
    const idle = s.agent.idle(WEBUI.sessionId).then(() => void s.order.push('空闲'));
    await settle();
    expect(s.order).toEqual([]);
    gate.resolve();
    await Promise.all([clearing, a, idle]);
    expect(s.order).toEqual(['开 <甲>', '结 <甲>', '空闲']);
  });

  it.each<[string, (s: Booted) => unknown, string[]]>([
    ['连排着的一起停：照到的样子记下', s => s.agent.abort(WEBUI.sessionId, { queued: true }), ['<甲>']],
    ['会话删了：不记', s => s.deleteSession(WEBUI.sessionId), []],
  ])('清消息历史期间交来、还没交进通道的输入不开轮。%s', async (_name, stop, kept) => {
    const s = await boot({ sessions: true });
    const gate = deferred();
    const clearing = s.agent.clearing([WEBUI.sessionId], () => gate.promise);
    const a = s.say(WEBUI, '<甲>');
    await settle();
    const stopped = stop(s);
    gate.resolve();
    await Promise.all([clearing, a, stopped]);
    expect(s.turns).toEqual([]);
    expect((await s.history(WEBUI.sessionId)).map(shape)).toEqual(kept);
  });
});

describe('通道队列', () => {
  const input = (content: string, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
    content,
    ...WEBUI,
    ...extra,
  });
  /** 打断的会话里交一条输入，它的逐条处理原样留下它 */
  const place = (queues: SessionQueues, message: IncomingMessage) =>
    queues.place(message, 'interrupt', async () => message);

  it('打断的那句排到队首，不看这一轮还停不停得下：一轮已经收尾时到的，照样排在先排着的注入之前、由它开下一轮', async () => {
    const queues = new SessionQueues(() => {});
    const first = place(queues, input('<甲>'));
    if (first.route !== 'open') throw new Error('会话空闲时由这条开轮');
    const opened: string[] = [];
    const watch = (placed: ReturnType<typeof place>) => {
      if ('ready' in placed)
        void placed.ready.then(turn => {
          if (typeof turn === 'object') opened.push(label(turn.batch.map(message => ({ message }))));
        });
    };
    watch(place(queues, input('<通知>', { source: 'bg:1' })));
    queues.drain(first.turn);
    watch(place(queues, input('<乙>')));
    queues.release(first.turn, true);
    await settle();
    expect(first.turn.controller.signal.aborted).toBe(false);
    expect(opened).toEqual(['<乙>']);
  });

  it('放掉的一条正在归档，这时清消息历史、之后又放掉一条：归档完只撤出它自己', async () => {
    const queues = new SessionQueues(() => {});
    const first = place(queues, input('<甲>'));
    if (first.route !== 'open') throw new Error('会话空闲时由这条开轮');
    const drop = (content: string) => {
      place(queues, input(content));
      queues.stop(WEBUI.sessionId, { queued: true });
    };
    drop('<乙>');
    const [archiving] = queues.drain(first.turn);
    await archiving.prepared();
    void queues.discard([WEBUI.sessionId], '清消息历史');
    drop('<丙>');
    archiving.settle();
    expect(queues.drain(first.turn).map(({ message }) => message.content)).toEqual(['<丙>']);
  });
});

/** 不在流控生效范围里的会话：流控只管禁言 */
const GROUP_FREE = { sessionId: 'zz-steer-muted', platform: 'test', userId: 'u1' };
