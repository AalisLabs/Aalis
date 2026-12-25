import { afterEach, describe, expect, it, vi } from 'vitest';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { A, createWorld, type World } from './memory-vector-world.js';

// 召回以会话历史为准：正文取历史里现在的；历史里没有这一处的，比会话最早一条还早的、以前收的没记角色的，照向量的元数据带出，别的是
// 删掉的，不带。
// 每条用例都看自动带进来的与 memory_recall 两处

const worlds: World[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});

/** 会话 A 里说过「约定 1」到「约定 5」，都收进了库 */
async function setup(options?: Parameters<typeof createWorld>[0]) {
  const w = await createWorld(options);
  worlds.push(w);
  await w.start();
  const said: (Message & { timestamp: number })[] = [];
  for (let i = 1; i <= 5; i++) {
    const role = i % 2 ? ('user' as const) : ('assistant' as const);
    said.push(await w.say(A, `约定 ${i}`, { role, metadata: { nickname: i % 2 ? '<昵称>' : '<她的名字>' } }));
  }
  await vi.waitFor(async () => expect(await w.rows()).toHaveLength(5));
  /** 两处各召回到哪几句 */
  const recalled = async () => {
    const { passive, tool } = await w.recall('约定');
    const found = (text: string) => (text.match(/约定 \d/g) ?? []).sort();
    return { passive: found(passive), tool: found(tool) };
  };
  return { w, said, recalled };
}
const both = (...numbers: number[]) => {
  const lines = numbers.map(n => `约定 ${n}`);
  return { passive: lines, tool: lines };
};

describe('历史里删掉的不带', () => {
  it.each([
    ['中间一段', [1, 2], [1, 4, 5]],
    ['最后一段', [3, 4], [1, 2, 3]],
  ])('%s，向量没删成的', async (_, deleted, left) => {
    const { w, said, recalled } = await setup();
    expect(await recalled()).toEqual(both(1, 2, 3, 4, 5));
    vi.spyOn(w.store, 'deleteByFilter').mockRejectedValue(new Error('删不掉'));
    await w.rollBack(A, ...deleted.map(i => said[i]));
    expect(await w.rows()).toHaveLength(5);
    expect(await recalled()).toEqual(both(...left));
    expect(w.warns).toEqual([`删除向量失败 (session=${A}，2 个位置):`]);
  });

  it('向量记忆停着时回滚的，它听不到', async () => {
    const { w, said, recalled } = await setup();
    await w.plugins.disable(memoryVector.name);
    await w.rollBack(A, said[3], said[4]);
    await w.plugins.enable(memoryVector.name);
    expect(await w.rows()).toHaveLength(5);
    expect(await recalled()).toEqual(both(1, 2, 3));
  });

  it('不占召回条数：排在后面的补上来', async () => {
    const { w, said, recalled } = await setup();
    await w.say(A, '约定 6');
    await vi.waitFor(async () => expect(await w.rows()).toHaveLength(6));
    expect((await recalled()).passive).toHaveLength(5);
    vi.spyOn(w.store, 'deleteByFilter').mockRejectedValue(new Error('删不掉'));
    await w.rollBack(A, said[2]);
    expect(await recalled()).toEqual(both(1, 2, 4, 5, 6));
  });
});

it('只清消息历史之后仍带得出，正文与说话人照元数据；之后说的删掉了照样不带', async () => {
  const { w, recalled } = await setup();
  await w.clear(A, ['context']);
  expect(await recalled()).toEqual(both(1, 2, 3, 4, 5));
  const { passive } = await w.recall('约定');
  expect(passive).toContain('<昵称>');
  expect(passive).toContain('Assistant：你自己(<她的名字>)');
  await w.say(A, '约定 6');
  const later = await w.say(A, '约定 7');
  await vi.waitFor(async () => expect(await w.rows()).toHaveLength(7));
  vi.spyOn(w.store, 'deleteByFilter').mockRejectedValue(new Error('删不掉'));
  await w.rollBack(A, later);
  const { passive: lines } = await recalled();
  expect(lines).toHaveLength(5);
  expect(lines).not.toContain('约定 7');
});

