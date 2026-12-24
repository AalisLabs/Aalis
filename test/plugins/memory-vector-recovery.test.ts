import { afterEach, describe, expect, it } from 'vitest';
import { deferred } from '../helpers/deferred.js';
import { pending } from '../helpers/vector-progress.js';
import { arrived, createWorld, reply, ticks, type World, type WorldOptions } from './memory-vector-world.js';

// 收录做到一半时停下、崩溃、失败，或这时会话被清空、回滚、删掉，之后召回得到什么。每一步操作都当场做完，只有用例闸住的那一步会等。

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

/** 会话 A 列在会话管理里，向量记忆已启动 */
async function started(options?: WorldOptions, ...others: string[]) {
  const w = await prepared(options, ...others);
  await w.start();
  return w;
}
async function prepared(options?: WorldOptions, ...others: string[]) {
  const w = await createWorld(options);
  worlds.push(w);
  for (const id of ['A', ...others]) w.sessions.add(id);
  return w;
}
/** 等排着的都做完 */
const quiet = () => ticks(60);
/** 盘上有哪些 */
const contents = (w: World) => w.disk.rows.map(({ metadata }) => metadata.content as string).sort();
async function restart(w: World) {
  await w.stop();
  await w.start();
  await quiet();
}

async function say(w: World, sessionId: string, timestamp: number, content: string) {
  const message = reply(timestamp, content);
  await w.mem.saveMessage(sessionId, message);
  await w.emit('message-archive:written', { sessionId, message });
}
/** 真人的一句写进了历史，定稿通知还没到 */
async function hear(w: World, timestamp: number, message = arrived(timestamp, '占位')) {
  await w.mem.saveMessage('A', message);
  await w.emit('message-archive:written', { sessionId: 'A', message });
}
async function finalize(w: World, timestamp: number, content: string) {
  await w.mem.replaceMessageAt('A', timestamp, content, {});
  await w.emit('inbound:message:archived', {
    sessionId: 'A',
    incoming: { sessionId: 'A', platform: 'webui', content },
    archivedMessage: { role: 'user', content, timestamp },
  });
}
/** 历史清掉之后判定才放行：在它到的位置另记，再定稿 */
async function recordAgain(w: World, timestamp: number, content: string) {
  await hear(w, timestamp, { role: 'user', content, timestamp });
  await finalize(w, timestamp, content);
}
async function rewrite(w: World, timestamp: number, content: string) {
  await w.mem.replaceMessageAt('A', timestamp, content, {});
  await w.emit('memory:messages-rewritten', { sessionId: 'A', messages: [reply(timestamp, content)] });
}
/** 不等它处理完 */
async function rollback(w: World, timestamp: number) {
  await w.mem.deleteMessagesByTimestamps('A', [timestamp]);
  void w.emit('memory:messages-deleted', { sessionId: 'A', timestamps: [timestamp] });
}
async function undo(w: World, timestamp: number, content: string) {
  await w.mem.saveMessage('A', reply(timestamp, content));
  await w.emit('memory:messages-inserted', { sessionId: 'A', timestamps: [timestamp] });
}
const clearVectors = (w: World, scope: 'all' | 'session' = 'session') => w.clear(scope, 'A', ['vector']);
const clearHistory = (w: World) => w.clear('session', 'A', ['context'], () => w.mem.clearSession('A'));
const clearBoth = (w: World) => w.clear('session', 'A', undefined, () => w.mem.clearSession('A'));
/** 与会话管理删会话一样：先报删了，再清它的历史与向量 */
async function deleteSession(w: World) {
  await w.emit('session:deleted', 'A');
  return clearBoth(w);
}
/** 删会话，向量没删成 */
async function deleteInVain(w: World) {
  w.fails.wipe = true;
  expect(await deleteSession(w)).toBe(false);
  w.fails.wipe = false;
}

