import { setImmediate as nextTurn } from 'node:timers/promises';
import { onTestFinished } from 'vitest';
import type { EmbeddingService } from '../../packages/api-embedding/src/index.js';
import type { LLMModel } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, type Logger } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import type { RelationExtractor } from '../../packages/plugin-user-relation/src/extractor.js';
import {
  addEdge,
  addEntity,
  addEvent,
  addLink,
  addPerson,
  type EdgeInput,
  type EntityInput,
  type EventInput,
  findEntity,
  findEvent,
  type Graph,
  type MergeRejectRecord,
  matchName,
  merge,
  reinforceEntity as reinforceEntityIn,
  reinforceEvent as reinforceEventIn,
} from '../../packages/plugin-user-relation/src/graph.js';
import { RelationService } from '../../packages/plugin-user-relation/src/service.js';
import { RelationStore } from '../../packages/plugin-user-relation/src/store.js';
import type {
  EntityEntityEdge,
  EntityNode,
  EventEventEdge,
  EventNode,
  EvidenceRef,
  PersonNode,
  RelationEdge,
} from '../../packages/plugin-user-relation/src/types.js';
import { identityKey } from '../../packages/schema-message/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { fixedRef } from './service-ref.js';

export const ev = (overrides: Partial<EvidenceRef> = {}): EvidenceRef => ({
  sessionId: 'sess1',
  messageIds: ['m1'],
  quote: 'hello',
  extractedAt: Date.now(),
  ...overrides,
});

/** 直接提取会话的全部历史。 */
export function extractNow(extractor: RelationExtractor, sessionId: string): Promise<boolean> {
  return (extractor as unknown as { extractWindow: RelationExtractor['extractWindow'] }).extractWindow(
    sessionId,
    0,
    Number.POSITIVE_INFINITY,
  );
}

/** 等在途的提取（连同其后的维护）都做完 */
export async function extracted(extractor: RelationExtractor) {
  const { sessions } = extractor as unknown as { sessions: Map<string, { running: boolean }> };
  while ([...sessions.values()].some(({ running }) => running)) await nextTurn();
}

export async function makeStore() {
  const app = new App({ logger: silentLogger() });
  onTestFinished(() => app.stop());
  await app.plugins.register(memoryInMemory);
  if (app.plugins.getPlugin(memoryInMemory.name)?.state !== 'active') throw new Error('memory 插件未激活');
  const mem = app.bind({ memory }).memory.use;
  return { app, mem, store: new RelationStore(fixedRef(mem), silentLogger()) };
}

export async function makeService(logger: Logger = silentLogger()) {
  const ctx = await makeStore();
  return { ...ctx, service: new RelationService(ctx.store, logger) };
}

type Target = RelationService | RelationStore;
const storeOf = (target: Target) => (target instanceof RelationStore ? target : target.store);
const loggerOf = (target: Target) => (target as unknown as { logger: Logger }).logger;

// ----- 备数据：直接改图，走的就是提取与整理用的那几步 -----

const change = <T>(target: Target, run: (graph: Graph) => T) => storeOf(target).update(run);

export const observePerson = (target: Target, platform: string, userId: string, name?: string, at?: number) =>
  change(target, graph => addPerson(graph, platform, userId, name, at));
export const createEvent = (target: Target, input: EventInput) => change(target, graph => addEvent(graph, input));
export const createEntity = (target: Target, input: EntityInput) => change(target, graph => addEntity(graph, input));

type Patch<T> = Partial<T>;
export const reinforceEvent = (target: Target, id: string, patch: Patch<EventInput>) =>
  change(target, graph => {
    const node = graph.event.get(id);
    const title = node && matchName(node, patch.title ?? node.title, loggerOf(target));
    return title ? reinforceEventIn(graph, node, { evidence: [], ...patch, title }) : undefined;
  });
