import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService, type TurnInput } from '../../packages/api-agent/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatResponse } from '../../packages/api-llm/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import type { ConfigDocument } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { answerOf, approvalApp, cardOf, closeApprovalApps } from '../fixtures/approval-app.js';
import { callTool, StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 通道层接上多条输入之后一轮按谁算（真的 agent、工具注册表、权限插件、会话管理与会话服务；模型是能阻塞某一次调用的替身；会话
// 都是默认的进来方式）：真人的话不论谁说的都叠进在跑的一轮；每批工具调用按此刻已进了这一轮的各条输入拼出这一轮的人（owner 的
// 几个账号按字面算几个人）；叠进来之前已执行的不受影响。等级与权限组每次判都现查，名单里人人都过才做；不够的回差多少（门槛探针
// 的调用不写原因，出不了审批卡）；门槛只有 owner、要确认的照样出卡，只有 owner 能批；批过的调用不换名单。在等的审批不因新消息撤销，新消息
// 等它结了这批工具之后才插进去。派生的一轮（后台任务的结束通知开的续做）带着发起它的那次调用的名单，到它跑的时候现查。
// ════════════════════════════════════════════════════════════

const BOT = '10000';
const ROOM = `onebot:${BOT}:group:20001`;
const PRIVATE = `onebot:${BOT}:private:99999`;
const OWNER_QQ = { platform: 'onebot', userId: '99999' };
const OWNER_WEBUI = { platform: 'webui', userId: 'console' };
const L0 = { platform: 'onebot', userId: '30000' };

/** 门槛 1 的探针；声明了确认的探针 */
const LEVEL_1 = 'zz_steer_level1';
const CONFIRM = 'zz_steer_confirm';
/** 模型在调用里写的原因：要 owner 确认的调用写了它才出得了审批卡 */
const APPROVAL = { _approval: { reason: '<原因>' } };

type Identity = { platform: string; userId: string };

afterEach(closeApprovalApps);

const label = (inputs: readonly TurnInput[]) => inputs.map(i => i.message.content).join('+');

async function setup(decide: (n: number) => ChatResponse, config: Partial<ConfigDocument> = {}) {
  const model = new StepModel((_request, n) => decide(n));
  const s = await approvalApp({
    config: { owners: [OWNER_QQ], ...config },
    rooms: [ROOM, PRIVATE],
    after: [stepModelPlugin(model), messageArchivePlugin, agentPlugin],
  });
  const host = s.app.bind({ agent: agentService, hooks, messageArchive });
  /** 每次执行时的工具调用上下文；第一次执行停住，直到放行 */
  const contexts: ToolCallContext[] = [];
  const entered = deferred();
  const release = deferred();
  for (const [name, extra] of [
    [LEVEL_1, { policy: { level: 1, confirm: false } }],
    [CONFIRM, { policy: { level: 'owner', confirm: true } }],
  ] as const) {
    s.host.tools.use.register({
      ...extra,
      definition: {
        type: 'function',
        function: { name, description: '探针', parameters: { type: 'object', properties: {} } },
      },
      handler: async (_args, ctx) => {
        contexts.push(ctx);
        if (contexts.length === 1) {
          entered.resolve();
          await release.promise;
        }
        return 'ran';
      },
    });
  }
  /** 各轮的输入（插进来的随之追加）与结局 */
  const turns: Array<{ turnId: string; inputs: readonly TurnInput[]; outcome?: string }> = [];
  host.hooks.use.middleware('agent:turn:before', async (data, next) => {
    turns.push({ turnId: data.turnId, inputs: data.inputs });
    await next();
  });
  host.hooks.use.middleware('agent:turn:after', async (data, next) => {
    const turn = turns.find(t => t.turnId === data.turnId);
    if (turn) turn.outcome = data.outcome;
    await next();
  });
  /** who 在 sessionId 里说一句；群里的带触发方式 */
  const say = (sessionId: string, who: Identity, content: string, extra: Partial<IncomingMessage> = {}) =>
    host.agent.use.handleMessage({
      content,
      sessionId,
      ...who,
      ...(sessionId === ROOM ? { sessionType: 'group', groupId: '20001', selfId: BOT } : {}),
      ...extra,
    });
  return {
    ...s,
    host,
    model,
    contexts,
    say,
    outcomes: () => turns.map(t => [label(t.inputs), t.outcome]),
    toolEntered: entered.promise,
    releaseTool: () => release.resolve(),
  };
}

/** 让排着的微任务与 I/O 回调执行完毕：逐条处理之后的入队在这之前落定 */
const settle = () => new Promise(resolve => setImmediate(resolve));

describe('几个人的话同在的一轮：名单里每个人都要过', () => {
  it('owner 从 WebUI 往群里发的话开的一轮停在工具里时，她用登记的 QQ 账号与 0 级群友各说的一句都叠进这一轮：叠进之前门槛 1 的工具照 owner 做，叠进之后 0 级的群友过不了，没写原因、出不了审批', async () => {
    const s = await setup(n => (n <= 2 ? callTool(LEVEL_1) : { content: '好了' }));
    const a = s.say(ROOM, OWNER_WEBUI, '<甲>');
    await s.toolEntered;
    const b = s.say(ROOM, OWNER_QQ, '<乙>', { triggerType: 'direct' });
    const c = s.say(ROOM, L0, '<丙>', { triggerType: 'interval' });
    await settle();
    s.releaseTool();
    await Promise.all([a, b, c]);
    expect(s.outcomes()).toEqual([['<甲>+<乙>+<丙>', 'replied']]);
    expect(
      s.contexts.map(ctx => ctx.people),
      '叠进之前的调用照 owner 执行，之后的没有执行',
    ).toEqual([[OWNER_WEBUI]]);
    const refused = s.model.requests[2].messages.filter(m => m.role === 'tool').at(-1);
    expect(String(refused?.content), '没过的人里最低的等级').toContain('需等级 1（当前 0）');
    expect(s.webuiCards()).toEqual([]);
  });

  it('owner 在 WebUI 接连说的两句叠成一轮，名单里只有她一个：调用都按她执行；被触发器吞掉、这一轮读历史之前归档的群友的话是历史，不进这一轮也不另开一轮', async () => {
    const s = await setup(n => (n <= 2 ? callTool(LEVEL_1) : { content: '好了' }));
    // 这一轮读历史之前，群友没点名的一句被触发判定吞掉并归档（影子归档）
    s.host.hooks.use.middleware('agent:turn:before', async (data, next) => {
      if (data.sessionId === ROOM) {
        await s.host.messageArchive.use.archiveIncoming({
          content: '<旁>',
          sessionId: ROOM,
          ...L0,
          sessionType: 'group',
          groupId: '20001',
        });
      }
      await next();
    });
    const a = s.say(ROOM, OWNER_WEBUI, '<甲>');
    await s.toolEntered;
    const b = s.say(ROOM, OWNER_WEBUI, '<乙>');
    await settle();
    s.releaseTool();
    await Promise.all([a, b]);
    expect(s.outcomes()).toEqual([['<甲>+<乙>', 'replied']]);
    expect(s.contexts.map(ctx => ctx.people)).toEqual([[OWNER_WEBUI], [OWNER_WEBUI]]);
    expect(s.webuiCards()).toEqual([]);
  });
});

describe('几个人的话同在的一轮调要 owner 确认的工具：照样出卡，只有 owner 能批', () => {
  /** 门槛 1 的探针停住时第二个人的话叠进来，下一批调要确认的探针 */
  const decide = (n: number): ChatResponse =>
    n === 1 ? callTool(LEVEL_1) : n === 2 ? callTool(CONFIRM, APPROVAL) : { content: '好了' };

  it('owner 开的一轮叠进 0 级群友的话之后调它：出卡，WebUI 与群窗口都收到，卡上写有几个人、只有 owner 能批；她在群里批了就执行，执行时这一轮的人是这两人', async () => {
    const s = await setup(decide);
    const a = s.say(ROOM, OWNER_QQ, '<甲>', { triggerType: 'direct' });
    await s.toolEntered;
    const b = s.say(ROOM, L0, '<乙>', { triggerType: 'interval' });
    await settle();
    s.releaseTool();
    const card = await cardOf(s.window);
    expect(card).toMatchObject({ approver: 'owner', origin: { actor: { platform: '', userId: '' } } });
    expect(s.webuiCards()).toHaveLength(1);
    expect(s.window.answer(OWNER_QQ, card, 'approve')).toEqual({ ok: true });
    await Promise.all([a, b]);
    expect(s.outcomes()).toEqual([['<甲>+<乙>', 'replied']]);
    expect(s.contexts.map(ctx => ctx.people)).toEqual([[OWNER_QQ], [OWNER_QQ, L0]]);
  });

  it('owner 从 WebUI 与登记的 QQ 账号各说的一句叠成的一轮：两个账号按字面算两个人，都是 owner，调用照做', async () => {
    // 关掉要确认的探针的确认：这里只看调用按谁执行，不出卡
    const s = await setup(decide, { authorityOverrides: { [`tool:${CONFIRM}`]: { confirm: false } } });
    const a = s.say(ROOM, OWNER_WEBUI, '<甲>');
    await s.toolEntered;
    const b = s.say(ROOM, OWNER_QQ, '<乙>', { triggerType: 'direct' });
    await settle();
    s.releaseTool();
    await Promise.all([a, b]);
    expect(s.outcomes()).toEqual([['<甲>+<乙>', 'replied']]);
    expect(s.contexts.map(ctx => ctx.people)).toEqual([[OWNER_WEBUI], [OWNER_WEBUI, OWNER_QQ]]);
    expect(s.webuiCards()).toEqual([]);
    expect(s.window.requested).toEqual([]);
  });
});

describe('审批等待中来新消息', () => {
  it('owner 在等审批时，群友的话与 owner 的新话都不撤销审批，排到这批工具之后叠进这一轮；批过的调用照开轮的名单执行，下一批 0 级的群友过不了、拒', async () => {
    const s = await setup(n =>
      n === 1 ? callTool(CONFIRM, APPROVAL) : n === 2 ? callTool(LEVEL_1) : { content: '好了' },
    );
    const a = s.say(ROOM, OWNER_QQ, '<甲>', { triggerType: 'direct' });
    await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(1));
    const [card] = s.webuiCards();
    const b = s.say(ROOM, L0, '<乙>', { triggerType: 'direct' });
    const c = s.say(ROOM, OWNER_QQ, '<丙>', { triggerType: 'direct' });
    await settle();
    expect(s.conn.notifications('approval/settled'), '新消息不撤销在等的审批').toEqual([]);
    await s.conn.call('approval/respond', answerOf(card, 'approve'));
    await s.toolEntered;
    s.releaseTool();
    await Promise.all([a, b, c]);
    expect(s.outcomes()).toEqual([['<甲>+<乙>+<丙>', 'replied']]);
    expect(
      s.contexts.map(ctx => ctx.people),
      '在 WebUI 批过的调用不换成批的人',
    ).toEqual([[OWNER_QQ]]);
    const second = s.model.requests[1].messages;
    const result = second.findIndex(m => m.role === 'tool');
    expect(second.slice(result + 1).filter(m => m.role === 'user').length, '两条都排在工具结果之后').toBe(2);
    const refused = s.model.requests[2].messages.filter(m => m.role === 'tool').at(-1);
    expect(String(refused?.content), '下一批按 0 级的群友判').toContain('需等级 1（当前 0）');
    expect(s.webuiCards(), '下一批不出审批').toHaveLength(1);
  });
});