describe('停下、崩溃与再启动', () => {
  it.each([
    ['immediate', '还没删旧的'],
    ['flat', '还没删旧的'],
    ['immediate', '刚删了旧的'],
    ['flat', '刚删了旧的'],
  ] as const)('改写做到一半崩溃（向量库 %s，%s）：再启动换成改写后的', async (store, when) => {
    const reached = deferred();
    let armed = false;
    let deleting = false;
    const w = await started({
      store,
      hook(op) {
        if (!armed) return;
        deleting ||= op === 'delete';
        if (!deleting || (op === 'delete' && when === '刚删了旧的')) return;
        armed = false;
        reached.resolve();
        return new Promise(() => {});
      },
    });
    await say(w, 'A', 110, '[图片]');
    await quiet();
    armed = true;
    void rewrite(w, 110, '[图片：一只猫]');
    await reached.promise;
    // 整份存盘的：别的会话这时收成一句，把已经删掉的样子一起存下
    await say(w, 'B', 120, '别处说的');
    await quiet();
    w.crash();
    await w.start();
    await quiet();
    expect(contents(w)).toEqual(['[图片：一只猫]', '别处说的']);
    expect(await pending(w.mem)).toEqual([]);
  });

  it('正写进库的一条，还没存完就被回滚，这时崩溃：再启动删掉', async () => {
    const saving = deferred();
    let armed = true;
    const w = await started({
      store: 'immediate',
      hook: op => (op === 'save' && armed ? saving.promise : undefined),
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    expect(contents(w)).toEqual(['甲']);
    await rollback(w, 110);
    await quiet();
    w.crash();
    armed = false;
    await w.start();
    await quiet();
    expect(contents(w)).toEqual([]);
  });

  it('图还没识别完、后一轮已经答完，向量记忆重载途中识别完了：再启动按带描述的收', async () => {
    const w = await started();
    await hear(w, 110, { role: 'user', content: '[图片]', timestamp: 110 });
    await say(w, 'A', 120, '后一轮的回答');
    await quiet();
    await w.stop();
    await finalize(w, 110, '[图片：一只猫]');
    await w.start();
    await quiet();
    expect(contents(w)).toEqual(['[图片：一只猫]', '后一轮的回答']);
  });

  it('停下时还排着、之后再没人交给她的一句：再启动按记下的样子收，定稿通知万一还来就照定稿的换', async () => {
    const w = await started();
    await hear(w, 110);
    await quiet();
    expect(contents(w)).toEqual([]);
    await restart(w);
    expect(contents(w)).toEqual(['占位']);
    expect(await pending(w.mem)).toEqual([]);
    await finalize(w, 110, '定稿的');
    await quiet();
    expect(contents(w)).toEqual(['定稿的']);
    expect(await pending(w.mem)).toEqual([]);
  });

  it('向量记忆停着时记下、还没定稿的一句：启动时照样收', async () => {
    const w = await prepared();
    await hear(w, 110);
    await w.start();
    await quiet();
    expect(contents(w)).toEqual(['占位']);
  });

  it('启动之后才记下的一句，顺读先读到、写入通知才到：等定稿', async () => {
    const w = await started();
    const now = Date.now() + 1;
    const message = arrived(now, '占位');
    await w.mem.saveMessage('A', message);
    await say(w, 'A', now + 1, '后一句');
    await quiet();
    expect(contents(w)).toEqual(['后一句']);
    await w.emit('message-archive:written', { sessionId: 'A', message });
    await finalize(w, now, '定稿的');
    await quiet();
    expect(contents(w)).toEqual(['后一句', '定稿的']);
  });

  it('进度一直读不出时听到的回滚与改写，读出来之后照做', async () => {
    const w = await started();
    await say(w, 'A', 110, '甲');
    await say(w, 'A', 120, '乙');
    await quiet();
    await w.stop();
    w.fails.listProgress = true;
    await w.start();
    await rollback(w, 110);
    await rewrite(w, 120, '乙改');
    await quiet();
    expect(contents(w)).toEqual(['乙', '甲']);
    w.fails.listProgress = false;
    await say(w, 'A', 130, '丙');
    await quiet();
    expect(contents(w)).toEqual(['丙', '乙改']);
  });

  it('一个会话的历史一时读不出：别处又收成一条时再读一次', async () => {
    let down = true;
    let reads = 0;
    const w = await started({
      hook(op, detail) {
        if (op !== 'read' || !detail.startsWith('A ') || !down) return;
        reads++;
        throw new Error('读不出');
      },
    });
    await quiet();
    await say(w, 'A', 110, '甲');
    await quiet();
    expect(reads).toBe(2);
    await say(w, 'B', 120, '乙');
    await say(w, 'B', 130, '丙');
    await quiet();
    expect(reads).toBe(3);
    await say(w, 'A', 140, '丁');
    await quiet();
    expect(reads).toBe(4);
    down = false;
    await say(w, 'A', 150, '戊');
    await quiet();
    down = true;
    await say(w, 'A', 160, '己');
    await quiet();
    down = false;
    await say(w, 'B', 170, '庚');
    await quiet();
    expect(contents(w)).toEqual(['丁', '丙', '乙', '己', '庚', '戊', '甲'].sort());
  });

  /** 启动时读收录进度一直不返回，release 之后才返回 */
  async function slow() {
    const gate = deferred();
    const w = await started({ hook: op => (op === 'listProgress' ? gate.promise : undefined) });
    return { w, release: () => gate.resolve() };
  }

  it.each<[string, (w: World) => Promise<unknown>, string[]]>([
    [
      '回滚',
      async w => {
        await w.mem.deleteMessagesByTimestamps('A', [120]);
        await w.emit('memory:messages-deleted', { sessionId: 'A', timestamps: [120] });
      },
      ['定稿的'],
    ],
    ['按原来的时间写进历史', w => undo(w, 115, '放回的'), ['定稿的', '放回的', '甲改']],
    ['删会话', w => w.emit('session:deleted', 'A'), []],
  ])('启动时读进度很慢：写进历史、定稿与改写的通知当场交回；%s的等记下了才交回', async (_, durable, left) => {
    const { w, release } = await slow();
    let step = '';
    void (async () => {
      await hear(w, 110);
      await finalize(w, 110, '定稿的');
      await say(w, 'A', 120, '甲');
      await rewrite(w, 120, '甲改');
      step = '说完了';
      await durable(w);
      step = '记下了';
    })();
    await quiet();
    expect(step).toBe('说完了');
    release();
    await quiet();
    expect(step).toBe('记下了');
    expect(contents(w)).toEqual(left);
  });

  it('启动时读进度很慢，回滚之后在原位另记、还没定稿：照听到的先后做，等定稿', async () => {
    const { w, release } = await slow();
    await w.mem.saveMessage('A', arrived(110, '占位'));
    await rollback(w, 110);
    await hear(w, 110);
    release();
    await quiet();
    expect(contents(w)).toEqual([]);
    await finalize(w, 110, '定稿的');
    await quiet();
    expect(contents(w)).toEqual(['定稿的']);
  });

  it.each([
    ['它自己又说了话', '乙'],
    ['别处又收成一条', undefined],
  ])('正读着一个会话的历史时%s，这一次没读成：再读一次', async (_, more) => {
    const reading = deferred();
    let reads = 0;
    const w = await started({
      async hook(op, detail) {
        if (op !== 'read' || !detail.startsWith('A ')) return;
        reads++;
        // 启动那次与说了「甲」之后那次都没读成
        if (reads === 2) await reading.promise;
        if (reads <= 2) throw new Error('读不出');
      },
    });
    await quiet();
    await say(w, 'A', 110, '甲');
    if (more) await say(w, 'A', 120, more);
    else await say(w, 'B', 120, '别处说的');
    await quiet();
    reading.resolve();
    await quiet();
    expect(contents(w)).toEqual(['甲', more ?? '别处说的'].sort());
  });

  it('进度其实写成了、却报了错，随后清空：清掉的再启动也不回来', async () => {
    let lost = false;
    const w = await started({
      async hook(op, detail) {
        if (op !== 'saveProgress' || !lost) return;
        const at = detail.indexOf(' ');
        await w.mem.saveMetadata('memory-vector-progress', detail.slice(0, at), JSON.parse(detail.slice(at + 1)));
        throw new Error('写完之后断开');
      },
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    lost = true;
    await rewrite(w, 110, '甲改');
    await quiet();
    lost = false;
    expect(await clearVectors(w)).toBe(true);
    await restart(w);
    expect(contents(w)).toEqual([]);
  });

  it('首次启用之前收到、启用之后才记进历史的一句照收', async () => {
    const w = await started({ floor: 1000 });
    await say(w, 'A', 900, '收到得早');
    await say(w, 'A', 1100, '之后');
    await quiet();
    expect(contents(w)).toEqual(['之后', '收到得早']);
  });

  it('清空途中听到回滚、这时停下：停下之后不再动向量库，下次启动删', async () => {
    const tail = deferred();
    const w = await started({ store: 'immediate', hook: op => (op === 'tail' ? tail.promise : undefined) });
    await say(w, 'A', 110, '甲');
    await quiet();
    void clearVectors(w);
    await quiet();
    await rollback(w, 110);
    await quiet();
    const stopping = w.stop();
    await quiet();
    tail.resolve();
    await stopping;
    await quiet();
    expect(contents(w)).toEqual(['甲']);
    await w.start();
    await quiet();
    expect(contents(w)).toEqual([]);
  });
});

describe('清空向量', () => {
  it('连着清两次，先开始的没清成、后开始的报了成功：清掉的不收回来', async () => {
    const tail = deferred();
    let tails = 0;
    const w = await started({
      hook: op =>
        op === 'tail' && ++tails === 1 ? tail.promise.then(() => Promise.reject(new Error('忙'))) : undefined,
    });
    w.fails.embed = true;
    await say(w, 'A', 110, '清掉的');
    await quiet();
    w.fails.embed = false;
    const first = clearVectors(w);
    await quiet();
    expect(await clearVectors(w)).toBe(true);
    tail.resolve();
    expect(await first).toBe(false);
    await say(w, 'B', 120, '别处说的');
    await quiet();
    expect(contents(w)).toEqual(['别处说的']);
  });

  it('连着清两次，先开始的后做完：后一次清掉的再启动也不回来', async () => {
    const first = deferred();
    let tails = 0;
    const w = await started({
      store: 'immediate',
      hook: op => (op === 'tail' && ++tails === 1 ? first.promise : undefined),
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    const one = clearVectors(w);
    await quiet();
    await say(w, 'A', 120, '乙');
    const two = clearVectors(w);
    await quiet();
    first.resolve();
    expect([await one, await two]).toEqual([true, true]);
    await quiet();
    expect(contents(w)).toEqual([]);
    await restart(w);
    expect(contents(w)).toEqual([]);
  });

  it('清空全部还没做完，其中一个会话删了、又建起同名的，再清一次：先开始的后做完，清掉的再启动也不回来', async () => {
    const first = deferred();
    let listings = 0;
    const w = await started({
      store: 'immediate',
      hook: op => (op === 'sessions' && ++listings === 1 ? first.promise : undefined),
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    const one = clearVectors(w, 'all');
    await quiet();
    await deleteSession(w);
    await say(w, 'A', 200, '同名会话说的');
    await quiet();
    const two = clearVectors(w, 'all');
    await quiet();
    first.resolve();
    expect([await one, await two]).toEqual([true, true]);
    await quiet();
    await restart(w);
    expect(contents(w)).toEqual([]);
  });

  it('途中写进历史的：清完照收', async () => {
    const wiping = deferred();
    const w = await started({ store: 'immediate', hook: op => (op === 'wipe' ? wiping.promise : undefined) });
    await say(w, 'A', 110, '清掉的');
    await quiet();
    const clearing = clearVectors(w);
    await quiet();
    await say(w, 'A', 120, '途中说的');
    await quiet();
    wiping.resolve();
    expect(await clearing).toBe(true);
    await quiet();
    expect(contents(w)).toEqual(['途中说的']);
  });

  it.each([
    'session',
    'all',
  ] as const)('进度还没读出来时清（%s），途中说的、途中到清完才定稿的：清完照收', async scope => {
    const progress = deferred();
    const w = await prepared({ hook: op => (op === 'listProgress' ? progress.promise : undefined) });
    await w.mem.saveMessage('A', reply(110, '清掉的'));
    await w.start();
    await quiet();
    const clearing = clearVectors(w, scope);
    await quiet();
    const now = Date.now() + 1000;
    await say(w, 'A', now, '途中说的');
    await hear(w, now + 1);
    progress.resolve();
    expect(await clearing).toBe(true);
    await finalize(w, now + 1, '定稿的');
    await restart(w);
    expect(contents(w)).toEqual(['定稿的', '途中说的'].sort());
  });

  it('清全部时正在列会话，这时新开的会话里说的：清完照收，它更早的清掉', async () => {
    const listing = deferred();
    const w = await started({ hook: op => (op === 'sessions' ? listing.promise : undefined) });
    await w.mem.saveMessage('B', reply(110, '更早的'));
    const clearing = clearVectors(w, 'all');
    await quiet();
    await say(w, 'B', Date.now() + 1000, '途中说的');
    await quiet();
    listing.resolve();
    expect(await clearing).toBe(true);
    await quiet();
    expect(contents(w)).toEqual(['途中说的']);
  });

  it('认识的会话里有一条比现在还晚、还没收成的：清空也清得掉', async () => {
    const w = await started();
    w.fails.embed = true;
    await say(w, 'A', Date.now() + 60_000, '时钟调回来之前说的');
    await quiet();
    expect(await clearVectors(w, 'all')).toBe(true);
    w.fails.embed = false;
    await restart(w);
    await quiet();
    expect(contents(w)).toEqual([]);
  });

  it('清全部时才列到的会话，刚刚说的一条也清掉', async () => {
    const w = await started();
    w.sessions.add('B');
    await w.mem.saveMessage('B', reply(Date.now(), '刚说的'));
    expect(await clearVectors(w, 'all')).toBe(true);
    await restart(w);
    await quiet();
    expect(contents(w)).toEqual([]);
  });

  it('途中回滚了一条、清空没清成：放开之后当场删掉', async () => {
    const tail = deferred();
    const w = await started({
      hook: op => (op === 'tail' ? tail.promise.then(() => Promise.reject(new Error('读不出末尾'))) : undefined),
    });
    await say(w, 'A', 110, '甲');
    await say(w, 'A', 120, '乙');
    await quiet();
    const clearing = clearVectors(w);
    await quiet();
    await rollback(w, 110);
    await quiet();
    expect(contents(w)).toEqual(['乙', '甲']);
    tail.resolve();
    expect(await clearing).toBe(false);
    await quiet();
    expect(contents(w)).toEqual(['乙']);
  });

  it('途中回滚了一条，清完又撤销：晚到的删除不带走放回来的', async () => {
    const wiping = deferred();
    const deleting = deferred();
    const w = await started({
      store: 'immediate',
      hook: op => (op === 'wipe' ? wiping.promise : op === 'delete' ? deleting.promise : undefined),
    });
    await say(w, 'A', 110, '甲');
    await say(w, 'A', 120, '乙');
    await quiet();
    const clearing = clearVectors(w);
    await quiet();
    await rollback(w, 110);
    await quiet();
    wiping.resolve();
    expect(await clearing).toBe(true);
    await undo(w, 110, '甲');
    await quiet();
    deleting.resolve();
    await quiet();
    expect(contents(w)).toEqual(['甲']);
  });

  it('清掉的一句随后改写：不收回来；之后写进历史的照收', async () => {
    const w = await started();
    await say(w, 'A', 110, '一');
    await quiet();
    expect(await clearVectors(w)).toBe(true);
    await rewrite(w, 110, '一改');
    await say(w, 'A', 120, '二');
    await quiet();
    expect(contents(w)).toEqual(['二']);
    expect(await pending(w.mem)).toEqual([]);
  });

  it('改写正记下「这一处要有一份」时清空：清成之后那一次不再往下写', async () => {
    const saving = deferred();
    let armed = false;
    const w = await started({
      store: 'immediate',
      hook: (op, detail) =>
        armed && op === 'saveProgress' && detail.includes('"add":[110]') ? saving.promise : undefined,
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    armed = true;
    void rewrite(w, 110, '甲改');
    await quiet();
    const clearing = clearVectors(w);
    await quiet();
    armed = false;
    saving.resolve();
    expect(await clearing).toBe(true);
    await quiet();
    expect(contents(w)).toEqual([]);
  });

  it('首次启用之前收到的一句写进了历史、还没定稿，进度还没存下、这个会话的历史先读完了：定稿之后照收', async () => {
    const reading = deferred();
    const saving = deferred();
    const w = await started({
      floor: 1000,
      hook(op) {
        if (op === 'read') return reading.promise;
        if (op === 'saveProgress') return saving.promise;
      },
    });
    void hear(w, 900);
    await quiet();
    reading.resolve();
    await quiet();
    void finalize(w, 900, '定稿的');
    await quiet();
    saving.resolve();
    await quiet();
    expect(contents(w)).toEqual(['定稿的']);
  });

  it('只有一条不收的记录，第一笔进度还在写、历史先读完了，这时来了一句更早的：进度里留得住它', async () => {
    const reading = deferred();
    const saving = deferred();
    let first = true;
    const w = await started({
      hook(op, detail) {
        if (op === 'read' && detail === 'A 110 500') return reading.promise;
        if (op !== 'saveProgress' || !first) return;
        first = false;
        return saving.promise;
      },
    });
    const message = { role: 'system' as const, content: '', timestamp: 110 };
    await w.mem.saveMessage('A', message);
    await w.emit('message-archive:written', { sessionId: 'A', message });
    await quiet();
    reading.resolve();
    await quiet();
    void hear(w, 105);
    await quiet();
    saving.resolve();
    await quiet();
    w.crash();
    await w.mem.replaceMessageAt('A', 105, '定稿的', {});
    await w.start();
    await quiet();
    expect(contents(w)).toEqual(['定稿的']);
  });

  it('没清成时重新排上的一条正做着，放掉过的那一次才结束，随后回滚：不留孤儿', async () => {
    const stale = deferred();
    const computing = deferred();
    let reads = 0;
    const w = await started({
      hook(op, detail) {
        if (op === 'read' && detail === 'A 109 1' && ++reads === 1) return stale.promise;
        if (op === 'embed') return computing.promise;
      },
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    w.fails.tail = true;
    expect(await clearVectors(w)).toBe(false);
    await quiet();
    expect(reads).toBe(2);
    stale.resolve();
    await quiet();
    await rollback(w, 110);
    await quiet();
    computing.resolve();
    await quiet();
    expect(contents(w)).toEqual([]);
  });

  it('历史与向量一起清，两步之间写进历史、随后也清掉的一句：不留向量', async () => {
    const w = await started();
    await say(w, 'A', 110, '一');
    await quiet();
    await w.clear('session', 'A', undefined, async () => {
      await say(w, 'A', 120, '两步之间');
      await quiet();
      await w.mem.clearSession('A');
    });
    await quiet();
    expect(contents(w)).toEqual([]);
  });

  it('向量清掉之后清历史时出错：照样放开，之后说的照收', async () => {
    const w = await started();
    await say(w, 'A', 110, '一');
    await quiet();
    const clearing = w.clear('session', 'A', undefined, () => Promise.reject(new Error('清不掉历史')));
    await expect(clearing).rejects.toThrow('清不掉历史');
    await say(w, 'A', 120, '之后说的');
    await quiet();
    expect(contents(w)).toEqual(['之后说的']);
  });
});

// 群里的一句到了就记，判定要一会儿；这期间历史被清掉，判定放行之后在它到的位置另记
describe('清掉历史之后在原位置另记的一句：收录得到', () => {
  it('清的时候补收还没读到它，之后又有人说了话', async () => {
    const gate = deferred();
    const w = await started({
      concurrency: 1,
      max: 1,
      hook: (op, detail) => (op === 'embed' && detail === '占着' ? gate.promise : undefined),
    });
    await say(w, 'B', 90, '占着');
    await quiet();
    await say(w, 'A', 100, '排着的');
    await say(w, 'A', 101, '排着的二');
    await hear(w, 110);
    await quiet();
    await clearHistory(w);
    await say(w, 'A', 120, '清掉之后说的');
    gate.resolve();
    await quiet();
    await recordAgain(w, 110, '判完的');
    await quiet();
    expect(contents(w)).toContain('判完的');
    await restart(w);
    expect(contents(w)).toContain('判完的');
  });

  it('它在待办里等着定稿、顺读还没到它', async () => {
    const w = await prepared();
    await hear(w, 110);
    await w.mem.saveMetadata('memory-vector-progress', 'A', { upTo: 1, add: [110] });
    await w.start();
    await quiet();
    await clearHistory(w);
    await quiet();
    await recordAgain(w, 110, '判完的');
    await quiet();
    expect(contents(w)).toEqual(['判完的']);
    await restart(w);
    expect(contents(w)).toEqual(['判完的']);
  });

  it('历史是向量记忆停着时清的', async () => {
    const w = await started();
    await say(w, 'A', 100, '清掉的');
    await hear(w, 110);
    await quiet();
    await w.stop();
    await w.mem.clearSession('A');
    await w.start();
    await quiet();
    await recordAgain(w, 110, '判完的');
    await quiet();
    expect(contents(w)).toContain('判完的');
  });

  it('写入通知到了、定稿通知还没到就崩溃', async () => {
    const w = await started();
    await say(w, 'A', 120, '之后的');
    await quiet();
    await clearBoth(w);
    await hear(w, 110, { role: 'user', content: '判完的', timestamp: 110 });
    w.crash();
    await w.start();
    await quiet();
    expect(contents(w)).toEqual(['判完的']);
  });
});

describe('删会话', () => {
  it('没清成，同名会话又说了话，再只清向量：清掉了，再启动也不收回来，之后说的照收', async () => {
    const w = await started();
    await say(w, 'A', 110, '旧的');
    await quiet();
    w.fails.wipe = true;
    expect(await deleteSession(w)).toBe(false);
    await say(w, 'A', 120, '同名会话说的');
    await quiet();
    w.fails.wipe = false;
    expect(await clearVectors(w)).toBe(true);
    await quiet();
    expect(contents(w)).toEqual([]);
    await restart(w);
    expect(contents(w)).toEqual([]);
    await say(w, 'A', 130, '之后说的');
    await quiet();
    expect(contents(w)).toEqual(['之后说的']);
  });

  it('没清成的正在再删，这时只清向量：晚到的那次删除不带走之后说的', async () => {
    const wiping = deferred();
    let armed = false;
    const w = await started({
      hook(op) {
        if (op !== 'wipe' || !armed) return;
        armed = false;
        return wiping.promise;
      },
    });
    await say(w, 'A', 110, '旧的');
    await quiet();
    await deleteInVain(w);
    armed = true;
    void say(w, 'A', 120, '同名会话说的');
    await quiet();
    const clearing = clearVectors(w);
    await quiet();
    void say(w, 'A', 130, '之后说的');
    await quiet();
    wiping.resolve();
    expect(await clearing).toBe(true);
    await quiet();
    expect(contents(w)).toEqual(['之后说的']);
  });

  it('没清成的，只清向量的途中同名会话又说话：清掉的不收回来，之后说的也不被晚到的删除带走', async () => {
    const wipes = [deferred(), deferred()];
    let count = 0;
    let armed = false;
    const w = await started({
      store: 'immediate',
      hook: op => (op === 'wipe' && armed ? wipes[count++]?.promise : undefined),
    });
    await say(w, 'A', 110, '旧的');
    await quiet();
    w.fails.wipe = true;
    expect(await deleteSession(w)).toBe(false);
    await say(w, 'A', 115, '清空之前说的');
    await quiet();
    w.fails.wipe = false;
    armed = true;
    const clearing = clearVectors(w);
    await quiet();
    void say(w, 'A', 120, '途中说的');
    await quiet();
    wipes[0].resolve();
    expect(await clearing).toBe(true);
    void say(w, 'A', 130, '之后说的');
    await quiet();
    wipes[1].resolve();
    await quiet();
    expect(contents(w)).toContain('之后说的');
    expect(contents(w)).not.toContain('清空之前说的');
  });

  it.each([
    '第一次',
    '没清成、又建起来的第二次',
  ])('%s删：听到删除之后、清空之前别的会话收成了一条，随后又没清成，不把正要清掉的历史收回来', async which => {
    const w = await started({}, 'B');
    await say(w, 'A', 110, '旧的');
    await quiet();
    if (which !== '第一次') {
      w.fails.wipe = true;
      expect(await deleteSession(w)).toBe(false);
      await say(w, 'A', 115, '又建起来说的');
      await quiet();
      w.fails.wipe = false;
    }
    await w.emit('session:deleted', 'A');
    await say(w, 'B', 120, '别处');
    await quiet();
    w.fails.tail = true;
    expect(await clearBoth(w)).toBe(false);
    w.fails.tail = false;
    await say(w, 'B', 130, '别处二');
    await quiet();
    expect(contents(w)).toEqual(['别处', '别处二']);
    await restart(w);
    expect(contents(w)).toEqual(['别处', '别处二']);
  });

  it.each([
    ['全部', 'all'],
    ['它', 'session'],
  ] as const)('听到删除之后、它的清空之前，另有一次清空%s的向量没清成：不当成它的清空，不收回正要清掉的历史', async (_, scope) => {
    const w = await started();
    await say(w, 'A', 110, '甲');
    await quiet();
    await w.emit('session:deleted', 'A');
    w.fails.tail = true;
    expect(await clearVectors(w, scope)).toBe(false);
    await quiet();
    expect(await clearBoth(w)).toBe(false);
    w.fails.tail = false;
    await quiet();
    expect(contents(w)).toEqual([]);
  });

  it('两个会话一起删，先清完的一个不放开另一个：它正要清掉的历史不重收', async () => {
    const embedded: string[] = [];
    const w = await started(
      {
        hook(op, detail) {
          if (op === 'embed') embedded.push(detail);
        },
      },
      'B',
      'C',
    );
    await say(w, 'A', 110, '甲');
    await quiet();
    await w.emit('session:deleted', 'A');
    await w.emit('session:deleted', 'B');
    await w.clear('session', 'B', undefined, () => w.mem.clearSession('B'));
    await say(w, 'C', 120, '别处说的');
    await quiet();
    expect(embedded).toEqual(['甲', '别处说的']);
    expect(await clearBoth(w)).toBe(true);
    expect(contents(w)).toEqual(['别处说的']);
  });

  it.each([
    ['它自己又说了话', (w: World) => say(w, 'A', 120, '新的')],
    ['别处删了一条', (w: World) => w.emit('memory:messages-deleted', { sessionId: 'B', timestamps: [90] })],
  ])('启动后一直读不出进度时删的，读出来是因为%s：旧的删掉，同一个 id 说的照收', async (_, hearing) => {
    const w = await started();
    await say(w, 'A', 110, '旧的');
    await quiet();
    await w.stop();
    w.fails.listProgress = true;
    await w.start();
    expect(await deleteSession(w)).toBe(false);
    w.fails.listProgress = false;
    await hearing(w);
    await quiet();
    expect(contents(w)).not.toContain('旧的');
    await say(w, 'A', 130, '后来的');
    await quiet();
    expect(contents(w)).toContain('后来的');
  });

  it('历史清掉了、清理还没走完时同一个 id 又说了一句：走完就收', async () => {
    const w = await started();
    await say(w, 'A', 110, '旧的');
    await quiet();
    await w.emit('session:deleted', 'A');
    await w.clear('session', 'A', undefined, async () => {
      await w.mem.clearSession('A');
      await say(w, 'A', 120, '途中说的');
      await quiet();
    });
    await quiet();
    expect(contents(w)).toEqual(['途中说的']);
  });

  it('向量清掉了、历史还没清时同一个 id 又说了一句，队列排满：清理走完，别的会话照收', async () => {
    const w = await started({ max: 2 });
    for (let i = 0; i < 5; i++) await say(w, 'A', 110 + i, `旧的 ${i}`);
    await quiet();
    await w.emit('session:deleted', 'A');
    await w.clear('session', 'A', undefined, async () => {
      await say(w, 'A', 120, '途中说的');
      await quiet();
      await w.mem.clearSession('A');
    });
    await say(w, 'B', 130, '别处说的');
    await quiet();
    expect(contents(w)).toEqual(['别处说的']);
  });

  it('启动后还没轮到补收的一个会话，历史清过、记着的待办先做完了：轮到它时新说的照收', async () => {
    const reading = deferred();
    const w = await prepared({
      hook: (op, detail) => (op === 'read' && detail.startsWith('A ') ? reading.promise : undefined),
    });
    await w.mem.saveMetadata('memory-vector-progress', 'A', { upTo: 105 });
    await w.mem.saveMetadata('memory-vector-progress', 'B', { upTo: 0, add: [110] });
    await w.mem.saveMessage('B', reply(120, '新的'));
    await w.start();
    await quiet();
    reading.resolve();
    await quiet();
    expect(contents(w)).toEqual(['新的']);
  });

  it.each([
    ['当场清成', deleteSession],
    [
      '当时没清成、之后又收成一条时删掉',
      async (w: World) => {
        await deleteInVain(w);
        await say(w, 'B', 120, '别处说的');
      },
    ],
  ])('删完的会话不再记着（%s）：之后清空全部时不去读它的历史', async (_, remove) => {
    const tails: string[] = [];
    const w = await started({
      hook(op, detail) {
        if (op === 'tail') tails.push(detail);
      },
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    await remove(w);
    w.sessions.delete('A');
    await quiet();
    tails.length = 0;
    expect(await clearVectors(w, 'all')).toBe(true);
    expect(tails).not.toContain('A');
  });

  it('没清成的之后再删掉了、正从头读它的历史，这时同一个 id 又说了一句：不收两遍', async () => {
    const reading = deferred();
    const computing = deferred();
    let armed = false;
    const w = await started({
      hook(op, detail) {
        if (!armed) return;
        if (op === 'read' && detail === 'A 0 500') return reading.promise;
        if (op === 'embed') return computing.promise;
      },
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    await deleteInVain(w);
    armed = true;
    // 有它的通知时再删
    await say(w, 'A', 120, '新的');
    await quiet();
    await say(w, 'A', 130, '又一句');
    await quiet();
    reading.resolve();
    await quiet();
    computing.resolve();
    await quiet();
    expect(contents(w)).toEqual(['又一句', '新的']);
  });

  it('启动后还没轮到补收的一个会话删完了、又建起同名的：轮到它时不再收一遍', async () => {
    const reading = deferred();
    const computing = deferred();
    const w = await prepared(
      {
        hook(op, detail) {
          if (op === 'read' && detail.startsWith('B ')) return reading.promise;
          if (op === 'embed') return computing.promise;
        },
      },
      'B',
    );
    // 先补收 B，卡着
    w.sessions.delete('A');
    w.sessions.add('A');
    await w.start();
    await quiet();
    await deleteSession(w);
    await quiet();
    await say(w, 'A', 120, '新的');
    await quiet();
    reading.resolve();
    await quiet();
    computing.resolve();
    await quiet();
    expect(contents(w)).toEqual(['新的']);
  });

  it('它有几条失败留着、一条正在再试：撤掉再试的，它别的不再收，接着试别的会话失败过的', async () => {
    const first = deferred();
    const retrying = deferred();
    const tries: Record<string, number> = { 甲: 0, 乙: 0, 丁: 0 };
    const w = await started(
      {
        hook(op, detail) {
          if (op !== 'embed' || !(detail in tries)) return;
          if (++tries[detail] > 1) return retrying.promise;
          return detail === '甲'
            ? first.promise.then(() => Promise.reject(new Error('失败')))
            : Promise.reject(new Error('失败'));
        },
      },
      'B',
    );
    await say(w, 'A', 110, '甲');
    await say(w, 'A', 120, '乙');
    await quiet();
    first.resolve();
    await quiet();
    await say(w, 'B', 125, '丁');
    await quiet();
    await say(w, 'B', 130, '丙');
    await quiet();
    expect(tries).toEqual({ 甲: 1, 乙: 2, 丁: 1 });
    await w.emit('session:deleted', 'A');
    await quiet();
    const clearing = clearBoth(w);
    await quiet();
    retrying.resolve();
    expect(await clearing).toBe(true);
    await quiet();
    expect(tries).toEqual({ 甲: 1, 乙: 2, 丁: 2 });
    expect(contents(w)).toEqual(['丁', '丙']);
  });

  it('正写进库的一条又改写过：写完不再排队，队列上限 1 时别的会话照收', async () => {
    const adding = deferred();
    const w = await started({ concurrency: 1, max: 1, hook: op => (op === 'add' ? adding.promise : undefined) }, 'B');
    await say(w, 'A', 110, '甲');
    await quiet();
    void rewrite(w, 110, '甲改');
    await quiet();
    const deleting = deleteSession(w);
    await quiet();
    adding.resolve();
    expect(await deleting).toBe(true);
    await say(w, 'B', 120, '乙');
    await quiet();
    expect(contents(w)).toEqual(['乙']);
  });

  it('正写进库的一条，随后没写成：不再试它，也不占队列', async () => {
    const adding = deferred();
    let adds = 0;
    const w = await started(
      {
        store: 'immediate',
        concurrency: 1,
        max: 1,
        hook: op =>
          op === 'add' && ++adds === 1 ? adding.promise.then(() => Promise.reject(new Error('写不进'))) : undefined,
      },
      'B',
    );
    await say(w, 'A', 110, '甲');
    await quiet();
    const deleting = deleteSession(w);
    await quiet();
    adding.resolve();
    expect(await deleting).toBe(true);
    await say(w, 'B', 120, '乙');
    await say(w, 'B', 130, '丙');
    await quiet();
    expect(contents(w)).toEqual(['丙', '乙']);
  });

  it('正写进库的一条，随后的清空没等它就失败了：再删也等它写完，不留这个会话的进度', async () => {
    const adding = deferred();
    const w = await started({ store: 'immediate', hook: op => (op === 'add' ? adding.promise : undefined) });
    await say(w, 'A', 110, '甲');
    await quiet();
    void w.emit('session:deleted', 'A');
    await quiet();
    w.fails.tail = true;
    expect(await clearBoth(w)).toBe(false);
    await quiet();
    adding.resolve();
    await quiet();
    expect(contents(w)).toEqual([]);
    expect(await w.mem.listMetadataKeys('memory-vector-progress')).toEqual([]);
  });

  it('正写进库的一条，这时清空全部的向量：清空也等它写完', async () => {
    const adding = deferred();
    const w = await started({ store: 'immediate', hook: op => (op === 'add' ? adding.promise : undefined) });
    await say(w, 'A', 110, '甲');
    await quiet();
    void w.emit('session:deleted', 'A');
    await quiet();
    const clearing = clearVectors(w, 'all');
    await quiet();
    adding.resolve();
    expect(await clearing).toBe(true);
    await quiet();
    expect(contents(w)).toEqual([]);
  });

  it('还有一句等着定稿，没清成：再删干净之后不留这个会话的进度', async () => {
    const w = await started();
    await say(w, 'A', 110, '甲');
    await hear(w, 120);
    await quiet();
    await w.emit('session:deleted', 'A');
    w.fails.tail = true;
    expect(await clearBoth(w)).toBe(false);
    await quiet();
    expect(contents(w)).toEqual([]);
    expect(await w.mem.listMetadataKeys('memory-vector-progress')).toEqual([]);
  });

  it.each([
    '清空做完之后',
    '听到删除之后、清空之前',
    '听到删除之后，清空一直没来',
  ])('它的一页历史还没读回，%s才到：手上的作废，不占别的会话的队列', async when => {
    const page = deferred();
    const w = await prepared(
      {
        concurrency: 1,
        max: 1,
        hook: (op, detail) => (op === 'page' && detail === 'A 0 500' ? page.promise : undefined),
      },
      'B',
    );
    await w.mem.saveMessage('A', reply(110, '甲'));
    await w.start();
    await quiet();
    await w.emit('session:deleted', 'A');
    if (when !== '清空做完之后') {
      page.resolve();
      await quiet();
    }
    if (when !== '听到删除之后，清空一直没来') expect(await clearBoth(w)).toBe(true);
    page.resolve();
    await quiet();
    await say(w, 'B', 120, '乙');
    await quiet();
    expect(contents(w)).toEqual(['乙']);
  });

  it('它的历史还没读完：剩下的几页不再读', async () => {
    const page = deferred();
    let pages = 0;
    const w = await prepared({
      max: 5000,
      hook: (op, detail) => (op === 'page' && detail.endsWith(' 500') && ++pages === 1 ? page.promise : undefined),
    });
    const rows = Array.from({ length: 1200 }, (_, i) => ({ archived: false, message: reply(110 + i, `第 ${i} 句`) }));
    await w.mem.appendEntries('A', rows);
    await w.start();
    await quiet();
    await w.emit('session:deleted', 'A');
    page.resolve();
    await quiet();
    expect(pages).toBe(1);
  });

  it.each([
    ['一条正写进库', 'add'],
    ['没删成的正在再删', 'wipe'],
  ])('%s，这时停下：等它做完', async (_, at) => {
    const gate = deferred();
    let armed = at === 'add';
    const w = await started({ store: 'immediate', hook: op => (op === at && armed ? gate.promise : undefined) });
    await say(w, 'A', 110, '甲');
    await quiet();
    if (at === 'add') void w.emit('session:deleted', 'A');
    else {
      await deleteInVain(w);
      armed = true;
      void say(w, 'A', 120, '同名会话说的');
    }
    await quiet();
    let stopped = false;
    const stopping = w.stop().then(() => {
      stopped = true;
    });
    await quiet();
    expect(stopped).toBe(false);
    gate.resolve();
    await stopping;
  });
});

describe('回滚与撤销', () => {
  it('试过两次都没收成的一条，回滚时没删成、又撤销：从头再算两次', async () => {
    const w = await started();
    w.poison.add('甲');
    await say(w, 'A', 110, '甲');
    await say(w, 'A', 120, '乙');
    await quiet();
    w.fails.delete = true;
    await rollback(w, 110);
    await quiet();
    w.fails.delete = false;
    await undo(w, 110, '甲');
    await quiet();
    w.poison.clear();
    await say(w, 'A', 130, '丙');
    await quiet();
    expect(contents(w)).toEqual(['丙', '乙', '甲']);
  });

  it('等着定稿的一句回滚时没删成、又撤销：不再等定稿，随后改写照样换', async () => {
    const w = await started({ store: 'immediate' });
    await hear(w, 110);
    await quiet();
    w.fails.delete = true;
    await rollback(w, 110);
    await quiet();
    w.fails.delete = false;
    await undo(w, 110, '放回的');
    await quiet();
    expect(contents(w)).toEqual(['放回的']);
    await rewrite(w, 110, '放回的改');
    await quiet();
    expect(contents(w)).toEqual(['放回的改']);
    expect(await pending(w.mem)).toEqual([]);
  });

  it('没删成之后又来一条迟到的改写通知：照样当删掉的，删得成时删', async () => {
    const w = await started({ store: 'immediate' });
    await say(w, 'A', 110, '甲');
    await quiet();
    w.fails.delete = true;
    await rollback(w, 110);
    await quiet();
    await w.emit('memory:messages-rewritten', { sessionId: 'A', messages: [reply(110, '迟到')] });
    await quiet();
    w.fails.delete = false;
    await say(w, 'A', 120, '乙');
    await quiet();
    expect(contents(w)).toEqual(['乙']);
  });

  it('换正文失败过一次的又回滚、没删成：删得成时一次删完，不留待办', async () => {
    const w = await started({ store: 'immediate' });
    await say(w, 'A', 110, '甲');
    await quiet();
    w.poison.add('甲改');
    await rewrite(w, 110, '甲改');
    await quiet();
    w.fails.delete = true;
    await rollback(w, 110);
    await quiet();
    w.fails.delete = false;
    await say(w, 'A', 120, '乙');
    await quiet();
    expect(contents(w)).toEqual(['乙']);
    expect(await pending(w.mem)).toEqual([]);
  });

  it('正算着向量又改写过的一条被回滚：不收，不留待办', async () => {
    const computing = deferred();
    const w = await started({ hook: op => (op === 'embed' ? computing.promise : undefined) });
    await say(w, 'A', 110, '甲');
    await quiet();
    await rewrite(w, 110, '甲改');
    await quiet();
    await rollback(w, 110);
    await quiet();
    computing.resolve();
    await quiet();
    expect(contents(w)).toEqual([]);
    expect(await pending(w.mem)).toEqual([]);
  });

  it('正删着就撤销：删完照样收回来', async () => {
    const deleting = deferred();
    const w = await started({ store: 'immediate', hook: op => (op === 'delete' ? deleting.promise : undefined) });
    await say(w, 'A', 110, '甲');
    await quiet();
    await rollback(w, 110);
    await quiet();
    void undo(w, 110, '甲');
    await quiet();
    deleting.resolve();
    await quiet();
    expect(contents(w)).toEqual(['甲']);
    expect(await pending(w.mem)).toEqual([]);
  });

  it('正删着时在原位另记的一句，还没定稿：删完不划掉，定稿之后照收', async () => {
    const deleting = deferred();
    const w = await started({ store: 'immediate', hook: op => (op === 'delete' ? deleting.promise : undefined) });
    await hear(w, 110);
    await quiet();
    await rollback(w, 110);
    await quiet();
    void hear(w, 110, { role: 'user', content: '[图片]', timestamp: 110 });
    await quiet();
    deleting.resolve();
    await quiet();
    await finalize(w, 110, '[图片：一只猫]');
    await quiet();
    expect(contents(w)).toEqual(['[图片：一只猫]']);
    expect(await pending(w.mem)).toEqual([]);
  });

  it('正看着历史里放回了哪几条时撤销、又回滚：手上是撤销之后的旧页，照样删掉', async () => {
    const reading = deferred();
    const page = deferred();
    const w = await started({
      store: 'immediate',
      hook(op, detail) {
        if (detail !== 'A 109 500') return;
        return op === 'read' ? reading.promise : page.promise;
      },
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    await rollback(w, 110);
    await quiet();
    void undo(w, 110, '甲');
    await quiet();
    reading.resolve();
    await quiet();
    await rollback(w, 110);
    await quiet();
    page.resolve();
    await quiet();
    expect(contents(w)).toEqual([]);
    expect(await pending(w.mem)).toEqual([]);
  });

  it('对着的一处本来就一样、正存着盘时被回滚、没删成：存完不把待删的划掉', async () => {
    const saving = deferred();
    let armed = false;
    const w = await started({
      store: 'immediate',
      hook: op => (op === 'save' && armed ? saving.promise : undefined),
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    armed = true;
    await w.emit('memory:messages-inserted', { sessionId: 'A', timestamps: [110] });
    await quiet();
    w.fails.delete = true;
    await rollback(w, 110);
    await quiet();
    armed = false;
    saving.resolve();
    await quiet();
    w.fails.delete = false;
    await say(w, 'A', 120, '乙');
    await quiet();
    expect(contents(w)).toEqual(['乙']);
  });

  it('正写进库的一条被回滚、没删成，它随后也没写成：又收成一条时删完，不留待办', async () => {
    const adding = deferred();
    let adds = 0;
    const w = await started({
      store: 'immediate',
      hook: op =>
        op === 'add' && ++adds === 1 ? adding.promise.then(() => Promise.reject(new Error('写不进'))) : undefined,
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    w.fails.delete = true;
    await rollback(w, 110);
    await quiet();
    adding.resolve();
    await quiet();
    w.fails.delete = false;
    await say(w, 'A', 120, '乙');
    await quiet();
    expect(contents(w)).toEqual(['乙']);
    expect(await pending(w.mem)).toEqual([]);
  });
});

describe('改写、定稿与顺读', () => {
  it('待办里要换的一处顺读还没到、正算着时又改写：换成后一次的', async () => {
    const computing = deferred();
    const page = deferred();
    const w = await prepared({
      store: 'immediate',
      hook(op, detail) {
        if (op === 'embed') return computing.promise;
        if (op === 'read' && detail === 'A 100 500') return page.promise;
      },
    });
    await w.mem.saveMessage('A', reply(110, '改一'));
    await w.mem.saveMetadata('memory-vector-progress', 'A', { upTo: 100, swap: [110] });
    w.disk.rows = [{ vector: [1, 0], metadata: { sessionId: 'A', timestamp: 110, content: '原来' } }];
    await w.start();
    await quiet();
    void rewrite(w, 110, '改二');
    await quiet();
    page.resolve();
    await quiet();
    computing.resolve();
    await quiet();
    expect(contents(w)).toEqual(['改二']);
  });

  it('还没读到的一句改写了，正对着时顺读越过它：照样收，不当成库里没有就不收的', async () => {
    const page = deferred();
    const listing = deferred();
    const w = await prepared({
      hook(op, detail) {
        if (op === 'page' && detail === 'A 0 500') return page.promise;
        if (op === 'list') return listing.promise;
      },
    });
    await w.mem.saveMessage('A', reply(140, '原文'));
    await w.start();
    await quiet();
    void rewrite(w, 140, '改过');
    await quiet();
    page.resolve();
    await quiet();
    listing.resolve();
    await quiet();
    expect(contents(w)).toEqual(['改过']);
  });

  it('对着的一处读到的是还没定稿的旧页、定稿通知先到：收成定稿的，不留待办', async () => {
    const page = deferred();
    const at = Date.now() + 60_000;
    const w = await prepared({
      hook: (op, detail) => (op === 'page' && detail === `A ${at - 1} 1` ? page.promise : undefined),
    });
    await w.mem.saveMessage('A', arrived(at, '占位'));
    await w.start();
    await quiet();
    void finalize(w, at, '定稿的');
    await quiet();
    page.resolve();
    await quiet();
    expect(contents(w)).toEqual(['定稿的']);
    expect(await pending(w.mem)).toEqual([]);
  });

  it('失败之后再试也没收成的一条改写了：重新算次数，又失败时照样再试一次', async () => {
    const w = await started();
    w.poison.add('图片');
    await say(w, 'A', 110, '[图片]');
    await say(w, 'B', 120, '乙');
    await quiet();
    await rewrite(w, 110, '[图片：一只猫]');
    await quiet();
    w.poison.clear();
    await say(w, 'B', 130, '丙');
    await quiet();
    expect(contents(w)).toEqual(['[图片：一只猫]', '丙', '乙'].sort());
  });

  it('顺读手上是补进来之前的旧页，这时补的一句收完了、随后改写：换成改写后的', async () => {
    const page = deferred();
    let armed = false;
    const w = await started({
      store: 'immediate',
      hook: (op, detail) => (armed && op === 'page' && detail === 'A 110 500' ? page.promise : undefined),
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    armed = true;
    await say(w, 'A', 160, '丙');
    await quiet();
    await undo(w, 140, '补的');
    await quiet();
    void rewrite(w, 140, '补的改');
    await quiet();
    page.resolve();
    await quiet();
    expect(contents(w)).toEqual(['丙', '甲', '补的改']);
  });

  it('还没定稿的一句顺读先排上了、写入通知才到：不先收占位', async () => {
    const gate = deferred();
    const w = await started({
      concurrency: 1,
      hook: (op, detail) => (op === 'embed' && detail.includes('甲') ? gate.promise : undefined),
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    const message = { role: 'user' as const, content: '占位', timestamp: 120 };
    await w.mem.saveMessage('A', message);
    await say(w, 'A', 130, '丙');
    await quiet();
    await w.emit('message-archive:written', { sessionId: 'A', message });
    gate.resolve();
    await quiet();
    expect(contents(w)).toEqual(['丙', '甲']);
  });

  it('进度的一笔写卡着时改写待办里的一处：存下了才算处理完这条通知', async () => {
    const saving = deferred();
    let armed = false;
    const w = await started({ hook: op => (armed && op === 'saveProgress' ? saving.promise : undefined) });
    w.fails.embed = true;
    await say(w, 'A', 110, '甲');
    await quiet();
    armed = true;
    void undo(w, 105, '补的');
    await quiet();
    let handled = false;
    void rewrite(w, 105, '补的改').then(() => {
      handled = true;
    });
    await quiet();
    expect(handled).toBe(false);
    saving.resolve();
    await quiet();
    expect(handled).toBe(true);
  });

  it('收过的一条又定稿、进度的一笔写卡着：存下了才算处理完这条通知', async () => {
    const saving = deferred();
    let armed = false;
    const w = await started({ hook: op => (armed && op === 'saveProgress' ? saving.promise : undefined) });
    await say(w, 'A', 110, '收过的');
    await quiet();
    armed = true;
    let handled = false;
    void finalize(w, 110, '定稿的').then(() => {
      handled = true;
    });
    await quiet();
    expect(handled).toBe(false);
    saving.resolve();
    await quiet();
    expect(handled).toBe(true);
  });

  it('单独一条不带组内位置；工具结果这类不收的，顺读时不去问向量库', async () => {
    const w = await started();
    await say(w, 'A', 110, '甲');
    await quiet();
    expect(w.disk.rows[0].metadata).not.toHaveProperty('groupIndex');
    const asked = w.counts.get('list');
    await hear(w, 120, { role: 'tool', content: '结果', toolCallId: 'x', timestamp: 120 });
    await quiet();
    expect(w.counts.get('list')).toBe(asked);
  });

  it('并发 1，正做着的一条卡在读历史、被回滚：让出的位置当场给排着的', async () => {
    const stuck = deferred();
    const w = await started({
      concurrency: 1,
      hook: (op, detail) => (op === 'read' && detail === 'A 109 1' ? stuck.promise : undefined),
    });
    await say(w, 'A', 110, '甲');
    await quiet();
    await say(w, 'A', 120, '乙');
    await quiet();
    await rollback(w, 110);
    await quiet();
    expect(contents(w)).toEqual(['乙']);
    stuck.resolve();
    await quiet();
    expect(contents(w)).toEqual(['乙']);
  });

  it('队列上限 2：一页里排满就停，没排进来的一句改写了先收', async () => {
    const gate = deferred();
    const order: string[] = [];
    const w = await prepared({
      concurrency: 1,
      max: 2,
      hook(op, detail) {
        if (op !== 'embed') return;
        order.push(detail);
        return gate.promise;
      },
    });
    const rows = Array.from({ length: 9 }, (_, i) => ({ archived: false, message: reply(110 + i, `第 ${i + 1} 句`) }));
    await w.mem.appendEntries('A', rows);
    await w.start();
    await quiet();
    void rewrite(w, 118, '第 9 句改');
    await quiet();
    gate.resolve();
    await quiet();
    expect(order.indexOf('第 9 句改')).toBeLessThan(order.indexOf('第 8 句'));
    expect(contents(w)).toHaveLength(9);
  });
});
