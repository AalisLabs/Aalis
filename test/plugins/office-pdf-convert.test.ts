import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ExecResult, ProcessService, SpawnOptions } from '../../packages/api-process/src/index.js';
import type { ReachRequest } from '../../packages/api-reach/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerPdfTools } from '../../packages/plugin-office/src/tools/pdf.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { toolContext } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// pdf_convert（文档转 PDF）声明可转后台：LibreOffice 的转换只认执行器给这次调用的中止信号，不另设超时；
// 中止时停住、回「已中止」；失败一律以 error 报出，后台任务据此记为失败。读输入、写输出目录一起交触及的判定，相对路径接在
// 当前目录后，交给进程的是本机文件视图给的真实路径。进程服务与触及、存储都是替身，不启动 LibreOffice。
// ════════════════════════════════════════════════════════════

/**
 * 触及与存储的替身（当前目录 /w）：记下每次交来的判定目标，verdict 决定准不准；视图的 stat、mkdir 交回的「真实路径」在给的
 * 路径前加 /real，看得出交给进程的是不是它们
 */
function localDouble(verdict: { allowed: true } | { allowed: false; message: string } = { allowed: true }) {
  const requests: ReachRequest[][] = [];
  const credential = {
    cwd: '/w',
    at: (input: string) => resolve('/w', input),
    require: async (each: readonly ReachRequest[]) => {
      requests.push([...each]);
      return verdict;
    },
  };
  const files = {
    stat: async (path: string) => ({ path: `/real${path}`, isDirectory: false }),
    mkdir: async (path: string) => `/real${path}`,
  };
  return { local: { reach: { forCall: async () => credential }, storage: { local: () => files } } as never, requests };
}

/** 替身进程服务：记下 execFile 的选项；hang 时一直不结束，中止后按中止契约以终止信号拒绝 */
function fakeProcess(mode: 'ok' | 'hang' | 'fail') {
  const calls: Array<{ cmd: string; args: readonly string[]; opts?: SpawnOptions }> = [];
  const proc = {
    execFile: (cmd: string, args: readonly string[], opts?: SpawnOptions) => {
      calls.push({ cmd, args, opts });
      if (mode === 'ok') return Promise.resolve({ code: 0, signal: null, stdout: '', stderr: '' } as ExecResult);
      if (mode === 'fail') return Promise.reject(new Error('soffice: command not found'));
      return new Promise<ExecResult>((_, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          const result: ExecResult = { code: null, signal: 'SIGTERM', stdout: '', stderr: '' };
          reject(Object.assign(new Error('execFile 退出码 null (signal SIGTERM)'), { result }));
        });
      });
    },
  } as unknown as ProcessService;
  return { proc, calls };
}

function register(proc?: ProcessService, local = localDouble().local) {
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
  );
  if (!convert) throw new Error('pdf_convert 没有登记');
  return convert;
}

const parse = (out: Awaited<ReturnType<RegisteredTool['handler']>>) =>
  JSON.parse(typeof out === 'string' ? out : out.content) as Record<string, unknown>;

describe('pdf_convert 可转后台', () => {
  it('声明可转后台（让出时限用执行器的默认）；交给 execFile 的是调用的中止信号，不带超时', async () => {
    const { proc, calls } = fakeProcess('ok');
    const convert = register(proc);
    expect(convert.background).toEqual({});
    const ac = new AbortController();
    const out = parse(
      await convert.handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's', signal: ac.signal })),
    );
    expect(out).toMatchObject({ success: true, path: '/real/w/a.pdf' });
    expect(calls.map(c => c.opts)).toEqual([{ signal: ac.signal }]);
  });

  it('转换中中止：停住，回「PDF 转换已中止」', async () => {
    const { proc, calls } = fakeProcess('hang');
    const ac = new AbortController();
    const pending = register(proc).handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's', signal: ac.signal }));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    ac.abort();
    await expect(pending).rejects.toThrow('PDF 转换已中止');
  });

  it('失败以错误报出：转换失败、没有进程服务', async () => {
    await expect(
      register(fakeProcess('fail').proc).handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's' })),
    ).rejects.toThrow('PDF 转换失败');
    await expect(register().handler({ inputPath: 'a.docx' }, toolContext({ sessionId: 's' }))).rejects.toThrow(
      'process 服务',
    );
  });

  it('读输入、写输出目录一起交判定：相对路径接在当前目录后，输出目录缺省与输入同目录；交给进程的是视图给的路径', async () => {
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
        { effect: 'read', path: '/w/sub/a.docx' },
        { effect: 'write', path: '/w/sub' },
      ],
      [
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