describe('owner 的两个账号同轮与私聊窗口推送', () => {
  it.each([
    ['WebUI 开轮、她从 QQ 私聊说的一句叠进来', OWNER_WEBUI, OWNER_QQ],
    ['QQ 私聊开轮、WebUI 的一句叠进来', OWNER_QQ, OWNER_WEBUI],
  ] as const)('%s：两个账号都是 owner，要 owner 确认的审批推到 WebUI 与这个私聊窗口，卡上提请求的人账号为空', async (_name, first, second) => {
    const s = await setup(n =>
      n === 1 ? callTool(LEVEL_1) : n === 2 ? callTool(CONFIRM, APPROVAL) : { content: '好了' },
    );
    const a = s.say(PRIVATE, first, '<甲>');
    await s.toolEntered;
    const b = s.say(PRIVATE, second, '<乙>');
    await settle();
    s.releaseTool();
    await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(1));
    expect((await cardOf(s.window)).origin).toEqual({ actor: { platform: '', userId: '' } });
    expect(s.window.requested).toHaveLength(1);
    await s.conn.call('approval/respond', answerOf(s.webuiCards()[0], 'approve'));
    await Promise.all([a, b]);
    expect(s.contexts).toHaveLength(2);
  });
});

describe('派生的一轮', () => {
  it('几个人的话同在的一轮里转后台的调用：结束通知带着两人的名单，续做那一轮的调用按各人此刻的等级与组判：转后台之后把乙降到 0 级，门槛 1 的过不了；乙在组 ops 里，组放行的照做', async () => {
    /** 2 级的群友；1 级、在权限组 ops 里的群友 */
    const L2 = { platform: 'onebot', userId: '30002' };
    const L1 = { platform: 'onebot', userId: '30001' };
    /** 可转后台的探针；门槛 2、组 ops 放行的探针 */
    const BACKGROUND = 'zz_steer_background';
    const GRANTED = 'zz_steer_granted';
    const resumed: ChatResponse = {
      content: null,
      toolCalls: [...(callTool(LEVEL_1).toolCalls ?? []), ...(callTool(GRANTED).toolCalls ?? [])],
    };
    const s = await setup(
      n =>
        n === 1
          ? callTool(LEVEL_1)
          : n === 2
            ? callTool(BACKGROUND, { runInBackground: true })
            : n === 4
              ? resumed
              : { content: '好了' },
      { authorityGroups: { ops: [`tool:${GRANTED}`] } },
    );
    const host = s.app.bind({ authority, events, tools });
    (host.authority.use as AuthorityManager).setUserLevel(L2, 2);
    (host.authority.use as AuthorityManager).setUserLevel(L1, 1);
    (host.authority.use as AuthorityManager).setUserGroups(L1, ['ops']);
    const finish = deferred();
    for (const [name, extra, handler] of [
      [BACKGROUND, { policy: { level: 0, confirm: false }, background: {} }, () => finish.promise.then(() => 'done')],
      [GRANTED, { policy: { level: 2, confirm: false } }, async () => 'ran'],
    ] as const) {
      host.tools.use.register({
        ...extra,
        definition: {
          type: 'function',
          function: { name, description: '探针', parameters: { type: 'object', properties: {} } },
        },
        handler,
      });
    }
    // 结束通知经网关进 agent：这里替网关转交
    const notices: IncomingMessage[] = [];
    const continued: Array<Promise<void>> = [];
    host.events.use.on('inbound:message', message => {
      notices.push(message);
      continued.push(s.host.agent.use.handleMessage(message));
    });

    const a = s.say(ROOM, L2, '<甲>', { triggerType: 'direct' });
    await s.toolEntered;
    const b = s.say(ROOM, L1, '<乙>', { triggerType: 'direct' });
    await settle();
    s.releaseTool();
    await Promise.all([a, b]);
    (host.authority.use as AuthorityManager).setUserLevel(L1, 0);
    finish.resolve();
    await vi.waitFor(() => expect(continued).toHaveLength(1));
    await continued[0];

    expect(notices.map(notice => notice.fromTurn?.people)).toEqual([[L2, L1]]);
    const [level1, granted] = s.model.requests[4].messages
      .filter(m => m.role === 'tool')
      .slice(-2)
      .map(m => String(m.content));
    expect(level1, '乙此刻是 0 级').toContain('需等级 1（当前 0）');
    expect(granted, '甲够 2 级，乙靠组 ops 的放行').toBe('ran');
  });
});

