import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CodeSandboxService } from '../../packages/api-code-sandbox/src/index.js';
import type { ExecResult, ProcessService, SpawnHandle, SpawnOptions } from '../../packages/api-process/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import type { LifecycleCap, Logger, Provide } from '../../packages/core/src/index.js';
import codeSandboxOs from '../../packages/plugin-code-sandbox-os/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import { absentDoctor, fixedRef, ref } from '../fixtures/service-ref.js';
import { alive } from '../helpers/processes.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 沙箱里跑的命令接调用方的中止信号（SandboxRunRequest.signal）与本插件这次激活的：调用方没中止、code-sandbox-os 停用或重启
// 时，包好的启动器命令同样由 process 服务停掉，run 与调用方中止时一样按被信号结束拒绝、错误对象带上已有的输出（.result）。
// process 服务是替身：探测立即以 0 退出，execFile 记下收到的中止信号、在它断开时按被 SIGTERM 结束拒绝（与 process 服务停掉
// 进程组后一样）；不启动真实子进程。平台固定为 macOS（探测命令是 sandbox-exec）。
// 另有一条起真实进程（只在 POSIX、本机有沙箱后端时跑）：调用方中止后 3 秒内落定，沙箱里的脚本随即停下。断言看心跳文件而
// 不是 pid：Linux bwrap 下记下的 pid 是外层启动器，脚本不在我们的进程组里，只查 pid 不在测不出沙箱里的进程停没停。
// ════════════════════════════════════════════════════════════

const EXITED: ExecResult = { code: 0, signal: null, stdout: '', stderr: '' };

async function onDarwin<T>(fn: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  Object.defineProperty(process, 'platform', { ...original, value: 'darwin' });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

describe('code-sandbox-os 的 run 随中止停下', () => {
  it('调用方没中止、本插件停用：交给 execFile 的中止信号随之断开，run 按被信号结束拒绝、带上输出', async () => {
    const runs: Array<AbortSignal | undefined> = [];
    const proc = {
      spawn: (_cmd: string, _args: readonly string[], _opts: SpawnOptions) => ({ wait: async () => EXITED }),
      execFile: (_cmd: string, _args: readonly string[], opts: SpawnOptions = {}) => {
        runs.push(opts.signal);
        return new Promise<never>((_, reject) =>
          opts.signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('killed'), { result: { ...EXITED, code: null, signal: 'SIGTERM' } })),
            { once: true },
          ),
        );
      },
    } as unknown as ProcessService;
    const activation = new AbortController();
    let provided: CodeSandboxService | undefined;
    let running: Promise<ExecResult> | undefined;
    const provide = ((_descriptor: unknown, implementation: CodeSandboxService) => {
      provided = implementation;
      return () => {};
    }) as unknown as Provide;
    const logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger } as unknown as Logger;
    const lifecycle: LifecycleCap = {
      id: codeSandboxOs.name,
      signal: activation.signal,
      onDispose: () => () => {},
    };
    await onDarwin(async () => {
      await codeSandboxOs.apply({
        processService: ref([{ instance: proc, contextId: 'zz-proc', priority: 0 }]),
        doctor: absentDoctor(),
        logger: fixedRef(logger),
        provide: fixedRef(provide),
        lifecycle: fixedRef(lifecycle),
      });
      if (!provided?.available) throw new Error('沙箱后端没有就绪');
      running = provided.run({
        cmd: 'python3',
        args: ['/zz/script.py'],
        policy: { fsRead: [], fsWrite: [], network: 'deny' },
        signal: new AbortController().signal,
      });
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.aborted).toBe(false);
    activation.abort();
    expect(runs[0]?.aborted).toBe(true);
    await expect(running).rejects.toMatchObject({ result: { signal: 'SIGTERM' } });
  });
});

describe('code-sandbox-os 的 run 随调用方中止停下（真实进程）', () => {
  it.skipIf(process.platform === 'win32')(
    '安全：脚本写心跳时调用方中止，3 秒内按被信号结束拒绝，心跳随即停止',
    { timeout: 30_000 },
    async ctx => {
      // 取真实路径：macOS 的 tmpdir 在 /var 符号链接下，Seatbelt 按真实路径匹配可写目录
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'zz-sandbox-abort-')));
      const pids: number[] = [];
      try {
        const proc = new (class extends LocalProcessService {
          override spawn(cmd: string, args: readonly string[], opts?: SpawnOptions): SpawnHandle {
            const handle = super.spawn(cmd, args, opts);
            // 只记真实子进程：收尾按负 pid 收组，0、1 会打到自己的进程组或全部进程
            if (handle.pid !== undefined && handle.pid > 1) pids.push(handle.pid);
            return handle;
          }
        })({} as StorageService);
        let sandbox: CodeSandboxService | undefined;
        const provide = ((_descriptor: unknown, implementation: CodeSandboxService) => {
          sandbox = implementation;
          return () => {};
        }) as unknown as Provide;
        const logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger } as unknown as Logger;
        await codeSandboxOs.apply({
          processService: ref([{ instance: proc, contextId: 'zz-proc', priority: 0 }]),
          doctor: absentDoctor(),
          logger: fixedRef(logger),
          provide: fixedRef(provide),
          lifecycle: fixedRef({
            id: codeSandboxOs.name,
            signal: new AbortController().signal,
            onDispose: () => () => {},
          }),
        });
        if (!sandbox?.available) return ctx.skip(); // 本机没有沙箱后端
        const script = join(dir, 'beat.mjs');
        const beats = join(dir, 'beats');
        writeFileSync(
          script,
          `import { appendFileSync } from 'node:fs';\nsetInterval(() => appendFileSync('beats', 'x\\n'), 100);\n`,
        );
        const count = () => (existsSync(beats) ? readFileSync(beats, 'utf-8').split('\n').length - 1 : 0);
        const caller = new AbortController();
        const running = sandbox.run({
          cmd: process.execPath,
          args: [script],
          cwd: dir,
          policy: { fsRead: [], fsWrite: [dir], network: 'deny' },
          signal: caller.signal,
        });
        running.catch(() => {});
        // 防空跑：脚本确实在沙箱里跑、心跳在增长
        await vi.waitFor(() => expect(count()).toBeGreaterThanOrEqual(2), { timeout: 10_000 });
        caller.abort();
        await expect(within(running, 3000)).rejects.toMatchObject({ result: { signal: expect.any(String) } });
        const settled = count();
        await new Promise(r => setTimeout(r, 1000));
        expect(count()).toBe(settled);
      } finally {
        for (const pid of pids) if (alive(-pid)) process.kill(-pid, 'SIGKILL');
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
