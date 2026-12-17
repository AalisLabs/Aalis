import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { parseLogLine } from '@aalis/schema-log';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installConsoleSink } from '../../packages/runtime/src/console-sink.js';
import { appendCrashLog, setupFileLogger } from '../../packages/runtime/src/file-logger.js';
import { logHub } from '../../packages/runtime/src/log-hub.js';
import { DefaultLogger } from '../../packages/schema-log/src/index.js';
import { fileHostLogs } from '../fixtures/host-logs.js';

/**
 * runtime/console-sink + file-logger 集成测试
 */

// 文件日志装载时清空 latest.log 的那次写入：hold 给了就等它再写，started 在开始写时兑现；不给照常写
const truncate = vi.hoisted(() => ({
  hold: undefined as Promise<void> | undefined,
  started: undefined as (() => void) | undefined,
}));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    appendFile: vi.fn(fs.appendFile),
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      truncate.started?.();
      await truncate.hold;
      return fs.writeFile(...args);
    },
  };
});

describe('runtime console-sink', () => {
  let originalLog: typeof console.log;
  let captured: string[];
  beforeEach(() => {
    captured = [];
    originalLog = console.log;
    console.log = (...args: unknown[]) => {
      captured.push(args.map(String).join(' '));
    };
  });
  afterEach(() => {
    console.log = originalLog;
  });

  it('installConsoleSink 接管输出后 Logger.info 走 console.log', () => {
    const handle = installConsoleSink();
    try {
      new DefaultLogger('runtime-test', 'info', logHub).info('hello-from-runtime');
      expect(captured.some(line => line.includes('hello-from-runtime'))).toBe(true);
      expect(captured.some(line => line.includes('runtime-test'))).toBe(true);
    } finally {
      handle.dispose();
    }
  });

  it("target: 'stderr' 时走 console.error，不碰 console.log", () => {
    const errCaptured: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errCaptured.push(args.map(String).join(' '));
    };
    const handle = installConsoleSink({ target: 'stderr' });
    try {
      new DefaultLogger('runtime-test', 'info', logHub).info('to-stderr');
      expect(errCaptured.some(line => line.includes('to-stderr'))).toBe(true);
      expect(captured.some(line => line.includes('to-stderr'))).toBe(false);
    } finally {
      handle.dispose();
      console.error = originalError;
    }
  });

  it("minLevel: 'warn' 时 warn 照写，info 不写", () => {
    const handle = installConsoleSink({ minLevel: 'warn' });
    try {
      const logger = new DefaultLogger('runtime-test', 'info', logHub);
      logger.info('below-min');
      logger.warn('at-min');
      expect(captured.some(line => line.includes('at-min'))).toBe(true);
      expect(captured.some(line => line.includes('below-min'))).toBe(false);
    } finally {
      handle.dispose();
    }
  });

  it('正文与来源里的控制字符写成看得见的转义，终端不照着执行；换行与制表符照原样', () => {
    const handle = installConsoleSink();
    try {
      // 依次是：改窗口标题（ESC ] … BEL）、回到行首（CR）、清屏（单字节的 CSI，U+009B）、删除符
      const hostile = 'a\x1b]0;zz-title\x07b\rc\x9b2Jd\x7fe';
      new DefaultLogger('zz\x1b[2Jscope', 'info', logHub).info(`${hostile}\n\tnext`);
      expect(captured).toHaveLength(1);
      const line = captured[0] ?? '';
      expect(line).toContain('zz\\x1b[2Jscope');
      expect(line).toContain('a\\x1b]0;zz-title\\x07b\\x0dc\\x9b2Jd\\x7fe\n\tnext');
    } finally {
      handle.dispose();
    }
  });

  it('dispose 后不再转发新日志', () => {
    const handle = installConsoleSink();
    handle.dispose();
    captured.length = 0;
    new DefaultLogger('after-dispose', 'info', logHub).info('should-not-appear');
    expect(captured.some(line => line.includes('should-not-appear'))).toBe(false);
  });
});

