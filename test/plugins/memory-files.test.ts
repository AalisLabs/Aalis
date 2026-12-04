import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryFiles from '../../packages/plugin-memory-files/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { openFilesMemory } from '../fixtures/files-memory.js';

// ════════════════════════════════════════════════════════════
// 文件记忆：消息与元数据存成人能直接打开、搜索、手改的文件，位置向存储要（缺省 data:/memory）。
// - 消息：每个会话一个 messages/<文件名>.jsonl，一行一条（消息的全部字段，归档的带 archived: true）；新消息在末尾追加一行，
//   归档、改正文、按时间戳换与删重写整个文件：先写同目录的临时文件再换上。
// - 文件名：小写字母、数字、- 与 _ 原样，其余按 UTF-8 每个字节写成 %XX（大写十六进制），只差大小写的两个 id 不撞。
// - 元数据：每个命名空间一个 metadata/<文件名>.json，键到 { data, updatedAt }，两格缩进，同样先写临时文件再换上；一次提交写到
//   几个命名空间时逐个文件换上。
// - 不缓存，每次读文件：运行中手改，下一次读就生效。读不出的行、读不出的元数据文件报错点名，不跳过也不当作空的盖掉。
// - 同一个文件上的读与改排队：并发的追加与重写不丢；关闭时等在途的落定。
// - 不提供跨会话最近消息。
// 用真的临时目录（zz- 开头），存储是替身。
// ════════════════════════════════════════════════════════════

let opened: Awaited<ReturnType<typeof openFilesMemory>> | undefined;
afterEach(async () => {
  await opened?.stop();
  opened = undefined;
});

async function open(config?: Record<string, unknown>) {
  opened = await openFilesMemory(config);
  return opened;
}

const messagesFile = (dir: string, name: string) => join(dir, 'messages', `${name}.jsonl`);
const metadataFile = (dir: string, name: string) => join(dir, 'metadata', `${name}.json`);
/** 文件里的各行，解析成对象（跳过空行） */
const lines = (file: string): unknown[] =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
const msg = (content: string, timestamp: number): Message => ({ role: 'user', content, timestamp });
const contents = (messages: Message[]) => messages.map(m => m.content);

