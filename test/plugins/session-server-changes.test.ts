import { Buffer } from 'node:buffer';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CheckpointChange, checkpoint } from '../../packages/api-checkpoint/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, type Logger, provide } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { client } from '../fixtures/session-client.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 会话服务的「改动」：changes/list 列出检查点记下的这个会话改过的文件（状态按改动，改名的路径是目标、from 是原路径），
// changes/file 给一个文件改动前（检查点的备份）与现在（经这条连接的身份签的触及凭据开的本机文件视图读）的差异：按行求，两侧
// 从第 1 行编号，上下文 3 行；含 NUL 或不是合法 UTF-8 的按二进制；没留备份、读不了现在的内容、差异太大的写明原因。
// 检查点不在时两个方法回 unsupported（功能位 changes 随它上下线，见 session-server-timeline 的功能位用例）。检查点、触及与本机
// 文件视图用替身
// ════════════════════════════════════════════════════════════

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const CREDENTIAL = Object.freeze({});

const apps: App[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** 检查点记下的一条改动：original 交出给的改动前内容 */
const change = (
  path: string,
  action: CheckpointChange['action'],
  original: Buffer | null | undefined,
  toPath?: string,
): CheckpointChange => ({ path, action, ...(toPath === undefined ? {} : { toPath }), original: async () => original });

/** 一个文件按行：l1 到 l{count}，changed 里的行号改成大写 */
const numbered = (count: number, changed: number[] = []) =>
  Array.from({ length: count }, (_, i) => (changed.includes(i + 1) ? `L${i + 1}` : `l${i + 1}`)).join('\n');

const context = (text: string) => ({ op: 'context', text });
const removed = (text: string) => ({ op: 'removed', text });
const added = (text: string) => ({ op: 'added', text });

/**
 * 会话管理与会话服务，默认工作区里有一个会话。disk 是本机文件现在的样子，refused 里的路径读的时候被拒，reads 记下读过内容的
 * 路径
 */
async function setup({ withReach = true } = {}) {
  const { app } = hostedApp({}, { logger: silent });
  apps.push(app);
  const home = mkdtempSync(join(tmpdir(), 'aalis-session-server-changes-'));
  homes.push(home);
  provideHostPaths(app, home);
  await registerHubs(app);
  const host = app.bind({ provide, sessionManager, sessionProtocol });
  host.provide.use(memory, fakeMemory() as never);
  const disk = new Map<string, Buffer>();
  const refused = new Set<string>();
  const opened: unknown[] = [];
  const reads: string[] = [];
  const current = (path: string) => {
    if (refused.has(path)) throw new Error(`这个会话关闭了本机读写，读不了 ${path}`);
    const data = disk.get(path);
    if (data === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    return data;
  };
  const local = {
    async stat(path: string) {
      return { size: current(path).byteLength };
    },
    async readFile(path: string) {
      reads.push(path);
      return current(path);
    },
  };
  host.provide.use(storage, {
    ...memoryStorage(new Map(), home),
    local(credential: unknown) {
      opened.push(credential);
      return local;
    },
  } as never);
  const issued: unknown[] = [];
  if (withReach) {
    host.provide.use(reach, {
      homeOf: () => '/zz-home',
      async forCall(call: unknown) {
        issued.push(call);
        return CREDENTIAL;
      },
    } as never);
  }
  await app.plugin(sessionManagerPlugin);
  await app.plugin(sessionServerPlugin, {});
  await pluginsSettled(app);
  const sessionId = (await host.sessionManager.use.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
  const changes: CheckpointChange[] = [];
  const offCheckpoint = host.provide.use(checkpoint, {
    changes: async (id: string) => (id === sessionId ? changes : []),
  } as never);
  const c = client(host.sessionProtocol.use);
  await c.init();
  const file = (path: string) => c.call('changes/file', { sessionId, path });
  return { sessionId, disk, refused, opened, reads, issued, changes, offCheckpoint, c, file };
}

describe('changes/list', () => {
  it('每个改过的路径一行：覆盖是 modified、新建是 added、删除是 deleted，改名是 renamed（路径是目标，from 是原路径）', async () => {
    const { sessionId, changes, c } = await setup();
    changes.push(
      change('/w/a.txt', 'write', Buffer.from('a')),
      change('/w/new.txt', 'write-new', null),
      change('/w/gone.txt', 'delete', Buffer.from('g')),
      change('/w/old.txt', 'rename', Buffer.from('o'), '/w/moved.txt'),
    );
    expect(await c.call('changes/list', { sessionId })).toEqual({
      files: [
        { path: '/w/a.txt', status: 'modified' },
        { path: '/w/new.txt', status: 'added' },
        { path: '/w/gone.txt', status: 'deleted' },
        { path: '/w/moved.txt', status: 'renamed', from: '/w/old.txt' },
      ],
    });
  });

  it('会话不存在回 not-found；检查点不在时两个方法回 unsupported', async () => {
    const { sessionId, offCheckpoint, c } = await setup();
    expect((await c.fail('changes/list', { sessionId: 'zz-missing' })).data?.code).toBe('not-found');
    offCheckpoint();
    await vi.waitFor(async () => expect((await c.fail('changes/list', { sessionId })).data?.code).toBe('unsupported'));
    expect((await c.fail('changes/file', { sessionId, path: '/w/a.txt' })).data?.code).toBe('unsupported');
  });
});

describe('changes/file', () => {
  it('文本差异：两侧从第 1 行编号，上下文 3 行，相隔远的改动分成几块，近的并成一块', async () => {
    const { changes, disk, file } = await setup();
    changes.push(change('/w/far.txt', 'write', Buffer.from(numbered(20))));
    changes.push(change('/w/near.txt', 'write', Buffer.from(numbered(20))));
    disk.set('/w/far.txt', Buffer.from(numbered(20, [5, 16])));
    disk.set('/w/near.txt', Buffer.from(numbered(20, [5, 11])));
    expect(await file('/w/far.txt')).toEqual({
      kind: 'text',
      hunks: [
        {
          oldStart: 2,
          newStart: 2,
          lines: [context('l2'), context('l3'), context('l4'), removed('l5'), added('L5')].concat([
            context('l6'),
            context('l7'),
            context('l8'),
          ]),
        },
        {
          oldStart: 13,
          newStart: 13,
          lines: [context('l13'), context('l14'), context('l15'), removed('l16'), added('L16')].concat([
            context('l17'),
            context('l18'),
            context('l19'),
          ]),
        },
      ],
    });
    const near = await file('/w/near.txt');
    expect(near.kind === 'text' && near.hunks.map(hunk => [hunk.oldStart, hunk.lines.length])).toEqual([[2, 15]]);
  });

  it('改之前不存在的：全是加的行；已删掉的：全是删的行；与改动前相同（如回滚过）：没有块', async () => {
    const { changes, disk, file } = await setup();
    changes.push(
      change('/w/new.txt', 'write-new', null),
      change('/w/gone.txt', 'delete', Buffer.from('g1\ng2')),
      change('/w/same.txt', 'write', Buffer.from('s')),
    );
    disk.set('/w/new.txt', Buffer.from('n1\nn2'));
    disk.set('/w/same.txt', Buffer.from('s'));
    expect(await file('/w/new.txt')).toEqual({
      kind: 'text',
      hunks: [{ oldStart: 1, newStart: 1, lines: [added('n1'), added('n2')] }],
    });
    expect(await file('/w/gone.txt')).toEqual({
      kind: 'text',
      hunks: [{ oldStart: 1, newStart: 1, lines: [removed('g1'), removed('g2')] }],
    });
    expect(await file('/w/same.txt')).toEqual({ kind: 'text', hunks: [] });
  });

  it('任一侧含 NUL 或不是合法 UTF-8 的按二进制；BOM 照原样留着，只差 BOM 的照样有差异', async () => {
    const { changes, disk, file } = await setup();
    changes.push(
      change('/w/nul.bin', 'write', Buffer.from('a\0b')),
      change('/w/latin.txt', 'write', Buffer.from('ok')),
      change('/w/bom.txt', 'write', Buffer.from('b')),
    );
    disk.set('/w/nul.bin', Buffer.from('ab'));
    disk.set('/w/latin.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    disk.set('/w/bom.txt', Buffer.from('﻿b'));
    expect(await file('/w/nul.bin')).toEqual({ kind: 'binary' });
    expect(await file('/w/latin.txt')).toEqual({ kind: 'binary' });
    expect(await file('/w/bom.txt')).toEqual({
      kind: 'text',
      hunks: [{ oldStart: 1, newStart: 1, lines: [removed('b'), added('﻿b')] }],
    });
  });

  it('看不了差异的写明原因：没留备份、读不了现在的内容（如关闭档）、差异太大；改名的按目标路径取，读的是目标', async () => {
    const { changes, disk, refused, file } = await setup();
    const side = (mark: string) => Array.from({ length: 600 }, (_, i) => `${mark}${i}`).join('\n');
    changes.push(
      change('/w/big.txt', 'write', undefined),
      change('/w/locked.txt', 'write', Buffer.from('x')),
      change('/w/huge.txt', 'write', Buffer.from(side('a'))),
      change('/w/old.txt', 'rename', Buffer.from('o'), '/w/moved.txt'),
    );
    refused.add('/w/locked.txt');
    disk.set('/w/huge.txt', Buffer.from(side('b')));
    disk.set('/w/moved.txt', Buffer.from('o'));
    expect(await file('/w/big.txt')).toEqual({
      kind: 'unavailable',
      reason: '没留改动前的备份（超过大小上限、读不出或是目录），看不了差异',
    });
    expect(await file('/w/locked.txt')).toEqual({
      kind: 'unavailable',
      reason: '这个会话关闭了本机读写，读不了 /w/locked.txt',
    });
    expect(await file('/w/huge.txt')).toEqual({ kind: 'unavailable', reason: '增删的行太多，不列出差异' });
    expect(await file('/w/moved.txt')).toEqual({ kind: 'text', hunks: [] });
  });

  it('现在的文件超过 10 MB 的不读它的内容，写明原因', async () => {
    const { changes, disk, reads, file } = await setup();
    const limit = 10 * 1024 * 1024;
    changes.push(change('/w/log.txt', 'write', Buffer.from('a')), change('/w/edge.txt', 'write', Buffer.from('a')));
    disk.set('/w/log.txt', Buffer.alloc(limit + 1, 'b'));
    disk.set('/w/edge.txt', Buffer.alloc(limit, 'b'));
    expect(await file('/w/log.txt')).toEqual({
      kind: 'unavailable',
      reason: '这个文件现在超过 10 MB，不读它的内容，不列出差异',
    });
    expect(reads).toEqual([]);
    expect(await file('/w/edge.txt')).toMatchObject({ kind: 'text' });
    expect(reads).toEqual(['/w/edge.txt']);
  });

  it('现在的内容经这条连接的身份签的触及凭据读；触及不在时读不了，写明原因', async () => {
    const reached = await setup();
    reached.changes.push(change('/w/a.txt', 'write', Buffer.from('a')));
    reached.disk.set('/w/a.txt', Buffer.from('a'));
    await reached.file('/w/a.txt');
    expect(reached.issued).toEqual([
      { sessionId: reached.sessionId, platform: 'webui', people: [{ platform: 'webui', userId: 'console' }] },
    ]);
    expect(reached.opened).toEqual([CREDENTIAL]);

    const { changes, file } = await setup({ withReach: false });
    changes.push(change('/w/a.txt', 'write', Buffer.from('a')));
    expect(await file('/w/a.txt')).toEqual({
      kind: 'unavailable',
      reason: '没有触及服务或存储的本机文件视图，读不了这个文件现在的内容',
    });
  });

  it('改动里没有的路径回 not-found', async () => {
    const { sessionId, c } = await setup();
    expect((await c.fail('changes/file', { sessionId, path: '/w/zz.txt' })).data?.code).toBe('not-found');
  });
});
