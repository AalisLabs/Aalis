import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthorityService } from '../../packages/api-authority/src/index.js';
import type { BoundCommands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type GatewayService, gateway } from '../../packages/api-gateway/src/index.js';
import type { I18nService } from '../../packages/api-i18n/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, type Logger, provide } from '../../packages/core/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import { registerRelationCommands } from '../../packages/plugin-user-relation/src/commands.js';
import userRelationPlugin, { RelationService, RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import type { EvictionConfig } from '../../packages/plugin-user-relation/src/utils.js';
import { localize, resolveText } from '../../packages/schema-i18n/src/index.js';
import type { OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { makeService } from '../fixtures/user-relation.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// /relation 的长任务先往指令所在的会话推一句「正在跑」：与指令的回复同一条路，交给网关出站、标 command，发到这个会话与会话的
// 平台（定时任务注入、名单是别的平台上的人的也一样），这一句由网关按会话的语言渲染；网关不在时不推，也不留日志。这几样用真的
// 网关、指令、权限与关系图插件核。长任务的结果与整理状态按会话的语言回复：网关与 i18n 是替身，网关记下交来的消息，渲染一律按
// language；关系图服务是替身，各项计数取互不相同的数。forget-me 清的是指令那一轮的那个人在图里的人物节点。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';

/** 一次整理的结果 */
const CONSOLIDATED = {
  aliasCandidates: [{ aId: 'zz-a', bId: 'zz-b', reason: '<占位理由>' }],
  aliasEdgesCreated: 2,
  eventEdgesNormalized: 3,
  entityHierarchyCandidates: 4,
  entityHierarchyEdgesCreated: 5,
  lateralParentCandidates: 6,
  lateralParentsCreated: 7,
  lateralEdgesCreated: 8,
  eventDuplicateCandidates: 12,
  eventDuplicatesMerged: 13,
  eventDuplicatesPartial: false,
  llmVerified: 9,
  llmRejected: 10,
  summariesRewritten: 11,
};

/** 关系图的规模：人物、事件、实体、边各几个 */
const graphOf = (persons: number, events: number, entities: number, edges: number) => ({
  persons: Array(persons),
  events: Array(events),
  entities: Array(entities),
  edges: Array(edges),
});

/** 最近一次整理的时刻：按跑测试的进程时区构造 */
const AT = new Date(2026, 9, 29, 6, 5, 3).getTime();
const COUNTS = {
  aliasCandidates: 1,
  aliasEdgesCreated: 2,
  eventEdgesNormalized: 3,
  entityHierarchyCandidates: 4,
  entityHierarchyEdgesCreated: 5,
  lateralParentCandidates: 6,
  lateralParentsCreated: 7,
  lateralEdgesCreated: 8,
  eventDuplicateCandidates: 0,
  eventDuplicatesMerged: 0,
  eventDuplicatesPartial: false,
};

/**
 * language 是会话的语言；gatewayCase 是网关的情形：在（记下交来的消息）、不在、出站失败。lastConsolidations 是依次交出的最近一次整理（用完了是没整理过），
 * snapshots 是依次读到的全图，maxPersons 是淘汰的人物上限（0 是没配淘汰阈值、体检只清孤儿）
 */
function world({
  language = 'zh-CN',
  gatewayCase = 'up',
  lastConsolidations = [],
  snapshots = [],
  maxPersons = 100,
}: {
  language?: string;
  gatewayCase?: 'up' | 'absent' | 'failing';
  maxPersons?: number;
  lastConsolidations?: unknown[];
  snapshots?: unknown[];
} = {}) {
  /** /relation 自己的日志（指令注册表的另用 silent） */
  const logs: string[] = [];
  const at = (level: string) => (message: string) => void logs.push(`${level} ${message}`);
  const logger = { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') } as unknown as Logger;
  const render = (value: unknown) => localize(value, text => resolveText(text, [language]));
  const i18n = fixedRef({ render } as unknown as I18nService);
  /** 交给网关出站的消息 */
  const sent: OutgoingMessage[] = [];
  const gatewayService = {
    dispatchOutbound: async (message: OutgoingMessage) => {
      if (gatewayCase === 'failing') throw new Error('<占位出站错误>');
      sent.push(message);
    },
  };
  const owner = { authorize: () => null } as unknown as AuthorityService;
  const registry = new CommandRegistry(silentLogger(), fixedRef(owner), i18n);
  registry.setExecutionGuard(async () => ({ ok: true }));
  const commands = {
    get prefix() {
      return registry.prefix;
    },
    command: (name: string, description?: string, meta?: object) =>
      registry.command(name, description, { ...meta, pluginName: 'relation' }),
  } as unknown as BoundCommands;
  const removeNode = vi.fn<RelationService['removeNode']>(async (_kind, id) => ({ name: id, deletedEdges: 0 }));
  const service = {
    withGraph: (work: () => Promise<unknown>) => work(),
    removeNode,
    rewriteWeights: async () => ({ events: 1, entities: 2, edges: 3 }),
    consolidate: async () => CONSOLIDATED,
    loadAll: async () => snapshots.shift(),
    evictByQuota: vi.fn(async () => ({ deletedPersons: 1, deletedEvents: 0, deletedEntities: 0, deletedEdges: 2 })),
    pruneOrphans: vi.fn(async () => ({
      deletedPersons: 0,
      deletedEvents: 0,
      deletedEntities: 0,
      deletedDanglingEdges: 3,
    })),
    getLastConsolidateInfo: () => lastConsolidations.shift(),
  } as unknown as RelationService;
  registerRelationCommands(
    {
      commands,
      gateway: fixedRef(gatewayCase === 'absent' ? undefined : (gatewayService as unknown as GatewayService)),
      llm: ref(),
      logger,
      authority: ref(),
      inRange: graph => graph,
    },
    service,
    {
      consolidateLLM: { modelRef: { provider: 'zz', model: 'zz-model' } },
      eviction: {
        maxPersons,
        maxEvents: 0,
        maxEntities: 0,
        maxEdges: 0,
        weightDecayHalfLifeDays: 30,
        weightDecayFloor: 0.1,
      } as EvictionConfig,
      consolidateAutoLink: false,
      consolidateSkipLowScorePairs: false,
      consolidateLowScoreThreshold: 0,
    },
  );
  const run = async (sessionId: string, platform: string, ...args: string[]) => {
    const people = [{ platform, userId: 'console' }];
    // 回复按会话的语言渲染（网关出站时做的那一步）
    const reply = render(
      await registry.run('relation', { sessionId, platform, userId: 'console', people, args, raw: '' }),
    );
    await new Promise(resolve => setTimeout(resolve, 0));
    return reply;
  };
  /** 交给网关的各句立即反馈，按会话的语言渲染（网关出站时做的那一步） */
  const acks = () => sent.map(({ text }) => render(text));
  return { logs, acks, run, registry, removeNode, service };
}

/** 桩的 rewriteWeights 写回 1 个事件、2 个实体、3 条边时的回复 */
const REWRITTEN = [
  'weight 时间衰减回写完成：',
  '- 事件：写回 1 条',
  '- 实体：写回 2 条',
  '- 边：  写回 3 条',
  '（参数：halfLifeDays=30, floor=0.1）',
].join('\n');

describe('/relation 长任务的立即反馈', () => {
  const apps: App[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop();
  });

  it('定时任务注入的指令（名单是别的平台上的 owner）：回执进指令所在的会话，按会话的平台经网关出站', async () => {
    const OWNER = { platform: 'webui', userId: 'console' };
    const { app, store } = hostedApp({
      owners: [OWNER],
      plugins: {
        [userRelationPlugin.name]: {
          extractionEnabled: false,
          commandsEnabled: true,
          agentInjection: false,
          weightDecayHalfLifeDays: 30,
          weightDecayFloor: 0.1,
        },
      },
    });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, events, gateway });
    host.provide.use(storage, memoryStorage().service as never);
    for (const plugin of [memoryInMemory, gatewayPlugin, commandsPlugin, authorityPlugin])
      await app.plugins.register(plugin);
    await registerFromDoc(app, store, userRelationPlugin);
    for (const plugin of [gatewayPlugin, commandsPlugin, authorityPlugin, userRelationPlugin]) {
      const state = app.plugins.getPlugin(plugin.name)?.state;
      if (state !== 'active') throw new Error(`${plugin.name} 未激活（state=${state}）`);
    }
    const sent: OutgoingMessage[] = [];
    host.events.use.on('outbound:message', message => void sent.push(message));
    await host.gateway.use.ingressMessage({
      content: '/relation rewrite-weights',
      sessionId: GROUP,
      platform: 'onebot',
      userId: '20001',
      sessionType: 'group',
      source: 'scheduler',
      ownerApproved: true,
      people: [OWNER],
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      content: '正在按 halfLifeDays=30、floor=0.1 回写 weight，请稍候…',
      sessionId: GROUP,
      platform: 'onebot',
      source: 'command',
    });
  });

  it('网关不在：不推，不留日志，结果照常回复', async () => {
    const { logs, acks, run } = world({ gatewayCase: 'absent' });
    expect(await run(GROUP, 'onebot', 'rewrite-weights')).toBe(REWRITTEN);
    expect(acks()).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('网关出站失败：结果照常回复，只记一条 debug', async () => {
    const { logs, run } = world({ gatewayCase: 'failing' });
    expect(await run(GROUP, 'onebot', 'rewrite-weights')).toBe(REWRITTEN);
    expect(logs).toEqual(['debug [user-relation] 立即反馈推送失败（可忽略）：<占位出站错误>']);
  });
});

describe('/relation 整理与体检：立即反馈与结果按会话的语言', () => {
  /**
   * 整理与体检各一次，都不带选项：autoLink 关、LLM 开（两个参数取不同值），体检走到带 LLM 的整理一行与配了配额的压缩一行。
   * 先推的立即反馈与回复
   */
  async function consolidateAndMaintain(language: string) {
    const { acks, run, service } = world({
      language,
      snapshots: [graphOf(40, 41, 42, 43), graphOf(30, 31, 32, 33), graphOf(20, 21, 22, 23)],
    });
    const replies = [await run(GROUP, 'onebot', 'consolidate')];
    replies.push(await run(GROUP, 'onebot', 'maintain'));
    expect(service.evictByQuota).toHaveBeenCalledTimes(1);
    expect(service.pruneOrphans).not.toHaveBeenCalled();
    return { acks: acks(), replies };
  }

  it('en', async () => {
    expect(await consolidateAndMaintain('en')).toEqual({
      acks: [
        'Consolidating the relation graph (autoLink=off, model=on), please wait…',
        'Running a checkup on the relation graph: consolidating, then compressing (autoLink=off, model=on), please wait…',
      ],
      replies: [
        [
          'Relation graph consolidated:',
          '- Alias candidate pairs: 1 (auto-link=off, is-alias-of edges created: 2)',
          "- Edges tidied: 3 groups (one person's roles on one event or entity, one event's relations to one entity)",
          '- Entity hierarchy candidate pairs: 4, new entity-entity[part-of] edges: 5',
          '- Lateral parent candidate clusters: 6, new parent entities: 7, new lateral part-of edges: 8',
          '- Duplicate event candidate pairs: 12, events merged: 13',
          '- Model verification: 9 passed, 10 rejected; summaries rewritten: 11',
          '',
          'Alias candidates (first 10):',
          '  - zz-a  ↔  zz-b  —  <占位理由>',
        ].join('\n'),
        [
          'Relation graph checkup done:',
          '[1/2] Consolidate: people 40→30, events 41→31, entities 42→32, edges 43→33; aliases 1 candidate/2 edges, edges tidied 3, hierarchy 4 candidates/5 edges, lateral parents 6 clusters/7 created/8 edges, duplicate events 12 candidates/13 merged, model passed 9, rejected 10, summaries rewritten 11',
          '[2/2] Compress: people 30→20, events 31→21, entities 32→22, edges 33→23',
        ].join('\n'),
      ],
    });
  });

  it('zh-CN：原文', async () => {
    expect(await consolidateAndMaintain('zh-CN')).toEqual({
      acks: [
        '正在整理关系图（autoLink=off，模型=on），请稍候…',
        '正在体检关系图：先整理再压缩（autoLink=off，模型=on），请稍候…',
      ],
      replies: [
        [
          '关系图整理完成：',
          '- 别名候选：1 对（auto-link=off，已建 2 条 is-alias-of 边）',
          '- 边整理：3 组（同一人对同一事件或实体的角色、同一事件对同一实体的关系）',
          '- 实体层级候选：4 对，新增 5 条 entity-entity[part-of] 边',
          '- 侧向父候选：6 簇，新建父实体 7 个，新增 8 条侧向 part-of 边',
          '- 重复事件候选：12 对，合并 13 个事件',
          '- 模型核验：通过 9，否决 10；摘要重写 11 条',
          '',
          '别名候选（前 10 条）：',
          '  - zz-a  ↔  zz-b  —  <占位理由>',
        ].join('\n'),
        [
          '关系图体检完成：',
          '[1/2] 整理：人物 40→30，事件 41→31，实体 42→32，边 43→33；别名 1 候选/2 边，边整理 3，层级 4 候选/5 边，侧向父 6 簇/新建 7/边 8，重复事件 12 候选/合并 13，模型通过 9 否决 10 摘要重写 11',
          '[2/2] 压缩：人物 30→20，事件 31→21，实体 32→22，边 33→23',
        ].join('\n'),
      ],
    });
  });

  it.each([
    ['zh-CN', 0, '- 人物：2 → 2（删 0，阈 0）', '- 边：  7 → 4（删 3，阈 0）'],
    ['zh-CN', 5, '- 人物：2 → 1（删 1，阈 5）', '- 边：  7 → 5（删 2，阈 0）'],
    ['en', 5, '- People: 2 → 1 (deleted 1, limit 5)', '- Edges: 7 → 5 (deleted 2, limit 0)'],
  ])('%s，人物上限为 %i 时，压缩回执计入清掉的悬空边或配额淘汰的边；删掉的人与别的几行同一写法，不说成孤儿', async (language, maxPersons, persons, edges) => {
    const { run } = world({ language, maxPersons, snapshots: [graphOf(2, 3, 4, 7)] });
    const lines = String(await run(GROUP, 'onebot', 'compress')).split('\n');
    expect([lines[1], lines[4]]).toEqual([persons, edges]);
  });

  it.each([
    [
      'en',
      'Running a checkup on the relation graph: consolidating, then compressing (autoLink=off, model=off), please wait…',
      [
        'Relation graph checkup done:',
        '[1/2] Consolidate: people 40→30, events 41→31, entities 42→32, edges 43→33; aliases 1 candidate/2 edges, edges tidied 3, hierarchy 4 candidates/5 edges, lateral parents 6 clusters/7 created/8 edges, duplicate events 12 candidates/13 merged',
        '[2/2] Compress: orphans only (no eviction limits set) — people 30→20, events 31→21, entities 32→22, edges 33→23',
      ],
    ],
    [
      'zh-CN',
      '正在体检关系图：先整理再压缩（autoLink=off，模型=off），请稍候…',
      [
        '关系图体检完成：',
        '[1/2] 整理：人物 40→30，事件 41→31，实体 42→32，边 43→33；别名 1 候选/2 边，边整理 3，层级 4 候选/5 边，侧向父 6 簇/新建 7/边 8，重复事件 12 候选/合并 13',
        '[2/2] 压缩：仅清孤儿（未配置淘汰阈值）—人物 30→20，事件 31→21，实体 32→22，边 33→23',
      ],
    ],
  ])('%s：体检不带 LLM、没配淘汰阈值时整理一行不带 LLM，压缩只清孤儿', async (language, ack, reply) => {
    const { acks, run, service } = world({
      language,
      maxPersons: 0,
      snapshots: [graphOf(40, 41, 42, 43), graphOf(30, 31, 32, 33), graphOf(20, 21, 22, 23)],
    });
    expect(await run(GROUP, 'onebot', 'maintain', '--no-llm')).toBe(reply.join('\n'));
    expect(service.pruneOrphans).toHaveBeenCalledTimes(1);
    expect(service.evictByQuota).not.toHaveBeenCalled();
    expect(acks()).toEqual([ack]);
  });
});

describe('/relation 的提示按当前的指令前缀写', () => {
  it.each([
    ['!', '!relation'],
    ['', 'relation'],
  ])('登记之后前缀改成「%s」：还没整理过时的触发方式按它写', async (prefix, typed) => {
    const { run, registry } = world();
    registry.prefix = prefix;
    expect(await run(GROUP, 'onebot', 'consolidation-status')).toBe(
      `注意：本次运行以来尚未执行过整理。\n触发方式：${typed} consolidate（手动）、${typed} maintain（先整理后压缩），或容量淘汰前自动触发。`,
    );
  });

  it.each([
    'consolidate',
    'rewrite-weights',
    'event-duplicates',
    'compress',
    'maintain',
  ])('%s 还在跑时再敲一次：回执里的指令按它写', async command => {
    const { run, registry, service } = world();
    registry.prefix = '!';
    // 头一次停在读图或改图这一步，不返回
    for (const method of ['consolidate', 'rewriteWeights', 'findEventDuplicates', 'loadAll'] as const) {
      service[method] = () => new Promise<never>(() => {});
    }
    void run(GROUP, 'onebot', command);
    expect(await run(GROUP, 'onebot', command)).toBe(`上一次 !relation ${command} 还在跑（已累计 1s），请稍后再试…`);
  });
});

it.each([
  [
    'zh-CN',
    '有的事件对路径太多，只看了一部分：后面的只按共同邻居算，结构分（struct）比看全时低，候选可能没列全',
    '重复事件扫描完成（embedding 不可用，降级 jaccard）\n候选 0 对，模型通过 0，模型否决 0，缓存命中 0',
  ],
  [
    'en',
    'Some event pairs have too many paths, only some were examined: later pairs count common neighbors only, so their structural scores (struct) are lower than with every path counted and some candidates may be missing',
    'Duplicate event scan done (embedding unavailable, fell back to jaccard)\nCandidate pairs: 0, model passed 0, model rejected 0, cache hits 0',
  ],
])('/relation event-duplicates 的结构分没看全时回执多一句写明（%s），看全时没有', async (language, note, counted) => {
  const { run, service } = world({ language });
  const report = { candidates: [], llmVerified: 0, llmRejected: 0, llmRejectCacheHits: 0, embeddingAvailable: false };
  service.findEventDuplicates = async () => ({ ...report, partial: false });
  expect(await run(GROUP, 'onebot', 'event-duplicates')).toBe(counted);
  service.findEventDuplicates = async () => ({ ...report, partial: true });
  expect(await run(GROUP, 'onebot', 'event-duplicates')).toBe(`${counted}\n${note}`);
});

it.each([
  ['看全时没有', false],
  ['没看全', true],
])('整理时重复事件的结构分没看全的，整理、体检与最近一次整理的回执都多一句写明（%s）', async (_, partial) => {
  const note = '有的事件对路径太多，只看了一部分：后面的只按共同邻居算，结构分（struct）比看全时低，候选可能没列全';
  const { run, service } = world({
    snapshots: [graphOf(4, 4, 4, 4), graphOf(3, 3, 3, 3), graphOf(2, 2, 2, 2)],
    // 一对候选也没有时照样写
    lastConsolidations: [{ at: AT, trigger: 'manual', counts: { ...COUNTS, eventDuplicatesPartial: partial } }],
  });
  service.consolidate = async () => ({ ...CONSOLIDATED, eventDuplicatesPartial: partial }) as never;
  const lines = async (command: string) => String(await run(GROUP, 'onebot', command)).split('\n');
  const after = (reply: string[], start: string) => reply[reply.findIndex(line => line.startsWith(start)) + 1];
  expect(after(await lines('consolidate'), '- 重复事件候选') === note).toBe(partial);
  expect(after(await lines('maintain'), '[1/2] 整理') === note).toBe(partial);
  expect((await lines('consolidation-status')).at(-1) === note).toBe(partial);
});

describe('/relation consolidation-status 按会话的语言', () => {
  /**
   * 没整理过，再依次是：手动、重复事件有候选没合并、LLM 带缓存命中；淘汰前自动、只有计数；API 调用、重复事件只有合并（会话事件并进
   * 同名的全局事件不计候选）、LLM 没有缓存命中
   */
  async function statuses(language: string) {
    const { run } = world({
      language,
      lastConsolidations: [
        undefined,
        {
          at: AT,
          trigger: 'manual',
          counts: {
            ...COUNTS,
            eventDuplicateCandidates: 12,
            llm: { verified: 9, rejected: 10, cacheHits: 14, summariesRewritten: 11 },
          },
        },
        { at: AT, trigger: 'eviction', counts: COUNTS },
        {
          at: AT,
          trigger: 'api',
          counts: {
            ...COUNTS,
            eventDuplicatesMerged: 13,
            llm: { verified: 9, rejected: 10, cacheHits: 0, summariesRewritten: 11 },
          },
        },
      ],
    });
    const replies = [];
    for (let i = 0; i < 4; i++) replies.push(await run(GROUP, 'onebot', 'consolidation-status'));
    return replies;
  }

  const COUNTED = '别名候选 1，建别名边 2，边整理 3，实体层级候选 4，层级边 5，侧向父候选 6，新建父 7，侧向边 8';
  const COUNTED_EN =
    'Alias candidates 1, alias edges created 2, edges tidied 3, entity hierarchy candidates 4, hierarchy edges 5, lateral parent candidates 6, parents created 7, lateral edges 8';

  it('en：时间按读者的语言，条件片段各成一句', async () => {
    const at = `${new Intl.DateTimeFormat('en', { dateStyle: 'short' }).format(AT)} ${new Intl.DateTimeFormat('en', { timeStyle: 'medium' }).format(AT)}`;
    expect(await statuses('en')).toEqual([
      'Note: consolidation has not run since startup.\nTriggers: /relation consolidate (manual), /relation maintain (consolidate, then compress), or automatically before capacity eviction.',
      `Last consolidation: ${at} (trigger: manual)\n${COUNTED_EN}, duplicate event candidates 12 (merged 0), model passed 9, rejected 10 (cache hits 14), summaries rewritten 11`,
      `Last consolidation: ${at} (trigger: automatic, before eviction)\n${COUNTED_EN}`,
      `Last consolidation: ${at} (trigger: API call)\n${COUNTED_EN}, duplicate event candidates 0 (merged 13), model passed 9, rejected 10, summaries rewritten 11`,
    ]);
  });

  it('zh-CN：原文', async () => {
    expect(await statuses('zh-CN')).toEqual([
      '注意：本次运行以来尚未执行过整理。\n触发方式：/relation consolidate（手动）、/relation maintain（先整理后压缩），或容量淘汰前自动触发。',
      `最近一次整理：2026/10/29 06:05:03（触发方式：手动）\n${COUNTED}，重复事件候选 12（合并 0），模型通过 9 否决 10（缓存命中 14） 摘要重写 11`,
      `最近一次整理：2026/10/29 06:05:03（触发方式：淘汰前自动）\n${COUNTED}`,
      `最近一次整理：2026/10/29 06:05:03（触发方式：API 调用）\n${COUNTED}，重复事件候选 0（合并 13），模型通过 9 否决 10 摘要重写 11`,
    ]);
  });
});

it.each([
  'forget-me',
  'compress',
  'maintain',
])('/relation %s 读图之后换了记忆服务：改的仍是读到的那份图', async command => {
  const graphs = await Promise.all([makeService(), makeService()]);
  for (const { service } of graphs) await service.observePerson('onebot', '30001');
  const [first, second] = graphs;
  let selected = first.mem;
  const store = new RelationStore({ list: () => [{ selected: true, use: selected }] } as never, silentLogger());
  const load = store.loadAll.bind(store);
  vi.spyOn(store, 'loadAll').mockImplementationOnce(async () => {
    const graph = await load();
    selected = second.mem;
    return graph;
  });
  const registry = new CommandRegistry(silentLogger(), ref(), ref());
  registry.setExecutionGuard(async () => ({ ok: true }));
  registerRelationCommands(
    {
      commands: registry,
      gateway: ref(),
      llm: ref(),
      logger: silentLogger(),
      authority: ref(),
      inRange: (graph: unknown) => graph,
    } as never,
    new RelationService(store, silentLogger()),
    { eviction: { maxPersons: 0, maxEvents: 0, maxEntities: 0, maxEdges: 0 } } as never,
  );
  const people = [{ platform: 'onebot', userId: '30001' }];
  await registry.run('relation', { sessionId: GROUP, platform: 'onebot', people, args: [command], raw: '' });
  const left = await Promise.all(graphs.map(async ({ service }) => (await service.loadAll()).persons.length));
  expect(left).toEqual([0, 1]);
});

describe('/relation cleanup', () => {
  it('三种节点各按自己的种类删，回执写级联删掉几条边；没有这个节点的回未找到；人物 id 写岔的不去删', async () => {
    const { run, removeNode } = world();
    removeNode.mockImplementation(async (_kind, id) =>
      id.endsWith('gone') ? undefined : { name: id, deletedEdges: 2 },
    );
    const cleanup = (kind: string, id: string) => run(GROUP, 'onebot', 'cleanup', kind, id);
    expect(await cleanup('person', 'onebot:20001')).toBe('已删除 person onebot:20001（级联 2 条边）');
    expect(await cleanup('event', 'e1')).toBe('已删除 event e1（级联 2 条边）');
    expect(await cleanup('entity', 'n1')).toBe('已删除 entity n1（级联 2 条边）');
    expect(await cleanup('person', 'onebot:gone')).toBe('未找到 person：onebot:gone');
    expect(await cleanup('person', '20001')).toBe('person id 应为 platform:userId');
    expect(removeNode.mock.calls).toEqual([
      ['person', 'onebot:20001'],
      ['event', 'e1'],
      ['entity', 'n1'],
      ['person', 'onebot:gone'],
    ]);
  });
});

describe('/relation forget-me', () => {
  it('定时任务注入的（没有物理发言者）按这一轮的人认：删的是建任务的人的人物节点', async () => {
    const who = { platform: 'onebot', userId: '30001' };
    const { registry, removeNode } = world();
    await registry.run('relation', {
      sessionId: GROUP,
      platform: 'onebot',
      people: [who],
      args: ['forget-me'],
      raw: '',
    });
    expect(removeNode.mock.calls).toEqual([['person', 'onebot:30001']]);
  });
});