describe('消息文件', () => {
  it('每个会话一个 messages/<文件名>.jsonl，一行一条，存消息的全部字段（工具调用这类结构原样）；读回与存的相同，同毫秒按写入序', async () => {
    const { mem, dir } = await open();
    const turn: Message[] = [
      {
        role: 'user',
        content: '查天气',
        timestamp: 1000,
        images: ['data:image/png;base64,AAAA'],
        metadata: { platform: 'webui', senderId: 'user-a' },
      },
      {
        role: 'assistant',
        content: null,
        reasoningContent: '要查',
        toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'weather', arguments: '{"city":"占位"}' } }],
        segments: [
          { type: 'reasoning_text', content: '要查' },
          { type: 'tool_call', name: 'weather', args: { city: '占位' }, callId: 'call-1' },
        ],
        timestamp: 2000,
      },
      { role: 'tool', content: '晴', toolCallId: 'call-1', name: 'weather', timestamp: 2000 },
      {
        role: 'system',
        kind: 'event-marker',
        content: '分隔',
        timestamp: 3000,
        audios: ['data:audio/wav;base64,AAAA'],
      },
    ];
    for (const m of turn) await mem.saveMessage('s', m);

    expect(lines(messagesFile(dir, 's'))).toEqual(turn);
    expect(await mem.getHistory('s', Infinity)).toEqual(turn);
  });

  it('按时间排（同毫秒按写入序）：时间戳更早、写得更晚的排到它的位置上，读、按位置归档与完整历史都按这个次序', async () => {
    const { mem } = await open();
    for (const m of [msg('c', 30), msg('a', 10), msg('b1', 20), msg('b2', 20)]) await mem.saveMessage('s', m);

    expect(contents(await mem.getHistory('s'))).toEqual(['a', 'b1', 'b2', 'c']);
    await mem.archiveSpan('s', { count: 1, keep: [] });
    expect(contents(await mem.getHistory('s'))).toEqual(['b1', 'b2', 'c']);
    expect(contents((await mem.getFullHistory?.('s')) ?? [])).toEqual(['a', 'b1', 'b2', 'c']);
  });

  it('没给时间戳的按写入时刻补上', async () => {
    const { mem } = await open();
    const before = Date.now();
    await mem.saveMessage('s', { role: 'user', content: '没带时间戳' });
    const [saved] = await mem.getHistory('s');
    expect(saved.timestamp).toBeGreaterThanOrEqual(before);
    expect(saved.timestamp).toBeLessThanOrEqual(Date.now());
  });

  it('新消息在末尾追加一行：已有的内容一字不动，手改的排版也留着', async () => {
    const { mem, dir } = await open();
    const file = messagesFile(dir, 's');
    mkdirSync(join(dir, 'messages'));
    const handWritten = '{ "role": "user",  "content": "手写的",  "timestamp": 1000 }\n';
    writeFileSync(file, handWritten);

    await mem.saveMessage('s', msg('新的', 2000));

    const text = readFileSync(file, 'utf8');
    expect(text.startsWith(handWritten)).toBe(true);
    expect(text.slice(handWritten.length)).toBe(`${JSON.stringify(msg('新的', 2000))}\n`);
  });

  it('文件末尾没有换行（手改时删掉了）时，新的一行另起一行', async () => {
    const { mem, dir } = await open();
    const file = messagesFile(dir, 's');
    mkdirSync(join(dir, 'messages'));
    writeFileSync(file, JSON.stringify(msg('手写的', 1000)));

    await mem.saveMessage('s', msg('新的', 2000));

    expect(lines(file)).toEqual([msg('手写的', 1000), msg('新的', 2000)]);
    expect(contents(await mem.getHistory('s'))).toEqual(['手写的', '新的']);
  });

  it('归档、改正文、按时间戳换与删都重写整个文件：先写同目录的临时文件再换上，临时文件写不成时报错、原文件不动', async () => {
    const { mem, dir } = await open();
    for (const m of [msg('m0', 1000), msg('m1', 2000), msg('m2', 3000)]) await mem.saveMessage('s', m);
    const file = messagesFile(dir, 's');
    const before = readFileSync(file, 'utf8');
    // 临时文件的位置被一个目录占着，写它失败
    mkdirSync(`${file}.tmp`);

    await expect(mem.archiveSpan('s', { count: 1, keep: [] })).rejects.toThrow();
    await expect(mem.updateMessageContent?.('s', 'm', 'n')).rejects.toThrow();
    await expect(mem.replaceMessageAt?.('s', 2000, '新', {})).rejects.toThrow();
    await expect(mem.deleteMessagesByTimestamps?.('s', [3000])).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe(before);

    rmSync(`${file}.tmp`, { recursive: true });
    expect(await mem.archiveSpan('s', { count: 1, keep: [] })).toBe(1);
    expect(await mem.replaceMessageAt?.('s', 2000, '新', { k: 1 })).toBe(1);
    expect(await mem.deleteMessagesByTimestamps?.('s', [3000])).toBe(1);
    expect(lines(file)).toEqual([
      { archived: true, ...msg('m0', 1000) },
      { ...msg('新', 2000), metadata: { k: 1 } },
    ]);
    expect(readdirSync(join(dir, 'messages'))).toEqual(['s.jsonl']);
  });

  it('文件名用 id 转义：小写字母、数字、- 与 _ 原样，其余（含大写字母、. : %）按 UTF-8 每个字节写成 %XX；只差大小写的两个 id 不撞', async () => {
    const { mem, dir } = await open();
    const names: Record<string, string> = {
      'a-b_1': 'a-b_1',
      A: '%41',
      a: 'a',
      'x.Y:z%': 'x%2E%59%3Az%25',
      中: '%E4%B8%AD',
    };
    for (const id of Object.keys(names)) await mem.saveMessage(id, msg(id, 1000));

    expect(readdirSync(join(dir, 'messages')).toSorted()).toEqual(
      Object.values(names)
        .map(name => `${name}.jsonl`)
        .toSorted(),
    );
    for (const id of Object.keys(names)) expect(contents(await mem.getHistory(id))).toEqual([id]);

    await mem.saveMetadata('user:Profile', 'k', { v: 1 });
    expect(readdirSync(join(dir, 'metadata'))).toEqual(['user%3A%50rofile.json']);
  });

  it('不缓存：运行中手改消息文件，下一次读就生效；删掉文件即没有消息', async () => {
    const { mem, dir } = await open();
    for (const m of [msg('m0', 1000), msg('m1', 2000)]) await mem.saveMessage('s', m);
    await mem.archiveSpan('s', { count: 1, keep: [] });
    expect(contents(await mem.getHistory('s'))).toEqual(['m1']);
    const file = messagesFile(dir, 's');

    writeFileSync(file, readFileSync(file, 'utf8').replace('"archived":true,', '').replace('"m1"', '"改过的"'));
    expect(contents(await mem.getHistory('s'))).toEqual(['m0', '改过的']);

    rmSync(file);
    expect(await mem.getHistory('s')).toEqual([]);
  });

  it('一行读不出（不是 JSON、不是对象、没有数字 timestamp）时报错点名文件与行号，不跳过，改动也不写', async () => {
    const { mem, dir } = await open();
    await mem.saveMessage('s', msg('m0', 1000));
    const file = messagesFile(dir, 's');

    for (const bad of ['{"role":"user"', '[1]', '{"role":"user","content":"x","timestamp":"1000"}']) {
      const text = `${JSON.stringify(msg('m0', 1000))}\n\n${bad}\n`;
      writeFileSync(file, text);
      const named = `消息文件 ${file} 第 3 行不是带数字 timestamp 的 JSON 对象`;
      await expect(mem.getHistory('s')).rejects.toThrow(named);
      await expect(mem.archiveSpan('s', { count: 1, keep: [] })).rejects.toThrow(named);
      expect(readFileSync(file, 'utf8')).toBe(text);
    }
  });

  it('范围查询（含归档，按时间，限条数，按角色与 kind 筛）、按时间戳删、清一个会话与清全部', async () => {
    const { mem, dir } = await open({ rangeQueryLimit: 2 });
    const messages: Message[] = [
      msg('m0', 1000),
      { role: 'assistant', content: 'm1', timestamp: 2000 },
      msg('m2', 3000),
      { role: 'system', kind: 'event-marker', content: 'k', timestamp: 3500 },
    ];
    for (const m of messages) await mem.saveMessage('s', m);
    await mem.archiveSpan('s', { count: 1, keep: [] });

    expect(contents((await mem.getMessagesBySessionRange?.('s', 0, 9999)) ?? [])).toEqual(['m0', 'm1']);
    expect(
      contents((await mem.getMessagesBySessionRange?.('s', 1500, 9999, ['user', 'system'], ['event-marker'])) ?? []),
    ).toEqual(['m2']);

    expect(await mem.deleteMessagesByTimestamps?.('s', [2000, 9999])).toBe(1);
    expect(contents((await mem.getFullHistory?.('s', Infinity)) ?? [])).toEqual(['m0', 'm2', 'k']);

    await mem.saveMessage('t', msg('别的会话', 1000));
    await mem.clearSession('s');
    await mem.clearSession('none');
    expect(readdirSync(join(dir, 'messages'))).toEqual(['t.jsonl']);
    await mem.clearAll?.();
    expect(readdirSync(join(dir, 'messages'))).toEqual([]);
    expect(await mem.getHistory('t')).toEqual([]);
  });

  it('不提供跨会话最近消息', async () => {
    const { mem } = await open();
    expect(mem.getRecentMessagesAcrossSessions).toBeUndefined();
  });

  it('同一个文件上的读与改排队：并发的追加与重写一条不丢，按调用的先后生效', async () => {
    const { mem } = await open();
    const saves = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => mem.saveMessage('s', msg(`m${from + i}`, 1000 * (from + i + 1))));

    await Promise.all([
      ...saves(0, 10),
      mem.archiveSpan('s', { count: 5, keep: [] }),
      ...saves(10, 20),
      mem.updateMessageContent?.('s', 'm7', 'M7'),
      ...saves(20, 30),
    ]);

    const all = Array.from({ length: 30 }, (_, i) => (i === 7 ? 'M7' : `m${i}`));
    expect(contents((await mem.getFullHistory?.('s', Infinity)) ?? [])).toEqual(all);
    expect(contents(await mem.getHistory('s', Infinity))).toEqual(all.slice(5));
  });

  it('关闭时等在途的写入落定', async () => {
    const { mem, dir, app } = await open();
    const pending = mem.saveMessage('s', msg('最后一条', 1000));

    await app.stop();

    expect(readFileSync(messagesFile(dir, 's'), 'utf8')).toContain('最后一条');
    await pending;
  });
});

