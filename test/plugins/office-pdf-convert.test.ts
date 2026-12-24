import { join, parse as parsePath, resolve } from 'node:path';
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
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// pdf_convert（文档转 PDF）与 exec 同一类：起的 LibreOffice 按档位在沙箱里或本机跑，调用可以申请出沙箱（声明 sandboxed）。
// 命令本身、出沙箱的申请、读输入与写输出目录和文件一起交一次判定（api-sandbox 的 prepareCommand），相对路径接在当前目录后；准了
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
  outputs = new Map<string, Buffer>(),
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
    permitted: async (_: string, path: string, _whole?: boolean): Promise<string | undefined> => path,
  };
  const files = {
    lstat: async (path: string): Promise<{ link?: string }> => {
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    },
    stat: async (path: string) => ({ path: `/real${path}`, isDirectory: false }),
    mkdir: async (path: string) => `/real${path}`,
    readFile: async (path: string) => {
      const data = outputs.get(path);
      if (!data) throw new Error('未生成文件');
      return data;
    },
    writeFile: async (path: string, data: Buffer) => {
      outputs.set(path, data);
      return path;
    },
    delete: async (dir: string) => {
      for (const key of outputs.keys()) if (key.startsWith(`${dir}/`)) outputs.delete(key);
    },
  };
  return {
    local: { reach: { forCall: async () => credential }, storage: { local: () => files } } as never,
    requests,
    outputs,
    files,
    credential,
  };
}

/**
 * 替身进程服务：记下 spawn 的命令与选项；hang 时一直不结束，中止后按中止契约以终止信号结束；missing 是起不来（命令不在）；
 * fail 非零退出、错误输出与标准输出都有内容，quiet 非零退出、只有标准输出有内容
 */
function fakeProcess(mode: 'ok' | 'empty' | 'unreadable' | 'hang' | 'fail' | 'quiet' | 'missing') {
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
      let done: Promise<ExecResult>;
      if (mode === 'ok' || mode === 'empty') {
        const { name } = parsePath(args[args.length - 1]);
        outputs.set(join(outputDir(args), `${name}.pdf`), mode === 'empty' ? Buffer.alloc(0) : textPdf(['sample']));
        done = Promise.resolve(result({}));
      } else if (mode === 'unreadable') {
        done = Promise.resolve(result({ stderr: 'Source file could not be loaded' }));
      } else if (mode === 'fail') {
        done = Promise.resolve(result({ code: 1, stdout: 'zz-标准输出', stderr: 'zz-坏了' }));
      } else if (mode === 'quiet') {
        done = Promise.resolve(result({ code: 1, stdout: 'zz-标准输出里的原因\n' }));
      } else if (mode === 'missing') {
        done = Promise.reject(new Error('spawn soffice ENOENT'));
      } else {
        done = new Promise(settle =>
          opts?.signal?.addEventListener('abort', () => settle(result({ code: null, signal: 'SIGTERM' }))),
        );
      }
      return { wait: () => done } as unknown as SpawnHandle;
    },
  } as unknown as ProcessService;
  return { proc, calls, outputs };
}

function register(
  proc?: ProcessService,
  local = localDouble().local,
  sandbox: { present: boolean; use: SandboxService } = NO_SANDBOX,
  logger = silentLogger(),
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
    logger,
  );
  if (!convert) throw new Error('pdf_convert 没有登记');
  return convert;
}

const parse = (out: Awaited<ReturnType<RegisteredTool['handler']>>) =>
  JSON.parse(typeof out === 'string' ? out : out.content) as Record<string, unknown>;
const outputDir = (args: readonly string[]) => args[args.indexOf('--outdir') + 1];

const PROFILE = expect.stringMatching(/^-env:UserInstallation=file:\/\/\/real\/t\/pdf-[^/]+\/profile$/);
const STAGING = expect.stringMatching(/^\/real\/t\/pdf-[^/]+$/);

