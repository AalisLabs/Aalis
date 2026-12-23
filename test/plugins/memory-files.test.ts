import { hash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { type FileHandle, mkdir, open as openFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { copyMemory } from '../../packages/api-memory/src/copy.js';
import { isStoredMessage, type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryFiles from '../../packages/plugin-memory-files/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import { isTextError, resolveText } from '../../packages/schema-i18n/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { openForTest as open, openFilesMemory } from '../fixtures/files-memory.js';
import { fakeSummaryLLM, setupSummary } from '../fixtures/memory-summary.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 文件记忆：消息与元数据存成人能直接打开、搜索、手改的文件，位置向存储要（缺省 data:/memory）。
// - 消息：每个会话两个文件，一行一条（消息存下的那些字段，见 api-memory 的 storedMessage）。messages/<文件名>.jsonl 放没归档的，新消息在末尾追加一行；
//   archive/<文件名>.jsonl 放归档的（不带 archived 标记），归档时把这一段追加到末尾，活跃文件整份换上。完整历史按时间、同毫秒的
//   归档文件里的在前：同一毫秒的一组里先留下、后归档的，在前面那条也归档之前带 archived: true 留在活跃文件，排出的就是写入序。
//   改正文、按时间戳换与删碰到哪个文件重写哪个：只换改到的行，别的行一字不动；先写同目录的临时文件再换上。
// - 文件名：空串用 ~，含落单代理项的 id 用 ~ 后接 UTF-16LE 十六进制。其余按 UTF-8 转义，小写字母、数字、- 与 _ 原样。
// - 元数据：一条一个文件 metadata/<命名空间的文件名>/<键的文件名>.json，内容是 { data, updatedAt }，两格缩进，同样先写临时文件再
//   换上；读一条只读它的文件，写一条只写它的文件。一次提交按次序一条条写，出错即停。
// - 内存里只留两个文件的位置表（各行的时间、位置与几个标记），消息按位置只读要的那几行。用之前核文件的 inode、大小与修改
//   时间，运行中手改，下一次读就生效。消息行损坏或直接读取损坏的元数据时报错。listMetadata 遇到损坏的条目会告警并跳过。
// - 同一个会话上的读与改排队：并发的追加、重写与读按调用的先后生效；关闭时等在途的落定。
// - 跨会话最近消息列 messages/ 下的活跃文件。
// 用真的临时目录（zz- 开头），存储是替身。各种读法与内存后端（同一契约的另一份实现）逐项对照。
// ════════════════════════════════════════════════════════════

const tempFile = (file: string) => join(dirname(file), `${hash('sha256', basename(file))}.tmp`);

/** 在已有的目录上另开一个实例（另一个应用）：内存里什么都没有，全从文件读 */
async function reopen(dir: string, config: Record<string, unknown> = {}): Promise<{ mem: MemoryService; app: App }> {
  const app = new App({ logger: silentLogger() });
  app.bind({ provide }).provide.use(storage, { resolveLocalPath: async () => dir } as unknown as StorageService);
  await app.plugins.register(memoryFiles, config);
  const mem = app.bind({ services }).services.use.get(memory);
  if (!mem) throw new Error('memory 服务未就绪');
  return { mem, app };
}

const messagesFile = (dir: string, name: string) => join(dir, 'messages', `${name}.jsonl`);
const archiveFile = (dir: string, name: string) => join(dir, 'archive', `${name}.jsonl`);
const metadataFile = (dir: string, namespace: string, key: string) => join(dir, 'metadata', namespace, `${key}.json`);
/** 文件里的各行，解析成对象（跳过空行） */
const lines = (file: string): unknown[] =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
const msg = (content: string, timestamp: number): Message => ({ role: 'user', content, timestamp });
const contents = (messages: Message[]) => messages.map(m => m.content);

describe('消息文件', () => {
  it('每个会话一个 messages/<文件名>.jsonl，一行一条，存消息存下的那些字段（工具调用这类结构原样，图片与音频不存）；读回与存的相同，同毫秒按写入序', async () => {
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
    const stored = turn.map(({ images: _images, audios: _audios, ...m }) => m);

    expect(lines(messagesFile(dir, 's'))).toEqual(stored);
    expect(await mem.getHistory('s', Infinity)).toEqual(stored);
  });

  it('按时间排（同毫秒按写入序）：时间戳更早、写得更晚的排到它的位置上，读、按位置归档与完整历史都按这个次序', async () => {
    const { mem } = await open();
    for (const m of [msg('c', 30), msg('a', 10), msg('b1', 20), msg('b2', 20)]) await mem.saveMessage('s', m);

    expect(contents(await mem.getHistory('s'))).toEqual(['a', 'b1', 'b2', 'c']);
    await mem.archiveSpan('s', { count: 1, keep: [] });
    expect(contents(await mem.getHistory('s'))).toEqual(['b1', 'b2', 'c']);
    expect(contents(await mem.getFullHistory('s'))).toEqual(['a', 'b1', 'b2', 'c']);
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

  it('文件末尾没有换行（手改时删掉了）时，新的一行另起一行；追加到归档文件时也一样', async () => {
    const { mem, dir } = await open();
    const file = messagesFile(dir, 's');
    mkdirSync(join(dir, 'messages'));
    mkdirSync(join(dir, 'archive'));
    writeFileSync(file, JSON.stringify(msg('手写的', 1000)));
    writeFileSync(archiveFile(dir, 's'), JSON.stringify(msg('手写的归档', 500)));

    await mem.saveMessage('s', msg('新的', 2000));
    expect(lines(file)).toEqual([msg('手写的', 1000), msg('新的', 2000)]);
    expect(contents(await mem.getHistory('s'))).toEqual(['手写的', '新的']);

    // 位置表已建好：追加的行并进表时，起点算上补的换行
    expect(contents(await mem.getFullHistory('s'))).toEqual(['手写的归档', '手写的', '新的']);
    await mem.archiveSpan('s', { count: 1, keep: [] });
    expect(lines(archiveFile(dir, 's'))).toEqual([msg('手写的归档', 500), msg('手写的', 1000)]);
    expect(contents(await mem.getFullHistory('s'))).toEqual(['手写的归档', '手写的', '新的']);
  });

  /** 下一次追加只写下一半就报磁盘已满；stuck 时截断文件也报错 */
  async function fillDisk(dir: string, stuck = false) {
    const handle = await openFile(join(dir, 'zz-handle'), 'a');
    const proto: FileHandle = Object.getPrototypeOf(handle);
    await handle.close();
    onTestFinished(() => void vi.restoreAllMocks());
    vi.spyOn(proto, 'appendFile').mockImplementationOnce(async function (this: FileHandle, data) {
      const bytes = Buffer.from(data as string);
      await this.write(bytes.subarray(0, bytes.length / 2));
      throw new Error('ENOSPC: no space left on device, write');
    });
    if (stuck) vi.spyOn(proto, 'truncate').mockRejectedValueOnce(new Error('EIO: i/o error, ftruncate'));
  }

  it.each<[string, (mem: MemoryService) => Promise<unknown>]>([
    ['记一条', mem => mem.saveMessage('s', msg('写不下的', 5000))],
    [
      '拷贝写入',
      mem =>
        mem.appendEntries('s', [
          { message: msg('写不下的一', 5000), archived: false },
          { message: msg('写不下的二', 6000), archived: false },
        ]),
    ],
    ['归档', mem => mem.archiveSpan('s', { count: 2, keep: [] })],
    ['取消归档', mem => mem.restoreArchived('s', { after: Infinity, at: [1000] })],
  ])('%s时追加到一半磁盘满了：报错，两个文件都是追加之前的样子，腾出地方之后照常读写', async (_, write) => {
    const { mem, dir } = await open();
    for (const m of [msg('m0', 1000), msg('m1', 2000), msg('m2', 3000), msg('m3', 4000)]) await mem.saveMessage('s', m);
    await mem.archiveSpan('s', { count: 1, keep: [] });
    const texts = () => [messagesFile(dir, 's'), archiveFile(dir, 's')].map(file => readFileSync(file, 'utf8'));
    const before = texts();
    await fillDisk(dir);
    await expect(write(mem)).rejects.toThrow('ENOSPC');
    expect(texts()).toEqual(before);

    await mem.saveMessage('s', msg('后一条', 7000));
    expect(contents(await mem.getFullHistory('s'))).toEqual(['m0', 'm1', 'm2', 'm3', '后一条']);
    expect(
      contents((await mem.getRecentMessagesAcrossSessions({ limit: 1, roles: ['user'] })).map(r => r.message)),
    ).toEqual(['后一条']);
  });

  it('追加到一半失败、又截不回去：报错写明文件、两次的原因与末尾可能有半行，写失败的错误放在 cause 里', async () => {
    const { mem, dir } = await open();
    await mem.saveMessage('s', msg('m0', 1000));
    await fillDisk(dir, true);
    const err = await mem.saveMessage('s', msg('写不下的', 2000)).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(isTextError(err)).toBe(true);
    for (const part of [messagesFile(dir, 's'), 'ENOSPC', 'EIO', '末尾可能有半行'])
      expect(err?.message).toContain(part);
    expect((err?.cause as Error).message).toContain('ENOSPC');
  });

  it('归档把这一段追加到 archive/<文件名>.jsonl（不带 archived 标记），活跃文件整份换上；活跃文件换不上时报错，归档文件截回原样、两边都不动', async () => {
    const { mem, dir } = await open();
    for (const m of [msg('m0', 1000), msg('m1', 2000), msg('m2', 3000), msg('m3', 4000)]) await mem.saveMessage('s', m);
    const active = messagesFile(dir, 's');
    const archive = archiveFile(dir, 's');

    expect(await mem.archiveSpan('s', { count: 1, keep: [] })).toBe(1);
    expect(lines(archive)).toEqual([msg('m0', 1000)]);
    expect(lines(active)).toEqual([msg('m1', 2000), msg('m2', 3000), msg('m3', 4000)]);

    const texts = () => [readFileSync(active, 'utf8'), readFileSync(archive, 'utf8')];
    const before = texts();
    // 临时文件的位置被一个目录占着，写它失败
    mkdirSync(tempFile(active));
    await expect(mem.archiveSpan('s', { count: 2, keep: [] })).rejects.toThrow();
    expect(texts()).toEqual(before);
    expect(contents(await mem.getHistory('s'))).toEqual(['m1', 'm2', 'm3']);
    expect(contents(await mem.getFullHistory('s'))).toEqual(['m0', 'm1', 'm2', 'm3']);

    rmSync(tempFile(active), { recursive: true });
    expect(await mem.archiveSpan('s', { count: 2, keep: [] })).toBe(2);
    expect(lines(archive)).toEqual([msg('m0', 1000), msg('m1', 2000), msg('m2', 3000)]);
    expect(lines(active)).toEqual([msg('m3', 4000)]);
  });

  it('取消归档把这几条追加到活跃文件，再从归档文件删掉；归档文件换不上时报错，活跃文件截回原样、两边都不动', async () => {
    const { mem, dir } = await open();
    for (const m of [msg('m0', 1000), msg('m1', 2000), msg('m2', 3000)]) await mem.saveMessage('s', m);
    await mem.archiveSpan('s', { count: 3, keep: [] });
    const active = messagesFile(dir, 's');
    const archive = archiveFile(dir, 's');
    const texts = () => [readFileSync(active, 'utf8'), readFileSync(archive, 'utf8')];
    const before = texts();

    mkdirSync(tempFile(archive));
    await expect(mem.restoreArchived('s', { after: Infinity, at: [2000] })).rejects.toThrow();
    expect(texts()).toEqual(before);
    expect(await mem.getHistory('s')).toEqual([]);

    rmSync(tempFile(archive), { recursive: true });
    expect(await mem.restoreArchived('s', { after: Infinity, at: [2000] })).toBe(1);
    expect(lines(archive)).toEqual([msg('m0', 1000), msg('m2', 3000)]);
    expect(lines(active)).toEqual([msg('m1', 2000)]);
  });

  it('改正文、按时间戳换与删碰到哪个文件重写哪个：先写同目录的临时文件再换上，写不成时报错、原文件不动', async () => {
    const { mem, dir } = await open();
    for (const m of [msg('m0', 1000), msg('m1', 2000), msg('m2', 3000), msg('m3', 4000)]) await mem.saveMessage('s', m);
    await mem.archiveSpan('s', { count: 2, keep: [] });
    const active = messagesFile(dir, 's');
    const archive = archiveFile(dir, 's');
    const texts = () => [readFileSync(active, 'utf8'), readFileSync(archive, 'utf8')];
    const before = texts();
    mkdirSync(tempFile(active));
    mkdirSync(tempFile(archive));

    await expect(mem.updateMessageContent('s', 'm', 'n')).rejects.toThrow();
    await expect(mem.replaceMessageAt('s', 1000, '新', {})).rejects.toThrow();
    await expect(mem.replaceMessageAt('s', 3000, '新', {})).rejects.toThrow();
    await expect(mem.deleteMessagesByTimestamps('s', [2000])).rejects.toThrow();
    await expect(mem.deleteMessagesByTimestamps('s', [4000])).rejects.toThrow();
    expect(texts()).toEqual(before);

    rmSync(tempFile(active), { recursive: true });
    rmSync(tempFile(archive), { recursive: true });
    expect(await mem.replaceMessageAt('s', 1000, '新', { k: 1 })).toBe(1);
    expect(readFileSync(active, 'utf8')).toBe(before[0]);
    expect(await mem.deleteMessagesByTimestamps('s', [4000])).toBe(1);
    expect(lines(archive)).toEqual([{ ...msg('新', 1000), metadata: { k: 1 } }, msg('m1', 2000)]);
    expect(lines(active)).toEqual([msg('m2', 3000)]);
    expect(readdirSync(join(dir, 'messages'))).toEqual(['s.jsonl']);
    expect(readdirSync(join(dir, 'archive'))).toEqual(['s.jsonl']);

    // 删掉的归档行连同它的换行一起删
    expect(await mem.deleteMessagesByTimestamps('s', [2000])).toBe(1);
    expect(readFileSync(archive, 'utf8')).toBe(`${JSON.stringify({ ...msg('新', 1000), metadata: { k: 1 } })}\n`);
  });

  it('两个文件都改到时先换归档文件：活跃文件写不成时报错，归档文件已换上', async () => {
    const { mem, dir } = await open();
    for (const m of [msg('m0', 1000), msg('m1', 2000), msg('m2', 3000), msg('m3', 4000)]) await mem.saveMessage('s', m);
    await mem.archiveSpan('s', { count: 2, keep: [] });
    const active = messagesFile(dir, 's');
    mkdirSync(tempFile(active));

    await expect(mem.deleteMessagesByTimestamps('s', [1000, 3000])).rejects.toThrow();
    expect(lines(archiveFile(dir, 's'))).toEqual([msg('m1', 2000)]);
    expect(lines(active)).toEqual([msg('m2', 3000), msg('m3', 4000)]);
  });

  it('表建过之后追加、归档的行按字节记位置：多字节的正文读回、归档与改写都对', async () => {
    const { mem, dir } = await open();
    await mem.saveMessage('s', msg('第一条', 1000));
    // 两个文件的表都建好，之后的追加与归档并进表
    expect(contents(await mem.getFullHistory('s'))).toEqual(['第一条']);
    await mem.saveMessage('s', msg('中文的第二条', 2000));
    await mem.saveMessage('s', msg('第三条', 3000));
    expect(contents(await mem.getHistory('s'))).toEqual(['第一条', '中文的第二条', '第三条']);

    expect(await mem.archiveSpan('s', { count: 2, keep: [] })).toBe(2);
    expect(await mem.replaceMessageAt('s', 3000, '改过的', {})).toBe(1);
    expect(contents(await mem.getFullHistory('s'))).toEqual(['第一条', '中文的第二条', '改过的']);
    expect(lines(archiveFile(dir, 's'))).toEqual([msg('第一条', 1000), msg('中文的第二条', 2000)]);
  });

  it('改正文与按时间戳换不动行上的归档标记：活跃文件里带 archived: true 的改过之后仍带着', async () => {
    const { mem, dir } = await open();
    for (const m of [msg('k1', 2000), msg('m1', 2000), msg('k2', 2000), msg('m2', 3000)]) await mem.saveMessage('s', m);
    await mem.archiveSpan('s', { count: 3, keep: [1] });
    const active = messagesFile(dir, 's');

    expect(await mem.updateMessageContent('s', 'k2', 'u2')).toBe(1);
    expect(lines(active)).toEqual([msg('m1', 2000), { archived: true, ...msg('u2', 2000) }, msg('m2', 3000)]);
    expect(await mem.replaceMessageAt('s', 2000, '换', {})).toBe(3);
    expect(lines(active)).toEqual([
      { ...msg('换', 2000), metadata: {} },
      { archived: true, ...msg('换', 2000), metadata: {} },
      msg('m2', 3000),
    ]);
    expect(contents(await mem.getHistory('s'))).toEqual(['换', 'm2']);
  });

  it('重写只换改到的行：别的行一字不动、次序不变（手改的排版、晚到的行留在原处）', async () => {
    const { mem, dir } = await open();
    const file = messagesFile(dir, 's');
    mkdirSync(join(dir, 'messages'));
    const m2 = `${JSON.stringify(msg('m2', 2000))}\n`;
    const handWritten = '{ "role": "user",  "content": "手写的",  "timestamp": 3000 }\n';
    const m4 = `${JSON.stringify(msg('m4', 4000))}\n`;
    const late = `${JSON.stringify(msg('晚到的', 1000))}\n`;
    writeFileSync(file, m2 + handWritten + m4 + late);

    expect(await mem.replaceMessageAt('s', 4000, '新', {})).toBe(1);
    const replaced = `${JSON.stringify({ ...msg('m4', 4000), content: '新', metadata: {} })}\n`;
    expect(readFileSync(file, 'utf8')).toBe(m2 + handWritten + replaced + late);

    expect(await mem.archiveSpan('s', { count: 2, keep: [] })).toBe(2);
    expect(readFileSync(file, 'utf8')).toBe(handWritten + replaced);
    expect(lines(archiveFile(dir, 's'))).toEqual([msg('晚到的', 1000), msg('m2', 2000)]);
    expect(contents(await mem.getFullHistory('s'))).toEqual(['晚到的', 'm2', '手写的', '新']);
  });

  it('同一毫秒的一组里先留下、后归档的带 archived: true 留在活跃文件，完整历史照写入序；前面那条也归档之后一并搬走', async () => {
    const { mem, dir } = await open();
    for (const m of [msg('k1', 2000), msg('m1', 2000), msg('k2', 2000), msg('m2', 3000)]) await mem.saveMessage('s', m);

    expect(await mem.archiveSpan('s', { count: 3, keep: [1] })).toBe(2);
    expect(lines(archiveFile(dir, 's'))).toEqual([msg('k1', 2000)]);
    expect(lines(messagesFile(dir, 's'))).toEqual([
      msg('m1', 2000),
      { archived: true, ...msg('k2', 2000) },
      msg('m2', 3000),
    ]);
    expect(contents(await mem.getHistory('s'))).toEqual(['m1', 'm2']);
    expect(contents(await mem.getFullHistory('s'))).toEqual(['k1', 'm1', 'k2', 'm2']);
    expect(contents(await mem.getMessagesBySessionRange('s', 2000, 2000))).toEqual(['k1', 'm1', 'k2']);

    expect(await mem.archiveSpan('s', { count: 1, keep: [] })).toBe(1);
    expect(lines(archiveFile(dir, 's'))).toEqual([msg('k1', 2000), msg('m1', 2000), msg('k2', 2000)]);
    expect(lines(messagesFile(dir, 's'))).toEqual([msg('m2', 3000)]);
    expect(contents(await mem.getFullHistory('s'))).toEqual(['k1', 'm1', 'k2', 'm2']);
  });

  it('归档的几条都要留在活跃文件里时，不碰归档文件', async () => {
    const { mem, dir } = await open();
    for (const m of [msg('m1', 2000), msg('k1', 2000)]) await mem.saveMessage('s', m);
    expect(await mem.archiveSpan('s', { count: 2, keep: [0] })).toBe(1);
    expect(existsSync(archiveFile(dir, 's'))).toBe(false);
  });

  it('文件名用 id 转义（会话 id、命名空间与键都是）：小写字母、数字、- 与 _ 原样，其余（含大写字母、. : %）按 UTF-8 每个字节写成 %XX；只差大小写的两个 id 不撞', async () => {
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

    await mem.saveMetadata('user:Profile', 'onebot:U1', { v: 1 });
    expect(readdirSync(join(dir, 'metadata'))).toEqual(['user%3A%50rofile']);
    expect(readdirSync(join(dir, 'metadata', 'user%3A%50rofile'))).toEqual(['onebot%3A%551.json']);
  });

  it('手改：活跃文件、归档文件改了下一次读就生效；把一行从归档文件挪回活跃文件即放回活跃历史；删掉文件即没有', async () => {
    const { mem, dir } = await open();
    for (const m of [msg('m0', 1000), msg('m1', 2000), msg('m2', 3000)]) await mem.saveMessage('s', m);
    await mem.archiveSpan('s', { count: 1, keep: [] });
    // 先读一遍：两个文件都建好位置表
    expect(contents(await mem.getHistory('s'))).toEqual(['m1', 'm2']);
    expect(contents(await mem.getFullHistory('s'))).toEqual(['m0', 'm1', 'm2']);
    const active = messagesFile(dir, 's');
    const archive = archiveFile(dir, 's');

    // 活跃文件改得一样长，归档文件改长了
    writeFileSync(active, readFileSync(active, 'utf8').replace('"m1"', '"n1"'));
    writeFileSync(archive, readFileSync(archive, 'utf8').replace('"m0"', '"改过的0"'));
    expect(contents(await mem.getHistory('s'))).toEqual(['n1', 'm2']);
    expect(await mem.countHistory('s')).toBe(2);
    expect(contents(await mem.getFullHistory('s'))).toEqual(['改过的0', 'n1', 'm2']);
    expect(contents(await mem.getMessagesBySessionRange('s', 0, 1500))).toEqual(['改过的0']);

    writeFileSync(active, readFileSync(archive, 'utf8') + readFileSync(active, 'utf8'));
    writeFileSync(archive, '');
    expect(contents(await mem.getHistory('s'))).toEqual(['改过的0', 'n1', 'm2']);
    expect(contents(await mem.getFullHistory('s'))).toEqual(['改过的0', 'n1', 'm2']);

    rmSync(active);
    rmSync(archive);
    expect(await mem.getHistory('s')).toEqual([]);
    expect(await mem.getFullHistory('s')).toEqual([]);
  });

  it('手改之后接着写（中间没有读）：追加与归档以改过的文件为准', async () => {
    const { mem, dir } = await open();
    for (const m of [msg('m0', 1000), msg('m1', 2000), msg('m2', 3000)]) await mem.saveMessage('s', m);
    await mem.archiveSpan('s', { count: 1, keep: [] });
    expect(contents(await mem.getFullHistory('s'))).toEqual(['m0', 'm1', 'm2']);
    const active = messagesFile(dir, 's');
    const archive = archiveFile(dir, 's');

    writeFileSync(active, readFileSync(active, 'utf8').replace('"m1"', '"改过的1"'));
    writeFileSync(archive, readFileSync(archive, 'utf8').replace('"m0"', '"改过的0"'));
    await mem.saveMessage('s', msg('m3', 4000));
    await mem.archiveSpan('s', { count: 1, keep: [] });

    expect(contents(await mem.getHistory('s'))).toEqual(['m2', 'm3']);
    expect(contents(await mem.getFullHistory('s'))).toEqual(['改过的0', '改过的1', 'm2', 'm3']);
  });

  it('位置表记在内存里：文件的 inode、大小与修改时间都没变时不重建，两个文件都按位置现读要的那几行', async () => {
    const { mem, dir } = await open();
    for (let i = 0; i < 6; i++) await mem.saveMessage('s', msg(`m${i}`, 1000 * (i + 1)));
    await mem.archiveSpan('s', { count: 4, keep: [] });
    const active = messagesFile(dir, 's');
    const archive = archiveFile(dir, 's');
    // 修改时间定在整秒上，改完能原样设回
    for (const file of [active, archive]) utimesSync(file, 1_000_000, 1_000_000);
    expect(contents(await mem.getHistory('s'))).toEqual(['m4', 'm5']);
    expect(contents(await mem.getMessagesBySessionRange('s', 3000, 4000))).toEqual(['m2', 'm3']);

    /** 换成一样长的内容，修改时间设回原样 */
    const sameStamp = (file: string, from: string, to: string) => {
      writeFileSync(file, readFileSync(file, 'utf8').replace(from, to));
      utimesSync(file, 1_000_000, 1_000_000);
    };
    sameStamp(active, '"m4"', '"x4"');
    sameStamp(archive, '"m0"', '"x0"');
    expect(contents(await mem.getHistory('s'))).toEqual(['x4', 'm5']);
    expect(contents(await mem.getMessagesBySessionRange('s', 0, 4000))).toEqual(['x0', 'm1', 'm2', 'm3']);

    // 大小变了（修改时间设回原样）、换成了另一个文件（编辑器另存：一样长、修改时间一样）：重建
    sameStamp(active, '"x4"', '"长一些的4"');
    expect(contents(await mem.getHistory('s'))).toEqual(['长一些的4', 'm5']);
    writeFileSync(`${active}.new`, readFileSync(active, 'utf8').replace('"m5"', '"y5"'));
    utimesSync(`${active}.new`, 1_000_000, 1_000_000);
    renameSync(`${active}.new`, active);
    expect(contents(await mem.getHistory('s'))).toEqual(['长一些的4', 'y5']);

    // 位置表建好之后那一行被改坏（核过文件之后、读之前被手改）：报错点名文件与这个位置此刻所在的行
    sameStamp(archive, '"m2",', '"m2" ');
    await expect(mem.getMessagesBySessionRange('s', 3000, 3000)).rejects.toThrow(
      `消息文件 ${archive} 第 3 行不是有效的消息记录`,
    );
  });

  it('一行的编码、格式或消息字段无效时报错点名文件与行号，不跳过，改动也不写', async () => {
    const { mem, dir } = await open();
    await mem.saveMessage('s', msg('m0', 1000));
    const file = messagesFile(dir, 's');

    for (const bad of [
      '{"role":"user"',
      'null',
      '[1]',
      '{"role":"user","content":"x","timestamp":"1000"}',
      '{"role":"user","content":"甲","timestamp":1e400}',
      '{"role":"assistant","content":null,"timestamp":1,"toolCalls":{}}',
      ...[
        { role: 1 },
        { content: false },
        { kind: 1 },
        { metadata: [] },
        { archived: 1 },
        { segments: [null] },
        { segments: [{ type: 'text', content: 7 }] },
        { segments: [{ type: 'other', name: 'a', args: {} }] },
        { segments: [{ type: 'tool_call', name: 4, args: {} }] },
        { segments: [{ type: 'tool_call', name: 'a', args: {}, result: 1 }] },
        { segments: [{ type: 'tool_call', name: 'a', args: {}, callId: 1 }] },
        { segments: [{ type: 'reasoning_text', content: 2 }] },
        { toolCalls: [{ type: 'other', id: 'x', function: { name: 'a', arguments: '{}' } }] },
        { toolCalls: [{ type: 'function', id: 1, function: { name: 'a', arguments: '{}' } }] },
        { toolCalls: [{ type: 'function', id: 'x', function: { name: 2, arguments: '{}' } }] },
        { segments: [{ type: 'reasoning_text', content: 'a', tokens: '2' }] },
        { segments: [{ type: 'rejected', reason: 3 }] },
        { segments: [{ type: 'tool_call', name: 'a', args: {}, endTime: 'x' }] },
        { segments: [{ type: 'tool_call', name: 'a', args: [] }] },
        { toolCalls: [{ type: 'function', id: 'x', function: { name: 'a', arguments: {} } }] },
      ].map(fields => JSON.stringify({ ...msg('x', 1), ...fields })),
    ]) {
      const text = `${JSON.stringify(msg('m0', 1000))}\n\n${bad}\n`;
      writeFileSync(file, text);
      const named = `消息文件 ${file} 第 3 行不是有效的消息记录`;
      await expect(mem.getHistory('s')).rejects.toThrow(named);
      await expect(mem.archiveSpan('s', { count: 1, keep: [] })).rejects.toThrow(named);
      expect(readFileSync(file, 'utf8')).toBe(text);
    }
  });

  it('建位置表时一块块读文件：跨块的行、比一块还长的行、多字节文字与末尾没有换行的行都按位置读对；后面块里读不出的行报对行号', async () => {
    const { mem, dir } = await open();
    await mem.saveMessage('s', msg('m0', 1));
    const file = messagesFile(dir, 's');
    // 约 4.5 MB：300 行多字节正文，第 150 行约 1.5 MB；第 0、50、100…行后面各空一行，最后一行不带换行
    const texts = Array.from({ length: 300 }, (_, i) =>
      i === 150 ? '长'.repeat(500_000) : `${i}:${'文'.repeat(3000 + i)}`,
    );
    const text = (rows: string[]) =>
      rows
        .map((row, i) => (i % 50 === 0 ? `${row}\n\n` : `${row}\n`))
        .join('')
        .trimEnd();
    const rows = texts.map((content, i) => JSON.stringify(msg(content, 1000 + i)));
    writeFileSync(file, text(rows));

    expect(contents(await mem.getFullHistory('s', Infinity))).toEqual(texts);
    expect(contents(await mem.getMessagesBySessionRange('s', 1149, 1151))).toEqual(texts.slice(149, 152));
    expect(contents(await mem.getHistory('s', 1))).toEqual([texts[299]]);

    // 第 250 条前面有 5 个空行
    writeFileSync(file, text(rows.map((row, i) => (i === 250 ? '[1]' : row))));
    await expect(mem.getHistory('s')).rejects.toThrow(`消息文件 ${file} 第 256 行不是有效的消息记录`);
  });

  it('归档文件里一行读不出时，用到归档的读法报错点名文件与行号；取历史与数条数只读活跃文件，照常', async () => {
    const { mem, dir } = await open();
    await mem.saveMessage('s', msg('m0', 1000));
    const archive = archiveFile(dir, 's');
    mkdirSync(join(dir, 'archive'));
    writeFileSync(archive, `${JSON.stringify(msg('a0', 500))}\n\n[1]\n`);
    const named = `消息文件 ${archive} 第 3 行不是有效的消息记录`;

    await expect(mem.getFullHistory('s')).rejects.toThrow(named);
    await expect(mem.getMessagesBySessionRange('s', 0, 9999)).rejects.toThrow(named);
    await expect(mem.replaceMessageAt('s', 1000, '新', {})).rejects.toThrow(named);
    // 几个会话一起搜时同样报错，不当作那个会话里没有；只搜别的会话照常
    await mem.saveMessage('t', msg('m1', 1000));
    const search = (sessionIds: string[]) => mem.searchMessages({ sessionIds, text: 'm', limit: 9 });
    await expect(search(['s', 't'])).rejects.toThrow(named);
    expect(await search(['t'])).toMatchObject([{ sessionId: 't', message: { content: 'm1' } }]);
    expect(contents(await mem.getHistory('s'))).toEqual(['m0']);
    expect(await mem.countHistory('s')).toBe(1);
  });

  it('范围查询（含归档，按时间，限条数）、按时间戳删、清一个会话与清全部', async () => {
    const { mem, dir } = await open({ rangeQueryLimit: 2 });
    const messages: Message[] = [
      msg('m0', 1000),
      { role: 'assistant', content: 'm1', timestamp: 2000 },
      msg('m2', 3000),
      { role: 'system', kind: 'event-marker', content: 'k', timestamp: 3500 },
    ];
    for (const m of messages) await mem.saveMessage('s', m);
    await mem.archiveSpan('s', { count: 1, keep: [] });

    expect(contents(await mem.getMessagesBySessionRange('s', 0, 9999))).toEqual(['m0', 'm1']);
    expect(contents(await mem.getMessagesBySessionRange('s', 0, 1000))).toEqual(['m0']);

    expect(await mem.deleteMessagesByTimestamps('s', [2000, 9999])).toBe(1);
    expect(contents(await mem.getFullHistory('s', Infinity))).toEqual(['m0', 'm2', 'k']);

    await mem.saveMessage('t', msg('别的会话', 1000));
    await mem.saveMessage('t', msg('别的会话 2', 2000));
    await mem.archiveSpan('t', { count: 1, keep: [] });
    await mem.clearSession('s');
    await mem.clearSession('none');
    expect(readdirSync(join(dir, 'messages'))).toEqual(['t.jsonl']);
    expect(readdirSync(join(dir, 'archive'))).toEqual(['t.jsonl']);
    // 只有归档文件的会话（活跃文件删掉了）也删
    writeFileSync(archiveFile(dir, 'u'), `${JSON.stringify(msg('只剩归档', 1000))}\n`);
    await mem.clearAll();
    expect(readdirSync(join(dir, 'messages'))).toEqual([]);
    expect(readdirSync(join(dir, 'archive'))).toEqual([]);
    expect(await mem.getFullHistory('t')).toEqual([]);
  });

  it('全部清空等候已排入的首次写入，同目录另一个实例随后读到空历史，追加的消息保留', async () => {
    const { mem, dir } = await open();
    const other = await reopen(dir);
    onTestFinished(() => other.app.stop());
    await mem.saveMessage('s', msg('清空前', 1));
    const prior = other.mem.saveMessage('t', msg('首次写入', 2));
    const clearing = mem.clearAll();
    const history = other.mem.getFullHistory('s');
    const writing = other.mem.saveMessage('s', msg('清空后', 3));
    await Promise.all([prior, clearing, writing]);
    expect(await history).toEqual([]);
    expect(await mem.listSessions()).toEqual(['s']);
    expect(lines(messagesFile(dir, 's'))).toEqual([msg('清空后', 3)]);
  });

  it('全部清空之后的跨会话查询等文件删完再返回，即使查询排除了全部会话', async () => {
    const { mem, dir } = await open();
    await mem.saveMessage('s', msg('清空前', 1));
    const clearing = mem.clearAll();
    const recent = await mem.getRecentMessagesAcrossSessions({ limit: 1, roles: ['user'], excludeSessionIds: ['s'] });
    const remained = existsSync(messagesFile(dir, 's'));
    await clearing;
    expect(recent).toEqual([]);
    expect(remained).toBe(false);
  });

  it('两次全部清空之间的写入先入库再清掉，最后一次之后的新会话保留', async () => {
    const { mem } = await open();
    const first = mem.clearAll();
    const middle = mem.saveMessage('s', msg('中间', 1));
    const read = mem.getHistory('s');
    const second = mem.clearAll();
    const last = mem.saveMessage('t', msg('最后', 2));
    await Promise.all([first, middle, second, last]);
    expect(await read).toEqual([msg('中间', 1)]);
    expect(await mem.listSessions()).toEqual(['t']);
    expect(await mem.getFullHistory('t')).toEqual([msg('最后', 2)]);
  });

  it('全部清空只删可还原会话 id 的文件，活跃和归档目录里的手工备份原样保留', async () => {
    const { mem, dir } = await open();
    await mem.saveMessage('s.a', msg('归档', 1));
    await mem.saveMessage('s.a', msg('活跃', 2));
    await mem.archiveSpan('s.a', { count: 1, keep: [] });
    const backup = JSON.stringify(msg('备份', 1));
    const folders = ['messages', 'archive'].map(name => join(dir, name));
    for (const folder of folders) writeFileSync(join(folder, 's.backup.jsonl'), backup);
    expect(await mem.listSessions()).toEqual(['s.a']);
    await mem.clearAll();
    for (const folder of folders) {
      expect(readdirSync(folder)).toEqual(['s.backup.jsonl']);
      expect(readFileSync(join(folder, 's.backup.jsonl'), 'utf8')).toBe(backup);
    }
  });

  it('appendEntries 按完整历史的次序放：一毫秒的一组里从组头起连着归档的进归档文件，碰到没归档的之后归档的带 archived: true 留在活跃文件；另开一个实例读回的一样', async () => {
    const { mem, dir } = await open();
    const entries = [
      { message: msg('a1', 1000), archived: true },
      { message: msg('a2', 1000), archived: false },
      { message: msg('a3', 1000), archived: true },
      { message: msg('b1', 2000), archived: true },
      { message: msg('b2', 2000), archived: false },
    ];
    await mem.appendEntries('s', entries.slice(0, 2));
    await mem.appendEntries('s', entries.slice(2));

    expect(lines(archiveFile(dir, 's'))).toEqual([msg('a1', 1000), msg('b1', 2000)]);
    expect(lines(messagesFile(dir, 's'))).toEqual([
      msg('a2', 1000),
      { archived: true, ...msg('a3', 1000) },
      msg('b2', 2000),
    ]);
    expect(await mem.readEntries('s', { limit: 10 })).toEqual(entries);
    // 分页：取够条数后取完那一毫秒，下一页从晚于它的起，两个文件里同一毫秒的都不再交回
    expect(await mem.readEntries('s', { limit: 1 })).toEqual(entries.slice(0, 3));
    expect(await mem.readEntries('s', { after: 1000, limit: 1 })).toEqual(entries.slice(3));
    const cold = await reopen(dir);
    expect(await cold.mem.readEntries('s', { limit: 10 })).toEqual(entries);
    expect(contents(await cold.mem.getHistory('s', Infinity))).toEqual(['a2', 'b2']);
    await cold.app.stop();
  });

  it('listSessions 列 messages/ 与 archive/ 下由会话 id 转义出来的 .jsonl，只列有消息的：空文件、只有空行的不算', async () => {
    const { mem, dir } = await open();
    mkdirSync(join(dir, 'messages'));
    mkdirSync(join(dir, 'archive'));
    const line = `${JSON.stringify(msg('手放的', 1000))}\n`;
    writeFileSync(messagesFile(dir, 'x'), line);
    writeFileSync(archiveFile(dir, 'y'), line);
    writeFileSync(messagesFile(dir, 'y'), '');
    writeFileSync(messagesFile(dir, 'z'), '');
    writeFileSync(messagesFile(dir, 'w'), '\n\n');
    writeFileSync(messagesFile(dir, 'Bad'), line);
    writeFileSync(join(dir, 'messages', 'n.txt'), line);

    expect((await mem.listSessions()).toSorted()).toEqual(['x', 'y']);
  });

  it('跨会话最近消息列 messages/ 下的活跃文件，手放进去的也算；不是由会话 id 转义出来的文件名、不是 .jsonl 的不算', async () => {
    const { mem, dir } = await open();
    await mem.saveMessage('a', msg('a0', 1000));
    await mem.saveMessage('x%Z', msg('x0', 1500));
    writeFileSync(messagesFile(dir, 'b'), `${JSON.stringify(msg('手放的', 2000))}\n`);
    // 转义回去不是这个名字的（大写字母、不该转义的转义了）、解不出的、不是 .jsonl 的
    for (const name of ['Upper.jsonl', '%61.jsonl', 'x%Z.jsonl', 'abc.txt']) {
      writeFileSync(join(dir, 'messages', name), `${JSON.stringify(msg(name, 3000))}\n`);
    }

    const recent = await mem.getRecentMessagesAcrossSessions({ limit: 10, roles: ['user'] });
    expect(recent.map(r => [r.sessionId, r.message.content])).toEqual([
      ['a', 'a0'],
      ['x%Z', 'x0'],
      ['b', '手放的'],
    ]);
  });

  it('同一个会话上的读与改排队：并发的追加、重写一条不丢，按调用的先后生效', async () => {
    const { mem } = await open();
    const saves = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => mem.saveMessage('s', msg(`m${from + i}`, 1000 * (from + i + 1))));

    await Promise.all([
      ...saves(0, 10),
      mem.archiveSpan('s', { count: 5, keep: [] }),
      ...saves(10, 20),
      mem.updateMessageContent('s', 'm7', 'M7'),
      ...saves(20, 30),
    ]);

    const all = Array.from({ length: 30 }, (_, i) => (i === 7 ? 'M7' : `m${i}`));
    expect(contents(await mem.getFullHistory('s', Infinity))).toEqual(all);
    expect(contents(await mem.getHistory('s', Infinity))).toEqual(all.slice(5));
  });

  it('并发的读排在之前发起的写之后：每次读看到的正是在它之前发起的写', async () => {
    const { mem } = await open();
    const work: Array<Promise<unknown>> = [];
    const reads: Array<Promise<Message[]>> = [];
    for (let i = 0; i < 20; i++) {
      work.push(mem.saveMessage('s', msg(`m${i}`, 1000 * (i + 1))));
      if (i === 9) work.push(mem.archiveSpan('s', { count: 4, keep: [] }));
      if (i % 5 === 4) reads.push(mem.getHistory('s', Infinity), mem.getFullHistory('s', Infinity));
    }
    await Promise.all(work);

    const upTo = (to: number, from = 0) => Array.from({ length: to - from }, (_, k) => `m${from + k}`);
    expect((await Promise.all(reads)).map(contents)).toEqual([
      upTo(5),
      upTo(5),
      upTo(10, 4),
      upTo(10),
      upTo(15, 4),
      upTo(15),
      upTo(20, 4),
      upTo(20),
    ]);
  });

  it('交出的消息是复制的：调用方改了读回来的对象、改了交进来的消息与元数据，存下的不变', async () => {
    const { mem } = await open();
    await mem.saveMessage('s', { ...msg('m0', 1000), metadata: { k: 'v' } });
    const metadata = { k: 'v' };
    await mem.replaceMessageAt('s', 1000, 'm0', metadata);
    metadata.k = '改了';
    const reads = [
      await mem.getHistory('s'),
      await mem.getFullHistory('s'),
      await mem.getMessagesBySessionRange('s', 0, 2000),
      (await mem.getRecentMessagesAcrossSessions({ limit: 1, roles: ['user'] })).map(r => r.message),
    ];
    for (const [read] of reads) {
      read.content = '改了';
      (read.metadata as Record<string, unknown>).k = '改了';
    }

    expect(await mem.getHistory('s')).toEqual([{ ...msg('m0', 1000), metadata: { k: 'v' } }]);

    // 建过表的会话上追加，之后调用方改了交进来的消息
    const saved = { ...msg('m1', 2000), metadata: { k: 'v' } };
    await mem.saveMessage('s', saved);
    saved.metadata.k = '改了';
    expect((await mem.getHistory('s'))[1]).toEqual({ ...msg('m1', 2000), metadata: { k: 'v' } });
  });

  it('关闭时等在途的写入落定：追加与归档的两个文件都写完', async () => {
    const { mem, dir, app } = await open();
    for (const m of [msg('m0', 1000), msg('m1', 2000)]) await mem.saveMessage('s', m);
    const saving = mem.saveMessage('s', msg('最后一条', 3000));
    const archiving = mem.archiveSpan('s', { count: 2, keep: [] });

    await app.stop();

    expect(lines(archiveFile(dir, 's'))).toEqual([msg('m0', 1000), msg('m1', 2000)]);
    expect(lines(messagesFile(dir, 's'))).toEqual([msg('最后一条', 3000)]);
    await saving;
    expect(await archiving).toBe(2);
  });
});

describe('与内存后端逐项对照', () => {
  it.each([
    7, 99, 2024,
  ])('随机的写入（时间戳有重的、有晚到的）、归档与取消归档、改与删之后，各种读法与内存后端相同；另开一个实例只从文件读也相同（种子 %i）', async seed => {
    const { mem, dir } = await open({ rangeQueryLimit: 5 });
    const ref = new App({ logger: silentLogger() });
    await ref.plugins.register(memoryInMemory, { rangeQueryLimit: 5 });
    const expected = ref.bind({ services }).services.use.get(memory) as MemoryService;
    let state = seed;
    /** 0 到 n-1 的伪随机整数 */
    const rand = (n: number) => {
      state = (state * 48271) % 2147483647;
      return state % n;
    };
    const sessions = ['a', 'b', 'c'];
    // 时间戳个位是会话的序号：同一会话里常有重的，跨会话不重（跨会话查询对同毫秒的先后不作约定）
    const stamp = (s: string) => rand(60) * 10 + sessions.indexOf(s);

    /** 各家的各种读法逐项相同 */
    async function compare(mems: MemoryService[]): Promise<void> {
      for (const s of sessions) {
        const limit = rand(8);
        const from = rand(600);
        const to = from + rand(300);
        const reads = await Promise.all(
          mems.map(m =>
            Promise.all([
              m.getHistory(s, limit),
              m.getHistory(s, Infinity),
              m.countHistory(s),
              m.getFullHistory(s, limit * 2),
              m.getFullHistory(s, Infinity),
              m.getMessagesBySessionRange(s, from, to),
            ]),
          ),
        );
        for (const read of reads.slice(1)) expect(read).toEqual(reads[0]);
      }
      const sinceTs = rand(2) ? rand(600) : undefined;
      const recent = await Promise.all(
        mems.map(async m =>
          (
            await m.getRecentMessagesAcrossSessions({
              limit: Infinity,
              sinceTs,
              roles: ['user', 'assistant', 'system'],
            })
          )
            .map(r => `${r.sessionId}:${r.message.timestamp}:${r.message.content}`)
            .toSorted(),
        ),
      );
      for (const read of recent.slice(1)) expect(read).toEqual(recent[0]);
    }

    for (let step = 0; step < 200; step++) {
      const s = sessions[rand(3)];
      const op = rand(22);
      let call: (m: MemoryService) => Promise<unknown>;
      if (op < 11) {
        const message: Message = {
          role: (['user', 'assistant', 'system'] as const)[rand(3)],
          ...(rand(4) === 0 ? { kind: 'event-marker' } : {}),
          content: `x${step}`,
          timestamp: stamp(s),
        };
        call = m => m.saveMessage(s, message);
      } else if (op < 15) {
        const span = { count: rand(10), keep: [rand(6), rand(6)] };
        call = m => m.archiveSpan(s, span);
      } else if (op < 17) {
        const [timestamp, content] = [stamp(s), `r${step}`];
        call = m => m.replaceMessageAt(s, timestamp, content, { step });
      } else if (op < 18) {
        const timestamps = [stamp(s), stamp(s)];
        call = m => m.deleteMessagesByTimestamps(s, timestamps);
      } else if (op < 19) {
        const [oldText, newText, recentLimit] = [`x${rand(step + 1)}`, `u${step}`, rand(4)];
        call = m => m.updateMessageContent(s, oldText, newText, recentLimit);
      } else if (op < 20) {
        call = m => m.clearSession(s);
      } else {
        const span = { after: rand(4) ? stamp(s) : -Infinity, at: [stamp(s), stamp(s)] };
        call = m => m.restoreArchived(s, span);
      }
      const [got, want] = await Promise.all([call(mem), call(expected)]);
      expect(got).toEqual(want);
      await compare([expected, mem]);
      if (step % 50 === 49) {
        const cold = await reopen(dir, { rangeQueryLimit: 5 });
        await compare([expected, cold.mem]);
        await cold.app.stop();
      }
    }
    await ref.stop();
  });
});

describe('元数据文件', () => {
  it('一条一个 metadata/<命名空间的文件名>/<键的文件名>.json：{ data, updatedAt }，两格缩进；不缓存，手改下一次读就生效', async () => {
    const { mem, dir } = await open();
    const before = Date.now();
    await mem.commitMetadata([
      { op: 'put', namespace: 'user:profile', key: 'onebot:u1', data: { facts: ['喜欢猫'] } },
      { op: 'put', namespace: 'user:profile', key: 'onebot:u2', data: { facts: [] } },
    ]);
    expect(readdirSync(join(dir, 'metadata'))).toEqual(['user%3Aprofile']);
    expect(readdirSync(join(dir, 'metadata', 'user%3Aprofile')).toSorted()).toEqual([
      'onebot%3Au1.json',
      'onebot%3Au2.json',
    ]);
    const file = metadataFile(dir, 'user%3Aprofile', 'onebot%3Au1');
    const text = readFileSync(file, 'utf8');
    const parsed = JSON.parse(text);
    expect(text).toBe(`${JSON.stringify(parsed, null, 2)}\n`);
    expect(parsed).toEqual({ data: { facts: ['喜欢猫'] }, updatedAt: expect.any(Number) });
    expect(parsed.updatedAt).toBeGreaterThanOrEqual(before);

    writeFileSync(file, JSON.stringify({ data: { facts: ['喜欢狗'] }, updatedAt: 5 }));
    writeFileSync(metadataFile(dir, 'user%3Aprofile', 'onebot%3Au3'), JSON.stringify({ data: { facts: ['手加的'] } }));
    rmSync(metadataFile(dir, 'user%3Aprofile', 'onebot%3Au2'));
    expect(await mem.getMetadata('user:profile', 'onebot:u1')).toEqual({ facts: ['喜欢狗'] });
    expect(await mem.getMetadata('user:profile', 'onebot:u2')).toBeUndefined();
    expect(await mem.listMetadata('user:profile')).toEqual([
      { key: 'onebot:u1', data: { facts: ['喜欢狗'] }, updatedAt: 5 },
      { key: 'onebot:u3', data: { facts: ['手加的'] }, updatedAt: 0 },
    ]);
  });

  it('只认由键转义出来的 .json：临时文件、别的文件名与以前一个命名空间一个文件的写法都不认', async () => {
    const { mem, dir } = await open();
    await mem.saveMetadata('ns', 'k', { v: 1 });
    writeFileSync(metadataFile(dir, 'ns', 'half'), '{ 写了一半');
    writeFileSync(tempFile(metadataFile(dir, 'ns', 'tmp')), JSON.stringify({ data: {} }));
    writeFileSync(metadataFile(dir, 'ns', 'Upper'), JSON.stringify({ data: {} }));
    writeFileSync(join(dir, 'metadata', 'ns', 'notes.txt'), '手记');
    writeFileSync(join(dir, 'metadata', 'old.json'), JSON.stringify({ k: { data: { v: 0 }, updatedAt: 1 } }));

    expect(await mem.listMetadataKeys('ns')).toEqual(['half', 'k']);
    expect(await mem.listMetadataKeys('old')).toEqual([]);
    expect(await mem.getMetadata('old', 'k')).toBeUndefined();
  });

  it('读一条只读它的文件、写一条只写它的文件：同一命名空间里别的条目读不出时照常读写', async () => {
    const { mem, dir } = await open();
    await mem.saveMetadata('ns', 'good', { v: 1 });
    await mem.saveMetadata('ns', 'other', { v: 2 });
    const other = metadataFile(dir, 'ns', 'other');
    const stamp = statSync(other).mtimeMs;
    writeFileSync(metadataFile(dir, 'ns', 'broken'), '{ 坏的');

    expect(await mem.getMetadata('ns', 'good')).toEqual({ v: 1 });
    await mem.saveMetadata('ns', 'good', { v: 3 });
    await mem.deleteMetadata('ns', 'gone');
    expect(await mem.getMetadata('ns', 'good')).toEqual({ v: 3 });
    expect(readFileSync(metadataFile(dir, 'ns', 'broken'), 'utf8')).toBe('{ 坏的');
    expect(statSync(other).mtimeMs).toBe(stamp);
  });

  it('同一条上的读写按调用的先后生效（读排在之前发起的写之后），不同条的一条不丢；列出时按 key 升序', async () => {
    const { mem } = await open();
    await Promise.all(Array.from({ length: 20 }, (_, i) => mem.saveMetadata('ns', `k${i}`, { i })));
    const keys = Array.from({ length: 20 }, (_, i) => `k${i}`).toSorted();
    expect(await mem.listMetadataKeys('ns')).toEqual(keys);
    expect((await mem.listMetadata('ns')).map(e => e.key)).toEqual(keys);

    await Promise.all(Array.from({ length: 10 }, (_, i) => mem.saveMetadata('ns', 'same', { i })));
    expect(await mem.getMetadata('ns', 'same')).toEqual({ i: 9 });

    const saving = mem.saveMetadata('ns', 'same', { i: 10 });
    const [read, listed] = await Promise.all([mem.getMetadata('ns', 'same'), mem.listMetadata('ns')]);
    await saving;
    expect(read).toEqual({ i: 10 });
    expect(listed.find(e => e.key === 'same')?.data).toEqual({ i: 10 });
  });

  it('删除删掉这一条的文件；删掉不存在的键、空的一批不建文件；一批里同一键写两次取后一次', async () => {
    const { mem, dir } = await open();
    await mem.deleteMetadata('none', 'k');
    await mem.commitMetadata([]);
    await mem.archiveSpan('none', { count: 1, keep: [] });
    await mem.deleteMessagesByTimestamps('none', [1000]);
    await mem.updateMessageContent('none', 'a', 'b');
    await mem.replaceMessageAt('none', 1000, 'b', {});
    expect(readdirSync(dir)).toEqual([]);

    await mem.saveMetadata('ns', 'old', { v: 0 });
    await mem.commitMetadata([
      { op: 'put', namespace: 'ns', key: 'a', data: { v: 1 } },
      { op: 'put', namespace: 'ns', key: 'a', data: { v: 2 } },
      { op: 'del', namespace: 'ns', key: 'old' },
    ]);
    expect(readdirSync(join(dir, 'metadata', 'ns'))).toEqual(['a.json']);
    expect(await mem.getMetadata('ns', 'a')).toEqual({ v: 2 });
    await mem.deleteMetadata('ns', 'a');
    expect(readdirSync(join(dir, 'metadata', 'ns'))).toEqual([]);
    expect(await mem.listMetadata('ns')).toEqual([]);
  });

  it('写一条先写同目录的临时文件再换上：写不成时报错，原文件不动', async () => {
    const { mem, dir } = await open();
    await mem.saveMetadata('ns', 'k', { v: 0 });
    const file = metadataFile(dir, 'ns', 'k');
    const before = readFileSync(file, 'utf8');
    mkdirSync(tempFile(file));

    await expect(mem.saveMetadata('ns', 'k', { v: 1 })).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe(before);
    rmSync(tempFile(file), { recursive: true });
    await mem.saveMetadata('ns', 'k', { v: 1 });
    expect(await mem.getMetadata('ns', 'k')).toEqual({ v: 1 });
    expect(readdirSync(join(dir, 'metadata', 'ns'))).toEqual(['k.json']);
  });

  it('一次提交按次序一条条写，出错即停：之前的已写，出错的与之后的不动', async () => {
    const { mem, dir } = await open();
    await mem.saveMetadata('c', 'k', { v: 0 });
    // 命名空间 b 的位置上是个文件，写不进去
    mkdirSync(join(dir, 'metadata'), { recursive: true });
    writeFileSync(join(dir, 'metadata', 'b'), '挡路的');

    await expect(
      mem.commitMetadata([
        { op: 'put', namespace: 'a', key: 'k', data: { v: 1 } },
        { op: 'put', namespace: 'b', key: 'k', data: { v: 1 } },
        { op: 'del', namespace: 'c', key: 'k' },
      ]),
    ).rejects.toThrow();
    expect(await mem.getMetadata('a', 'k')).toEqual({ v: 1 });
    expect(await mem.getMetadata('c', 'k')).toEqual({ v: 0 });
    expect(readFileSync(join(dir, 'metadata', 'b'), 'utf8')).toBe('挡路的');
  });

  it('读不出的条目（不是 JSON、不是对象、data 不是对象）：读这一条报错点名，不当作没有；写这一条照常盖掉', async () => {
    const { mem, dir } = await open();
    await mem.saveMetadata('ns', 'k', { v: 0 });
    const file = metadataFile(dir, 'ns', 'k');
    const unreadable: [string | Uint8Array, string, string][] = [
      ['[1,2]', '内容不是 JSON 对象', 'the content is not a JSON object'],
      [JSON.stringify({ updatedAt: 1 }), '缺 data', 'data is missing'],
      [JSON.stringify({ data: 'x', updatedAt: 1 }), 'data 不是对象', 'data is not an object'],
      // 解析与解码的报错照原样带上：空文件，不是 UTF-8 的字节
      ['', 'Unexpected end of JSON input', 'Unexpected end of JSON input'],
      [Buffer.from([0xff]), 'not valid for encoding', 'not valid for encoding'],
    ];
    for (const [content, zh, en] of unreadable) {
      writeFileSync(file, content);
      const err = await mem.getMetadata('ns', 'k').then(
        () => undefined,
        (caught: unknown) => caught,
      );
      if (!isTextError(err)) throw new Error('没有报错');
      expect(err.message).toContain(`元数据 ns/k 读不出（文件 ${file}）：`);
      expect(err.message).toContain(zh);
      const translated = resolveText(err.text, ['en']);
      expect(translated).toContain(`Cannot read metadata ns/k (file ${file}): `);
      expect(translated).toContain(en);
      expect(await mem.listMetadataKeys('ns')).toEqual(['k']);
    }
    await mem.saveMetadata('ns', 'k', { v: 1 });
    expect(await mem.getMetadata('ns', 'k')).toEqual({ v: 1 });
  });

  it('不可序列化的载荷整批不生效，一个文件都不动；值按调用那一刻定下', async () => {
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
    expect(await mem.listMetadataKeys('ns')).toEqual(['pre']);
    expect(await mem.listMetadataKeys('other')).toEqual([]);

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
    const app = new App({ logger: silentLogger() });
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

it('停用必须等已发起的 clearAll 实际删完消息文件', async () => {
  const { app, mem, dir } = await open();
  await mem.saveMessage('s', msg('正文', 1));
  const clearing = mem.clearAll();
  await app.stop();
  const remained = existsSync(messagesFile(dir, 's'));
  await clearing;
  expect(remained).toBe(false);
});
it.each([0.5, 1.5])('跨会话上限 %s 时应按整条读取最新一条', async crossSessionMaxLimit => {
  const { mem } = await open({ crossSessionMaxLimit });
  for (const ts of [1, 2, 3]) await mem.saveMessage('s', msg('正文', ts));
  const recent = await mem.getRecentMessagesAcrossSessions({ limit: 10, roles: ['user'] });
  expect(recent.map(r => r.message.timestamp)).toEqual([3]);
});
it('顺序追加 128 条不应反复拷贝整份旧索引', async () => {
  const { mem, dir } = await open();
  mkdirSync(join(dir, 'messages'), { recursive: true });
  const file = messagesFile(dir, 's');
  const count = 50000;
  writeFileSync(file, `${JSON.stringify(msg('正文', 1))}\n`.repeat(count));
  expect(await mem.countHistory('s')).toBe(count);
  let bytes = 0;
  const copy = vi.spyOn(Float64Array.prototype, 'set');
  try {
    for (let i = 0; i < 128; i++) {
      await mem.saveMessage('s', msg('正文', i + 2));
      for (const [source] of copy.mock.calls) {
        if (source instanceof Float64Array) bytes += source.byteLength;
      }
      copy.mockClear();
    }
  } finally {
    copy.mockRestore();
  }
  expect(await mem.countHistory('s')).toBe(count + 128);
  expect((await mem.getHistory('s', 129)).map(m => m.timestamp)).toEqual(Array.from({ length: 129 }, (_, i) => i + 1));
  // 当前每行四个 double，预留搬两次全表的余量给扩容。
  expect(bytes).toBeLessThanOrEqual(2 * (count + 128) * 4 * 8);
});

it('非法 UTF-8 的正文拒绝归档，原字节保留', async () => {
  const { mem, dir } = await open();
  await mem.saveMessage('s', msg('x', 1));
  const file = messagesFile(dir, 's');
  const bytes = readFileSync(file);
  bytes[bytes.indexOf('x')] = 255;
  writeFileSync(file, bytes);
  await expect(mem.archiveSpan('s', { count: 1, keep: [] })).rejects.toThrow('第 1 行');
  await expect(mem.getFullHistory('s')).rejects.toThrow('第 1 行');
  expect(readFileSync(file)).toEqual(bytes);
});

it.each([
  'listMetadata',
  'listMetadataKeys',
  'listMetadataNamespaces',
  'listSessions',
  'getRecentMessagesAcrossSessions',
] as const)('停用等待已开始的枚举读取 %s 交回数据', async method => {
  const { mem, app } = await open();
  await mem.saveMetadata('ns', 'k', { value: 1 });
  let finished = false;
  await mem.saveMessage('s', msg('正文', 1));
  const read = (
    method === 'getRecentMessagesAcrossSessions' ? mem[method]({ limit: 1, roles: ['user'] }) : mem[method]('ns')
  ).then(x => {
    finished = true;
    return x;
  });
  await app.stop();
  const atClose = finished;
  expect(await read).toHaveLength(1);
  expect(atClose).toBe(true);
});

it.each([
  { images: { length: 1 } },
  { images: [42] },
  { audios: [7] },
  { replay: { format: 'f', data: {} } },
  { extra: true },
])('读消息时略去存储字段之外的内容，保留这一行 %j', async extra => {
  const { mem, dir } = await open();
  await mkdir(join(dir, 'messages'), { recursive: true });
  const message = msg('样本', 1);
  const row = { ...message, ...extra };
  expect(isStoredMessage(row)).toBe(true);
  await writeFile(messagesFile(dir, 's'), `${JSON.stringify(row)}\n`, { flag: 'wx' });
  expect(await mem.getHistory('s')).toStrictEqual([message]);
});

it('元数据的更新时间溢出时应按无效时间处理', async () => {
  const { mem, dir } = await open();
  await mkdir(join(dir, 'metadata', 'ns'), { recursive: true });
  await writeFile(metadataFile(dir, 'ns', 'k'), '{"data":{},"updatedAt":1e400}', { flag: 'wx' });
  const target = await openFilesMemory();
  onTestFinished(target.stop);
  const result = await copyMemory(mem, target.mem, { logger: silentLogger() });
  expect({
    source: await mem.listMetadata('ns'),
    target: await target.mem.listMetadata('ns'),
    mismatch: result.copied && result.mismatch,
  }).toEqual({
    source: [{ key: 'k', data: {}, updatedAt: 0 }],
    target: [{ key: 'k', data: {}, updatedAt: 0 }],
    mismatch: undefined,
  });
});

it('可写入的会话也应能归档，临时文件不应挤占文件名长度', async () => {
  const { mem } = await open();
  const id = 'a'.repeat(246);
  await mem.saveMessage(id, msg('保留', 1));
  expect(await mem.countHistory(id)).toBe(1);
  await expect(mem.archiveSpan(id, { count: 1, keep: [] })).resolves.toBe(1);
  expect(await mem.countHistory(id)).toBe(0);
});

it('单块内的行不用拼接，跨块行扩大四倍时拼接复制的字节数应在八倍以内', async () => {
  const { mem, dir } = await open();
  await mkdir(join(dir, 'messages'), { recursive: true });
  async function measure(mib: number) {
    const content = 'a'.repeat(mib * 1024 * 1024);
    await writeFile(messagesFile(dir, String(mib)), `${JSON.stringify(msg(content, 1))}\n`, { flag: 'wx' });
    const concat = vi.spyOn(Buffer, 'concat');
    try {
      expect(await mem.countHistory(String(mib))).toBe(1);
      // 分段数组在拼接后就清空，按拼出的缓冲区长度计数。
      return concat.mock.results.reduce((sum, result) => sum + result.value.length, 0);
    } finally {
      concat.mockRestore();
    }
  }
  expect(await measure(0)).toBe(0);
  const small = await measure(4);
  const large = await measure(16);
  expect(small, JSON.stringify({ small, large })).toBeGreaterThanOrEqual(4 * 1024 * 1024);
  expect(large, JSON.stringify({ small, large })).toBeLessThanOrEqual(8 * small);
});

it('文件里坏的回合截断点不能把未判定的入站压进摘要', async () => {
  const { mem, dir } = await open();
  await mkdir(join(dir, 'messages'), { recursive: true });
  await writeFile(
    messagesFile(dir, 's'),
    [
      JSON.stringify({ ...msg('待判定', 10), metadata: { arrived: true } }),
      JSON.stringify({
        role: 'assistant',
        timestamp: 12,
        content: '应答',
        metadata: { turnRecord: { from: 10.5, outcome: 'replied' } },
      }),
    ].join('\n'),
    { flag: 'wx' },
  );
  const fake = fakeSummaryLLM({ reply: () => '压入待判定' });
  const { app, host, compression } = await setupSummary({}, fake.model);
  onTestFinished(() => app.stop());
  host.provide.use(memory, mem, { entryId: 'files', priority: 10 });
  await compression.compress('s', { reason: 'manual' });
  expect({ requests: fake.requests.length, summary: await mem.getMetadata('summary', 's') }).toEqual({
    requests: 0,
    summary: undefined,
  });
});
