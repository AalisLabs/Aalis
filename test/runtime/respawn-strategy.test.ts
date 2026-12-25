import type { SpawnOptions } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format, inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RestartRollback } from '../../packages/core/src/index.js';
import {
  createProcessRespawnStrategy,
  createServiceRestartStrategy,
  READY_MESSAGE,
  SERVICE_RESTART_EXIT_CODE,
} from '../../packages/runtime/src/restart.js';

/** 宿主没有发起停机时交给策略的信号：一直不断开 */
const running = new AbortController().signal;

// ════════════════════════════════════════════════════════════
// 进程重启策略的判据：
// - 新进程报就绪即放手退出，退出前不碰终端（它已归新进程）；
// - 等 ready 超时按成功处理，不得因超时触发回滚；
// - 停机没停完（宿主的等待上限到了）时本进程里还有没关完的插件：启动新进程后当即退出，不与它并存；这时不把实例锁的交接令牌
//   交给新进程，交的是让它等本进程退出时放了锁再取的那一份环境；
// - 回滚的依赖重装必须看退出码：非 0 与信号终止（null）都不得宣告「已回滚」并重新启动旧版进程。
// - 启动新进程之前一律先等宿主的收尾落定（文件日志写完）：新进程一起来就轮转日志，旧一轮的尾声不能写进新一轮的文件；
// - 新进程没启动起来有三种来路，同样处理：就绪前退出、'error' 事件（操作系统没建出进程）、spawn 当场抛错（参数与环境超出
//   容量等）。不等它报就绪就退出的两处（停机没停完、回滚之后）也要等到进程建出或建不出，建不出的照实报。
// - 本进程自己也是被重启出来、还没向上一代报就绪的（启动途中又重启）：把数据目录交给了一个已经建出来的后继进程（接手者起来了，
//   或回滚之后建出了旧版进程）时，退出之前先向自己的父进程报就绪，等发送的回调回来再退出；没有后继进程的各支不报。
//   启动了后继进程之后本进程出了致命错误的，宿主先等 handoff() 落定再退出：回滚、重装与向父进程报就绪都照常做完。
// - 宿主已开始停机的，策略不自行退出，进程由那次停机结束、由它向父进程回报。
// 子进程由 spawn 替身按脚本队列逐个出队（经 setImmediate 触发），process.exit 抛哨兵：用例从 restart() 的拒绝里核对退出码。
// 每次启动的下场由 fates 按次给出，缺省是建出了。
// 本进程与父进程之间的 IPC 换成替身：缺省没有 process.send（不连着父进程），就绪消息不会发进测试框架自己的通道。
// ════════════════════════════════════════════════════════════

const spawned = vi.hoisted(() => ({
  calls: 0,
  kills: 0,
  pid: undefined as number | undefined,
  cwds: [] as Array<SpawnOptions['cwd']>,
  detached: [] as Array<SpawnOptions['detached']>,
  stdio: [] as Array<SpawnOptions['stdio']>,
  handoffs: [] as Array<string | undefined>,
  waits: [] as Array<string | undefined>,
  paths: [] as Array<string | undefined>,
  scripts: [] as Array<(child: EventEmitter) => void>,
  /** 逐次启动的下场：Error 是操作系统没建出进程（下一拍报 'error'，不报 'spawn'），{ throws } 是 spawn 当场抛错；缺省建出 */
  fates: [] as Array<Error | { throws: Error } | undefined>,
  /** 给了的话，它兑现之后才报建出了 */
  held: undefined as Promise<void> | undefined,
}));
vi.mock('node:child_process', async importOriginal => {
  const cp = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  return {
    ...cp,
    spawn: (_cmd: string, _args: string[], opts?: SpawnOptions) => {
      spawned.calls++;
      const fate = spawned.fates.shift();
      if (fate && 'throws' in fate) throw fate.throws;
      spawned.cwds.push(opts?.cwd);
      spawned.detached.push(opts?.detached);
      spawned.stdio.push(opts?.stdio);
      spawned.handoffs.push(opts?.env?.AALIS_LOCK_HANDOFF);
      spawned.waits.push(opts?.env?.AALIS_LOCK_WAIT);
      spawned.paths.push((opts?.env ?? process.env).PATH);
      const child = Object.assign(new EventEmitter(), {
        pid: spawned.pid,
        kill() {
          spawned.kills++;
        },
      });
      process.nextTick(() =>
        fate ? child.emit('error', fate) : void Promise.resolve(spawned.held).then(() => child.emit('spawn')),
      );
      const script = spawned.scripts.shift();
      if (script) setImmediate(() => script(child));
      return child;
    },
  };
});

class Exit extends Error {
  constructor(readonly code: string | number | null | undefined) {
    super(`process.exit(${code})`);
  }
}

let dir: string;
let file: string;
let errors: string[];

/** 发给父进程的消息；acked 是发送的回调回来了没有，ackedAtExit 是 process.exit 被调的那一刻它回来了没有 */
const ipc = { sent: [] as unknown[], acked: false, ackedAtExit: undefined as boolean | undefined };
const realSend = process.send;

/** 让本进程连着父进程，process.send 记下消息、下一拍才回调；给了 failure 的，回调带着它（父进程已关掉通道） */
function connectToParent(beforeAck?: () => void, failure: Error | null = null): void {
  process.send = ((message: unknown, callback?: (error: Error | null) => void) => {
    ipc.sent.push(message);
    setImmediate(() => {
      beforeAck?.();
      ipc.acked = true;
      callback?.(failure);
    });
    return true;
  }) as typeof process.send;
}