describe('pdf_convert 起转换', () => {
  it('声明起命令、可转后台（让出时限用执行器的默认）；在本机起时带凭据的宿主环境、调用的中止信号，不带超时，工作目录是输出目录', async () => {
    const { proc, calls, outputs } = fakeProcess('ok');
    const convert = register(proc, localDouble(undefined, undefined, outputs).local);
    expect(convert.background).toEqual({});
    expect(convert.sandboxed).toBe(true);
    const ac = new AbortController();
    const out = parse(
      await convert.handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's', signal: ac.signal })),
    );
    expect(out).toMatchObject({ success: true, path: '/real/w/a.pdf' });
    expect([...outputs]).toEqual([[out.path, textPdf(['sample'])]]);
    expect(calls).toEqual([
      {
        cmd: 'soffice',
        args: [PROFILE, '--headless', '--convert-to', 'pdf', '--outdir', STAGING, '/real/w/a.docx'],
        opts: { cwd: '/real/w', env: { ZZ_ENV: '1' }, signal: ac.signal },
      },
    ]);
  });

  it('沙箱档、沙箱能用：经沙箱起，命令带上凭据；出沙箱的申请随判定一起交', async () => {
    const { local, requests, credential, outputs } = localDouble({ allowed: true }, 'sandbox');
    const spawned: SandboxCommand[] = [];
    const sandbox = {
      status: { available: true },
      async spawn(command: SandboxCommand) {
        spawned.push(command);
        outputs.set(join(outputDir(command.args), 'a.pdf'), textPdf(['sandbox']));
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
        { effect: 'write', path: '/w/a.pdf' },
      ],
    ]);
    expect(calls).toEqual([]);
    expect(spawned).toEqual([
      {
        cmd: 'soffice',
        args: [PROFILE, '--headless', '--convert-to', 'pdf', '--outdir', STAGING, '/real/w/a.docx'],
        cwd: '/real/w',
        credential,
        signal: undefined,
      },
    ]);
  });

  it.each([
    'unreadable',
    'empty',
  ] as const)('源文件无法读取或产物为空且进程以零退出时，同名 PDF 保持原样，转换报错 %s', async mode => {
    const { proc, outputs } = fakeProcess(mode);
    const existing = textPdf(['existing']);
    outputs.set('/real/w/a.pdf', existing);
    await expect(
      register(proc, localDouble(undefined, undefined, outputs).local).handler(
        { inputPath: 'a.docx' },
        toolContext({ sessionId: 's' }),
      ),
    ).rejects.toThrow(/PDF 转换失败/);
    expect([...outputs]).toEqual([['/real/w/a.pdf', existing]]);
  });

  it('读取临时产物期间中止，目标文件不写入，临时文件清理', async () => {
    const stop = new AbortController();
    const { proc, outputs } = fakeProcess('ok');
    const { local, files } = localDouble(undefined, undefined, outputs);
    const read = files.readFile;
    files.readFile = async path => {
      const result = await read(path);
      stop.abort();
      return result;
    };
    await expect(
      register(proc, local).handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's', signal: stop.signal })),
    ).rejects.toThrow('中止');
    expect(outputs.size).toBe(0);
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
    ).rejects.toThrow(/PDF 转换失败.*退出码 1：zz-坏了$/);
    await expect(
      register(fakeProcess('missing').proc).handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's' })),
    ).rejects.toThrow(/PDF 转换失败.*ENOENT/);
    await expect(register().handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's' }))).rejects.toThrow(
      '没有进程服务，转换不了 PDF，请启用 @aalis/plugin-process-local',
    );
  });

  it('非零退出、错误输出为空时报标准输出', async () => {
    await expect(
      register(fakeProcess('quiet').proc).handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's' })),
    ).rejects.toThrow(/PDF 转换失败.*退出码 1：zz-标准输出里的原因$/);
  });

  it('删临时目录失败只告警，不改结果：PDF 已写好的照回成功，转换失败的照回原因', async () => {
    const logger = silentLogger();
    const warn = vi.spyOn(logger, 'warn');
    const ok = fakeProcess('ok');
    const { local, files } = localDouble(undefined, undefined, ok.outputs);
    files.delete = async () => {
      throw new Error('zz-删不掉');
    };
    const ctx = toolContext({ sessionId: 's' });
    expect(
      parse(await register(ok.proc, local, NO_SANDBOX, logger).handler({ inputPath: 'a.docx' }, ctx)),
    ).toMatchObject({
      success: true,
      path: '/real/w/a.pdf',
    });
    await expect(
      register(fakeProcess('fail').proc, local, NO_SANDBOX, logger).handler({ inputPath: 'a.docx' }, ctx),
    ).rejects.toThrow(/PDF 转换失败.*zz-坏了/);
    expect(warn).toHaveBeenCalledTimes(2);
    for (const [message] of warn.mock.calls) expect(String(message)).toMatch(/\/real\/t\/pdf-[^/]+.*zz-删不掉/);
  });

  it('命令、读输入、写目录和文件一起交判定，相对路径接在当前目录后，输出目录缺省与输入同目录', async () => {
    const { proc, calls, outputs } = fakeProcess('ok');
    const { local, requests } = localDouble(undefined, undefined, outputs);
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
        { effect: 'write', path: '/w/sub/a.pdf' },
      ],
      [
        { effect: 'exec', host: true },
        { effect: 'read', path: '/abs/b.pptx' },
        { effect: 'write', path: '/w/out' },
        { effect: 'write', path: '/w/out/b.pdf' },
      ],
    ]);
    expect(outputDir(calls[0].args)).not.toBe(outputDir(calls[1].args));
    expect(calls.map(c => c.args.slice(-2))).toEqual([
      [STAGING, '/real/w/sub/a.docx'],
      [STAGING, '/real/abs/b.pptx'],
    ]);
  });

  it('输入是链接时读取真实文件对应的产物，只写入申请许可时列出的目标', async () => {
    const { proc, outputs } = fakeProcess('ok');
    const { local, files, requests } = localDouble(undefined, undefined, outputs);
    files.stat = async () => ({ path: '/real/w/source.docx', isDirectory: false });
    await register(proc, local).handler({ inputPath: 'link.docx' }, toolContext({ sessionId: 's' }));
    expect([...outputs]).toEqual([['/real/w/link.pdf', textPdf(['sample'])]]);
    expect(requests[0]).toContainEqual({ effect: 'write', path: '/w/link.pdf' });
  });

  it('要写的 PDF 现在是链接的：不交判定就报，不转换', async () => {
    const { proc, calls } = fakeProcess('ok');
    const { local, files, requests } = localDouble();
    files.lstat = async path => (path === '/w/a.pdf' ? { link: '/别处/a.pdf' } : {});
    const convert = register(proc, local);
    await expect(convert.handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's' }))).rejects.toThrow(
      '不允许写入符号链接',
    );
    expect([requests, calls]).toEqual([[], []]);
  });

  it.each([
    '指到目录的链接',
    '指到读不得的目录的链接',
    '读不得',
  ])('输出目录是%s：照常；要写的 PDF 自己读不得的，看不到是不是链接，按它本身交判定', async out => {
    const { proc, outputs } = fakeProcess('ok');
    const { local, files, requests, credential } = localDouble(undefined, undefined, outputs);
    files.lstat = async path => (path === '/w/out' ? { link: '/别处' } : {});
    files.stat = async path => ({ path: `/real${path}`, isDirectory: path === '/w/out' && !out.includes('读不得') });
    credential.permitted = async (_, path, whole) =>
      path === '/w/out' && out.includes('链接') && (whole || !out.includes('读不得')) ? path : undefined;
    await register(proc, local).handler({ inputPath: 'a.docx', outputDir: 'out' }, toolContext({ sessionId: 's' }));
    expect(requests).toEqual([
      [
        { effect: 'exec', host: true },
        { effect: 'read', path: '/w/a.docx' },
        { effect: 'write', path: '/w/out' },
        { effect: 'write', path: '/w/out/a.pdf', whole: true },
      ],
    ]);
  });

  it('判定不许：抛回给模型的话，不转换', async () => {
    const { proc, calls } = fakeProcess('ok');
    const convert = register(proc, localDouble({ allowed: false, message: 'zz-不许' }).local);
    await expect(convert.handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's' }))).rejects.toThrow('zz-不许');
    expect(calls).toEqual([]);
  });
});