describe('名单里的人等级中途变了：下一次判按新的', () => {
  it('同一批里一个调用降了乙的等级，另一个调用之后才判：按乙此刻的 0 级判、过不了', async () => {
    const A = { platform: 'onebot', userId: '30001' };
    const B = { platform: 'onebot', userId: '30002' };
    /** 门槛 1、执行时把乙降到 0 级的探针；门槛 1、声明了 touches、等降级之后才交判定的探针 */
    const DEMOTE = 'zz_steer_demote';
    const LATE = 'zz_steer_late';
    const batch: ChatResponse = {
      content: null,
      toolCalls: [...(callTool(DEMOTE).toolCalls ?? []), ...(callTool(LATE).toolCalls ?? [])],
    };
    const s = await setup(n => (n === 1 ? callTool(LEVEL_1) : n === 2 ? batch : { content: '好了' }));
    const host = s.app.bind({ authority, tools });
    (host.authority.use as AuthorityManager).setUserLevel(A, 1);
    (host.authority.use as AuthorityManager).setUserLevel(B, 1);
    const demoted = deferred();
    const probe = (name: string, extra: Record<string, unknown>, handler: (ctx: ToolCallContext) => Promise<string>) =>
      host.tools.use.register({
        policy: { level: 1, confirm: false },
        ...extra,
        definition: {
          type: 'function',
          function: { name, description: '探针', parameters: { type: 'object', properties: {} } },
        },
        handler: (_args, ctx) => handler(ctx),
      });
    probe(DEMOTE, {}, async () => {
      (host.authority.use as AuthorityManager).setUserLevel(B, 0);
      demoted.resolve();
      return 'demoted';
    });
    probe(LATE, { touches: ['session:read'] }, async ctx => {
      await demoted.promise;
      const verdict = await ctx.approveFor([]);
      return verdict.ok ? 'taken' : toSource(verdict.reason);
    });

    const a = s.say(ROOM, A, '<甲>', { triggerType: 'direct' });
    await s.toolEntered;
    const b = s.say(ROOM, B, '<乙>', { triggerType: 'direct' });
    await settle();
    s.releaseTool();
    await Promise.all([a, b]);
    const [first, second] = s.model.requests[2].messages
      .filter(m => m.role === 'tool')
      .slice(-2)
      .map(m => String(m.content));
    expect(first).toBe('demoted');
    expect(second).toContain('需等级 1（当前 0）');
  });
});