it('清掉历史的那几条不配前后句：之后说的不是它们的后文', async () => {
  const { w, recalled } = await setup({ window: 2 });
  await w.clear(A, ['context']);
  await w.say(A, '清空之后的闲聊');
  await vi.waitFor(async () => expect(await w.rows()).toHaveLength(6));
  expect(await recalled()).toEqual(both(1, 2, 3, 4, 5));
  expect((await w.recall('约定')).passive).not.toContain('闲聊');
});

it('以前收的没记角色，记的时间戳与历史对不上：照元数据带出；记了角色的是删掉的，不带', async () => {
  const { w, said, recalled } = await setup();
  const timestamp = said[4].timestamp + 1;
  await w.plant({ sessionId: A, timestamp, content: '约定 6' });
  await w.plant({ sessionId: A, timestamp: timestamp + 1, content: '约定 7', role: 'user' });
  await w.rollBack(A, said[0]);
  expect(await recalled()).toEqual(both(2, 3, 4, 5, 6));
});

it('以前收的有同一毫秒的几条，各给各的正文', async () => {
  const { w, said, recalled } = await setup();
  await w.rollBack(A, said[0], said[1]);
  const timestamp = said[4].timestamp + 1;
  for (const content of ['约定 6', '约定 7']) {
    await w.write(A, content, { timestamp });
    await w.plant({ sessionId: A, timestamp, content, role: 'user' });
  }
  expect(await recalled()).toEqual(both(3, 4, 5, 6, 7));
});

it('改写过的给现在的正文，不等向量换成', async () => {
  const { w, said } = await setup();
  await w.mem.replaceMessageAt(A, said[0].timestamp, '约定 改过了', said[0].metadata ?? {});
  for (const text of Object.values(await w.recall('约定'))) {
    expect(text).toContain('约定 改过了');
    expect(text).not.toContain('约定 1');
  }
});

it.each(['getMessagesBySessionRange', 'readEntries'] as const)('历史读不出来（%s）：两处都不给正文', async method => {
  const { w, said } = await setup();
  vi.spyOn(w.store, 'deleteByFilter').mockRejectedValue(new Error('删不掉'));
  await w.rollBack(A, said[4]);
  vi.spyOn(w.mem, method).mockRejectedValue(new Error('SQLITE_BUSY: database is locked'));
  w.warns.length = 0;
  expect(await w.recall('约定')).toEqual({ passive: '', tool: '检索失败：SQLITE_BUSY: database is locked' });
  expect(w.warns).toEqual(['向量记忆检索失败:', 'memory_recall 失败: SQLITE_BUSY: database is locked']);
});

it('当前会话里还排着、没定稿的不带，别的会话里的照带', async () => {
  const { w, said, recalled } = await setup({ window: 2 });
  await w.mem.replaceMessageAt(A, said[4].timestamp, '约定 5', { arrived: true });
  expect(await recalled()).toEqual(both(1, 2, 3, 4));
  const { passive } = await w.recall('约定', 'webui:b');
  expect(passive).toContain('约定 5');
});

it('当前会话里没定稿、但早于这一轮的，已经判完了，照带：自动的按第一条输入的位置，工具按最后一条回合记录的', async () => {
  const { w, said, recalled } = await setup();
  await w.mem.replaceMessageAt(A, said[4].timestamp, '约定 5', { arrived: true });
  const cut = said[4].timestamp + 1;
  await w.write(A, '', { role: 'system', metadata: { turnRecord: { outcome: 'silent', from: cut } } });
  expect((await recalled()).tool).toEqual(both(1, 2, 3, 4, 5).tool);
  expect((await w.recall('约定', A, cut)).passive).toContain('约定 5');
  expect((await w.recall('约定', A, cut - 1)).passive).not.toContain('约定 5');
});
