import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { estimateMsgTokens } from '../../packages/api-llm/src/index.js';
import { copyMemory, type HistoryEntry, readSince } from '../../packages/api-memory/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import history from '../../packages/plugin-memory-history/src/index.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { openFilesMemory } from '../fixtures/files-memory.js';
import { MEMORY_BACKENDS } from '../fixtures/memory-backends.js';
import { fakeSummaryLLM, setupSummary, shortening } from '../fixtures/memory-summary.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

afterEach(() => {
  vi.restoreAllMocks();
});
const [, openInMemory] = MEMORY_BACKENDS.find(([name]) => name === 'inmemory')!;
async function open<T extends { stop(): Promise<void> }>(create: () => Promise<T>) {
  const backend = await create();
  onTestFinished(backend.stop);
  return backend;
}
const msg = (timestamp: number, content = String(timestamp)) => ({ role: 'user' as const, content, timestamp });
async function setup(options: Parameters<typeof fakeSummaryLLM>[0] = {}) {
  const fake = fakeSummaryLLM(options);
  const result = await setupSummary({}, fake.model);
  onTestFinished(() => result.app.stop());
  return { ...result, fake, compress: () => result.compression.compress('s', { reason: 'manual' }) };
}
it('窗口之前只有三条，要求四条应全给', async () => {
  const { mem: m } = await open(openInMemory);
  for (let i = 1; i <= 4; i++) await m.saveMessage('s', msg(i));
  const res = await readSince(m, 's', { since: 4, lead: 4, keep: () => true });
  expect(res.lead.map(x => x.timestamp)).toEqual([1, 2, 3]);
});
it('读回消息后修改本地对象，不能改动存量', async () => {
  const { mem: m } = await open(openInMemory);
  await m.saveMessage('s', msg(1));
  (await m.getHistory('s'))[0].content = '改动';
  expect((await m.readEntries('s', { limit: 1 }))[0].message.content).toBe('1');
});
it('两轮工具调用同 id，结果应归在各自的调用下', async () => {
  const { memory: m, fake, compress } = await setup();
  let timestamp = 0;
  for (const name of ['first', 'second']) {
    await m.saveMessage('s', {
      role: 'assistant',
      content: null,
      timestamp: ++timestamp,
      toolCalls: [{ id: 'x', type: 'function', function: { name, arguments: '{}' } }],
    });
    await m.saveMessage('s', { role: 'tool', name, content: `${name}结果`, toolCallId: 'x', timestamp: ++timestamp });
  }
  await compress();
  expect(fake.text()).toContain('工具结果(first): first结果');
});
it('标题前全角井号仍须按编号保留原文', async () => {
  const { memory: m, fake, compress } = await setup({ reply: () => '摘要\n＃【保留原文】#1' });
  await m.saveMessage('s', msg(1, '保留我'));
  await m.saveMessage('s', msg(2, '长'.repeat(500)));
  await compress();
  expect(fake.text()).toContain('#1〔');
  expect([
    (await m.getMetadata('summary', 's'))?.summary,
    (await m.getHistory('s')).filter(x => x.role === 'user').map(x => x.content),
  ]).toEqual(['摘要', ['保留我']]);
});
it('历史已重读但归档尚未提交时的插入不应被归档', async () => {
  const { memory: m, compress } = await setup();
  await m.saveMessage('s', msg(2, '曾见'));
  const read = m.getHistory.bind(m);
  let n = 0;
  vi.spyOn(m, 'getHistory').mockImplementation(async (...args) => {
    const snapshot = await read(...args);
    if (++n === 2) await m.saveMessage('s', msg(1, '迟到'));
    return snapshot;
  });
  await expect(compress()).rejects.toThrow('历史被改动');
  expect(n).toBe(2);
  expect((await read('s')).map(x => x.content)).toEqual(['迟到', '曾见']);
  expect(await m.getMetadata('summary', 's')).toBeUndefined();
});
it('切换小窗口摘要模型后也不能发出装不下的续写请求', async () => {
  const { memory: m, compress, fake } = await setup({ contextLength: 8192, maxOutputTokens: 2048 });
  await m.saveMetadata('summary', 's', { summary: '旧'.repeat(10000) });
  await m.saveMessage('s', msg(1));
  await compress();
  expect(fake.requests.map(shortening), '先请模型缩短，没缩成，截下来的照样合并').toEqual([true, false]);
  for (const { messages, maxTokens } of fake.requests)
    expect(messages.reduce((sum, m) => sum + estimateMsgTokens(m), maxTokens!)).toBeLessThan(8192);
});
it('空命名空间中的键能读到，也应能列出命名空间', async () => {
  const { mem: m } = await open(openFilesMemory);
  await m.saveMetadata('', 'k', { a: 1 });
  expect(await m.getMetadata('', 'k')).toEqual({ a: 1 });
  expect(await m.listMetadataNamespaces()).toContain('');
});
it('关闭时等整批元数据提交完成', async () => {
  const { app, dir, mem: m } = await open(openFilesMemory);
  const writing = m.commitMetadata(
    Array.from({ length: 40 }, (_, i) => ({ op: 'put', namespace: 'ns', key: String(i), data: { i } })),
  );
  await app.stop();
  const written = readdirSync(join(dir, 'metadata', 'ns')).filter(x => x.endsWith('.json')).length;
  await writing;
  expect(written).toBe(40);
});
it('清空全部历史应排在已经调用的首次写入之后', async () => {
  const { mem: m } = await open(openFilesMemory);
  await Promise.all([m.saveMessage('s', msg(1)), m.clearAll()]);
  expect(await m.getHistory('s')).toEqual([]);
});
it('不同会话 id 的历史应隔离', async () => {
  const { mem: m } = await open(openFilesMemory);
  await m.saveMessage('s\ud800', msg(1, '仅第一会话可见'));
  expect(await m.getHistory('s\ud801')).toEqual([]);
  expect(await m.listSessions()).toEqual(['s\ud800']);
});
it('输出被过滤时不能用拒答覆盖原文', async () => {
  const { memory: m, compress } = await setup({ reply: () => '无法回答', finishReason: () => 'content_filter' });
  await m.saveMessage('s', msg(1, '原文'));
  await expect(compress()).rejects.toThrow('被过滤');
  expect([(await m.getMetadata('summary', 's'))?.summary, (await m.getHistory('s')).map(x => x.content)]).toEqual([
    undefined,
    ['原文'],
  ]);
});
it('比对后一个会话时，先前会话在下一页新增相邻毫秒的消息不能报告内容一致', async () => {
  const { mem: source } = await open(openInMemory);
  const { mem: target } = await open(openInMemory);
  await source.saveMessage('a', msg(1));
  await source.saveMessage('b', msg(2));
  const read = target.readEntries.bind(target);
  let added = false;
  vi.spyOn(target, 'readEntries').mockImplementation(async (id, page) => {
    if (id === 'b' && !added) {
      added = true;
      await source.saveMessage('a', msg(2));
    }
    return read(id, page);
  });
  const result = await copyMemory(source, target, { logger: silentLogger(), pageSize: 1 });
  expect((await source.getHistory('a')).length).toBe(2);
  expect((await target.getHistory('a')).length).toBe(1);
  expect(result).toMatchObject({ copied: true, mismatch: { session: 'a' } });
});
it('活跃文件已有坏行时追加应报错且保持原文件', async () => {
  const { mem: m, dir } = await open(openFilesMemory);
  await m.saveMessage('s', msg(1));
  const path = join(dir, 'messages', 's.jsonl');
  writeFileSync(path, '{\n');
  const ok = await m.saveMessage('s', msg(2)).then(
    () => true,
    () => false,
  );
  expect([ok, readFileSync(path, 'utf8')]).toEqual([false, '{\n']);
});
it('recent_messages 接受数字条数时，返回数不能超过上限', async () => {
  const { app, host, memory: m } = await setup();
  await m.saveMessage('s', msg(1, '第一条'));
  await m.saveMessage('s', msg(2, '第二条'));
  const { handlers, service } = recordTools();
  host.provide.use(tools, service);
  await app.plugins.register(history, { excludeCurrentSession: false, maxAgeMinutes: 0 });
  const query = handlers.get('recent_messages');
  if (!query) throw new Error('recent_messages 未登记');
  const result = await query({ limit: 1.5 }, toolContext({ sessionId: 's' }));
  expect(result).toContain('第二条');
  expect(result).not.toContain('第一条');
  const reads = vi.spyOn(m, 'getRecentMessagesAcrossSessions');
  for (const args of [{ limit: 0.5 }, { limit: 0 }])
    expect.soft(await query(args, toolContext({ sessionId: 's' }))).toContain('最近没有消息');
  expect(reads).not.toHaveBeenCalled();
  expect(await query({ perSessionLimit: 0.5 }, toolContext({ sessionId: 's' }))).toContain('最近没有消息');
  expect(await query({ perSessionLimit: 0 }, toolContext({ sessionId: 's' }))).toContain('第一条');
});
it('只查不存在的会话，不能永久保留每个空位置表', async () => {
  const { mem: m } = await open(openFilesMemory);
  const cache = (m as unknown as { sessions: Map<string, unknown> }).sessions;
  for (let i = 0; i < 1000; i++) await m.getHistory(`empty-${i}`);
  expect(await m.listSessions()).toEqual([]);
  expect(cache.size).toBe(0);
});
for (const [kind, title] of [
  ['copy', '每页一百条读取完整历史'],
  ['range', '逐页读取向量补收的消息'],
]) {
  it(`${title}，读取数组元素的总次数不超过消息数的两倍`, async () => {
    const { mem: m } = await open(openInMemory);
    const size = 10000;
    await m.appendEntries(
      's',
      Array.from({ length: size }, (_, i) => ({ archived: false, message: msg(i) })),
    );
    const { sessions } = m as unknown as { sessions: Map<string, HistoryEntry[]> };
    let reads = 0;
    sessions.set(
      's',
      new Proxy(sessions.get('s')!, {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
          return Reflect.get(target, key, receiver);
        },
      }),
    );
    const seen: number[] = [];
    for (;;) {
      const after = seen.at(-1);
      const page =
        kind === 'copy'
          ? (await m.readEntries('s', { after, limit: 100 })).map(e => e.message)
          : await m.getMessagesBySessionRange('s', (after ?? -1) + 1, Number.MAX_SAFE_INTEGER);
      if (!page.length) break;
      expect(page[0].timestamp).toBe(seen.length);
      seen.push(...page.map(m => m.timestamp!));
    }
    expect(seen).toEqual(Array.from({ length: size }, (_, i) => i));
    expect(reads).toBeGreaterThanOrEqual(size);
    expect(reads).toBeLessThanOrEqual(2 * size);
  });
}

