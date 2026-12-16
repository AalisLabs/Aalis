import { expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userProfile from '../../packages/plugin-user-profile/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const ns = 'user:profile',
  key = 'test:u',
  start = 86400000;
async function setup(config: Record<string, unknown> = {}, texts: string[] = []) {
  const app = new App({ logger: silentLogger() });
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, services });
  host.provide.use(llm, {
    id: 'sample',
    capabilities: ['chat'],
    chat: async () => ({
      content: JSON.stringify({ add: texts.map(text => ({ text, temporality: 'permanent', sourceQuote: '发言' })) }),
    }),
  } as never);
  await app.plugins.register(memoryInMemory);
  await app.plugins.register(userProfile, { extractEveryNMessages: 0, relationIncrementWitness: 0, ...config });
  const mem = host.services.use.get(memory)!;
  await mem.saveMetadata(ns, key, {
    facts: [{ id: 'f', text: '样本事实', temporality: 'permanent', observedAt: 1, updatedAt: 1 }],
    interactionCount: 7,
    relationScore: 10,
    scoreAt: start,
  });
  const inbound = () =>
    host.events.use.emit('inbound:message:archived', {
      sessionId: 's',
      incoming: { sessionId: 's', platform: 'test', userId: 'u', content: '发言' },
      archivedMessage: {
        role: 'user',
        content: '发言',
        timestamp: Date.now(),
        metadata: { platform: 'test', userId: 'u' },
      },
    });
  const clear = async (success = true) => {
    const data: HookContextMap['memory:clear'] = { scope: 'all', types: ['user-profile'], sessionId: 's', results: [] };
    await host.hooks.use.run('memory:clear', data, async () => {});
    expect(data.results).toContainEqual(expect.objectContaining({ success }));
  };
  return { app, host, mem, inbound, clear, get: mem.getMetadata.bind(mem) };
}
it('全局清空后，读过档案的旁观计数不能恢复档案', async () => {
  const { app, mem, inbound, clear, get } = await setup();
  const entered = deferred(),
    release = deferred();
  vi.spyOn(mem, 'getMetadata').mockImplementationOnce(async (...args) => {
    const old = await get(...args);
    entered.resolve();
    await release.promise;
    return old;
  });
  await inbound();
  await entered.promise;
  await clear();
  release.resolve();
  await tick();
  const doc = await get(ns, key);
  await app.stop();
  expect(doc).toBeUndefined();
});
it.each([true, false])('清空期间取得的档案在提交结束后不能写回，提交成功为 %s', async success => {
  const { app, mem, inbound, clear, get } = await setup();
  const commit = mem.commitMetadata.bind(mem);
  const read = deferred(),
    release = deferred();
  vi.spyOn(mem, 'commitMetadata').mockImplementationOnce(async ops => {
    vi.spyOn(mem, 'getMetadata').mockImplementationOnce(async (...args) => {
      const snapshot = await get(...args);
      read.resolve();
      await release.promise;
      return snapshot;
    });
    await inbound();
    await read.promise;
    if (!success) throw new Error('提交失败');
    return commit(ops);
  });
  await clear(success);
  release.resolve();
  await tick();
  const doc = await get(ns, key);
  await app.stop();
  expect(doc?.interactionCount).toBe(success ? undefined : 7);
});
it.each([
  [{ scoreAt: 0, lastInteractionAt: start }, 9.5, start],
  [{ lastInteractionAt: 0 }, 9.5, start],
  [{}, 10, start],
  [{ scoreAt: start * 2 }, 10, start * 2],
])('旁观结算采用可用的计分时间且不因时钟回退重复计时，时间字段为 %j', async (times, relationScore, scoreAt) => {
  const { app, mem, inbound } = await setup();
  const now = vi.spyOn(Date, 'now').mockReturnValue(start);
  try {
    await mem.saveMetadata(ns, key, { facts: [], relationScore: 10, ...times });
    await inbound();
    await tick();
    expect(await mem.getMetadata(ns, key)).toMatchObject({ relationScore, scoreAt });
  } finally {
    now.mockRestore();
    await app.stop();
  }
});
it('旁观增量为零，每小时一次旁观一天应扣 0.5 分', async () => {
  const { app, mem, inbound } = await setup();
  const now = vi.spyOn(Date, 'now');
  try {
    for (let hour = 1; hour <= 24; hour++) {
      now.mockReturnValue(start + hour * 3600000);
      await inbound();
      await tick();
    }
    const doc = await mem.getMetadata(ns, key);
    expect(doc?.interactionCount).toBe(31);
    expect(doc?.relationScore).toBe(9.5);
  } finally {
    now.mockRestore();
    await app.stop();
  }
});
it('档案中编号重复时，界面展示的事实仍应能按它给出的编号删除', async () => {
  const { pageHost } = await import('../fixtures/page-host.js');
  const { webuiServer } = await import('../../packages/api-webui/src/index.js');
  const { app, host, mem } = await setup();
  const pages = pageHost();
  host.provide.use(webuiServer, pages.service);
  try {
    const facts = ['甲', '乙'].map((text, i) => ({
      text,
      id: 'f',
      temporality: 'permanent',
      observedAt: 1,
      updatedAt: i + 1,
    }));
    await mem.saveMetadata(ns, key, { facts });
    await tick();
    const rows = (await pages.data('profiles', 'facts', { rowKey: key })) as { ref: string; text: string }[];
    const second = rows.find(r => r.text === '乙');
    expect(second).toBeDefined();
    expect(await pages.data('profiles', 'facts', { rowKey: key })).toEqual(rows);
    await pages.act('profiles', 'forgetFact', { rowKey: second!.ref });
    const remaining = (await pages.data('profiles', 'facts', { rowKey: key })) as { text: string }[];
    expect(remaining.map(r => r.text)).toEqual(['甲']);
  } finally {
    await app.stop();
    pages.dispose();
  }
});
it('事实上限为小数时拒绝启用插件', async () => {
  const { app } = await setup({ maxFactsPerUser: 5.5 });
  try {
    expect(app.plugins.getPlugin(userProfile.name)?.state).toBe('error');
  } finally {
    await app.stop();
  }
});
it.each([
  ['𠀀字', '𠀀字'],
  ['𠀀文字', '𠀀…'],
])('事实按码点限长，%s 写入为 %s', async (text, expected) => {
  const { app, mem, inbound } = await setup({ extractEveryNMessages: 1, maxFactCharsPerItem: 2 }, [text]);
  const now = vi.spyOn(Date, 'now').mockReturnValue(start);
  try {
    await mem.saveMessage('s', {
      role: 'user',
      content: '发言',
      timestamp: start,
      metadata: { platform: 'test', userId: 'u' },
    });
    await inbound();
    await tick();
    const doc = await mem.getMetadata(ns, key);
    const facts = doc?.facts as { text: string }[];
    expect(facts.map(f => f.text)).toEqual(['样本事实', expected]);
  } finally {
    now.mockRestore();
    await app.stop();
  }
});

