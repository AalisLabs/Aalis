import { afterEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../helpers/deferred.js';
import { A, B, createWorld, newBackend, type World } from './memory-vector-world.js';

// 收录：每个会话从收到的那一处往后读历史，一条条算向量写进库。停下、停着、存不下的那段时间说的话之后补得上

const worlds: World[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});
async function world(options?: Parameters<typeof createWorld>[0]) {
  const created = await createWorld(options);
  worlds.push(created);
  return created;
}
/** 等到库里正好是这几句 */
const holds = (w: World, ...rows: string[]) => vi.waitFor(async () => expect(await w.rows()).toEqual(rows));

describe.each(['flat', 'lancedb'] as const)('收录、改写、删除、召回（%s）', store => {
  it('说过的按意思想得起；改写过的给现在的正文；回滚、清空掉的不带', async () => {
    const w = await world({ store });
    await w.start();
    await w.say(A, '周末去爬山了');
    const food = await w.say(B, '最喜欢吃火锅');
    const reply = await w.say(A, '明天提醒你交房租', { role: 'assistant' });
    await vi.waitFor(async () => expect(await w.rows()).toHaveLength(3));
    for (const text of Object.values(await w.recall('喜欢吃什么火锅'))) expect(text).toContain('最喜欢吃火锅');

    await w.rewrite(B, food, '最喜欢吃烧烤');
    await vi.waitFor(async () => expect(await w.rows()).toContain('最喜欢吃烧烤'));
    expect(await w.rows()).toHaveLength(3);
    for (const text of Object.values(await w.recall('喜欢吃什么烧烤'))) {
      expect(text).toContain('最喜欢吃烧烤');
      expect(text).not.toContain('火锅');
    }

    await w.rollBack(A, reply);
    await holds(w, '周末去爬山了', '最喜欢吃烧烤');
    expect(await w.clear(B)).toMatchObject({ success: true });
    await holds(w, '周末去爬山了');
    for (const text of Object.values(await w.recall('提醒交房租、烧烤、爬山'))) {
      expect(text).toContain('爬山');
      expect(text).not.toMatch(/房租|烧烤/);
    }
    expect(await w.clear()).toMatchObject({ success: true });
    await holds(w);
  });
});

it('首次启用不重收以前的历史，之后说的才收；停下再启动不重复收', async () => {
  const w = await world();
  await w.write(A, '启用之前说的');
  await w.start();
  await w.say(A, '启用之后说的');
  await holds(w, '启用之后说的');
  await w.stop();
  await w.start();
  await w.caughtUp();
  expect(await w.rows()).toEqual(['启用之后说的']);
  expect(w.embedder.asked).toEqual(['启用之后说的']);
});

it('一次收 20 条，多出来的接着收，别的会话不用等它收完', async () => {
  const w = await world();
  await w.start();
  await w.stop();
  for (let i = 0; i < 45; i++) await w.write(A, `攒下的第 ${i} 句`);
  await w.write(B, '另一个会话的');
  await w.start();
  await vi.waitFor(async () => expect(await w.rows()).toHaveLength(46));
  expect(w.embedder.asked.indexOf('另一个会话的')).toBeLessThanOrEqual(20);
});

it('几句连着来：各只算一次', async () => {
  const w = await world();
  await w.start();
  await w.say(A, '开头');
  await holds(w, '开头');
  w.embedder.asked.length = 0;
  const embedded = deferred();
  w.embedder.held = embedded.promise;
  await w.say(A, '第一句');
  await vi.waitFor(() => expect(w.embedder.asked).toHaveLength(1));
  for (const text of ['第二句', '第三句', '第四句']) await w.say(A, text);
  embedded.resolve();
  const deleted = vi.spyOn(w.store, 'deleteByFilter');
  await holds(w, '开头', '第一句', '第二句', '第三句', '第四句');
  await w.caughtUp();
  // 新说的库里不会有，不先删：LanceDB 上多删一次就多一个版本
  expect(deleted).not.toHaveBeenCalled();
  expect(w.embedder.asked).toEqual(['第一句', '第二句', '第三句', '第四句']);
});

