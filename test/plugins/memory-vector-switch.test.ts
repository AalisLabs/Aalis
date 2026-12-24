import { afterEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../helpers/deferred.js';
import { createWorld, type Home, type Op, reply, ticks, type World, type WorldOptions } from './memory-vector-world.js';

// 换记忆后端的途中，和没有记忆后端、正在停用时，说话、回滚、清空、删会话各有什么结果。两家各有各的历史与进度，共用一个向量库。

const worlds: World[] = [];
const releases: (() => void)[] = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const w of worlds.splice(0)) await w.close();
  vi.restoreAllMocks();
});

const quiet = () => ticks(60);
const contents = (w: World) => w.disk.rows.map(({ metadata }) => metadata.content as string).sort();
/** 等一阵，看交回了没有 */
async function returned(work: Promise<unknown>) {
  let done = false;
  const mark = () => {
    done = true;
  };
  void work.then(mark, mark);
  await quiet();
  return done;
}

/** 写进此刻选中的那一家的历史，再发通知 */
async function say(w: World, sessionId: string, timestamp: number, content: string) {
  const message = reply(timestamp, content);
  await w.mems[w.selected].saveMessage(sessionId, message);
  await w.emit('message-archive:written', { sessionId, message });
}
async function rewrite(w: World, sessionId: string, timestamp: number, content: string) {
  await w.mems[w.selected].replaceMessageAt(sessionId, timestamp, content, {});
  await w.emit('memory:messages-rewritten', { sessionId, messages: [reply(timestamp, content)] });
}
async function rollback(w: World, sessionId: string, timestamp: number) {
  await w.mems[w.selected].deleteMessagesByTimestamps(sessionId, [timestamp]);
  await w.emit('memory:messages-deleted', { sessionId, timestamps: [timestamp] });
}
const clearVectors = (w: World, scope: 'all' | 'session') => w.clear(scope, 'A', ['vector']);
/** 与会话管理删会话一样：先报删了，再清它的历史与向量 */
async function deleteSession(w: World, sessionId: string) {
  const mem = w.mems[w.selected];
  await w.emit('session:deleted', sessionId);
  return w.clear('session', sessionId, undefined, () => mem.clearSession(sessionId));
}
const progressOf = async (w: World, home: Home) =>
  Object.fromEntries((await w.mems[home].listMetadata('memory-vector-progress')).map(({ key, data }) => [key, data]));

async function world(options?: WorldOptions) {
  const w = await createWorld(options);
  worlds.push(w);
  for (const id of ['A', 'B']) w.sessions.add(id);
  return w;
}
/** 卡住的一步：arm 之后，op 这一步（给了 home 时只那一家的，给了 about 时只说到它的）一直不返回，直到 release 或 fail */
function stuck(op: Op, home?: Home, about = '') {
  const gate = deferred();
  releases.push(gate.resolve);
  const step = {
    op,
    armed: false,
    hits: 0,
    release: gate.resolve,
    fail: () => gate.reject(new Error(`${op} 失败`)),
    hook(at: Op, detail: string, of?: Home) {
      if (!step.armed || at !== op || (home && of !== home) || !detail.startsWith(about)) return;
      step.hits++;
      return gate.promise;
    },
  };
  return step;
}
/** one 正换掉 A 里一条的旧向量，卡在 op 这一步 */
async function rewriting(op: Op, options?: WorldOptions) {
  const step = stuck(op);
  const w = await world({ store: 'immediate', ...options, hook: step.hook });
  await w.start();
  await say(w, 'A', 110, '旧文');
  await quiet();
  expect(contents(w)).toEqual(['旧文']);
  step.armed = true;
  await rewrite(w, 'A', 110, '新文');
  await quiet();
  expect(step.hits).toBe(1);
  return { w, step };
}
/** one 正换掉一条的旧向量（删旧的那一笔卡着），这时换到 two */
async function halfway(options?: WorldOptions) {
  const { w, step } = await rewriting('delete', options);
  w.select('two');
  return { w, deleting: step };
}

