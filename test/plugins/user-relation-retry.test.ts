import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type ChatModelRequest, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { type MemoryService, type MetadataOp, memory } from '../../packages/api-memory/src/index.js';
import { persona } from '../../packages/api-persona/src/index.js';
import { App, lifecycle, logger, provide } from '../../packages/core/src/index.js';
import { EXTRACTOR_CONFIG_DEFAULTS, RelationExtractor } from '../../packages/plugin-user-relation/src/extractor.js';
import { RelationService } from '../../packages/plugin-user-relation/src/service.js';
import { RELATION_NAMESPACE, RelationStore } from '../../packages/plugin-user-relation/src/store.js';
import type { EvidenceRef } from '../../packages/plugin-user-relation/src/types.js';
import { provideEvents } from '../fixtures/hubs.js';
import { MEMORY_BACKENDS } from '../fixtures/memory-backends.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { stoppable } from '../fixtures/stoppable-memory.js';
import { extractNow } from '../fixtures/user-relation.js';
import { stream } from '../helpers/interleave.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 加大种子数：AALIS_FUZZ_SEEDS=2000；从别处起：AALIS_FUZZ_FROM=5000；复现单个种子：AALIS_FUZZ_SEED=38
const ONE = Number(process.env.AALIS_FUZZ_SEED);
const SEEDS = Number(process.env.AALIS_FUZZ_SEEDS) || 60;
const FROM = Number(process.env.AALIS_FUZZ_FROM) || 1;
const seeds = ONE ? [ONE] : Array.from({ length: SEEDS }, (_, i) => FROM + i);

// 提取与整理在每一次写上断开一次、再来一次，四家记忆后端逐家跑，比整张图

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

/** 一次提交全成或全不成的后端 */
const ATOMIC = ['inmemory', 'sqlite'];
const FAILURES = [
  ['之后一直写不进', {}],
  ['只断这一次', { once: true }],
  ['落了库才报错', { landed: true }],
] as const;

const put = (key: string, data: Record<string, unknown>): MetadataOp => ({
  op: 'put',
  namespace: RELATION_NAMESPACE,
  key,
  data,
});
const at = { firstSeenAt: 1, lastReinforcedAt: 1 };
const seen = { ...at, lastMentionedAt: 1, mentionCount: 1, weight: 0.5 };
const said = (id: string): EvidenceRef[] => [{ sessionId: 's', messageIds: [id], quote: `<${id}>`, extractedAt: 1 }];
const person = (userId: string, mentionCount = 1) =>
  put(`person:p:${userId}`, {
    id: `p:${userId}`,
    platform: 'p',
    userId,
    ...at,
    lastSeenAt: 1,
    lastMentionedAt: 1,
    mentionCount,
  });
const entity = (id: string, name: string) =>
  put(`entity:${id}`, { ...seen, id, name, entityKind: 'work', evidence: said(`${id}-0`) });
const event = (id: string, title: string, sessionScope = 's') =>
  put(`event:${id}`, { ...seen, id, title, sessionScope, evidence: said(`${id}-0`) });
const edge = (id: string, weight: number, link: Record<string, unknown>) =>
  put(`edge:${id}`, { ...at, id, weight, evidence: said(id), ...link });

/** 库里的整张关系图连否决记录：节点写名字，不看新编的编号；几个字段、几个别名、几条证据、一条证据引的几条消息不计先后 */
async function picture(mem: MemoryService) {
  const listed = await mem.listMetadata(RELATION_NAMESPACE);
  const names = listed.flatMap(({ key, data }) =>
    key.startsWith('edge:') ? [] : [[data.id, data.name ?? data.title ?? data.id] as [string, string]],
  );
  const records = listed.map(({ key, data }) => {
    const { id: _, evidence = [], ...rest } = data as { id?: string; evidence?: EvidenceRef[]; aliases?: string[] };
    rest.aliases = rest.aliases?.toSorted();
    const quoted = evidence.map(e => JSON.stringify([e.sessionId, e.messageIds.toSorted(), e.extractedAt, e.quote]));
    const text = JSON.stringify([key.startsWith('edge:') ? '边' : key, Object.entries(rest).sort(), quoted.sort()]);
    return names.reduce((all, [id, name]) => all.replaceAll(id, `<${name}>`), text);
  });
  return records.sort();
}

