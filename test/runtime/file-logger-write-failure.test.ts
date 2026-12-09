import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { setupFileLogger } from '../../packages/runtime/src/file-logger.js';
import { logHub } from '../../packages/runtime/src/log-hub.js';
import { DefaultLogger, type LogEntry } from '../../packages/schema-log/src/index.js';

// ════════════════════════════════════════════════════════════
// 文件日志写不进去时：经日志管线记一条 error 点出来（控制台与界面的日志页看得到），写明哪个文件、什么原因。
// 同一种失败只记一条：这条 error 自己也要写进文件、同样会失败，不能由此一直记下去。换一种失败再记一条。
// 写得进去之后照常写。清空就失败、没装上的不记这一条：那次失败已经抛给调用方。
// ════════════════════════════════════════════════════════════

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
    // 提示本身也排进写入队列：冲洗两遍，把它引出的那一次写入也等完
    const settle = async (): Promise<void> => {
      await handle.flush();
      await handle.flush();
    };
    try {
      log.info('one');
      await settle();
      expect(readFileSync(file, 'utf-8')).toContain('one');
      expect(reported).toEqual([]);

      // 日志文件的位置上成了一个目录：追加写失败
      rmSync(file);
      mkdirSync(file);
      log.info('two');
      log.info('three');
      await settle();
      expect(reported).toHaveLength(1);
      expect(reported[0].message).toContain(file);
      expect(reported[0].message).toContain('EISDIR');

      // 整个目录没了：另一种失败，再记一条
      rmSync(logs, { recursive: true });
      log.info('four');
      log.info('five');
      await settle();
      expect(reported).toHaveLength(2);
      expect(reported[1].message).toContain('ENOENT');

      // 目录回来了：照常写，不再有新的提示
      mkdirSync(logs);
      log.info('six');
      await settle();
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
      // 排着的那几条各自失败一次，等它们都过完
      for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
      expect(reported).toEqual([]);
    } finally {
      pumping = false;
      off();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
