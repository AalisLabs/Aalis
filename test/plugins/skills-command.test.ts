import { afterEach, describe, expect, it } from 'vitest';
import type { TurnInput } from '../../packages/api-agent/src/index.js';
import { peopleOf } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import type { IncomingMessage, Message, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { passingReach } from '../fixtures/reach.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { removeTemp, skillSource, tempDir, writeSkill } from '../fixtures/skill-dirs.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';

// ════════════════════════════════════════════════════════════
// /skills 名字 后面的话：加载那个技能，再把后面的话当这一轮的输入发出去，效果等于这个人发了这句话、技能已经在上下文里。
// 只带名字的加载、回一句已加载，不开轮；认不出的名字回原因与提示，不开轮。群里不点名敲的按点名她算，规则触发照样放行。经真实的
// 网关、指令、技能、工具、存档与 agent（群里另加规则触发），模型是记下请求的替身；技能由来源插件交一个临时目录，这个会话开着
// 技能的工具分组
// ════════════════════════════════════════════════════════════

const WEBUI = { sessionId: 'zz-skills-command-webui', platform: 'webui', userId: 'console' };
const GROUP = {
  sessionId: 'onebot:10000:group:20001',
  platform: 'onebot',
  sessionType: 'group',
  groupId: '20001',
  selfId: '10000',
  userId: '30001',
  nickname: '群友',
};

const apps: App[] = [];
const temps: string[] = [];
let pages: PageHost | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  pages?.dispose();
  removeTemp(temps);
});

const text = (m: Message) => (typeof m.content === 'string' ? m.content : '');

/** where：消息从哪个会话来；policy：另装规则触发，它的参数是按会话字段，写进这个会话的值 */
async function boot({
  where = WEBUI,
  policy,
}: {
  where?: typeof WEBUI | typeof GROUP;
  policy?: Record<string, unknown>;
} = {}) {
  const dir = tempDir('zz-skills-command-');
  temps.push(dir);
  writeSkill(dir, 'alpha', { description: '处理甲类任务', body: 'ALPHA-BODY' });
  const { app } = hostedApp();
  apps.push(app);
  await registerHubs(app);
  const setup = app.bind({ provide });
  setup.provide.use(sessionManager, {
    ...sessionTableManager([]),
    recordInbound: async () => true,
    placeOf: () => ({ kind: 'workspace', key: 'workspace:default' }),
  });
  setup.provide.use(storage, memoryStorage().service as never);
  setup.provide.use(reach, passingReach);
  pages = pageHost();
  setup.provide.use(webuiServer, pages.service);
  const model = new StepModel((_request, n) => ({ content: `回${n}` }));
  await app.plugins.register(stepModelPlugin(model));
  await app.plugins.register(sessionValuesPlugin({ [where.sessionId]: { enabledToolGroups: ['skills'], ...policy } }));
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(gatewayPlugin);
  await app.plugins.register(commandsPlugin);
  if (policy) await app.plugins.register(triggerPolicyPlugin, {});
  await app.plugins.register(skillSource('zz-pack', { dirs: () => [{ dir }] }));
  await app.plugins.register(skillsPlugin, {});
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  for (const p of [gatewayPlugin, commandsPlugin, skillsPlugin, agentPlugin]) {
    expect(app.plugins.getPlugin(p.name)?.state, `${p.name} 未激活`).toBe('active');
  }
  const host = app.bind({ events, hooks, gateway, memory });
  /** 各轮的输入 */
  const turns: IncomingMessage[][] = [];
  host.hooks.use.middleware('agent:turn:before', async (data, next) => {
    turns.push(data.inputs.map((input: TurnInput) => input.message));
    await next();
  });
  const outbound: OutgoingMessage[] = [];
  host.events.use.on('outbound:message', message => void outbound.push(message));
  return {
    model,
    turns,
    /** 经网关入站一条：等它落定（指令回了话，或它所在的一轮结束） */
    say: (content: string, said?: string) =>
      host.gateway.use.ingressMessage({ content, said, ...where } as IncomingMessage),
    replies: () => outbound.filter(m => m.source === 'command').map(m => m.content),
    history: async () => (await host.memory.use.getHistory(where.sessionId, 100)).map(text),
    /** 第 n 次调用模型时 system 消息的全文 */
    system: (n: number) =>
      model.requests[n - 1].messages
        .filter(m => m.role === 'system')
        .map(text)
        .join('\n'),
  };
}