describe('没收成的之后补上', () => {
  it('向量服务停着时说的话：恢复之后这个会话再有消息，一起补上', async () => {
    const w = await world();
    await w.start();
    w.embedder.down = true;
    for (const text of ['一', '二', '三', '四', '五', '六', '七']) await w.say(A, text);
    await w.caughtUp();
    expect(await w.rows()).toEqual([]);
    // 连着 5 条都收不进就不往后试
    w.embedder.asked.length = 0;
    await w.say(A, '八');
    await w.caughtUp();
    expect(w.embedder.asked).toEqual(['一', '二', '三', '四', '五']);
    w.embedder.down = false;
    await w.say(A, '九', { role: 'assistant' });
    await holds(w, '一', '二', '三', '四', '五', '六', '七', '八', '九');
  });

  it('向量服务停着时说的话：不再有消息的，别的会话又收成时补上', async () => {
    const w = await world();
    await w.start();
    w.embedder.down = true;
    await w.say(A, '停着时说的');
    await w.caughtUp();
    w.embedder.down = false;
    await w.say(B, '别处的');
    await holds(w, '停着时说的', '别处的');
  });

  it('向量服务停着时说的话：不再有消息的，重启之后补上', async () => {
    const w = await world();
    await w.start();
    w.embedder.down = true;
    await w.say(A, '停着时说的');
    await w.caughtUp();
    await w.stop();
    w.embedder.down = false;
    await w.start();
    await holds(w, '停着时说的');
  });

  it('停下时正在算的那一条：不等它算完就停得下来，排着的不再开始，下次启动补上', async () => {
    const w = await world();
    await w.start();
    w.embedder.held = new Promise(() => {});
    await w.say(A, '算到一半的');
    await w.say(B, '排着的');
    await vi.waitFor(() => expect(w.embedder.asked).toHaveLength(1));
    await w.stop();
    expect(w.embedder.asked).toEqual(['算到一半的']);
    w.embedder.held = undefined;
    await w.start();
    await holds(w, '算到一半的', '排着的');
    expect(w.warns).toEqual([]);
  });

  it('盘写满、向量没存下：这次运行里照样召回得到、不重算，进度不往前走，重启之后补得上', async () => {
    const w = await world();
    await w.start();
    w.disk.full = true;
    const said = Array.from({ length: 30 }, (_, i) => `没存下的第 ${i} 句`);
    for (const text of said) await w.say(A, text);
    await w.caughtUp();
    expect(w.embedder.asked).toEqual(said);
    expect(w.warns).not.toEqual([]);
    for (const text of Object.values(await w.recall('第 7 句'))) expect(text).toContain('第 7 句');
    // 停机时也写不进：平面库的清理如实报错
    await w.stop().catch(() => {});
    w.disk.full = false;
    await w.start();
    await holds(w, ...said);
  });

  it('盘写满过、向量随别的会话一起存下了：重启之后补收，各只留一份', async () => {
    const w = await world();
    await w.start();
    w.disk.full = true;
    const said = Array.from({ length: 30 }, (_, i) => `晚存下的第 ${i} 句`);
    for (const text of said) await w.say(A, text);
    await w.caughtUp();
    w.disk.full = false;
    await w.say(B, '别处的');
    await w.caughtUp();
    await w.stop();
    await w.start();
    await w.caughtUp();
    expect(await w.rows()).toEqual([...said, '别处的']);
  });

  it('一条没算成、紧跟着的算成了：没算成的当场再试一次，不丢', async () => {
    const w = await world();
    await w.start();
    w.embedder.down = true;
    await w.say(A, '没算成的');
    await w.say(A, '也没算成的');
    await w.caughtUp();
    // 恢复之后先轮到的是一条新说的
    const { embed } = w.embedder;
    w.embedder.embed = async (text, options) => {
      if (text === '算成了的') w.embedder.down = false;
      return embed(text, options);
    };
    await w.say(A, '算成了的');
    await holds(w, '没算成的', '也没算成的', '算成了的');
  });

  it('只有一条一直收不进：不挡后面的，之后也不再试它', async () => {
    const w = await world();
    w.embedder.refused = '拒收';
    await w.start();
    await w.say(A, '拒收的一句');
    await w.say(A, '之后的');
    await holds(w, '之后的');
    w.embedder.asked.length = 0;
    await w.say(A, '再之后的');
    await holds(w, '之后的', '再之后的');
    expect(w.embedder.asked).toEqual(['再之后的']);
  });

  it('一直收不进的，说的与改写的：别处每收成一条不都再试，只再试一次', async () => {
    const w = await world();
    await w.start();
    const said = await w.say(A, '会改写的');
    await holds(w, '会改写的');
    w.embedder.refused = '拒收';
    await w.rewrite(A, said, '拒收的改写');
    await w.say(A, '拒收的一句');
    await vi.waitFor(() => expect(w.warns).toHaveLength(2));
    for (const text of ['别处一', '别处二', '别处三']) {
      await w.say(B, text);
      await w.caughtUp();
    }
    expect(w.embedder.asked.filter(text => text.includes('拒收')).sort()).toEqual([
      '拒收的一句',
      '拒收的一句',
      '拒收的改写',
      '拒收的改写',
    ]);
  });
});

