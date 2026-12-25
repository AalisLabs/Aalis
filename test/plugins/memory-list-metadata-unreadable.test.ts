import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MemoryService } from '../../packages/api-memory/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { MongoMemoryService } from '../../packages/plugin-memory-mongodb/src/index.js';
import { SQLiteMemoryService } from '../../packages/plugin-memory-sqlite/src/index.js';
import { openFilesMemory } from '../fixtures/files-memory.js';
import { fixedLimits } from '../fixtures/memory-limits.js';

// ════════════════════════════════════════════════════════════
// listMetadata 遇到读不出的条目（手改、损坏或外部写入）时逐条跳过并 warn 点名键，同一命名空间的其余条目照常返回；
// 此前一行坏数据就让整个命名空间读失败，会话表、关系图、画像等全量读取的消费方一起失效。
// 写入时间读不出的条目（sqlite 里手改成别的文本或 BLOB，mongodb 里缺失或不是日期，文件里缺失或不是数字）照常返回，updatedAt 记 0。
// sqlite 用内存库；mongodb 用替身集合直接构造服务，不经 apply、不连任何 mongod；文件后端经插件开在临时目录里，手改它的元数据文件。
// ════════════════════════════════════════════════════════════

const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

/** 这段文字不是 JSON 时解析报的错 */
function parseError(text: string): Error {
  try {
    JSON.parse(text);
  } catch (err) {
    return err as Error;
  }
  throw new Error(`是合法的 JSON：${text}`);
}

/** 文件后端里读不出的各条与报错里写的原因 */
const BROKEN = '{ 坏的';
const FILE_REASONS: Record<string, string> = {
  array: 'data 不是对象',
  bare: '缺 data',
  broken: parseError(BROKEN).message,
  null: 'data 不是对象',
  plain: '内容不是 JSON 对象',
};

function recordingWarn() {
  const warns: string[] = [];
  return { warns, logger: { warn: (message: string) => void warns.push(message) } };
}

/**
 * 用一份文件后端跑 body，跑完（成败都）关掉、删掉临时目录。命名空间 sessions 里一条正常写入的 good，另手写几条缺写入时间、写入
 * 时间不是数字与读不出的条目（file 交回各条的文件）。应用的日志记进 warns（插件的日志经 child 也记在这里）
 */
async function withFiles(
  body: (opened: {
    mem: MemoryService;
    warns: string[];
    goodAt: number;
    file: (key: string) => string;
  }) => Promise<void>,
): Promise<void> {
  const warns: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (message: string) => void warns.push(message),
    error() {},
    child: () => logger,
  };
  const { mem, dir, stop } = await openFilesMemory({}, logger);
  try {
    await mem.saveMetadata('sessions', 'good', { id: 'good' });
    const file = (key: string) => join(dir, 'metadata', 'sessions', `${key}.json`);
    const good = JSON.parse(readFileSync(file('good'), 'utf8'));
    for (const [key, content] of Object.entries({
      'no-time': { data: { id: 'no-time' } },
      'text-time': { data: { id: 'text-time' }, updatedAt: 'bogus' },
      null: { data: null, updatedAt: 3 },
      array: { data: [1, 2] },
      bare: { id: 'bare' },
      plain: 'x',
    })) {
      writeFileSync(file(key), JSON.stringify(content));
    }
    writeFileSync(file('broken'), BROKEN);
    await body({ mem, warns, goodAt: good.updatedAt, file });
  } finally {
    await stop();
  }
}

