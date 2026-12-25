import { afterEach, describe, expect, it } from 'vitest';
import type { ApprovalRequest } from '../../packages/api-approval/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, logger, provide } from '../../packages/core/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import userRelationPlugin, {
  type EvidenceRef,
  RelationService,
  RelationStore,
} from '../../packages/plugin-user-relation/src/index.js';
import type { EntityNode, EventNode, RelationGraphSnapshot } from '../../packages/plugin-user-relation/src/types.js';
import { takenGraph, takenView } from '../../packages/plugin-user-relation/src/utils.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { approvingPlugin } from '../fixtures/approvals.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { seedRooms } from '../fixtures/rooms.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { SAME_PLATFORM, SAME_PLATFORM_CONFIG, sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { turnInput } from '../fixtures/turn-input.js';
import {
  addEventEventEdge,
  addPersonEntityEdge,
  addPersonEventEdge,
  addPersonPersonEdge,
  createEntity,
  createEvent,
  getPerson,
  makeService,
  observePerson,
  putEntity,
  putEvent,
  putPerson,
  reinforceEntity,
} from '../fixtures/user-relation.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 关系图的注入按会话管理的取用判定取料：事件、实体与边（参与、人际关系、关注、所属话题）各按证据里记的来源会话逐条判，至少
// 一条证据的来源会话是这一轮会话自动带进来的会话才注入；没有证据的判不出来历，不注入。最近热点只从过得了的证据里取，按这些证据
// 的提取时间排。自动带进来的会话按这一轮的会话读。会话管理不在时只取本会话的。
// 注入不注入按这一轮的会话读 agentInjection（按会话字段，插件配置里的是全局层，填错按关）。
// 关系图工具与 /relation 查看指令是有人要的取法，过同一条规则：事件、实体与边各按证据记的来源会话判，至少一条在要搜的会话里才
// 取，人物只取有取得到的边连着的。工具搜的是参数 sessions 写明的（不写按能读到的），点到范围外的要人批，写 * 批了取全图；指令没有
// 这个参数，owner 自己敲的取全图。
// ════════════════════════════════════════════════════════════

/** 这一轮所在的群 */
const G1 = 'onebot:10000:group:20001';
/** 同平台别的群：读范围设成同平台时在范围内 */
const G2 = 'onebot:10000:group:20002';
/** 同平台一对一窗口：别的场所的，读范围勾不勾都在范围外；自动带进来的会话设成同平台时被动的照取 */
const PB = 'onebot:10000:private:30002';
/** 别的平台的群：读范围设成同平台时在范围外 */
const X1 = 'chat2:777:group:40001';
/** 不在会话表里的私聊：判不出来历 */
const P9 = 'onebot:10000:private:30009';

const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 一条记在会话 sessionId 的证据，提取于 extractedAt */
const ev = (sessionId: string, extractedAt = 1): EvidenceRef => ({
  sessionId,
  messageIds: ['<消息>'],
  extractedAt,
});

/**
 * 装上关系图插件（只开注入，全局层的注入开关是 injection，最近热点事件与实体默认关闭）；withSessions 为真时另装会话管理，会话表
 * 里有 G1、G2、PB、X1（P9 不在），sessionValues 是各会话本会话层的设置，platformValues 是各平台档的设置（缺省两项范围按同平台）。图里先有 u1。返回写图
 * 用的服务与存储，与跑一次某个会话（缺省 G1）里 u1 点名她的注入、交回注入块正文的函数
 */
async function boot({
  withSessions = true,
  sessionValues = {} as Record<string, Record<string, unknown>>,
  platformValues = SAME_PLATFORM as Record<string, Record<string, unknown>>,
  injection = true,
  maxGlobalHotEvents = 0,
  maxGlobalHotEntities = 0,
} = {}) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemory);
  const mem = app.bind({ memory }).memory.use;
  if (withSessions) {
    await seedRooms(mem, { [G1]: '<群一>', [G2]: '<群二>', [PB]: '<B>', [X1]: '<别的平台的群>' });
    await app.plugins.register(sessionValuesPlugin(sessionValues, platformValues));
    await app.plugins.register(sessionManagerPlugin);
  }
  await app.plugins.register(userRelationPlugin, {
    extractionEnabled: false,
    toolsEnabled: false,
    commandsEnabled: false,
    agentInjection: injection,
    injectionMaxDepth: 3,
    injectionMaxBreadth: 20,
    maxInjectedEvents: 10,
    maxInjectedRelations: 10,
    maxParticipantsPerEvent: 5,
    maxCooccurrencePartners: 5,
    maxGlobalHotEvents,
    maxGlobalHotEntities,
    groupOnly: false,
  });
  for (const plugin of withSessions ? [sessionManagerPlugin, userRelationPlugin] : [userRelationPlugin]) {
    const state = app.plugins.getPlugin(plugin.name)?.state;
    if (state !== 'active') throw new Error(`${plugin.name} 未激活（state=${state}）`);
  }
  const host = app.bind({ contributions, logger });
  // 插件不对外提供服务：图直接写进它用的同一个记忆（存储不带缓存，写入即读到）
  const store = new RelationStore(fixedRef(mem), silentLogger());
  const service = new RelationService(store, silentLogger());
  await observePerson(service, 'onebot', 'u1', 'Alice');
  const inject = async (sessionId = G1) => {
    const messages: Message[] = [
      { role: 'system', content: '人设' },
      { role: 'user', content: '你好' },
    ];
    await assemblePromptContributions(host, { messages, sessionId, platform: 'onebot' }, [
      turnInput({ sessionId, userId: 'u1', platform: 'onebot', triggerType: 'direct' }),
    ]);
    const block = messages.find(m => String(m.metadata?.injector ?? '').endsWith('/user-relation'));
    return typeof block?.content === 'string' ? block.content : '';
  };
  return { service, store, inject };
}

/** u1 参与的一件事：事件与参与都记在会话 sessionId */
async function joined(service: RelationService, title: string, sessionId: string) {
  const event = await createEvent(service, { title, sessionScope: sessionId, evidence: [ev(sessionId)] });
  await addPersonEventEdge(service, {
    fromPersonId: 'onebot:u1',
    toEventId: event.id,
    role: 'participant',
    evidence: [ev(sessionId)],
  });
  return event;
}

