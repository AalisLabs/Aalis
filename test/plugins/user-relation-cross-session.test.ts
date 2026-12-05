import { afterEach, describe, expect, it } from 'vitest';
import { type AuthorityService, thresholdRank } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, type Logger, logger, provide } from '../../packages/core/src/index.js';
import { assemblePromptContributions } from '../../packages/plugin-agent/src/prompt-assembly.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import userRelationPlugin, {
  type EvidenceRef,
  RelationService,
  RelationStore,
} from '../../packages/plugin-user-relation/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { seedRooms } from '../fixtures/rooms.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolContext } from '../fixtures/tool-call.js';
import { turnInput } from '../fixtures/turn-input.js';

// ════════════════════════════════════════════════════════════
// 关系图的注入按会话管理的取用判定取料：事件、实体与边（参与、人际关系、关注、所属话题）各按证据里记的来源会话逐条判，至少
// 一条证据的来源会话在这一轮会话的取用范围内才注入；没有证据的判不出来历，不注入。最近热点只从过得了的证据里取，按这些证据
// 的提取时间排。范围按这一轮的会话读；这一轮的会话关了「被动取用含私聊」时一对一窗口里的不取。会话管理不在时只取本会话的。
// 注入不注入按这一轮的会话读 agentInjection（按会话字段，插件配置里的是全局层，填错按关）。
// 关系图工具与 /relation 查看指令不经这条规则：工具照模型传的会话作用域取、不传不过滤，指令列全图。
// ════════════════════════════════════════════════════════════

/** 这一轮所在的群 */
const G1 = 'onebot:10000:group:20001';
/** 同平台别的群：默认的取用范围（同平台）内 */
const G2 = 'onebot:10000:group:20002';
/** 同平台一对一窗口：默认的取用范围内 */
const PB = 'onebot:10000:private:30002';
/** 别的平台的群：默认的取用范围外 */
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
 * 装上关系图插件（只开注入，全局层的注入开关是 injection，最近热点事件与实体各 hot 条）；withSessions 为真时另装会话管理，会话表
 * 里有 G1、G2、PB、X1（P9 不在），sessionValues 是各会话本会话层的设置，platformValues 是各平台档的设置。图里先有 u1。返回写图
 * 用的服务与存储，与跑一次某个会话（缺省 G1）里 u1 点名她的注入、交回注入块正文的函数
 */