describe('listMetadata 跳过读不出的条目', () => {
  it('sqlite：data 不是 JSON 对象的行跳过并点名，其余照常返回', async () => {
    const db = new DatabaseSync(':memory:');
    const { warns, logger } = recordingWarn();
    const svc = new SQLiteMemoryService(db, { limits: fixedLimits(), logger });
    await svc.saveMetadata('sessions', 'good', { id: 'good' });
    const insert = db.prepare("INSERT INTO metadata (namespace, key, data) VALUES ('sessions', ?, ?)");
    insert.run('broken', '{not json');
    insert.run('null', 'null');
    insert.run('array', '[1,2]');

    const entries = await svc.listMetadata('sessions');

    expect(entries.map(e => [e.key, e.data])).toEqual([['good', { id: 'good' }]]);
    // 行序由 SQLite 决定（未排序），按内容比较
    expect(warns.toSorted()).toEqual([
      '元数据 sessions/array 不是 JSON 对象，已跳过',
      '元数据 sessions/broken 不是 JSON 对象，已跳过',
      '元数据 sessions/null 不是 JSON 对象，已跳过',
    ]);
  });

  it('sqlite：写入时间读不出（别的文本、BLOB）的行照常返回，updatedAt 为 0', async () => {
    const db = new DatabaseSync(':memory:');
    const { warns, logger } = recordingWarn();
    const svc = new SQLiteMemoryService(db, { limits: fixedLimits(), logger });
    for (const key of ['good', 'text', 'blob']) await svc.saveMetadata('sessions', key, { id: key });
    db.prepare("UPDATE metadata SET updatedAt = 'bogus' WHERE key = 'text'").run();
    db.prepare("UPDATE metadata SET updatedAt = x'00' WHERE key = 'blob'").run();

    const byKey = new Map((await svc.listMetadata('sessions')).map(e => [e.key, e]));

    expect(byKey.get('text')).toEqual({ key: 'text', data: { id: 'text' }, updatedAt: 0 });
    expect(byKey.get('blob')).toEqual({ key: 'blob', data: { id: 'blob' }, updatedAt: 0 });
    const good = byKey.get('good')?.updatedAt ?? 0;
    expect(Math.abs(good - Date.now()), '正常的写入时间照常读出').toBeLessThan(60_000);
    expect(warns).toEqual([]);
  });

  it('mongodb：data 不是对象的文档跳过并点名；缺写入时间的照常返回，updatedAt 为 0', async () => {
    const docs = [
      { namespace: 'sessions', key: 'no-time', data: { id: 'no-time' } },
      { namespace: 'sessions', key: 'null', data: null, updatedAt: new Date(3) },
      { namespace: 'sessions', key: 'array', data: [1, 2], updatedAt: new Date(4) },
      { namespace: 'sessions', key: 'good', data: { id: 'good' }, updatedAt: new Date(5) },
    ];
    const meta = { find: () => ({ toArray: async () => docs }) };
    const { warns, logger } = recordingWarn();
    type Ctor = ConstructorParameters<typeof MongoMemoryService>;
    const svc = new MongoMemoryService({} as Ctor[0], meta as unknown as Ctor[1], { limits: fixedLimits(), logger });

    expect(await svc.listMetadata('sessions')).toEqual([
      { key: 'no-time', data: { id: 'no-time' }, updatedAt: 0 },
      { key: 'good', data: { id: 'good' }, updatedAt: 5 },
    ]);
    expect(warns).toEqual([
      '元数据 sessions/null 的 data 不是对象，已跳过',
      '元数据 sessions/array 的 data 不是对象，已跳过',
    ]);
  });

  it('files：文件不是 data 为对象的 JSON 对象的条目跳过，点名并带上原因；缺写入时间或不是数字的照常返回，updatedAt 为 0', () =>
    withFiles(async ({ mem, warns, goodAt, file }) => {
      expect(await mem.listMetadata('sessions')).toEqual([
        { key: 'good', data: { id: 'good' }, updatedAt: goodAt },
        { key: 'no-time', data: { id: 'no-time' }, updatedAt: 0 },
        { key: 'text-time', data: { id: 'text-time' }, updatedAt: 0 },
      ]);
      expect(warns.toSorted()).toEqual(
        Object.entries(FILE_REASONS).map(
          ([key, reason]) => `元数据 sessions/${key} 读不出（文件 ${file(key)}）：${reason}，已跳过`,
        ),
      );
    }));
});

