import { basename, extname, join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ExecResult, ProcessService, SpawnHandle, SpawnOptions } from '../../packages/api-process/src/index.js';
import type { ReachRequest } from '../../packages/api-reach/src/index.js';
import type { SandboxCommand, SandboxService } from '../../packages/api-sandbox/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerPdfTools } from '../../packages/plugin-office/src/tools/pdf.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { textPdf } from '../fixtures/file-heads.js';
import { NO_SANDBOX } from '../fixtures/local-deps.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { toolContext } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// pdf_convert（文档转 PDF）与 exec 同一类：起的 LibreOffice 按档位在沙箱里或本机跑，调用可以申请出沙箱（声明 sandboxed）。
// 命令本身、出沙箱的申请、读输入与写输出目录一起交一次判定（api-sandbox 的 prepareCommand），相对路径接在当前目录后；准了
// 经本机文件视图取输入的真实路径、建输出目录，再起转换，交给进程的是视图给的路径，LibreOffice 的配置目录在本会话临时区。
// 声明可转后台：转换只认执行器给这次调用的中止信号，不另设超时；中止时回「已中止」；失败一律以 error 报出。进程服务、沙箱、
// 触及与存储都是替身，不启动 LibreOffice。
// ════════════════════════════════════════════════════════════

/**
 * 触及与存储的替身（当前目录 /w，本会话临时区 /t）：凭据在 exec 给的地方执行，记下每次交来的判定目标，verdict 决定准不准；
 * 视图的 stat、mkdir 交回的「真实路径」在给的路径前加 /real，看得出交给进程的是不是它们
 */
function localDouble(
  verdict: { allowed: true } | { allowed: false; message: string } = { allowed: true },
  exec: 'sandbox' | 'host' = 'host',
) {
  const requests: ReachRequest[][] = [];
  const credential = {
    exec,
    cwd: '/w',
    sessionTmp: '/t',
    at: (input: string) => resolve('/w', input),
    require: async (each: readonly ReachRequest[]) => {
      requests.push([...each]);
      return verdict;
    },
    processEnv: async () => ({ ZZ_ENV: '1' }),
  };
  const files = {
    stat: async (path: string) => ({ path: `/real${path}`, isDirectory: false }),
    mkdir: async (path: string) => `/real${path}`,
  };
  return {
    local: { reach: { forCall: async () => credential }, storage: { local: () => files } } as never,
    requests,
    credential,
  };
}

/** 替身进程服务：记下 spawn 的命令与选项；hang 时一直不结束，中止后按中止契约以终止信号结束；missing 是起不来（命令不在） */
function fakeProcess(mode: 'ok' | 'hang' | 'fail' | 'missing') {
  const outputs = new Map<string, Buffer>();
  const calls: Array<{ cmd: string; args: readonly string[]; opts?: SpawnOptions }> = [];
  const result = (over: Partial<ExecResult>): ExecResult => ({
    code: 0,
    signal: null,
    stdout: '',
    stderr: '',
    ...over,
  });
  const proc = {
    spawn: (cmd: string, args: readonly string[], opts?: SpawnOptions) => {
      calls.push({ cmd, args, opts });
      if (mode === 'ok') {
        const input = args[args.length - 1];
        const path = join(args[args.indexOf('--outdir') + 1], `${basename(input, extname(input))}.pdf`);
        outputs.set(path, textPdf(['sample']));
      }
      const done =
        mode === 'ok'
          ? Promise.resolve(result({}))
          : mode === 'fail'
            ? Promise.resolve(result({ code: 1, stderr: 'zz-坏了' }))
            : mode === 'missing'
              ? Promise.reject(new Error('spawn soffice ENOENT'))
              : new Promise<ExecResult>(settle =>
                  opts?.signal?.addEventListener('abort', () => settle(result({ code: null, signal: 'SIGTERM' }))),
                );
      return { wait: () => done } as unknown as SpawnHandle;
    },
  } as unknown as ProcessService;
  return { proc, calls, outputs };
}

function register(
  proc?: ProcessService,
  local = localDouble().local,
  sandbox: { present: boolean; use: SandboxService } = NO_SANDBOX,
) {
  let convert: Omit<RegisteredTool, 'pluginName'> | undefined;
  registerPdfTools(
    stubBoundTools({
      onRegister: t => {
        if (t.definition.function.name === 'pdf_convert') convert = t;
      },
    }),
    {} as never,
    local,
    fixedRef(proc),
    sandbox,
  );
  if (!convert) throw new Error('pdf_convert 没有登记');
  return convert;
}

const parse = (out: Awaited<ReturnType<RegisteredTool['handler']>>) =>
  JSON.parse(typeof out === 'string' ? out : out.content) as Record<string, unknown>;

const PROFILE = '-env:UserInstallation=file:///t/libreoffice';

