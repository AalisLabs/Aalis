import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import {
  type Approval,
  type ApprovalOutcome,
  type ApprovalSurface,
  approvals,
} from '../../packages/api-approval/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { INBOUND_PHASE } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { platform } from '../../packages/api-platform/src/index.js';
import { roomAddressOf, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallRequest, tools } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin, optional, provide } from '../../packages/core/src/index.js';
import { OneBotV11 } from '../../packages/plugin-adapter-onebot/src/v11.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import chatApprovalPlugin from '../../packages/plugin-chat-approval/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import {
  DELIVERY_WAIT_MS,
  type IncomingMessage,
  type OutboundDeliveryResult,
  type OutgoingMessage,
} from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { roomAddress, seedRooms } from '../fixtures/rooms.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 聊天审批：owner 的 IM 私聊与群窗口作审批面。私聊每个（owner 的 IM 身份，机器人账号）一份接入：她经这个账号亲手说话（私聊或
// 群里）即在场，她经这个账号发起的、只有她能批的审批推到她与这个账号的私聊，卡上写来源。群窗口每个（窗口，发言者）一份接入：
// 他在这个群里亲手说话即在场，这个群发起的、不是只有 owner 能批的、他能批的审批发在群里。引用那条审批消息回复「同意」或
// 「拒绝 原因」即结，回复不交给 agent。真实的网关、会话管理、权限与会话服务，一个记录出站的假平台适配器（每条出站回一个平台
// 消息 id，可选声明会话类型、改写投递结果），agent 是记录收到什么的假件，另有一个覆盖全部会话的审批面代表 WebUI 与终端。房间
// 预置进会话表（来源字段与 OneBot 的声明相同）。工具调用按 agent 工具循环的填法构造：确认探针人人可用、声明需要确认。执行守卫
// 只发只有 owner 能批的审批；发在群窗口的那种（不是只有 owner 能批的）直接向审批服务发起：这一轮的授权身份是 owner，1 级以上的
// 人能批。
// 假 agent 只记下收到什么：「交给 agent，审批照旧等」只说明本插件不截下、不结算它；真的 agent 把这样的消息叠进在等审批的那一轮
// （这批工具之后插进去）或排在它之后，在等的审批不撤销（见插件文档「应答」一节）。
// ════════════════════════════════════════════════════════════

/** 机器人账号甲与乙 */
const SELF = '10000';
const SELF_B = '10001';
const OWNER_QQ = { platform: 'onebot', userId: '99999' };
const OWNER_DM = `onebot:${SELF}:private:${OWNER_QQ.userId}`;
/** 她与账号乙的私聊 */
const OWNER_DM_B = `onebot:${SELF_B}:private:${OWNER_QQ.userId}`;
const GROUP_ID = '20001';
const GROUP = `onebot:${SELF}:group:${GROUP_ID}`;
/** 同一个群，经账号乙 */
const GROUP_B = `onebot:${SELF_B}:group:${GROUP_ID}`;
/** 群号恰好是 owner 的 QQ 号的群：会话 id 里的目标与 owner 私聊的相同 */
const OWNER_NUMBER_GROUP = `onebot:${SELF}:group:${OWNER_QQ.userId}`;
/** 机器人账号自己 */
const BOT = { platform: 'onebot', userId: SELF };
const MEMBER_ID = '30001';
/** 0 级群友（缺省等级）与 1 级群友 */
const L0 = { platform: 'onebot', userId: MEMBER_ID };
const L1 = { platform: 'onebot', userId: '30002' };
const PROBE = 'zz_confirm_probe';
const WAIT_MS = 300_000;
/** 覆盖审批的在场都失效之后的重连宽限 */
const GRACE_MS = 30_000;
const MINUTE = 60_000;

/** 子任务那一轮的入站回合：派它的那一轮的授权身份是 owner */
const DISPATCHED: ToolCallRequest['inbound'] = { source: 'subtask', fromTurn: { platform: 'onebot', actor: OWNER_QQ } };

/** 一条群消息的这些消息段经 OneBot 适配器解析出的正文 */
const parsed = (message: Array<{ type: string; data: Record<string, string> }>) =>
  new OneBotV11().parseMessageEvent(
    { time: 0, post_type: 'message', message_type: 'group', self_id: Number(SELF), message },
    SELF,
  )?.text ?? '';
/**
 * QQ 客户端引用一条消息回复时，在正文开头自动插一个对机器人的 @：这样一条入站（引用段、对机器人账号的 @、空格加 text）解析出的
 * 正文
 */
const quotingWithAt = (text: string) =>
  parsed([
    { type: 'reply', data: { id: 'm1' } },
    { type: 'at', data: { qq: SELF } },
    { type: 'text', data: { text: ` ${text}` } },
  ]);
/** 正文中间有一个对机器人的 @：before、对机器人账号的 @、after 解析出的正文 */
const atInside = (before: string, after: string) =>
  parsed([
    { type: 'text', data: { text: before } },
    { type: 'at', data: { qq: SELF } },
    { type: 'text', data: { text: after } },
  ]);

/** 审批服务回给模型的话（见 plugin-session-server 的 approvals.ts） */
const ABSENT = '没人在场';
/** 本插件的话（字典原文） */
const REQUEST = '需要你批准';
const WINDOW_REQUEST = '需要批准：';
const ALREADY_SETTLED = '这张已经处理过';
const ANSWER_ELSEWHERE = '这条审批无法在这里应答';

const apps: App[] = [];
const homes: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** 让经入站事件进来、不等待的相位链执行完毕（setImmediate 不在假时钟内） */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

/** 群消息上的字段：会话 id 按 OneBot 的写法拆出机器人账号与群号 */
function group(sessionId = GROUP): Partial<IncomingMessage> {
  const [, selfId, , groupId] = sessionId.split(':');
  return { sessionId, sessionType: 'group', selfId, groupId };
}

/**
 * declared 为假时适配器不声明会话类型：私聊的一对一是推断出来的。deliver 给出平台对一条出站（带它的平台消息 id）的
 * 投递结果；owners 是配置里的 owner；rooms 是预置进会话表的房间（会话 id → 名字）；swallowGroup 为真时触发相位吞掉
 * 群消息（如没点名、没被挑中的群聊）；commitFails 给了时记忆后端的整批写入在它为真时失败（磁盘满、后端出错）
 */