describe('plugin-user-relation：注入按证据的来源会话过取用判定', () => {
  it('事件：本会话与范围内的照出，有一条证据过得了就出；证据只在范围外、判不出来历的会话里或没有证据的不出', async () => {
    const { service, inject } = await boot();
    const events: Array<[string, EvidenceRef[]]> = [
      ['<本群开黑>', [ev(G1)]],
      ['<群二聚会>', [ev(G2)]],
      ['<B 私聊约饭>', [ev(PB)]],
      ['<两边都聊过>', [ev(X1), ev(G2)]],
      ['<别的平台团建>', [ev(X1)]],
      ['<没记会话的事>', [ev(P9)]],
      ['<没有证据的事>', []],
    ];
    for (const [title, evidence] of events) {
      const event = await createEvent(service, { title, sessionScope: evidence[0]?.sessionId ?? G1, evidence });
      // 参与记在本群：只看事件自己的证据
      await addPersonEventEdge(service, {
        fromPersonId: 'onebot:u1',
        toEventId: event.id,
        role: 'participant',
        evidence: [ev(G1)],
      });
    }
    const text = await inject();
    for (const title of ['<本群开黑>', '<群二聚会>', '<B 私聊约饭>', '<两边都聊过>']) expect(text).toContain(title);
    for (const title of ['<别的平台团建>', '<没记会话的事>', '<没有证据的事>']) expect(text).not.toContain(title);
  });

  it('参与、人际关系与关注各按边自己的证据判：事件与实体过得了、边只记在范围外的不出', async () => {
    const { service, inject } = await boot();
    await observePerson(service, 'onebot', 'u2', 'Bob');
    await observePerson(service, 'onebot', 'u3', 'Carol');
    await joined(service, '<群二聚会>', G2);
    const learnedElsewhere = await createEvent(service, {
      title: '<群二另一件>',
      sessionScope: G2,
      evidence: [ev(G2)],
    });
    await addPersonEventEdge(service, {
      fromPersonId: 'onebot:u1',
      toEventId: learnedElsewhere.id,
      role: 'participant',
      evidence: [ev(X1)],
    });
    await addPersonPersonEdge(service, {
      fromPersonId: 'onebot:u1',
      toPersonId: 'onebot:u2',
      relationType: 'friend',
      evidence: [ev(PB)],
    });
    await addPersonPersonEdge(service, {
      fromPersonId: 'onebot:u1',
      toPersonId: 'onebot:u3',
      relationType: 'rival',
      evidence: [ev(X1)],
    });
    const follows: Array<[string, string, string]> = [
      ['<游戏甲>', G2, G1],
      ['<游戏乙>', X1, G1],
      ['<游戏丙>', G1, X1],
    ];
    for (const [name, entityAt, edgeAt] of follows) {
      const entity = await createEntity(service, { entityKind: 'work', name, evidence: [ev(entityAt)] });
      await addPersonEntityEdge(service, {
        fromPersonId: 'onebot:u1',
        toEntityId: entity.id,
        role: 'enthusiast',
        evidence: [ev(edgeAt)],
      });
    }
    const text = await inject();
    expect(text).toContain('<群二聚会>');
    expect(text).not.toContain('<群二另一件>');
    expect(text).toContain('friend → Bob(u2)');
    expect(text).not.toContain('rival');
    expect(text).toContain('<游戏甲>');
    expect(text).not.toContain('<游戏乙>');
    expect(text).not.toContain('<游戏丙>');
  });

  it('连着取不到的事件、实体的边一并不用：只剩这样的参与与关注时不出小节、不注入', async () => {
    const { service, inject } = await boot();
    const event = await createEvent(service, { title: '<别的平台团建>', sessionScope: X1, evidence: [ev(X1)] });
    await addPersonEventEdge(service, {
      fromPersonId: 'onebot:u1',
      toEventId: event.id,
      role: 'participant',
      evidence: [ev(G1)],
    });
    const entity = await createEntity(service, { entityKind: 'work', name: '<游戏乙>', evidence: [ev(X1)] });
    await addPersonEntityEdge(service, {
      fromPersonId: 'onebot:u1',
      toEntityId: entity.id,
      role: 'enthusiast',
      evidence: [ev(G1)],
    });
    expect(await inject()).toBe('');
  });

  it('同社群活跃成员只列有取得到的边连着的人：只在范围外的会话里出现过的人不出', async () => {
    const { service, store, inject } = await boot();
    await joined(service, '<本群的事>', G1);
    await observePerson(service, 'onebot', 'u2', '<只在别的平台出现的人>');
    await observePerson(service, 'onebot', 'u3', '<本群另一个人>');
    const there = await createEvent(service, { title: '<别的平台的事>', sessionScope: X1, evidence: [ev(X1)] });
    await addPersonEventEdge(service, {
      fromPersonId: 'onebot:u2',
      toEventId: there.id,
      role: 'participant',
      evidence: [ev(X1)],
    });
    const here = await createEvent(service, { title: '<本群另一件事>', sessionScope: G1, evidence: [ev(G1)] });
    await addPersonEventEdge(service, {
      fromPersonId: 'onebot:u3',
      toEventId: here.id,
      role: 'participant',
      evidence: [ev(G1)],
    });
    for (const userId of ['u1', 'u2', 'u3']) {
      const person = await getPerson(store, 'onebot', userId);
      if (person) await putPerson(store, { ...person, communityId: 'c0' });
    }
    const text = await inject();
    expect(text).toContain('同社群活跃成员');
    expect(text).toContain('<本群另一个人>');
    expect(text).not.toContain('<只在别的平台出现的人>');
  });

  it('所属跨会话话题：话题、挂到话题下的边与兄弟事件同样要过得了', async () => {
    const { service, inject } = await boot();
    const here = await joined(service, '<本群分支>', G1);
    const another = await joined(service, '<本群另一支>', G1);
    const hub = await createEvent(service, { title: '<跨群话题>', sessionScope: 'global', evidence: [ev(G2)] });
    const farHub = await createEvent(service, { title: '<别处话题>', sessionScope: 'global', evidence: [ev(X1)] });
    const sibling = await createEvent(service, { title: '<群二分支>', sessionScope: G2, evidence: [ev(G2)] });
    const farSibling = await createEvent(service, { title: '<别的平台分支>', sessionScope: X1, evidence: [ev(X1)] });
    const looseSibling = await createEvent(service, {
      title: '<挂得不明的分支>',
      sessionScope: G2,
      evidence: [ev(G2)],
    });
    const partOf: Array<[string, string, string]> = [
      [here.id, hub.id, G1],
      [sibling.id, hub.id, G2],
      [farSibling.id, hub.id, X1],
      [looseSibling.id, hub.id, X1],
      [another.id, farHub.id, G1],
    ];
    for (const [fromEventId, toEventId, at] of partOf) {
      await addEventEventEdge(service, { fromEventId, toEventId, relationType: 'part-of', evidence: [ev(at)] });
    }
    // part-of 是有向边，从话题走不到兄弟事件：兄弟事件经一起参与的 u2 进子图（u1 → 本群分支 → u2 → 兄弟事件）
    await observePerson(service, 'onebot', 'u2', 'Bob');
    const together: Array<[string, string]> = [
      [here.id, G1],
      [sibling.id, G2],
      [farSibling.id, X1],
      [looseSibling.id, G2],
    ];
    for (const [toEventId, at] of together) {
      await addPersonEventEdge(service, {
        fromPersonId: 'onebot:u2',
        toEventId,
        role: 'participant',
        evidence: [ev(at)],
      });
    }
    const text = await inject();
    expect(text).toMatch(/所属跨会话话题：<跨群话题>；兄弟会话事件：<群二分支>$/m);
    for (const hidden of ['<别处话题>', '<别的平台分支>', '<挂得不明的分支>']) expect(text).not.toContain(hidden);
  });

  it.each([
    [10, 0],
    [0, 10],
    [10, 10],
  ])('热点按可见证据时间排序，事件与实体上限分别为 %i 和 %i', async (maxGlobalHotEvents, maxGlobalHotEntities) => {
    const { service, store, inject } = await boot({ maxGlobalHotEvents, maxGlobalHotEntities });
    await observePerson(service, 'onebot', 'u2', 'Bob');
    await addPersonPersonEdge(service, {
      fromPersonId: 'onebot:u1',
      toPersonId: 'onebot:u2',
      relationType: 'friend',
      evidence: [ev(G1)],
    });
    // 最近一次提及（lastMentionedAt）算上了别的平台：<群二旧事> 前不久在那边又被提起
    const rows: Array<['event' | 'entity', string, EvidenceRef[], number]> = [
      ['event', '<群二旧事>', [ev(G2, 100), ev(X1, 900)], 900],
      ['event', '<本群近事>', [ev(G1, 500)], 500],
      ['event', '<两群都提过>', [ev(G1, 50), ev(G2, 700)], 50],
      ['event', '<别的平台热事>', [ev(X1, 800)], 800],
      ['entity', '<群二旧物>', [ev(G2, 100), ev(X1, 900)], 900],
      ['entity', '<本群新物>', [ev(G1, 500)], 500],
      ['entity', '<别的平台热物>', [ev(X1, 800)], 800],
    ];
    for (const [kind, name, evidence, lastMentionedAt] of rows) {
      if (kind === 'event') {
        const event = await createEvent(service, { title: name, sessionScope: evidence[0].sessionId, evidence });
        await putEvent(store, { ...event, lastMentionedAt });
      } else {
        const entity = await createEntity(service, { entityKind: 'topic', name, evidence });
        await putEntity(store, { ...entity, lastMentionedAt });
      }
    }
    const text = await inject();
    expect(text).toContain('## 最近热点');
    const hot = text.slice(text.indexOf('## 最近热点'));
    if (maxGlobalHotEvents) expect(hot).toMatch(/<两群都提过>[\s\S]*<本群近事>[\s\S]*<群二旧事>/);
    else expect(hot).not.toContain('<本群近事>');
    if (maxGlobalHotEntities) expect(hot).toMatch(/<本群新物>[\s\S]*<群二旧物>/);
    else expect(hot).not.toContain('<本群新物>');
    expect(hot).not.toContain('<别的平台热事>');
    expect(hot).not.toContain('<别的平台热物>');
  });

  it('自动带进来的按这一轮的会话读：它的本会话层一项不勾时只取本会话的；只把别的会话设成这样不影响这里', async () => {
    const scoped = await boot({ sessionValues: { [G1]: { passiveScope: [] } } });
    await joined(scoped.service, '<本群开黑>', G1);
    await joined(scoped.service, '<群二聚会>', G2);
    const text = await scoped.inject();
    expect(text).toContain('<本群开黑>');
    expect(text).not.toContain('<群二聚会>');

    const other = await boot({ sessionValues: { [G2]: { passiveScope: [] } } });
    await joined(other.service, '<群二聚会>', G2);
    expect(await other.inject()).toContain('<群二聚会>');
  });

  it('这一轮的会话自动带进来的只勾群：一对一窗口里的不注入，别的群的照出', async () => {
    const { service, inject } = await boot({ sessionValues: { [G1]: { passiveScope: ['onebot:group'] } } });
    await joined(service, '<群二聚会>', G2);
    await joined(service, '<B 私聊约饭>', PB);
    const text = await inject();
    expect(text).toContain('<群二聚会>');
    expect(text).not.toContain('<B 私聊约饭>');
  });

  it('会话管理不在时只取本会话的', async () => {
    const { service, inject } = await boot({ withSessions: false });
    await joined(service, '<本群开黑>', G1);
    await joined(service, '<群二聚会>', G2);
    const text = await inject();
    expect(text).toContain('<本群开黑>');
    expect(text).not.toContain('<群二聚会>');
  });
});