describe('原后端正在改向量库时换走', () => {
  it.each([
    ['删旧的', 'delete', ['旧文'], []],
    ['写新的', 'add', [], ['新文']],
    ['存盘', 'save', ['新文'], ['新文']],
  ] as const)('卡在%s：写进历史、改写、回滚、删会话当场交回，等那一笔落定再收再删', async (_, op, during, after) => {
    const { w, step } = await rewriting(op);
    w.select('two');
    expect(await returned(say(w, 'A', 210, '一'))).toBe(true);
    expect(await returned(say(w, 'A', 220, '二'))).toBe(true);
    expect(await returned(rewrite(w, 'A', 220, '二改'))).toBe(true);
    expect(await returned(rollback(w, 'A', 210))).toBe(true);
    expect(await returned(w.emit('session:deleted', 'B'))).toBe(true);
    expect(contents(w)).toEqual(during);
    step.release();
    await quiet();
    expect(contents(w)).toEqual(['二改', ...after].sort());
  });

  it.each(['list', 'embed'] as const)('卡在 %s，还没动向量库：换过去的当场接着收、清得掉，它醒来不再写', async op => {
    const { w, step } = await rewriting(op);
    step.armed = false;
    w.select('two');
    await say(w, 'A', 210, '一');
    await quiet();
    expect(contents(w)).toEqual(['一', '旧文']);
    expect(await clearVectors(w, 'session')).toBe(true);
    await say(w, 'A', 220, '二');
    step.release();
    await quiet();
    expect(contents(w)).toEqual(['二']);
  });

  it('提供它的插件重载：那一笔落定、进度存下才停完，重新登记的接着收', async () => {
    const { w, step } = await rewriting('delete');
    const reloading = w.reload('one');
    expect(await returned(reloading as Promise<unknown>)).toBe(false);
    expect(await progressOf(w, 'one')).toEqual({ A: { upTo: 110, add: [110] } });
    step.release();
    await reloading;
    await quiet();
    expect(contents(w)).toEqual(['新文']);
    expect(await progressOf(w, 'one')).toEqual({ A: { upTo: 110 } });
  });

  it.each(['session', 'all'] as const)('清空（%s）：等那一笔落定，叫清之前说的清掉，之后说的照收', async scope => {
    const { w, deleting } = await halfway();
    await say(w, 'A', 210, '清之前说的');
    const clearing = clearVectors(w, scope);
    expect(await returned(clearing)).toBe(false);
    await say(w, 'A', 220, '清之后说的一');
    await say(w, 'A', 230, '清之后说的二');
    deleting.release();
    expect(await clearing).toBe(true);
    await quiet();
    expect(contents(w)).toEqual(['清之后说的一', '清之后说的二']);
    await w.stop();
    await w.start();
    await quiet();
    expect(contents(w)).toEqual(['清之后说的一', '清之后说的二']);
  });

  it.each([
    ['停用', 'session'],
    ['停用', 'all'],
    ['停机', 'session'],
    ['停机', 'all'],
    ['换回去', 'session'],
    ['换回去', 'all'],
    ['两家都撤下', 'session'],
    ['两家都撤下', 'all'],
  ] as const)('清空还等着那一笔就%s（%s）：报没清成，清空之前说的之后照收', async (how, scope) => {
    const { w, deleting } = await halfway();
    await say(w, 'A', 210, '清之前说的');
    const clearing = clearVectors(w, scope);
    await quiet();
    const stopping = how === '停用' ? w.disable() : how === '停机' ? w.stop() : undefined;
    if (how === '换回去') w.select('one');
    if (how === '两家都撤下') for (const home of ['two', 'one'] as const) w.detach(home);
    // 不等那一笔落定就有结果
    expect(await returned(clearing)).toBe(true);
    expect(await clearing).toBe(false);
    expect(w.receipts).toEqual([expect.stringContaining(how === '停用' ? '正在停用' : '记忆后端换了或停了')]);
    deleting.release();
    await stopping;
    await quiet();
    if (how === '停用') await w.enable();
    if (how === '停机') await w.start();
    if (how === '换回去') w.select('two');
    if (how === '两家都撤下') for (const home of ['one', 'two'] as const) w.attach(home);
    await quiet();
    expect(contents(w)).toContain('清之前说的');
  });

  it('两家的历史里都有的一处：最后只有一份，是换过去那一家的正文', async () => {
    const deleting = stuck('delete');
    const w = await world({ store: 'immediate', hook: deleting.hook });
    await w.mems.two.saveMessage('A', reply(110, '二的正文'));
    await w.start();
    await say(w, 'A', 110, '旧文');
    await quiet();
    deleting.armed = true;
    await rewrite(w, 'A', 110, '新文');
    await quiet();
    w.select('two');
    await quiet();
    deleting.release();
    await quiet();
    expect(contents(w)).toEqual(['二的正文']);
  });

  it('连着换几次：那一笔落定之前谁也不动向量库，之后各照各的进度收', async () => {
    const { w, deleting } = await halfway();
    await say(w, 'A', 210, '二的');
    w.select('one');
    await say(w, 'A', 120, '一的');
    w.select('two');
    await say(w, 'A', 220, '二又说的');
    await quiet();
    expect(contents(w)).toEqual(['旧文']);
    expect(deleting.hits).toBe(1);
    deleting.release();
    await quiet();
    expect(contents(w)).toEqual(['二又说的', '二的']);
    w.select('one');
    await quiet();
    expect(contents(w)).toEqual(['一的', '二又说的', '二的', '新文']);
  });

  it('换的途中停用：等那一笔落定、进度存下才停完，再启动接着收', async () => {
    const { w, deleting } = await halfway();
    await say(w, 'A', 210, '二的');
    const stopping = w.stop();
    expect(await returned(stopping)).toBe(false);
    deleting.release();
    await stopping;
    expect(await progressOf(w, 'one')).toEqual({ A: { upTo: 110, add: [110] } });
    w.select('one');
    await w.start();
    await quiet();
    expect(contents(w)).toEqual(['新文']);
  });
});

