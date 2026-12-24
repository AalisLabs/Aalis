import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientArgsError, parseClientArgs } from '../../packages/cli/src/args.js';
import { helpText } from '../../packages/cli/src/help.js';
import { currentDir, runClient } from '../../packages/cli/src/index.js';

// ════════════════════════════════════════════════════════════
// 终端客户端自己的参数与帮助：参数只认选实例的两个（--data、--profile）与帮助，`--` 跳过，别的一律报错；
// 帮助里的命令名、环境变量名与显示名都取自传进来的应用名，不写死。入口（runClient）：`--help` 写到标准输出、退出码 0；参数有误写明
// 哪一个、退出码 2；标准输入或输出不是终端时写明要在终端里用、退出码 1。入口只静态加载参数与帮助，其余判完参数之后才加载。
// ════════════════════════════════════════════════════════════

afterEach(() => {
  vi.restoreAllMocks();
});

describe('终端客户端的参数', () => {
  it.each([
    [[], { help: false }],
    [['--data', '/x'], { data: '/x', help: false }],
    [['--data=/x'], { data: '/x', help: false }],
    [['--profile', 'dev'], { profile: 'dev', help: false }],
    [['--profile=dev'], { profile: 'dev', help: false }],
    [['-h'], { help: true }],
    [['--help'], { help: true }],
    [['--', '--data', '/x'], { data: '/x', help: false }],
  ])('%j', (argv, expected) => {
    expect(parseClientArgs(argv)).toEqual(expected);
  });

  it.each([
    [['--init'], 'Unknown argument --init'],
    [['--bogus=1'], 'Unknown argument --bogus'],
    [['chat'], 'Unknown argument chat'],
    [['--data'], '--data is missing a value'],
    [['--profile='], '--profile is missing a value'],
  ])('%j 报参数错误，写明是哪一个', (argv, message) => {
    expect(() => parseClientArgs(argv)).toThrow(ClientArgsError);
    expect(() => parseClientArgs(argv)).toThrow(message);
  });
});

describe('终端客户端的帮助', () => {
  it('命令名、环境变量名与显示名取自传进来的应用名', () => {
    const text = helpText({ name: 'demo', displayName: 'Demo' });
    expect(text).toContain('Usage: demo [--data <dir> | --profile <name>]');
    expect(text).toContain('DEMO_DATA');
    expect(text).toContain('DEMO_PROFILE');
    expect(text).toContain('Demo');
    expect(text).not.toMatch(/aalis/i);
  });

  it('列出认的参数，写明缺省的数据目录；写明终端里 help 指令列指令、Ctrl+G 看按键，终端自己的 /new 与 /resume 换会话，Ctrl+C 只退出终端；不写别的带前缀的指令', () => {
    const text = helpText({ name: 'aalis', displayName: 'Aalis' });
    for (const option of ['--data <dir>', '--profile <name>', '-h, --help']) expect(text).toContain(option);
    expect(text).toContain('data/');
    expect(text).toContain('data-<name>/');
    expect(text).toContain('the help command lists the commands of Aalis and Ctrl+G shows the keys');
    expect(text).toContain(
      '/new starts another session; /resume lists your sessions, and /resume <number or id> returns to one.',
    );
    expect(text).toContain('Ctrl+C leaves the terminal; Aalis keeps running.');
    // 实例的指令前缀可以配置
    expect(new Set(text.match(/(?<=\s)\/[a-z]+/g))).toEqual(new Set(['/new', '/resume']));
  });
});