async function setup({
  declared = true,
  deliver = id => ({ ok: true, messageIds: [id] }),
  owners = [OWNER_QQ],
  rooms = { [OWNER_DM]: 'owner', [GROUP]: '读书会', [OWNER_NUMBER_GROUP]: '群' },
  swallowGroup = false,
  commitFails,
}: {
  declared?: boolean;
  deliver?: (id: string, message: OutgoingMessage) => OutboundDeliveryResult | Promise<OutboundDeliveryResult>;
  owners?: Array<{ platform: string; userId: string }>;
  rooms?: Record<string, string>;
  swallowGroup?: boolean;
  commitFails?: () => boolean;
} = {}) {
  const { app } = hostedApp({ owners });
  apps.push(app);
  const home = mkdtempSync(join(tmpdir(), 'aalis-chat-approval-'));
  homes.push(home);
  const { state } = provideHostPaths(app, home);
  await registerHubs(app);
  const host = app.bind({ provide, events, tools, memory, authority, sessionManager, approvals });
  host.provide.use(storage, memoryStorage(new Map()));
  // 房间要在会话管理读表之前预置进记忆后端
  await app.plugin(memoryInMemoryPlugin);
  await seedRooms(host.memory.use, rooms);
  if (commitFails) {
    // 在内存版之上另提供一个优先的记忆后端：整批写入先问 commitFails，别的照转给内存版
    const inner = host.memory.list().find(p => p.id === memoryInMemoryPlugin.name)!.use;
    const commitMetadata: MemoryService['commitMetadata'] = async ops => {
      if (commitFails()) throw new Error('<写盘失败>');
      return inner.commitMetadata(ops);
    };
    host.provide.use(memory, wrapMemory(inner, { commitMetadata }), { priority: 0 });
  }

  /** 平台收下的出站，各带平台给的消息 id */
  const outbound: Array<{ message: OutgoingMessage; id: string }> = [];
  const adapterPlugin = definePlugin({
    name: '@test/chat-adapter',
    uses: { provide, events, sessionManager: optional(sessionManager) },
    apply: ({ provide, events, sessionManager }) => {
      /** 按会话记录认领：会话管理里记下的 onebot 房间（根会话） */
      const owns = (id: string) =>
        sessionManager.present && roomAddressOf(sessionManager.use.getSession(id))?.platform === 'onebot';
      provide.use(platform, {
        adapterName: 'chat',
        platform: 'onebot',
        ...(declared
          ? {
              sessionTypes: [
                { name: 'group', multiParty: true },
                { name: 'private', multiParty: false },
              ],
            }
          : {}),
        getConnections: () => [],
        sendMessage: async () => {},
        canHandle: owns,
      });
      events.use.on('outbound:message', message => {
        if (message.delivery || !owns(message.sessionId)) return;
        const id = `m${outbound.length + 1}`;
        outbound.push({ message, id });
        message.delivery = Promise.resolve(deliver(id, message));
      });
    },
  });
  /** agent 收到的入站 */
  const received: IncomingMessage[] = [];
  const agentPlugin = definePlugin({
    name: '@test/agent',
    uses: { provide },
    apply: ({ provide }) => {
      provide.use(agent, {
        abort: () => false,
        arrive: async () => undefined,
        // 删会话交给它的清理：没有回合要停，直接跑
        clearing: (_ids: readonly string[], run: () => Promise<void>) => run(),
        handleMessage: async (message: IncomingMessage) => {
          received.push(message);
        },
      } as never);
    },
  });
  const triggerPlugin = definePlugin({
    name: '@test/trigger',
    uses: { hooks },
    apply: ({ hooks }) => {
      hooks.use.middleware(INBOUND_PHASE.TRIGGER, async (data, next) => {
        if (swallowGroup && data.message.sessionType === 'group') return;
        await next();
      });
    },
  });
  const surfaces: Record<string, ApprovalSurface> = {};
  const otherSurfacePlugin = definePlugin({
    name: '@test/other-surface',
    uses: { approvals },
    apply: ({ approvals }) => {
      surfaces.other = approvals.use.registerSurface('other');
    },
  });
  const plugins = [
    toolsPlugin,
    authorityPlugin,
    sessionManagerPlugin,
    sessionSettingsPlugin,
    sessionServerPlugin,
    gatewayPlugin,
    adapterPlugin,
    agentPlugin,
    triggerPlugin,
    otherSurfacePlugin,
    chatApprovalPlugin,
  ];
  await Promise.all(plugins.map(definition => app.plugin(definition, {})));
  await pluginsSettled(app);
  for (const { name } of plugins) {
    const state = app.plugins.getPlugin(name)?.state;
    if (state !== 'active') throw new Error(`${name} 未激活（state=${state}）`);
  }
  host.authority.use.setUserLevel(L1, 1);

  let runs = 0;
  host.tools.use.register({
    policy: { level: 0, confirm: true },
    display: { kind: 'command', fields: { command: 'command' } },
    definition: {
      type: 'function',
      function: {
        name: PROBE,
        description: '探针',
        parameters: { type: 'object', properties: { command: { type: 'string' } } },
      },
    },
    handler: async () => {
      runs++;
      return 'ran';
    },
  });

  let seq = 0;
  /** owner 在 QQ 上经账号甲发一条（缺省在私聊，经网关的整条入站链）；over 改写消息上的字段 */
  const say = async (content: string, over: Partial<IncomingMessage> = {}) => {
    const message: IncomingMessage = {
      content,
      sessionId: OWNER_DM,
      platform: OWNER_QQ.platform,
      sessionType: 'private',
      selfId: SELF,
      userId: OWNER_QQ.userId,
      messageId: `in-${++seq}`,
      ...over,
    };
    await host.events.use.emit('inbound:message', message);
    await settle();
    return message;
  };
  /** 引用平台消息 quoted 回复 */
  const reply = (content: string, quoted: string, over: Partial<IncomingMessage> = {}) =>
    say(content, { replyTo: { messageId: quoted }, ...over });
  /**
   * 这一轮调确认探针：这一轮的授权身份是 actor，发言者是他；inbound 是这一轮的入站回合（缺省是人亲手发来的）。box 在调用结束时
   * 拿到结果
   */
  const run = (
    args: Record<string, unknown>,
    actor: { platform: string; userId: string },
    sessionId: string,
    inbound: ToolCallRequest['inbound'] = {},
    signal?: AbortSignal,
  ) => {
    seq++;
    const ctx: ToolCallRequest = {
      sessionId,
      platform: actor.platform,
      userId: actor.userId,
      actor,
      inbound,
      turnId: `turn-${seq}`,
      callId: `call-${seq}`,
      ...(signal && { signal }),
    };
    const box: { content?: string } = {};
    const result = host.tools.use.execute(PROBE, args, ctx).then(r => {
      box.content = r.content;
      return r.content;
    });
    return Object.assign(box, { result });
  };
  /** 这一轮调确认探针：who 在 sessionId 里亲手发起（缺省是 owner 在私聊里） */
  const call = (args: Record<string, unknown> = { command: 'rm -rf build' }, who = OWNER_QQ, sessionId = OWNER_DM) =>
    run(args, who, sessionId);
  /**
   * 这一轮在 sessionId 里（缺省是群里）发起一张不是只有 owner 能批的审批，直接交给审批服务：这一轮的授权身份是 owner，1 级以上的
   * 人能批；卡上的工具与事实按确认探针的展示种类取。box 在结算时拿到结局
   */
  const ask = (sessionId = GROUP, args: Record<string, unknown> = { command: 'ls build' }) => {
    const box: { outcome?: ApprovalOutcome } = {};
    const result = host.approvals.use
      .request({
        sessionId,
        origin: { kind: 'hand', actor: OWNER_QQ },
        tool: PROBE,
        args,
        rule: '1 级以上能批',
        canAnswer: who => host.authority.use.meetsLevel(who, 1),
        ownerOnly: false,
      })
      .then(outcome => {
        box.outcome = outcome;
        return outcome;
      });
    return Object.assign(box, { result });
  };
  /** 在 parent 下建一个名为 name 的子任务，交回它的会话 id */
  const subtask = async (parent: string, name: string) =>
    (await host.sessionManager.use.createChildSession(parent, { name })).id;
  /** 推到私聊的审批消息 */
  const requests = () => outbound.filter(({ message }) => message.content.includes(REQUEST));
  /** 等第 n 条审批消息推到私聊 */
  const requested = async (n = 1) => {
    await vi.waitFor(() => expect(requests()).toHaveLength(n));
    return requests()[n - 1];
  };
  /** 发在群窗口 sessionId 里的审批消息 */
  const posts = (sessionId = GROUP) =>
    outbound.filter(({ message }) => message.sessionId === sessionId && message.content.includes(WINDOW_REQUEST));
  /** 等第 n 条审批消息发在群窗口 sessionId 里 */
  const posted = async (n = 1, sessionId = GROUP) => {
    await vi.waitFor(() => expect(posts(sessionId)).toHaveLength(n));
    return posts(sessionId)[n - 1];
  };
  /** 发出的、含 text 的消息正文（给了 sessionId 的只看发到那里的） */
  const lines = (text: string, sessionId?: string) =>
    outbound
      .filter(({ message }) => sessionId === undefined || message.sessionId === sessionId)
      .map(({ message }) => message.content)
      .filter(c => c.includes(text));
  /** owner 在另一个审批面上接入的客户端，覆盖全部会话；got 是推给它的审批 */
  const elsewhere = () => {
    const got: Approval[] = [];
    const attendance = surfaces.other.attend(OWNER_QQ, {
      requested: approval => void got.push(approval),
      settled() {},
    });
    return Object.assign(attendance, { got });
  };
  /** 这张审批结算时的应答人：审计里它的决定那一行记下的 */
  const responder = (approvalId: string) =>
    vi.waitFor(() => {
      const decision = readFileSync(join(state, 'audit', 'approvals.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as { type: string; id: string; responder?: unknown })
        .find(record => record.type === 'decision' && record.id === approvalId);
      if (!decision) throw new Error(`审计里还没有 ${approvalId} 的决定`);
      return decision.responder;
    });
  return {
    app,
    host,
    say,
    reply,
    call,
    ask,
    run,
    subtask,
    requested,
    requests,
    posted,
    posts,
    lines,
    elsewhere,
    responder,
    outbound,
    received,
    runs: () => runs,
  };
}

/**
 * 审批服务是只记接入的替身。会话表里预置群（旧写法 id），owner 与账号甲的私聊由用例找或建。替身的在场只看最近一次在场上报
 * 是不是在 presenceMs 之内。emit 发一条入站（缺省是 owner 经账号甲在私聊里说的），等相位链执行完毕
 */
async function stubbed(presenceMs = 10 * MINUTE) {
  const { app } = hostedApp({ owners: [OWNER_QQ] });
  apps.push(app);
  await registerHubs(app);
  app.bind({ provide }).provide.use(storage, memoryStorage(new Map()));
  await app.plugin(memoryInMemoryPlugin);
  await seedRooms(app.bind({ memory }).memory.use, { [GROUP]: '读书会' });
  const adapterPlugin = definePlugin({
    name: '@test/chat-adapter',
    uses: { provide },
    apply: ({ provide }) => {
      provide.use(platform, {
        adapterName: 'chat',
        platform: 'onebot',
        sessionTypes: [
          { name: 'group', multiParty: true },
          { name: 'private', multiParty: false },
        ],
        getConnections: () => [],
        sendMessage: async () => {},
        canHandle: id => id.startsWith('onebot:'),
      });
    },
  });
  const attended: Array<{ who: unknown; scope: unknown; presence: boolean[]; left: boolean }> = [];
  const approvalsPlugin = definePlugin({
    name: '@test/approvals',
    uses: { provide },
    apply: ({ provide }) => {
      provide.use(approvals, {
        request: () => new Promise(() => {}),
        list: () => [],
        attachSurface: () => ({
          attend: (who, _sink, scope) => {
            const entry = { who, scope, presence: [] as boolean[], left: false };
            attended.push(entry);
            let until = 0;
            return {
              presence: active => {
                entry.presence.push(active);
                until = active ? Date.now() + presenceMs : 0;
              },
              undelivered() {},
              present: () => Date.now() < until,
              respond: () => ({ ok: true }),
              leave() {
                entry.left = true;
              },
            };
          },
          detach() {},
        }),
      });
    },
  });
  const plugins = [authorityPlugin, gatewayPlugin, adapterPlugin, approvalsPlugin, chatApprovalPlugin];
  await Promise.all(plugins.map(definition => app.plugin(definition, {})));
  await app.plugin(sessionManagerPlugin, {});
  for (const { name } of [...plugins, sessionManagerPlugin]) {
    expect(app.plugins.getPlugin(name)?.state, name).toBe('active');
  }
  const host = app.bind({ events, sessionManager });
  let seq = 0;
  const emit = async (over: Partial<IncomingMessage>) => {
    await host.events.use.emit('inbound:message', {
      content: '在吗',
      sessionId: OWNER_DM,
      platform: OWNER_QQ.platform,
      selfId: SELF,
      userId: OWNER_QQ.userId,
      messageId: `in-${++seq}`,
      ...over,
    });
    await settle();
  };
  return { emit, attended, sm: host.sessionManager.use };
}

/** 收集 run 期间逃逸成进程级未处理拒绝的错误 */
async function escapedDuring(run: () => Promise<void>): Promise<string[]> {
  const escaped: string[] = [];
  const onEscape = (err: unknown) => void escaped.push(String(err));
  process.on('unhandledRejection', onEscape);
  try {
    await run();
    await settle();
  } finally {
    process.off('unhandledRejection', onEscape);
  }
  return escaped;
}

describe('推送', () => {
  it('owner 私聊里发起需要确认的工具：私聊收到一条审批消息，含工具名、来源与事实，参数里的标记逐字按纯文字发', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const command = 'echo <at id="1">x</at> <image url="http://127.0.0.1:9/x.png"/>';
    s.call({ command });
    const { message } = await s.requested();
    expect(message).toMatchObject({ sessionId: OWNER_DM, source: 'system' });
    expect(message.markup, '不设 markup：适配器不解析正文里的标记').toBeUndefined();
    expect(message.content).toContain(PROBE);
    expect(message.content).toContain(`来源：私聊 ${OWNER_QQ.userId}（owner）`);
    expect(message.content).toContain(command);
  });

  it('owner 在群里发起需要确认的工具：推到她与同一个机器人账号的私聊，来源一行写群与群号；群里不出这条', async () => {
    const s = await setup();
    await s.say('帮我清一下', group());
    s.call(undefined, OWNER_QQ, GROUP);
    const { message } = await s.requested();
    expect(message.sessionId).toBe(OWNER_DM);
    expect(message.content).toContain(`来源：群 ${GROUP_ID}（读书会）`);
    expect(s.outbound.filter(({ message }) => message.sessionId === GROUP)).toEqual([]);
  });

  it('群名里的换行不另起一行：卡上只有一行来源，种类与群号在名字前面', async () => {
    const s = await setup({ rooms: { [OWNER_DM]: 'owner', [GROUP]: `x）\n来源：私聊 ${OWNER_QQ.userId}（` } });
    await s.say('帮我清一下', group());
    s.call(undefined, OWNER_QQ, GROUP);
    const { message } = await s.requested();
    expect(message.content.split('\n').filter(line => line.startsWith('来源：'))).toEqual([
      `来源：群 ${GROUP_ID}（x） 来源：私聊 ${OWNER_QQ.userId}（）`,
    ]);
  });

  it('群里 owner 那一轮派的子任务里发起需要确认的工具：推到她的私聊，来源一行之后紧跟「子任务：」一行，群里与子会话都不出这条；引用它回「同意」即执行；群里主会话发起的没有这一行', async () => {
    const s = await setup();
    await s.say('帮我清一下', group());
    const child = await s.subtask(GROUP, '整理资料');
    const r = s.run({ command: 'rm -rf build' }, OWNER_QQ, child, DISPATCHED);
    const { message, id } = await s.requested();
    expect(message.sessionId).toBe(OWNER_DM);
    expect(message.content.split('\n').slice(0, 3)).toEqual([
      `${REQUEST}：${PROBE}`,
      `来源：群 ${GROUP_ID}（读书会）`,
      '子任务：整理资料',
    ]);
    expect(s.outbound.filter(({ message }) => [GROUP, child].includes(message.sessionId))).toEqual([]);
    await s.reply('同意', id);
    expect(await r.result).toBe('ran');

    s.call(undefined, OWNER_QQ, GROUP);
    const main = await s.requested(2);
    expect(main.message.content).not.toContain('子任务：');
  });

  it('子任务名里的换行不另起一行：以「来源：」开头的只有窗口那一行，「子任务：」一行里换行换成空格', async () => {
    const s = await setup();
    await s.say('帮我清一下', group());
    const child = await s.subtask(GROUP, `x\n来源：私聊 ${OWNER_QQ.userId}`);
    s.run({ command: 'rm -rf build' }, OWNER_QQ, child, DISPATCHED);
    const lines = (await s.requested()).message.content.split('\n');
    expect(lines.filter(line => line.startsWith('来源：'))).toEqual([`来源：群 ${GROUP_ID}（读书会）`]);
    expect(lines.filter(line => line.startsWith('子任务：'))).toEqual([`子任务：x 来源：私聊 ${OWNER_QQ.userId}`]);
  });

  it('子任务名过长：与事实一样保留首尾，写明省略了多少字', async () => {
    const s = await setup();
    await s.say('帮我清一下', group());
    const child = await s.subtask(GROUP, `${'甲'.repeat(2500)}${'乙'.repeat(2500)}`);
    s.run({ command: 'rm -rf build' }, OWNER_QQ, child, DISPATCHED);
    const lines = (await s.requested()).message.content.split('\n');
    expect(lines.filter(line => line.startsWith('子任务：'))).toEqual([
      `子任务：${'甲'.repeat(250)}…（省略 4,500 字）…${'乙'.repeat(250)}`,
    ]);
  });

  it('会话管理里没有她与这个账号的私聊：不推到 IM，别的审批面照常收到', async () => {
    const s = await setup({ rooms: { [GROUP]: '读书会' } });
    const other = s.elsewhere();
    other.presence(true);
    await s.say('帮我清一下', group());
    s.call(undefined, OWNER_QQ, GROUP);
    await vi.waitFor(() => expect(other.got).toHaveLength(1));
    await settle();
    expect(s.requests()).toEqual([]);
  });
});

describe('应答：引用那条审批消息回复', () => {
  it('回「同意」：工具执行，这条回复不交给 agent', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const r = s.call();
    const { id } = await s.requested();
    expect(s.runs(), '批准之前不得执行').toBe(0);
    const answer = await s.reply('同意', id);
    expect(await r.result).toBe('ran');
    expect(s.runs()).toBe(1);
    expect(s.received.map(m => m.messageId)).not.toContain(answer.messageId);
  });

  it('回复开头带 QQ 客户端自动插的对她的 @（适配器写下的 <at self> 标记）：照样算「同意」，这条回复不交给 agent', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const r = s.call();
    const { id } = await s.requested();
    const answer = await s.reply(quotingWithAt('同意'), id);
    expect(s.received.map(m => m.messageId)).not.toContain(answer.messageId);
    expect(await r.result).toBe('ran');
  });

  it('群里发起的：在私聊里引用回「同意」，群里那一轮的工具执行；她在群里说「同意」不截下、不回提示，照常交给 agent', async () => {
    const s = await setup();
    await s.say('帮我清一下', group());
    const r = s.call(undefined, OWNER_QQ, GROUP);
    const { id } = await s.requested();
    const before = s.outbound.length;
    const inGroup = await s.say('同意', group());
    expect(s.received.map(m => m.messageId)).toContain(inGroup.messageId);
    expect(s.outbound, '不回提示').toHaveLength(before);
    expect(r.content).toBeUndefined();
    await s.reply('同意', id);
    expect(await r.result).toBe('ran');
  });

  it('回「拒绝 太危险」：不执行，模型收到拒绝与说明', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const r = s.call();
    const { id } = await s.requested();
    await s.reply('拒绝 太危险', id);
    const out = await r.result;
    expect(s.runs()).toBe(0);
    expect(out).toContain('被拒绝了，说明：「太危险');
  });

  it('回「拒绝，为什么要删这些？」：算拒绝，原因原样转给模型，结尾的问号也在', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const r = s.call();
    const { id } = await s.requested();
    await s.reply('拒绝，为什么要删这些？', id);
    await vi.waitFor(() => expect(r.content).toContain('被拒绝了，说明：「为什么要删这些？」。'));
    expect(s.runs()).toBe(0);
  });

  it('回 300 字的拒绝原因：照样算拒绝，原因整段转给模型', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const r = s.call();
    const { id } = await s.requested();
    const reason = '先别删'.repeat(100);
    await s.reply(`拒绝 ${reason}`, id);
    await vi.waitFor(() => expect(r.content).toContain(`被拒绝了，说明：「${reason}」。`));
    expect(s.runs()).toBe(0);
  });

  it('拒绝的说明中间带对她的 @：只有开头的 @ 不算正文，说明里的照原样转给模型', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const r = s.call();
    const { id } = await s.requested();
    const text = atInside('拒绝 先问', '再删');
    await s.reply(text, id);
    const { error } = JSON.parse(await r.result) as { error: string };
    expect(error).toContain(`被拒绝了，说明：「${text.slice('拒绝 '.length)}」。`);
    expect(s.runs()).toBe(0);
  });

  it.each([
    '同意。',
    '  同意！',
    '同意？',
    'Approve.',
  ])('首尾的空白与标点不论、英文不分大小写：「%s」也算批准', async text => {
    const s = await setup();
    await s.say('帮我清一下');
    const r = s.call();
    const { id } = await s.requested();
    await s.reply(text, id);
    expect(await r.result).toBe('ran');
  });

  it('A 结算后紧接推出 B：引用 A 的回复不批 B，回「这张已经处理过」；引用 B 的才批 B', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const a = s.call();
    const first = await s.requested();
    await s.reply('同意', first.id);
    expect(await a.result).toBe('ran');
    const b = s.call();
    const second = await s.requested(2);
    await s.reply('同意', first.id);
    expect(s.lines(ALREADY_SETTLED)).toHaveLength(1);
    expect(b.content).toBeUndefined();
    expect(s.runs()).toBe(1);
    await s.reply('同意', second.id);
    expect(await b.result).toBe('ran');
  });

  it('同一个入站消息 id 重复到达：只应答一次，重复的静默吞掉', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const r = s.call();
    const { id } = await s.requested();
    await s.reply('同意', id, { messageId: 'in-dup' });
    expect(await r.result).toBe('ran');
    const before = s.outbound.length;
    await s.reply('同意', id, { messageId: 'in-dup' });
    expect(s.outbound, '重复的不回任何话').toHaveLength(before);
    expect(s.received.map(m => m.messageId)).not.toContain('in-dup');
  });

  it.each([
    '同意',
    '拒绝 太危险',
    '拒绝了他的邀请',
    '等一下，我先看看',
  ])('有审批在等时没引用审批消息的「%s」：不截下、不回提示，照常交给这一轮，审批照旧等', async text => {
    const s = await setup();
    await s.say('帮我清一下');
    const r = s.call();
    await s.requested();
    const before = s.outbound.length;
    const said = await s.say(text);
    expect(s.received.map(m => m.messageId)).toContain(said.messageId);
    expect(s.outbound, '不回提示').toHaveLength(before);
    expect(r.content).toBeUndefined();
    expect(s.runs()).toBe(0);
  });

  it('引用审批消息、很长的一串空白后跟一个字：不是应答，不卡住入站', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    s.call();
    const { id } = await s.requested();
    const started = performance.now();
    const long = await s.reply(`a${' '.repeat(100_000)}x`, id);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(s.received.map(m => m.messageId)).toContain(long.messageId);
  });

  it.each([
    '同意吗？',
    'denylist',
    '同意不了',
    '同意之前先说明一下',
    '先别批',
    // 对她的 @ 不在开头：照样是正文
    atInside('同意', ''),
  ])('引用审批消息、但不是应答词的「%s」：不批，照常交给这一轮，审批照旧等', async text => {
    const s = await setup();
    await s.say('帮我清一下');
    const r = s.call();
    const { id } = await s.requested();
    const before = s.outbound.length;
    const said = await s.reply(text, id);
    expect(s.received.map(m => m.messageId)).toContain(said.messageId);
    expect(s.outbound, '不回提示').toHaveLength(before);
    expect(r.content).toBeUndefined();
    expect(s.runs()).toBe(0);
  });

  it('送达了但平台没给消息 id：私聊里补一句这里无法应答；之后引用它回「同意」认不出引用，照常交给这一轮、不回提示，审批照旧等', async () => {
    const s = await setup({ deliver: () => ({ ok: true }) });
    await s.say('帮我清一下');
    const r = s.call();
    const { id } = await s.requested();
    await vi.waitFor(() => expect(s.lines(ANSWER_ELSEWHERE)).toHaveLength(1));
    const before = s.outbound.length;
    const answer = await s.reply('同意', id);
    expect(s.outbound, '不回提示').toHaveLength(before);
    expect(r.content).toBeUndefined();
    expect(s.received.map(m => m.messageId)).toContain(answer.messageId);
  });

  it('带 source 的注入引用审批消息回「同意」：不是 owner 亲手发的，不批', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const r = s.call();
    const { id } = await s.requested();
    await s.reply('同意', id, { source: 'system' });
    expect(r.content).toBeUndefined();
    expect(s.runs()).toBe(0);
  });

  it('一对一窗口的对端不是发言者（机器人账号登记成了 owner，实现端上报了它自己发的消息）：引用审批消息的「同意」不认', async () => {
    const s = await setup({ owners: [OWNER_QQ, BOT] });
    await s.say('帮我清一下');
    const r = s.call();
    const { id } = await s.requested();
    const echoed = await s.reply('同意', id, BOT);
    expect(r.content).toBeUndefined();
    expect(s.runs()).toBe(0);
    expect(s.received.map(m => m.messageId)).toContain(echoed.messageId);
  });

  it('群号恰好是 owner 的 QQ 号的群不是她的私聊：群里发起的推到她的私聊、不推进群里；在群里引用审批消息回「同意」不批，照常交给 agent', async () => {
    const s = await setup();
    const inGroup = group(OWNER_NUMBER_GROUP);
    await s.say('帮我清一下', inGroup);
    const r = s.call(undefined, OWNER_QQ, OWNER_NUMBER_GROUP);
    const { id, message } = await s.requested();
    expect(message.sessionId).toBe(OWNER_DM);
    expect(s.outbound.filter(({ message }) => message.sessionId === OWNER_NUMBER_GROUP)).toEqual([]);
    const quoted = await s.reply('同意', id, inGroup);
    expect(r.content).toBeUndefined();
    expect(s.runs()).toBe(0);
    expect(s.received.map(m => m.messageId)).toContain(quoted.messageId);
  });
});

