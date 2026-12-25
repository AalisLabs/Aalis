import { describe, expect, it } from 'vitest';
import type { EmbeddingService } from '../../packages/api-embedding/src/index.js';
import type { ChatModelRequest, LLMModel } from '../../packages/api-llm/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { RelationService, RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { makeStore, observePerson, putEdge, putEntity, putEvent } from '../fixtures/user-relation.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 整理与事件查重一次能问上百次模型，途中清空了关系图的，剩下的不再问、不再写。

describe('user-relation: 整理与事件查重途中清空了关系图：照常收尾，不再写入，也不再问模型', () => {
  const at = { firstSeenAt: 1, lastReinforcedAt: 1, lastMentionedAt: 1, mentionCount: 1, weight: 0.5, evidence: [] };

  /** 建一份每一步都有事可做的图，跑 work；第 clearAt 次问模型、算向量时清空。交回一共问了几次、清空之后又问了几次、告警与留下的图 */
  async function clearedAt(
    clearAt: number,
    work: (service: RelationService, llm: Parameters<RelationService['findEventDuplicates']>[0]) => Promise<unknown>,
  ) {
    const { mem } = await makeStore();
    const store = new RelationStore(fixedRef(mem), silentLogger());
    let count = 0;
    const asked = async () => {
      if (++count === clearAt) await store.clear({ info() {} });
    };
    /** 两个星图、方舟与方舟行动是同一个，标题相同的事件也是（标题写「不同」的除外），别的都不是；层级一对判是、一对判否，父实体都判是 */
    const answer = (prompt: string) => {
      if (prompt.startsWith('实体名称')) return '新摘要';
      if (prompt.startsWith('候选父实体名')) return '{"accept":true}';
      if (/^请判断以下 \d/.test(prompt)) return '{"pairs":[{"index":0,"isPartOf":true},{"index":1,"isPartOf":false}]}';
      if (prompt.startsWith('判断以下两个事件')) return JSON.stringify({ isSame: !prompt.includes('标题：不同') });
      const [a, b] = [...prompt.matchAll(/^名称：(星图|方舟|.*)/gm)].map(([, name]) => name);
      return JSON.stringify({ verdict: a === b ? 'same' : 'different' });
    };
    const chat = async ({ messages }: ChatModelRequest) => {
      await asked();
      return { content: answer(String(messages[1].content)) };
    };
    const instance = { id: 'stub', capabilities: ['chat'], chat } as unknown as LLMModel;
    const embed = async () => {
      await asked();
      return [1, 0];
    };
    const warns: string[] = [];
    const logger = { ...silentLogger(), warn: (message: string) => warns.push(message) } as unknown as Logger;
    const embedding = ref<EmbeddingService>([{ contextId: 'vector', instance: { modelId: 'm', embed } }]);
    const service = new RelationService(store, logger, embedding);

    await observePerson(service, 'onebot', '10000');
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
    for (const [i, name] of names.entries()) await putEntity(store, { ...at, id: `n${i}`, name, entityKind: 'work' });
    const titles = ['周末爬山', '周末爬山', '聚餐', '聚餐', '不同的事', '不同的事'];
    for (const [i, title] of titles.entries())
      await putEvent(store, { ...at, id: `v${i}`, title, sessionScope: i === 2 ? 'global' : 's' });
    const toEvent = { kind: 'person-event', fromPersonId: 'onebot:10000', toEventId: 'v0' } as const;
    for (const role of ['witness', 'participant'] as const) await putEdge(store, { ...at, ...toEvent, id: role, role });
    const toEntity = { kind: 'event-entity', fromEventId: 'v1', toEntityId: 'n0', directed: true } as const;
    for (const relationType of ['about', 'uses'])
      await putEdge(store, { ...at, ...toEntity, id: relationType, relationType });
    await work(service, { llm: { models: ref([{ contextId: 'stub/c', instance }]), modelRef: {} } });
    const { persons, events, entities, edges } = await store.loadAll();
    return { count, warns, left: [persons, events, entities, edges].map(list => list.length) };
  }

  it.each([
    [
      '整理',
      (service: RelationService, llm: object | undefined) =>
        service.consolidate({ autoLink: true, lowScoreThreshold: 0, ...llm }),
    ],
    ['事件查重', (service: RelationService, llm: object | undefined) => service.findEventDuplicates(llm)],
  ])('%s：在每一次问模型时各清空一次', async (name, work) => {
    const { count: total, left } = await clearedAt(0, work);
    // 整理的每一步都走到：并掉两个实体，另建一个父实体，并掉两个事件
    expect(left.slice(1, 3)).toEqual(name === '整理' ? [4, 9] : [6, 10]);
    for (let clearAt = 1; clearAt <= total; clearAt++) {
      const got = await clearedAt(clearAt, work);
      // 事件的向量八个一起算，清空时在途的那几个照算完
      expect(got.count - clearAt, `第 ${clearAt} 次`).toBeLessThan(8);
      expect(got, `第 ${clearAt} 次`).toMatchObject({ warns: [], left: [0, 0, 0, 0] });
    }
  });
});