describe('元数据文件', () => {
  it('每个命名空间一个 metadata/<文件名>.json：键到 { data, updatedAt }，两格缩进；不缓存，手改下一次读就生效', async () => {
    const { mem, dir } = await open();
    const before = Date.now();
    await mem.commitMetadata([
      { op: 'put', namespace: 'user:profile', key: 'onebot:u1', data: { facts: ['喜欢猫'] } },
      { op: 'put', namespace: 'user:profile', key: 'onebot:u2', data: { facts: [] } },
    ]);
    const file = metadataFile(dir, 'user%3Aprofile');
    const text = readFileSync(file, 'utf8');
    const parsed = JSON.parse(text);
    expect(text).toBe(`${JSON.stringify(parsed, null, 2)}\n`);
    expect(Object.keys(parsed)).toEqual(['onebot:u1', 'onebot:u2']);
    expect(parsed['onebot:u1']).toEqual({ data: { facts: ['喜欢猫'] }, updatedAt: expect.any(Number) });
    expect(parsed['onebot:u1'].updatedAt).toBeGreaterThanOrEqual(before);

    writeFileSync(
      file,
      JSON.stringify({
        'onebot:u1': { data: { facts: ['喜欢狗'] }, updatedAt: 5 },
        'onebot:u3': { data: { facts: ['手加的'] } },
      }),
    );
    expect(await mem.getMetadata('user:profile', 'onebot:u1')).toEqual({ facts: ['喜欢狗'] });
    expect(await mem.getMetadata('user:profile', 'onebot:u2')).toBeUndefined();
    expect(await mem.listMetadata('user:profile')).toEqual([
      { key: 'onebot:u1', data: { facts: ['喜欢狗'] }, updatedAt: 5 },
      { key: 'onebot:u3', data: { facts: ['手加的'] }, updatedAt: 0 },
    ]);
  });

  it('同一命名空间的并发写入排队，一条不丢；一批在一个命名空间里一次换上，并发读看不到中间态；列出时按 key 升序', async () => {
    const { mem } = await open();
    await Promise.all(Array.from({ length: 20 }, (_, i) => mem.saveMetadata('ns', `k${i}`, { i })));
    const keys = Array.from({ length: 20 }, (_, i) => `k${i}`).toSorted();
    expect(await mem.listMetadataKeys?.('ns')).toEqual(keys);
    expect((await mem.listMetadata('ns')).map(e => e.key)).toEqual(keys);

    const batch = Array.from({ length: 5 }, (_, i) => ({
      op: 'put' as const,
      namespace: 'tear',
      key: `t${i}`,
      data: {},
    }));
    const inflight = mem.commitMetadata(batch);
    const during = await mem.listMetadata('tear');
    await inflight;
    expect([0, 5]).toContain(during.length);
    expect((await mem.listMetadata('tear')).map(e => e.key)).toEqual(['t0', 't1', 't2', 't3', 't4']);
  });

  it('删除、覆盖写与删掉不存在的键；没有改动时不建文件', async () => {
    const { mem, dir } = await open();
    await mem.deleteMetadata('none', 'k');
    await mem.commitMetadata([]);
    await mem.archiveSpan('none', { count: 1, keep: [] });
    await mem.deleteMessagesByTimestamps?.('none', [1000]);
    await mem.updateMessageContent?.('none', 'a', 'b');
    expect(readdirSync(dir)).toEqual([]);

    await mem.saveMetadata('ns', 'old', { v: 0 });
    await mem.commitMetadata([
      { op: 'put', namespace: 'ns', key: 'a', data: { v: 1 } },
      { op: 'put', namespace: 'ns', key: 'a', data: { v: 2 } },
      { op: 'del', namespace: 'ns', key: 'old' },
    ]);
    expect(await mem.listMetadataKeys?.('ns')).toEqual(['a']);
    expect(await mem.getMetadata('ns', 'a')).toEqual({ v: 2 });
    await mem.deleteMetadata('ns', 'a');
    expect(await mem.listMetadata('ns')).toEqual([]);
  });

  it('一次提交写到几个命名空间时逐个文件换上：出错的那个与之后的不动，之前的已换上', async () => {
    const { mem, dir } = await open();
    await mem.saveMetadata('b', 'k', { v: 0 });
    const broken = metadataFile(dir, 'b');
    writeFileSync(broken, '{ 坏的');

    await expect(
      mem.commitMetadata([
        { op: 'put', namespace: 'a', key: 'k', data: { v: 1 } },
        { op: 'put', namespace: 'b', key: 'k', data: { v: 1 } },
        { op: 'put', namespace: 'c', key: 'k', data: { v: 1 } },
      ]),
    ).rejects.toThrow(`元数据文件 ${broken} 不是 JSON 对象`);
    expect(await mem.getMetadata('a', 'k')).toEqual({ v: 1 });
    expect(await mem.getMetadata('c', 'k')).toBeUndefined();
    expect(readFileSync(broken, 'utf8')).toBe('{ 坏的');
  });

  it('元数据文件不是 JSON 对象时，读写这个命名空间都报错点名文件，不当作空的盖掉', async () => {
    const { mem, dir } = await open();
    await mem.saveMetadata('ns', 'k', { v: 0 });
    const file = metadataFile(dir, 'ns');
    writeFileSync(file, '[1,2]');
    const named = `元数据文件 ${file} 不是 JSON 对象`;

    await expect(mem.getMetadata('ns', 'k')).rejects.toThrow(named);
    await expect(mem.listMetadata('ns')).rejects.toThrow(named);
    await expect(mem.listMetadataKeys?.('ns')).rejects.toThrow(named);
    await expect(mem.saveMetadata('ns', 'k', { v: 1 })).rejects.toThrow(named);
    expect(readFileSync(file, 'utf8')).toBe('[1,2]');
  });

  it('不可序列化的载荷整批不生效，几个命名空间都不动；值按调用那一刻定下', async () => {
    const { mem } = await open();
    await mem.saveMetadata('ns', 'pre', { keep: true });
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(
      mem.commitMetadata([
        { op: 'put', namespace: 'ns', key: 'a', data: { ok: 1 } },
        { op: 'put', namespace: 'other', key: 'b', data: circular },
        { op: 'del', namespace: 'ns', key: 'pre' },
      ]),
    ).rejects.toThrow();
    expect(await mem.listMetadataKeys?.('ns')).toEqual(['pre']);
    expect(await mem.listMetadataKeys?.('other')).toEqual([]);

    const live: Record<string, unknown> = { v: 'original' };
    const saving = mem.saveMetadata('ns', 'live', live);
    live.v = 'mutated';
    await saving;
    expect(await mem.getMetadata('ns', 'live')).toEqual({ v: 'original' });
  });
});

