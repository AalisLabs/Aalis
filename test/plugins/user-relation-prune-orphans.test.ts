import { describe, expect, it } from 'vitest';
import type { UserIdentity } from '../../packages/api-authority/src/index.js';
import type { BoundCommands, CommandBuilder, CommandHandler } from '../../packages/api-commands/src/index.js';
import { registerRelationCommands } from '../../packages/plugin-user-relation/src/commands.js';
import userRelation from '../../packages/plugin-user-relation/src/index.js';
import type { EvictionConfig } from '../../packages/plugin-user-relation/src/utils.js';
import { validateConfig } from '../../packages/schema-config/src/index.js';
import type { TextRef } from '../../packages/schema-i18n/src/index.js';
import { renderIn } from '../fixtures/host-language.js';
import { ref } from '../fixtures/service-ref.js';
import {
  addEntityEntityEdge,
  addEventEntityEdge,
  addPersonEntityEdge,
  addPersonEventEdge,
  addPersonPersonEdge,
  createEntity,
  createEvent,
  ev,
  getEvent,
  makeService,
  observePerson,
} from '../fixtures/user-relation.js';

// ════════════════════════════════════════════════════════════
// pruneOrphans 一趟收敛：删完悬空边后，"被引用"的统计必须只看存活边。
// 用同一份未更新的 snap.edges 统计，会让「只被悬空边引用的节点」本轮逃过
// 孤儿判定，返回计数偏小，得再跑一次才收敛。
// ════════════════════════════════════════════════════════════

it('「淘汰回落目标」限 0.1 到 1，超出时这份配置不合法', () => {
  const codes = (evictTargetPct: number) =>
    validateConfig(userRelation.configSchema, { evictTargetPct }).map(issue => issue.code);
  expect([0.1, 1].flatMap(codes)).toEqual([]);
  expect([0.05, 1.5].map(codes)).toEqual([['min'], ['max']]);
});

describe('plugin-user-relation: pruneOrphans 收敛性', () => {
  it('只被悬空边引用的节点同一趟即被判为孤儿（不必再跑一次）', async () => {
    const { service } = await makeService();
    const orphanOnlyViaDangling = await createEvent(service, {
      title: '只被悬空边引用',
      sessionScope: 'global',
      evidence: [],
    });
    // 悬空边：起点 person 根本不存在（节点被绕过 cascade 删除后的残留形态）
    await addPersonEventEdge(service, {
      fromPersonId: 'onebot:ghost',
      toEventId: orphanOnlyViaDangling.id,
      role: 'participant',
      evidence: [ev()],
    });

    const first = await service.pruneOrphans();
    expect(first.deletedDanglingEdges, '悬空边应被删').toBe(1);
    expect(first.deletedEvents, '事件应在同一趟被判为孤儿').toBe(1);
    expect(await getEvent(service, orphanOnlyViaDangling.id)).toBeUndefined();

    const snap = await service.loadAll();
    expect(snap.events).toHaveLength(0);
    expect(snap.edges).toHaveLength(0);

    // 已收敛：第二趟无事可做
    const second = await service.pruneOrphans();
    expect(second).toMatchObject({ deletedDanglingEdges: 0, deletedEvents: 0, deletedPersons: 0, deletedEntities: 0 });
  });

  it('被存活边引用的节点不受影响（收紧不误伤）', async () => {
    const { service } = await makeService();
    await observePerson(service, 'onebot', 'u1');
    const kept = await createEvent(service, { title: '有真边', sessionScope: 'global', evidence: [] });
    await addPersonEventEdge(service, {
      fromPersonId: 'onebot:u1',
      toEventId: kept.id,
      role: 'participant',
      evidence: [ev()],
    });

    const r = await service.pruneOrphans();
    expect(r.deletedDanglingEdges).toBe(0);
    expect(r.deletedEvents).toBe(0);
    expect(r.deletedPersons).toBe(0);
    const snap = await service.loadAll();
    expect(snap.events).toHaveLength(1);
    expect(snap.edges).toHaveLength(1);
  });
});