describe('改写、撤销回滚与晚到的定稿', () => {
  it('末尾还没定稿的先不收，定稿之后收最终的样子，只算一次', async () => {
    const w = await world();
    await w.start();
    await w.say(A, '前一句');
    const image = await w.say(A, '[图片]', { metadata: { arrived: true } });
    await w.say(B, '别处的');
    await holds(w, '前一句', '别处的');
    await w.mem.replaceMessageAt(A, image.timestamp, '[图片] 一只橘猫', {});
    await w.settle(A, { ...image, content: '[图片] 一只橘猫', metadata: {} });
    await holds(w, '前一句', '[图片] 一只橘猫', '别处的');
    expect(w.embedder.asked).toEqual(['前一句', '别处的', '[图片] 一只橘猫']);
  });

  it('两个群交替说话、向量服务算得慢：每句只算一次', async () => {
    const w = await world();
    await w.start();
    const gate = deferred();
    w.embedder.held = gate.promise;
    await w.say(A, '正在算的');
    await vi.waitFor(() => expect(w.embedder.asked).toHaveLength(1));
    const said = [
      [A, '甲一'],
      [B, '乙一'],
      [A, '甲二'],
      [B, '乙二'],
    ];
    for (const [session, text] of said) await w.say(session, text);
    gate.resolve();
    await w.caughtUp();
    expect(w.embedder.asked.sort()).toEqual(['正在算的', ...said.map(([, text]) => text)].sort());
  });

  it('后面有话、先按占位收了，紧接着定稿：换成最终的样子', async () => {
    const w = await world();
    await w.start();
    const embedded = deferred();
    w.embedder.held = embedded.promise;
    const image = await w.say(A, '[图片]', { metadata: { arrived: true } });
    await w.say(A, '后一句');
    await vi.waitFor(() => expect(w.embedder.asked).toEqual(['[图片]']));
    await w.mem.replaceMessageAt(A, image.timestamp, '[图片] 一只橘猫', {});
    await w.settle(A, { ...image, content: '[图片] 一只橘猫', metadata: {} });
    embedded.resolve();
    await holds(w, '[图片] 一只橘猫', '后一句');
  });

  it('停下时还没定稿的不会再有定稿：下次启动照记下的样子收', async () => {
    const w = await world();
    await w.start();
    await w.say(A, '排着时停机的', { metadata: { arrived: true } });
    await w.stop();
    await new Promise(resolve => setTimeout(resolve, 5));
    await w.start();
    await holds(w, '排着时停机的');
  });

  it('改写时算不成：旧向量留着，给出的是现在的正文', async () => {
    const w = await world();
    await w.start();
    const said = await w.say(A, '下周三交房租');
    await holds(w, '下周三交房租');
    w.embedder.refused = '下周五';
    await w.rewrite(A, said, '下周五交房租');
    await vi.waitFor(() => expect(w.warns).toEqual([`向量收录失败 (session=${A}, timestamp=${said.timestamp}):`]));
    expect(await w.rows()).toEqual(['下周三交房租']);
    for (const text of Object.values(await w.recall('什么时候交房租'))) {
      expect(text).toContain('下周五');
      expect(text).not.toContain('下周三');
    }
  });

  it('向量服务停着时改写的、撤销回滚放回的：别处又收成时补上', async () => {
    const w = await world();
    await w.start();
    const image = await w.say(A, '[图片]');
    const undone = await w.say(A, '回滚又放回的');
    await holds(w, '[图片]', '回滚又放回的');
    await w.rollBack(A, undone);
    w.embedder.down = true;
    await w.rewrite(A, image, '[图片] 一只橘猫');
    await w.putBack(A, undone);
    await vi.waitFor(() => expect(w.warns).toHaveLength(2));
    expect(await w.rows()).toEqual(['[图片]']);
    w.embedder.down = false;
    await w.say(B, '别处的');
    await holds(w, '[图片] 一只橘猫', '回滚又放回的', '别处的');
  });

  it('改写成了空白的从库里去掉', async () => {
    const w = await world();
    await w.start();
    const said = await w.say(A, '会改成空白的');
    await holds(w, '会改成空白的');
    await w.rewrite(A, said, ' ');
    await holds(w);
  });
});