describe('/skills 名字 后面的话', () => {
  it('加载那个技能，那句话照原样进这一轮：这一轮的人是敲指令的人、人亲手的，技能在上下文里，聊天记录里是那句话', async () => {
    const h = await boot();
    const words = '把 "甲" 写成\n两行 -h';
    await h.say(`/skills alpha ${words}`);
    expect(h.turns.map(inputs => inputs.map(m => [m.content, m.userId, m.source, peopleOf(m)]))).toEqual([
      [[words, 'console', undefined, [{ platform: 'webui', userId: 'console' }]]],
    ]);
    expect(h.model.requests).toHaveLength(1);
    expect(h.system(1)).toContain('ALPHA-BODY');
    expect(h.replies()).toEqual([]);
    expect(await h.history()).toEqual([`[console]: ${words}`, '回1']);
  });

  it('只带名字：加载、回一句已加载，不开轮；下一条消息她就用上', async () => {
    const h = await boot();
    await h.say('/skills alpha');
    expect(h.replies()).toEqual(['已加载技能 alpha，她之后的回复用得上。']);
    expect(h.turns).toEqual([]);
    await h.say('<问>');
    expect(h.system(1)).toContain('ALPHA-BODY');
  });

  it('认不出的名字：回原因与提示，后面的话不发出去、不开轮', async () => {
    const h = await boot();
    await h.say('/skills nosuch 做点事');
    expect(h.replies()).toEqual(['认不出技能 nosuch：这个会话能用的技能里没有它。用 /skills 看能用的技能。']);
    expect([h.turns, h.model.requests]).toEqual([[], []]);
  });

  it('群里不点名敲：按点名她算，规则触发照样放行、开一轮；同样的话不带指令时照常不开口', async () => {
    // 不点名的话攒够 5 条才开口
    const h = await boot({ where: GROUP, policy: { intervalMode: 'fixed', fixedInterval: 5 } });
    await h.say('帮我看看');
    expect(h.turns).toEqual([]);
    await h.say('/skills alpha 帮我看看');
    expect(h.turns.map(inputs => inputs.map(m => [m.content, m.userId, m.triggerType]))).toEqual([
      [['帮我看看', '30001', 'immediate']],
    ]);
    expect(h.system(1)).toContain('ALPHA-BODY');
  });

  // 技能名与被 @ 的人的名片里都有禁言关键词
  const herself = '<at self id="10000">她</at>';
  const other = '<at id="30002">alpha 猫</at>';
  it.each([
    ['只在技能名里', '/skills alpha 讲一个短的', '/skills alpha 讲一个短的', '讲一个短的'],
    [
      '在技能名与后面 @ 的人的名片里',
      `${`${herself} `.repeat(4)}/skills alpha 讲给 ${other} 听 ${herself}`,
      ' \n \n \n /skills alpha 讲给 \n 听 ',
      `讲给 ${other} 听`,
    ],
  ])('禁言关键词%s：不是后面的话里他写的，照样开一轮', async (_where, content, said, words) => {
    const h = await boot({ where: GROUP, policy: { muteKeywords: 'alpha' } });
    await h.say(content, said);
    expect(h.turns.map(inputs => inputs.map(m => m.content))).toEqual([[words]]);
  });

  it.each([
    ['', '/skills alpha 说 alpha 吧', '/skills alpha 说 alpha 吧'],
    ['，适配器没分出他写的字', '/skills alpha 说 alpha 吧', undefined],
  ])('禁言关键词在后面他写的话里%s：不开轮', async (_what, content, said) => {
    const h = await boot({ where: GROUP, policy: { muteKeywords: 'alpha' } });
    await h.say(content, said);
    expect(h.turns).toEqual([]);
  });
});