// listMetadataKeys 只列键、不读 data：读不出的条目也在其中，按命名空间整体清理（clearMetadataNamespaces）靠它把坏条目一并删掉
describe('listMetadataKeys 连读不出的条目一并列出', () => {
  it('sqlite：只列本命名空间的键，data 不是 JSON 对象的行也列出，不记 warn', async () => {
    const db = new DatabaseSync(':memory:');
    const { warns, logger } = recordingWarn();
    const svc = new SQLiteMemoryService(db, { limits: fixedLimits(), logger });
    await svc.saveMetadata('sessions', 'good', { id: 'good' });
    await svc.saveMetadata('other', 'elsewhere', { id: 'elsewhere' });
    const insert = db.prepare("INSERT INTO metadata (namespace, key, data) VALUES ('sessions', ?, ?)");
    insert.run('broken', '{not json');
    insert.run('array', '[1,2]');

    expect((await svc.listMetadataKeys('sessions')).toSorted()).toEqual(['array', 'broken', 'good']);
    expect(await svc.listMetadataKeys('none')).toEqual([]);
    expect(warns).toEqual([]);
  });

  it('mongodb：按命名空间查、只投影 key，data 不是对象的文档也列出', async () => {
    const docs = [{ key: 'null' }, { key: 'good' }];
    const calls: unknown[] = [];
    const meta = {
      find: (filter: unknown) => {
        calls.push(['find', filter]);
        return {
          project: (projection: unknown) => {
            calls.push(['project', projection]);
            return { toArray: async () => docs };
          },
        };
      },
    };
    const { warns, logger } = recordingWarn();
    type Ctor = ConstructorParameters<typeof MongoMemoryService>;
    const svc = new MongoMemoryService({} as Ctor[0], meta as unknown as Ctor[1], { limits: fixedLimits(), logger });

    expect(await svc.listMetadataKeys('sessions')).toEqual(['null', 'good']);
    expect(calls).toEqual([
      ['find', { namespace: 'sessions' }],
      ['project', { _id: 0, key: 1 }],
    ]);
    expect(warns).toEqual([]);
  });

  it('files：只列本命名空间的键，读不出的条目也列出，不记 warn', () =>
    withFiles(async ({ mem, warns }) => {
      await mem.saveMetadata('other', 'elsewhere', { id: 'elsewhere' });
      expect(await mem.listMetadataKeys('sessions')).toEqual(
        ['good', 'no-time', 'text-time', 'null', 'array', 'bare', 'plain', 'broken'].toSorted(),
      );
      expect(await mem.listMetadataKeys('none')).toEqual([]);
      expect(warns).toEqual([]);
    }));
});

// 单读一条读不出的条目：报错点名 namespace 与 key，不交回不是对象的值；当作没有的话，调用方随后的保存会把这条盖掉
describe('getMetadata 读到读不出的条目时报错点名', () => {
  it('sqlite：data 不是 JSON 对象的行报错点名；读得出的照常返回，没有的为 undefined', async () => {
    const db = new DatabaseSync(':memory:');
    const svc = new SQLiteMemoryService(db, { limits: fixedLimits(), ...recordingWarn() });
    await svc.saveMetadata('sessions', 'good', { id: 'good' });
    const insert = db.prepare("INSERT INTO metadata (namespace, key, data) VALUES ('sessions', ?, ?)");
    insert.run('broken', '{not json');
    insert.run('null', 'null');
    insert.run('array', '[1,2]');

    for (const key of ['broken', 'null', 'array']) {
      await expect(svc.getMetadata('sessions', key)).rejects.toThrow(`元数据 sessions/${key} 不是 JSON 对象`);
    }
    expect(await svc.getMetadata('sessions', 'good')).toEqual({ id: 'good' });
    expect(await svc.getMetadata('sessions', 'absent')).toBeUndefined();
  });

  it('mongodb：data 不是对象的文档报错点名；读得出的照常返回，没有的为 undefined', async () => {
    const docs: Record<string, unknown> = {
      null: { namespace: 'sessions', key: 'null', data: null },
      array: { namespace: 'sessions', key: 'array', data: [1, 2] },
      missing: { namespace: 'sessions', key: 'missing' },
      good: { namespace: 'sessions', key: 'good', data: { id: 'good' } },
    };
    const meta = { findOne: async ({ key }: { key: string }) => docs[key] ?? null };
    type Ctor = ConstructorParameters<typeof MongoMemoryService>;
    const svc = new MongoMemoryService({} as Ctor[0], meta as unknown as Ctor[1], {
      limits: fixedLimits(),
      ...recordingWarn(),
    });

    for (const key of ['null', 'array', 'missing']) {
      await expect(svc.getMetadata('sessions', key)).rejects.toThrow(`元数据 sessions/${key} 的 data 不是对象`);
    }
    expect(await svc.getMetadata('sessions', 'good')).toEqual({ id: 'good' });
    expect(await svc.getMetadata('sessions', 'absent')).toBeUndefined();
  });

  it('files：文件不是 data 为对象的 JSON 对象的条目报错点名，带上原因，解析的原错误放在 cause 里；读得出的照常返回，没有的为 undefined', () =>
    withFiles(async ({ mem, file }) => {
      for (const [key, reason] of Object.entries(FILE_REASONS)) {
        await expect(mem.getMetadata('sessions', key)).rejects.toMatchObject({
          message: `元数据 sessions/${key} 读不出（文件 ${file(key)}）：${reason}`,
        });
      }
      await expect(mem.getMetadata('sessions', 'broken')).rejects.toMatchObject({ cause: parseError(BROKEN) });
      expect(await mem.getMetadata('sessions', 'good')).toEqual({ id: 'good' });
      expect(await mem.getMetadata('sessions', 'absent')).toBeUndefined();
    }));
});