describe('runtime console-sink 的染色', () => {
  const repoRoot = resolve(import.meta.dirname, '..', '..');
  const source = (path: string) => JSON.stringify(pathToFileURL(join(repoRoot, path)).href);

  interface Setup {
    /** chalk 载入时看到的两条流（stdout、stderr）是不是终端 */
    ttys: readonly boolean[];
    /** 装 sink 时两条流的 isTTY，缺省同 ttys */
    streams?: readonly boolean[];
    /** 子进程启动时的环境 */
    atLoad?: Record<string, string>;
    /** 载入之后、装 sink 之前才设的环境 */
    atInstall?: Record<string, string>;
  }

  /**
   * 在子进程里摆好两条流是不是终端，装上写 stdout 与写 stderr 的两个 sink、各级别记一条，交回两条流的输出。chalk 载入时就按终端与
   * 环境变量定下色深，进程内改不了，所以分开摆：载入前摆 chalk 看到的，装 sink 前摆本模块看到的
   */
  function sinkOutputs({ ttys, streams = ttys, atLoad = {}, atInstall = {} }: Setup) {
    const script = `
      import tty from 'node:tty';
      const ttys = ${JSON.stringify(ttys)};
      tty.isatty = fd => ttys[fd - 1] === true;
      const { installConsoleSink } = await import(${source('packages/runtime/src/console-sink.ts')});
      const { logHub } = await import(${source('packages/runtime/src/log-hub.ts')});
      const { DefaultLogger } = await import(${source('packages/schema-log/src/index.ts')});
      const streams = ${JSON.stringify(streams)};
      Object.defineProperty(process.stdout, 'isTTY', { value: streams[0] });
      Object.defineProperty(process.stderr, 'isTTY', { value: streams[1] });
      Object.assign(process.env, ${JSON.stringify(atInstall)});
      installConsoleSink({ target: 'stdout' });
      installConsoleSink({ target: 'stderr' });
      const log = new DefaultLogger('t', 'debug', logHub);
      for (const level of ['debug', 'info', 'warn', 'error']) log[level](level);`;
    return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: repoRoot,
      encoding: 'utf-8',
      timeout: 20_000,
      // 不继承外面的环境：FORCE_COLOR、NO_COLOR、CI 与 TERM 都会左右 chalk 的判断
      env: {
        PATH: process.env.PATH,
        TERM: 'xterm-256color',
        TSX_TSCONFIG_PATH: join(repoRoot, 'tsconfig.test.json'),
        ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
        ...atLoad,
      },
    });
  }

  // 时间每次不同，比对前换成占位；时间、级别与作用域三段的颜色：时间灰，级别按级别，作用域品红
  const shown = (output: string) => output.replace(/\d\d:\d\d:\d\d\.\d{3}/g, 'HH:MM:SS.mmm');
  const paint = (code: number, s: string) => `\x1b[${code}m${s}\x1b[39m`;
  const levels = [
    ['DEBUG', 90, 'debug'],
    ['INFO ', 36, 'info'],
    ['WARN ', 33, 'warn'],
    ['ERROR', 31, 'error'],
  ] as const;
  const PLAIN = levels.map(([label, , message]) => `HH:MM:SS.mmm ${label} t ${message}\n`).join('');
  const COLORED = levels
    .map(
      ([label, code, message]) => `${paint(90, 'HH:MM:SS.mmm')} ${paint(code, label)} ${paint(35, 't')} ${message}\n`,
    )
    .join('');

  it.each<{ label: string; setup: Setup; colored: readonly boolean[] }>([
    { label: '只有 stdout 是终端', setup: { ttys: [true, false] }, colored: [true, false] },
    { label: '只有 stderr 是终端', setup: { ttys: [false, true] }, colored: [false, true] },
    {
      label: '都不是终端、FORCE_COLOR=1',
      setup: { ttys: [false, false], atLoad: { FORCE_COLOR: '1' } },
      colored: [true, true],
    },
    {
      label: '都不是终端、载入模块后才设 FORCE_COLOR=1',
      setup: { ttys: [false, false], atInstall: { FORCE_COLOR: '1' } },
      colored: [true, true],
    },
    {
      label: '都是终端、装 sink 时 FORCE_COLOR=0',
      setup: { ttys: [true, true], atInstall: { FORCE_COLOR: '0' } },
      colored: [false, false],
    },
    {
      label: '都是终端、装 sink 时 FORCE_COLOR=false',
      setup: { ttys: [true, true], atInstall: { FORCE_COLOR: 'false' } },
      colored: [false, false],
    },
    {
      label: '都是终端、装 sink 时 NO_COLOR=1',
      setup: { ttys: [true, true], atInstall: { NO_COLOR: '1' } },
      colored: [false, false],
    },
    {
      label: '都是终端、FORCE_COLOR=1 优先于 NO_COLOR=1',
      setup: { ttys: [true, true], atInstall: { FORCE_COLOR: '1', NO_COLOR: '1' } },
      colored: [true, true],
    },
    {
      label: '装 sink 时 stdout 的 isTTY 不是真',
      setup: { ttys: [true, true], streams: [false, true] },
      colored: [false, true],
    },
  ])('按实际写的那条流决定染不染色：$label', ({ setup, colored: [stdoutColored, stderrColored] }) => {
    const r = sinkOutputs(setup);
    expect(r.status, r.stderr).toBe(0);
    expect(shown(r.stdout)).toBe(stdoutColored ? COLORED : PLAIN);
    expect(shown(r.stderr)).toBe(stderrColored ? COLORED : PLAIN);
  });
});

