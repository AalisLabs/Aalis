import { describe, expect, it } from 'vitest';
import { ClientArgsError, parseClientArgs } from '../../packages/cli/src/args.js';
import { helpText } from '../../packages/cli/src/help.js';

// ════════════════════════════════════════════════════════════
// 终端客户端自己的参数与帮助：参数只认选实例的两个（--data、--profile）与帮助，`--` 跳过，别的一律报错；
// 帮助里的命令名、环境变量名与显示名都取自传进来的应用名，不写死。
// ════════════════════════════════════════════════════════════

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

  it('列出认的参数，写明缺省的数据目录', () => {
    const text = helpText({ name: 'aalis', displayName: 'Aalis' });
    for (const option of ['--data <dir>', '--profile <name>', '-h, --help']) expect(text).toContain(option);
    expect(text).toContain('data/');
    expect(text).toContain('data-<name>/');
  });
});
