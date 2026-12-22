import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, definePlugin, hostLogs, provide } from '../../packages/core/src/index.js';
import { DefaultLogger, formatLogLine, type LogEntry, LogHub } from '../../packages/schema-log/src/index.js';
import { fileHostLogs } from '../fixtures/host-logs.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 读日志的宿主服务：订阅先补发订阅之前的最近几条（历史在文件日志里），再接实时，按 seq 递增、不重不漏；订阅归本次激活，
// 关闭后不再收到。文件日志是异步落盘的：读历史之前先等它写完，读的时候又可能已经写进了订阅之后才来的几条
// ════════════════════════════════════════════════════════════

const dirs: string[] = [];
const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * 中枢、照它写的文件日志与读它的宿主服务。文件日志暂存着没写的，flush 时写下：flush 取的是调用那一刻暂存的
 * （`snapshot`），或是放行那一刻暂存的；放行由 `release` 控制
 */
function world(snapshot: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-host-logs-'));
  dirs.push(dir);
  const path = join(dir, 'latest.log');
  const hub = new LogHub();
  const unwritten: LogEntry[] = [];
  hub.onEntry(entry => void unwritten.push(entry));
  const gate = deferred();
  const write = (batch: LogEntry[]) => appendFileSync(path, batch.map(formatLogLine).join(''));
  const flush = async () => {
    const taken = snapshot ? unwritten.splice(0) : undefined;
    await gate.promise;
    write(taken ?? unwritten.splice(0));
  };
  const log = new DefaultLogger('aalis:zz-probe', 'debug', hub);
  const app = new App({ logger: new DefaultLogger('app', 'error', hub) });
  apps.push(app);
  app.bind({ provide }).provide.use(hostLogs, fileHostLogs(hub, { path, flush }, app.logger), { exclusive: true });
  return { app, log, release: gate.resolve };
}

/** 订阅者：激活时订阅，补发最近 3 条，紧接着记一条 */
function reader(log: DefaultLogger, seen: number[]) {
  return definePlugin({
    name: 'zz-log-reader',
    uses: { logs: hostLogs },
    apply({ logs }) {
      logs.use.subscribe(entry => void seen.push(entry.seq), { history: 3 });
      log.info('订阅之后');
    },
  });
}

describe('host-logs：先补发最近的，再接实时', () => {
  it.each([
    ['读历史时文件里已写进订阅之后来的', false],
    ['文件只写到订阅那一刻', true],
  ])('%s：补发订阅之前的最近 3 条，之后来的各送一次；关闭后不再收到', async (_label, snapshot) => {
    const expected = [2, 3, 4, 5, 6, 7];
    const { app, log, release } = world(snapshot);
    for (let i = 0; i < 5; i++) log.info(`启动期 ${i}`);
    const seen: number[] = [];
    await app.plugins.register(reader(log, seen));
    log.info('历史还没读到');
    release();
    await vi.waitFor(() => expect(seen.at(-1)).toBe(6));
    log.info('实时');
    await vi.waitFor(() => expect(seen).toEqual(expected));

    await app.plugins.unload('zz-log-reader');
    log.info('关闭之后');
    await macrotask();
    expect(seen).toEqual(expected);
  });

  it('同一次激活订阅两次：两个订阅各收各的，关闭后都不再收到', async () => {
    const { app, log } = world(true);
    const first: number[] = [];
    const second: number[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'zz-log-reader',
        uses: { logs: hostLogs },
        apply({ logs }) {
          logs.use.subscribe(entry => void first.push(entry.seq));
          logs.use.subscribe(entry => void second.push(entry.seq));
        },
      }),
    );
    log.info('实时');
    await vi.waitFor(() => expect([first, second]).toEqual([[0], [0]]));

    await app.plugins.unload('zz-log-reader');
    log.info('关闭之后');
    await macrotask();
    expect([first, second]).toEqual([[0], [0]]);
  });

  it('插件经服务读最近的几条：调用转给提供者', async () => {
    const { app, log, release } = world(true);
    release();
    for (let i = 0; i < 3; i++) log.info(`日志 ${i}`);
    let recent: Promise<LogEntry[]> | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'zz-log-reader',
        uses: { logs: hostLogs },
        apply({ logs }) {
          recent = logs.use.recent(2);
        },
      }),
    );
    expect((await recent)?.map(entry => entry.seq)).toEqual([1, 2]);
  });
});