// ════════════════════════════════════════════════════════════
// /relation orphans 与 cleanup orphans 与 pruneOrphans 同口径：6 种边都算引用。
// 指令侧曾自带一份只认 4 种边的判定，只挂 event-entity / entity-entity 边的节点
// 被列成孤儿，cleanup orphans 随即把它们连同边一起物理删除。
// ════════════════════════════════════════════════════════════

/** 捕获 /relation 指令的 action，按指令名直接调用，交回原样的回复 */
function captureCommands(): {
  commands: BoundCommands;
  run(name: string, ...args: string[]): Promise<string | TextRef | undefined>;
  /** 以这些人的一轮跑 */
  runAs(people: readonly UserIdentity[], name: string, ...args: string[]): Promise<string | TextRef | undefined>;
} {
  const handlers = new Map<string, CommandHandler>();
  const commands = {
    command(name: string): CommandBuilder {
      const builder: CommandBuilder = {
        option: () => builder,
        argument: () => builder,
        usage: () => builder,
        example: () => builder,
        action(handler) {
          handlers.set(name, handler);
          return builder;
        },
      };
      return builder;
    },
  } as unknown as BoundCommands;
  const runAs = async (people: readonly UserIdentity[], name: string, ...args: string[]) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`指令未注册：${name}`);
    // /relation 的指令只回话，不交回接着走
    return ((await handler(
      {
        session: { sessionId: 's', platform: 'test', people, raw: '' },
        options: {},
      },
      ...args,
    )) ?? undefined) as string | TextRef | undefined;
  };
  return { commands, runAs, run: (name, ...args) => runAs([], name, ...args) };
}

const NO_EVICTION: EvictionConfig = {
  maxPersons: 0,
  maxEvents: 0,
  maxEntities: 0,
  maxEdges: 0,
  pagerankDamping: 0.85,
  pagerankIterations: 20,
  pagerankEpsilon: 0.0001,
  evictHysteresisPct: 0.2,
  evictTargetPct: 0.8,
  weightDecayHalfLifeDays: 0,
  weightDecayFloor: 0.3,
  communityAlgorithm: 'louvain',
};

