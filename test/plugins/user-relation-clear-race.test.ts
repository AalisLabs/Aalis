import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import type { EmbeddingService } from '../../packages/api-embedding/src/index.js';
import type { ChatModelRequest, LLMModel } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type Logger, provide, services } from '../../packages/core/src/index.js';
import { RelationService, RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { makeService, makeStore } from '../fixtures/user-relation.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 衰减回写（rewriteWeights）按快照逐条写库，PageRank 回写（evictByQuota 第 4 步）逐条核对完一次提交，
// 生产规模要跑十几秒到数分钟。期间执行 /clear all（或清空进行中才启动回写）回执报「关系图已清空」，
// 循环却继续把快照里剩下的节点与边写回，关系图部分复活。清空之后的写入一律不得落库。
// 清空开始时已发出、尚未落库的写入（mongodb 上可能晚于提交删除才落地），清空等它落定再列举删除。
// 清空因此会等在飞的写入：用例里的钩子若在写入的 Promise 内部 await 清空，就成了自己等自己，
// 所以钩子只发起清空，由用例在回写返回后再 await。
// ════════════════════════════════════════════════════════════

/**
 * 关系图服务 + memory 包装：可在「下一次命中的 saveMetadata 落盘之前 / 之后」插入动作，
 * 也可在 commitMetadata 执行前 / 执行后、返回前插入动作（让清空停在指定阶段）
 */
async function makeWorld() {
  const { app, service, store } = await makeService();
  const mem = app.bind({ services }).services.use.get(memory)!;
  let afterSave: { match: (key: string) => boolean; run: () => Promise<unknown> } | undefined;
  let commitHooks: { before?: () => Promise<unknown>; after?: () => Promise<unknown> } = {};
  let beforeSave: { match: (key: string) => boolean; run: () => Promise<unknown> } | undefined;
  const wrapped = wrapMemory(mem, {
    async commitMetadata(ops: Parameters<typeof mem.commitMetadata>[0]) {
      await commitHooks.before?.();
      await mem.commitMetadata(ops);
      await commitHooks.after?.();
    },
    async saveMetadata(ns: string, key: string, data: Record<string, unknown>) {
      const lag = beforeSave;
      if (lag?.match(key)) {
        beforeSave = undefined;
        await lag.run();
      }
      await mem.saveMetadata(ns, key, data);
      const hook = afterSave;
      if (hook?.match(key)) {
        afterSave = undefined;
        await hook.run();
      }
    },
  });
  app.bind({ provide }).provide.use(memory, wrapped, { priority: 100 });
  const onceAfterSave = (match: (key: string) => boolean, run: () => Promise<unknown>) => {
    afterSave = { match, run };
  };
  const onCommit = (hooks: typeof commitHooks) => {
    commitHooks = hooks;
  };
  const onceBeforeSave = (match: (key: string) => boolean, run: () => Promise<unknown>) => {
    beforeSave = { match, run };
  };
  return { store, service, onceAfterSave, onCommit, onceBeforeSave };
}

/** 两个人各参与同样的事件、都提到同样的实体，都不是孤儿（淘汰前的孤儿清理不会删掉它们） */
async function seedGraph(service: RelationService, store: RelationStore, lastReinforcedAt?: number) {
  await service.observePerson('onebot', 'u1', 'Alice');
  await service.observePerson('onebot', 'u2', 'Bob');
  for (const title of ['事件一', '事件二', '事件三']) {
    const ev = await service.createEvent({ title, evidence: [], sessionScope: 's1' });
    await service.addPersonEventEdge({ fromPersonId: 'onebot:u1', toEventId: ev.id, role: 'participant' });
    await service.addPersonEventEdge({ fromPersonId: 'onebot:u2', toEventId: ev.id, role: 'participant' });
  }
  for (const name of ['实体一', '实体二', '实体三']) {
    const en = await service.createEntity({ name, entityKind: 'thing', evidence: [] });
    await service.addPersonEntityEdge({ fromPersonId: 'onebot:u1', toEntityId: en.id, role: 'mentioned' });
    await service.addPersonEntityEdge({ fromPersonId: 'onebot:u2', toEntityId: en.id, role: 'mentioned' });
  }
  if (lastReinforcedAt !== undefined) {
    const snap = await service.loadAll();
    for (const ev of snap.events) await store.upsertEvent({ ...ev, lastReinforcedAt });
    for (const en of snap.entities) await store.upsertEntity({ ...en, lastReinforcedAt });
    for (const e of snap.edges) await store.upsertEdge({ ...e, lastReinforcedAt });
  }
}

const graphSize = async (service: RelationService) => {
  const g = await service.loadAll();
  return { persons: g.persons.length, events: g.events.length, entities: g.entities.length, edges: g.edges.length };
};
const EMPTY = { persons: 0, events: 0, entities: 0, edges: 0 };

describe('user-relation: 批量回写期间清空关系图，不得部分复活', () => {
  // 事件、实体、边三段循环依次写回，每段各有一处清空检查
  it.each([
    ['个事件', 'event:'],
    ['个实体', 'entity:'],
    ['条边', 'edge:'],
  ])('rewriteWeights 写回第一%s后图被清空：快照剩余部分不写回', async (_label, prefix) => {
    const { store, service, onceAfterSave } = await makeWorld();
    await seedGraph(service, store, Date.now() - 100 * 86_400_000);

    let clearing: Promise<number> | undefined;
    onceAfterSave(
      key => key.startsWith(prefix),
      async () => {
        clearing = store.clearAll({ info() {} });
      },
    );
    await service.rewriteWeights({ halfLifeDays: 30, floor: 0.3 });
    await clearing;

    expect(await graphSize(service)).toEqual(EMPTY);
  });

  it('rewriteWeights 途中开始清空、删除已落库而清空尚未返回：不在其间写回已删的键', async () => {
    // mongodb 的提交按序逐条删、耗时长：删过的键若在提交返回前被回写即复活
    const { store, service, onceAfterSave, onCommit } = await makeWorld();
    await seedGraph(service, store, Date.now() - 100 * 86_400_000);

    let deletionsApplied!: () => void;
    const applied = new Promise<void>(r => (deletionsApplied = r));
    let releaseReturn!: () => void;
    const held = new Promise<void>(r => (releaseReturn = r));
    onCommit({
      after: () => {
        deletionsApplied();
        return held;
      },
    });
    let clearing: Promise<number> | undefined;
    onceAfterSave(
      key => key.startsWith('event:'),
      async () => {
        clearing = store.clearAll({ info() {} });
      },
    );
    const rewriting = service.rewriteWeights({ halfLifeDays: 30, floor: 0.3 });
    await applied;
    await rewriting;
    releaseReturn();

    expect(await clearing).toBeGreaterThan(0);
    expect(await graphSize(service)).toEqual(EMPTY);
  });

  it.each([true, false])('清空期间取得的人物在提交结束后不能写回，提交成功为 %s', async success => {
    const { store, service, onCommit } = await makeWorld();
    await service.observePerson('test', 'u', '原名');
    const entered = deferred(),
      release = deferred();
    onCommit({
      before: async () => {
        entered.resolve();
        await release.promise;
        if (!success) throw new Error('提交失败');
      },
    });
    const clearing = store.clearAll(silentLogger());
    await entered.promise;
    await store.operation(async () => {
      const person = await store.getPerson('test', 'u');
      if (!person) throw new Error('未读到清空前的人物');
      const write = () => store.upsertPerson({ ...person, displayName: '新名' });
      await expect(write()).rejects.toThrow(/清空/);
      release.resolve();
      if (success) await clearing;
      else await expect(clearing).rejects.toThrow(/提交失败/);
      await expect(write()).rejects.toThrow(/清空/);
    });
    expect((await store.getPerson('test', 'u'))?.displayName).toBe(success ? undefined : '原名');
  });

  it('清空尚未提交时，衰减回写三类计数均为零', async () => {
    const { store, service, onCommit } = await makeWorld();
    await seedGraph(service, store, Date.now() - 100 * 86_400_000);
    let releaseCommit!: () => void;
    const held = new Promise<void>(r => (releaseCommit = r));
    onCommit({ before: () => held });
    const clearing = store.clearAll({ info() {} });
    const report = await service.rewriteWeights({ halfLifeDays: 30, floor: 0.3 });
    releaseCommit();
    expect(report).toMatchObject({ events: 0, entities: 0, edges: 0 });
    expect(await clearing).toBeGreaterThan(0);
    expect(await graphSize(service)).toEqual(EMPTY);
  });

  it('evictByQuota 写回排名的提交已发出、还没落库时图被清空：清空等它落定再删，不写回', async () => {
    const { store, service, onCommit } = await makeWorld();
    await seedGraph(service, store);

    let clearing: Promise<number> | undefined;
    onCommit({
      before: async () => {
        onCommit({}); // 清空自己的提交照常
        await new Promise(r => setTimeout(r, 0)); // 让出一拍：这次提交已从 store 发出
        clearing = store.clearAll({ info() {} });
        await new Promise(r => setTimeout(r, 20)); // 落库晚到
      },
    });
    await service.evictByQuota({ maxEvents: 1000, maxEntities: 1000, maxEdges: 10_000 });
    await clearing;

    expect(await graphSize(service)).toEqual(EMPTY);
  });

  it('回写的一条已发出、落库晚于清空提交：清空等它落定再删，不写回', async () => {
    // mongodb 上写入与清空的提交走连接池里的不同连接，先发出的写可能晚于提交落地
    const { store, service, onceBeforeSave } = await makeWorld();
    await seedGraph(service, store, Date.now() - 100 * 86_400_000);

    let clearing: Promise<number> | undefined;
    onceBeforeSave(
      key => key.startsWith('event:'),
      async () => {
        await new Promise(r => setTimeout(r, 0)); // 让出一拍：这次写入已从 store 发出
        clearing = store.clearAll({ info() {} });
        await new Promise(r => setTimeout(r, 20)); // 落库晚到
      },
    );
    await service.rewriteWeights({ halfLifeDays: 30, floor: 0.3 });

    expect(await clearing).toBeGreaterThan(0);
    expect(await graphSize(service)).toEqual(EMPTY);
  });
});

describe('user-relation: 清空着时来的删除照做，回报删掉的确实删掉了', () => {
  /** 建好图之后的服务。clear 起一次清空、停在提交上，release 放行；fails 时那次清空报错，什么都没删成 */
  async function world() {
    const { app, service, store } = await makeService();
    const mem = app.bind({ services }).services.use.get(memory)!;
    await seedGraph(service, store);
    const commit = mem.commitMetadata.bind(mem);
    const commits = vi.spyOn(mem, 'commitMetadata');
    const clear = async (fails: boolean) => {
      const [reached, release] = [deferred(), deferred()];
      commits.mockImplementationOnce(async ops => {
        reached.resolve();
        await release.promise;
        if (fails) throw new Error('存储出错');
        await commit(ops);
      });
      const cleared = service.clearAll({ info() {} }).then(
        () => true,
        () => false,
      );
      await reached.promise;
      return { release: release.resolve, cleared };
    };
    const keys = () => mem.listMetadataKeys('user-relation');
    return { mem, service, clear, keys };
  }

  it('没清成：人物、事件、实体与边都照删，连着的边一条不剩', async () => {
    const { service, clear, keys } = await world();
    const { events, entities, edges } = await service.loadAll();
    const [event, entity] = [events[0], entities[0]];
    // 别的几次删除带不走的一条
    const edge = edges.find(
      e => e.kind === 'person-event' && e.fromPersonId === 'onebot:u2' && e.toEventId !== event.id,
    )!;
    const { release, cleared } = await clear(true);
    const reason = '记错了';
    await Promise.all([
      service.deleteEdgeWithGuard({ edgeId: edge.id, reason, by: 'owner' }),
      service.deleteNode({ kind: 'event', id: event.id, reason }),
      service.removeNode('entity', entity.id),
      service.removeNode('person', 'onebot:u1'),
    ]);
    release();
    expect(await cleared).toBe(false);
    const graph = await service.loadAll();
    expect(graph).toMatchObject({ persons: [{ userId: 'u2' }], events: [{}, {}], entities: [{}, {}] });
    expect(graph.edges.every(e => 'fromPersonId' in e && e.fromPersonId === 'onebot:u2')).toBe(true);
    expect(graph.edges).toHaveLength(3);
    expect(await keys()).toHaveLength(1 + 2 + 2 + 3);
  });

  it('删到一半才来的清空没清成：剩下的照删', async () => {
    const { mem, service, clear, keys } = await world();
    const [reached, release] = [deferred(), deferred()];
    const remove = mem.deleteMetadata.bind(mem);
    vi.spyOn(mem, 'deleteMetadata').mockImplementationOnce(async (ns, key) => {
      reached.resolve();
      await release.promise;
      await remove(ns, key);
    });
    const removal = service.removeNode('person', 'onebot:u1');
    await reached.promise;
    const clearing = clear(true);
    release.resolve();
    const { release: giveUp, cleared } = await clearing;
    expect(await removal).toEqual({ name: 'Alice', deletedEdges: 6 });
    giveUp();
    expect(await cleared).toBe(false);
    expect((await keys()).filter(key => key.startsWith('person:'))).toEqual(['person:onebot:u2']);
    expect((await service.loadAll()).edges).toHaveLength(6);
  });

  it.each([
    ['都没清成', true, true],
    ['先没清成、后清成', true, false],
    ['先清成、后没清成', false, true],
  ])('两次清空叠着（%s）：回报删掉的人真的不在了', async (_, first, second) => {
    const { service, clear, keys } = await world();
    const clears = [await clear(first), await clear(second)];
    expect(await service.removeNode('person', 'onebot:u1')).toEqual({ name: 'Alice', deletedEdges: 6 });
    clears[0].release();
    expect(await clears[0].cleared).toBe(!first);
    clears[1].release();
    expect(await clears[1].cleared).toBe(!second);
    expect(await keys()).not.toContain('person:onebot:u1');
  });
});

it('user-relation: 清空着时再记一遍已有的关系，没有新东西要写：照旧交回原来那条，不报错', async () => {
  const { app, service } = await makeService();
  const mem = app.bind({ services }).services.use.get(memory)!;
  const { id: fromPersonId } = await service.observePerson('onebot', 'u1');
  const { id: toPersonId } = await service.observePerson('onebot', 'u2');
  const event = await service.createEvent({ title: '事件一', evidence: [], sessionScope: 's1' });
  const evidence = [{ sessionId: 's1', messageIds: ['m1'], extractedAt: 1 }];
  const relate = () => [
    service.addPersonPersonEdge({ fromPersonId, toPersonId, relationType: 'friend', evidence }),
    service.addPersonEventEdge({ fromPersonId, toEventId: event.id, role: 'participant', evidence }),
  ];
  const known = await Promise.all(relate());
  const [reached, release] = [deferred(), deferred()];
  vi.spyOn(mem, 'commitMetadata').mockImplementationOnce(async () => {
    reached.resolve();
    await release.promise;
  });
  const clearing = service.clearAll({ info() {} });
  await reached.promise;
  expect(await Promise.all(relate())).toEqual(known);
  release.resolve();
  await clearing;
});

it('user-relation: 取消了的操作（如会话删掉之后还在跑的提取）里的删除不再做', async () => {
  const { service, store } = await makeService();
  await service.observePerson('onebot', 'u1');
  await store.operation(
    () => store.deletePerson('onebot', 'u1'),
    true,
    () => true,
  );
  expect((await service.loadAll()).persons).toHaveLength(1);
});

describe('user-relation: 整理与事件查重途中清空了关系图：照常收尾，不再写入，也不再问模型', () => {
  const METHODS = ['getMetadata', 'listMetadata', 'saveMetadata', 'deleteMetadata', 'commitMetadata'] as const;
  const at = { firstSeenAt: 1, lastReinforcedAt: 1, lastMentionedAt: 1, mentionCount: 1, weight: 0.5, evidence: [] };

  /**
   * 建一份每一步都有事可做的图，跑 work；第 clearAt 次存储操作前（after 为真时是做完之后）清空一次。交回一共几次存储操作、清空之后
   * 又问了几次模型、又算了几次向量、记了哪些告警。读等清空做完，写不等（清空要等它落定）
   */
  async function clearedAt(
    clearAt: number,
    after: boolean,
    work: (service: RelationService, llm: Parameters<RelationService['findEventDuplicates']>[0]) => Promise<unknown>,
  ) {
    const { mem } = await makeStore();
    let counting = false;
    let count = 0;
    let clearing: Promise<unknown> | undefined;
    const wrapped = wrapMemory(
      mem,
      Object.fromEntries(
        METHODS.map(method => [
          method,
          async (...args: never[]) => {
            const run = () => (mem[method] as (...args: never[]) => Promise<unknown>)(...args);
            if (!counting || clearing || ++count !== clearAt) return run();
            const clear = async () => {
              // 不在发起这次操作的同一拍里清空：写入要先记进在途的
              await Promise.resolve();
              clearing = store.clearAll({ info() {} });
              if (/^(get|list)/.test(method)) await clearing;
            };
            if (!after) await clear();
            const result = await run();
            if (after) await clear();
            return result;
          },
        ]),
      ),
    );
    const store = new RelationStore(fixedRef(wrapped), silentLogger());
    let late = 0;
    /** 两个星图、方舟与方舟行动是同一个，标题相同的事件也是（标题写「不同」的除外），别的都不是；层级一对判是、一对判否，父实体都判是 */
    const answer = (prompt: string) => {
      if (clearing) late++;
      if (prompt.startsWith('实体名称')) return '新摘要';
      if (prompt.startsWith('候选父实体名')) return '{"accept":true}';
      if (/^请判断以下 \d/.test(prompt)) return '{"pairs":[{"index":0,"isPartOf":true},{"index":1,"isPartOf":false}]}';
      if (prompt.startsWith('判断以下两个事件')) return JSON.stringify({ isSame: !prompt.includes('标题：不同') });
      const [a, b] = [...prompt.matchAll(/^名称：(星图|方舟|.*)/gm)].map(([, name]) => name);
      return JSON.stringify({ verdict: a === b ? 'same' : 'different' });
    };
    const chat = async ({ messages }: ChatModelRequest) => ({ content: answer(String(messages[1].content)) });
    const instance = { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel;
    const embed = async () => {
      if (clearing) late++;
      return [1, 0];
    };
    const warns: string[] = [];
    const logger = { ...silentLogger(), warn: (message: string) => warns.push(message) } as unknown as Logger;
    const embedding = ref<EmbeddingService>([{ contextId: 'vector', instance: { modelId: 'm', embed } }]);
    const service = new RelationService(store, logger, embedding);

    await service.observePerson('onebot', '10000');
    const names = [
      '星图',
      '星图',
      '方舟',
      '方舟行动',
      '山海经',
      '图山海经',
      '三角洲东',
      '三角洲西',
      '海岛',
      '山海经注',
    ];
    for (const [i, name] of names.entries())
      await store.upsertEntity({ ...at, id: `n${i}`, name, entityKind: 'work', summaryStale: i === 8 || undefined });
    const titles = ['周末爬山', '周末爬山', '聚餐', '聚餐', '不同的事', '不同的事'];
    for (const [i, title] of titles.entries())
      await store.upsertEvent({ ...at, id: `v${i}`, title, sessionScope: i === 2 ? 'global' : 's' });
    const toEvent = { kind: 'person-event', fromPersonId: 'onebot:10000', toEventId: 'v0' } as const;
    for (const role of ['witness', 'participant'] as const)
      await store.upsertEdge({ ...at, ...toEvent, id: role, role });
    const toEntity = { kind: 'event-entity', fromEventId: 'v1', toEntityId: 'n0', directed: true } as const;
    for (const relationType of ['about', 'uses'])
      await store.upsertEdge({ ...at, ...toEntity, id: relationType, relationType });
    counting = true;
    await work(service, { llm: { models: ref([{ contextId: 'stub/c', instance }]), modelRef: {} } });
    await clearing;
    counting = false;
    return { count, late, warns, left: await graphSize(service) };
  }

  it.each([
    [
      '整理',
      (service: RelationService, llm: object | undefined) =>
        service.consolidate({ autoLink: true, lowScoreThreshold: 0, ...llm }),
    ],
    ['事件查重', (service: RelationService, llm: object | undefined) => service.findEventDuplicates(llm)],
  ])('%s：每一次存储操作的前后各清空一次', async (name, work) => {
    const { count: total, left } = await clearedAt(0, false, work);
    // 整理的每一步都走到：并掉两个实体，另建一个父实体，并掉两个事件
    expect(left).toMatchObject(name === '整理' ? { entities: 9, events: 4 } : { entities: 10, events: 6 });
    const wrong: unknown[] = [];
    for (let clearAt = 1; clearAt <= total; clearAt++)
      for (const after of [false, true]) {
        const got = await clearedAt(clearAt, after, work).catch(err => String(err));
        if (typeof got === 'string' || got.late || got.warns.length || !isDeepStrictEqual(got.left, EMPTY))
          wrong.push({ clearAt, after, got });
      }
    expect(wrong).toEqual([]);
  });
});
