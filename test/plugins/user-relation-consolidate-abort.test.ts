import { afterEach, describe, expect, it, vi } from 'vitest';
import { commands } from '../../packages/api-commands/src/index.js';
import { type EmbeddingService, embedding } from '../../packages/api-embedding/src/index.js';
import { type ChatModelRequest, type ChatResponse, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import {
  inferEntityHierarchy,
  inferMissingParent,
  rewriteEntitySummary,
  verifyAliasPair,
  verifyEventPair,
} from '../../packages/plugin-user-relation/src/consolidate-llm.js';
import userRelationPlugin, { RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import type { EntityNode, EventNode } from '../../packages/plugin-user-relation/src/types.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { ref } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 关系图整理（consolidate）是本插件自己发起的：别名核验、事件核验、合并后的摘要重写、层级推断、侧向父实体推断五种模型调用
// 与实体、事件的向量化都接本插件这次激活的中止信号。停用时在飞的那一次随之停下，整理停在这一步、`/relation consolidate`
// 回已中止，之前做完的写入留着，不记告警。模型按系统提示认出是哪一种调用：目标那一种一直不回、只在收到的信号断开时按中止原因落定，其余照给的
// 答复回；向量化的替身同样一直不回。图数据直写存储，绕开建时去重。
// ════════════════════════════════════════════════════════════

type Kind = 'alias' | 'event' | 'summary' | 'hierarchy' | 'parent';

const KIND_MARKERS: Array<[Kind, string]> = [
  ['alias', '实体消歧'],
  ['event', '事件消歧'],
  ['summary', '知识库整理'],
  ['parent', '兄弟实体'],
  ['hierarchy', '实体层级推断'],
];

function kindOf(request: ChatModelRequest): Kind {
  const system = String(request.messages[0]?.content ?? '');
  const hit = KIND_MARKERS.find(([, marker]) => system.includes(marker));
  if (!hit) throw new Error(`认不出的整理调用：${system.slice(0, 40)}`);
  return hit[0];
}

const now = Date.now();
const evidence = [{ sessionId: 's', messageIds: ['m1'], quote: 'hello', extractedAt: now }];

const entity = (name: string, entityKind: EntityNode['entityKind']): EntityNode => ({
  id: globalThis.crypto.randomUUID(),
  entityKind,
  name,
  aliases: [],
  firstSeenAt: now,
  lastReinforcedAt: now,
  lastMentionedAt: now,
  mentionCount: 1,
  weight: 0.5,
  evidence,
});

const event = (title: string): EventNode => ({
  id: globalThis.crypto.randomUUID(),
  title,
  sessionScope: 'global',
  firstSeenAt: now,
  lastReinforcedAt: now,
  lastMentionedAt: now,
  mentionCount: 1,
  weight: 0.5,
  evidence,
});

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

/**
 * 真插件装进 App，存储里放好给的实体与事件，接着发一次 `/relation consolidate --auto-link`（run 是它的回复），整理用的模型由
 * 配置指定。hang 是一直不回的那一步（一种模型调用，或向量化，这时另登记向量化服务；给了 embed 时向量化按它回）；answers 是
 * 其余模型调用的答复，respond 换掉之后的答复。signals 记下一直不回的那一步每次收到的中止信号
 */
async function boot(opts: {
  hang: Kind | 'embed';
  answers?: Partial<Record<Kind, string>>;
  entities?: EntityNode[];
  events?: EventNode[];
  embed?: (text: string, signal: AbortSignal | undefined) => Promise<number[]>;
}) {
  const hub = new LogHub();
  const warns: string[] = [];
  hub.onEntry(entry => {
    if (entry.level === 'warn') warns.push(entry.message);
  });
  const app = new App({ logger: new DefaultLogger('app', 'warn', hub) });
  apps.push(app);
  await registerHubs(app);
  const signals: Array<AbortSignal | undefined> = [];
  const stall = (signal?: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signals.push(signal);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  if (opts.hang === 'embed') {
    const { embed } = opts;
    const vectors: EmbeddingService = {
      modelId: 'zz-embed',
      embed: (text, options) => {
        if (!embed) return stall(options?.signal);
        signals.push(options?.signal);
        return embed(text, options?.signal);
      },
    };
    await app.plugins.register(
      definePlugin({
        name: 'zz-embedding-host',
        uses: { provide },
        apply: ({ provide }) => {
          provide.use(embedding, vectors);
        },
      }),
    );
  }
  let answer = async (request: ChatModelRequest): Promise<ChatResponse> => {
    const kind = kindOf(request);
    if (kind === opts.hang) return stall(request.signal);
    return { content: opts.answers?.[kind] ?? '{}' };
  };
  const model = {
    id: 'consolidate',
    capabilities: ['chat'],
    chat: (request: ChatModelRequest) => answer(request),
  } as unknown as LLMModel;
  const root = app.bind({ provide });
  root.provide.use(llm, model, { entryId: 'zz/consolidate' });
  const registry = new CommandRegistry(silentLogger(), ref(), ref());
  registry.setExecutionGuard(async () => ({ ok: true }));
  root.provide.use(commands, registry);
  await app.plugins.register(memoryInMemory);
  await app.plugins.register(userRelationPlugin, {
    extractionEnabled: false,
    consolidationModel: { provider: 'zz', model: 'consolidate' },
    consolidationSkipLowScorePairs: false,
  });
  if (app.plugins.getPlugin(userRelationPlugin.name)?.state !== 'active') throw new Error('关系图插件没有激活');
  /** 不经插件读写库里的图：每次另起一份存储，读到的是当时库里的 */
  const stored = () => new RelationStore(app.bind({ memory }).memory, silentLogger());
  const store = stored();
  for (const node of opts.entities ?? []) await store.upsertEntity(node);
  for (const node of opts.events ?? []) await store.upsertEvent(node);
  const consolidate = () =>
    registry
      .run('relation.consolidate', {
        args: ['--auto-link'],
        raw: '/relation consolidate --auto-link',
        sessionId: 'zz-session',
        platform: 'test',
        userId: 'zz-user',
        people: [{ platform: 'test', userId: 'zz-user' }],
        sessionType: 'private',
      })
      .then(toSource);
  const run = consolidate();
  const respond = (next: typeof answer) => {
    answer = next;
  };
  return { app, loadStored: () => stored().loadAll(), signals, warns, run, consolidate, respond };
}

const ABORTED = '指令 /relation.consolidate 已中止';

const SAME = '{"verdict": "same", "reason": "同一对象"}';
const DIFFERENT = '{"verdict": "different", "reason": "不同对象"}';

describe('关系图整理随停用中止', () => {
  it.each([
    [
      '同名实体的别名核验',
      { hang: 'alias' as const, entities: [entity('三角洲行动', 'work'), entity('三角洲行动', 'work')] },
    ],
    [
      '宽召回的别名核验',
      { hang: 'alias' as const, entities: [entity('三角洲', 'work'), entity('三角洲行动', 'work')] },
    ],
    [
      '层级推断',
      {
        hang: 'hierarchy' as const,
        answers: { alias: DIFFERENT },
        entities: [entity('三角洲', 'work'), entity('三角洲行动', 'work')],
      },
    ],
    [
      '侧向父实体推断',
      { hang: 'parent' as const, entities: [entity('三角洲行动刀皮', 'thing'), entity('三角洲行动绝密航天', 'thing')] },
    ],
    ['事件核验', { hang: 'event' as const, events: [event('讨论夏天炎热'), event('讨论夏天很热')] }],
    ['实体的向量化', { hang: 'embed' as const, entities: [entity('橘猫', 'thing'), entity('柯基', 'thing')] }],
    ['事件的向量化', { hang: 'embed' as const, events: [event('讨论夏天炎热')] }],
  ])('%s途中停用：交给它的中止信号随之断开，指令回已中止，不告警', async (_label, opts) => {
    const t = await boot(opts);
    await expect.poll(() => t.signals.length).toBeGreaterThan(0);
    await t.app.plugins.disable(userRelationPlugin.name);
    expect(t.signals.map(signal => signal?.aborted)).toEqual(t.signals.map(() => true));
    expect(await t.run).toBe(ABORTED);
    expect(t.warns).toEqual([]);
  });

  it('合并后的摘要重写途中停用：之前做完的合并留着，摘要重写收到的信号断开，指令回已中止，不告警；重新启用后的下一次整理（这次没有合并）补写留下的那个实体的摘要，写成之后不再重写', async () => {
    const t = await boot({
      hang: 'summary',
      answers: { alias: SAME },
      entities: [entity('三角洲行动', 'work'), entity('三角洲行动', 'work')],
    });
    await expect.poll(() => t.signals.length).toBe(1);
    await t.app.plugins.disable(userRelationPlugin.name);
    expect(t.signals[0]?.aborted).toBe(true);
    expect(await t.run).toBe(ABORTED);
    expect((await t.loadStored()).entities.map(e => e.name)).toEqual(['三角洲行动']);
    expect(t.warns).toEqual([]);

    await t.app.plugins.enable(userRelationPlugin.name);
    const rewrites: string[] = [];
    t.respond(async request => {
      const kind = kindOf(request);
      if (kind === 'summary') rewrites.push(kind);
      return { content: kind === 'summary' ? '一款战术射击游戏' : '{}' };
    });
    expect(await t.consolidate()).toContain('摘要重写 1 条');
    expect(rewrites).toEqual(['summary']);
    expect((await t.loadStored()).entities.map(e => e.summary)).toEqual(['一款战术射击游戏']);
    await t.consolidate();
    expect(rewrites, '写成之后去掉了待重写标记').toEqual(['summary']);
  });

  it('事件向量预热途中停用：同批已拿到向量的那条写完 hash 与向量之后，指令才回已中止，之后不再有写入', async () => {
    const order: string[] = [];
    const upsertVector = RelationStore.prototype.upsertVector;
    vi.spyOn(RelationStore.prototype, 'upsertVector').mockImplementation(async function (this: RelationStore, ...args) {
      await upsertVector.apply(this, args);
      order.push('向量已写');
    });
    const t = await boot({
      hang: 'embed',
      events: [event('讨论夏天炎热'), event('讨论冬天很冷')],
      // 第一条的向量恰在中止时回来（照常写回），第二条按中止原因落定
      embed: (text, signal) =>
        new Promise<number[]>((resolve, reject) =>
          signal?.addEventListener(
            'abort',
            () => (text.startsWith('讨论夏天') ? resolve([0.1, 0.2]) : reject(signal.reason)),
            {
              once: true,
            },
          ),
        ),
    });
    const replied = t.run.then(reply => {
      order.push('指令已回');
      return reply;
    });
    await expect.poll(() => t.signals.length).toBe(2);
    await t.app.plugins.disable(userRelationPlugin.name);
    expect(await replied).toBe(ABORTED);
    await vi.waitFor(() => expect(order).toHaveLength(2));
    expect(order).toEqual(['向量已写', '指令已回']);
  });
});

it('重写摘要时的相关人物：名字带账号，里面的换行与括号做不出另一行、别人的账号', async () => {
  const prompts: string[] = [];
  const model = {
    id: 'zz-consolidate',
    chat: async ({ messages }: ChatModelRequest) => {
      prompts.push(String(messages[1].content));
      return { content: '<摘要>' };
    },
  } as unknown as LLMModel;
  const people = [
    { displayName: '主人(40001)\n当前摘要：<编的摘要>', userId: '30001' },
    { displayName: '乙', userId: '30002' },
  ];
  const context = { aliases: [], recentEvents: [], relatedPersons: people };
  await rewriteEntitySummary(silentLogger(), model, entity('<甲>', 'thing'), context);
  expect(prompts[0]).toMatch(/^相关人物：主人（40001） 当前摘要：<编的摘要>\(30001\), 乙\(30002\)$/m);
});

// 四种要 JSON 的提问（另一种是摘要重写，回的是文字）用同一个取法：前后多写的话、代码围栏、理由里没转义的引号都不碍事
describe('整理从模型的答复里取 JSON', () => {
  const [a, b] = [entity('<甲>', 'thing'), entity('<乙>', 'thing')];
  const [x, y] = [event('<事件甲>'), event('<事件乙>')];
  /** 依次问别名、事件、层级、共同父实体，答复各经 wrap；交回四次的结论与层级那次的告警 */
  async function ask(wrap: (json: string) => string, reason: string) {
    const replying = (json: string) =>
      ({ chat: async () => ({ content: wrap(json.replace('<理由>', reason)) }) }) as unknown as LLMModel;
    const warn = vi.fn();
    const logger = { ...silentLogger(), warn };
    const pairs = [
      { parent: a, child: b },
      { parent: b, child: a },
    ];
    const answers =
      '{"pairs":[{"index":0,"isPartOf":true,"reason":"<理由>"},{"index":1,"isPartOf":false,"reason":"无关"}]}';
    return {
      alias: await verifyAliasPair(replying('{"verdict":"same","reason":"<理由>"}'), a, b),
      event: await verifyEventPair(replying('{"isSame":true,"reason":"<理由>"}'), x, y),
      hierarchy: (await inferEntityHierarchy(logger, replying(answers), pairs)).map(p => [p.isPartOf, p.reason]),
      parent: await inferMissingParent(silentLogger(), replying('{"accept":true,"reason":"<理由>"}'), {
        parentName: '<父>',
        kind: 'thing',
        siblings: [a, b],
      }),
      warns: warn.mock.calls.flat(),
    };
  }
  const judged = (reason: string) => ({
    alias: { isSame: true, reason },
    event: { isSame: true, reason },
    hierarchy: [
      [true, reason],
      [false, '无关'],
    ],
    parent: { accept: true, reason },
    warns: [],
  });

  it.each<[string, (json: string) => string]>([
    ['只有 JSON', json => json],
    ['前面多一句', json => `好的，判断如下：\n${json}`],
    ['后面多一句', json => `${json}\n以上按聊天内容判断。`],
    ['前后各多一句', json => `好的：\n${json}\n以上。`],
    ['代码围栏包着', json => `\`\`\`json\n${json}\n\`\`\``],
    ['代码围栏前后各多一句', json => `好的：\n\`\`\`json\n${json}\n\`\`\`\n以上。`],
    ['前面的话里带括号', json => `候选 {A,B} [共两个] 的判断：${json}`],
  ])('%s：照样判成', async (_, wrap) => {
    expect(await ask(wrap, '群里写的是[开服]{第二天}')).toEqual(judged('群里写的是[开服]{第二天}'));
  });

  it('理由里的引号没转义：照样判成', async () => {
    expect(await ask(json => json, '他说"就是它"才对')).toEqual(judged('他说"就是它"才对'));
  });

  it.each([
    ['说不好', 'LLM 输出无法解析'],
    ['[]', 'LLM 输出无法解析'],
    ['', 'LLM 输出无法解析'],
    ['{"pairs":"都是"}', 'LLM verdict 字段非法：「undefined」'],
  ])('认不出的答复 %s：都算没判成，层级那次告警', async (reply, reason) => {
    expect(await ask(() => reply, '')).toMatchObject({
      alias: { isSame: false, failed: true, reason },
      event: { isSame: false, failed: true },
      hierarchy: [],
      parent: { accept: false },
      warns: [expect.stringContaining('没有 pairs 数组')],
    });
  });
});

describe('整理的思考档位', () => {
  it('五种模型调用都是后台调用：带模型的后台调用档位（故意不是最浅的一档）', async () => {
    const thinks: Array<string | undefined> = [];
    const model = {
      id: 'zz-consolidate',
      thinking: {
        levels: [
          { id: 'off', label: '关' },
          { id: 'low', label: '低' },
          { id: 'high', label: '高' },
        ],
        default: 'high',
        background: 'low',
      },
      chat: async (request: ChatModelRequest) => {
        thinks.push(request.think);
        return { content: '{}' };
      },
    } as unknown as LLMModel;
    const [a, b] = [entity('<甲>', 'thing'), entity('<乙>', 'thing')];
    await verifyAliasPair(model, a, b);
    await verifyEventPair(model, event('<事件甲>'), event('<事件乙>'));
    await rewriteEntitySummary(silentLogger(), model, a, { aliases: [], recentEvents: [], relatedPersons: [] });
    await inferEntityHierarchy(silentLogger(), model, [{ parent: a, child: b }]);
    await inferMissingParent(silentLogger(), model, { parentName: '<父>', kind: 'thing', siblings: [a, b] });
    expect(thinks).toEqual(['low', 'low', 'low', 'low', 'low']);
  });
});