/**
 * 从 start 起做一遍 work，再在它的每一次写上各断一次、再做一遍；final 是比之前两边都做的。交回一次做完的图，与断在哪一条之后的结果
 * 不一样
 */
async function everyStop(
  open: (typeof MEMORY_BACKENDS)[number][1],
  atomic: boolean,
  failure: Parameters<typeof stoppable>[2],
  start: readonly MetadataOp[],
  makeWork: (mem: MemoryService) => (failed: boolean) => Promise<unknown>,
  view = (records: string[], _left: number, _written: number) => records,
) {
  const run = async (left: number) => {
    const { mem, stop } = await open();
    await mem.commitMetadata(start);
    const { budget, handle } = stoppable(mem, atomic, failure);
    const work = makeWork(handle);
    budget.left = left;
    if (left < Number.POSITIVE_INFINITY) {
      await work(true);
      expect(budget.stopped, `第 ${left} 条`).toBe(true);
      budget.left = Number.POSITIVE_INFINITY;
    }
    await work(false);
    const { written } = budget;
    const records = await picture(mem);
    await stop();
    return { written, records };
  };
  const whole = await run(Number.POSITIVE_INFINITY);
  const bad: string[] = [];
  for (let left = 0; left < whole.written; left++) {
    const [once, again] = [whole.records, (await run(left)).records].map(r => view(r, left, whole.written));
    const [missing, extra] = [once.filter(r => !again.includes(r)), again.filter(r => !once.includes(r))];
    if (missing.length || extra.length || once.length !== again.length)
      bad.push([`断在第 ${left} 条之后`, ...missing.map(r => `  少 ${r}`), ...extra.map(r => `  多 ${r}`)].join('\n'));
  }
  return { whole, bad };
}

// 文件记忆写盘慢，只跑头一种断法；另两种由同样逐条落库的 mongodb 跑
const backends = MEMORY_BACKENDS.flatMap(([name, open]) =>
  FAILURES.slice(0, name === 'files' ? 1 : undefined).map(
    ([how, failure]) => [name, how, open, ATOMIC.includes(name), failure] as const,
  ),
);

// ----- 提取 -----

const MESSAGES = [
  ['a', '我超喜欢三角洲，三角洲就是三角洲行动，昨晚和小乙一起打了排位，他是我朋友'],
  ['b', '昨晚那把我们叫它上分夜，用新电脑打的'],
];
const cite = (id: string, quote: string) => ({ evidence: { messageIds: [id], quote } });
const by = (userId: string) => ({ personPlatform: 'p', personUserId: userId });
/**
 * 一批话提出的：已有与新的节点、一批里合并掉的别名、角色升级、一人对一事先旁观又有另外两种角色、一事对一物的两种关系、取代「只是眼熟」；
 * 边都带说明，每条都有证据
 */