describe('runtime file-logger', () => {
  let dir: string;
  let logFile: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aalis-flog-'));
    logFile = join(dir, 'latest.log');
  });
  afterEach(() => {
    // 排好的失败没被用掉的（实现改坏时）不留给下一条用例
    vi.mocked(appendFile).mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it('setupFileLogger 记录后续日志到文件', async () => {
    const handle = await setupFileLogger(logFile, 'aalis:runtime');
    try {
      new DefaultLogger('flog', 'info', logHub).warn('later-msg');
      new DefaultLogger('flog', 'info', logHub).info('another');
      await handle.flush();
      const content = readFileSync(logFile, 'utf-8');
      expect(content.startsWith('\n')).toBe(false);
      const entries = content.split('\n').filter(Boolean).map(parseLogLine);
      expect(entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ scope: 'flog', level: 'warn', message: 'later-msg' }),
          expect.objectContaining({ scope: 'flog', level: 'info', message: 'another' }),
        ]),
      );
    } finally {
      await handle.dispose();
    }
  });

  it('同一种追加失败留下半行时，每次都能读回排在后面的完整记录，恢复后不多写空行', async () => {
    const handle = await setupFileLogger(logFile, 'aalis:runtime');
    const log = new DefaultLogger('flog', 'info', logHub);
    const logs = fileHostLogs(logHub, handle, log);
    try {
      for (const message of ['首次恢复', '再次恢复']) {
        vi.mocked(appendFile).mockImplementationOnce(async () => {
          appendFileSync(logFile, '残行');
          throw new Error('写到一半');
        });
        log.info('没写完');
        log.info(message);
        await handle.flush();
      }
      const entries = await logs.recent(10, { match: entry => entry.level === 'info' });
      expect(entries.map(entry => entry.message)).toEqual(['首次恢复', '再次恢复']);
      expect(readFileSync(logFile, 'utf-8')).not.toContain('\n\n');
    } finally {
      await handle.dispose();
    }
  });

  it('一条追加失败、点出它的那条诊断又追加失败：等一次 flush 就能读到后一次失败的诊断', async () => {
    const handle = await setupFileLogger(logFile, 'aalis:runtime');
    try {
      for (const message of ['失败 1', '失败 2']) vi.mocked(appendFile).mockRejectedValueOnce(new Error(message));
      new DefaultLogger('flog', 'info', logHub).info('最后一条');
      await handle.flush();
      expect(readEntries(logFile)).toMatchObject([{ level: 'error', message: expect.stringContaining('失败 2') }]);
    } finally {
      await handle.dispose();
    }
  });

  it('清空文件还没写完时到的条目照样写进文件，排在清空之后', async () => {
    writeFileSync(logFile, 'prev-run\n');
    let release!: () => void;
    truncate.hold = new Promise<void>(r => {
      release = r;
    });
    const started = new Promise<void>(r => {
      truncate.started = r;
    });
    try {
      const setup = setupFileLogger(logFile, 'aalis:runtime');
      await started;
      new DefaultLogger('flog', 'info', logHub).info('while-truncating');
      release();
      const handle = await setup;
      await handle.dispose();
      expect(readEntries(logFile).map(e => e.message)).toEqual(['while-truncating']);
    } finally {
      truncate.hold = undefined;
      truncate.started = undefined;
    }
  });

  it('清空文件写不成：装载以拒绝传出，订阅随之撤回', async () => {
    const offs: Array<ReturnType<typeof vi.fn>> = [];
    const onEntry = logHub.onEntry.bind(logHub);
    const spy = vi.spyOn(logHub, 'onEntry').mockImplementation(listener => {
      const off = vi.fn(onEntry(listener));
      offs.push(off);
      return off;
    });
    truncate.hold = Promise.reject(new Error('写不进'));
    truncate.hold.catch(() => {});
    try {
      await expect(setupFileLogger(logFile, 'aalis:runtime')).rejects.toThrow('写不进');
      expect(offs).toHaveLength(1);
      expect(offs[0]).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      truncate.hold = undefined;
    }
  });

  it('清空文件写不成：排在清空后面的条目一条也不写', async () => {
    let fail!: (err: Error) => void;
    truncate.hold = new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
    truncate.hold.catch(() => {});
    const started = new Promise<void>(r => {
      truncate.started = r;
    });
    try {
      const setup = setupFileLogger(logFile, 'aalis:runtime');
      await started;
      const log = new DefaultLogger('flog', 'info', logHub);
      for (const message of ['one', 'two', 'three']) log.info(message);
      fail(new Error('写不进'));
      await expect(setup).rejects.toThrow('写不进');
      // 排着的追加要是还会做，这时已经落盘
      await new Promise(r => setTimeout(r, 50));
      expect(existsSync(logFile)).toBe(false);
    } finally {
      truncate.hold = undefined;
      truncate.started = undefined;
    }
  });

  it('换行被转义为字面 \\n', async () => {
    const handle = await setupFileLogger(logFile, 'aalis:runtime');
    try {
      new DefaultLogger('flog', 'info', logHub).error('line1\nline2');
      await handle.flush();
      const content = readFileSync(logFile, 'utf-8');
      expect(content).toContain('line1\\nline2');
      // 同一条日志只占一行
      const errLines = content.split('\n').filter(l => l.includes('line1'));
      expect(errLines.length).toBe(1);
    } finally {
      await handle.dispose();
    }
  });

  it('appendCrashLog 写入 Error 堆栈', async () => {
    const file = join(dir, 'crash.log');
    const err = new Error('crashy');
    const next = logHub.allocSeq() + 1;
    await appendCrashLog('test-crash', err, file, 'aalis:runtime');
    const [entry] = readEntries(file);
    // 序号接着本进程日志中枢的往下排：同一份日志文件里不与别的记录重号
    expect(entry).toMatchObject({
      seq: next,
      scope: 'aalis:runtime',
      level: 'error',
      message: `test-crash: ${err.stack}`,
    });
    expect(Date.parse(entry.timestamp)).not.toBeNaN();
  });

  it('appendCrashLog 的时间戳与别的日志同一种写法：本地时间带偏移', async () => {
    const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-480);
    try {
      await appendCrashLog('崩溃', '原因', logFile, 'aalis:runtime');
    } finally {
      offset.mockRestore();
    }
    expect(readEntries(logFile)[0].timestamp).toMatch(/T\d{2}:\d{2}:\d{2}\.\d{3}\+08:00$/);
  });

  it('文件末尾留下半行时，仍能读回 appendCrashLog 追加的崩溃记录', async () => {
    writeFileSync(logFile, '残行');
    await appendCrashLog('崩溃', '原因', logFile, 'aalis:runtime');
    const log = new DefaultLogger('flog', 'info', logHub);
    const logs = fileHostLogs(logHub, { path: logFile, flush: async () => {} }, log);
    expect(await logs.recent(1)).toMatchObject([{ level: 'error', message: '崩溃: 原因' }]);
  });

  const fail = (): never => {
    throw new Error('无法读取');
  };
  it.each([
    ['读取堆栈', Object.defineProperty(new Error(), 'stack', { get: fail })],
    ['读取消息', Object.defineProperty(Object.assign(new Error(), { stack: undefined }), 'message', { get: fail })],
    ['将堆栈转成文本', Object.assign(new Error(), { stack: { toString: fail } })],
    ['自定义检查', { [inspect.custom]: fail }],
  ])('appendCrashLog 在%s时抛错仍写下标签和占位文本', async (_label, reason) => {
    await appendCrashLog('未处理的拒绝', reason, logFile, 'aalis:runtime');
    expect(readEntries(logFile)).toMatchObject([
      { level: 'error', message: '未处理的拒绝: (error value could not be printed)' },
    ]);
  });

  it('appendCrashLog 处理非 Error 值', async () => {
    const file = join(dir, 'crash.log');
    await appendCrashLog('s-crash', 'plain-string', file, 'aalis:runtime');
    await appendCrashLog('o-crash', { code: 42 }, file, 'aalis:runtime');
    expect(readEntries(file).map(e => e.message)).toEqual(['s-crash: plain-string', 'o-crash: { code: 42 }']);
  });

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  it.each([
    ['BigInt', 42n, 'rejection: 42n'],
    ['带 BigInt 的对象', { id: 123n }, 'rejection: { id: 123n }'],
    ['带环的对象', cyclic, 'rejection: <ref *1> { self: [Circular *1] }'],
  ])('appendCrashLog 遇到 JSON 写不出的值（%s）照样留下记录', async (_label, reason, message) => {
    const file = join(dir, 'crash.log');
    await appendCrashLog('rejection', reason, file, 'aalis:runtime');
    expect(readEntries(file).map(e => e.message)).toEqual([message]);
  });

  it('文件记录包含递增 seq，可被 parseLogLine 反解', async () => {
    const handle = await setupFileLogger(logFile, 'aalis:runtime');
    try {
      new DefaultLogger('flog', 'info', logHub).info('alpha');
      new DefaultLogger('flog', 'info', logHub).warn('beta');
      await handle.flush();
      const lines = readFileSync(logFile, 'utf-8').split('\n').filter(Boolean);
      const entries = lines
        .map(parseLogLine)
        .filter((e): e is NonNullable<ReturnType<typeof parseLogLine>> => e !== null);
      expect(entries.length).toBeGreaterThanOrEqual(2);
      const a = entries.find(e => e.message === 'alpha');
      const b = entries.find(e => e.message === 'beta');
      expect(a).toBeDefined();
      expect(b).toBeDefined();
      expect(b!.seq).toBeGreaterThan(a!.seq);
      expect(a!.level).toBe('info');
      expect(b!.level).toBe('warn');
    } finally {
      await handle.dispose();
    }
  });

  it('dispose 后退订：二次 setupFileLogger 不会让同一条日志写两遍', async () => {
    const first = await setupFileLogger(logFile, 'aalis:runtime');
    await first.dispose();
    const second = await setupFileLogger(logFile, 'aalis:runtime');
    try {
      new DefaultLogger('flog', 'info', logHub).info('only-once');
      await second.flush();
      const hits = readFileSync(logFile, 'utf-8')
        .split('\n')
        .filter(l => l.includes('only-once'));
      expect(hits.length).toBe(1);
    } finally {
      await second.dispose();
    }
  });

  it('dispose 之后记的不再写进来，兑现之后文件不再变', async () => {
    const handle = await setupFileLogger(logFile, 'aalis:runtime');
    const log = new DefaultLogger('flog', 'info', logHub);
    log.info('before');
    const closing = handle.dispose();
    log.info('during');
    await closing;
    const atDispose = readFileSync(logFile, 'utf-8');
    await handle.flush();
    expect(readFileSync(logFile, 'utf-8')).toBe(atDispose);
    expect(readEntries(logFile).map(e => e.message)).toEqual(['before']);
  });

  // 启动时的日志轮转：上一轮改名为 latest.1.log，更早的依次后移，保留 5 份
  const historyFile = (n: number) => join(dir, `latest.${n}.log`);
  const readEntries = (file: string) =>
    readFileSync(file, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map(parseLogLine)
      .filter((e): e is NonNullable<ReturnType<typeof parseLogLine>> => e !== null);

  it('首次启动没有旧日志：照常新建 latest.log，不产生历史文件，也不告警', async () => {
    const handle = await setupFileLogger(logFile, 'aalis:runtime');
    try {
      new DefaultLogger('flog', 'info', logHub).info('fresh-start');
      await handle.flush();
      expect(readdirSync(dir)).toEqual(['latest.log']);
      const entries = readEntries(logFile);
      expect(entries.map(e => e.message)).toContain('fresh-start');
      expect(entries.filter(e => e.level === 'warn')).toEqual([]);
    } finally {
      await handle.dispose();
    }
  });

  it('上一轮改名为 latest.1.log，其余依次后移；只留 5 份，原 latest.5.log 被挤掉', async () => {
    writeFileSync(logFile, 'run-6\n');
    for (let n = 1; n <= 5; n++) writeFileSync(historyFile(n), `run-${6 - n}\n`);
    const handle = await setupFileLogger(logFile, 'aalis:runtime');
    await handle.dispose();
    expect(readdirSync(dir).sort()).toEqual([
      'latest.1.log',
      'latest.2.log',
      'latest.3.log',
      'latest.4.log',
      'latest.5.log',
      'latest.log',
    ]);
    for (let n = 1; n <= 5; n++) expect(readFileSync(historyFile(n), 'utf-8')).toBe(`run-${7 - n}\n`);
    // run-1 已被删除；新的 latest.log 不带任何一轮的旧内容
    expect(readFileSync(logFile, 'utf-8')).not.toContain('run-');
  });

  it('中间缺了一份（latest.4.log）：原 latest.5.log 照样挤掉，不多留一轮', async () => {
    writeFileSync(logFile, 'run-6\n');
    for (const n of [1, 2, 3, 5]) writeFileSync(historyFile(n), `run-${6 - n}\n`);
    const handle = await setupFileLogger(logFile, 'aalis:runtime');
    await handle.dispose();
    expect(readdirSync(dir).sort()).toEqual([
      'latest.1.log',
      'latest.2.log',
      'latest.3.log',
      'latest.4.log',
      'latest.log',
    ]);
    for (const n of [1, 2, 3, 4]) expect(readFileSync(historyFile(n), 'utf-8')).toBe(`run-${7 - n}\n`);
  });

  it('轮转失败不拦启动：告警写明原因，本轮照旧覆盖写（一个文件只装一轮），已有的历史不动', async () => {
    writeFileSync(logFile, 'prev-run\n');
    writeFileSync(historyFile(4), 'run-4\n');
    // latest.5.log 是目录：第一步删掉最旧的那份即失败（EISDIR），轮转停在这里
    mkdirSync(historyFile(5));
    writeFileSync(join(historyFile(5), 'keep'), 'x');
    const handle = await setupFileLogger(logFile, 'aalis:runtime');
    try {
      new DefaultLogger('flog', 'info', logHub).info('this-run');
      await handle.flush();
      const content = readFileSync(logFile, 'utf-8');
      // 不接在上一轮后面写：读取方依赖 seq 随文件位置单调递增
      expect(content).not.toContain('prev-run');
      const warns = readEntries(logFile).filter(e => e.level === 'warn');
      expect(warns).toEqual([
        expect.objectContaining({ scope: 'aalis:runtime', message: expect.stringContaining('EISDIR') }),
      ]);
      expect(warns[0].message).toContain('上一轮的日志没能改名保留');
      expect(warns[0].message).toContain('覆盖写入');
      expect(content).toContain('this-run');
      expect(readFileSync(historyFile(4), 'utf-8')).toBe('run-4\n');
      expect(readFileSync(join(historyFile(5), 'keep'), 'utf-8')).toBe('x');
    } finally {
      await handle.dispose();
    }
  });
});
