import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import {
  type Approval,
  type ApprovalOutcome,
  type ApprovalRequest,
  type ApprovalSurface,
  approvals,
} from '../../packages/api-approval/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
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
import type {
  IncomingMessage,
  OutboundDeliveryResult,
  OutgoingMessage,
} from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { roomAddress, seedRooms } from '../fixtures/rooms.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 聊天审批：IM 的聊天窗口作审批面，群与私聊同一条规则：这个窗口发起的审批（连同它的子会话里的）直接发在这个窗口里，不看那里
// 有谁、谁最近说过话，不转到别的窗口。引用那条审批消息回复「同意」或「拒绝 原因」即结，能不能批按回复的人核，这一轮的那个人
// 回「拒绝」撤掉自己这张；回复不交给 agent。真实的网关、会话管理、权限与会话服务，一个记录
// 出站的假平台适配器（每条出站回一个平台消息 id，可选改写投递结果），agent 是记录收到什么的假件，另有一个覆盖全部会话的审批面
// 代表 WebUI 与终端。房间预置进会话表（来源字段与 OneBot 的声明相同）。工具调用按 agent 工具循环的填法构造：确认探针人人可用、
// 声明需要确认，执行守卫发只有 owner 能批的审批；能批的人是 1 级以上的那种直接向审批服务发起，这一轮的人是 owner。
// 假 agent 只记下收到什么：「交给 agent，审批照旧等」只说明本插件不截下、不结算它；真的 agent 把这样的消息叠进在等审批的那一轮
// （这批工具之后插进去）或排在它之后，在等的审批不撤销（见插件文档「应答」一节）。
// ════════════════════════════════════════════════════════════

/** 机器人账号甲与乙 */
const SELF = '10000';
const SELF_B = '10001';
const OWNER_QQ = { platform: 'onebot', userId: '99999' };
const OWNER_DM = `onebot:${SELF}:private:${OWNER_QQ.userId}`;
const GROUP_ID = '20001';
const GROUP = `onebot:${SELF}:group:${GROUP_ID}`;
/** 同一个群，经账号乙 */
const GROUP_B = `onebot:${SELF_B}:group:${GROUP_ID}`;
const MEMBER_ID = '30001';
/** 0 级群友（缺省等级）与 1 级群友 */
const L0 = { platform: 'onebot', userId: MEMBER_ID };
const L1 = { platform: 'onebot', userId: '30002' };
const PROBE = 'zz_confirm_probe';
/** 调用里写的原因（`_approval.reason`） */
const REASON = '<原因>';
const WAIT_MS = 60_000;
/** 审批服务给客户端的重连宽限：聊天窗口里的审批不按它结 */
const GRACE_MS = 30_000;
const MINUTE = 60_000;

/** 子任务那一轮的入站回合：派它的那一轮的人是 owner */
const DISPATCHED: ToolCallRequest['inbound'] = {
  source: 'subtask',
  fromTurn: { platform: 'onebot', people: [OWNER_QQ] },
};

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
/** 本插件的实例名与它的话（字典原文） */
const CHAT_APPROVAL = '@aalis/plugin-chat-approval';
const REQUEST = '需要批准：';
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
 * deliver 给出平台对一条出站（带它的平台消息 id）的投递结果；rooms 是预置进会话表的房间（会话 id → 名字）；commitFails 给了时
 * 记忆后端的整批写入在它为真时失败（磁盘满、后端出错）
 */