async function boot({
  withSessions = true,
  sessionValues = {} as Record<string, Record<string, unknown>>,
  platformValues = {} as Record<string, Record<string, unknown>>,
  injection = true,
  hot = 0,
} = {}) {
  const app = new App({ logLevel: 'error' });
  apps.push(app);
  await registerHubs(app);
  await app.plugin(memoryInMemory);
  const mem = app.bind({ memory }).memory.use;
  if (withSessions) {
    await seedRooms(mem, { [G1]: '<群一>', [G2]: '<群二>', [PB]: '<B>', [X1]: '<别的平台的群>' });
    await app.plugin(sessionValuesPlugin(sessionValues, platformValues));
    await app.plugin(sessionManagerPlugin);
  }
  await app.plugin(userRelationPlugin, {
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
    maxGlobalHotEvents: hot,
    maxGlobalHotEntities: hot,
    groupOnly: false,
  });
  for (const plugin of withSessions ? [sessionManagerPlugin, userRelationPlugin] : [userRelationPlugin]) {
    const state = app.plugins.getPlugin(plugin.name)?.state;
    if (state !== 'active') throw new Error(`${plugin.name} 未激活（state=${state}）`);
  }
  const host = app.bind({ contributions, logger });
  // 插件不对外提供服务：图直接写进它用的同一个记忆（存储不带缓存，写入即读到）
  const store = new RelationStore(mem);
  const service = new RelationService(store);
  await service.observePerson('onebot', 'u1', 'Alice');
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
  const event = await service.createEvent({ title, sessionScope: sessionId, evidence: [ev(sessionId)] });
  await service.addPersonEventEdge({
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
      const event = await service.createEvent({ title, sessionScope: evidence[0]?.sessionId ?? G1, evidence });
      // 参与记在本群：只看事件自己的证据
      await service.addPersonEventEdge({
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
    await service.observePerson('onebot', 'u2', 'Bob');
    await service.observePerson('onebot', 'u3', 'Carol');
    await joined(service, '<群二聚会>', G2);
    const learnedElsewhere = await service.createEvent({ title: '<群二另一件>', sessionScope: G2, evidence: [ev(G2)] });
    await service.addPersonEventEdge({
      fromPersonId: 'onebot:u1',
      toEventId: learnedElsewhere.id,
      role: 'participant',
      evidence: [ev(X1)],
    });
    await service.addPersonPersonEdge({
      fromPersonId: 'onebot:u1',
      toPersonId: 'onebot:u2',
      relationType: 'friend',
      evidence: [ev(PB)],
    });
    await service.addPersonPersonEdge({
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
      const entity = await service.createEntity({ entityKind: 'work', name, evidence: [ev(entityAt)] });
      await service.addPersonEntityEdge({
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
    const event = await service.createEvent({ title: '<别的平台团建>', sessionScope: X1, evidence: [ev(X1)] });
    await service.addPersonEventEdge({
      fromPersonId: 'onebot:u1',
      toEventId: event.id,
      role: 'participant',
      evidence: [ev(G1)],
    });
    const entity = await service.createEntity({ entityKind: 'work', name: '<游戏乙>', evidence: [ev(X1)] });
    await service.addPersonEntityEdge({
      fromPersonId: 'onebot:u1',
      toEntityId: entity.id,
      role: 'enthusiast',
      evidence: [ev(G1)],
    });
    expect(await inject()).toBe('');
  });

  it('所属跨会话话题：话题、挂到话题下的边与兄弟事件同样要过得了', async () => {
    const { service, inject } = await boot();
    const here = await joined(service, '<本群分支>', G1);
    const another = await joined(service, '<本群另一支>', G1);
    const hub = await service.createEvent({ title: '<跨群话题>', sessionScope: 'global', evidence: [ev(G2)] });
    const farHub = await service.createEvent({ title: '<别处话题>', sessionScope: 'global', evidence: [ev(X1)] });
    const sibling = await service.createEvent({ title: '<群二分支>', sessionScope: G2, evidence: [ev(G2)] });
    const farSibling = await service.createEvent({ title: '<别的平台分支>', sessionScope: X1, evidence: [ev(X1)] });
    const looseSibling = await service.createEvent({ title: '<挂得不明的分支>', sessionScope: G2, evidence: [ev(G2)] });
    const partOf: Array<[string, string, string]> = [
      [here.id, hub.id, G1],
      [sibling.id, hub.id, G2],
      [farSibling.id, hub.id, X1],
      [looseSibling.id, hub.id, X1],
      [another.id, farHub.id, G1],
    ];
    for (const [fromEventId, toEventId, at] of partOf) {
      await service.addEventEventEdge({ fromEventId, toEventId, relationType: 'part-of', evidence: [ev(at)] });
    }
    // part-of 是有向边，从话题走不到兄弟事件：兄弟事件经一起参与的 u2 进子图（u1 → 本群分支 → u2 → 兄弟事件）
    await service.observePerson('onebot', 'u2', 'Bob');
    const together: Array<[string, string]> = [
      [here.id, G1],
      [sibling.id, G2],
      [farSibling.id, X1],
      [looseSibling.id, G2],
    ];
    for (const [toEventId, at] of together) {
      await service.addPersonEventEdge({
        fromPersonId: 'onebot:u2',
        toEventId,
        role: 'participant',
        evidence: [ev(at)],
      });
    }
    const text = await inject();
    expect(text).toMatch(/所属跨会话话题: <跨群话题>；兄弟会话事件: <群二分支>$/m);
    for (const hidden of ['<别处话题>', '<别的平台分支>', '<挂得不明的分支>']) expect(text).not.toContain(hidden);
  });

  it('最近热点只从过得了的证据里取，按这些证据的提取时间排，不按任何会话里最近一次提及排', async () => {
    const { service, store, inject } = await boot({ hot: 10 });
    await service.observePerson('onebot', 'u2', 'Bob');
    await service.addPersonPersonEdge({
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
        const event = await service.createEvent({ title: name, sessionScope: evidence[0].sessionId, evidence });
        await store.upsertEvent({ ...event, lastMentionedAt });
      } else {
        const entity = await service.createEntity({ entityKind: 'topic', name, evidence });
        await store.upsertEntity({ ...entity, lastMentionedAt });
      }
    }
    const text = await inject();
    expect(text).toContain('## 最近热点');
    const hot = text.slice(text.indexOf('## 最近热点'));
    expect(hot).toMatch(/<两群都提过>[\s\S]*<本群近事>[\s\S]*<群二旧事>/);
    expect(hot).toMatch(/<本群新物>[\s\S]*<群二旧物>/);
    expect(hot).not.toContain('<别的平台热事>');
    expect(hot).not.toContain('<别的平台热物>');
  });

  it('取用范围按这一轮的会话读：它的本会话层设成本会话时只取本会话的；只把别的会话设成本会话不影响这里', async () => {
    const scoped = await boot({ sessionValues: { [G1]: { takeScope: 'session' } } });
    await joined(scoped.service, '<本群开黑>', G1);
    await joined(scoped.service, '<群二聚会>', G2);
    const text = await scoped.inject();
    expect(text).toContain('<本群开黑>');
    expect(text).not.toContain('<群二聚会>');

    const other = await boot({ sessionValues: { [G2]: { takeScope: 'session' } } });
    await joined(other.service, '<群二聚会>', G2);
    expect(await other.inject()).toContain('<群二聚会>');
  });

  it('这一轮的会话关了被动取用含私聊：范围内一对一窗口里的不注入，别的群的照出', async () => {
    const { service, inject } = await boot({ sessionValues: { [G1]: { passiveTakePrivate: false } } });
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
    const { service, inject } = await boot({ platformValues: { onebot: { agentInjection: false } } });
    await joined(service, '<群二聚会>', G2);
    expect(await inject(G1)).toBe('');
  });

  it('填错按关', async () => {
    const { service, inject } = await boot({ sessionValues: { [G1]: { agentInjection: 'yes' } } });
    await joined(service, '<群二聚会>', G2);
    expect(await inject(G1)).toBe('');
  });
});

/**
 * 装上关系图插件（只开工具），工具登记在一个记下处理函数的替身上；备好两个会话里的事件，返回在本群调工具的函数与事件 id。
 * u1、u2、u3、u5 一起在本群开黑，u1、u2、u4 一起私聊约饭，u3 → u4 是朋友
 */
async function relationTools() {
  const app = new App({ logLevel: 'error' });
  apps.push(app);
  await registerHubs(app);
  await app.plugin(memoryInMemory);
  const handlers = new Map<string, RegisteredTool['handler']>();
  app.bind({ provide }).provide.use(tools, {
    registerGroup: () => () => {},
    register: (tool: RegisteredTool) => {
      handlers.set(tool.definition.function.name, tool.handler);
      return () => handlers.delete(tool.definition.function.name);
    },
  } as never);
  await app.plugin(userRelationPlugin, {
    extractionEnabled: false,
    toolsEnabled: true,
    commandsEnabled: false,
    agentInjection: false,
  });
  if (app.plugins.getPlugin(userRelationPlugin.name)?.state !== 'active')
    throw new Error('plugin-user-relation 未激活');
  const service = new RelationService(new RelationStore(app.bind({ memory }).memory.use));
  for (const [userId, name] of [
    ['u1', 'Alice'],
    ['u2', 'Bob'],
    ['u3', 'Carol'],
    ['u4', 'Dave'],
    ['u5', 'Eve'],
  ]) {
    await service.observePerson('onebot', userId, name);
  }
  const ids: Record<string, string> = {};
  for (const [title, sessionScope, people] of [
    ['本群开黑', G1, ['u1', 'u2', 'u3', 'u5']],
    ['私聊约饭', PB, ['u1', 'u2', 'u4']],
  ] as const) {
    const event = await service.createEvent({ title, summary: '周末', sessionScope, evidence: [] });
    ids[title] = event.id;
    for (const userId of people) {
      await service.addPersonEventEdge({ fromPersonId: `onebot:${userId}`, toEventId: event.id, role: 'participant' });
    }
  }
  await service.addPersonPersonEdge({ fromPersonId: 'onebot:u3', toPersonId: 'onebot:u4', relationType: 'friend' });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`工具未登记：${name}`);
    const out = await handler(args, toolContext({ sessionId: G1, platform: 'onebot', userId: 'u1' }));
    return typeof out === 'string' ? out : out.content;
  };
  return { call, ids };
}

describe('plugin-user-relation：关系图工具的会话作用域', () => {
  it('照模型传的会话作用域取，不传不过滤；没有这个参数的工具取全图', async () => {
    const { call, ids } = await relationTools();
    const scoped = await call('user_relation_search_events', { session_scope: PB });
    expect(scoped).toContain('私聊约饭');
    expect(scoped).not.toContain('本群开黑');
    const all = await call('user_relation_search_events');
    expect(all).toContain('本群开黑');
    expect(all).toContain('私聊约饭');
    const unscoped: Array<[string, Record<string, unknown>]> = [
      ['user_relation_resolve_node', { keyword: '周末', kinds: ['event'] }],
      ['user_relation_shared', { a_id: 'onebot:u1', b_id: 'onebot:u2' }],
      ['user_relation_score', { from_node_id: 'onebot:u1', to_node_id: 'onebot:u2', top_paths: 20 }],
      ['user_relation_find_path', { from_node_id: 'onebot:u1', to_node_id: 'onebot:u4' }],
    ];
    for (const [name, args] of unscoped) expect(await call(name, args), name).toContain('私聊约饭');
    expect(await call('user_relation_list_edges', { node_id: 'onebot:u1' })).toContain(ids.私聊约饭);
    const recommended = await call('user_relation_recommend_persons', { node_id: 'onebot:u1', max_depth: 2 });
    expect(recommended).toContain('私聊约饭');
    expect(recommended).toContain('onebot:u4');
    expect(await call('user_relation_expand_node', { node_id: 'onebot:u1', max_depth: 2 })).toContain('onebot:u4');
    // 共同邻居不按解释路径的条数截：两件事都在
    expect(await call('user_relation_shared', unscoped[1][1])).toContain('本群开黑');
  });
});

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent } as unknown as Logger;

/**
 * 装上关系图插件（只开指令），指令登记在真指令表上、按 0 级群友裁决；备好两个会话里的事件，返回在本群执行 /relation 的函数与
 * 事件 id。u1 参与本群开黑与私聊约饭；本群孤立、私聊孤立两件事不挂边
 */
async function relationCommands() {
  const app = new App({ logLevel: 'error' });
  apps.push(app);
  await registerHubs(app);
  await app.plugin(memoryInMemory);
  const levelZero = {
    authorize: (_who: unknown, req) => (thresholdRank(req.level) > 0 ? '权限不足' : null),
  } as AuthorityService;
  const registry = new CommandRegistry(silent, fixedRef(levelZero), ref());
  app.bind({ provide }).provide.use(commands, registry as never);
  await app.plugin(userRelationPlugin, {
    extractionEnabled: false,
    toolsEnabled: false,
    commandsEnabled: true,
    agentInjection: false,
  });
  if (app.plugins.getPlugin(userRelationPlugin.name)?.state !== 'active')
    throw new Error('plugin-user-relation 未激活');
  const service = new RelationService(new RelationStore(app.bind({ memory }).memory.use));
  await service.observePerson('onebot', 'u1', 'Alice');
  const ids: Record<string, string> = {};
  for (const [title, sessionScope] of [
    ['本群开黑', G1],
    ['私聊约饭', PB],
    ['本群孤立', G1],
    ['私聊孤立', PB],
  ] as const) {
    ids[title] = (await service.createEvent({ title, summary: `${title}的经过`, sessionScope, evidence: [] })).id;
  }
  for (const title of ['本群开黑', '私聊约饭']) {
    await service.addPersonEventEdge({ fromPersonId: 'onebot:u1', toEventId: ids[title], role: 'participant' });
  }
  const run = async (...args: string[]) =>
    String(
      await registry.execute('relation', {
        sessionId: G1,
        platform: 'onebot',
        userId: 'u9',
        people: [{ platform: 'onebot', userId: 'u9' }],
        args,
        raw: '',
      }),
    );
  return { run, ids };
}

describe('plugin-user-relation：/relation 查看指令', () => {
  it('show 与 orphans 列全图，别的会话的事件照列', async () => {
    const { run, ids } = await relationCommands();
    expect(await run('show', 'person', 'onebot:u1')).toContain('私聊约饭');
    expect(await run('show', 'event', ids.私聊约饭)).toContain('私聊约饭的经过');
    const orphans = await run('orphans');
    expect(orphans).toContain('本群孤立');
    expect(orphans).toContain('私聊孤立');
  });
});