describe('plugin-user-relation：取得到的那部分图', () => {
  it('事件与实体各按过得了的证据里最晚的提取时间算，过不了的证据不算，一条也过不了的没有', () => {
    const node = (id: string, evidence: EvidenceRef[]) => ({ id, evidence }) as unknown as EventNode & EntityNode;
    const events = [node('e1', [ev(G1, 100), ev(X1, 900), ev(G1, 300)]), node('e2', [ev(X1, 800)])];
    const entities = [node('n1', [ev(G2, 700), ev(G1, 200)])];
    const view = takenView({ persons: [], events, entities, edges: [] }, sessionId => sessionId !== X1);
    expect([...events, ...entities].map(view.seenAt)).toEqual([300, undefined, 700]);
  });

  it('本会话提过的实体，之后别处再提多少次，本会话照样取得到它与连着它的边', async () => {
    const { service } = await makeService();
    const at = (sessionId: string, extractedAt: number) => ({
      ...ev(sessionId, extractedAt),
      messageIds: [`m${extractedAt}`],
    });
    const person = await observePerson(service, 'onebot', 'u1');
    const entity = await createEntity(service, { entityKind: 'work', name: '<游戏>', evidence: [at(G1, 1)] });
    const like = (evidence: EvidenceRef[]) =>
      addPersonEntityEdge(service, { fromPersonId: person.id, toEntityId: entity.id, role: 'enthusiast', evidence });
    await like([at(G1, 1)]);
    for (let time = 2; time <= 30; time++) {
      await reinforceEntity(service, entity.id, { evidence: [at(X1, time)] });
      await like([at(X1, time)]);
    }
    const graph = takenGraph(await service.loadAll(), sessionId => sessionId === G1);
    expect(graph.entities.map(e => e.name)).toEqual(['<游戏>']);
    expect([graph.edges.length, graph.persons.length]).toEqual([1, 1]);
  });

  it('留下的事件、实体与边只带过得了的证据，全都过得了的原样留下', () => {
    const node = (id: string, evidence: EvidenceRef[]) => ({ id, evidence }) as unknown as EventNode & EntityNode;
    const edge = { kind: 'person-event', fromPersonId: 'p1', toEventId: 'e1', evidence: [ev(X1), ev(G1, 5)] };
    const whole = node('e2', [ev(G1)]);
    const graph = takenGraph(
      {
        persons: [{ id: 'p1' } as unknown as RelationGraphSnapshot['persons'][number]],
        events: [node('e1', [ev(G1, 1), ev(X1, 2), ev(G2, 3)]), whole],
        entities: [node('n1', [ev(X1), ev(G2, 4)])],
        edges: [edge as unknown as RelationGraphSnapshot['edges'][number]],
      },
      sessionId => sessionId !== X1,
    );
    expect(graph.events.map(e => e.evidence)).toEqual([[ev(G1, 1), ev(G2, 3)], [ev(G1)]]);
    expect(graph.events[1]).toBe(whole);
    expect(graph.entities[0].evidence).toEqual([ev(G2, 4)]);
    expect(graph.edges[0].evidence).toEqual([ev(G1, 5)]);
    expect(edge.evidence, '原图不动').toHaveLength(2);
  });

  it('人物只留有留下的边连着的：边过不了、连着去掉的事件，或根本不挂边的人都不留', () => {
    const node = (id: string, evidence: EvidenceRef[]) => ({ id, evidence }) as unknown as EventNode & EntityNode;
    const person = (id: string) => ({ id }) as unknown as RelationGraphSnapshot['persons'][number];
    const edge = (fromPersonId: string, toEventId: string, evidence: EvidenceRef[]) =>
      ({
        kind: 'person-event',
        fromPersonId,
        toEventId,
        evidence,
      }) as unknown as RelationGraphSnapshot['edges'][number];
    const graph = takenGraph(
      {
        persons: [person('p1'), person('p2'), person('p3'), person('p4')],
        events: [node('e1', [ev(G1)]), node('e2', [ev(X1)])],
        entities: [],
        edges: [edge('p1', 'e1', [ev(G1)]), edge('p2', 'e1', [ev(X1)]), edge('p3', 'e2', [ev(G1)])],
      },
      sessionId => sessionId !== X1,
    );
    expect(graph.persons.map(p => p.id)).toEqual(['p1']);
  });
});