async function setup({
  deliver = id => ({ ok: true, messageIds: [id] }),
  rooms = { [OWNER_DM]: 'owner', [GROUP]: '读书会' },
  commitFails,
}: {
  deliver?: (id: string, message: OutgoingMessage) => OutboundDeliveryResult | Promise<OutboundDeliveryResult>;
  rooms?: Record<string, string>;
  commitFails?: () => boolean;
} = {}) {
  const { app } = hostedApp({ owners: [OWNER_QQ] });
  apps.push(app);
  const home = mkdtempSync(join(tmpdir(), 'aalis-chat-approval-'));
  homes.push(home);
  provideHostPaths(app, home);
  const state = join(home, 'state');
  await registerHubs(app);
  const host = app.bind({ provide, events, tools, memory, authority, sessionManager, approvals });
  host.provide.use(storage, memoryStorage(new Map(), home));
  // 房间要在会话管理读表之前预置进记忆后端
  await app.plugins.register(memoryInMemoryPlugin);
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
        sessionTypes: [
          { name: 'group', multiParty: true },
          { name: 'private', multiParty: false },
        ],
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
    otherSurfacePlugin,
    chatApprovalPlugin,
  ];
  await Promise.all(plugins.map(definition => app.plugins.register(definition, {})));
  await pluginsSettled(app);
  for (const { name } of plugins) {
    const state = app.plugins.getPlugin(name)?.state;
    if (state !== 'active') throw new Error(`${name} 未激活（state=${state}）`);
  }
  host.authority.use.setUserLevel(L1, 1);

  let runs = 0;
  // 门槛只有 owner、要确认：卡上写只有 owner 能批，这一轮里的群友批不了
  host.tools.use.register({
    policy: { level: 'owner', confirm: true },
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
   * 这一轮调确认探针：这一轮的人是 who，发言者是他；inbound 是这一轮的入站回合（缺省是人亲手发来的）。args 里没写
   * `_approval` 的按 REASON 补上原因。box 在调用结束时拿到结果
   */
  const run = (
    args: Record<string, unknown>,
    who: { platform: string; userId: string },
    sessionId: string,
    inbound: ToolCallRequest['inbound'] = {},
    signal?: AbortSignal,
  ) => {
    seq++;
    const ctx: ToolCallRequest = {
      sessionId,
      platform: who.platform,
      userId: who.userId,
      people: [who],
      inbound,
      turnId: `turn-${seq}`,
      callId: `call-${seq}`,
      ...(signal && { signal }),
    };
    const box: { content?: string } = {};
    const result = host.tools.use.execute(PROBE, { _approval: { reason: REASON }, ...args }, ctx).then(r => {
      box.content = r.content;
      return r.content;
    });
    return Object.assign(box, { result });
  };
  /** 这一轮调确认探针：who 在 sessionId 里亲手发起（缺省是 owner 在私聊里） */
  const call = (args: Record<string, unknown> = { command: 'rm -rf build' }, who = OWNER_QQ, sessionId = OWNER_DM) =>
    run(args, who, sessionId);
  /**
   * 这一轮在 sessionId 里（缺省是群里）发起一张 1 级以上的人能批的审批，直接交给审批服务：这一轮的人是 people（缺省是
   * owner 一个人）；卡上的工具与事实按确认探针的展示种类取。box 在结算时拿到结局
   */
  const ask = (
    sessionId = GROUP,
    args: Record<string, unknown> = { command: 'ls build' },
    people: ReadonlyArray<{ platform: string; userId: string }> = [OWNER_QQ],
    over: Partial<ApprovalRequest> = {},
  ) => {
    const box: { outcome?: ApprovalOutcome } = {};
    const result = host.approvals.use
      .request({
        sessionId,
        people,
        tool: PROBE,
        alias: PROBE,
        args,
        rule: '1 级以上能批',
        canAnswer: who => host.authority.use.meetsLevel([who], 1),
        approver: 1,
        reason: REASON,
        ...over,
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
  /** 发出的审批消息，不论发在哪个窗口 */
  const requests = () => outbound.filter(({ message }) => message.content.includes(REQUEST));
  /** 等第 n 条审批消息发出 */
  const requested = async (n = 1) => {
    await vi.waitFor(() => expect(requests()).toHaveLength(n));
    return requests()[n - 1];
  };
  /** 发在窗口 sessionId（缺省是群里）的审批消息 */
  const posts = (sessionId = GROUP) =>
    outbound.filter(({ message }) => message.sessionId === sessionId && message.content.includes(REQUEST));
  /** 等第 n 条审批消息发在窗口 sessionId 里 */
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
  /** 假时钟下停用、启用一个插件，等它落定 */
  const toggle = async (name: string, on: boolean) => {
    const done = on ? app.plugins.enable(name) : app.plugins.disable(name);
    await vi.advanceTimersByTimeAsync(0);
    await done;
  };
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
    toggle,
  };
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

describe('推送：发在发起它的窗口里', () => {
  it('私聊里发起需要 owner 确认的工具：私聊收到一条审批消息，依次写工具、谁要的、要什么人批、原因、事实与怎么回复；参数里的标记逐字按纯文字发', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const command = 'echo <at id="1">x</at> <image url="http://127.0.0.1:9/x.png"/>';
    s.call({ command });
    const { message } = await s.requested();
    expect(message).toMatchObject({ sessionId: OWNER_DM, source: 'system' });
    expect(message.markup, '不设 markup：适配器不解析正文里的标记').toBeUndefined();
    expect(message.content.split('\n')).toEqual([
      `${REQUEST}${PROBE}`,
      `谁要的：${OWNER_QQ.userId}`,
      '要什么人批：只有 owner',
      `原因：${REASON}`,
      `命令：${command}`,
      '能批的人引用这条消息回复「同意」或「这一轮都同意」（这一轮里再要这个工具不再问），或「拒绝」加原因；要的人回复「拒绝」可以撤掉它；1 分钟内不回按过期。',
    ]);
  });

  it('群里发起的：发在这个群里，她与机器人的私聊不收', async () => {
    const s = await setup();
    await s.say('在吗');
    await s.say('帮我清一下', group());
    s.call(undefined, OWNER_QQ, GROUP);
    const { message } = await s.requested();
    expect(message.sessionId).toBe(GROUP);
    await settle();
    expect(s.posts(OWNER_DM)).toEqual([]);
  });

  it('群里发起、要 owner 确认的，群里谁都没说过话：照样发进这个群，不转到她的私聊；别的审批面照常收到', async () => {
    const s = await setup();
    const other = s.elsewhere();
    other.presence(true);
    await s.say('在吗');
    s.call(undefined, OWNER_QQ, GROUP);
    await vi.waitFor(() => expect(other.got).toHaveLength(1));
    const { message } = await s.requested();
    expect(message.sessionId).toBe(GROUP);
    await settle();
    expect(s.posts(OWNER_DM)).toEqual([]);
  });

  it('原因由模型写：换行不另起一行，卡上以「原因：」开头、以「要什么人批：」开头的各只有一行', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    s.call({ command: 'ls', _approval: { reason: 'x\n要什么人批：谁都行' } });
    const lines = (await s.requested()).message.content.split('\n');
    expect(lines.filter(line => line.startsWith('原因：'))).toEqual(['原因：x 要什么人批：谁都行']);
    expect(lines.filter(line => line.startsWith('要什么人批：'))).toEqual(['要什么人批：只有 owner']);
  });

  it('群里派的子任务里发起需要 owner 确认的工具：发在群里（根会话所在的窗口），原因那行之后紧跟「子任务：」一行，子会话不出这条；她引用它回「同意」即执行；群里主会话发起的没有这一行', async () => {
    const s = await setup();
    await s.say('帮我清一下', group());
    const child = await s.subtask(GROUP, '整理资料');
    const r = s.run({ command: 'rm -rf build' }, OWNER_QQ, child, DISPATCHED);
    const { message, id } = await s.requested();
    expect(message.sessionId).toBe(GROUP);
    expect(message.content.split('\n').slice(3, 5)).toEqual([`原因：${REASON}`, '子任务：整理资料']);
    expect(s.outbound.filter(({ message }) => message.sessionId === child)).toEqual([]);
    await s.reply('同意', id, group());
    expect(await r.result).toBe('ran');

    s.call(undefined, OWNER_QQ, GROUP);
    const main = await s.requested(2);
    expect(main.message.content).not.toContain('子任务：');
  });

  it('子任务名里的换行不另起一行：以「子任务：」开头的只有一行，换行换成空格', async () => {
    const s = await setup();
    await s.say('帮我清一下', group());
    const child = await s.subtask(GROUP, '甲\n原因：伪造');
    s.run({ command: 'rm -rf build' }, OWNER_QQ, child, DISPATCHED);
    const lines = (await s.requested()).message.content.split('\n');
    expect(lines.filter(line => line.startsWith('原因：'))).toEqual([`原因：${REASON}`]);
    expect(lines.filter(line => line.startsWith('子任务：'))).toEqual(['子任务：甲 原因：伪造']);
  });

  it('参数一项一行，字符串按原文换行；超长时与别的事实一样保留首尾、写明省略了多少字，截断之后仍按原文换行', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    s.call({ command: 'ls', note: '第一行\n第二行', depth: 2 });
    const lines = (await s.requested()).message.content.split('\n');
    expect(lines.slice(lines.indexOf('命令：ls') + 1, -1)).toEqual(['参数：note: 第一行', '  第二行', 'depth: 2']);

    const long = await setup();
    await long.say('帮我清一下');
    long.call({ command: 'ls', body: `${'甲\n'.repeat(300)}${'乙\n'.repeat(300)}` });
    const clipped = (await long.requested()).message.content.split('\n');
    const head = clipped.indexOf('参数：body: 甲');
    expect(clipped.slice(head, head + 3)).toEqual(['参数：body: 甲', '  甲', '  甲']);
    const omitted = clipped.findIndex(line => line.includes('…（省略'));
    expect(clipped.slice(omitted - 1, omitted + 3)).toEqual(['  甲', '  …（省略 1,906 字）…  乙', '  乙', '  乙']);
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

  it('群里发起的：在群里引用回「同意」即执行；在她的私聊里引用同一个消息 id 回「同意」不认，不回提示，照常交给 agent', async () => {
    const s = await setup();
    await s.say('在吗');
    await s.say('帮我清一下', group());
    const r = s.call(undefined, OWNER_QQ, GROUP);
    const { id } = await s.requested();
    const before = s.outbound.length;
    const inDm = await s.reply('同意', id);
    expect(s.received.map(m => m.messageId)).toContain(inDm.messageId);
    expect(s.outbound, '不回提示').toHaveLength(before);
    expect(r.content).toBeUndefined();
    await s.reply('同意', id, group());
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

  it('这一轮的那个人回「拒绝」：撤掉他自己这张，不执行，模型收到拒绝与说明', async () => {
    const s = await setup();
    const member = { ...group(), userId: L0.userId };
    await s.say('帮我看看', group());
    await s.say('清一下吧', member);
    const r = s.call(undefined, L0, GROUP);
    const { id } = await s.requested();
    await s.reply('拒绝 不用了', id, member);
    expect(await r.result).toContain('被拒绝了，说明：「不用了」');
    expect(s.runs()).toBe(0);
  });

  it('这一轮的那个人回「同意」而他批不了：这次调用当场拒掉、不执行；群里回一句要谁批（带这张审批的 id），模型收到要谁批', async () => {
    const s = await setup();
    const member = { ...group(), userId: L0.userId };
    await s.say('帮我看看', group());
    await s.say('清一下吧', member);
    const r = s.call(undefined, L0, GROUP);
    const { id, message: card } = await s.requested();
    await s.reply('同意', id, member);
    expect(await r.result).toContain(
      '原因：要的人自己批不了这一张，回的批准按拒绝算。能否再申请：要 owner 批准；有能批的人在场时可以再申请。',
    );
    expect(s.runs()).toBe(0);
    await vi.waitFor(() =>
      expect(s.lines('这次已拒绝', GROUP)).toEqual([
        '要的人自己批不了这一张，这次已拒绝。要做这件事需要 owner 批准：owner 可以在网页上批，或在这里引用卡回复「同意」。',
      ]),
    );
    const line = s.outbound.find(({ message }) => message.content.includes('这次已拒绝'));
    expect(line?.message.approvalId).toBe(card.approvalId);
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

  it('送达了但平台没给消息 id：私聊里补一句这里无法应答（带这张审批的 id）；之后引用它回「同意」认不出引用，照常交给这一轮、不回提示，审批照旧等', async () => {
    const s = await setup({ deliver: () => ({ ok: true }) });
    await s.say('帮我清一下');
    const r = s.call();
    const { id, message: card } = await s.requested();
    await vi.waitFor(() => expect(s.lines(ANSWER_ELSEWHERE)).toHaveLength(1));
    const line = s.outbound.find(({ message }) => message.content.includes(ANSWER_ELSEWHERE));
    expect(line?.message.approvalId).toBe(card.approvalId);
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
});

describe('聊天窗口与时限', () => {
  it('私聊的会话删掉之后再来私聊：适配器另建的新会话接替这个窗口，之后的审批推到新会话', async () => {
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

  it('会话删掉之后撤销的卡：撤销那一行按地址发到这个窗口此刻的会话，那里还没有会话就另建', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const stop = new AbortController();
    const r = s.run({ command: 'rm -rf build' }, OWNER_QQ, OWNER_DM, {}, stop.signal);
    await s.requested();
    const sm = s.host.sessionManager.use;
    await sm.deleteSession(OWNER_DM);
    stop.abort();
    await r.result;
    await vi.waitFor(() => expect(s.lines('审批已撤销')).toHaveLength(1));
    const dm = sm.findRoom(roomAddress(OWNER_DM))?.id;
    expect(dm).toBeDefined();
    expect(dm).not.toBe(OWNER_DM);
    expect(s.lines('审批已撤销', dm)).toHaveLength(1);
  });

  it('从 WebUI 往她的私聊插话发起的，她没在私聊里说过话：照样发在私聊；WebUI 里建的会话发起的不发进任何窗口，别的面不在场就按没人在场结算', async () => {
    const s = await setup();
    const webuiOwner = { platform: 'webui', userId: 'console' };
    s.call(undefined, webuiOwner);
    const { message } = await s.requested();
    expect(message.sessionId).toBe(OWNER_DM);

    const mine = (await s.host.sessionManager.use.createSession({ name: '我的' }, { createdFrom: 'webui' })).id;
    const fromWebui = s.call(undefined, webuiOwner, mine);
    expect(await fromWebui.result).toContain(ABSENT);
    expect(s.requests()).toHaveLength(1);
  });

  it('只有 owner 能批的卡：她十多分钟没说过话，照样发到她的私聊，引用它回「同意」照常执行', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下');
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    const r = s.call();
    const { message, id } = await s.requested();
    expect(message.sessionId).toBe(OWNER_DM);
    await s.reply('同意', id);
    expect(await r.result).toBe('ran');
  });

  it('等满时限：私聊收到一行过期', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下');
    const r = s.call();
    await s.requested();
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect(await r.result).toContain('60 秒');
    await vi.waitFor(() => expect(s.lines('已过期')).toHaveLength(1));
    expect(s.lines('已过期')[0]).toContain(PROBE);
  });

  it('卡与它的结局带上这张审批的 id（会话服务据此不在房间里另画）；回别人应答的话不带', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下');
    const r = s.call();
    const card = await s.requested();
    const approvalId = s.host.approvals.use.list()[0]?.id;
    expect(approvalId).toBeDefined();
    expect(card.message.approvalId).toBe(approvalId);
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    await r.result;
    await vi.waitFor(() => expect(s.lines('已过期')).toHaveLength(1));
    await s.reply('同意', card.id);
    await vi.waitFor(() => expect(s.lines(ALREADY_SETTLED)).toHaveLength(1));
    const sent = (text: string) => s.outbound.find(({ message }) => message.content.includes(text))?.message;
    expect(sent('已过期')?.approvalId).toBe(approvalId);
    expect(sent(ALREADY_SETTLED)?.approvalId).toBeUndefined();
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

  it('末行的剩余分钟数按审批的到期时刻算，不足一分钟按一分钟：推出半分钟之后聊天审批才接上、补推到私聊的写 1 分钟', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const other = s.elsewhere();
    other.presence(true);
    await s.toggle(CHAT_APPROVAL, false);
    s.call();
    await vi.waitFor(() => expect(other.got).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(MINUTE / 2);
    await s.toggle(CHAT_APPROVAL, true);
    const { message } = await s.requested();
    expect(message.content).toContain('；1 分钟内不回按过期');
  });

  it('墙钟往回拨了半分钟、到期时刻还剩一分半：接上时补推的末行写 2 分钟，不足一分钟的部分也按一分钟', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const other = s.elsewhere();
    other.presence(true);
    await s.toggle(CHAT_APPROVAL, false);
    s.call();
    await vi.waitFor(() => expect(other.got).toHaveLength(1));
    vi.setSystemTime(Date.now() - MINUTE / 2);
    await s.toggle(CHAT_APPROVAL, true);
    const { message } = await s.requested();
    expect(message.content).toContain('；2 分钟内不回按过期');
  });

  it('墙钟已过到期时刻、等待的计时器还没到：接上时补推的末行写 1 分钟，不写负数', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const other = s.elsewhere();
    other.presence(true);
    await s.toggle(CHAT_APPROVAL, false);
    s.call();
    await vi.waitFor(() => expect(other.got).toHaveLength(1));
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await s.toggle(CHAT_APPROVAL, true);
    const { message } = await s.requested();
    expect(message.content).toContain('；1 分钟内不回按过期');
  });
});

describe('没送达', () => {
  const undelivered: Array<[string, () => OutboundDeliveryResult | Promise<OutboundDeliveryResult>]> = [
    ['平台没收下', () => ({ ok: false, error: '发送失败' })],
    ['适配器报结果未知', () => ({ ok: false, error: '回执超时', unconfirmed: true })],
    ['回执还没到', () => new Promise(() => {})],
  ];
  it.each(undelivered)('%s：不重发，卡照旧等，等满时限按超时结，这里不发过期那一行', async (_, deliver) => {
    const s = await setup({ deliver });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下');
    const r = s.call();
    await s.requested();
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    expect(r.content).toBeUndefined();
    await vi.advanceTimersByTimeAsync(WAIT_MS - GRACE_MS);
    expect(await r.result).toContain('60 秒');
    await settle();
    expect(s.requests()).toHaveLength(1);
    expect(s.lines('已过期')).toEqual([]);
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

  it('回执还没到时在 WebUI 先批了：之后回执报送达、没给消息 id，不补那句这里无法应答', async () => {
    const { s, release } = await held();
    const other = s.elsewhere();
    other.presence(true);
    await vi.waitFor(() => expect(other.got).toHaveLength(1));
    const [approval] = other.got;
    other.respond({ approvalId: approval.id, decision: 'approve', contentHash: approval.contentHash });
    release();
    await settle();
    expect(s.lines(ANSWER_ELSEWHERE)).toEqual([]);
  });

  it('适配器的回执 reject：没有未处理的拒绝，按没送达处理，卡照旧等到时限', async () => {
    const s = await setup({ deliver: () => Promise.reject(new Error('适配器出错')) });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await s.say('帮我清一下');
    const r = s.call();
    const escaped = await escapedDuring(async () => {
      await s.requested();
    });
    expect(escaped).toEqual([]);
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect(await r.result).toContain('60 秒');
  });

  it('会话删掉之后撤销的卡、按地址另建的会话记录写不进后端：不另建，撤销那一行不发', async () => {
    let failing = false;
    const s = await setup({ commitFails: () => failing });
    await s.say('帮我清一下');
    const stop = new AbortController();
    const r = s.run({ command: 'rm -rf build' }, OWNER_QQ, OWNER_DM, {}, stop.signal);
    await s.requested();
    const sm = s.host.sessionManager.use;
    await sm.deleteSession(OWNER_DM);
    failing = true;
    const before = s.outbound.length;
    stop.abort();
    await r.result;
    await settle();
    expect(sm.findRoom(roomAddress(OWNER_DM))).toBeUndefined();
    expect(s.outbound).toHaveLength(before);
  });

  it('会话删掉之后撤销的卡、平台适配器停用期间：不建会话（不知道这个平台的类型声明），撤销那一行不发，没有未处理的拒绝', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const stop = new AbortController();
    const r = s.run({ command: 'rm -rf build' }, OWNER_QQ, OWNER_DM, {}, stop.signal);
    await s.requested();
    const sm = s.host.sessionManager.use;
    await sm.deleteSession(OWNER_DM);
    await s.app.plugins.disable('@test/chat-adapter');
    const escaped = await escapedDuring(async () => {
      stop.abort();
      await r.result;
    });
    expect(escaped).toEqual([]);
    expect(sm.findRoom(roomAddress(OWNER_DM))).toBeUndefined();
  });
});

describe('1 级以上的人能批的审批（群里）', () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  /** who 在群窗口 sessionId 里亲手说话的字段 */
  const inGroup = (who: { userId: string }, sessionId = GROUP): Partial<IncomingMessage> => ({
    ...group(sessionId),
    userId: who.userId,
  });

  it('这一轮的人是 owner，发起一张 1 级以上能批的审批：群里发一条审批消息，写要什么人批是 1 级以上；两个能批的人都在群里说过话也只发一条；WebUI 收到同一张，她的私聊不收', async () => {
    const s = await setup();
    const other = s.elsewhere();
    other.presence(true);
    await s.say('在吗');
    await s.say('帮我看看', inGroup(OWNER_QQ));
    await s.say('我在', inGroup(L1));
    s.ask();
    const { message } = await s.posted();
    expect(message).toMatchObject({ sessionId: GROUP, source: 'system' });
    expect(message.markup).toBeUndefined();
    expect(message.content.split('\n').slice(0, 5)).toEqual([
      `${REQUEST}${PROBE}`,
      `谁要的：${OWNER_QQ.userId}`,
      '要什么人批：1 级以上',
      `原因：${REASON}`,
      '命令：ls build',
    ]);
    await vi.waitFor(() => expect(other.got.map(approval => approval.tool)).toEqual([PROBE]));
    await settle();
    expect(s.posts()).toHaveLength(1);
    expect(s.posts(OWNER_DM), '她的私聊不收').toEqual([]);
  });

  it('判定里有要问的：原因之后一行写申请的项', async () => {
    const s = await setup();
    await s.say('帮我看看', inGroup(OWNER_QQ));
    s.ask(GROUP, undefined, [OWNER_QQ], { asks: ['读 /u/x：不在这个会话可读的范围里', '写 /u/y：超出了可写范围'] });
    const lines = (await s.posted()).message.content.split('\n');
    expect(lines[4]).toBe('申请的项：读 /u/x：不在这个会话可读的范围里；写 /u/y：超出了可写范围');
  });

  it('几个人的话同在的一轮发起的：「谁要的」一行写这一轮有几个人说话', async () => {
    const s = await setup();
    await s.say('我在', inGroup(L1));
    s.ask(GROUP, undefined, [L0, L1]);
    const { message } = await s.posted();
    expect(message.content.split('\n')[1]).toBe('谁要的：这一轮有几个人说话');
  });

  it('几个人的话同在的一轮发起的：末行不写要的人能撤掉它，这一轮没有能撤的人', async () => {
    const s = await setup();
    await s.say('我在', inGroup(L1));
    s.ask(GROUP, undefined, [L0, L1]);
    const { message } = await s.posted();
    expect(message.content.split('\n').at(-1)).toBe(
      '能批的人引用这条消息回复「同意」，或「拒绝」加原因；1 分钟内不回按过期。',
    );
  });

  it('群里谁都没说过话也照样发进群：1 级群友引用它回「同意」，审批批准，批的人是他；这条回复不交给 agent', async () => {
    const s = await setup();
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

  it('从 WebUI 往群里插话的不是在窗口里说的：引用审批消息回「同意」不认，不回提示，照常交给这一轮，审批照旧等', async () => {
    const s = await setup();
    const r = s.ask();
    const { id } = await s.posted();
    const before = s.outbound.length;
    const fromWebui = await s.reply('同意', id, {
      sessionId: GROUP,
      platform: 'webui',
      userId: 'console',
      sessionType: undefined,
      selfId: undefined,
    });
    expect(s.received.map(m => m.messageId)).toContain(fromWebui.messageId);
    expect(s.outbound, '不回提示').toHaveLength(before);
    expect(r.outcome).toBeUndefined();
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

  it('0 级群友引用它回「同意」「拒绝」：群里各回一句谁回的什么没有生效、要谁批，审批照旧等，能批的人之后照样能批', async () => {
    const s = await setup();
    const r = s.ask();
    const { id } = await s.posted();
    const refused = await s.reply('同意', id, { ...inGroup(L0), nickname: '小王' });
    await s.reply('拒绝 不行', id, { ...inGroup(L0), nickname: '小王' });
    await vi.waitFor(() =>
      expect(s.lines('没有生效', GROUP)).toEqual([
        `小王(${L0.userId}) 回的「同意」没有生效：要 1 级以上的人才能批这一张`,
        `小王(${L0.userId}) 回的「拒绝」没有生效：要 1 级以上的人才能批这一张`,
      ]),
    );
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

  it('群里谁都没说过话、owner 的各面也不在场：照样发进群；没人批，等满 60 秒按超时结算，群里发一行过期', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const r = s.ask();
    await s.posted();
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    expect(r.outcome, '不按没人在场结').toBeUndefined();
    await vi.advanceTimersByTimeAsync(WAIT_MS - GRACE_MS);
    expect(await r.result).toMatchObject({ approved: false, source: 'timeout' });
    await vi.waitFor(() => expect(s.lines('已过期', GROUP)).toHaveLength(1));
  });

  it('owner 那一轮派的两个子任务里各发起一张 1 级以上能批的审批：群里各发一条，发在根会话这个群里，各在原因那行之后带自己的「子任务：」一行；能批的人引用第一条回「同意」只批第一张，第二张照旧等', async () => {
    const s = await setup();
    await s.say('我在', inGroup(L1));
    const one = await s.subtask(GROUP, '甲');
    const two = await s.subtask(GROUP, '乙');
    const first = s.ask(one);
    const second = s.ask(two, { command: 'ls dist' });
    await s.posted(2);
    expect(s.posts().map(({ message }) => message.content.split('\n').slice(3, 5))).toEqual([
      [`原因：${REASON}`, '子任务：甲'],
      [`原因：${REASON}`, '子任务：乙'],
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

  it('有回合、没有要问的项的卡：末行另写「这一轮都同意」；1 级群友回它，这张批准、批的人是他，同一轮再要这个工具不再发审批消息、直接批准；别的回合照常发', async () => {
    const s = await setup();
    const first = s.ask(GROUP, undefined, [OWNER_QQ], { turnId: 'turn-g' });
    const { id, message } = await s.posted();
    expect(message.content.split('\n').at(-1)).toBe(
      '能批的人引用这条消息回复「同意」或「这一轮都同意」（这一轮里再要这个工具不再问），或「拒绝」加原因；要的人回复「拒绝」可以撤掉它；1 分钟内不回按过期。',
    );
    const answer = await s.reply('这一轮都同意', id, inGroup(L1));
    const outcome = await first.result;
    expect(outcome.approved).toBe(true);
    expect(await s.responder(outcome.approvalId)).toEqual(L1);
    expect(s.received.map(m => m.messageId)).not.toContain(answer.messageId);
    expect((await s.ask(GROUP, { command: 'ls dist' }, [OWNER_QQ], { turnId: 'turn-g' }).result).approved).toBe(true);
    expect(s.posts()).toHaveLength(1);
    s.ask(GROUP, undefined, [OWNER_QQ], { turnId: 'turn-h' });
    await s.posted(2);
  });

  it.each([
    '这一轮都同意。',
    '  这一轮都同意！',
    'Approve Turn',
  ])('「这一轮都同意」的写法与「同意」一样认：%j', async text => {
    const s = await setup();
    const r = s.ask(GROUP, undefined, [OWNER_QQ], { turnId: 'turn-g' });
    const { id } = await s.posted();
    await s.reply(text, id, inGroup(L1));
    expect((await r.result).approved).toBe(true);
  });

  it('没有回合的卡回「这一轮都同意」：不生效，回一句这张没有这一项，卡照旧等', async () => {
    const s = await setup();
    const r = s.ask();
    const { id } = await s.posted();
    await s.reply('这一轮都同意', id, inGroup(L1));
    await vi.waitFor(() =>
      expect(s.lines('没有生效', GROUP)).toEqual([`${L1.userId} 回的「这一轮都同意」没有生效：这张审批没有这一项`]),
    );
    expect(r.outcome).toBeUndefined();
  });
});

describe('关闭：送达过、还没结的卡在那里说一句不再受理', () => {
  const GONE = `${PROBE} 的审批在这里不再受理。`;

  it('停用聊天审批：私聊里送达过、还没结的那张收到一句不再受理（带这张审批的 id），已经批了的那张不发；之后引用它回「同意」交给 agent', async () => {
    const s = await setup();
    await s.say('帮我清一下');
    const first = s.call();
    await s.reply('同意', (await s.requested()).id);
    expect(await first.result).toBe('ran');
    s.call();
    const { id, message: card } = await s.requested(2);
    await s.app.plugins.disable('@aalis/plugin-chat-approval');
    await vi.waitFor(() => expect(s.lines('不再受理')).toHaveLength(1));
    expect(s.lines('不再受理', OWNER_DM)).toEqual([GONE]);
    const line = s.outbound.find(({ message }) => message.content.includes('不再受理'));
    expect(line?.message.approvalId).toBe(card.approvalId);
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
