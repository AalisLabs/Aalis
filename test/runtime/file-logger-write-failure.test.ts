import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { setupFileLogger } from '../../packages/runtime/src/file-logger.js';
import { logHub } from '../../packages/runtime/src/log-hub.js';
import { DefaultLogger, type LogEntry, parseLogLine } from '../../packages/schema-log/src/index.js';

// ════════════════════════════════════════════════════════════
// 文件日志写不进去时：经日志管线记一条 error 点出来（控制台与界面的日志页看得到），写明哪个文件、什么原因。
// 同一种失败只记一条：这条 error 自己也要写进文件、同样会失败，不能由此一直记下去。换一种失败再记一条。
// 写得进去之后照常写。清空就失败、没装上的不记这一条：那次失败已经抛给调用方。
// ════════════════════════════════════════════════════════════

// 每追加成一条之后调一次 afterAppend：用来造「一直有新日志进来」。failOnce 给了就让下一次追加以它失败
const hook = vi.hoisted(() => ({
  afterAppend: undefined as undefined | (() => void),
  failOnce: undefined as undefined | Error,
}));
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async appendFile(...args: Parameters<typeof fs.appendFile>) {
      const failure = hook.failOnce;
      hook.failOnce = undefined;
      if (failure) throw failure;
      await fs.appendFile(...args);
      hook.afterAppend?.();
    },
  };
});

describe('文件日志的冲洗', () => {
  it('只等调用那一刻排着的：每写完一条又来一条时也返回', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-filelog-'));
    const handle = await setupFileLogger(join(dir, 'latest.log'), 'aalis:runtime');
    const log = new DefaultLogger('file-log-probe', 'info', logHub);
    let written = 0;
    hook.afterAppend = () => {
      if (++written < 200) log.info('next');
    };
    try {
      log.info('first');
      await handle.flush();
      expect(written).toBeLessThan(200);
      expect(readFileSync(handle.path, 'utf-8')).toContain('first');
    } finally {
      hook.afterAppend = undefined;
      await handle.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('订阅日志的回调里记一条再冲洗：兑现时这一条也写完了', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-filelog-'));
    const handle = await setupFileLogger(join(dir, 'latest.log'), 'aalis:runtime');
    const log = new DefaultLogger('file-log-probe', 'info', logHub);
    let flushed!: Promise<void>;
    const off = logHub.onEntry(entry => {
      if (entry.message !== 'outer') return;
      log.info('inner');
      flushed = handle.flush();
    });
    try {
      log.info('outer');
      await flushed;
      const lines = readFileSync(handle.path, 'utf-8').trim().split('\n');
      expect(lines.map(line => parseLogLine(line)?.message)).toEqual(['outer', 'inner']);
    } finally {
      off();
      await handle.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('等的途中点出了一种写失败：点出它的那条写完才返回', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-filelog-'));
    const handle = await setupFileLogger(join(dir, 'latest.log'), 'aalis:runtime');
    try {
      hook.failOnce = Object.assign(new Error('写满了'), { code: 'ENOSPC' });
      new DefaultLogger('file-log-probe', 'info', logHub).info('lost');
      await handle.flush();
      expect(readFileSync(handle.path, 'utf-8')).toContain('ENOSPC');
    } finally {
      hook.failOnce = undefined;
      await handle.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('文件日志写失败', () => {
  it('记一条 error 点出来，同一种失败不再记；换一种失败再记一条；恢复后照常写', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-filelog-'));
    const logs = join(dir, 'logs');
    const file = join(logs, 'latest.log');
    const reported: LogEntry[] = [];
    const off = logHub.onEntry(entry => {
      if (entry.scope === 'aalis:runtime' && entry.level === 'error') reported.push(entry);
    });
    const handle = await setupFileLogger(file, 'aalis:runtime');
    const log = new DefaultLogger('file-log-probe', 'info', logHub);
    try {
      log.info('one');
      await handle.flush();
      expect(readFileSync(file, 'utf-8')).toContain('one');
      expect(reported).toEqual([]);

      // 日志文件的位置上成了一个目录：追加写失败
      rmSync(file);
      mkdirSync(file);
      log.info('two');
      log.info('three');
      await handle.flush();
      expect(reported).toHaveLength(1);
      expect(reported[0].message).toContain(file);
      expect(reported[0].message).toContain('EISDIR');

      // 整个目录没了：另一种失败，再记一条
      rmSync(logs, { recursive: true });
      log.info('four');
      log.info('five');
      await handle.flush();
      expect(reported).toHaveLength(2);
      expect(reported[1].message).toContain('ENOENT');

      // 目录回来了：照常写，不再有新的提示
      mkdirSync(logs);
      log.info('six');
      await handle.flush();
      expect(readFileSync(file, 'utf-8')).toContain('six');
      expect(reported).toHaveLength(2);
    } finally {
      off();
      await handle.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('清空就失败、没装上：只把这次失败抛给调用方，不另记「写不进去」', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-filelog-'));
    // 文件名超长：目录建得出来，清空这一次写入失败
    const file = join(dir, 'logs', `${'x'.repeat(300)}.log`);
    const reported: LogEntry[] = [];
    const off = logHub.onEntry(entry => {
      if (entry.scope === 'aalis:runtime' && entry.level === 'error') reported.push(entry);
    });
    // 清空期间一直有日志进来，排在清空后面
    const log = new DefaultLogger('file-log-probe', 'info', logHub);
    let pumping = true;
    const pump = (): void => {
      if (!pumping) return;
      log.info('during');
      setImmediate(pump);
    };
    setImmediate(pump);
    try {
      await expect(setupFileLogger(file, 'aalis:runtime')).rejects.toMatchObject({ code: 'ENAMETOOLONG' });
      pumping = false;
      // 清空失败后排着的那几条都不写（拒绝沿队列传下去，由没装上的那一支接住）；多等几拍，确认没有另记写失败
      for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
      expect(reported).toEqual([]);
    } finally {
      pumping = false;
      off();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