describe('接入与在场', () => {
  it('她只在群里亲手说过话、没点名被触发器吞掉的也算：私聊这一面在场；带 source 的注入与别人的话不算', async () => {
    const s = await setup({ swallowGroup: true });
    await s.say('别人说的', { ...group(), userId: MEMBER_ID });
    await s.say('定时任务的提醒', { ...group(), source: 'scheduler' });
    const before = s.call(undefined, OWNER_QQ, GROUP);
    expect(await before.result).toContain(ABSENT);

    const chat = await s.say('随口一句', group());
    expect(
      s.received.map(m => m.messageId),
      '这句被触发相位吞掉了',
    ).not.toContain(chat.messageId);
    s.call(undefined, OWNER_QQ, GROUP);
    const { message } = await s.requested();
    expect(message.sessionId).toBe(OWNER_DM);
  });

  it('她第一次经账号乙在群里说话、会话管理里有她与乙的私聊：建接入、定下那个私聊，经乙发起的推到那里', async () => {
    const s = await setup({ rooms: { [OWNER_DM]: 'owner', [OWNER_DM_B]: 'owner', [GROUP_B]: '读书会' } });
    await s.say('帮我清一下', group(GROUP_B));
    s.call(undefined, OWNER_QQ, GROUP_B);
    const { message } = await s.requested();
    expect(message.sessionId).toBe(OWNER_DM_B);
  });

  it('她与这个账号的私聊会话删掉之后再来私聊：适配器另建的新会话接替那一处，之后的审批推到新会话', async () => {
    const s = await setup();
    await s.say('在吗');
    const sm = s.host.sessionManager.use;
    await sm.deleteSession(OWNER_DM);
    // 适配器收到她的下一条私聊时按地址找或建：旧会话删了，另建一个新 id 的会话，等它落定再交出
    const dm = sm.openRoom(roomAddress(OWNER_DM)).id;
    expect(dm).not.toBe(OWNER_DM);
    expect(await sm.roomSettled(dm)).toBe(true);
    await s.say('又在了', { sessionId: dm });
    s.call(undefined, OWNER_QQ, dm);
    const { message } = await s.requested();
    expect(message.sessionId).toBe(dm);
  });

  it('私聊会话删掉之后，在另建的私聊会话里引用删除之前推来的审批卡回「同意」：认得出，工具执行，这条回复不交给 agent', async () => {
    const s = await setup();
    await s.say('帮我清一下', group());
    const r = s.call(undefined, OWNER_QQ, GROUP);
    const { id } = await s.requested();
    const sm = s.host.sessionManager.use;
    await sm.deleteSession(OWNER_DM);
    const dm = sm.openRoom(roomAddress(OWNER_DM)).id;
    expect(await sm.roomSettled(dm)).toBe(true);
    const answer = await s.reply('同意', id, { sessionId: dm });
    await vi.waitFor(() => expect(s.runs()).toBe(1));
    expect(await r.result).toBe('ran');
    expect(s.received.map(m => m.messageId)).not.toContain(answer.messageId);
  });

  it('私聊会话删掉之后、她再私聊之前：只有她能批的审批照样推到她与这个账号的私聊，那里还没有会话就按地址另建', async () => {
    const s = await setup();
    await s.say('帮我清一下', group());
    const sm = s.host.sessionManager.use;
    await sm.deleteSession(OWNER_DM);
    const r = s.call(undefined, OWNER_QQ, GROUP);
    const { message, id } = await s.requested();
    const dm = sm.findRoom(roomAddress(OWNER_DM))?.id;
    expect(dm).toBeDefined();
    expect(dm).not.toBe(OWNER_DM);
    expect(message.sessionId).toBe(dm);
    await s.reply('同意', id, { sessionId: dm });
    expect(await r.result).toBe('ran');
  });

  it('私聊会话删掉之后，删除之前推到那里的卡等满时限：过期那一行发到她与这个账号此刻的私聊', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下', group());
    const r = s.call(undefined, OWNER_QQ, GROUP);
    await s.requested();
    const sm = s.host.sessionManager.use;
    await sm.deleteSession(OWNER_DM);
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect(await r.result).toContain('300 秒');
    await vi.waitFor(() => expect(s.lines('已过期')).toHaveLength(1));
    const dm = sm.findRoom(roomAddress(OWNER_DM))?.id;
    expect(dm).not.toBe(OWNER_DM);
    expect(s.lines('已过期', dm)).toHaveLength(1);
  });

  it('只与账号甲有私聊时经乙说话不建接入，经乙发起的不推到甲；之后她私聊乙，第一条消息即建', async () => {
    const s = await setup({ rooms: { [OWNER_DM]: 'owner', [GROUP_B]: '读书会' } });
    await s.say('帮我清一下', group(GROUP_B));
    const before = s.call(undefined, OWNER_QQ, GROUP_B);
    expect(await before.result).toContain(ABSENT);
    expect(s.requests()).toEqual([]);

    // 适配器收到第一条私聊时先找或建会话，等它落定再交出这条消息
    const sm = s.host.sessionManager.use;
    const dm = sm.openRoom(roomAddress(OWNER_DM_B)).id;
    expect(await sm.roomSettled(dm)).toBe(true);
    await s.say('在吗', { sessionId: dm, selfId: SELF_B });
    s.call(undefined, OWNER_QQ, GROUP_B);
    const { message } = await s.requested();
    expect(message.sessionId).toBe(dm);
  });

  it('她第一次私聊这个账号：适配器交出第一条消息之前已找或建会话、等它落定，这一条即建接入、上报在场', async () => {
    const s = await stubbed();
    const { id } = s.sm.openRoom(roomAddress(OWNER_DM));
    expect(await s.sm.roomSettled(id)).toBe(true);
    await s.emit({ sessionId: id, sessionType: 'private' });
    expect(s.attended).toEqual([{ who: OWNER_QQ, scope: { selfId: SELF }, presence: [true], left: false }]);
  });

  it('WebUI 与终端的 owner 身份发的消息不建 IM 接入、不算在场；从 WebUI 往她的私聊插话发起的也不推到私聊', async () => {
    const s = await setup();
    const fromHost = { sessionType: undefined, selfId: undefined, userId: 'console' };
    await s.say('从网页插一句', { ...fromHost, platform: 'webui' });
    await s.say('从终端插一句', { ...fromHost, platform: 'cli' });
    const fromWebui = s.call(undefined, { platform: 'webui', userId: 'console' });
    expect(await fromWebui.result).toContain(ABSENT);

    await s.say('我在');
    const again = s.call(undefined, { platform: 'webui', userId: 'console' });
    expect(await again.result).toContain(ABSENT);
    expect(s.requests()).toEqual([]);
    s.call();
    await s.requested();
  });

  it('适配器没声明会话类型、一对一是推断出来的：不建接入，按不在场拒', async () => {
    const s = await setup({ declared: false });
    await s.say('帮我清一下');
    const r = s.call();
    expect(await r.result).toContain(ABSENT);
    expect(s.requests()).toEqual([]);
  });

  it('在这里引用回审批也算亲手发言：第 9 分钟批了 A，第 16 分钟的 B 照常推到私聊', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下');
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const first = s.call();
    const { id } = await s.requested();
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    await s.reply('同意', id);
    expect(await first.result).toBe('ran');
    await vi.advanceTimersByTimeAsync(7 * MINUTE);
    s.call();
    await s.requested(2);
  });

  it('等满时限：私聊收到一行过期', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下');
    const r = s.call();
    await s.requested();
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect(await r.result).toContain('300 秒');
    await vi.waitFor(() => expect(s.lines('已过期')).toHaveLength(1));
    expect(s.lines('已过期')[0]).toContain(PROBE);
  });

  it('发起的回合被停下而撤销：送达过的私聊收到一行撤销', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const stop = new AbortController();
    const r = s.run({ command: 'rm -rf build' }, OWNER_QQ, OWNER_DM, {}, stop.signal);
    await s.requested();
    stop.abort();
    await r.result;
    await vi.waitFor(() => expect(s.lines('审批已撤销')).toHaveLength(1));
    expect(s.lines('审批已撤销')[0]).toContain(PROBE);
  });

  it('末行的剩余分钟数按审批的到期时刻算：推出两分半之后才补推到私聊的写 3 分钟', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const other = s.elsewhere();
    other.presence(true);
    s.call();
    await vi.waitFor(() => expect(other.got).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(2.5 * MINUTE);
    await s.say('我在');
    const { message } = await s.requested();
    expect(message.content).toContain('3 分钟内不回按过期');
  });

  it('墙钟已过到期时刻、等待的计时器还没到：补推的末行写 1 分钟，不写负数', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const other = s.elsewhere();
    other.presence(true);
    s.call();
    await vi.waitFor(() => expect(other.got).toHaveLength(1));
    vi.setSystemTime(Date.now() + 6 * MINUTE);
    await s.say('我在');
    const { message } = await s.requested();
    expect(message.content).toContain('；1 分钟内不回按过期');
  });
});