describe('host-logs：读历史，与补发途中到的实时记录', () => {
  /** 中枢、读它的宿主服务，与一份随到随写的文件日志：每条到了当场写进文件，读历史时订阅之后来的也已在文件里 */
  function direct() {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-host-logs-'));
    dirs.push(dir);
    const path = join(dir, 'latest.log');
    const hub = new LogHub();
    hub.onEntry(entry => appendFileSync(path, formatLogLine(entry)));
    const log = new DefaultLogger('aalis:zz-probe', 'debug', hub);
    return { path, hub, log, logs: fileHostLogs(hub, { path, flush: async () => {} }, log) };
  }

  it('条数不到 1（0、负数、0.5）：一条不给', async () => {
    const { log, logs } = direct();
    for (let i = 0; i < 3; i++) log.info(`日志 ${i}`);
    expect([await logs.recent(0), await logs.recent(-1), await logs.recent(0.5)]).toEqual([[], [], []]);
  });

  it('以最近一页最小的 seq 为 before 取上一页，两页各自升序，上一页不含分界那一条', async () => {
    const { log, logs } = direct();
    for (let i = 0; i < 5; i++) log.info(`日志 ${i}`);
    const latest = await logs.recent(2);
    expect(latest.map(entry => entry.seq)).toEqual([3, 4]);
    const before = latest[0].seq;
    const previous = await logs.recent(2, { before });
    expect(previous.map(entry => entry.seq)).toEqual([1, 2]);
  });

  it('历史长过读文件的一块（64 KiB）：跨块边界的行、长过一块的行都读回原样，多字节字符不劈开', async () => {
    const { log, logs } = direct();
    // 每条约 7 KiB 的汉字，各条长度不同：块边界落在行中间，也落在字符中间；第 20 条约 90 KiB，自己就跨了块
    const messages = Array.from({ length: 40 }, (_, i) => `${i}${'汉'.repeat(i === 20 ? 30_000 : 2_300 + i)}`);
    for (const message of messages) log.info(message);
    expect((await logs.recent(100)).map(entry => entry.message)).toEqual(messages);
  });

  it('不带历史的订阅者在回调里同步记日志，带历史的订阅者按序收到各条，不重不漏', async () => {
    const { log, logs } = direct();
    log.info('历史');
    logs.subscribe(entry => {
      if (entry.seq === 1) log.info('回调里记的');
    });
    const seen: number[] = [];
    logs.subscribe(entry => void seen.push(entry.seq), { history: 1 });
    log.info('实时');
    await vi.waitFor(() => expect(seen).toContain(2));
    expect(seen).toEqual([0, 1, 2]);
  });

  it('订阅者在回调里同步记的排在后面照样送到，不挤掉还没送的历史与排着的记录；送完再送此后的', async () => {
    const { log, logs } = direct();
    log.info('历史一');
    log.info('历史二');
    const seen: number[] = [];
    logs.subscribe(
      entry => {
        seen.push(entry.seq);
        if (entry.seq === 0) log.info('收到第一条历史时记的');
        if (entry.seq === 2) log.info('收到排着的那条时记的');
      },
      { history: 2 },
    );
    log.info('订阅之后、历史送到之前');
    await vi.waitFor(() => expect(seen).toContain(4));
    expect(seen).toEqual([0, 1, 2, 3, 4]);
    log.info('此后');
    await vi.waitFor(() => expect(seen).toEqual([0, 1, 2, 3, 4, 5]));
  });

  it('别的订阅者改不了排着的条目：带历史的订阅照样收到历史一次、实时一次', async () => {
    const { hub, log, logs } = direct();
    log.info('订阅之前');
    const seen: string[] = [];
    logs.subscribe(entry => void seen.push(entry.message), { history: 1 });
    hub.onEntry(entry => {
      (entry as { seq: number }).seq += 100;
    });
    log.info('订阅之后');
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual(['订阅之前', '订阅之后']);
  });

  it('盘上历史里有一条序号异常大的，不挡之后的实时记录', async () => {
    const { path, log, logs } = direct();
    appendFileSync(
      path,
      formatLogLine({
        seq: 900_000,
        timestamp: '2026-01-01T00:00:00.000Z',
        level: 'info',
        scope: 'x',
        message: '外来',
      }),
    );
    const seen: string[] = [];
    logs.subscribe(entry => void seen.push(entry.message), { history: 1 });
    await vi.waitFor(() => expect(seen).toEqual(['外来']));
    log.info('实时');
    await vi.waitFor(() => expect(seen).toEqual(['外来', '实时']));
  });

  it('补发途中退订的，余下的历史与排着的记录都不再送', async () => {
    const { log, logs } = direct();
    log.info('历史一');
    log.info('历史二');
    const seen: number[] = [];
    const off = logs.subscribe(
      entry => {
        seen.push(entry.seq);
        off();
      },
      { history: 2 },
    );
    log.info('排着的');
    await vi.waitFor(() => expect(seen).toEqual([0]));
    log.info('退订之后');
    await macrotask();
    expect(seen).toEqual([0]);
  });

  it('记日志的调用离栈上限很近、排微任务时爆栈：丢掉这一条，之后记的照常送到', async () => {
    const { log, logs } = direct();
    const seen: string[] = [];
    logs.subscribe(entry => void seen.push(entry.message));
    vi.spyOn(globalThis, 'queueMicrotask').mockImplementationOnce(() => {
      throw new RangeError('Maximum call stack size exceeded');
    });
    log.info('没排上的');
    log.info('之后的');
    await macrotask();
    expect(seen).toEqual(['之后的']);
  });
});