it('摘要流没有给出结束块就结束时保留活跃历史', async () => {
  const { model } = fakeSummaryLLM({ stream: true });
  model.chatStream = async function* () {
    yield { contentDelta: '未完成' };
  };
  const env = await setupSummary({}, model);
  onTestFinished(() => env.app.stop());
  await env.memory.saveMessage('s', msg(1));
  await expect(env.compression.compress('s', { reason: 'manual' })).rejects.toThrow();
  expect(await env.memory.getHistory('s')).toEqual([msg(1)]);
  expect(await env.memory.getMetadata('summary', 's')).toBeUndefined();
});

it('拷贝末尾复查源时，条数与时间戳相同也能认出末条正文变化', async () => {
  const { mem: source } = await open(openInMemory);
  const { mem: target } = await open(openInMemory);
  await source.saveMessage('a', msg(1));
  await source.saveMessage('b', msg(2));
  const read = target.readEntries.bind(target);
  vi.spyOn(target, 'readEntries').mockImplementation(async (id, page) => {
    if (id === 'b') await source.replaceMessageAt('a', 1, '变动', {});
    return read(id, page);
  });
  expect(await copyMemory(source, target, { logger: silentLogger() })).toMatchObject({ mismatch: { session: 'a' } });
  expect((await target.getHistory('a'))[0].content).toBe('1');
});