describe('plugin-user-relation：注入按会话开关', () => {
  it('这一轮的会话关了注入：这一轮不注入；全局开着，别的会话照注入', async () => {
    const { service, inject } = await boot({ sessionValues: { [G1]: { agentInjection: false } } });
    await joined(service, '<群二聚会>', G2);
    expect(await inject(G1)).toBe('');
    expect(await inject(G2)).toContain('<群二聚会>');
  });

  it('全局关着、这一轮的会话开着：这一轮照注入，别的会话不注入', async () => {
    const { service, inject } = await boot({ injection: false, sessionValues: { [G1]: { agentInjection: true } } });
    await joined(service, '<群二聚会>', G2);
    expect(await inject(G1)).toContain('<群二聚会>');
    expect(await inject(G2)).toBe('');
  });

  it('按这一轮的平台读平台档：平台档关掉时这个平台上的会话不注入', async () => {
    const { service, inject } = await boot({
      platformValues: { ...SAME_PLATFORM, onebot: { ...SAME_PLATFORM.onebot, agentInjection: false } },
    });
    await joined(service, '<群二聚会>', G2);
    expect(await inject(G1)).toBe('');
  });

  it('填错按关', async () => {
    const { service, inject } = await boot({ sessionValues: { [G1]: { agentInjection: 'yes' } } });
    await joined(service, '<群二聚会>', G2);
    expect(await inject(G1)).toBe('');
  });
});

/** owner 的账号 */
const OWNER = '20003';

/**
 * 装上关系图插件（只开工具与指令），工具经真的工具表执行、指令登记在真的指令表上，两者都经真的权限插件裁决（这一轮的人的等级与
 * 权限组现查）；会话管理是真的，会话表同上。hostConfig 是宿主配置里权限的几项（覆盖、权限组），users 是预置的 users.json，
 * relationConfig 是关系图插件另加的配置。图里：
 * - 本群开黑（G1）u1、u2 参与；群二聚会（G2）u1、u3 参与；私聊约饭（PB，对端 30002）u1 参与；
 * - 别的平台团建（X1）u1、u4 参与，u4 喜欢别的平台的游戏（X1），u3 → u5、u1 → u3 是朋友也只记在 X1；
 * - 没记会话的事（P9）u1 参与，没有证据的事 u1 参与（参与也没有证据）；本群聚餐（G1）只有 u4 参与，参与只记在 X1；
 * - 本群孤立（G1）、别的平台孤立（X1）两件事与 u6 不挂边；u1、u2、u4 同在社群 c0。
 * withApprovals 为假时没有审批服务。返回在本群以某人的身份调工具、执行 /relation 的函数，节点 id，与请人批过的事
 */