beforeEach(() => {
  spawned.calls = 0;
  spawned.kills = 0;
  spawned.pid = undefined;
  spawned.cwds = [];
  spawned.detached = [];
  spawned.stdio = [];
  spawned.handoffs = [];
  spawned.waits = [];
  spawned.paths = [];
  spawned.scripts = [];
  spawned.fates = [];
  spawned.held = undefined;
  dir = mkdtempSync(join(tmpdir(), 'aalis-respawn-'));
  file = join(dir, 'package.json');
  writeFileSync(file, 'NEW');
  errors = [];
  ipc.sent = [];
  ipc.acked = false;
  ipc.ackedAtExit = undefined;
  process.send = undefined;
  vi.spyOn(process, 'exit').mockImplementation(code => {
    ipc.ackedAtExit = ipc.acked;
    throw new Exit(code);
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.send = realSend;
  rmSync(dir, { recursive: true, force: true });
});

async function restart(rollback: RestartRollback): Promise<void> {
  const strategy = createProcessRespawnStrategy({
    name: 'aalis',
    cwd: '/launch-dir',
    env: { AALIS_LOCK_HANDOFF: 'token' },
    unstoppedEnv: { AALIS_LOCK_WAIT: '1' },
    readyTimeoutMs: 10,
  });
  return strategy.restart({ stop: async () => true, rollback, signal: running });
}

describe('createProcessRespawnStrategy', () => {
  it('子进程不发 ready 也不退出：超时按成功处理，exit(0)，不回滚', async () => {
    // 凭据不带 postRestore：带了的话，把超时误判成夭折的变异会启动一个永不退出的重装子进程，拖到用例超时才失败
    await expect(restart({ reason: 't', restore: [{ path: file, content: 'OLD' }] })).rejects.toMatchObject({
      code: 0,
    });
    expect(spawned.calls).toBe(1);
    // 新进程在启动时的 cwd 里运行：命令行里相对的 --data 才解析到同一个数据目录，不随重启时的 cwd 漂移
    expect(spawned.cwds).toEqual(['/launch-dir']);
    // 实例锁的交接令牌交给新进程：它凭这个接手旧实例的锁
    expect(spawned.handoffs).toEqual(['token']);
    expect(readFileSync(file, 'utf-8')).toBe('NEW');
  });

  // 新进程根本没启动起来（可执行文件找不到等）时它没有任何输出：失败的那一句自己带上启动出错的原因
  it('新进程启动出错、没有回滚凭据：报重启失败并写出启动出错的原因，exit(1)', async () => {
    spawned.fates.push(new Error('spawn /missing/node ENOENT'));
    const strategy = createProcessRespawnStrategy({ name: 'aalis', cwd: '/launch-dir', readyTimeoutMs: 10_000 });
    await expect(strategy.restart({ stop: async () => true, signal: running })).rejects.toMatchObject({ code: 1 });
    expect(spawned.calls).toBe(1);
    expect(errors.filter(line => line.includes('Restart failed'))).toEqual([
      expect.stringContaining('spawn /missing/node ENOENT'),
    ]);
  });

  it('新进程启动出错、带回滚凭据：回滚的那一句同样写出启动出错的原因', async () => {
    spawned.fates.push(new Error('spawn /missing/node ENOENT'));
    await expect(restart({ reason: 't', restore: [{ path: file, content: 'OLD' }] })).rejects.toMatchObject({
      code: 1,
    });
    expect(errors.filter(line => line.includes('rolling back'))).toEqual([
      expect.stringContaining('spawn /missing/node ENOENT'),
    ]);
  });

  // 被信号结束的新进程同样没有输出（如内存不够被系统杀掉）：失败的那一句带上它是怎么结束的
  it.each([
    ['以退出码结束', [3, null], 'exit code 3'],
    ['被信号结束', [null, 'SIGKILL'], 'SIGKILL'],
  ] as const)('新进程在报就绪前%s：重启失败的那一句写出它是怎么结束的', async (_label, [code, killedBy], shown) => {
    spawned.scripts.push(child => child.emit('exit', code, killedBy));
    const strategy = createProcessRespawnStrategy({ name: 'aalis', cwd: '/launch-dir', readyTimeoutMs: 10_000 });
    await expect(strategy.restart({ stop: async () => true, signal: running })).rejects.toMatchObject({ code: 1 });
    expect(errors.filter(line => line.includes('Restart failed'))).toEqual([
      expect.stringContaining(`did not start (${shown})`),
    ]);
  });

  it('新进程报就绪之前经 IPC 发来的别的消息不算就绪：它随后退出的照样回滚', async () => {
    spawned.scripts.push(child => {
      for (const message of [null, 'aalis', { type: 'other' }]) child.emit('message', message);
      setImmediate(() => child.emit('exit', 1));
    });
    const strategy = createProcessRespawnStrategy({ name: 'aalis', cwd: '/launch-dir', readyTimeoutMs: 600_000 });
    const rollback = { reason: 't', restore: [{ path: file, content: 'OLD' }] };
    await expect(strategy.restart({ stop: async () => true, rollback, signal: running })).rejects.toMatchObject({
      code: 1,
    });
    expect(readFileSync(file, 'utf-8')).toBe('OLD');
  }, 3000);

  // 新进程报就绪之后终端上是它的输出：父进程放手退出时不再往终端写
  it('新进程报就绪：当即放手 exit(0)，不等到超时；退出前不往终端写东西，也不留退出时才跑的钩子', async () => {
    spawned.scripts.push(child => child.emit('message', { type: READY_MESSAGE }));
    const exitHooks = process.listeners('exit').length;
    const writes: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      writes.push(String(chunk));
      return true;
    });
    // 等就绪的时限远长于用例的：不认就绪、靠超时放手的走不到 exit
    const strategy = createProcessRespawnStrategy({ name: 'aalis', cwd: '/launch-dir', readyTimeoutMs: 600_000 });
    await expect(
      strategy.restart({ stop: async () => true, rollback: { reason: 't', restore: [] }, signal: running }),
    ).rejects.toMatchObject({ code: 0 });
    expect(spawned.calls).toBe(1);
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
    expect(process.listeners('exit')).toHaveLength(exitHooks);
  }, 3000);

  it.skipIf(process.platform === 'win32')(
    '不给 exit 时，退出时还有没返回的文件读写同样只多等一阵（见 exitProcess）',
    async () => {
      spawned.scripts.push(child => child.emit('message', { type: READY_MESSAGE }));
      vi.spyOn(process, 'getActiveResourcesInfo').mockReturnValue(['FSReqPromise']);
      const before = process.listeners('exit');
      const strategy = createProcessRespawnStrategy({ name: 'aalis', cwd: '/launch-dir', readyTimeoutMs: 600_000 });
      await expect(strategy.restart({ stop: async () => true, signal: running })).rejects.toMatchObject({ code: 0 });
      const added = process.listeners('exit').filter(listener => !before.includes(listener));
      for (const listener of added) process.off('exit', listener);
      expect(added).toHaveLength(1);
    },
    3000,
  );

  it('停完了的重启同样先等宿主的收尾落定（文件日志写完）再启动新进程，只等这一次', async () => {
    const order: string[] = [];
    const strategy = createProcessRespawnStrategy({
      name: 'aalis',
      cwd: '/launch-dir',
      readyTimeoutMs: 10,
      beforeExit: async () => {
        await new Promise<void>(r => setImmediate(r));
        order.push(`收尾时已启动 ${spawned.calls} 个进程`);
      },
    });
    await expect(strategy.restart({ stop: async () => true, signal: running })).rejects.toMatchObject({ code: 0 });
    expect(order).toEqual(['收尾时已启动 0 个进程']);
    expect(spawned.calls).toBe(1);
  });

  it('停完了的重启：收尾落定之后、启动新进程之前调一次 beforeHandoff；新进程夭折、回滚之后启动旧版进程时不再调', async () => {
    const order: string[] = [];
    spawned.scripts.push(child => child.emit('exit', 1));
    const strategy = createProcessRespawnStrategy({
      name: 'aalis',
      cwd: '/launch-dir',
      readyTimeoutMs: 600_000,
      beforeExit: async () => {
        order.push('收尾');
      },
      beforeHandoff: () => void order.push(`交出时已启动 ${spawned.calls} 个进程`),
    });
    await expect(
      strategy.restart({
        signal: running,
        stop: async () => true,
        rollback: { reason: 't', restore: [{ path: file, content: 'OLD' }] },
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(spawned.calls).toBe(2);
    expect(order).toEqual(['收尾', '交出时已启动 0 个进程']);
  }, 3000);

  it('beforeHandoff 交回 Promise 的：等它落定才启动新进程', async () => {
    const order: string[] = [];
    spawned.scripts.push(child => child.emit('message', { type: READY_MESSAGE }));
    const strategy = createProcessRespawnStrategy({
      name: 'aalis',
      cwd: '/launch-dir',
      readyTimeoutMs: 600_000,
      beforeHandoff: async () => {
        await new Promise<void>(r => setImmediate(r));
        order.push(`交出落定时已启动 ${spawned.calls} 个进程`);
      },
    });
    await expect(strategy.restart({ stop: async () => true, signal: running })).rejects.toMatchObject({ code: 0 });
    expect(order).toEqual(['交出落定时已启动 0 个进程']);
    expect(spawned.calls).toBe(1);
  }, 3000);

  it.each([
    [
      '当场抛错',
      () => {
        throw new Error('handoff failed');
      },
    ],
    [
      '交回被拒的 Promise',
      async () => {
        throw new Error('handoff failed');
      },
    ],
  ])(
    'beforeHandoff %s：记一条后照样启动新进程',
    async (_label, beforeHandoff) => {
      spawned.scripts.push(child => child.emit('message', { type: READY_MESSAGE }));
      const strategy = createProcessRespawnStrategy({
        name: 'aalis',
        cwd: '/launch-dir',
        readyTimeoutMs: 600_000,
        beforeHandoff,
      });
      await expect(strategy.restart({ stop: async () => true, signal: running })).rejects.toMatchObject({ code: 0 });
      expect(spawned.calls).toBe(1);
      expect(errors.join('\n')).toContain('handoff failed');
    },
    3000,
  );

  it('等 beforeHandoff 落定的途中宿主发起了停机：不启动新进程，也不自行退出；带回滚凭据时说明一句', async () => {
    const terminating = new AbortController();
    const strategy = createProcessRespawnStrategy({
      name: 'aalis',
      cwd: '/launch-dir',
      readyTimeoutMs: 10,
      beforeHandoff: () => Promise.resolve().then(() => terminating.abort()),
    });
    await strategy.restart({
      signal: terminating.signal,
      stop: async () => true,
      rollback: { reason: 'marketplace-update:@aalis/x', restore: [] },
    });
    expect(spawned.calls).toBe(0);
    expect(errors.join('\n')).toMatch(/interrupted by a shutdown.*not rolled back.*marketplace-update:@aalis\/x/);
  });

  it('停 App 出错：记一条，照没停完的办，收尾照等、照样启动新进程', async () => {
    const beforeExit = vi.fn(async () => {});
    const strategy = createProcessRespawnStrategy({
      name: 'aalis',
      cwd: '/launch-dir',
      readyTimeoutMs: 600_000,
      beforeExit,
      unstoppedEnv: { AALIS_LOCK_WAIT: '1' },
    });
    const stop = () => Promise.reject(new Error('stop failed'));
    await expect(strategy.restart({ stop, signal: running })).rejects.toMatchObject({ code: 0 });
    expect(beforeExit).toHaveBeenCalledOnce();
    expect(spawned.waits).toEqual(['1']);
    expect(errors.filter(line => line.includes('stop failed'))).toHaveLength(1);
  }, 3000);

  it('停机没停完，宿主的收尾当场抛错（不是交回被拒的 Promise）：记一条，照样启动新进程', async () => {
    const strategy = createProcessRespawnStrategy({
      name: 'aalis',
      cwd: '/launch-dir',
      readyTimeoutMs: 600_000,
      beforeExit: () => {
        throw new Error('flush failed');
      },
    });
    await expect(strategy.restart({ stop: async () => false, signal: running })).rejects.toMatchObject({ code: 0 });
    expect(spawned.calls).toBe(1);
    expect(errors.filter(line => line.includes('flush failed'))).toHaveLength(1);
  }, 3000);

  it.each([
    ['操作系统没建出新进程', new Error('spawn /missing/node ENOENT')],
    ['spawn 当场抛错', { throws: new Error('spawn E2BIG') }],
  ] as const)(
    '停机没停完、%s：报重启失败并写出原因、exit(1)，不当成已启动，不向父进程报就绪',
    async (_label, fate) => {
      connectToParent();
      spawned.fates.push(fate);
      const strategy = createProcessRespawnStrategy({ name: 'aalis', cwd: '/launch-dir', readyTimeoutMs: 600_000 });
      await expect(strategy.restart({ stop: async () => false, signal: running })).rejects.toMatchObject({ code: 1 });
      expect(spawned.calls).toBe(1);
      expect(ipc.sent).toEqual([]);
      const reason = fate instanceof Error ? fate.message : fate.throws.message;
      expect(errors.filter(line => line.includes('Restart failed'))).toEqual([expect.stringContaining(reason)]);
    },
    3000,
  );

  it('spawn 当场抛错（参数与环境超出容量等）、带回滚凭据：与新进程没启动起来同样处理，回滚并写出原因', async () => {
    spawned.fates.push({ throws: new Error('spawn E2BIG') });
    await expect(restart({ reason: 't', restore: [{ path: file, content: 'OLD' }] })).rejects.toMatchObject({
      code: 1,
    });
    expect(readFileSync(file, 'utf-8')).toBe('OLD');
    expect(errors.filter(line => line.includes('rolling back'))).toEqual([expect.stringContaining('spawn E2BIG')]);
    // 抛错的那一次，加回滚后重新启动旧版的一次
    expect(spawned.calls).toBe(2);
    expect(errors.join('\n')).toContain('Rolled back and started the old version again.');
  });

  it('回滚之后操作系统没建出旧版进程：照实报没启动起来与原因，不说已启动', async () => {
    spawned.scripts.push(child => child.emit('exit', 1)); // 新进程在 ready 前夭折
    spawned.fates.push(undefined, new Error('spawn /missing/node ENOENT'));
    await expect(restart({ reason: 't', restore: [{ path: file, content: 'OLD' }] })).rejects.toMatchObject({
      code: 1,
    });
    expect(readFileSync(file, 'utf-8')).toBe('OLD');
    expect(errors.join('\n')).not.toContain('started the old version again');
    expect(errors.filter(line => line.includes('could not be started'))).toEqual([
      expect.stringContaining('spawn /missing/node ENOENT'),
    ]);
  });

  it('回滚的重装命令 spawn 当场抛错：与命令起不来同样报依赖重装失败并 exit(1)，不再启动旧版进程', async () => {
    spawned.scripts.push(child => child.emit('exit', 1)); // 新进程在 ready 前夭折
    spawned.fates.push(undefined, { throws: new Error('spawn E2BIG') });
    await expect(
      restart({
        reason: 't',
        restore: [{ path: file, content: 'OLD' }],
        postRestore: { cmd: 'npm', args: ['i'], cwd: '/' },
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(spawned.calls).toBe(2);
    expect(errors.join('\n')).toContain('reinstalling dependencies failed');
  });

  it('停机没停完：先等宿主的收尾落定，建出新进程就 exit(0)，不再等收尾（没关完的插件还在记日志），也不等它报就绪，交给它的是没停完时的那份环境、不带交接令牌；带回滚凭据时说明不会自动回滚', async () => {
    const order: string[] = [];
    const strategy = createProcessRespawnStrategy({
      name: 'aalis',
      cwd: '/launch-dir',
      env: { AALIS_LOCK_HANDOFF: 'token' },
      unstoppedEnv: { AALIS_LOCK_WAIT: '1' },
      // 新进程不报就绪也不退出：等它的话到用例时限也等不到
      readyTimeoutMs: 600_000,
      beforeExit: async () => {
        await new Promise<void>(r => setImmediate(r));
        order.push(`收尾时已启动 ${spawned.calls} 个进程`);
      },
      // 这一支的新进程等本进程退出时放了锁才取锁、才轮转日志：日志文件不在这里交出
      beforeHandoff: () => void order.push('交出'),
    });
    const restarting = strategy.restart({
      signal: running,
      stop: async () => false,
      rollback: { reason: 't', restore: [{ path: file, content: 'OLD' }] },
    });
    await expect(restarting).rejects.toMatchObject({ code: 0 });
    expect(order).toEqual(['收尾时已启动 0 个进程']);
    expect(spawned.calls).toBe(1);
    expect(spawned.handoffs).toEqual([undefined]);
    expect(spawned.waits).toEqual(['1']);
    expect(readFileSync(file, 'utf-8')).toBe('NEW');
    expect(errors.join('\n')).toContain('not rolled back automatically (t)');
  }, 3000);

  it('停机没停完、没给 unstoppedEnv：env 里的交接令牌照样不交给新进程', async () => {
    const strategy = createProcessRespawnStrategy({
      name: 'aalis',
      cwd: '/launch-dir',
      env: { AALIS_LOCK_HANDOFF: 'token' },
      readyTimeoutMs: 600_000,
    });
    const restarting = strategy.restart({ stop: async () => false, signal: running });
    await expect(restarting).rejects.toMatchObject({ code: 0 });
    expect(spawned.calls).toBe(1);
    expect(spawned.handoffs).toEqual([undefined]);
  }, 3000);

  // 本进程自己还没向上一代报就绪（启动途中受理了重启）：上一代看到的只有它的退出，不报就会被当成新版没起来、去回滚
  it('本进程连着父进程、新进程报就绪：退出前向自己的父进程报就绪，等发送的回调回来才 exit(0)', async () => {
    connectToParent();
    spawned.scripts.push(child => child.emit('message', { type: READY_MESSAGE }));
    const strategy = createProcessRespawnStrategy({ name: 'aalis', cwd: '/launch-dir', readyTimeoutMs: 600_000 });
    await expect(strategy.restart({ stop: async () => true, signal: running })).rejects.toMatchObject({ code: 0 });
    expect(ipc.sent).toEqual([{ type: READY_MESSAGE }]);
    expect(ipc.ackedAtExit).toBe(true);
  }, 3000);

  it('父进程已经不等、关掉了通道，发送的回调带着错误：照样算报过，不卡在这一步', async () => {
    connectToParent(undefined, Object.assign(new Error('Channel closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' }));
    const strategy = createProcessRespawnStrategy({ name: 'aalis', cwd: '/launch-dir', readyTimeoutMs: 10 });
    await expect(strategy.restart({ stop: async () => true, signal: running })).rejects.toMatchObject({ code: 0 });
    expect(ipc.sent).toEqual([{ type: READY_MESSAGE }]);
    expect(ipc.ackedAtExit).toBe(true);
  }, 3000);

  it('等就绪超时后、向父进程报就绪的回调回来之前收到停机请求，接手的新进程照常运行，本进程不自行退出', async () => {
    const terminating = new AbortController();
    connectToParent(() => terminating.abort());
    const strategy = createProcessRespawnStrategy({
      name: 'aalis',
      cwd: '/launch-dir',
      readyTimeoutMs: 10,
    });
    await strategy.restart({ stop: async () => true, signal: terminating.signal });
    expect(ipc.acked).toBe(true);
    expect(process.exit).not.toHaveBeenCalled();
    expect(spawned.kills).toBe(0);
  });

  it('本进程连着父进程、停机没停完：新进程建出之后向自己的父进程报就绪，等发送的回调回来才 exit(0)', async () => {
    connectToParent();
    const strategy = createProcessRespawnStrategy({ name: 'aalis', cwd: '/launch-dir', readyTimeoutMs: 600_000 });
    await expect(strategy.restart({ stop: async () => false, signal: running })).rejects.toMatchObject({ code: 0 });
    expect(ipc.sent).toEqual([{ type: READY_MESSAGE }]);
    expect(ipc.ackedAtExit).toBe(true);
  }, 3000);

  // 结束进程的那一步由宿主给：交接途中出了致命错误的，宿主在这里不退出，让给写崩溃记录的那次收尾
  it.each<[string, boolean, () => void, number]>([
    ['停机没停完、建出了新进程', false, () => {}, 0],
    [
      '停完了、新进程报了就绪',
      true,
      () => spawned.scripts.push(child => child.emit('message', { type: READY_MESSAGE })),
      0,
    ],
    ['停完了、新进程在就绪前夭折', true, () => spawned.scripts.push(child => child.emit('exit', 1)), 1],
  ])(
    '%s：结束进程经宿主给的 exit，交给它退出码，只调一次，策略自己不退出',
    async (_, stopped, arrange, code) => {
      connectToParent();
      arrange();
      const exits: string[] = [];
      const strategy = createProcessRespawnStrategy({
        name: 'aalis',
        cwd: '/launch-dir',
        readyTimeoutMs: 600_000,
        exit: given =>
          void exits.push(`${given}，已启动 ${spawned.calls} 个进程，${ipc.acked ? '报过就绪' : '没报就绪'}`),
      });
      await strategy.restart({ stop: async () => stopped, signal: running });
      expect(exits).toEqual([`${code}，已启动 1 个进程，${code === 0 ? '报过就绪' : '没报就绪'}`]);
      expect(process.exit).not.toHaveBeenCalled();
    },
    3000,
  );

  it('本进程连着父进程、新进程在就绪前夭折、回滚之后建出了旧版进程：向父进程报就绪，等发送的回调回来才 exit(1)', async () => {
    connectToParent();
    spawned.scripts.push(child => child.emit('exit', 1));
    await expect(restart({ reason: 't', restore: [{ path: file, content: 'OLD' }] })).rejects.toMatchObject({
      code: 1,
    });
    expect(spawned.calls).toBe(2);
    expect(ipc.sent).toEqual([{ type: READY_MESSAGE }]);
    expect(ipc.ackedAtExit).toBe(true);
  }, 3000);

  it.each<[string, () => RestartRollback | undefined]>([
    ['没有回滚凭据', () => undefined],
    [
      '回滚时有文件还原失败',
      () => ({ reason: 't', restore: [{ path: join(dir, 'missing', 'package.json'), content: 'OLD' }] }),
    ],
    [
      '回滚的重装失败',
      () => {
        spawned.scripts.push(child => child.emit('exit', 1));
        return {
          reason: 't',
          restore: [{ path: file, content: 'OLD' }],
          postRestore: { cmd: 'npm', args: ['i'], cwd: '/' },
        };
      },
    ],
    [
      '回滚之后操作系统没建出旧版进程',
      () => {
        spawned.fates.push(undefined, new Error('spawn /missing/node ENOENT'));
        return { reason: 't', restore: [{ path: file, content: 'OLD' }] };
      },
    ],
  ])(
    '本进程连着父进程、新进程在就绪前夭折、没有后继进程（%s）：不向父进程报就绪',
    async (_label, arrange) => {
      connectToParent();
      spawned.scripts.push(child => child.emit('exit', 1));
      const rollback = arrange();
      const strategy = createProcessRespawnStrategy({ name: 'aalis', cwd: '/launch-dir', readyTimeoutMs: 600_000 });
      await expect(strategy.restart({ stop: async () => true, rollback, signal: running })).rejects.toMatchObject({
        code: 1,
      });
      expect(ipc.sent).toEqual([]);
    },
    3000,
  );

  // 宿主的致命错误收尾在退出之前等 handoff()：交接有了结果、该向父进程报的报完，它才落定。exit 给一个什么都不做的，就是致命
  // 错误的收尾开始之后的样子：策略自己不退出，由那次收尾结束进程
  const fatalWhileHandingOff = (signal = running, stopped = true, rollback?: RestartRollback) => {
    const strategy = createProcessRespawnStrategy({
      name: 'aalis',
      cwd: '/launch-dir',
      readyTimeoutMs: 600_000,
      exit: () => {},
    });
    void strategy.restart({ stop: async () => stopped, signal, rollback });
    return strategy;
  };
  /** 到现在为止 handoff() 落定了没有：只绕过已经排着的回调 */
  const settledYet = async (handoff: Promise<unknown> | undefined): Promise<boolean> => {
    if (!handoff) throw new Error('没有交接');
    let settled = false;
    void handoff.then(() => {
      settled = true;
    });
    await new Promise(r => setImmediate(() => setImmediate(r)));
    return settled;
  };

  it('handoff：还没启动后继进程时没有', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    connectToParent();
    const beforeHandoff = vi.fn(() => new Promise<never>(() => {}));
    const strategy = createProcessRespawnStrategy({ name: 'aalis', cwd: '/launch-dir', beforeHandoff });
    expect(strategy.handoff()).toBeUndefined();
    void strategy.restart({ stop: async () => true, signal: running });
    await vi.advanceTimersByTimeAsync(500);
    expect(beforeHandoff, '前提：App 已停完').toHaveBeenCalledOnce();
    expect(strategy.handoff(), '停完了、日志文件还没放开').toBeUndefined();
    expect(ipc.sent).toEqual([]);
  });

  it('handoff：后继进程报就绪、向父进程报的那一条发送落定之后才落定；后继进程随后退出不影响', async () => {
    connectToParent();
    const successorSpawned = new Promise<EventEmitter>(resolve => {
      spawned.scripts.push(resolve);
    });
    const strategy = fatalWhileHandingOff();
    const successor = await successorSpawned;
    expect(await settledYet(strategy.handoff())).toBe(false);
    expect(ipc.sent).toEqual([]);

    successor.emit('message', { type: READY_MESSAGE });
    successor.emit('exit', 0);
    await strategy.handoff();
    expect(ipc.sent).toEqual([{ type: READY_MESSAGE }]);
    expect(ipc.acked).toBe(true);
    expect(process.exit).not.toHaveBeenCalled();
  }, 3000);

  it('handoff：停机没停完的，后继进程建出、向父进程报完才落定', async () => {
    // 替身进程由用例放行才算建出，发送的回调也由用例放行：两处都在落定之前当场看一眼
    let release = (): void => {};
    spawned.held = new Promise<void>(resolve => {
      release = resolve;
    });
    let acknowledge = (): void => {};
    process.send = ((message: unknown, callback?: () => void) => {
      ipc.sent.push(message);
      acknowledge = () => callback?.();
      return true;
    }) as typeof process.send;
    const strategy = fatalWhileHandingOff(running, false);
    await vi.waitFor(() => expect(spawned.calls).toBe(1), 1500);
    expect(await settledYet(strategy.handoff()), '后继进程还没建出').toBe(false);
    expect(ipc.sent).toEqual([]);
    release();
    await vi.waitFor(() => expect(ipc.sent).toEqual([{ type: READY_MESSAGE }]));
    expect(await settledYet(strategy.handoff()), '向父进程报的那一条还没落定').toBe(false);
    acknowledge();
    await strategy.handoff();
  }, 3000);

  it.each<[string, () => void]>([
    ['在报就绪前退出了', () => spawned.scripts.push(child => child.emit('exit', 1))],
    ['没被操作系统建出来', () => spawned.fates.push(new Error('spawn /missing/node ENOENT'))],
  ])(
    'handoff：后继进程%s，回滚的重装做完、旧版进程建出并向父进程报完才落定',
    async (_label, arrange) => {
      connectToParent();
      arrange();
      const reinstalling = new Promise<EventEmitter>(resolve => {
        // 没被建出来的那一次也占一个脚本
        if (spawned.scripts.length === 0) spawned.scripts.push(() => {});
        spawned.scripts.push(resolve);
      });
      const strategy = fatalWhileHandingOff(running, true, {
        reason: 't',
        restore: [{ path: file, content: 'OLD' }],
        postRestore: { cmd: 'npm', args: ['i'], cwd: '/' },
      });
      const reinstall = await reinstalling;
      expect(await settledYet(strategy.handoff()), '重装还在改安装集').toBe(false);
      expect(ipc.sent).toEqual([]);

      reinstall.emit('exit', 0);
      await strategy.handoff();
      expect(spawned.calls).toBe(3);
      expect(ipc.sent).toEqual([{ type: READY_MESSAGE }]);
      expect(ipc.acked).toBe(true);
    },
    3000,
  );

  it('handoff：等后继进程报就绪时宿主发起了停机，让它停下之后落定，不向父进程报', async () => {
    connectToParent();
    const successorSpawned = new Promise<EventEmitter>(resolve => {
      spawned.scripts.push(resolve);
    });
    const terminating = new AbortController();
    const strategy = fatalWhileHandingOff(terminating.signal);
    await successorSpawned;
    terminating.abort();
    await strategy.handoff();
    expect(spawned.kills).toBe(1);
    expect(ipc.sent).toEqual([]);
  }, 3000);

  // 最老的一代跑着 A，盘上换成 B 后带着还原成 A 的凭据重启、启动了中间一代；中间一代启动途中盘上又换成 C，它带着还原成 B 的凭据
  // 重启，它启动的接手者在就绪前夭折，它把盘上还原成 B、启动 B 的进程后退出
  it('三代：中间一代回滚并启动了旧版进程，最老的一代收到它报的就绪，不再回滚、不再启动进程', async () => {
    const options = { name: 'aalis', cwd: '/launch-dir', readyTimeoutMs: 600_000 };
    const request = (content: string) => ({
      stop: async () => true,
      signal: running,
      rollback: { reason: 't', restore: [{ path: file, content }] },
    });
    writeFileSync(file, 'B');
    const middleSpawned = new Promise<EventEmitter>(resolve => {
      spawned.scripts.push(resolve);
    });
    const oldest = (async () => createProcessRespawnStrategy(options).restart(request('A')))().catch((e: unknown) => e);
    const middle = await middleSpawned;
    // 中间一代向父进程报的就绪，最老的一代从中间一代的进程上收到。最老的一代退出前向它自己的父进程报的也走这里，
    // 这时它的等待已经落定，不受影响
    process.send = ((message: unknown, callback?: (error: Error | null) => void) => {
      middle.emit('message', message);
      setImmediate(() => callback?.(null));
      return true;
    }) as typeof process.send;
    writeFileSync(file, 'C');
    spawned.scripts.push(child => child.emit('exit', 1));
    const middleEnd = await (async () => createProcessRespawnStrategy(options).restart(request('B')))().catch(
      (e: unknown) => e,
    );
    expect(middleEnd).toMatchObject({ code: 1 });
    expect(readFileSync(file, 'utf-8')).toBe('B');
    // 中间一代的进程就此退出
    process.send = undefined;
    middle.emit('exit', 1);
    const oldestEnd = (await oldest) as Exit;
    // 最老的一代以 0 退出；启动过的只有它启动的中间一代，加中间一代启动的接手者与旧版进程；盘上仍是 B
    expect({ code: oldestEnd.code, spawns: spawned.calls, version: readFileSync(file, 'utf-8') }).toEqual({
      code: 0,
      spawns: 3,
      version: 'B',
    });
  });

  it('回滚凭据里更新前不存在的文件（deleteIfEmpty）：还原时删掉，不留一个空文件', async () => {
    spawned.scripts.push(child => child.emit('exit', 1)); // 新进程在 ready 前夭折
    const lock = join(dir, 'lock.yaml');
    writeFileSync(lock, 'NEW');
    await expect(
      restart({
        reason: 't',
        restore: [
          { path: file, content: 'OLD' },
          { path: lock, content: '', deleteIfEmpty: true },
        ],
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(readFileSync(file, 'utf-8')).toBe('OLD');
    expect(existsSync(lock)).toBe(false);
  });

  it('回滚时有一个文件还原失败：不跑重装、报还原没做完（点明几个）并 exit(1)', async () => {
    spawned.scripts.push(child => child.emit('exit', 1)); // 新进程在 ready 前夭折
    await expect(
      restart({
        reason: 't',
        restore: [
          { path: join(dir, 'missing', 'package.json'), content: 'OLD' },
          { path: file, content: 'OLD' },
        ],
        postRestore: { cmd: 'npm', args: ['i'], cwd: '/' },
      }),
    ).rejects.toMatchObject({ code: 1 });
    // 只有新进程那一次：重装与旧版都没启动
    expect(spawned.calls).toBe(1);
    expect(errors.join('\n')).toContain('Rollback incomplete (files not restored: 1)');
  }, 3000);

  it('回滚的重装命令起不来（操作系统没建出进程）：报依赖重装失败并 exit(1)，不再启动旧版进程', async () => {
    spawned.scripts.push(child => child.emit('exit', 1)); // 新进程在 ready 前夭折
    spawned.fates.push(undefined, new Error('spawn npm ENOENT'));
    await expect(
      restart({
        reason: 't',
        restore: [{ path: file, content: 'OLD' }],
        postRestore: { cmd: 'npm', args: ['i'], cwd: '/' },
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(spawned.calls).toBe(2);
    expect(errors.join('\n')).toContain('spawn npm ENOENT');
    expect(errors.join('\n')).toContain('reinstalling dependencies failed');
  }, 3000);

  it.each([1, null])('回滚重装退出码为 %s：报依赖重装失败并 exit(1)，不再启动旧版进程', async code => {
    spawned.scripts.push(
      child => child.emit('exit', 1), // 新进程在 ready 前夭折
      child => child.emit('exit', code), // postRestore 重装
    );
    await expect(
      restart({
        reason: 't',
        restore: [{ path: file, content: 'OLD' }],
        postRestore: { cmd: 'npm', args: ['i'], cwd: '/' },
      }),
    ).rejects.toMatchObject({ code: 1 });
    // 只看 exit(1) 分不出来：重装被当成成功时启动旧版进程那条路也是 exit(1)，区别在多出的第三次 spawn
    expect(spawned.calls).toBe(2);
    expect(readFileSync(file, 'utf-8')).toBe('OLD');
    expect(errors.join('\n')).toContain('reinstalling dependencies failed');
  });

  it('回滚重装用凭据里给的环境，没给时继承本进程的', async () => {
    for (const env of [{ PATH: '/from-credential' }, undefined]) {
      spawned.paths = [];
      spawned.scripts.push(
        child => child.emit('exit', 1),
        child => child.emit('exit', 1),
      );
      await expect(
        restart({ reason: 't', restore: [], postRestore: { cmd: 'npm', args: ['i'], cwd: '/', env } }),
      ).rejects.toMatchObject({ code: 1 });
      expect(spawned.paths[1]).toBe((env ?? process.env).PATH);
      expect(errors.join('\n')).not.toContain('/from-credential');
    }
  });

  it.each([
    [
      '写明还原之后手动跑哪条命令',
      { cmd: 'node', args: ['npm-cli.js', 'i'], cwd: '/app', display: 'npm i' },
      'Once they are restored, run by hand: npm i (cwd: /app)',
    ],
    ['没有重装命令的不写这一句', undefined, 'so the project is not left in a mixed state.'],
  ])('有一份文件没还原成、跳过了重装：%s', async (_name, postRestore, end) => {
    spawned.scripts.push(child => child.emit('exit', 1));
    await expect(
      restart({
        reason: 't',
        restore: [{ path: join(dir, 'gone', 'package.json'), content: 'OLD' }],
        postRestore,
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(spawned.calls).toBe(1);
    expect(errors.at(-1)?.slice(-end.length)).toBe(end);
  });

  it.each([
    [undefined, 'C:\\Program Files\\nodejs\\node.exe npm-cli.js i'],
    ['npm i', 'npm i'],
  ])('回滚重装没成时写明手动跑什么：给人看的写法是 %s，写出来的是 %s', async (display, shown) => {
    spawned.scripts.push(
      child => child.emit('exit', 1),
      child => child.emit('exit', 1),
    );
    await expect(
      restart({
        reason: 't',
        restore: [],
        postRestore: { cmd: 'C:\\Program Files\\nodejs\\node.exe', args: ['npm-cli.js', 'i'], cwd: '/', display },
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(errors.join('\n')).toContain(`(${shown} exited with code 1)`);
    expect(errors.join('\n')).toContain(`run by hand: ${shown} (cwd: /)`);
  });

  it('回滚成功后重新启动的旧版进程同样拿到交接令牌与原有环境，在启动时的 cwd 里运行', async () => {
    spawned.scripts.push(
      child => child.emit('exit', 1), // 新进程在 ready 前夭折
      child => child.emit('exit', 0), // postRestore 重装成功
    );
    await expect(
      restart({
        reason: 't',
        restore: [{ path: file, content: 'OLD' }],
        postRestore: { cmd: 'npm', args: ['i'], cwd: '/' },
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(spawned.calls).toBe(3);
    // 第二次是重装命令，不是 Aalis 实例，不带令牌
    expect(spawned.handoffs).toEqual(['token', undefined, 'token']);
    // 本进程停完了才走到这里：没停完时的那份环境不交
    expect(spawned.waits).toEqual([undefined, undefined, undefined]);
    expect(spawned.paths[2]).toBe(process.env.PATH);
    expect(spawned.cwds[2]).toBe('/launch-dir');
  });

  it('停机途中宿主因终止信号发起了停机：停完不再启动新进程，也不自行退出，日志文件不交出；带回滚凭据时说明一句', async () => {
    const terminating = new AbortController();
    const handoff = vi.fn();
    const strategy = createProcessRespawnStrategy({
      name: 'aalis',
      cwd: '/launch-dir',
      readyTimeoutMs: 10,
      beforeHandoff: handoff,
    });
    await strategy.restart({
      signal: terminating.signal,
      stop: async () => {
        terminating.abort();
        return true;
      },
      rollback: { reason: 'marketplace-update:@aalis/x', restore: [] },
    });
    expect(spawned.calls).toBe(0);
    expect(handoff).not.toHaveBeenCalled();
    expect(errors.join('\n')).toMatch(/interrupted by a shutdown.*not rolled back.*marketplace-update:@aalis\/x/);
  });

  // 替身进程缺省没有 pid，让它停下走的是 child.kill() 那一支；这里给它一个，看按进程组发的那一支
  it.skipIf(process.platform === 'win32')(
    '新进程有 pid 时让它停下：向它的进程组发 SIGTERM（它已启动的子进程一起收到），不只发给它自己',
    async () => {
      const signals: unknown[][] = [];
      vi.spyOn(process, 'kill').mockImplementation((...args: unknown[]) => {
        signals.push(args);
        return true;
      });
      spawned.pid = 4242;
      const terminating = new AbortController();
      const strategy = createProcessRespawnStrategy({
        name: 'aalis',
        cwd: '/launch-dir',
        readyTimeoutMs: 5000,
      });
      spawned.scripts.push(() => terminating.abort());
      await strategy.restart({ stop: async () => true, signal: terminating.signal });
      expect(signals).toEqual([[-4242, 'SIGTERM']]);
      expect(spawned.kills).toBe(0);
    },
  );

  /** 新进程在就绪前退出、回滚的重装途中宿主因终止信号发起了停机，重装以 code 退出 */
  async function interruptedReinstall(code: number | null): Promise<void> {
    const terminating = new AbortController();
    const strategy = createProcessRespawnStrategy({
      name: 'aalis',
      cwd: '/launch-dir',
      readyTimeoutMs: 5000,
    });
    spawned.scripts.push(
      child => child.emit('exit', 1), // 新进程在 ready 前夭折
      child => {
        terminating.abort(); // 重装途中终止信号到
        child.emit('exit', code);
      },
    );
    return strategy.restart({
      signal: terminating.signal,
      stop: async () => true,
      rollback: {
        reason: 't',
        restore: [{ path: file, content: 'OLD' }],
        postRestore: { cmd: 'npm', args: ['i'], cwd: '/' },
      },
    });
  }

  it('回滚的重装途中宿主因终止信号发起了停机：重装做完不再启动旧版，也不自行退出，说明一句；不向已退出的新进程发信号', async () => {
    await interruptedReinstall(0);
    // 新进程与重装命令，没有第三次（旧版）
    expect(spawned.calls).toBe(2);
    expect(spawned.detached).toEqual([true, true]);
    expect(spawned.stdio[1]).toEqual(['ignore', 'inherit', 'inherit']);
    expect(spawned.kills).toBe(0);
    expect(readFileSync(file, 'utf-8')).toBe('OLD');
    expect(errors.join('\n')).toContain(
      'Rolled back; the old version was not started again because a shutdown was requested.',
    );
  });

  // 重装命令自成进程组，终端的 Ctrl+C 不会打断它。这里让它在宿主停机时因其他信号退出
  it('回滚的重装途中宿主发起了停机而重装失败：照实报依赖重装失败，不自行退出，也不向父进程报就绪', async () => {
    connectToParent();
    await interruptedReinstall(null);
    expect(process.exit).not.toHaveBeenCalled();
    expect(ipc.sent).toEqual([]);
    expect(spawned.calls).toBe(2);
    expect(errors.join('\n')).toContain('reinstalling dependencies failed');
  });

  it('新进程已启动、还没报就绪时宿主因终止信号发起了停机：让新进程停下，不等它就绪、不回滚、不自行退出，不向父进程报，也不留定时器；带回滚凭据时说明一句', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    connectToParent();
    const terminating = new AbortController();
    const strategy = createProcessRespawnStrategy({
      name: 'aalis',
      cwd: '/launch-dir',
      readyTimeoutMs: 5000,
    });
    // 新进程启动后一直不报就绪；随即终止信号到
    spawned.scripts.push(() => terminating.abort());
    const restarting = strategy.restart({
      signal: terminating.signal,
      stop: async () => true,
      rollback: { reason: 'marketplace-update:@aalis/x', restore: [{ path: file, content: 'OLD' }] },
    });
    // 停机之前等的 500 毫秒
    vi.advanceTimersByTime(500);
    await restarting;
    expect(vi.getTimerCount()).toBe(0);
    expect(ipc.sent).toEqual([]);
    expect(spawned.calls).toBe(1);
    expect(spawned.kills).toBe(1);
    expect(readFileSync(file, 'utf-8')).toBe('NEW');
    expect(errors.join('\n')).toMatch(/interrupted by a shutdown.*not rolled back.*marketplace-update:@aalis\/x/);
  });

  it('重启还在进行时再调一次：忽略并说明一句（以应用名打头），只停一次、只启动一个新进程', async () => {
    const strategy = createProcessRespawnStrategy({
      name: 'myapp',
      cwd: '/launch-dir',
      readyTimeoutMs: 10,
    });
    let stops = 0;
    const opts = { stop: async () => ++stops > 0, signal: running };
    const first = Promise.resolve(strategy.restart(opts));
    await strategy.restart(opts);
    await expect(first).rejects.toMatchObject({ code: 0 });
    expect(stops).toBe(1);
    expect(spawned.calls).toBe(1);
    expect(errors.filter(line => line.includes('already in progress'))).toEqual([
      '[myapp] A restart is already in progress; ignoring this request.',
    ]);
  });
});

describe('createServiceRestartStrategy', () => {
  it('停掉 App 后以服务重启的退出码结束，不自行启动新进程；带回滚凭据时说明不会自动回滚', async () => {
    let stopped = false;
    const strategy = createServiceRestartStrategy({ name: 'aalis' });
    await expect(
      strategy.restart({
        signal: running,
        stop: async () => {
          stopped = true;
          return true;
        },
        rollback: { reason: 'marketplace-update:@aalis/x', restore: [] } satisfies RestartRollback,
      }),
    ).rejects.toMatchObject({ code: SERVICE_RESTART_EXIT_CODE });
    expect(SERVICE_RESTART_EXIT_CODE).toBe(75);
    expect(stopped).toBe(true);
    expect(spawned.calls).toBe(0);
    expect(errors.join('\n')).toContain('not rolled back automatically (marketplace-update:@aalis/x)');
  });

  it('重启还在进行时再调一次：忽略并说明一句（以应用名打头），只停一次', async () => {
    const strategy = createServiceRestartStrategy({ name: 'myapp' });
    let stops = 0;
    const opts = { stop: async () => ++stops > 0, signal: running };
    const first = Promise.resolve(strategy.restart(opts));
    await strategy.restart(opts);
    await expect(first).rejects.toMatchObject({ code: SERVICE_RESTART_EXIT_CODE });
    expect(stops).toBe(1);
    expect(errors.filter(line => line.includes('already in progress'))).toEqual([
      '[myapp] A restart is already in progress; ignoring this request.',
    ]);
  });

  it('退出前等宿主的收尾落定（文件日志写完），再以服务重启的退出码结束', async () => {
    const order: string[] = [];
    const strategy = createServiceRestartStrategy({
      name: 'aalis',
      beforeExit: async () => {
        await new Promise<void>(r => setImmediate(r));
        order.push('收尾');
      },
    });
    await expect(strategy.restart({ stop: async () => order.push('停机') > 0, signal: running })).rejects.toMatchObject(
      {
        code: SERVICE_RESTART_EXIT_CODE,
      },
    );
    expect(order).toEqual(['停机', '收尾']);
  });

  it.each([
    ['停机途中', 'stop'],
    ['等退出前的收尾期间', 'beforeExit'],
  ] as const)('%s宿主因终止信号发起了停机：不以服务重启的退出码抢先退出', async (_label, at) => {
    const terminating = new AbortController();
    const strategy = createServiceRestartStrategy({
      name: 'aalis',
      beforeExit: async () => {
        if (at === 'beforeExit') terminating.abort();
      },
    });
    await strategy.restart({
      signal: terminating.signal,
      stop: async () => {
        if (at === 'stop') terminating.abort();
        return true;
      },
    });
  });

  it('退出前的收尾被拒：记一条后照样以服务重启的退出码结束', async () => {
    const strategy = createServiceRestartStrategy({
      name: 'aalis',
      beforeExit: async () => {
        throw new Error('flush failed');
      },
    });
    await expect(strategy.restart({ stop: async () => true, signal: running })).rejects.toMatchObject({
      code: SERVICE_RESTART_EXIT_CODE,
    });
    expect(errors.join('\n')).toContain('flush failed');
  });

  it('收尾被拒的原因打印不出来（它的检查方法抛错）：只记前一句，照样以服务重启的退出码结束', async () => {
    // 照控制台那样格式化：对象参数经它自己的检查方法
    vi.mocked(console.error).mockImplementation((...args: unknown[]) => void errors.push(format(...args)));
    const reason = {
      [inspect.custom]() {
        throw new Error('cannot format');
      },
    };
    const strategy = createServiceRestartStrategy({ name: 'aalis', beforeExit: () => Promise.reject(reason) });
    await expect(strategy.restart({ stop: async () => true, signal: running })).rejects.toMatchObject({
      code: SERVICE_RESTART_EXIT_CODE,
    });
    expect(errors).toEqual(['[aalis] Error in the pre-exit step; restarting anyway:']);
  });
});