describe('原后端一直不返回', () => {
  /** 让 one 的这一步卡住：怎样引出它 */
  const cases: [Op, (w: World) => unknown][] = [
    ['saveProgress', w => say(w, 'A', 120, '一又说的')],
    ['read', w => say(w, 'A', 120, '一又说的')],
    ['tail', w => void clearVectors(w, 'session')],
    ['sessions', w => void clearVectors(w, 'all')],
  ];
  it.each(cases)('卡在 %s：换走之后说话、回滚、清空、删会话都有结果', async (op, reach) => {
    const step = stuck(op, 'one');
    const w = await world({ hook: step.hook });
    await w.start();
    step.armed = true;
    void reach(w);
    await quiet();
    expect(step.hits).toBeGreaterThan(0);
    w.select('two');
    const theirs = () => contents(w).filter(content => content.startsWith('二'));
    await say(w, 'A', 210, '二：甲');
    await say(w, 'A', 220, '二：乙');
    await quiet();
    expect(theirs()).toEqual(['二：乙', '二：甲']);
    expect(await returned(rollback(w, 'A', 220))).toBe(true);
    await quiet();
    expect(theirs()).toEqual(['二：甲']);
    for (const [scope, content] of [['session', '二：丙'] as const, ['all', '二：丁'] as const]) {
      expect(await clearVectors(w, scope)).toBe(true);
      expect(contents(w)).toEqual([]);
      await say(w, 'A', Date.now(), content);
      await quiet();
      expect(contents(w)).toEqual([content]);
    }
    expect(await deleteSession(w, 'A')).toBe(true);
    await quiet();
    expect(contents(w)).toEqual([]);
  });

  it.each(['floor', 'listProgress'] as const)('启动时就卡在 %s：换走之后照常收、清得掉', async op => {
    const step = stuck(op, 'one');
    step.armed = true;
    const w = await world({ hook: step.hook });
    await w.start();
    w.select('two');
    await say(w, 'A', 210, '清掉的');
    await quiet();
    expect(contents(w)).toEqual(['清掉的']);
    expect(await clearVectors(w, 'all')).toBe(true);
    await say(w, 'A', 220, '照收的');
    await quiet();
    expect(contents(w)).toEqual(['照收的']);
  });

  it('存量模型标记读不回来：换走之后照常召回、清空', async () => {
    const w = await world();
    const read = w.mems.one.getMetadata.bind(w.mems.one);
    vi.spyOn(w.mems.one, 'getMetadata').mockImplementation((ns, key) =>
      key === 'legacy-model' ? new Promise(() => {}) : read(ns, key),
    );
    await w.start();
    await say(w, 'A', 110, '一说的');
    await quiet();
    void w.recall('A');
    await quiet();
    w.select('two');
    await say(w, 'A', 210, '二说的');
    await quiet();
    const recalled = w.recall('A');
    expect(await returned(recalled)).toBe(true);
    expect((await recalled).join()).toContain('二说的');
    expect(await returned(clearVectors(w, 'all'))).toBe(true);
    expect(contents(w)).toEqual([]);
  });

  it('存量模型标记读不回来时清全部：不等它，照样报清成', async () => {
    const w = await world();
    const read = w.mems.one.getMetadata.bind(w.mems.one);
    vi.spyOn(w.mems.one, 'getMetadata').mockImplementation((ns, key) =>
      key === 'legacy-model' ? new Promise(() => {}) : read(ns, key),
    );
    await w.start();
    await say(w, 'A', 110, '一');
    await quiet();
    void w.recall('A');
    await quiet();
    const clearing = clearVectors(w, 'all');
    expect(await returned(clearing)).toBe(true);
    expect(await clearing).toBe(true);
  });

  it('清全部报清成之后，存量模型标记没删掉就停用：只当没删成，不抛出来', async () => {
    const w = await world();
    const deleting = deferred();
    vi.spyOn(w.mems.one, 'deleteMetadata').mockImplementation(() => deleting.promise as never);
    await w.start();
    expect(await clearVectors(w, 'all')).toBe(true);
    await w.stop();
    deleting.reject(new Error('连接断了'));
    await quiet();
  });

  it.each(['session', 'all'] as const)('清空（%s）正等着它、这时换走：当场报没清成', async scope => {
    const step = stuck('tail', 'one');
    const w = await world({ hook: step.hook });
    await w.start();
    step.armed = true;
    const clearing = clearVectors(w, scope);
    expect(await returned(clearing)).toBe(false);
    w.select('two');
    expect(await returned(clearing)).toBe(true);
    expect(await clearing).toBe(false);
  });

  it.each(['session', 'all'] as const)('清空（%s）删完向量、正等着它记下，这时换走：当场报没清成', async scope => {
    const step = stuck('saveProgress', 'one');
    const w = await world({ hook: step.hook });
    await w.start();
    w.fails.embed = true;
    await say(w, 'A', 110, '没收成的');
    await quiet();
    w.fails.embed = false;
    step.armed = true;
    const clearing = clearVectors(w, scope);
    expect(await returned(clearing)).toBe(false);
    expect(w.counts.get('wipe')).toBe(1);
    w.select('two');
    expect(await returned(clearing)).toBe(true);
    expect(await clearing).toBe(false);
  });

  it('清空正在删向量时换走，删完之后它记不下：不等它，报没清成', async () => {
    const wiping = stuck('wipe');
    const saving = stuck('saveProgress', 'one');
    const w = await world({ hook: (...step) => wiping.hook(...step) ?? saving.hook(...step) });
    await w.start();
    w.fails.embed = true;
    await say(w, 'A', 110, '没收成的');
    await quiet();
    wiping.armed = saving.armed = true;
    const clearing = clearVectors(w, 'session');
    await quiet();
    w.select('two');
    wiping.release();
    expect(await returned(clearing)).toBe(true);
    expect(await clearing).toBe(false);
  });

  it.each([
    ['改写', '记下', 'saveProgress', (w: World) => rewrite(w, 'A', 110, '一改')],
    ['回滚', '读出进度', 'listProgress', (w: World) => rollback(w, 'A', 110)],
  ] as const)('%s正等着它%s、这时换走：当场交回', async (_, _what, op, act) => {
    const step = stuck(op, 'one');
    const w = await world({ hook: step.hook });
    await w.mem.saveMessage('A', reply(110, '一'));
    step.armed = op === 'listProgress';
    await w.start();
    await quiet();
    step.armed = true;
    const working = act(w);
    expect(await returned(working)).toBe(false);
    w.select('two');
    expect(await returned(working)).toBe(true);
  });

  it('换走时正从它的历史里读这一条，换回来时它又读得出：照常接着收', async () => {
    const step = stuck('read', 'one', 'A 109 1');
    const w = await world({ hook: step.hook });
    await w.start();
    step.armed = true;
    await say(w, 'A', 110, '一');
    await quiet();
    expect(step.hits).toBe(1);
    step.armed = false;
    w.select('two');
    w.select('one');
    await quiet();
    expect(contents(w)).toEqual(['一']);
  });

  it('它里面删掉的会话正要删向量时换走：不再删，换过去的同名会话说的留着', async () => {
    const adding = stuck('add', undefined, 'B@120');
    const w = await world({ hook: adding.hook });
    await w.start();
    await say(w, 'A', 110, '一的');
    await quiet();
    w.fails.wipe = true;
    expect(await deleteSession(w, 'A')).toBe(false);
    await quiet();
    w.fails.wipe = false;
    // 又有收录成功时再删，等着 B 里正写进库的一条
    adding.armed = true;
    await say(w, 'B', 120, '别处一');
    await quiet();
    await say(w, 'B', 130, '别处二');
    await quiet();
    const wiped = w.counts.get('wipe');
    w.select('two');
    await say(w, 'A', 210, '二的');
    adding.release();
    await quiet();
    expect(w.counts.get('wipe')).toBe(wiped);
    expect(contents(w)).toContain('二的');
  });

  it('从没用过的一家，途中写进它历史的，崩溃再启动照收', async () => {
    const step = stuck('saveProgress', 'one');
    const w = await world({ fresh: true, hook: step.hook });
    await w.start();
    step.armed = true;
    await say(w, 'A', 110, '一说的');
    await quiet();
    w.select('two');
    w.fails.embed = true;
    const now = Date.now();
    await say(w, 'A', now + 1, '途中一');
    await say(w, 'A', now + 2, '途中二');
    await quiet();
    w.crash();
    w.fails.embed = false;
    vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    await w.start();
    await quiet();
    expect(contents(w)).toContain('途中一');
    expect(contents(w)).toContain('途中二');
  });
});