export const reinforceEntity = (target: Target, id: string, patch: Patch<EntityInput>) =>
  change(target, graph => {
    const node = graph.entity.get(id);
    const name = node && matchName(node, patch.name ?? node.name, loggerOf(target));
    return name ? reinforceEntityIn(graph, node, { evidence: [], ...patch, name }) : undefined;
  });

type Ends<K extends RelationEdge['kind']> = Omit<EdgeInput<K>, 'kind'>;
const edgeWriter =
  <K extends RelationEdge['kind']>(kind: K) =>
  (target: Target, input: Ends<K>) =>
    change(target, graph => addEdge<K>(graph, { kind, ...input } as unknown as EdgeInput<K>));
export const addPersonEventEdge = edgeWriter('person-event');
export const addPersonEntityEdge = edgeWriter('person-entity');
export const addPersonPersonEdge = edgeWriter('person-person');
export const addEventEntityEdge = edgeWriter('event-entity');
/** 说是同一个的（is-alias-of）当场合并，这时没有边交回 */
export const addEventEventEdge = (target: Target, input: Ends<'event-event'>) =>
  change(target, graph => addLink(graph, { kind: 'event-event', ...input }, loggerOf(target)) as EventEventEdge);
export const addEntityEntityEdge = (target: Target, input: Ends<'entity-entity'>) =>
  change(target, graph => addLink(graph, { kind: 'entity-entity', ...input }, loggerOf(target)) as EntityEntityEdge);

export const mergeAlias = (
  target: Target,
  { kind, aliasId, canonicalId }: { kind: 'event' | 'entity'; aliasId: string; canonicalId: string },
) => change(target, graph => merge(graph, kind, aliasId, canonicalId));

// ----- 直接放进图里、从图里取 -----

export const putPerson = (target: Target, node: PersonNode) => change(target, graph => graph.put('person', node));
export const putEvent = (target: Target, node: EventNode) => change(target, graph => graph.put('event', node));
export const putEntity = (target: Target, node: EntityNode) => change(target, graph => graph.put('entity', node));
export const putEdge = (target: Target, edge: RelationEdge) => change(target, graph => graph.put('edge', edge));
export const putReject = (target: Target, record: MergeRejectRecord) =>
  change(target, graph => graph.putReject(record));
export const putVector = (target: Target, kind: 'event' | 'entity', id: string, vector: number[], hash: string) =>
  change(target, graph => graph.putVector(kind, id, vector, hash));

const graphOf = (target: Target) => storeOf(target).graph();
export const getPerson = async (target: Target, platform: string, userId: string) =>
  (await graphOf(target)).person.get(identityKey(platform, userId));
export const getEvent = async (target: Target, id: string) => (await graphOf(target)).event.get(id);
export const getEntity = async (target: Target, id: string) => (await graphOf(target)).entity.get(id);
export const getEdge = async (target: Target, id: string) => (await graphOf(target)).edge.get(id);
export const getReject = async (target: Target, aId: string, bId: string, partOf?: boolean) =>
  (await graphOf(target)).reject(aId, bId, partOf);
export const findEventByTitle = async (target: Target, title: string, scope: string) =>
  findEvent(await graphOf(target), title, scope);
export const findEntityByKindAndName = async (target: Target, kind: EntityNode['entityKind'], name: string) =>
  findEntity(await graphOf(target), kind, name);

type FoundEvents = Awaited<ReturnType<RelationService['findDuplicateEvents']>>;
/** 直接跑查重复事件那一步：给向量服务与模型实例，不经服务选择 */
export async function duplicateEvents(
  service: RelationService,
  { llmModel, embedding, dryRun }: { llmModel?: LLMModel; embedding?: unknown; dryRun: boolean },
): Promise<Omit<FoundEvents, 'counts'> & Partial<NonNullable<FoundEvents['counts']>>> {
  const { findDuplicateEvents } = service as unknown as { findDuplicateEvents: RelationService['findDuplicateEvents'] };
  const { counts, ...found } = await findDuplicateEvents.call(service, llmModel, embedding as EmbeddingService, dryRun);
  return { ...found, ...counts };
}
