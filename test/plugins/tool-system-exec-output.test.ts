import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessService } from '../../packages/api-process/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import type { RegisteredTool, ToolCallContext } from '../../packages/api-tools/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import { registerShellTools } from '../../packages/plugin-tool-system/src/tools/shell.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { localDeps, NO_SANDBOX } from '../fixtures/local-deps.js';
import { toolContext } from '../fixtures/tool-call.js';
import { onPlatform } from '../helpers/on-platform.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// exec 给模型的说明按系统写；输出边跑边写：stdout 与 stderr 按到达顺序写进执行器给这次调用的输出口（ToolCallContext.output），
// 推给界面、留进后台任务的输出缓冲都由执行器做。工具结果照旧在命令结束后一次给出。启动真实进程，只在 POSIX 跑。
// ════════════════════════════════════════════════════════════

const posix = process.platform !== 'win32';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zz-exec-output-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function register() {
  let exec: RegisteredTool['handler'] | undefined;
  registerShellTools(
    stubBoundTools({
      onRegister: t => {
        if (t.definition.function.name === 'exec') exec = t.handler;
      },
    }),
    {
      ...localDeps(dir),
      logger: silentLogger(),
      proc: new LocalProcessService({} as unknown as StorageService),
      sandbox: NO_SANDBOX,
      maxOutputSize: 65536,
    },
  );
  if (!exec) throw new Error('exec 没有登记');
  const written: string[] = [];
  const run = async (command: string, signal?: AbortSignal, over: Partial<ToolCallContext> = {}) => {
    const out = await exec?.(
      { command },
      { ...toolContext({ sessionId: 's-exec', output: text => void written.push(text), signal }), ...over },
    );
    return JSON.parse(typeof out === 'string' ? out : String(out?.content)) as Record<string, unknown>;
  };
  return { run, written };
}

describe('exec 给模型的说明', () => {
  it('沙箱里与本机不同的几处，Linux 与 Windows 各写自己的，macOS 上不写', async () => {
    const said = (platform: NodeJS.Platform) =>
      onPlatform(platform, () => {
        const onRegister = vi.fn<(tool: RegisteredTool) => void>();
        registerShellTools(stubBoundTools({ onRegister }), {
          ...localDeps(dir),
          logger: silentLogger(),
          proc: {} as ProcessService,
          sandbox: NO_SANDBOX,
          maxOutputSize: 65536,
        });
        return onRegister.mock.calls[0][0].definition.function.description;
      });
    const all = [await said('linux'), await said('win32'), await said('darwin')];
    const on = (part: string) => all.map(each => each.includes(part));
    expect(on('原地改写')).toEqual([true, true, false]);
    for (const part of ['沙箱里起的服务只有这条命令自己连得上', '先 mv 再 git add'])
      expect([part, on(part)]).toEqual([part, [true, false, false]]);
    for (const part of ['沙箱里起的服务本机的浏览器打不开', '沙箱里建不了目录联接与硬链接', '沙箱里没有 Git Bash'])
      expect([part, on(part)]).toEqual([part, [false, true, false]]);
  });
});

describe('exec 的输出口', () => {
  it.skipIf(!posix)('stdout 与 stderr 按到达顺序写进输出口，分几次写，不是结束时一次给；结果照旧', async () => {
    const { run, written } = register();
    const result = await run("printf 'out-1 '; sleep 0.2; printf 'err-1 ' >&2; sleep 0.2; printf 'out-2'");
    expect(result).toEqual({ exitCode: 0, stdout: 'out-1 out-2', stderr: 'err-1 ' });
    expect(written.join('')).toBe('out-1 err-1 out-2');
    expect(written.length).toBeGreaterThan(1);
  });

  it.skipIf(!posix)('多字节字符被拆在两次读取之间也不出乱码', async () => {
    const { run, written } = register();
    // 「好」的 UTF-8 是 e5 a5 bd，前两个字节先写，停一下再写最后一个
    await run("printf '\\345\\245'; sleep 0.2; printf '\\275'");
    expect(written.join('')).toBe('好');
  });
});

describe('exec 的长输出', () => {
  it.skipIf(!posix)('放不进单条结果的上限：给开头与末尾，留下全文、写明怎么取', async () => {
    const { run, written } = register();
    const kept: number[] = [];
    const keep = async () => {
      kept.push(written.join('').length);
      return '取法';
    };
    const command = 'i=0; while [ $i -lt 2000 ]; do echo "line $i"; i=$((i+1)); done; echo zz-error; exit 3';
    const result = await run(command, undefined, { resultMaxTokens: 500, keep });
    expect(result).toMatchObject({
      exitCode: 3,
      hint: '取法',
      stdout: expect.stringMatching(/^line 0\n[\s\S]*zz-error\n$/),
    });
    // 留的时候全文都已经写进输出口
    expect(kept).toEqual([written.join('').length]);
    expect(written.join('')).toContain('line 1999\nzz-error\n');
  });
});

describe('exec 的标准输入', () => {
  // 一直等输入的命令由时限停掉，结果带 aborted。搜索程序不给路径时，标准输入是管道就搜它、是空设备才搜当前目录
  it.skipIf(!posix).each([
    ['cat; echo done', { exitCode: 0, stdout: 'done\n', stderr: '' }],
    ['grep zz', { exitCode: 1, stdout: '', stderr: '' }],
    ['[ -p /dev/stdin ] || [ -S /dev/stdin ]; echo $?', { exitCode: 0, stdout: '1\n', stderr: '' }],
  ])('没有标准输入：读它的命令（%s）当即读到头、自己结束，也不当成有一路输入', async (command, result) => {
    expect(await register().run(command, AbortSignal.timeout(3000))).toEqual(result);
  });
});