const EXTRACTION = {
  persons: [
    { platform: 'p', userId: 'a', displayName: '小甲' },
    { platform: 'p', userId: 'b', displayName: '小乙' },
  ],
  events: [
    { refKey: 'v', title: '昨晚打排位', summary: '<一起打排位>', ...cite('m1', '昨晚和小乙一起打了排位') },
    { refKey: 'w', title: '上分夜', ...cite('m2', '昨晚那把我们叫它上分夜') },
    { refKey: 'z', existingEventId: 'ev-周赛', title: '周赛', summary: '<新的说明>', ...cite('m2', '昨晚那把') },
  ],
  entities: [
    { refKey: 'a', name: '三角洲', entityKind: 'work', ...cite('m1', '我超喜欢三角洲') },
    { refKey: 'b', name: '三角洲行动', entityKind: 'work', ...cite('m1', '三角洲就是三角洲行动') },
    {
      refKey: 'c',
      existingEntityId: 'en-电脑',
      name: '电脑',
      aliases: ['新电脑'],
      entityKind: 'work',
      ...cite('m2', '用新电脑打的'),
    },
  ],
  personEventEdges: [
    {
      ...by('a'),
      eventRefKey: 'v',
      role: 'participant',
      description: '<一起打>',
      sentiment: 'positive',
      ...cite('m1', '一起打了排位'),
    },
    { ...by('b'), eventRefKey: 'v', role: 'participant', description: '<一起打>', ...cite('m1', '一起打了排位') },
    { ...by('b'), eventRefKey: 'w', role: 'initiator', description: '<起的名字>', ...cite('m2', '我们叫它上分夜') },
    // 两个人都先旁观、再是另外两种角色：发起的证据，乙的是新的一条，甲的就是旁观的那条
    ...['b', 'a'].flatMap(userId => [
      { ...by(userId), eventRefKey: 'z', role: 'witness', description: '<在场>', ...cite('m1', '昨晚和小乙') },
      { ...by(userId), eventRefKey: 'z', role: 'target', description: '<被叫来>', ...cite('m2', '我们叫它') },
    ]),
    { ...by('b'), eventRefKey: 'z', role: 'initiator', ...cite('m2', '昨晚那把我们') },
    { ...by('a'), eventRefKey: 'z', role: 'initiator', ...cite('m1', '昨晚和小乙') },
  ],
  personEntityEdges: [
    {
      ...by('a'),
      entityRefKey: 'a',
      role: 'enthusiast',
      description: '<超喜欢>',
      sentiment: 'positive',
      ...cite('m1', '我超喜欢三角洲'),
    },
    { ...by('b'), entityRefKey: 'c', role: 'owner', description: '<新买的>', ...cite('m2', '用新电脑打的') },
  ],
  personPersonEdges: [
    {
      fromPlatform: 'p',
      fromUserId: 'a',
      toPlatform: 'p',
      toUserId: 'b',
      relationType: 'friend',
      hierarchy: 'peer',
      description: '<朋友>',
      ...cite('m1', '他是我朋友'),
    },
  ],
  eventEventEdges: [
    {
      fromEventRefKey: 'w',
      toEventRefKey: 'v',
      relationType: 'is-alias-of',
      directed: true,
      description: '<同一晚>',
      ...cite('m2', '昨晚那把我们叫它上分夜'),
    },
    {
      fromEventRefKey: 'v',
      toEventRefKey: 'z',
      relationType: 'follows',
      description: '<在它之后>',
      ...cite('m2', '昨晚那把'),
    },
  ],
  eventEntityEdges: [
    {
      eventRefKey: 'v',
      entityRefKey: 'a',
      relationType: 'about',
      description: '<打的是它>',
      ...cite('m1', '一起打了排位'),
    },
    {
      eventRefKey: 'w',
      entityRefKey: 'c',
      relationType: 'uses',
      description: '<用它打>',
      ...cite('m2', '用新电脑打的'),
    },
    { eventRefKey: 'v', entityRefKey: 'c', relationType: 'related', ...cite('m1', '昨晚和小乙一起打了排位') },
  ],
  entityEntityEdges: [
    {
      fromEntityRefKey: 'a',
      toEntityRefKey: 'b',
      relationType: 'is-alias-of',
      directed: true,
      description: '<就是>',
      ...cite('m1', '三角洲就是三角洲行动'),
    },
    {
      fromEntityRefKey: 'c',
      toEntityRefKey: 'b',
      relationType: 'related',
      description: '<用来玩>',
      ...cite('m2', '用新电脑打的'),
    },
  ],
};

/** 一批话的提取：模型照 reply 交回内容；断过之后再来的一次读同一批话 */
function extraction(messages: string[][], reply: (prompt: string) => unknown) {
  const app = new App({ logger: silentLogger() });
  onTestFinished(() => app.stop());
  provideEvents(app);
  const host = app.bind({ provide, events, logger, memory, llm, persona, lifecycle });
  const chat = async (request: ChatModelRequest) => ({
    content: JSON.stringify(reply(request.messages.map(m => m.content).join('\n'))),
  });
  const model = { id: 'stub', contextLength: 8000, capabilities: ['chat'], chat } as unknown as LLMModel;
  host.provide.use(llm, model, { label: 'stub', entryId: 'stub/extract' });
  const cfg = { ...EXTRACTOR_CONFIG_DEFAULTS, evictionEnabled: false, strictSelfAssertion: false };
  return (mem: MemoryService) => {
    const service = new RelationService(new RelationStore(fixedRef(mem), silentLogger()), silentLogger());
    const extractor = new RelationExtractor(host, service, cfg, () => true);
    const saved = (async () => {
      for (const [i, [userId, content]] of messages.entries())
        await mem.saveMessage('s', {
          role: 'user',
          content,
          timestamp: 10 + i,
          metadata: { messageId: `m${i + 1}`, userId, platform: 'p', nickname: `<${userId}>` },
        });
    })();
    return async (failed: boolean) => {
      await saved;
      const done = extractNow(extractor, 's');
      if (failed) await expect(done).rejects.toThrow('存储出错');
      else expect(await done).toBe(true);
    };
  };
}

