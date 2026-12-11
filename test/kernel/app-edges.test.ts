import { afterEach, describe, expect, it } from 'vitest';
import { Kernel } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { reportTo } from '../helpers/report-to.js';

// Kernel 外壳的可观测行为：构造选项。

type Level = 'debug' | 'info' | 'warn' | 'error';
type LogRecord = { level: Level; message: string };

/** 记录全部日志的 Logger；child 共用同一份记录，便于按条断言 */
function recordingLogger(): Logger & { messages(level: Level): string[] } {
  const records: LogRecord[] = [];
  const at = (level: Level) => (message: string) => void records.push({ level, message });
  const logger = {
    messages: (level: Level) => records.filter(r => r.level === level).map(r => r.message),
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: () => logger,
  };
  return logger;
}

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
function track<T extends Kernel>(app: T): T {
  apps.push(app);
  return app;
}

describe('构造选项', () => {
  it('构造不记版本行：只有服务登记的调试行，过后也不补记', async () => {
    const log = recordingLogger();
    track(new Kernel({ report: reportTo(log) }));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect((['info', 'warn', 'error'] as const).flatMap(level => log.messages(level))).toEqual([]);
    expect(log.messages('debug').filter(message => !message.startsWith('服务已注册: '))).toEqual([]);
  });
});
