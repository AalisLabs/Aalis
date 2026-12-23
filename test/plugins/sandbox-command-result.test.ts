import { describe, expect, it } from 'vitest';
import { estimateTextTokens } from '../../packages/api-llm/src/index.js';
import type { ExecResult } from '../../packages/api-process/src/index.js';
import type { ReachCredential } from '../../packages/api-reach/src/index.js';
import { commandResult, prepareCommand } from '../../packages/api-sandbox/src/index.js';
import { toWellFormedText } from '../../packages/util-text-normalize/src/index.js';
import { handleOf } from '../fixtures/spawn-handle.js';

// ════════════════════════════════════════════════════════════
// 跑命令收结果的共用一步：放得下的原样给；放不下的，stdout 与 stderr 各给开头与末尾、写明中间省了多少字，结果始终是完整的
// JSON，留得下全文的写明怎么取。还没起就中止的写明没有执行。中止在跑的、被信号结束、起命令前抛出的写法由 exec 的用例守着
// ════════════════════════════════════════════════════════════

const exited = (result: Partial<ExecResult>) =>
  handleOf(async () => ({ code: 0, signal: null, stdout: '', stderr: '', ...result }));

const omitted = (chars: number) => `\n…[中间略去 ${chars} 字]…\n`;

describe('commandResult 放不下时给开头与末尾', () => {
  it('两路各自按字数算：超过上限的给头一半与末一半、写明省了多少字，恰好等于上限的原样', async () => {
    const reply = await commandResult(async () => exited({ stdout: '一二三四五六七八', stderr: 'abcdef' }), {
      maxOutputSize: 6,
    });
    expect(JSON.parse(reply)).toEqual({ exitCode: 0, stdout: `一二三${omitted(2)}六七八`, stderr: 'abcdef' });
  });

  it('不从代理对中间切开，省去的字数照实写', async () => {
    const reply = await commandResult(async () => exited({ stdout: `一二😀${'长'.repeat(10)}😀三四` }), {
      maxOutputSize: 6,
    });
    const { stdout } = JSON.parse(reply);
    expect(stdout).toBe(`一二${omitted(14)}三四`);
    expect(toWellFormedText(stdout)).toBe(stdout);
  });

  it('进程服务没收全的：照样留全文，写明这里的末尾不是真的末尾', async () => {
    const launch = async () => exited({ stdout: 'zz', truncated: true });
    const reply = await commandResult(launch, { maxOutputSize: 100, keep: async () => '全文这样取' });
    expect(JSON.parse(reply)).toEqual({
      exitCode: 0,
      hint: '全文这样取',
      truncated: '输出太长，没有收全，末尾不在这里',
      stdout: 'zz',
      stderr: '',
    });
  });

  it('没给全的照样写明是怎么停下的：中止的、被信号结束的', async () => {
    const stopped = async () => exited({ code: null, signal: 'SIGKILL', stdout: '一二三四五六七八' });
    const keep = async () => '全文这样取';
    const said = async (signal?: AbortSignal) =>
      JSON.parse(await commandResult(stopped, { maxOutputSize: 6, keep, signal }));
    expect(await said()).toMatchObject({ hint: '全文这样取', note: '被信号 SIGKILL 结束', exitCode: -1 });
    expect(await said(AbortSignal.abort())).toMatchObject({
      hint: '全文这样取',
      aborted: true,
      message: '命令已中止',
      exitCode: -1,
    });
  });

  it('放得进单条结果的上限时与不设上限逐字节相同，不留全文', async () => {
    let kept = 0;
    const launch = async () => exited({ code: 3, stdout: 'zz-out\n', stderr: 'zz-err\n' });
    const plain = await commandResult(launch, { maxOutputSize: 65_536 });
    expect(plain).toBe('{"exitCode":3,"stdout":"zz-out\\n","stderr":"zz-err\\n"}');
    const keep = async () => {
      kept++;
      return '取法';
    };
    const resultMaxTokens = estimateTextTokens(plain);
    expect(await commandResult(launch, { maxOutputSize: 65_536, resultMaxTokens, keep })).toBe(plain);
    expect(kept).toBe(0);
  });

  it('放不进单条结果的上限时：仍是完整的 JSON，不超过上限，有退出码、开头、末尾的报错与取全文的办法，办法排在正文前面', async () => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `第 ${i} 行 build output\n`);
    lines.push('error: 最后一行的报错\n');
    const launch = async () => exited({ code: 1, stdout: lines.join(''), stderr: '警告一句\n' });
    const reply = await commandResult(launch, {
      maxOutputSize: 65_536,
      resultMaxTokens: 2000,
      keep: async () => '全文这样取',
    });
    const tokens = estimateTextTokens(reply);
    expect(tokens).toBeLessThanOrEqual(2000);
    // 放得下的都给
    expect(tokens).toBeGreaterThan(1900);
    const parsed = JSON.parse(reply);
    expect(parsed).toMatchObject({ exitCode: 1, hint: '全文这样取', stderr: '警告一句\n' });
    expect(parsed.stdout.startsWith('第 0 行 build output\n')).toBe(true);
    expect(parsed.stdout.endsWith('error: 最后一行的报错\n')).toBe(true);
    expect(reply.indexOf('"hint"')).toBeLessThan(reply.indexOf('"stdout"'));
  });

  it.each([
    'stdout',
    'stderr',
  ])('只有 %s 超过字数上限、整份放得进单条结果的上限：照样留全文、写明怎么取', async stream => {
    const launch = async () => exited({ [stream]: 'zz'.repeat(10) });
    const reply = await commandResult(launch, { maxOutputSize: 10, resultMaxTokens: 1000, keep: async () => '取法' });
    expect(JSON.parse(reply)).toMatchObject({ hint: '取法', [stream]: `zzzzz${omitted(10)}zzzzz` });
  });

  it('两路都长时各给同样多的字；全文没留下的不说取得到', async () => {
    const launch = async () => exited({ stdout: 'a'.repeat(50_000), stderr: 'b'.repeat(50_000) });
    const reply = await commandResult(launch, {
      maxOutputSize: 65_536,
      resultMaxTokens: 1000,
      keep: async () => undefined,
    });
    expect(estimateTextTokens(reply)).toBeLessThanOrEqual(1000);
    const parsed = JSON.parse(reply);
    expect(Object.keys(parsed)).toEqual(['exitCode', 'stdout', 'stderr']);
    expect(parsed.stdout.length).toBe(parsed.stderr.length);
    expect(parsed.stdout.length).toBeGreaterThan(1500);
  });

  it('没联网、又到了时长上限停下的命令：两句说明写在标准错误的末尾，不写进输出口', async () => {
    const stdout = 'x'.repeat(100);
    const credential = {
      exec: 'sandbox',
      networkUnavailable: '<没有代理的原因>',
      limits: { seconds: 0, cpuSeconds: 1, bytes: 1024 },
      require: async () => ({ allowed: true }),
      permitted: async (_effect: string, path: string) => path,
      processEnv: async () => ({}),
    } as unknown as ReachCredential;
    let written = '';
    const output = (text: string) => {
      written += text;
    };
    const timed = async (stderr: string) => {
      const reply = await commandResult(
        async () => {
          const start = await prepareCommand(
            {
              proc: {} as never,
              sandbox: {
                present: true,
                use: {
                  status: { available: true },
                  spawn: async ({ signal }: { signal?: AbortSignal }) =>
                    handleOf(async () => {
                      await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
                      return { code: 0, signal: null, stdout, stderr };
                    }),
                },
              } as never,
            },
            { credential },
          );
          return start({ cmd: 'zz', args: [], cwd: '/' });
        },
        { maxOutputSize: 120, output },
      );
      return JSON.parse(reply).stderr;
    };
    const notes = '\n[这条命令没联网：<没有代理的原因>]\n[超过单条命令的时长上限 0 秒，已停下]';
    expect(await timed('zz-少')).toBe(`zz-少${notes}`);
    // 输出口只有命令自己写的
    expect(written).toBe(`${stdout}zz-少`);
    // 错误输出自己也放不下的，说明只在末尾有
    const long = 'z'.repeat(200);
    expect(await timed(long)).toBe(
      `${long.slice(0, 60)}${omitted(200 + notes.length - 120)}${(long + notes).slice(-60)}`,
    );
  });
});

describe('commandResult 没有执行的：只有 error，没有退出码', () => {
  const failed = async (error: (signal: AbortSignal) => unknown) => {
    const ac = new AbortController();
    ac.abort();
    const launch = () => Promise.reject(error(ac.signal));
    return JSON.parse(await commandResult(launch, { signal: ac.signal, maxOutputSize: 6 }));
  };

  it('判定不准、起进程失败', async () => {
    const launch = () => Promise.reject(new Error('没有批准'));
    expect(JSON.parse(await commandResult(launch, { maxOutputSize: 6 }))).toEqual({ error: '没有批准' });
  });

  it('等判定时中止：照判定回的原因写，工具撤回登记与回合停下分得开', async () => {
    const reason = '工具 zz 已撤回登记（所属插件停用或重载），未执行';
    expect(await failed(() => new Error(reason))).toEqual({ error: reason });
  });

  it('起进程时中止：抛出的是信号的原因，写明没有执行', async () => {
    expect(await failed(signal => signal.reason)).toEqual({ error: '命令已中止，未执行' });
  });
});