describe('入口', () => {
  const APP = '/<部署目录>';

  it('--help：写到标准输出，退出码 0', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await runClient({ appDir: APP, argv: ['--help'], name: 'demo', displayName: 'Demo' })).toBe(0);
    expect(out.mock.calls).toEqual([[helpText({ name: 'demo', displayName: 'Demo' })]]);
  });

  it.each([
    ['认不出的参数', ['--bogus'], '[demo] Unknown argument --bogus'],
    [
      '--data 与 --profile 同时给（宿主的规则判的）',
      ['--data', '/x', '--profile', 'dev'],
      '[demo] Both --data and --profile are set',
    ],
  ])('%s：写明哪一个，退出码 2', async (_case, argv, message) => {
    const before = { in: process.stdin.isTTY, out: process.stdout.isTTY };
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await runClient({ appDir: APP, argv, name: 'demo' })).toBe(2);
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0][0])).toContain(message);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: before.in, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: before.out, configurable: true });
    }
  });

  it.each([
    ['标准输入', false, true],
    ['标准输出', true, false],
  ])('%s不是终端：写明要在终端里用，退出码 1', async (_case, input, output) => {
    const before = { in: process.stdin.isTTY, out: process.stdout.isTTY };
    Object.defineProperty(process.stdin, 'isTTY', { value: input, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: output, configurable: true });
    try {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await runClient({ appDir: APP, argv: [] })).toBe(1);
      expect(error.mock.calls).toEqual([
        ['[aalis] The terminal client needs an interactive terminal: stdin and stdout must both be a TTY.'],
      ]);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: before.in, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: before.out, configurable: true });
    }
  });

  it('入口只静态加载参数、帮助与宿主路径的契约，客户端本体判完参数之后才动态加载', () => {
    const dir = join(import.meta.dirname, '../../packages/cli/src');
    /** 这个文件静态加载的（类型导入除外）与动态加载的模块 */
    const importsOf = (file: string) => {
      const source = ts.createSourceFile(file, readFileSync(join(dir, file), 'utf-8'), ts.ScriptTarget.Latest);
      const statics: string[] = [];
      const dynamics: string[] = [];
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
          statics.push((node.moduleSpecifier as ts.StringLiteral).text);
        }
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          dynamics.push((node.arguments[0] as ts.StringLiteral).text);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      return { statics, dynamics };
    };
    expect(importsOf('index.ts')).toEqual({
      statics: ['@aalis/api-host-paths', './args.js', './help.js'],
      dynamics: ['./client.js'],
    });
    expect(importsOf('args.ts').statics).toEqual([]);
    expect(importsOf('help.ts').statics).toEqual(['@aalis/api-host-paths']);
  });

  it('当前目录：取得到时就是进程的当前目录，启动目录已被删除时取不到', () => {
    const start = process.cwd();
    const gone = mkdtempSync(join(tmpdir(), 'aalis-cli-gone-'));
    expect(currentDir()).toBe(start);
    try {
      process.chdir(gone);
      rmSync(gone, { recursive: true });
      expect(currentDir()).toBeUndefined();
    } finally {
      process.chdir(start);
    }
  });

  it('部署目录取不到（启动目录已被删除）时：--help 照常；没另给数据目录的写明要另给绝对路径，退出码 2；另给了的照常交给宿主的解析', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await runClient({ argv: ['--help'], name: 'demo' })).toBe(0);
    expect(out).toHaveBeenCalledTimes(1);
    const before = { in: process.stdin.isTTY, out: process.stdout.isTTY };
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await runClient({ argv: ['--profile', 'dev'], name: 'demo' })).toBe(2);
      expect(await runClient({ argv: ['--data', '/x', '--profile', 'dev'], name: 'demo' })).toBe(2);
      vi.stubEnv('DEMO_DATA', '/x');
      expect(await runClient({ argv: ['--profile', 'dev'], name: 'demo' })).toBe(2);
      expect(error.mock.calls).toEqual([
        [
          '[demo] The current directory no longer exists; give the data directory as an absolute path with --data or DEMO_DATA',
        ],
        ['[demo] Both --data and --profile are set; use only one of them'],
        ['[demo] Both DEMO_DATA and --profile are set; use only one of them'],
      ]);
    } finally {
      vi.unstubAllEnvs();
      Object.defineProperty(process.stdin, 'isTTY', { value: before.in, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: before.out, configurable: true });
    }
  });
});