describe('存放位置', () => {
  const apps: App[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** 经插件激活，存储的解析换成 resolve；交回应用与它此刻选中的 memory */
  async function activate(config: Record<string, unknown>, resolve: StorageService['resolveLocalPath']) {
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    app.bind({ provide }).provide.use(storage, { resolveLocalPath: resolve } as unknown as StorageService);
    await app.plugins.register(memoryFiles, config);
    return { app, mem: app.bind({ services }).services.use.get(memory) as MemoryService | undefined };
  }

  it('缺省（含留空）向存储要 data:/memory 的本机路径（写），配置 path 时按存储地址解析它；文件落在交回的目录下', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zz-memory-files-location-'));
    dirs.push(dir);
    const asked: unknown[] = [];
    const resolve = async (uri: string, access?: string) => {
      asked.push([uri, access]);
      return dir;
    };

    const { mem } = await activate({}, resolve);
    await activate({ path: '  ' }, resolve);
    await activate({ path: 'data/elsewhere' }, resolve);
    await mem?.saveMessage('s', msg('m0', 1000));

    expect(asked).toEqual([
      ['data:/memory', 'write'],
      ['data:/memory', 'write'],
      ['data:/elsewhere', 'write'],
    ]);
    expect(readdirSync(join(dir, 'messages'))).toEqual(['s.jsonl']);
  });

  it('path 写成本机路径时拒绝激活，报配置错误', async () => {
    const { app, mem } = await activate({ path: '/private/tmp/zz-memory' }, async () => {
      throw new Error('不该走到解析');
    });

    const failure = app.plugins.getStatus().find(e => e.instanceId === memoryFiles.name)?.failure;
    expect((failure as Error | undefined)?.name).toBe('ConfigError');
    expect(mem).toBeUndefined();
  });

  it('存储解析不了时激活失败，报错写明地址与原因，不提供 memory', async () => {
    const { app, mem } = await activate({}, async () => {
      throw new Error('没有这个根');
    });

    const failure = app.plugins.getStatus().find(e => e.instanceId === memoryFiles.name)?.failure;
    expect((failure as Error | undefined)?.message).toBe(
      '无法解析存放位置 data:/memory（检查配置项 path）：没有这个根',
    );
    expect(mem).toBeUndefined();
  });
});