async function relationHost(
  hostConfig: Record<string, unknown> = {},
  users: Record<string, unknown> = {},
  relationConfig: Record<string, unknown> = {},
  withApprovals = true,
) {
  const { app, store } = hostedApp({
    owners: [{ platform: 'onebot', userId: OWNER }],
    plugins: {
      [userRelationPlugin.name]: {
        extractionEnabled: false,
        toolsEnabled: true,
        commandsEnabled: true,
        agentInjection: false,
        ...relationConfig,
      },
    },
    sessionConfig: SAME_PLATFORM_CONFIG,
    ...hostConfig,
  });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, authority, tools });
  host.provide.use(
    storage,
    memoryStorage({ 'data:/users.json': JSON.stringify({ version: 5, users }) }).service as never,
  );
  const registry = new CommandRegistry(silentLogger(), host.authority, ref());
  host.provide.use(commands, registry as never);
  await app.plugins.register(memoryInMemory);
  const mem = app.bind({ memory }).memory.use;
  await seedRooms(mem, { [G1]: '<群一>', [G2]: '<群二>', [PB]: '<B>', [X1]: '<别的平台的群>' });
  const asked: ApprovalRequest[] = [];
  if (withApprovals) await app.plugins.register(approvingPlugin(asked), {});
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(authorityPlugin, {});
  await registerFromDoc(app, store, sessionManagerPlugin);
  await registerFromDoc(app, store, sessionSettingsPlugin);
  await registerFromDoc(app, store, userRelationPlugin);
  for (const plugin of [toolsPlugin, authorityPlugin, sessionManagerPlugin, userRelationPlugin]) {
    const state = app.plugins.getPlugin(plugin.name)?.state;
    if (state !== 'active') throw new Error(`${plugin.name} 未激活（state=${state}）`);
  }
  if (!host.tools.present || !host.authority.present) throw new Error('服务未就绪');
  const toolService = host.tools.use;

  const relationStore = new RelationStore(fixedRef(mem), silentLogger());
  const service = new RelationService(relationStore, silentLogger());
  for (const [userId, name] of [
    ['u1', 'Alice'],
    ['u2', 'Bob'],
    ['u3', 'Carol'],
    ['u4', 'Dave'],
    ['u5', 'Eve'],
    ['u6', 'Frank'],
  ]) {
    await observePerson(service, 'onebot', userId, name);
  }
  const ids: Record<string, string> = {};
  for (const [title, at, people] of [
    ['本群开黑', G1, ['u1', 'u2']],
    ['群二聚会', G2, ['u1', 'u3']],
    ['私聊约饭', PB, ['u1']],
    ['别的平台团建', X1, ['u1', 'u4']],
    ['没记会话的事', P9, ['u1']],
    ['没有证据的事', undefined, ['u1']],
    ['本群孤立', G1, []],
    ['别的平台孤立', X1, []],
  ] as const) {
    const evidence = at === undefined ? [] : [ev(at)];
    const event = await createEvent(service, { title, summary: '周末', sessionScope: at ?? G1, evidence });
    ids[title] = event.id;
    for (const userId of people) {
      await addPersonEventEdge(service, {
        fromPersonId: `onebot:${userId}`,
        toEventId: event.id,
        role: 'participant',
        evidence,
      });
    }
  }
  const game = await createEntity(service, { entityKind: 'work', name: '别的平台的游戏', evidence: [ev(X1)] });
  ids.别的平台的游戏 = game.id;
  await addPersonEntityEdge(service, {
    fromPersonId: 'onebot:u4',
    toEntityId: game.id,
    role: 'enthusiast',
    evidence: [ev(X1)],
  });
  for (const [from, to] of [
    ['u3', 'u5'],
    ['u1', 'u3'],
  ]) {
    await addPersonPersonEdge(service, {
      fromPersonId: `onebot:${from}`,
      toPersonId: `onebot:${to}`,
      relationType: 'friend',
      evidence: [ev(X1)],
    });
  }
  const dinner = await createEvent(service, {
    title: '本群聚餐',
    summary: '周末',
    sessionScope: G1,
    evidence: [ev(G1)],
  });
  await addPersonEventEdge(service, {
    fromPersonId: 'onebot:u4',
    toEventId: dinner.id,
    role: 'participant',
    evidence: [ev(X1)],
  });
  for (const userId of ['u1', 'u2', 'u4']) {
    const person = await getPerson(relationStore, 'onebot', userId);
    if (person) await putPerson(relationStore, { ...person, communityId: 'c0' });
  }

  /** userId 在本群调工具（本群开着关系图分组），交回结果 */
  const call = async (userId: string, name: string, args: Record<string, unknown> = {}) => {
    const request = toolRequest({
      sessionId: G1,
      platform: 'onebot',
      userId,
      // 他在群里发来的一条：要批的出得了卡
      inbound: {},
      selection: { groups: ['user-relation'], switches: {} },
    });
    return (await toolService.execute(name, args, request)).content;
  };
  /** userId 在本群执行 /relation，交回回复 */
  const run = async (userId: string, ...args: string[]) =>
    String(
      toSource(
        await registry.run('relation', {
          sessionId: G1,
          platform: 'onebot',
          userId,
          people: [{ platform: 'onebot', userId }],
          args,
          raw: '',
        }),
      ),
    );
  return { call, run, ids, service, relationStore, asked };
}

/** 要批的调用写的原因：没有它出不了卡 */
const WHY = { _approval: { reason: '<原因>' } };
/** 搜全部会话 */
const EVERYWHERE = { sessions: ['*'], ...WHY };

/**
 * 读图的各个工具与参数，和 owner 搜全部会话时取得到、0 级的群成员取不到的一样东西：只从范围外的会话（别的平台的群 X1）来的事件、实体、边或人，
 * 或要算上它们才有的结果（u1 与 u3 直连、u1 与 u4 同社群、u1 参与 6 件事）
 */
const readCalls: Array<[string, Record<string, unknown>, string]> = [
  ['user_relation_resolve_node', { keyword: '别的平台' }, '别的平台团建'],
  ['user_relation_resolve_node', { keyword: '别的平台' }, '别的平台的游戏'],
  ['user_relation_resolve_node', { keyword: 'Dave' }, 'onebot:u4'],
  ['user_relation_expand_node', { node_id: 'onebot:u1', max_depth: 2 }, 'Dave'],
  ['user_relation_find_path', { from_node_id: 'onebot:u1', to_node_id: 'onebot:u3' }, '"person-person"'],
  ['user_relation_score', { from_node_id: ' onebot:u1 ', to_node_id: ' onebot:u3 ' }, '"directly_connected": true'],
  ['user_relation_search_persons', {}, 'Dave'],
  ['user_relation_search_entities', {}, '别的平台的游戏'],
  ['user_relation_search_events', {}, '别的平台团建'],
  ['user_relation_list_edges', { node_id: 'onebot:u3' }, 'onebot:u5'],
  ['user_relation_timeline', { node_id: 'onebot:u1' }, '别的平台团建'],
  ['user_relation_recommend_persons', { node_id: 'onebot:u1' }, 'Dave'],
  ['user_relation_recommend_persons', { node_id: 'onebot:u1' }, '"person-person"'],
  ['user_relation_gossip', { limit: 30 }, '别的平台团建'],
  ['user_relation_shared', { a_id: 'onebot:u1', b_id: 'onebot:u4', kind: 'event' }, '别的平台团建'],
  ['user_relation_community_peers', { person_id: 'onebot:u1' }, 'Dave'],
  ['user_relation_community_bridge', { person_a_id: 'onebot:u1', person_b_id: 'onebot:u4' }, '"sameCommunity": true'],
  ['user_relation_community_overview', {}, 'Dave'],
  ['user_relation_node_score', { node_id: 'onebot:u1' }, '"relatedEvents": 6'],
  ['user_relation_directional_degree', { node_id: 'onebot:u3' }, 'Eve'],
];