describe('换走又换回来', () => {
  it('从没用过的一家，读着进度就换走、之后再换来：从第一次选中它起算', async () => {
    const floor = stuck('floor', 'two');
    const w = await world({ fresh: true, hook: floor.hook });
    await w.start();
    floor.armed = true;
    w.select('two');
    const now = Date.now();
    await say(w, 'A', now + 1, '第一次选中时说的');
    w.select('one');
    vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    w.select('two');
    await quiet();
    floor.release();
    await quiet();
    expect(contents(w)).toEqual(['第一次选中时说的']);
  });

  it('从没用过的一家，还没做完就换走、之后再换来：第一次选中它之后说的照收', async () => {
    const { w, deleting } = await halfway({ fresh: true });
    const now = Date.now();
    await say(w, 'A', now + 1, '第一次选中时说的');
    w.select('one');
    deleting.release();
    await quiet();
    vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    w.select('two');
    await quiet();
    expect(contents(w)).toContain('第一次选中时说的');
  });

  it.each([1, 2])('先前那一份还在存进度，来回换了 %i 趟：等它存下再读，先前听到的与新听到的都在', async times => {
    const saving = stuck('saveProgress', 'one');
    const w = await world({ hook: saving.hook });
    await w.start();
    await say(w, 'A', 110, '一');
    await say(w, 'A', 120, '二');
    await quiet();
    saving.armed = true;
    const rolledBack = rollback(w, 'A', 110);
    await quiet();
    for (let i = 0; i < times; i++) {
      w.select('two');
      w.select('one');
      await quiet();
    }
    const again = rewrite(w, 'A', 120, '二改');
    await quiet();
    saving.release();
    await Promise.all([rolledBack, again]);
    await quiet();
    expect(contents(w)).toEqual(['二改']);
    expect(await progressOf(w, 'one')).toEqual({ A: { upTo: 120 } });
  });

  it('换走时正看着历史、还没动手删的回滚：不再删，换回来再删', async () => {
    const page = stuck('page', 'one');
    const w = await world({ hook: page.hook });
    await w.start();
    await say(w, 'A', 110, '一');
    await say(w, 'A', 120, '二');
    await quiet();
    page.armed = true;
    void rollback(w, 'A', 110);
    await quiet();
    expect(page.hits).toBe(1);
    w.select('two');
    page.release();
    await quiet();
    expect(w.counts.get('delete')).toBeUndefined();
    expect(contents(w)).toEqual(['一', '二']);
    w.select('one');
    await quiet();
    expect(contents(w)).toEqual(['二']);
  });
});

