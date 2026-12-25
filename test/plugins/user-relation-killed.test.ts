import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import type { LLMModel } from '../../packages/api-llm/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryFiles from '../../packages/plugin-memory-files/src/index.js';
import { addEdge, addEntity, addEvent, addPerson } from '../../packages/plugin-user-relation/src/graph.js';
import { RelationService, RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import type { RelationGraphSnapshot } from '../../packages/plugin-user-relation/src/types.js';
import { edgeEndpoints } from '../../packages/plugin-user-relation/src/utils.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 文件记忆一条记录一个文件：一次提交要动几个文件，进程在哪两步之间没了，盘上就停在那里

const disk = vi.hoisted(() => ({ beforeStep: () => {} }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const step =
    <A extends unknown[], R>(run: (...args: A) => R) =>
    (...args: A) => {
      disk.beforeStep();
      return run(...args);
    };
  return { ...actual, writeFile: step(actual.writeFile), rename: step(actual.rename), rm: step(actual.rm) };
});

const root = mkdtempSync(join(tmpdir(), 'zz-relation-killed-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const newDir = () => join(root, String(made++));

/** 在 dir 上开一份文件记忆与关系图，做完 run 就关 */
async function on<T>(dir: string, run: (service: RelationService) => Promise<T>): Promise<T> {
  mkdirSync(dir, { recursive: true });
  const app = new App({ logger: silentLogger() });
  try {
    app.bind({ provide }).provide.use(storage, { resolveLocalPath: async () => dir } as unknown as StorageService);
    await app.plugins.register(memoryFiles, {});
    const mem = app.bind({ services }).services.use.get(memory) as MemoryService;
    return await run(new RelationService(new RelationStore(fixedRef(mem), silentLogger()), silentLogger()));
  } finally {
    await app.stop();
  }
}

const at = Date.now();
const evidence = (messageId: string) => [{ sessionId: 's', messageIds: [messageId], extractedAt: at }];

/** 三个人、两件事、三个实体（其中两个是同一样东西的两种叫法），各连着边 */
const seed = (service: RelationService) =>
  service.store.update(graph => {
    const people = ['1', '2', '3'].map(id => addPerson(graph, 'onebot', id, `<人物${id}>`).id);
    const [game, alias, park] = [
      ['三角洲行动', 'm1'],
      ['三角洲', 'm2'],
      ['莫干山', 'm3'],
    ].map(([name, id]) => addEntity(graph, { name, entityKind: 'work', evidence: evidence(id) }).id);
    const [match, trip] = [
      ['开黑', 'm4'],
      ['爬山', 'm5'],
    ].map(([title, id]) => addEvent(graph, { title, sessionScope: 's', evidence: evidence(id) }).id);
    const likes = (person: number, toEntityId: string, id: string) =>
      addEdge(graph, {
        kind: 'person-entity',
        fromPersonId: people[person],
        toEntityId,
        role: 'enthusiast',
        evidence: evidence(id),
      });
    likes(0, game, 'm6');
    likes(0, alias, 'm7');
    likes(1, alias, 'm8');
    likes(2, park, 'm9');
    for (const [fromEventId, toEntityId, id] of [
      [match, game, 'm10'],
      [match, alias, 'm11'],
      [trip, park, 'm12'],
    ])
      addEdge(graph, { kind: 'event-entity', fromEventId, toEntityId, relationType: 'about', evidence: evidence(id) });
  });

const same = { id: 'zz', capabilities: ['chat'], chat: async () => ({ content: '{"verdict":"same"}' }) };
const works: Record<string, (service: RelationService) => Promise<unknown>> = {
  整理时把两个实体并成一个: service =>
    service.consolidate({
      autoLink: true,
      llm: { models: ref([{ contextId: 'zz/zz', instance: same as unknown as LLMModel }]), modelRef: {} },
    }),
  提取写下一批: service =>
    service.store.update(graph => {
      const person = addPerson(graph, 'onebot', '4', '<人物4>').id;
      const event = addEvent(graph, { title: '野餐', sessionScope: 's', evidence: evidence('m20') }).id;
      const entity = addEntity(graph, { name: '草坪', entityKind: 'place', evidence: evidence('m20') }).id;
      const ends = { evidence: evidence('m20') };
      addEdge(graph, { kind: 'person-event', fromPersonId: person, toEventId: event, role: 'initiator', ...ends });
      addEdge(graph, {
        kind: 'event-entity',
        fromEventId: event,
        toEntityId: entity,
        relationType: 'part-of',
        ...ends,
      });
      addEdge(graph, {
        kind: 'person-person',
        fromPersonId: person,
        toPersonId: 'onebot:1',
        relationType: 'friend',
        ...ends,
      });
    }),
  按配额淘汰: service =>
    service.evictByQuota({ maxPersons: 0, maxEvents: 0, maxEdges: 0, maxEntities: 2, hysteresisPct: 0, targetPct: 1 }),
};

const nodesOf = ({ persons, events, entities }: RelationGraphSnapshot) => [...persons, ...events, ...entities];
const namesIn = (node: ReturnType<typeof nodesOf>[number]) => [
  'title' in node ? node.title : 'name' in node ? node.name : node.id,
  ...('aliases' in node ? (node.aliases ?? []) : []),
];
const messagesOf = (item: { evidence?: ReadonlyArray<{ messageIds: readonly string[] }> }) =>
  (item.evidence ?? []).flatMap(e => e.messageIds).sort();

/** 图里写着什么：节点的名字与证据，边两端的名字、关系与证据；不算编号、时间、权重与次数 */
function told(graph: RelationGraphSnapshot) {
  const nodes = nodesOf(graph);
  const names = new Map(nodes.map(node => [node.id, namesIn(node).sort().join('/')]));
  return {
    nodes: nodes.map(node => [names.get(node.id), messagesOf('evidence' in node ? node : {})].join(' ')).sort(),
    edges: graph.edges
      .map(e =>
        [
          e.kind,
          'role' in e ? e.role : e.relationType,
          ...edgeEndpoints(e).map(id => names.get(id)),
          messagesOf(e),
        ].join(' '),
      )
      .sort(),
  };
}
const everything = (graph: RelationGraphSnapshot) => ({
  names: new Set(nodesOf(graph).flatMap(namesIn)),
  messages: new Set([...nodesOf(graph), ...graph.edges].flatMap(item => messagesOf('evidence' in item ? item : {}))),
});

it.each(
  Object.entries(works),
)('%s：进程没在提交的哪一步，重启后读回的图都能用、该留的都在，再做一次就与一次做完的相同', async (_, work) => {
  const dir = newDir();
  const before = await on(dir, async service => {
    await seed(service);
    return service.loadAll();
  });
  const stops: string[] = [];
  const done = await on(dir, async service => {
    disk.beforeStep = () => {
      const stop = newDir();
      cpSync(dir, stop, { recursive: true });
      stops.push(stop);
    };
    try {
      await work(service);
    } finally {
      disk.beforeStep = () => {};
    }
    return service.loadAll();
  });
  expect(stops.length).toBeGreaterThan(3);
  expect(told(done)).not.toEqual(told(before));

  // 做之前有、做完也还在的，停在哪一步都在
  const [had, kept] = [everything(before), everything(done)];
  const names = [...had.names].filter(name => kept.names.has(name));
  const messages = [...had.messages].filter(id => kept.messages.has(id));
  for (const stop of stops) {
    const { found, again } = await on(stop, async service => {
      const found = await service.loadAll();
      await work(service);
      return { found, again: await service.loadAll() };
    });
    const ids = new Set(nodesOf(found).map(node => node.id));
    expect(found.edges.flatMap(edgeEndpoints).filter(id => !ids.has(id))).toEqual([]);
    const left = everything(found);
    expect(names.filter(name => !left.names.has(name))).toEqual([]);
    expect(messages.filter(id => !left.messages.has(id))).toEqual([]);
    expect(told(again)).toEqual(told(done));
  }
});