it('清空先等已发出的计数落定，清空之后的新消息从零计数', async () => {
  const { app, mem, clear, inbound } = await setup();
  const entered = deferred();
  const release = deferred();
  const save = mem.saveMetadata.bind(mem);
  vi.spyOn(mem, 'saveMetadata').mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return save(...args);
  });
  await inbound();
  await entered.promise;
  const clearing = clear();
  await tick();
  release.resolve();
  await clearing;
  await tick();
  expect(await mem.getMetadata(ns, key)).toBeUndefined();
  await inbound();
  await tick();
  expect(await mem.getMetadata(ns, key)).toMatchObject({ facts: [], interactionCount: 1 });
  await app.stop();
});

it('全局删除已经落库但还没有返回时，旁观消息不能新建档案', async () => {
  const { app, mem, clear, inbound } = await setup();
  const entered = deferred();
  const release = deferred();
  const commit = mem.commitMetadata.bind(mem);
  vi.spyOn(mem, 'commitMetadata').mockImplementationOnce(async ops => {
    const result = await commit(ops);
    entered.resolve();
    await release.promise;
    return result;
  });
  const clearing = clear();
  await entered.promise;
  await inbound();
  await tick();
  release.resolve();
  await clearing;
  expect(await mem.getMetadata(ns, key)).toBeUndefined();
  await app.stop();
});

it('同一用户同时到达的旁观消息各计一次', async () => {
  const { app, mem, inbound } = await setup();
  await Promise.all([inbound(), inbound()]);
  await tick();
  expect((await mem.getMetadata(ns, key))?.interactionCount).toBe(9);
  await app.stop();
});

it.each(['触发回复', '全局清空'])('停用等%s写完，再启用后能清空档案', async action => {
  const { app, host, mem, clear, get } = await setup({ relationScoreDecayPerDay: 0 });
  const entered = deferred(),
    release = deferred();
  const hold = async () => {
    entered.resolve();
    await release.promise;
  };
  let work: Promise<unknown>;
  if (action === '触发回复') {
    vi.spyOn(mem, 'getMetadata').mockImplementationOnce(async (...args) => {
      const doc = await get(...args);
      await hold();
      return doc;
    });
    work = host.hooks.use.run(
      'agent:input:before',
      {
        message: { userId: 'u', platform: 'test', sessionId: 's', content: '发言', triggerType: 'direct' },
        signal: new AbortController().signal,
      },
      async () => {},
    );
  } else {
    const commit = mem.commitMetadata.bind(mem);
    vi.spyOn(mem, 'commitMetadata').mockImplementationOnce(async ops => {
      await hold();
      return commit(ops);
    });
    work = clear();
  }
  await entered.promise;
  const disabled = accepted(app.plugins.disable(userProfile.name)).then(async () => {
    const doc = await get(ns, key);
    await accepted(app.plugins.enable(userProfile.name));
    await clear();
    expect(await get(ns, key)).toBeUndefined();
    return doc;
  });
  await tick();
  release.resolve();
  const [doc] = await Promise.all([disabled, work]);
  expect(await get(ns, key)).toBeUndefined();
  await app.stop();
  if (action === '触发回复') expect(doc?.relationScore).toBe(11);
  else expect(doc).toBeUndefined();
});

it('停用期间一笔读取失败，仍要等同一用户排在后面的计数写完', async () => {
  const { app, mem, inbound, get } = await setup();
  const failed = deferred(),
    release = deferred();
  vi.spyOn(mem, 'getMetadata')
    .mockImplementationOnce(async () => {
      await failed.promise;
      throw new Error('读取失败');
    })
    .mockImplementationOnce(async (...args) => {
      await release.promise;
      return get(...args);
    });
  await inbound();
  await inbound();
  const disabled = accepted(app.plugins.disable(userProfile.name)).then(() => get(ns, key));
  await tick();
  failed.resolve();
  await tick();
  release.resolve();
  const doc = await disabled;
  await app.stop();
  expect(doc?.interactionCount).toBe(8);
});
