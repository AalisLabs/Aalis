import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import { type TableRow, webuiServer } from '../../packages/api-webui/src/index.js';
import { App, definePlugin, logger, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import relationPlugin, { RelationService, RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import { registerRelationPages } from '../../packages/plugin-user-relation/src/webui.js';
import { localize, resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 关系图页与原始数据页：经 webui-server 的真实登记表登记（质量门槛）、取数与调动作（闸门）。
// 关系图页是插件前端（包里 webui/ 的网页），数据源 graph 给节点、边（带类别与权重）与插件配置的疏密，数据源 nodeDetail 给选中
// 节点的属性与连着它的关系；前端自己的画法见 user-relation-frame.test.ts。原始数据三张表，删除连同相关的边，
// 删除时找不到目标回错误，删除后两页都重取。种类、关系名、实体类型与事件类别显示字典里的名字（值照旧），按读者的语言。memory 用内存实现。
// ════════════════════════════════════════════════════════════

/** 插件名：插件前端页面按它找包根，要与包名相同 */
const PLUGIN = '@aalis/plugin-user-relation';

/** 按英文渲染页面数据或回包里的文字对象 */
const english = <T>(value: T) => localize(value, text => resolveText(text, ['en']));

const running: Array<{ app: App; pages: PageHost }> = [];
afterEach(async () => {
  for (const { app, pages } of running.splice(0)) {
    await app.stop();
    pages.dispose();
  }
});

async function boot(name = 'Alice') {
  const app = new App({ logger: silentLogger() });
  const pages = pageHost();
  running.push({ app, pages });
  app.bind({ provide }).provide.use(webuiServer, pages.service);
  await app.plugins.register(memoryInMemory);
  const host = app.bind({ memory, provide, services });
  const service = new RelationService(new RelationStore(host.memory, silentLogger()), silentLogger());
  await app.plugins.register(
    definePlugin({
      name: PLUGIN,
      uses: { webui: webuiServer, logger },
      apply: ({ webui, logger }) => registerRelationPages(webui.use, service, logger.use, 90),
    }),
  );
  const alice = await service.observePerson('onebot', 'u1', name);
  const event = await service.createEvent({
    title: '周末爬山',
    category: 'collaboration',
    summary: '一起去爬山',
    sessionScope: 's1',
    evidence: [{ sessionId: 's1', messageIds: ['m1'], quote: '周末去爬山吗', extractedAt: 1 }],
  });
  const edge = await service.addPersonEventEdge({
    fromPersonId: alice.id,
    toEventId: event.id,
    role: 'initiator',
    evidence: [{ sessionId: 's1', messageIds: ['m1'], quote: '我来组织', extractedAt: 2 }],
  });
  return { host, pages, service, alice, event, edge };
}

/** 数据源 graph 的样子 */
interface GraphSource {
  spacing: number;
  nodes: Array<{ id: string; label: string; kind: string }>;
  edges: Array<{ source: string; target: string; label: unknown; kind: string; weight: number }>;
}

/** 数据源 nodeDetail 的输入：照协议写成 JSON 字符串 */
const nodeQuery = (id: string) => ({ input: JSON.stringify({ id }) });

describe('关系图页', () => {
  it('两页都过登记门槛；关系图页是插件前端，托管包里 webui/ 的入口', async () => {
    const { pages } = await boot();
    expect(pages.logs).toEqual([]);
    expect(pages.pages().map(page => [page.key, toSource(page.title)])).toEqual([
      ['user-relation', '人物关系图'],
      ['user-relation-raw', '关系图原始数据'],
    ]);
    const graph = pages.pages().find(page => page.key === 'user-relation');
    expect(graph?.frame).toEqual({ src: expect.stringMatching(/^\/frames\/[\w-]+\/index\.html$/), host: [] });
  });

  it('全图：节点带类别，边带关系名（按读者的语言）、类别与权重，另给插件配置的疏密', async () => {
    const { pages, alice, event, edge } = await boot();
    const graph = await pages.data<GraphSource>('user-relation', 'graph');
    expect(toSource(graph)).toEqual({
      spacing: 90,
      nodes: [
        { id: alice.id, label: 'Alice', kind: 'person' },
        { id: event.id, label: '周末爬山', kind: 'event' },
      ],
      edges: [{ source: alice.id, target: event.id, label: '发起者', kind: 'person-event', weight: edge.weight }],
    });
    expect(edge.weight).toBeGreaterThan(0);
    expect(english(graph.edges[0].label)).toBe('Initiator');
  });

  it('词表之外的关系词原样显示，恰好是 Object 原型上的名字（constructor）也一样', async () => {
    const { pages, service, alice } = await boot();
    const bob = await service.observePerson('onebot', 'u2', 'Bob');
    await service.addPersonPersonEdge({ fromPersonId: alice.id, toPersonId: bob.id, relationType: 'constructor' });
    const graph = await pages.data<GraphSource>('user-relation', 'graph');
    expect(graph.edges.find(edge => edge.target === bob.id)?.label).toBe('constructor');
  });

  it('选中节点：给属性与连着它的关系（对端的 id 与名字）；不在图里的节点回错误', async () => {
    const { pages, alice, event, edge } = await boot();
    const node = await pages.data<{ info: unknown[] }>('user-relation', 'nodeDetail', nodeQuery(event.id));
    expect(toSource(node)).toEqual({
      info: [
        { label: '种类', value: '事件' },
        { label: '标题', value: '周末爬山' },
        { label: '类别', value: '合作' },
        { label: '会话', value: 's1' },
        { label: '摘要', value: '一起去爬山', kind: 'long-text' },
        { label: '证据数', value: 1 },
        { label: '最近强化', value: expect.any(Number), kind: 'time' },
      ],
      relations: [
        {
          other: alice.id,
          otherLabel: 'Alice',
          relation: '发起者',
          weight: edge.weight,
          lastReinforcedAt: expect.any(Number),
          evidence: '我来组织',
        },
      ],
    });
    expect(english(node.info)).toEqual(
      expect.arrayContaining([
        { label: 'Kind', value: 'Event' },
        { label: 'Category', value: 'Collaboration' },
      ]),
    );
    expect(toSource(await pages.data('user-relation', 'nodeDetail', nodeQuery(alice.id)))).toMatchObject({
      relations: [{ other: event.id, otherLabel: '周末爬山', relation: '发起者' }],
    });
    await expect(pages.data('user-relation', 'nodeDetail', nodeQuery('zz-none'))).rejects.toThrow('关系图里没有节点');
  });
});

describe('关系图原始数据页', () => {
  it('人物、事件、实体三张表；事件类别、实体类型与别名按读者的语言', async () => {
    const { pages, service, alice, event } = await boot();
    const entity = await service.createEntity({
      name: '三角洲',
      entityKind: 'work',
      aliases: ['三角洲行动', '三角'],
      evidence: [],
    });
    expect(await pages.data('user-relation-raw', 'persons')).toMatchObject([
      { id: alice.id, displayName: 'Alice', platform: 'onebot', userId: 'u1' },
    ]);
    const events = await pages.data<TableRow[]>('user-relation-raw', 'events');
    expect(toSource(events)).toMatchObject([
      { id: event.id, title: '周末爬山', category: '合作', evidence: '周末去爬山吗', evidenceCount: 1 },
    ]);
    const detail = await pages.data<{ info: unknown[] }>('user-relation', 'nodeDetail', nodeQuery(entity.id));
    expect(toSource(detail.info)).toContainEqual({ label: '类型', value: '作品' });
    const entities = await pages.data<TableRow[]>('user-relation-raw', 'entities');
    expect(toSource(entities)).toMatchObject([
      { id: entity.id, name: '三角洲', entityKind: '作品', aliases: '三角洲行动、三角', evidenceCount: 0 },
    ]);
    expect(english([events[0].category, entities[0].entityKind, entities[0].aliases])).toEqual([
      'Collaboration',
      'Work',
      '三角洲行动, 三角',
    ]);
  });

  it('三张表都是最近的在前；读过之后，各处共用的那张图次序不变', async () => {
    const { pages, service, alice, event } = await boot();
    const now = vi.spyOn(Date, 'now');
    onTestFinished(() => now.mockRestore());
    await service.observePerson('onebot', 'u2');
    await service.createEvent({ title: '聚餐', sessionScope: 's1', evidence: [] });
    for (const name of ['山', '海']) await service.createEntity({ name, entityKind: 'place', evidence: [] });
    // 照图里的次序再提一遍，越往后越新
    const { persons, events, entities } = await service.loadAll();
    let at = Date.now();
    const later = () => now.mockReturnValue(++at);
    for (const person of persons) {
      later();
      await service.observePerson(person.platform, person.userId);
    }
    for (const { title } of events) {
      later();
      await service.createEvent({ title, sessionScope: 's1', evidence: [] });
    }
    for (const { name } of entities) {
      later();
      await service.createEntity({ name, entityKind: 'place', evidence: [] });
    }
    const ids = (list: ReadonlyArray<{ id: string }>) => list.map(({ id }) => id);
    expect(ids(persons)).toEqual([alice.id, 'onebot:u2']);
    expect(ids(events)).toContain(event.id);
    for (const [table, list] of Object.entries({ persons, events, entities }))
      expect(ids(await pages.data<Array<{ id: string }>>('user-relation-raw', table)), table).toEqual(
        ids(list).toReversed(),
      );
    const graph = await service.loadAll();
    expect([graph.persons, graph.events, graph.entities].map(ids)).toEqual([persons, events, entities].map(ids));
  });

  it('来源会话多、留下的证据超过 10 条时，两页的证据条数都显示 10', async () => {
    const { pages, service } = await boot();
    const evidence = Array.from({ length: 12 }, (_, i) => ({ sessionId: `s${i}`, messageIds: ['m'], extractedAt: i }));
    const event = await service.createEvent({ title: '聚餐', sessionScope: 's0', evidence });
    await service.createEntity({ name: '餐馆', entityKind: 'place', evidence });
    for (const table of ['events', 'entities'])
      expect(await pages.data('user-relation-raw', table)).toContainEqual(
        expect.objectContaining({ evidenceCount: 10 }),
      );
    const detail = await pages.data<{ info: unknown[] }>('user-relation', 'nodeDetail', nodeQuery(event.id));
    expect(toSource(detail.info)).toContainEqual({ label: '证据数', value: 10 });
  });

  it('不展示种类不在声明中的实体', async () => {
    const { pages, service } = await boot();
    await service.createEntity({ name: '外来实体', entityKind: 'zz-kind' as never, evidence: [] });
    expect(await pages.data('user-relation-raw', 'entities')).toEqual([]);
  });

  it('删除：连同相关的边，两页都重取；种类不对或已不在的回错误', async () => {
    const { pages, service, alice, event } = await boot();
    const wrongKind = await pages.act('user-relation-raw', 'deletePerson', { rowKey: event.id });
    expect(toSource(wrongKind)).toEqual({ status: 500, body: { error: '没有这个人物' } });
    const before = pages.invalidations.length;
    const deleted = await pages.act('user-relation-raw', 'deleteEvent', { rowKey: event.id });
    expect(toSource(deleted)).toEqual({ status: 200, body: { message: '已删除 周末爬山 及其相关的边' } });
    expect(pages.invalidations.slice(before)).toEqual(
      expect.arrayContaining([
        { instance: PLUGIN, pageKey: 'user-relation' },
        { instance: PLUGIN, pageKey: 'user-relation-raw' },
      ]),
    );
    expect((await service.loadAll()).edges).toEqual([]);
    const gone = await pages.act('user-relation-raw', 'deleteEvent', { rowKey: event.id });
    expect(toSource(gone)).toEqual({ status: 500, body: { error: '没有这个事件' } });
    const place = await service.createEntity({ name: '山', entityKind: 'place', evidence: [] });
    expect(toSource(await pages.act('user-relation-raw', 'deleteEntity', { rowKey: place.id }))).toEqual({
      status: 200,
      body: { message: '已删除 山 及其相关的边' },
    });
    expect(toSource(await pages.act('user-relation-raw', 'deletePerson', { rowKey: alice.id }))).toEqual({
      status: 200,
      body: { message: '已删除 Alice 及其相关的边' },
    });
    expect(english([wrongKind.body, deleted.body, gone.body])).toEqual([
      { error: 'No such person' },
      { message: 'Deleted 周末爬山 and its related edges' },
      { error: 'No such event' },
    ]);
    expect(await pages.data('user-relation', 'graph')).toEqual({ spacing: 90, nodes: [], edges: [] });
  });
});

describe('关系图的疏密配置', () => {
  async function spacingWith(config: Record<string, unknown>) {
    const app = new App({ logger: silentLogger() });
    const pages = pageHost();
    running.push({ app, pages });
    await registerHubs(app);
    app.bind({ provide }).provide.use(webuiServer, pages.service);
    await app.plugins.register(memoryInMemory);
    await app.plugins.register(relationPlugin, { extractionEnabled: false, ...config });
    expect(pages.logs).toEqual([]);
    return (await pages.data<GraphSource>('user-relation', 'graph')).spacing;
  }

  it('graphSpacing 随数据源 graph 交给关系图页；不写取默认 120，越界的按默认', async () => {
    expect(await spacingWith({ graphSpacing: 200 })).toBe(200);
    expect(await spacingWith({})).toBe(120);
    expect(await spacingWith({ graphSpacing: 0 })).toBe(120);
  });
});

it('图上实体和事件的标签按码点截断，末尾扩展汉字保持完整', async () => {
  const { pages, service } = await boot();
  const name = `${'甲'.repeat(15)}𠮷`,
    title = `${'乙'.repeat(17)}𠮷`;
  await service.createEntity({ name: `${name}野`, entityKind: 'place', evidence: [] });
  await service.createEvent({ title: `${title}野`, sessionScope: 'global', evidence: [] });
  const graph = await pages.data<GraphSource>('user-relation', 'graph');
  expect(graph.nodes.map(node => node.label)).toEqual(expect.arrayContaining([`${name}…`, `${title}…`]));
});

it('原始数据页核对人物后切换记忆库，只删核对过的人物和边', async () => {
  const { host, pages, alice } = await boot();
  const other = await boot('乙库姓名');
  const mem = host.services.use.get(memory)!;
  const original = new RelationStore(fixedRef(mem), silentLogger());
  const get = mem.getMetadata.bind(mem);
  vi.spyOn(mem, 'getMetadata').mockImplementationOnce(async (...args) => {
    const result = await get(...args);
    host.provide.use(memory, other.host.services.use.get(memory)!, { priority: 100 });
    return result;
  });
  const reply = await pages.act('user-relation-raw', 'deletePerson', { rowKey: alice.id });
  expect(reply.status).toBe(200);
  expect(await original.loadAll()).toMatchObject({ persons: [], edges: [] });
  expect(await other.service.loadAll()).toMatchObject({
    persons: [{ displayName: '乙库姓名' }],
    edges: [expect.anything()],
  });
});

it('原始数据页核对后到达的同账号写入排在删除之后', async () => {
  const { host, pages, service, alice } = await boot();
  const mem = host.services.use.get(memory)!;
  const get = mem.getMetadata.bind(mem);
  const read = deferred(),
    release = deferred();
  vi.spyOn(mem, 'getMetadata').mockImplementationOnce(async (...args) => {
    const result = await get(...args);
    read.resolve();
    await release.promise;
    return result;
  });
  const removal = pages.act('user-relation-raw', 'deletePerson', { rowKey: alice.id });
  await read.promise;
  const added = service.observePerson('onebot', 'u1', '新称呼');
  release.resolve();
  expect((await removal).status).toBe(200);
  await added;
  expect(await service.loadAll()).toMatchObject({ persons: [{ displayName: '新称呼', mentionCount: 1 }], edges: [] });
});