/**
 * 人物的提及没有证据可认，这批的人放在最后一次提交里：这一次只写成一部分、或写成了却报错的，再来时已写下的人多计一次，只在这时不比
 * 他们的提及次数
 */
const uncounted = (atomic: boolean, { landed = false }: Parameters<typeof stoppable>[2] = {}) => {
  return (records: string[], left: number, written: number) => {
    const people = records.filter(r => r.startsWith('["person:') && r.includes('["lastMentionedAt",1000000]')).length;
    const counted = left - (written - people) + (landed ? (atomic ? people : 1) : 0);
    if (counted <= 0 || (atomic && !landed)) return records;
    return records.map(r => (r.startsWith('["person:') ? r.replace(/\["mentionCount",\d+\]/, '["mentionCount"]') : r));
  };
};

it.each(backends)(
  '提取写到一半存储报错，留到下一批再提，整张图与一次写完的相同（%s，%s）',
  async (_, _how, open, atomic, failure) => {
    const friends = { kind: 'person-person', fromPersonId: 'p:b', toPersonId: 'p:a', directed: false };
    const start = [
      person('b', 3),
      event('ev-周赛', '周赛'),
      entity('en-电脑', '电脑'),
      edge('e1', 0.35, { ...friends, relationType: 'familiar' }),
      edge('e2', 0.45, { kind: 'person-entity', fromPersonId: 'p:b', toEntityId: 'en-电脑', role: 'owner' }),
    ];
    const { whole, bad } = await everyStop(
      open,
      atomic,
      failure,
      start,
      extraction(MESSAGES, () => EXTRACTION),
      uncounted(atomic, failure),
    );
    const mentions = whole.records.flatMap(
      r =>
        r
          .match(/^\["(\S+?:<.+?>)".*"mentionCount",(\d+)/)
          ?.slice(1)
          .join(' ') ?? [],
    );
    expect(mentions).toEqual([
      'entity:<三角洲行动> 1',
      'entity:<电脑> 2',
      'event:<周赛> 2',
      'event:<昨晚打排位> 1',
      'person:<p:a> 1',
      'person:<p:b> 4',
    ]);
    expect(bad.join('\n')).toBe('');
  },
  600_000,
);

/**
 * 随机的一批提取：节点有新有旧（旧的照提示里列的编号），边随便连，别名可以连成串、连成圈；每条都有证据，引其中一句话。一人对一事
 * 先旁观又有另外两种角色、一事对一物有几种关系的见上一条
 */
function randomExtraction(seed: number, messages: string[][], prompt: string) {
  const { int, chance, pick } = stream(seed);
  const many = <T>(count: number, make: (i: number) => T) => Array.from({ length: count }, (_, i) => make(i));
  const seen = () => {
    const i = int(messages.length);
    return { evidence: { messageIds: [`m${i + 1}`], quote: messages[i][1] } };
  };
  const known = (key: string, id: string) => (prompt.includes(id) ? { [key]: id } : {});
  const told = (i: number) => (chance(0.7) ? { description: `<说明${i}>` } : {});
  const mood = () => (chance(0.3) ? { sentiment: pick(['positive', 'negative']) } : {});
  const [v, e, u] = [() => `v${int(3)}`, () => `e${int(4)}`, () => pick(['a', 'b', 'c'])];
  return {
    events: many(3, i => ({
      refKey: `v${i}`,
      title: `事件${i}`,
      ...known('existingEventId', `ev-${i}`),
      ...seen(),
    })),
    entities: many(4, i => ({
      refKey: `e${i}`,
      name: `实体${i}`,
      entityKind: 'work',
      ...known('existingEntityId', `en-${i}`),
      ...seen(),
    })),
    personEventEdges: many(int(5), i => ({
      ...by(u()),
      eventRefKey: v(),
      role: pick(['participant', 'initiator', 'target']),
      ...told(i),
      ...mood(),
      ...seen(),
    })),
    personEntityEdges: many(int(5), i => ({
      ...by(u()),
      entityRefKey: e(),
      role: pick(['mentioned', 'enthusiast', 'owner']),
      ...told(i),
      ...mood(),
      ...seen(),
    })),
    personPersonEdges: many(int(3), i => ({
      fromPlatform: 'p',
      fromUserId: u(),
      toPlatform: 'p',
      toUserId: u(),
      relationType: pick(['familiar', 'friend']),
      ...told(i),
      ...seen(),
    })),
    eventEventEdges: many(int(4), i => ({
      fromEventRefKey: v(),
      toEventRefKey: v(),
      relationType: pick(['is-alias-of', 'follows', 'related']),
      ...told(i),
      ...seen(),
    })),
    eventEntityEdges: many(int(5), i => ({
      eventRefKey: v(),
      entityRefKey: e(),
      relationType: 'about',
      ...told(i),
      ...seen(),
    })),
    entityEntityEdges: many(int(4), i => ({
      fromEntityRefKey: e(),
      toEntityRefKey: e(),
      relationType: pick(['is-alias-of', 'part-of', 'related']),
      ...told(i),
      ...seen(),
    })),
  };
}

it('随机的一批提取，断在哪一次写上都一样：再提一次，整张图与一次写完的相同', async () => {
  const messages = ['a', 'b', 'c', 'a', 'b'].map((userId, i) => [userId, `第${i}句话说的是别的`]);
  const start = [person('a', 2), event('ev-0', '事件0'), entity('en-0', '实体0'), entity('en-1', '实体1')];
  const bad: string[] = [];
  let seed = 0;
  const makeWork = extraction(messages, prompt => randomExtraction(seed, messages, prompt));
  for (seed of seeds) {
    const [atomic, failure] = [seed % 2 === 0, FAILURES[seed % 3][1]];
    const view = uncounted(atomic, failure);
    const found = await everyStop(MEMORY_BACKENDS[0][1], atomic, failure, start, makeWork, view);
    if (found.bad.length) bad.push(`种子 ${seed}：${found.bad[0]}`);
  }
  expect(bad.join('\n')).toBe('');
}, 3_600_000);

// ----- 整理 -----

/** 模型判是同一个的几对名字；判不是的、判上下位的见 answer */
const SAME = [
  ['星图', '星 图'],
  ['北城', '北城老街'],
  ['北城老街', '老街'],
  ['打三角洲排位', '上分三角洲'],
  ['吃火锅', '吃火锅看电影'],
  ['吃火锅看电影', '看电影'],
  ['周会', '周会'],
].map(pair => pair.toSorted().join('|'));

function answer(prompt: string) {
  const names = [...prompt.matchAll(/^(?:名称|标题)：(.+)$/gm)].map(m => m[1]);
  const reason = '<理由>';
  if (prompt.startsWith('判断以下两个')) {
    const isSame = SAME.includes(names.toSorted().join('|'));
    if (names.includes('红警三起义'))
      return { verdict: 'hierarchy', parent: names[0] === '红警三' ? 'A' : 'B', reason };
    return { isSame, verdict: isSame ? 'same' : 'different', reason };
  }
  if (prompt.startsWith('请判断以下'))
    return {
      pairs: [...prompt.matchAll(/^\[(\d+)\] 父实体：(\S+?)（/gm)].map(m => ({
        index: Number(m[1]),
        isPartOf: m[2] === '银河系',
        reason,
      })),
    };
  return { accept: true, suggestedName: '反恐精英', reason };
}
const stub = {
  id: 'stub',
  capabilities: ['chat'],
  chat: async ({ messages }: ChatModelRequest) => {
    const prompt = String(messages.at(-1)?.content);
    const name = prompt.match(/^实体名称：(.+)$/m)?.[1];
    const aliases = prompt
      .match(/^所有别名：(.+)$/m)?.[1]
      .split(', ')
      .sort();
    return { content: name ? `<${name}，又叫${aliases}>` : JSON.stringify(answer(prompt)) };
  },
};
const consolidateLlm = {
  models: ref<LLMModel>([{ instance: stub as unknown as LLMModel, contextId: 'stub/consolidate' }]),
  modelRef: {},
};

/** 一次整理做得到的都有：同名、名字相近连成一串、上下位、判不是、推断出的父实体，事件的跨会话同名、靠共同参与人认出的、连成一串的 */
function messyGraph(): MetadataOp[] {
  const names = [
    '星图',
    '星 图',
    '北城',
    // 连成一串的三个，中间那个编号排在最后：离主节点的远近与编号的先后相反
    '老街',
    '北城老街',
    '红警三',
    '红警三起义',
    '月亮湾',
    '月亮湾公园',
    '银河系',
    '银河系手册',
    'CSGO2饰品',
    'CSGO2赛事',
  ];
  const entities = names.map((name, i) => entity(`en-${String(i).padStart(2, '0')}`, name));
  const titles = ['打三角洲排位', '上分三角洲', '吃火锅', '吃火锅看电影', '看电影', '周会'];
  const found = titles.map((title, i) => event(`ev-${i}`, title));
  const users = ['1', '2', '3', '4'];
  let next = 0;
  const id = () => `e${String(next++).padStart(2, '0')}`;
  const took = (userId: string, toEventId: string, role = 'participant') =>
    edge(id(), 0.4, { kind: 'person-event', fromPersonId: `p:${userId}`, toEventId, role });
  const about = (fromEventId: string, toEntityId: string, relationType = 'about') =>
    edge(id(), 0.35, { kind: 'event-entity', fromEventId, toEntityId, relationType, directed: true });
  return [
    ...users.map(userId => person(userId)),
    ...entities,
    ...found,
    event('ev-9', '周会', 'global'),
    ...users.flatMap(userId => [took(userId, 'ev-0'), took(userId, 'ev-1'), took(userId, 'ev-2')]),
    took('1', 'ev-3'),
    took('1', 'ev-4'),
    took('1', 'ev-5'),
    took('2', 'ev-9'),
    // 没折叠过的旧边
    took('1', 'ev-0', 'initiator'),
    about('ev-0', 'en-00'),
    about('ev-0', 'en-00', 'part-of'),
    about('ev-1', 'en-01'),
    about('ev-2', 'en-02'),
    about('ev-2', 'en-03'),
    about('ev-3', 'en-02'),
    about('ev-4', 'en-04'),
    ...names.flatMap((_, i) => (i < 5 ? [] : [about('ev-5', `en-${String(i).padStart(2, '0')}`)])),
  ];
}

it.each(backends)(
  '整理写到一半存储报错，再整理，整张图与一次做完的相同（%s，%s）',
  async (_, _how, open, atomic, failure) => {
    const makeWork = (mem: MemoryService) => (failed: boolean) => {
      // 断过之后换一份服务，像重启过一样：内存里记着的都不在了
      const service = new RelationService(new RelationStore(fixedRef(mem), silentLogger()), silentLogger());
      const done = service.consolidate({ autoLink: true, llm: consolidateLlm });
      return failed ? done.catch(() => {}) : done;
    };
    // 推断出的父实体与它的几条边一次提交，边在前：逐条落库的断在中间时，留下的边指着没写下的那个，由清悬空边的收走
    const view = (records: string[]) => records.filter(r => atomic || !/"part-of".*"toEntityId","[^<]/.test(r));
    const { whole, bad } = await everyStop(open, atomic, failure, messyGraph(), makeWork, view);
    // 头一次整理该做的都做了：下面几样都有，断在它们各自的写上才算数
    const left = whole.records.flatMap(r => r.match(/^\["(?:entity|event):\S*?:?<(.+?)>"/)?.[1] ?? []);
    expect(left).toEqual([
      'CSGO2赛事',
      'CSGO2饰品',
      '北城',
      '反恐精英',
      '星图',
      '月亮湾',
      '月亮湾公园',
      '红警三',
      '红警三起义',
      '银河系',
      '银河系手册',
      '吃火锅',
      '周会',
      '打三角洲排位',
    ]);
    expect(whole.records.filter(r => r.startsWith('["merge-reject:'))).toHaveLength(4);
    expect(whole.records.filter(r => r.includes('"part-of"]') && r.includes('entity-entity'))).toHaveLength(4);
    expect(bad.join('\n')).toBe('');
  },
  600_000,
);