it.each(['session', 'all'] as const)('没有记忆后端时清空（%s）：报没清成、向量不动，后端回来照旧收', async scope => {
  const w = await world();
  await w.start();
  await say(w, 'A', 110, '收过的');
  await quiet();
  w.fails.embed = true;
  await say(w, 'A', 120, '没收成的');
  await quiet();
  for (const home of ['one', 'two'] as const) await w.detach(home);
  expect(await clearVectors(w, scope)).toBe(false);
  expect(w.receipts).toEqual([expect.stringContaining('没有记忆后端')]);
  expect(contents(w)).toEqual(['收过的']);
  w.fails.embed = false;
  for (const home of ['one', 'two'] as const) await w.attach(home);
  await quiet();
  expect(contents(w)).toEqual(['收过的', '没收成的'].sort());
});

it('处理完的通知不在中止信号上留下监听', async () => {
  const w = await world();
  await w.start();
  await say(w, 'A', 110, '一');
  await quiet();
  const count = (name: 'addEventListener' | 'removeEventListener') => {
    const spy = vi.spyOn(EventTarget.prototype, name);
    return () => spy.mock.calls.filter(([type]) => type === 'abort').length;
  };
  const added = count('addEventListener');
  const removed = count('removeEventListener');
  for (let i = 0; i < 20; i++) await rollback(w, 'A', 200 + i);
  await quiet();
  expect(added()).toBeGreaterThan(0);
  expect(removed()).toBe(added());
});