describe('plugin-user-relation：关系图工具按要搜的会话过取用判定', () => {
  it('路径与评分检查两端，边列表只列指定人物发出的边并保留角色', async () => {
    const { call } = await relationHost();
    for (const name of ['user_relation_find_path', 'user_relation_score']) {
      for (const side of ['from_node_id', 'to_node_id']) {
        const raw = await call(OWNER, name, { from_node_id: 'onebot:u1', to_node_id: 'onebot:u3', [side]: 'missing' });
        expect(JSON.parse(raw).error).toMatch(/missing.*不存在/);
      }
    }
    const { edges } = JSON.parse(await call(OWNER, 'user_relation_list_edges', { from_id: ' onebot:u1 ' }));
    expect(edges).toContainEqual(expect.objectContaining({ kind: 'person-event', role: 'participant' }));
    expect(edges.every((e: { from: string }) => e.from === 'onebot:u1')).toBe(true);
    const friends = JSON.parse(
      await call(OWNER, 'user_relation_list_edges', { relation_types: ['friend'], ...EVERYWHERE }),
    );
    expect(friends.edges).toMatchObject([{ relation: 'friend' }, { relation: 'friend' }]);
  });

  it('节点解析和共同邻居按指定类别筛选，联系评分可指定方向', async () => {
    const { call, ids } = await relationHost();
    const args = { keyword: '别的平台', kinds: ['entity'], ...EVERYWHERE };
    const found = await call(OWNER, 'user_relation_resolve_node', args);
    expect(found).toContain('别的平台的游戏');
    expect(found).not.toContain('别的平台团建');
    const pair = { a_id: 'onebot:u3', b_id: ids.别的平台团建, ...EVERYWHERE };
    expect(await call(OWNER, 'user_relation_shared', pair)).toContain('onebot:u1');
    expect(await call(OWNER, 'user_relation_shared', { ...pair, kind: 'event' })).not.toContain('onebot:u1');
    const directed = { from_node_id: 'onebot:u1', to_node_id: 'onebot:u3', mode: 'directed' };
    expect(JSON.parse(await call(OWNER, 'user_relation_score', directed)).mode).toBe('directed');
  });

  it('读图的每个工具：不写 sessions 时 owner 与 0 级的群成员一样只取范围内的，不请人批；写 * 的要 owner 批，批了才取得到范围外的', async () => {
    const { call, asked } = await relationHost();
    for (const [name, args, outside] of readCalls) {
      for (const userId of [OWNER, '20001']) {
        expect(await call(userId, name, args), name).not.toContain(outside);
        expect(await call(userId, name, { ...args, sessions: ['*'] }), '没写原因，出不了卡').toMatch(/^\{"error"/);
        expect(asked, name).toEqual([]);
        expect(await call(userId, name, { ...args, ...EVERYWHERE }), name).toContain(outside);
        expect(asked.splice(0), name).toMatchObject([{ tool: name, approver: 'owner' }]);
      }
    }
  });

  it('点名的会话：全在范围内的不请人批，只取这几个会话的；有一个在范围外就请人批，批了连它一起取', async () => {
    const { call, asked } = await relationHost();
    const search = async (...sessions: string[]) => {
      const { events } = JSON.parse(await call(OWNER, 'user_relation_search_events', { sessions, ...WHY }));
      return events.map((event: { title: string }) => event.title).sort();
    };
    const here = ['本群孤立', '本群开黑', '本群聚餐'];
    expect(await search('current')).toEqual(here);
    expect(await search(G2)).toEqual(['群二聚会']);
    expect(await search('onebot:group')).toEqual([...here, '群二聚会'].sort());
    expect(asked).toEqual([]);
    expect(await search('auto', PB)).toEqual([...here, '私聊约饭', '群二聚会'].sort());
    expect(await search('chat2:group')).toEqual(['别的平台团建', '别的平台孤立']);
    expect(asked).toHaveLength(2);
  });

  it('没有审批服务时范围外的取不到，回的是错误', async () => {
    const { call } = await relationHost({}, {}, {}, false);
    const refused = await call(OWNER, 'user_relation_search_events', EVERYWHERE);
    expect(refused).toMatch(/"error"/);
    expect(refused).not.toContain('别的平台团建');
  });

  it('写错的会话：列出现有的类，不当成什么都没搜到', async () => {
    const { call } = await relationHost();
    const { error } = JSON.parse(await call(OWNER, 'user_relation_search_events', { sessions: ['onebot:friend'] }));
    expect(error).toContain('onebot:friend');
    expect(error).toContain('chat2:group、onebot:group、onebot:private');
  });

  it('session_scope 写着一个会话、不写 sessions：连这个会话一起搜，在范围外的同样要批', async () => {
    const { call, asked } = await relationHost();
    const scoped = (session_scope: string) => call(OWNER, 'user_relation_search_events', { session_scope, ...WHY });
    expect(await scoped(G2)).toContain('群二聚会');
    expect(JSON.parse(await scoped('global')).events).toEqual([]);
    expect(asked).toEqual([]);
    expect(await scoped(X1)).toContain('别的平台团建');
    expect(asked).toHaveLength(1);
  });

  it.each([
    '*',
    'auto',
    'current',
    'chat2:group',
  ])('session_scope 写成只有 sessions 才认的 %s：当场说清要写在 sessions 里，不请人批、不回 0 条', async session_scope => {
    const { call, asked } = await relationHost();
    for (const sessions of [undefined, ['*']]) {
      const out = JSON.parse(await call(OWNER, 'user_relation_search_events', { session_scope, sessions, ...WHY }));
      expect(out).toEqual({ error: expect.stringMatching(/session_scope.*「(.+)」.*sessions/) });
      expect(out.error).toContain(`「${session_scope}」`);
    }
    expect(asked).toEqual([]);
  });

  it('搜全部时 session_scope 写会话表里已经没有的会话：记在那里的照取', async () => {
    const { call } = await relationHost();
    const { events } = JSON.parse(
      await call(OWNER, 'user_relation_search_events', { session_scope: P9, ...EVERYWHERE }),
    );
    expect(events.map((event: { title: string }) => event.title)).toEqual(['没记会话的事']);
  });

  it('0 级的群成员：本群与同平台别的群的照取；别人的私聊、判不出来历的、没有证据的与不挂边的人取不到', async () => {
    const { call } = await relationHost();
    const events = await call('20001', 'user_relation_search_events');
    for (const title of ['本群开黑', '群二聚会', '本群孤立']) expect(events).toContain(title);
    for (const title of ['私聊约饭', '没记会话的事', '没有证据的事', '别的平台孤立'])
      expect(events).not.toContain(title);
    const persons = await call('20001', 'user_relation_search_persons');
    for (const name of ['Alice', 'Bob', 'Carol']) expect(persons).toContain(name);
    for (const name of ['Eve', 'Frank']) expect(persons).not.toContain(name);
    const recommend = (session_scope?: string) =>
      call('20001', 'user_relation_recommend_persons', { node_id: 'onebot:u1', session_scope });
    expect(await recommend()).toContain('Carol');
    expect(await recommend(G2)).toContain('Carol');
    expect(await recommend(G1), '只经过别的群的事件认识的不算').not.toContain('Carol');
  });

  it('节点不在这一轮取得到的那部分图里的，与不存在的回得一样', async () => {
    const { call } = await relationHost();
    const hidden = await call('20001', 'user_relation_expand_node', { node_id: 'onebot:u4' });
    const missing = await call('20001', 'user_relation_expand_node', { node_id: 'onebot:u9' });
    expect(missing).toContain('不存在');
    expect(hidden.replaceAll('onebot:u4', 'onebot:u9')).toBe(missing);
  });

  it('私聊的对端本人在群里调：他自己私聊里的也在范围外，与别的平台的一样取不到', async () => {
    const { call } = await relationHost();
    const events = await call('30002', 'user_relation_search_events');
    expect(events).not.toContain('私聊约饭');
    expect(events).not.toContain('别的平台团建');
  });

  it('owner 写 *：全图，判不出来历的、没有证据的与不挂边的人也取得到', async () => {
    const { call } = await relationHost();
    const events = await call(OWNER, 'user_relation_search_events', EVERYWHERE);
    for (const title of ['私聊约饭', '没记会话的事', '没有证据的事', '别的平台孤立']) expect(events).toContain(title);
    expect(await call(OWNER, 'user_relation_search_persons', EVERYWHERE)).toContain('Frank');
  });

  it('所属权限组放行关系图分组：0 级的群成员范围外的批过之后也取得到', async () => {
    const { call, asked } = await relationHost(
      { authorityGroups: { relation: ['tool-group:user-relation'] } },
      { 'onebot:20004': { groups: ['relation'] } },
    );
    expect(await call('20004', 'user_relation_search_events', EVERYWHERE)).toContain('别的平台团建');
    expect(asked).toHaveLength(1);
  });

  it('owner 把一个工具的普通门槛调到 1 级：用它搜范围外的 1 级就能批，别的工具照旧只有 owner 能批', async () => {
    const { call, asked } = await relationHost({
      authorityOverrides: { 'tool:user_relation_search_events': { level: 1 } },
    });
    for (const tool of ['user_relation_search_events', 'user_relation_search_persons']) {
      await call('20002', tool, EVERYWHERE);
    }
    expect(asked.map(({ approver }) => approver)).toEqual([1, 'owner']);
  });

  it('0 级的群成员：社群与分数在取得到的那部分图上现算，在这部分里相连的同社群，只在范围外的会话里相连的两人不同社群、结构对称时分数相同；owner 搜全部会话时读整理时写进节点的', async () => {
    const { call, service, relationStore } = await relationHost();
    // 甲乙、丙丁只在别的平台的群（X1）里相连，本群（G1）里甲只连丙、乙只连丁；整理时按全图把甲乙分进 c9、丙丁分进 c8，甲的
    // PageRank 远高于乙
    const cached: Array<[string, string, number]> = [
      ['pa', 'c9', 0.9],
      ['pb', 'c9', 0.01],
      ['pc', 'c8', 0.05],
      ['pd', 'c8', 0.05],
    ];
    for (const [userId, communityId, lastPageRank] of cached) {
      await observePerson(service, 'onebot', userId, `<${userId}>`);
      const person = await getPerson(relationStore, 'onebot', userId);
      await putPerson(relationStore, { ...person!, communityId, lastPageRank, lastPageRankAt: 1, lastSeenAt: 1 });
    }
    for (const [from, to, at] of [
      ['pa', 'pb', X1],
      ['pa', 'pc', G1],
      ['pb', 'pd', G1],
      ['pc', 'pd', X1],
    ]) {
      await addPersonPersonEdge(service, {
        fromPersonId: `onebot:${from}`,
        toPersonId: `onebot:${to}`,
        relationType: 'friend',
        evidence: [ev(at)],
      });
    }
    const read = async (userId: string, where = {}) => {
      const bridge = async (other: string) =>
        JSON.parse(
          await call(userId, 'user_relation_community_bridge', {
            person_a_id: 'onebot:pa',
            person_b_id: other,
            ...where,
          }),
        ).sameCommunity;
      const peers = JSON.parse(
        await call(userId, 'user_relation_community_peers', { person_id: 'onebot:pa', ...where }),
      );
      const score = async (id: string) =>
        JSON.parse(await call(userId, 'user_relation_node_score', { node_id: id, ...where }));
      const overview = JSON.parse(await call(userId, 'user_relation_community_overview', { top_n: 0, ...where }));
      const listed = new Map<string, number>(
        overview.communities.flatMap((c: { topMembers: Array<{ id: string; pagerank: number }> }) =>
          c.topMembers.map(m => [m.id, m.pagerank]),
        ),
      );
      return {
        same: [await bridge('onebot:pb'), await bridge('onebot:pc')],
        peers: peers.peers.map((p: { id: string }) => p.id),
        a: await score('onebot:pa'),
        b: await score('onebot:pb'),
        listed: [listed.get('onebot:pa'), listed.get('onebot:pb')],
      };
    };

    const member = await read('20001');
    expect(member.same).toEqual([false, true]);
    expect(member.peers).not.toContain('onebot:pb');
    expect(member.peers).toContain('onebot:pc');
    expect(member.a.compositeScore).toBe(member.b.compositeScore);
    expect(member.a.pagerank).toBe(member.b.pagerank);
    expect(member.listed[0]).toBe(member.listed[1]);

    const owner = await read(OWNER, EVERYWHERE);
    expect(owner.same).toEqual([true, false]);
    expect(owner.peers).toContain('onebot:pb');
    expect(owner.peers).not.toContain('onebot:pc');
    expect(owner.a.pagerank).toBe(0.9);
    expect(owner.a.compositeScore).toBeGreaterThan(owner.b.compositeScore);
    expect(owner.listed).toEqual([0.9, 0.01]);
  });

  it('0 级的群成员：现算的 PageRank 用配置的阻尼、迭代次数与收敛阈值', async () => {
    const pagerankOf = async (relationConfig: Record<string, unknown>) => {
      const { call } = await relationHost({}, {}, relationConfig);
      return JSON.parse(await call('20001', 'user_relation_node_score', { node_id: 'onebot:u1' })).pagerank;
    };
    const base = await pagerankOf({});
    for (const config of [{ pagerankDamping: 0.3 }, { pagerankIterations: 1 }, { pagerankEpsilon: 1 }]) {
      expect(await pagerankOf(config), JSON.stringify(config)).not.toBe(base);
    }
  });

  it('0 级的群成员：证据只留取得到的，证据条数只数取得到的，事件与实体的 PageRank 在这部分图上现算；owner 搜全部会话时数全部、读节点上记的', async () => {
    const { call, service } = await relationHost();
    const evidence = [ev(G1), { ...ev(X1), messageIds: ['<另一条>'] }];
    const event = await createEvent(service, { title: '<两边都记了的事>', sessionScope: G1, evidence });
    const entity = await createEntity(service, { entityKind: 'work', name: '<两边都记了的东西>', evidence });
    const counted = async (userId: string, where = {}) => {
      const { events: found } = JSON.parse(
        await call(userId, 'user_relation_search_events', { keyword: '两边都记了', ...where }),
      );
      const score = async (id: string) =>
        JSON.parse(await call(userId, 'user_relation_node_score', { node_id: id, ...where }));
      const [ofEvent, ofEntity] = [await score(event.id), await score(entity.id)];
      return {
        counts: [found[0].evidenceCount, ofEvent.evidenceCount, ofEntity.evidenceCount],
        fresh: [ofEvent.pagerankFresh, ofEntity.pagerankFresh],
      };
    };
    expect(await counted('20001')).toEqual({ counts: [1, 1, 1], fresh: [true, true] });
    expect(await counted(OWNER, EVERYWHERE)).toEqual({ counts: [2, 2, 2], fresh: [false, false] });
  });

  it('本群最近常提的东西，别的会话早先提过再多次，群里看到的证据条数也不变少', async () => {
    const { call, service } = await relationHost();
    const at = (sessionId: string, extractedAt: number) => ({
      ...ev(sessionId),
      extractedAt,
      messageIds: [`m${extractedAt}`],
      quote: `<第 ${extractedAt} 句>`,
    });
    const entity = await createEntity(service, { entityKind: 'work', name: '<常提的东西>', evidence: [] });
    for (let i = 0; i < 12; i++) await reinforceEntity(service, entity.id, { evidence: [at(`<别处 ${i}>`, 1 + i)] });
    for (let i = 0; i < 30; i++) await reinforceEntity(service, entity.id, { evidence: [at(G1, 100 + i)] });
    const { evidenceCount } = JSON.parse(await call('20001', 'user_relation_node_score', { node_id: entity.id }));
    expect(evidenceCount).toBe(10);
  });

  it('owner 把一个工具的范围内门槛调到 1 级：0 级的群成员调它被拒，范围内的也取不到', async () => {
    const { call } = await relationHost({
      authorityOverrides: { 'tool:user_relation_search_events': { inScope: 1 } },
    });
    const refused = await call('20001', 'user_relation_search_events');
    expect(refused).toContain('"error"');
    expect(refused).not.toContain('本群开黑');
  });
});

describe('plugin-user-relation：/relation 查看指令按这一轮的人过取用判定', () => {
  it('show 与 orphans：0 级的群成员取不到只从范围外的会话来的，owner 取得到', async () => {
    const { run, ids } = await relationHost();
    const cases: Array<[string[], string]> = [
      [['show', 'person', 'onebot:u1'], '别的平台团建'],
      [['show', 'person', 'onebot:u4'], 'Dave'],
      [['show', 'event', ids.别的平台团建], '别的平台团建'],
      [['show', 'entity', ids.别的平台的游戏], '别的平台的游戏'],
      [['orphans'], '别的平台孤立'],
      [['orphans'], 'onebot:u6'],
    ];
    for (const [args, outside] of cases) {
      expect(await run(OWNER, ...args), args.join(' ')).toContain(outside);
      expect(await run('20001', ...args), args.join(' ')).not.toContain(outside);
    }
  });

  it('0 级的群成员：范围内的照列', async () => {
    const { run, ids } = await relationHost();
    const person = await run('20001', 'show', 'person', 'onebot:u1');
    expect(person).toContain(ids.本群开黑);
    expect(person).toContain(ids.群二聚会);
    expect(await run('20001', 'show', 'event', ids.群二聚会)).toContain('onebot:u3');
    expect(await run('20001', 'orphans')).toContain('本群孤立');
  });

  it('orphans 在这一轮取得到的那部分图上判孤立：只有取不到的边连着的事件，对 0 级的群成员也算孤立', async () => {
    const { run } = await relationHost();
    expect(await run('20001', 'orphans')).toContain('本群聚餐');
    expect(await run(OWNER, 'orphans')).not.toContain('本群聚餐');
  });
});

it('检索工具忽略空白会话范围，指定范围时只返回该会话的事件', async () => {
  const { call } = await relationHost();
  for (const session_scope of [undefined, '', '  ']) {
    const all = await call('20001', 'user_relation_search_events', { session_scope });
    expect(all).toContain('本群开黑');
    expect(all).toContain('群二聚会');
    const gossip = JSON.parse(await call('20001', 'user_relation_gossip', { session_scope }));
    expect(gossip.session_scope).toBeNull();
  }
  const scoped = await call('20001', 'user_relation_search_events', { session_scope: `  ${G1}  ` });
  expect(scoped).toContain('本群开黑');
  expect(scoped).not.toContain('群二聚会');
});
