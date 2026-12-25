import { describe, expect, it, vi } from 'vitest';
import type { ChatModelRequest, LLMModel } from '../../packages/api-llm/src/index.js';
import { ref } from '../fixtures/service-ref.js';
import {
  addEntityEntityEdge,
  addPersonEntityEdge,
  addPersonEventEdge,
  ev,
  makeService,
  observePerson,
  putEntity,
  putEvent,
  reinforceEntity,
} from '../fixtures/user-relation.js';

// ════════════════════════════════════════════════════════════
// 整理一对一对问是不是同一个，判是的当场合并。模型逐对判，答案可以互相矛盾：判过不是同一个的两个，不经第三个并到一起，
// 并错了撤不回来
// ════════════════════════════════════════════════════════════

const at = { firstSeenAt: 1, lastReinforcedAt: 1, lastMentionedAt: 1, mentionCount: 1, weight: 0.5 };

/** 模型只看两边的名字，照 no 里写的判，没写的都判是同一个；asked 记问过哪几对。各对写成「名字|名字」，名字按字典序 */
function judging(no: Record<string, 'different' | 'hierarchy'>) {
  const asked: string[] = [];
  const chat = async ({ messages }: ChatModelRequest) => {
    const prompt = String(messages.at(-1)?.content);
    if (!prompt.startsWith('判断以下两个')) return { content: '{}' };
    const names = [...prompt.matchAll(/^(?:名称|标题)：(.+)$/gm)].map(m => m[1]);
    const pair = names.sort().join('|');
    asked.push(pair);
    const verdict: string = no[pair] ?? 'same';
    return { content: JSON.stringify({ verdict, isSame: verdict === 'same', parent: 'A', reason: '占位' }) };
  };
  const instance = { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel;
  const llm = { models: ref([{ contextId: 'stub/consolidate', instance }]), modelRef: {} };
  return { asked, options: { autoLink: true, skipLowScorePairs: false, llm } };
}

async function world(kind: 'entity' | 'event' = 'entity') {
  const { store, service } = await makeService();
  /** 建一个节点；busy 的边多，合并时留下它 */
  const add = async (
    id: string,
    name: string,
    { busy = false, aliases = [] as string[], entityKind = 'work' as 'work' | 'thing', sessionScope = 's' } = {},
  ) => {
    const node = { ...at, id, aliases, evidence: [ev({ messageIds: [id] })] };
    if (kind === 'entity') await putEntity(store, { ...node, name, entityKind });
    else await putEvent(store, { ...node, title: name, sessionScope });
    for (const userId of busy ? ['1', '2'] : []) {
      const { id: fromPersonId } = await observePerson(service, 'p', userId);
      const seen = { fromPersonId, evidence: [ev()] };
      if (kind === 'entity') await addPersonEntityEdge(service, { ...seen, toEntityId: id, role: 'owner' });
      else await addPersonEventEdge(service, { ...seen, toEventId: id, role: 'participant' });
    }
  };
  /** 图里剩下的各个节点，各带上并进来的名字 */
  const groups = async () => {
    const { entities, events } = await service.loadAll();
    const names = [...entities.map(e => [e.name, e.aliases]), ...events.map(e => [e.title, e.aliases])];
    return names
      .map(([name, aliases]) => [name, ...(aliases ?? [])].filter(n => n !== '共名').sort())
      .map(group => group.join('、'))
      .sort();
  };
  return { store, service, add, groups };
}

describe('判过不是同一个的，不经第三个并到一起；下次整理也不并、不再问', () => {
  const variants = (['different', 'hierarchy'] as const).flatMap(verdict =>
    [0, 1, 2].flatMap(busy => ([0, 1, 2] as const).map(apart => [verdict, busy, apart] as const)),
  );
  it.each(
    variants,
  )('名字相近的实体：判成 %s，边最多的是第 %i 个，不是同一个的是第 %i 对', async (verdict, busy, apart) => {
    const { service, add, groups } = await world();
    const names = ['星图', '星图计划', '星图计划书'];
    for (const [i, name] of names.entries()) await add(`e${i}`, name, { busy: i === busy });
    const pair = [names[apart], names[(apart + 1) % 3]].sort();
    const { asked, options } = judging({ [pair.join('|')]: verdict });
    let once = 0;
    for (let round = 0; round < 3; round++) {
      await service.consolidate(options);
      if (asked.includes(pair.join('|')))
        expect((await groups()).filter(g => pair.every(name => g.split('、').includes(name)))).toEqual([]);
      once ||= asked.length;
      expect(asked).toHaveLength(once);
    }
  });

  it.each([0, 2])('有共同别名的实体，边最多的是第 %i 个', async busy => {
    const { service, add, groups } = await world();
    for (const [i, name] of ['东站', '西站', '总站'].entries())
      await add(`e${i}`, name, { busy: i === busy, aliases: ['共名'] });
    const { asked, options } = judging({ '东站|西站': 'different' });
    for (let round = 0; round < 2; round++) {
      await service.consolidate(options);
      expect(await groups()).toEqual(['东站、总站', '西站']);
    }
    expect(asked).toEqual(['东站|西站', '东站|总站']);
  });

  it('会话里的两件事，后来都判成与同名的全局事件是同一件：只并进去一件，留下的是全局的', async () => {
    const { service, add, groups } = await world('event');
    await add('v0', '周会', { busy: true });
    await add('v1', '周 会');
    const { options } = judging({ '周 会|周会': 'different' });
    await service.consolidate(options);
    expect(await groups()).toEqual(['周 会', '周会']);
    await add('v2', '周-会', { sessionScope: 'global' });
    for (let round = 0; round < 2; round++) {
      await service.consolidate(options);
      expect(await groups()).toEqual(['周 会', '周-会、周会']);
      expect((await service.loadAll()).events.map(e => e.id).sort()).toEqual(['v1', 'v2']);
    }
  });

  it('上次整理判过的，这次与别的同名而并掉之后仍然算数：名字相近的那一对不再问', async () => {
    const { service, add, groups } = await world();
    await add('e0', '星图计划');
    await add('e1', '星图计划书');
    const { asked, options } = judging({ '星图计划|星图计划书': 'different' });
    await service.consolidate(options);
    await add('e2', '星图-计划', { busy: true, entityKind: 'thing' });
    await service.consolidate(options);
    expect(asked).toEqual(['星图计划|星图计划书', '星图-计划|星图计划']);
    expect(await groups()).toEqual(['星图-计划', '星图计划书']);
  });
});

it.each([
  ['两端没变的跟着并过去，再并进别的也还在，不再问', false],
  ['判过之后有了新证据的不跟过去，重新问', true],
])('照她给的合并时，被并的那个判过的「不是」：%s', async (_, changed) => {
  const { service, add } = await world();
  await add('e0', '星图计划');
  await add('e1', '星图计划书');
  const { asked, options } = judging({ '星图计划|星图计划书': 'different' });
  await service.consolidate(options);
  if (changed) await reinforceEntity(service, 'e0', { evidence: [ev({ messageIds: ['m2'] })] });
  await add('e2', '星图');
  await add('e3', '别的');
  for (const aliasId of ['e0', 'e3'])
    await service.mergeNodes({ kind: 'entity', canonicalId: 'e2', aliasIds: [aliasId], reason: '同一个' });
  await service.consolidate(options);
  expect(asked).toEqual(['星图计划|星图计划书', ...(changed ? ['星图|星图计划书'] : [])]);
});

it('有证据写明是上下级的两个不问、不经第三个并到一起；后面连着的照样并', async () => {
  const { service, add, groups } = await world();
  for (const [i, name] of ['北站', '北站南站', '南站', '南站码头'].entries()) await add(`e${i}`, name, { busy: !i });
  const link = { fromEntityId: 'e2', toEntityId: 'e0', relationType: 'part-of', evidence: [ev()] };
  await addEntityEntityEdge(service, link);
  const { asked, options } = judging({});
  await service.consolidate(options);
  expect(await groups()).toEqual(['北站、北站南站', '南站、南站码头']);
  expect(asked).toEqual(['北站|北站南站', '南站|南站码头']);
});

it('一个的几个别名各是别的实体的名字，每次都并进边更多的那个：同一轮全并完', async () => {
  const { service, add } = await world();
  const names = ['北站', '码头', '灯塔', '车库'];
  for (const [i, name] of names.entries()) {
    await add(`e${i}`, name, { aliases: i ? [] : names.slice(1) });
    for (const userId of ['1', '2', '3'].slice(0, i)) {
      const { id: fromPersonId } = await observePerson(service, 'p', userId);
      await addPersonEntityEdge(service, { fromPersonId, toEntityId: `e${i}`, role: 'owner', evidence: [ev()] });
    }
  }
  const { asked, options } = judging({});
  await service.consolidate(options);
  expect(asked).toEqual(['北站|码头', '灯塔|码头', '灯塔|车库']);
  expect((await service.loadAll()).entities.map(e => e.id)).toEqual(['e3']);
});

it('三个同名的问两遍就并完，不把每一对都问一遍', async () => {
  const { service, add, groups } = await world();
  for (const id of ['e0', 'e1', 'e2']) await add(id, '星图');
  const { asked, options } = judging({});
  await service.consolidate(options);
  expect(asked).toHaveLength(2);
  expect(await groups()).toHaveLength(1);
});

it('别名核验判过「不是」的，这一轮的层级推断不再问一遍；有了新证据之后再问', async () => {
  const { service, add } = await world();
  await add('e0', '星图计划');
  await add('e1', '星图计划书');
  const asked: string[] = [];
  const chat = async ({ messages }: ChatModelRequest) => {
    const alias = String(messages.at(-1)?.content).startsWith('判断以下两个');
    asked.push(alias ? '别名' : '层级');
    return { content: alias ? '{"verdict":"different"}' : '{"pairs":[{"index":0,"isPartOf":false}]}' };
  };
  const instance = { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel;
  const llm = { models: ref([{ contextId: 'stub/consolidate', instance }]), modelRef: {} };
  const options = { autoLink: true, skipLowScorePairs: false, llm };
  for (let round = 0; round < 2; round++) await service.consolidate(options);
  expect(asked).toEqual(['别名']);
  // 没开自动合并时别名不核验，层级推断照问
  await reinforceEntity(service, 'e0', { evidence: [ev({ messageIds: ['m2'] })] });
  await service.consolidate({ ...options, autoLink: false });
  expect(asked).toEqual(['别名', '层级']);
});

it.each([
  ['实体', 'entity'],
  ['事件', 'event'],
] as const)('%s：一份整理没跑完时又整理、又查重，同一对只问一遍；前一份出错的，后一份照跑', async (_, kind) => {
  const { service, add } = await world(kind);
  for (const [i, name] of ['星图', '星图计划', '星图计划书'].entries()) await add(`n${i}`, name);
  const no = {
    '星图|星图计划': 'different',
    '星图|星图计划书': 'different',
    '星图计划|星图计划书': 'different',
  } as const;
  const { asked, options } = judging(no);
  const broken = new Error('<占位存储错误>');
  vi.spyOn(service.store, 'loadAll').mockRejectedValueOnce(broken);
  const failed = service.consolidate(options);
  const later = [service.findEventDuplicates(options), service.consolidate(options), service.consolidate(options)];
  await expect(failed).rejects.toBe(broken);
  await Promise.all(later);
  expect(asked.length).toBeGreaterThan(0);
  expect(asked).toEqual([...new Set(asked)]);
});