describe('plugin-user-relation: /relation orphans 与 pruneOrphans 同口径', () => {
  async function makeGraph(eviction = NO_EVICTION) {
    const { app, service } = await makeService();
    const cmd = captureCommands();
    registerRelationCommands(
      {
        commands: cmd.commands,
        gateway: ref(),
        llm: {} as never,
        logger: app.logger,
        // 孤立点的口径与取用规则无关：取全图
        authority: ref(),
        inRange: graph => graph,
      },
      service,
      {
        eviction,
        consolidateAutoLink: false,
        consolidateSkipLowScorePairs: false,
        consolidateLowScoreThreshold: 0,
      },
    );
    // 只挂 event-entity 边：事件与实体都不是孤儿
    const onlyEventEntity = await createEvent(service, {
      title: '只挂实体的事件',
      sessionScope: 'global',
      evidence: [],
    });
    const partOfTarget = await createEntity(service, { name: '被事件挂载的实体', entityKind: 'topic', evidence: [] });
    await addEventEntityEdge(service, {
      fromEventId: onlyEventEntity.id,
      toEntityId: partOfTarget.id,
      relationType: 'part-of',
      evidence: [ev()],
    });
    // 只挂 entity-entity 边：两端实体都不是孤儿
    const child = await createEntity(service, { name: '子实体', entityKind: 'topic', evidence: [] });
    const parent = await createEntity(service, { name: '父实体', entityKind: 'topic', evidence: [] });
    await addEntityEntityEdge(service, {
      fromEntityId: child.id,
      toEntityId: parent.id,
      relationType: 'part-of',
      evidence: [ev()],
    });
    // 真孤儿：没有任何边
    const orphan = await createEntity(service, { name: '真孤儿', entityKind: 'topic', evidence: [] });
    return { service, cmd, kept: [onlyEventEntity.id, partOfTarget.id, child.id, parent.id], orphan };
  }

  it('事件与实体、实体与实体的直连边从两端都能看全', async () => {
    const {
      service,
      cmd,
      kept: [event, entity, child, parent],
    } = await makeGraph();
    const show = (kind: string, id: string) => cmd.run('relation.show <kind:string> <id:text>', kind, id);
    for (const [kind, id] of [
      ['event', event],
      ['entity', entity],
    ])
      expect(await show(kind, id)).toContain(`[event-entity] ${event} → ${entity}`);
    for (const id of [child, parent])
      expect(await show('entity', id)).toContain(`[entity-entity] ${child} → ${parent}`);
    for (let i = 0; i < 30; i++) {
      const p = await observePerson(service, 'p', String(i));
      await addPersonEntityEdge(service, { fromPersonId: p.id, toEntityId: entity, role: 'visitor' });
    }
    expect(String(await show('entity', entity)).match(/ → /g)).toHaveLength(31);
  });

  it('查看人物时列出各条边的端点，角色边显示角色，人际边显示关系词', async () => {
    const { service, cmd, kept } = await makeGraph();
    const a = await observePerson(service, 'p', 'a');
    const b = await observePerson(service, 'p', 'b');
    await addPersonEventEdge(service, { fromPersonId: a.id, toEventId: kept[0], role: 'initiator' });
    await addPersonEntityEdge(service, { fromPersonId: a.id, toEntityId: kept[1], role: 'enthusiast' });
    await addPersonPersonEdge(service, { fromPersonId: a.id, toPersonId: b.id, relationType: 'mentor' });
    const result = await cmd.run('relation.show <kind:string> <id:text>', 'person', a.id);
    expect(result).toContain(`[person-event] p:a → ${kept[0]} (initiator)`);
    expect(result).toContain(`[person-entity] p:a → ${kept[1]} (enthusiast)`);
    expect(result).toContain('[person-person] p:a → p:b (mentor)');
  });

  it.each([0, 1])('压缩时实体上限为 %i，先删孤儿，配额启用时再按上限淘汰', async maxEntities => {
    const { service, cmd } = await makeGraph({ ...NO_EVICTION, maxEntities });
    await cmd.run('relation.compress');
    expect((await service.loadAll()).entities).toHaveLength(maxEntities ? 0 : 3);
  });

  it('relation.orphans 只列出不被任何边引用的节点', async () => {
    const { cmd, orphan } = await makeGraph();
    const reply = await cmd.run('relation.orphans');
    // 只列出真孤儿；被 event-entity / entity-entity 边引用的不在列；实体类型显示名按读者的语言（中文界面显示中文名）
    expect([renderIn(reply, 'en'), renderIn(reply, 'zh-CN')]).toEqual([
      `# Isolated nodes\n## Entities (1)\n- ${orphan.id}  [Topic] 真孤儿`,
      `# 孤立点\n## 实体 (1)\n- ${orphan.id}  [话题] 真孤儿`,
    ]);
  });

  it('relation.orphans：不列出未知种类的实体', async () => {
    const { service, cmd } = await makeGraph();
    const foreign = await createEntity(service, { name: '外来实体', entityKind: 'zz-kind' as never, evidence: [] });
    const reply = await cmd.run('relation.orphans');
    for (const language of ['en', 'zh-CN']) {
      expect(renderIn(reply, language), language).not.toContain(foreign.id);
    }
  });

  it('删除人物、事件、实体：不在图里或种类不对的回未找到、什么都不删，在的删掉并写明级联的边数', async () => {
    const { service, cmd, kept } = await makeGraph();
    const person = await observePerson(service, 'onebot', 'u1');
    await addPersonEventEdge(service, { fromPersonId: person.id, toEventId: kept[0], role: 'participant' });
    const before = await service.loadAll();
    const cleanup = async (kind: string, id: string) =>
      renderIn(await cmd.run(`relation.cleanup.${kind} <id:text>`, id), 'zh-CN');
    expect(await cleanup('person', 'onebot:404')).toBe('未找到 person：onebot:404');
    for (const [kind, id] of [
      ['event', 'zz-none'],
      ['entity', 'zz-none'],
      ['event', kept[1]],
      ['entity', kept[0]],
      ['event', person.id],
    ])
      expect(await cleanup(kind, id)).toBe(`未找到 ${kind}：${id}`);
    expect(await service.loadAll()).toEqual(before);
    // 同一个节点同时删两次：核对与删除在同一次写入里，后一次看得到前一次删完了
    expect(await Promise.all([cleanup('person', person.id), cleanup('person', person.id)])).toEqual([
      `已删除 person ${person.id}（级联 1 条边）`,
      `未找到 person：${person.id}`,
    ]);
    expect(await cleanup('event', kept[0])).toBe(`已删除 event ${kept[0]}（级联 1 条边）`);
    expect(await cleanup('entity', kept[3])).toBe(`已删除 entity ${kept[3]}（级联 1 条边）`);
  });

  it('forget-me 只删自己的人物节点；图里没有时回没有，连着来两次的后一次也是', async () => {
    const { service, cmd, kept } = await makeGraph();
    const [me, other] = [await observePerson(service, 'onebot', 'u1'), await observePerson(service, 'onebot', 'u2')];
    await addPersonEventEdge(service, { fromPersonId: me.id, toEventId: kept[0], role: 'participant' });
    const forget = async (userId: string) =>
      renderIn(await cmd.runAs([{ platform: 'onebot', userId }], 'relation.forget-me'), 'zh-CN');
    expect(await forget('404')).toBe('关系图中没有你的节点（onebot:404），无需清理。');
    const [first, second] = await Promise.all([forget('u1'), forget('u1')]);
    expect(first).toContain('已删除你的节点 onebot:u1（级联 1 条边）');
    expect(second).toBe('关系图中没有你的节点（onebot:u1），无需清理。');
    expect((await service.loadAll()).persons.map(p => p.id)).toEqual([other.id]);
  });

  it('relation.cleanup.orphans 只删真孤儿，不误删挂 event-entity / entity-entity 边的节点', async () => {
    const { service, cmd, kept, orphan } = await makeGraph();
    // 各项计数互不相同：孤立的人物 1、事件 2、实体 3（连同上面的真孤儿），悬空边 4（两端的节点都不存在）
    await observePerson(service, 'onebot', 'zz-lonely');
    for (const title of ['孤立事件甲', '孤立事件乙'])
      await createEvent(service, { title, sessionScope: 'global', evidence: [] });
    for (const name of ['孤立实体甲', '孤立实体乙']) {
      await createEntity(service, { name, entityKind: 'topic', evidence: [] });
    }
    for (const ghost of ['zz-ghost-1', 'zz-ghost-2', 'zz-ghost-3', 'zz-ghost-4']) {
      await addPersonEventEdge(service, {
        fromPersonId: `onebot:${ghost}`,
        toEventId: 'zz-ghost-event',
        role: 'participant',
        evidence: [ev()],
      });
    }
    const reply = await cmd.run('relation.cleanup.orphans');
    expect([renderIn(reply, 'en'), renderIn(reply, 'zh-CN')]).toEqual([
      'Isolated nodes cleaned up: 6 (people 1 / events 2 / entities 3), dangling edges: 4',
      '已清理 6 个孤立点（人物 1 / 事件 2 / 实体 3），悬空边 4 条',
    ]);
    const snap = await service.loadAll();
    const alive = new Set([...snap.events.map(e => e.id), ...snap.entities.map(e => e.id)]);
    for (const id of kept) expect(alive.has(id), `${id} 被误删`).toBe(true);
    expect(alive.has(orphan.id)).toBe(false);
    expect(snap.edges).toHaveLength(2);
  });
});