describe('清空清到叫它的那一刻', () => {
  /** 历史里有一条比现在还晚的，向量记忆启动之前就有 */
  async function future(options?: WorldOptions) {
    const w = await world(options);
    await w.mem.saveMessage('A', reply(Date.now() + 60_000, '时钟调回来之前说的'));
    return w;
  }
  it.each([
    ['session', '进度还没读出来'],
    ['all', '进度还没读出来'],
    ['session', '启动时读不出进度'],
    ['all', '启动时读不出进度'],
    ['session', '会话表里没有它'],
    ['all', '会话表里没有它'],
  ] as const)('历史里有比现在还晚的，%s，%s：清掉的不回来', async (scope, when) => {
    const loading = stuck('listProgress');
    loading.armed = when === '进度还没读出来';
    const w = await future({ hook: loading.hook });
    if (when === '启动时读不出进度') w.fails.listProgress = true;
    if (when === '会话表里没有它') w.sessions.delete('A');
    await w.start();
    await quiet();
    w.fails.listProgress = false;
    const clearing = clearVectors(w, scope);
    await quiet();
    loading.release();
    expect(await clearing).toBe(true);
    await w.stop();
    w.sessions.add('A');
    await w.start();
    await quiet();
    expect(contents(w)).toEqual([]);
  });

  it.each(['session', 'all'] as const)('取历史末尾很慢（%s），这时说的：清完照收', async scope => {
    const tail = stuck('tail');
    const w = await world({ hook: tail.hook });
    await w.start();
    await say(w, 'A', 110, '清之前说的');
    await quiet();
    tail.armed = true;
    const clearing = clearVectors(w, scope);
    await quiet();
    await say(w, 'A', 120, '清之后说的');
    await quiet();
    tail.release();
    expect(await clearing).toBe(true);
    await quiet();
    expect(contents(w)).toEqual(['清之后说的']);
  });

  it('进度读出来之前听到、排在叫清之前的：一样清掉', async () => {
    const loading = stuck('listProgress');
    loading.armed = true;
    const w = await world({ hook: loading.hook });
    await w.start();
    await say(w, 'A', 110, '清之前说的');
    const clearing = clearVectors(w, 'session');
    await say(w, 'A', 120, '清之后说的');
    loading.release();
    expect(await clearing).toBe(true);
    await quiet();
    expect(contents(w)).toEqual(['清之后说的']);
  });

  it('先叫的一次清全部还在列会话，后叫的一次先清成：后一次清掉的不补回来', async () => {
    const listing = stuck('sessions');
    const w = await world({ hook: listing.hook });
    await w.start();
    listing.armed = true;
    const first = clearVectors(w, 'all');
    await quiet();
    await say(w, 'A', 110, '两次之间说的');
    await say(w, 'B', 110, '别的会话说的');
    expect(await clearVectors(w, 'session')).toBe(true);
    await say(w, 'A', 120, '两次之后说的');
    listing.release();
    expect(await first).toBe(true);
    await quiet();
    expect(contents(w)).toEqual(['两次之后说的', '别的会话说的'].sort());
  });

  it('途中说的一句比历史里清掉的早，还没收成就崩溃：再启动只收这一句', async () => {
    const loading = stuck('listProgress');
    loading.armed = true;
    const w = await future({ hook: loading.hook });
    await w.start();
    const clearing = clearVectors(w, 'session');
    await say(w, 'A', 110, '原位另记的');
    w.fails.embed = true;
    loading.release();
    expect(await clearing).toBe(true);
    await quiet();
    w.crash();
    w.fails.embed = false;
    await w.start();
    await quiet();
    expect(contents(w)).toEqual(['原位另记的']);
  });

  it('同上，它与清掉的在清空途中一起从历史里读到，正算向量时崩溃', async () => {
    const reading = stuck('read');
    const tail = stuck('tail');
    const embedding = stuck('embed');
    reading.armed = tail.armed = embedding.armed = true;
    const w = await future({
      hook: (...step) => [reading, tail, embedding].find(({ op }) => op === step[0])?.hook(...step),
    });
    await w.start();
    const clearing = clearVectors(w, 'session');
    await say(w, 'A', 110, '原位另记的');
    reading.release();
    await quiet();
    tail.release();
    expect(await clearing).toBe(true);
    await quiet();
    expect(embedding.hits).toBe(1);
    w.crash();
    embedding.armed = false;
    await w.start();
    await quiet();
    expect(contents(w)).toEqual(['原位另记的']);
  });

  it('先叫的一次清全部已取过这个会话的末尾，后叫的一次先清成：先叫的做完，之间说的不收回来，之后说的照收', async () => {
    const tail = stuck('tail', undefined, 'B');
    const wiping = stuck('wipe', undefined, '{"');
    const w = await world({ hook: (...step) => tail.hook(...step) ?? wiping.hook(...step) });
    await w.start();
    await say(w, 'A', 110, '两次之前说的');
    await say(w, 'B', 110, '别的会话说的');
    await quiet();
    tail.armed = wiping.armed = true;
    const first = clearVectors(w, 'all');
    await quiet();
    await say(w, 'A', 120, '两次之间说的');
    const second = clearVectors(w, 'session');
    await quiet();
    await say(w, 'A', 130, '两次之后说的');
    wiping.release();
    expect(await second).toBe(true);
    tail.release();
    expect(await first).toBe(true);
    await quiet();
    expect(contents(w)).toEqual(['两次之后说的']);
  });

  it('途中来的一句带着附件：照旧等定稿，只算一次向量', async () => {
    const tail = stuck('tail');
    const w = await world({ hook: tail.hook });
    await w.start();
    await quiet();
    tail.armed = true;
    const clearing = clearVectors(w, 'session');
    await quiet();
    const message = { role: 'user', content: '看图', timestamp: 120 } as const;
    await w.mem.saveMessage('A', message);
    await w.emit('message-archive:written', { sessionId: 'A', message });
    tail.release();
    expect(await clearing).toBe(true);
    await quiet();
    expect(contents(w)).toEqual([]);
    const incoming = { sessionId: 'A', platform: 'webui', content: '看图' };
    await w.emit('inbound:message:archived', { sessionId: 'A', incoming, archivedMessage: message });
    await quiet();
    expect(contents(w)).toEqual(['看图']);
    expect(w.counts.get('embed')).toBe(1);
  });

  it('回滚正看着历史，这时清空、又撤销了回滚：放回来的不删', async () => {
    const page = stuck('page', undefined, 'A 109');
    const w = await world({ hook: page.hook });
    await w.start();
    await say(w, 'A', 110, '一');
    await quiet();
    page.armed = true;
    void rollback(w, 'A', 110);
    await quiet();
    expect(page.hits).toBe(1);
    page.armed = false;
    expect(await clearVectors(w, 'session')).toBe(true);
    await w.mem.saveMessage('A', reply(110, '一'));
    await w.emit('memory:messages-inserted', { sessionId: 'A', timestamps: [110] });
    await quiet();
    expect(contents(w)).toEqual(['一']);
    page.release();
    await quiet();
    expect(contents(w)).toEqual(['一']);
  });

  it('正记着清到了哪里时停用：等它有了结果再报', async () => {
    const saving = stuck('saveProgress');
    const w = await world({ hook: saving.hook });
    await w.start();
    w.fails.embed = true;
    await say(w, 'A', 110, '没收成的');
    await quiet();
    saving.armed = true;
    const clearing = clearVectors(w, 'session');
    await quiet();
    expect(saving.hits).toBe(1);
    void w.disable();
    expect(await returned(clearing)).toBe(false);
    saving.fail();
    expect(await clearing).toBe(false);
  });

  it('删掉的会话正要删向量时清空它：清成之后不再从头收回来', async () => {
    const adding = stuck('add', undefined, 'B@120');
    const w = await world({ latency: 3, random: () => 0.9, hook: adding.hook });
    await w.start();
    await say(w, 'A', 110, '一');
    await quiet();
    w.fails.wipe = true;
    expect(await deleteSession(w, 'A')).toBe(false);
    await quiet();
    w.fails.wipe = false;
    await w.mem.saveMessage('A', reply(210, '同名会话说的'));
    adding.armed = true;
    await say(w, 'B', 120, '别处一');
    await quiet();
    await say(w, 'B', 130, '别处二');
    await quiet();
    const clearing = clearVectors(w, 'session');
    await quiet();
    adding.release();
    expect(await clearing).toBe(true);
    await quiet();
    await quiet();
    expect(contents(w)).toEqual(['别处一', '别处二']);
  });

  it('删掉的会话还没清干净、又建起同名的，这时清全部向量：途中说的照收', async () => {
    const wiping = stuck('wipe');
    const w = await world({ hook: wiping.hook });
    await w.start();
    await say(w, 'A', 110, '删掉的');
    await quiet();
    w.fails.wipe = true;
    expect(await deleteSession(w, 'A')).toBe(false);
    await quiet();
    w.fails.wipe = false;
    await say(w, 'A', 210, '清之前说的');
    wiping.armed = true;
    const clearing = clearVectors(w, 'all');
    await quiet();
    await say(w, 'A', 220, '清之后说的');
    wiping.release();
    expect(await clearing).toBe(true);
    await quiet();
    expect(contents(w)).toEqual(['清之后说的']);
  });

  it('删会话正记着要删、这时清空：清成之后不再从头收回来', async () => {
    const saving = stuck('saveProgress');
    const w = await world({ hook: saving.hook });
    await w.start();
    await say(w, 'A', 110, '一');
    await quiet();
    w.fails.wipe = true;
    await deleteSession(w, 'A');
    w.fails.wipe = false;
    await w.mem.saveMessage('A', reply(210, '同名会话说的'));
    // 又有收录成功时再删，先记下
    saving.armed = true;
    void say(w, 'B', 110, '别处说的');
    await quiet();
    const clearing = clearVectors(w, 'all');
    await quiet();
    saving.release();
    expect(await clearing).toBe(true);
    await quiet();
    await w.stop();
    await w.start();
    await quiet();
    expect(contents(w)).toEqual([]);
  });
});