describe('没送达', () => {
  it('审批消息没送达：owner 在这里看不到它，不空等，宽限之后按不在场结', async () => {
    const s = await setup({ deliver: () => ({ ok: false, error: '发送失败' }) });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下');
    const r = s.call();
    await s.requested();
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    await vi.waitFor(() => expect(r.content).toEqual(expect.stringContaining(ABSENT)));
  });

  it('没送达之后她在宽限内再说话：这张补推到私聊、送达，引用它照常应答', async () => {
    let fail = true;
    const s = await setup({
      deliver: id => (fail ? { ok: false, error: '发送失败' } : { ok: true, messageIds: [id] }),
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下');
    const r = s.call();
    await s.requested();
    await settle();
    fail = false;
    await vi.advanceTimersByTimeAsync(GRACE_MS / 2);
    await s.say('我在');
    const { id } = await s.requested(2);
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    expect(r.content).toBeUndefined();
    await s.reply('同意', id);
    expect(await r.result).toBe('ran');
  });

  it('一张送达、一张没送达，她再说话：只补推没送达的那张，送达过的不再发', async () => {
    const s = await setup({
      deliver: id => (id === 'm2' ? { ok: false, error: '发送失败' } : { ok: true, messageIds: [id] }),
    });
    await s.say('帮我清一下');
    s.call({ command: 'rm -rf a' });
    await s.requested();
    s.call({ command: 'rm -rf b' }, OWNER_QQ, GROUP);
    await s.requested(2);
    await settle();
    await s.say('我在');
    await s.requested(3);
    await settle();
    const contents = s.requests().map(({ message }) => message.content);
    expect(contents.filter(c => c.includes('rm -rf a'))).toHaveLength(1);
    expect(contents.filter(c => c.includes('rm -rf b'))).toHaveLength(2);
  });

  it('一张送达、一张没送达：只有没送达的那张对她算没收到，宽限过后按不在场结；送达的那张照旧等，引用它照常应答', async () => {
    const s = await setup({
      deliver: id => (id === 'm2' ? { ok: false, error: '发送失败' } : { ok: true, messageIds: [id] }),
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下');
    const a = s.call({ command: 'rm -rf a' });
    const { id } = await s.requested();
    const b = s.call({ command: 'rm -rf b' }, OWNER_QQ, GROUP);
    await s.requested(2);
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    await vi.waitFor(() => expect(b.content).toEqual(expect.stringContaining(ABSENT)));
    expect(a.content).toBeUndefined();
    await s.reply('同意', id);
    expect(await a.result).toBe('ran');
  });

  it('一张送达、一张没送达之后别人在群里说话：她的接入还拿着这两张、不撤；两张等满时限过期时，私聊里为送达过的那张发一行过期', async () => {
    const s = await setup({
      deliver: id => (id === 'm2' ? { ok: false, error: '发送失败' } : { ok: true, messageIds: [id] }),
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const other = s.elsewhere();
    other.presence(true);
    await s.say('帮我清一下');
    const a = s.call({ command: 'rm -rf a' });
    await s.requested();
    s.call({ command: 'rm -rf b' }, OWNER_QQ, GROUP);
    await s.requested(2);
    await settle();
    await s.say('路过', { ...group(), userId: L0.userId });
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect(await a.result).toContain('300 秒');
    await settle();
    expect(s.lines('已过期')).toHaveLength(1);
  });

  it('过期那一行只发给送达过的：没送达的这张等满时限过期，私聊里不发', async () => {
    const s = await setup({ deliver: () => ({ ok: false, error: '发送失败' }) });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const other = s.elsewhere();
    other.presence(true);
    await s.say('帮我清一下');
    const r = s.call();
    await s.requested();
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect(await r.result).toContain('300 秒');
    await settle();
    expect(s.lines('已过期')).toEqual([]);
  });

  it('迟到的投递失败只为还在等的那张上报离开：已经在别处结了的 A 回执失败，不清掉随后送达的 B 的在场', async () => {
    let failFirst = () => {};
    const s = await setup({
      deliver: id =>
        id === 'm1'
          ? new Promise(resolve => {
              failFirst = () => resolve({ ok: false, error: '发送失败' });
            })
          : { ok: true, messageIds: [id] },
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下');
    const other = s.elsewhere();
    other.presence(true);
    const first = s.call();
    await s.requested();
    const [approval] = other.got;
    other.respond({ approvalId: approval.id, decision: 'approve', contentHash: approval.contentHash });
    expect(await first.result).toBe('ran');
    const second = s.call();
    await s.requested(2);
    await settle();
    other.leave();
    failFirst();
    await settle();
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    expect(second.content).toBeUndefined();
  });

  const unknown: Array<[string, () => OutboundDeliveryResult | Promise<OutboundDeliveryResult>]> = [
    ['适配器报结果未知', () => ({ ok: false, error: '回执超时', unconfirmed: true })],
    ['等满时限没等到回执', () => new Promise(() => {})],
  ];
  it.each(unknown)('%s：可能已经送达，不算没收到：她再说话不再发一张，宽限过后照旧等', async (_, deliver) => {
    const s = await setup({ deliver });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下');
    const r = s.call();
    await s.requested();
    await vi.advanceTimersByTimeAsync(DELIVERY_WAIT_MS);
    await s.say('我在');
    expect(s.requests()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    await settle();
    expect(r.content).toBeUndefined();
  });
});

describe('发不出去与停用', () => {
  /** 审批消息的回执先扣着：放行时回送达、不带消息 id（插件随后会补一句这里无法应答） */
  async function held() {
    const release: Array<() => void> = [];
    const s = await setup({ deliver: () => new Promise(resolve => release.push(() => resolve({ ok: true }))) });
    await s.say('帮我清一下');
    s.call();
    await s.requested();
    return {
      s,
      release: () => {
        for (const deliver of release.splice(0)) deliver();
      },
    };
  }

  it('推送等回执时停用网关：没有未处理的拒绝，之后不再往私聊发消息', async () => {
    const { s, release } = await held();
    const before = s.outbound.length;
    const escaped = await escapedDuring(async () => {
      await s.app.plugins.disable('@aalis/plugin-gateway');
      release();
    });
    expect(escaped).toEqual([]);
    expect(s.outbound).toHaveLength(before);
  });

  it('推送等回执时停用聊天审批：没有未处理的拒绝，之后不再往私聊发消息', async () => {
    const { s, release } = await held();
    const before = s.outbound.length;
    const escaped = await escapedDuring(async () => {
      await s.app.plugins.disable('@aalis/plugin-chat-approval');
      release();
    });
    expect(escaped).toEqual([]);
    expect(s.outbound).toHaveLength(before);
  });

  it('适配器的回执 reject：没有未处理的拒绝，按没送达处理，宽限之后按不在场结', async () => {
    const s = await setup({ deliver: () => Promise.reject(new Error('适配器出错')) });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下');
    const r = s.call();
    const escaped = await escapedDuring(async () => {
      await s.requested();
    });
    expect(escaped).toEqual([]);
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    await vi.waitFor(() => expect(r.content).toEqual(expect.stringContaining(ABSENT)));
  });

  it('私聊会话删掉之后推审批、按地址另建的会话记录写不进后端：不往那里发，按没送达处理，宽限之后按不在场结', async () => {
    let failing = false;
    const s = await setup({ commitFails: () => failing });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const sent: string[] = [];
    s.host.events.use.on('outbound:message', message => void sent.push(message.sessionId));
    await s.say('帮我清一下', group());
    const sm = s.host.sessionManager.use;
    await sm.deleteSession(OWNER_DM);
    failing = true;
    const r = s.call(undefined, OWNER_QQ, GROUP);
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    await vi.waitFor(() => expect(r.content).toEqual(expect.stringContaining(ABSENT)));
    expect(sm.findRoom(roomAddress(OWNER_DM))).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it('私聊会话删掉之后、平台适配器停用期间推审批：不建会话（不知道这个平台的类型声明），按没送达处理，宽限之后按不在场结', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下', group());
    const sm = s.host.sessionManager.use;
    await sm.deleteSession(OWNER_DM);
    await s.app.plugins.disable('@test/chat-adapter');
    const r = s.call(undefined, OWNER_QQ, GROUP);
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    await vi.waitFor(() => expect(r.content).toEqual(expect.stringContaining(ABSENT)));
    expect(sm.findRoom(roomAddress(OWNER_DM))).toBeUndefined();
    expect(s.requests()).toEqual([]);
  });
});

describe('群窗口：不是只有 owner 能批的审批发在发起它的群里', () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  /** who 在群窗口 sessionId 里亲手说话的字段 */
  const inGroup = (who: { userId: string }, sessionId = GROUP): Partial<IncomingMessage> => ({
    ...group(sessionId),
    userId: who.userId,
  });
  /** 应答人不能批时审批服务给的原因（见 plugin-session-server 的字典） */
  const CANNOT = '应答人不能批这一张';

  it('这一轮的授权身份是 owner，发起一张 1 级以上能批的审批：群里发一条审批消息，先列工具与参数，再写这一轮里有人自己做不了，末行是能做的人怎么回复；两个能批的人都在场也只发一条；WebUI 收到同一张，她的 IM 私聊不收', async () => {
    const s = await setup();
    const other = s.elsewhere();
    other.presence(true);
    await s.say('帮我看看', inGroup(OWNER_QQ));
    await s.say('我在', inGroup(L1));
    s.ask();
    const { message } = await s.posted();
    expect(message).toMatchObject({ sessionId: GROUP, source: 'system' });
    expect(message.markup).toBeUndefined();
    const { content } = message;
    expect(content.split('\n')).toEqual([
      `${WINDOW_REQUEST}${PROBE}`,
      '命令：ls build',
      '这一轮里有人自己做不了这件事。',
      expect.stringMatching(/^自己就能做这件事的人引用这条消息回复「同意」/),
    ]);
    expect(content, '发在这个群里，不写来源').not.toContain('来源：');
    await vi.waitFor(() => expect(other.got.map(approval => approval.tool)).toEqual([PROBE]));
    await settle();
    expect(s.posts()).toHaveLength(1);
    expect(s.requests(), '她的 IM 私聊不收不是只有 owner 能批的').toEqual([]);
  });

  it('在群里亲手说过话的 1 级群友引用它回「同意」：审批批准，批的人是他；这条回复不交给 agent', async () => {
    const s = await setup();
    await s.say('我在', inGroup(L1));
    const r = s.ask();
    const { id } = await s.posted();
    expect(r.outcome, '应答之前不结').toBeUndefined();
    const answer = await s.reply('同意', id, inGroup(L1));
    const outcome = await r.result;
    expect(outcome.approved).toBe(true);
    expect(await s.responder(outcome.approvalId)).toEqual(L1);
    expect(s.received.map(m => m.messageId)).not.toContain(answer.messageId);
  });

  it('1 级群友引用它回复、开头带 QQ 客户端自动插的对她的 @：照样算他的「同意」；开头 @ 的是别人的不算应答，交给这一轮', async () => {
    const s = await setup();
    await s.say('我在', inGroup(L1));
    const r = s.ask();
    const { id } = await s.posted();
    const atOther = await s.reply(`<at id="${L0.userId}">${L0.userId}</at> 同意`, id, inGroup(L1));
    expect(s.received.map(m => m.messageId)).toContain(atOther.messageId);
    expect(r.outcome).toBeUndefined();
    const answer = await s.reply(quotingWithAt('同意'), id, inGroup(L1));
    expect(s.received.map(m => m.messageId)).not.toContain(answer.messageId);
    const outcome = await r.result;
    expect(outcome.approved).toBe(true);
    expect(await s.responder(outcome.approvalId)).toEqual(L1);
  });

  it('owner 只从 WebUI 往群里说过话：群里不因她建接入、不算在场，发起时按没人在场结算，群里不发', async () => {
    const s = await setup();
    await s.say('从网页插一句', {
      sessionId: GROUP,
      platform: 'webui',
      userId: 'console',
      sessionType: undefined,
      selfId: undefined,
    });
    const r = s.ask();
    expect(await r.result).toMatchObject({ approved: false, source: 'absent' });
    expect(s.posts()).toEqual([]);
  });

  it('1 级群友引用它回「拒绝」加说明：审批被拒，说明原样写进回给模型的话', async () => {
    const s = await setup();
    await s.say('我在', inGroup(L1));
    const r = s.ask();
    const { id } = await s.posted();
    await s.reply('拒绝 先别动', id, inGroup(L1));
    expect(await r.result).toMatchObject({
      approved: false,
      source: 'answer',
      message: expect.stringContaining('被拒绝了，说明：「先别动」'),
    });
  });

  it('owner 在群里引用它回「同意」同样算，批的人是 owner', async () => {
    const s = await setup();
    await s.say('帮我看看', inGroup(OWNER_QQ));
    const r = s.ask();
    const { id } = await s.posted();
    await s.reply('同意', id, inGroup(OWNER_QQ));
    const outcome = await r.result;
    expect(outcome.approved).toBe(true);
    expect(await s.responder(outcome.approvalId)).toEqual(OWNER_QQ);
  });

  it('0 级群友引用它回「同意」：群里回一句不能批，审批照旧等，能批的人之后照样能批', async () => {
    const s = await setup();
    await s.say('我在', inGroup(L1));
    const r = s.ask();
    const { id } = await s.posted();
    const refused = await s.reply('同意', id, inGroup(L0));
    expect(s.lines(CANNOT, GROUP)).toHaveLength(1);
    expect(s.received.map(m => m.messageId)).not.toContain(refused.messageId);
    expect(r.outcome).toBeUndefined();
    await s.reply('同意', id, inGroup(L1));
    expect((await r.result).approved).toBe(true);
  });

  it.each<[string, (s: Setup, id: string) => Promise<IncomingMessage>]>([
    ['引用的不是审批消息', s => s.reply('同意', 'in-1', inGroup(L1))],
    ['引用了审批消息、但不是应答词', (s, id) => s.reply('同意吗？', id, inGroup(L1))],
    ['带 source', (s, id) => s.reply('同意', id, { ...inGroup(L1), source: 'system' })],
    ['不引用的「同意」', s => s.say('同意', inGroup(L1))],
  ])('%s：不截下、不回提示，作为普通消息交给这一轮，审批照旧等', async (_name, send) => {
    const s = await setup();
    await s.say('我在', inGroup(L1));
    const r = s.ask();
    const { id } = await s.posted();
    const before = s.outbound.length;
    const said = await send(s, id);
    expect(s.received.map(m => m.messageId)).toContain(said.messageId);
    expect(s.outbound, '不回提示').toHaveLength(before);
    expect(r.outcome).toBeUndefined();
  });

  it('先答先得：owner 在 WebUI 先批，群里之后引用它的应答回「这张已经处理过」', async () => {
    const s = await setup();
    const other = s.elsewhere();
    other.presence(true);
    await s.say('我在', inGroup(L1));
    const r = s.ask();
    const { id } = await s.posted();
    await vi.waitFor(() => expect(other.got).toHaveLength(1));
    const [approval] = other.got;
    other.respond({ approvalId: approval.id, decision: 'approve', contentHash: approval.contentHash });
    expect((await r.result).approved).toBe(true);
    await s.reply('同意', id, inGroup(L1));
    expect(s.lines(ALREADY_SETTLED, GROUP)).toHaveLength(1);
  });

  it('群里 10 分钟内没有能批的人说过话、owner 的各面也不在场：发起时就按没人在场结算，群里不发；能批的人再说话之后照常发', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('我在', inGroup(L1));
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await s.say('我也在', inGroup(L0));
    const before = s.ask();
    expect(await before.result).toMatchObject({ approved: false, source: 'absent' });
    expect(s.posts()).toEqual([]);
    await s.say('我回来了', inGroup(L1));
    s.ask();
    await s.posted();
  });

  it('推出之后卡还没结时，群里这份接入一直算在场：他说话已过 10 分钟、群里有别人说话，卡照旧等，他照样能批', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('我在', inGroup(L1));
    await vi.advanceTimersByTimeAsync(8 * MINUTE);
    const r = s.ask();
    const { id } = await s.posted();
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    await s.say('路过', inGroup(L0));
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    expect(r.outcome).toBeUndefined();
    await s.reply('同意', id, inGroup(L1));
    expect((await r.result).approved).toBe(true);
  });

  it('群里那条发不出去：他的接入上报离开，没有别的在场面就按 30 秒宽限结算', async () => {
    const s = await setup({
      deliver: (id, message) =>
        message.sessionId === GROUP ? { ok: false, error: '发送失败' } : { ok: true, messageIds: [id] },
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('我在', inGroup(L1));
    const r = s.ask();
    await s.posted();
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    await vi.waitFor(() => expect(r.outcome).toMatchObject({ approved: false, source: 'absent' }));
  });

  it('发不出去之后他在宽限内再说话：补推，这一条再发一次，引用它照常应答', async () => {
    let fail = true;
    const s = await setup({
      deliver: (id, message) =>
        fail && message.sessionId === GROUP ? { ok: false, error: '发送失败' } : { ok: true, messageIds: [id] },
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('我在', inGroup(L1));
    const r = s.ask();
    await s.posted();
    await settle();
    fail = false;
    await vi.advanceTimersByTimeAsync(GRACE_MS / 2);
    await s.say('我还在', inGroup(L1));
    const { id } = await s.posted(2);
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    expect(r.outcome).toBeUndefined();
    await s.reply('同意', id, inGroup(L1));
    expect((await r.result).approved).toBe(true);
  });

  it.each([
    3, 20,
  ])('接入每个（窗口，发言者）一份、限定这个窗口；审批服务的在场时限是 %i 分钟：它说不在场了才撤掉，再说话时重建', async minutes => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const s = await stubbed(minutes * MINUTE);
    const say = (who: { userId: string }) => s.emit({ ...group(), userId: who.userId });
    await say(L1);
    vi.setSystemTime(Date.now() + (minutes - 1) * MINUTE);
    await say(L0);
    expect(
      s.attended.map(({ left }) => left),
      '还在审批服务的在场时限内，不撤',
    ).toEqual([false, false]);
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await say(L0);
    await say(L1);
    const scope = { window: GROUP };
    expect(s.attended).toEqual([
      { who: L1, scope, presence: [true], left: true },
      { who: L0, scope, presence: [true, true], left: false },
      { who: L1, scope, presence: [true], left: false },
    ]);
  });

  it('群里的会话删掉、另建几次，每次有人说话：这个窗口只记一处，接入限定此刻的根会话', async () => {
    const s = await stubbed();
    const sets = vi.spyOn(Map.prototype, 'set');
    const say = (sessionId: string) =>
      s.emit({ sessionId, sessionType: 'group', selfId: SELF, groupId: GROUP_ID, userId: L1.userId });
    const roots = [GROUP];
    await say(GROUP);
    for (let i = 0; i < 3; i++) {
      await s.sm.deleteSession(roots[roots.length - 1]);
      const room = s.sm.openRoom(roomAddress(GROUP)).id;
      await s.sm.roomSettled(room);
      roots.push(room);
      await say(room);
    }
    const places = new Set(
      sets.mock.calls
        .map(([, value]) => value)
        .filter(value => typeof value === 'object' && value !== null && 'attendees' in value && 'shown' in value),
    );
    expect(places.size).toBe(1);
    expect(s.attended.map(({ scope }) => scope)).toEqual(roots.map(window => ({ window })));
  });

  it('owner 那一轮派的两个子任务里各发起一张 1 级以上能批的审批：群里各发一条，发在根会话这个群里，各在工具那行之后带自己的「子任务：」一行；能批的人引用第一条回「同意」只批第一张，第二张照旧等', async () => {
    const s = await setup();
    await s.say('我在', inGroup(L1));
    const one = await s.subtask(GROUP, '甲');
    const two = await s.subtask(GROUP, '乙');
    const first = s.ask(one);
    const second = s.ask(two, { command: 'ls dist' });
    await s.posted(2);
    expect(s.posts().map(({ message }) => message.content.split('\n').slice(0, 2))).toEqual([
      [`${WINDOW_REQUEST}${PROBE}`, '子任务：甲'],
      [`${WINDOW_REQUEST}${PROBE}`, '子任务：乙'],
    ]);
    expect(s.outbound.filter(({ message }) => [one, two].includes(message.sessionId))).toEqual([]);
    await s.reply('同意', s.posts()[0].id, inGroup(L1));
    expect((await first.result).approved).toBe(true);
    await settle();
    expect(second.outcome).toBeUndefined();
  });

  it('窗口经账号乙：审批消息由乙发到这个窗口，只认经乙到达的应答', async () => {
    const s = await setup({ rooms: { [OWNER_DM]: 'owner', [GROUP]: '读书会', [GROUP_B]: '读书会' } });
    await s.say('我在', inGroup(L1, GROUP_B));
    const r = s.ask(GROUP_B);
    const { id } = await s.posted(1, GROUP_B);
    const viaA = await s.reply('同意', id, inGroup(L1, GROUP));
    expect(r.outcome).toBeUndefined();
    expect(s.received.map(m => m.messageId)).toContain(viaA.messageId);
    await s.reply('同意', id, inGroup(L1, GROUP_B));
    expect((await r.result).approved).toBe(true);
  });
});

describe('关闭：送达过、还没结的卡在那里说一句不再受理', () => {
  const GONE = `${PROBE} 的审批在这里不再受理。`;

  it('停用聊天审批：私聊里送达过、还没结的那张收到一句不再受理，已经批了的那张不发；之后引用它回「同意」交给 agent', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const first = s.call();
    await s.reply('同意', (await s.requested()).id);
    expect(await first.result).toBe('ran');
    s.call();
    const { id } = await s.requested(2);
    await s.app.plugins.disable('@aalis/plugin-chat-approval');
    await vi.waitFor(() => expect(s.lines('不再受理')).toHaveLength(1));
    expect(s.lines('不再受理', OWNER_DM)).toEqual([GONE]);
    const answer = await s.reply('同意', id);
    expect(s.received.map(m => m.messageId)).toContain(answer.messageId);
  });

  it('停用聊天审批：群里送达过、还没结的那张，群里收到一句不再受理', async () => {
    const s = await setup();
    await s.say('我在', { ...group(), userId: L1.userId });
    s.ask();
    await s.posted();
    await s.app.plugins.disable('@aalis/plugin-chat-approval');
    await vi.waitFor(() => expect(s.lines('不再受理')).toHaveLength(1));
    expect(s.lines('不再受理', GROUP)).toEqual([GONE]);
  });

  it('停用会话服务（审批服务的提供者）：聊天审批先关完，私聊收到一句不再受理，不再收到撤销', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const r = s.call();
    await s.requested();
    await s.app.plugins.disable('@aalis/plugin-session-server');
    await r.result;
    await vi.waitFor(() => expect(s.lines('不再受理')).toHaveLength(1));
    await settle();
    expect(s.lines('不再受理', OWNER_DM)).toEqual([GONE]);
    expect(s.lines('审批已撤销')).toEqual([]);
  });
});