describe('pdf_convert 起转换', () => {
  it('声明起命令、可转后台（让出时限用执行器的默认）；在本机起时带凭据的宿主环境、调用的中止信号，不带超时，工作目录是输出目录', async () => {
    const { proc, calls, outputs } = fakeProcess('ok');
    const convert = register(proc);
    expect(convert.background).toEqual({});
    expect(convert.sandboxed).toBe(true);
    const ac = new AbortController();
    const out = parse(
      await convert.handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's', signal: ac.signal })),
    );
    expect(out).toMatchObject({ success: true, path: '/real/w/a.pdf' });
    expect(outputs.get(String(out.path))?.subarray(0, 5).toString()).toBe('%PDF-');
    expect(calls).toEqual([
      {
        cmd: 'soffice',
        args: [PROFILE, '--headless', '--convert-to', 'pdf', '--outdir', '/real/w', '/real/w/a.docx'],
        opts: { cwd: '/real/w', env: { ZZ_ENV: '1' }, signal: ac.signal },
      },
    ]);
  });

  it('沙箱档、沙箱能用：经沙箱起，命令带上凭据；出沙箱的申请随判定一起交', async () => {
    const { local, requests, credential } = localDouble({ allowed: true }, 'sandbox');
    const spawned: SandboxCommand[] = [];
    const sandbox = {
      status: { available: true },
      async spawn(command: SandboxCommand) {
        spawned.push(command);
        return { wait: async () => ({ code: 0, signal: null, stdout: '', stderr: '' }) } as unknown as SpawnHandle;
      },
    } as SandboxService;
    const { proc, calls } = fakeProcess('ok');
    const convert = register(proc, local, { present: true, use: sandbox });
    const ctx = { ...toolContext({ sessionId: 's' }), escape: { network: true as const } };
    expect(parse(await convert.handler({ inputPath: 'a.docx' }, ctx))).toMatchObject({ path: '/real/w/a.pdf' });
    expect(requests).toEqual([
      [
        { effect: 'exec', host: false },
        { effect: 'network' },
        { effect: 'read', path: '/w/a.docx' },
        { effect: 'write', path: '/w' },
      ],
    ]);
    expect(calls).toEqual([]);
    expect(spawned).toEqual([
      {
        cmd: 'soffice',
        args: [PROFILE, '--headless', '--convert-to', 'pdf', '--outdir', '/real/w', '/real/w/a.docx'],
        cwd: '/real/w',
        credential,
        signal: undefined,
      },
    ]);
  });

  it('转换中中止：停住，回「PDF 转换已中止」', async () => {
    const { proc, calls } = fakeProcess('hang');
    const ac = new AbortController();
    const pending = register(proc).handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's', signal: ac.signal }));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    ac.abort();
    await expect(pending).rejects.toThrow('PDF 转换已中止');
  });

  it('失败以错误报出：非零退出（带上它的错误输出）、起不来、没有进程服务', async () => {
    await expect(
      register(fakeProcess('fail').proc).handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's' })),
    ).rejects.toThrow(/PDF 转换失败.*zz-坏了/);
    await expect(
      register(fakeProcess('missing').proc).handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's' })),
    ).rejects.toThrow(/PDF 转换失败.*ENOENT/);
    await expect(register().handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's' }))).rejects.toThrow(
      'process 服务',
    );
  });

  it('命令本身、读输入、写输出目录一起交判定：相对路径接在当前目录后，输出目录缺省与输入同目录；交给进程的是视图给的路径', async () => {
    const { proc, calls } = fakeProcess('ok');
    const { local, requests } = localDouble();
    const convert = register(proc, local);
    const ctx = toolContext({ sessionId: 's' });
    expect(parse(await convert.handler({ inputPath: 'sub/a.docx' }, ctx))).toMatchObject({ path: '/real/w/sub/a.pdf' });
    expect(parse(await convert.handler({ inputPath: '/abs/b.pptx', outputDir: 'out' }, ctx))).toMatchObject({
      path: '/real/w/out/b.pdf',
    });
    expect(requests).toEqual([
      [
        { effect: 'exec', host: true },
        { effect: 'read', path: '/w/sub/a.docx' },
        { effect: 'write', path: '/w/sub' },
      ],
      [
        { effect: 'exec', host: true },
        { effect: 'read', path: '/abs/b.pptx' },
        { effect: 'write', path: '/w/out' },
      ],
    ]);
    expect(calls.map(c => c.args.slice(-2))).toEqual([
      ['/real/w/sub', '/real/w/sub/a.docx'],
      ['/real/w/out', '/real/abs/b.pptx'],
    ]);
  });

  it('判定不许：抛回给模型的话，不转换', async () => {
    const { proc, calls } = fakeProcess('ok');
    const convert = register(proc, localDouble({ allowed: false, message: 'zz-不许' }).local);
    await expect(convert.handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's' }))).rejects.toThrow('zz-不许');
    expect(calls).toEqual([]);
  });
});