describe('算向量的途中', () => {
  it.each([
    ['回滚掉', (w: World, said: { timestamp: number }) => w.rollBack(A, said as never)],
    ['清空这个会话', (w: World) => w.clear(A)],
    ['清空全部', (w: World) => w.clear()],
  ])('%s的一句，算完也不写进去', async (_, remove) => {
    const w = await world();
    await w.start();
    const embedded = deferred();
    w.embedder.held = embedded.promise;
    const said = await w.say(A, '删掉的');
    await vi.waitFor(() => expect(w.embedder.asked).toHaveLength(1));
    await remove(w, said);
    embedded.resolve();
    await w.say(A, '之后说的');
    await holds(w, '之后说的');
  });
});

describe('清空', () => {
  it('只清消息历史的不动向量；清空向量时历史还在的不重收', async () => {
    const w = await world();
    await w.start();
    await w.say(A, '第一句');
    await holds(w, '第一句');
    expect(await w.clear(A, ['context'])).toBeUndefined();
    await w.say(A, '第二句');
    await holds(w, '第一句', '第二句');
    expect(await w.clear(A, ['vector'])).toMatchObject({ success: true });
    await w.stop();
    await w.start();
    await w.say(A, '第三句');
    await holds(w, '第三句');
  });

  it('只清向量之后改写以前的一句，不又收回来', async () => {
    const w = await world();
    await w.start();
    const said = await w.say(A, '清掉的');
    await holds(w, '清掉的');
    await w.clear(A, ['vector']);
    await w.rewrite(A, said, '清掉的，又改写过');
    await w.say(A, '之后的');
    await holds(w, '之后的');
    await w.caughtUp();
    expect(await w.rows()).toEqual(['之后的']);
  });

  it('历史还在清的时候算完的一句，随后一起清掉', async () => {
    const w = await world();
    await w.start();
    const embedded = deferred();
    w.embedder.held = embedded.promise;
    await w.say(A, '正在算的');
    await vi.waitFor(() => expect(w.embedder.asked).toHaveLength(1));
    const clearSession = w.mem.clearSession.bind(w.mem);
    vi.spyOn(w.mem, 'clearSession').mockImplementationOnce(async id => {
      embedded.resolve();
      await holds(w, '正在算的');
      await clearSession(id);
    });
    expect(await w.clear(A)).toMatchObject({ success: true });
    await w.caughtUp();
    expect(await w.rows()).toEqual([]);
  });

  it('向量没清成的如实报；清空历史时抛错的，向量照样清', async () => {
    const w = await world();
    await w.start();
    await w.say(A, '说过的');
    await holds(w, '说过的');
    const failing = vi.spyOn(w.store, 'deleteByFilter').mockRejectedValue(new Error('删不掉'));
    expect(await w.clear(A)).toMatchObject({ success: false });
    failing.mockRestore();
    await w.say(A, '又说的');
    await holds(w, '说过的', '又说的');
    vi.spyOn(w.mem, 'clearSession').mockRejectedValueOnce(new Error('历史清不掉'));
    await expect(w.clear(A)).rejects.toThrow('历史清不掉');
    await holds(w);
  });
});

it('换到另一家记忆后端：那一家以前没收完的补上，之后说的照收', async () => {
  const other = await newBackend();
  await other.mem.saveMetadata('memory-vector', 'progress-floor', { at: 1 });
  await other.mem.saveMessage(A, { role: 'user', content: '那一家里没收完的', timestamp: 2 });
  const w = await world({ window: 1 });
  await w.start();
  await w.say(A, '原来那家里说的');
  await holds(w, '原来那家里说的');
  w.switchTo(other.mem);
  await holds(w, '那一家里没收完的', '原来那家里说的');
  await w.say(A, '换过之后说的');
  await holds(w, '那一家里没收完的', '原来那家里说的', '换过之后说的');
  // 算查询向量的途中换走：这一次从头到尾照开始时的那一家，前后句也是
  await w.write(A, '工具的结果', { role: 'tool' });
  const { embed } = w.embedder;
  const third = await newBackend();
  w.embedder.embed = async text => {
    w.switchTo(third.mem);
    w.embedder.embed = embed;
    return embed(text);
  };
  expect((await w.recall('换过之后说的')).passive).toContain('工具的结果');
  await w.stop();
  await other.stop();
  await third.stop();
});
