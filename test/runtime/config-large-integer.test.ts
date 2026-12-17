import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createConfigStore } from '../../packages/core/src/config-store.js';
import { ConfigSaveRefusedError } from '../../packages/core/src/index.js';
import { createFsSecretsProvider, createFsYamlConfigProvider } from '../../packages/runtime/src/providers.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { NO_NOTES } from '../fixtures/app.js';
import { atomicWrite, quiet, settle, waitFor } from '../helpers/fs-watch.js';

// ════════════════════════════════════════════════════════════
// 写成整数、超出能精确表示范围的数（如没加引号的 19 位频道 id）：读入时会被舍入成最接近的双精度数，之后整份落盘就把
// 舍入后的数写回文件。读入时当写坏处理，与语法错误同一条路：启动时拒启，运行中的热重载告警并搁置这次变更。报错点名
// 键路径与行列、写明加引号写成字符串，不带这个值（密钥文件同样走这里）。能精确表示的大整数与写成浮点的数照常读入。
// ════════════════════════════════════════════════════════════

const hub = new LogHub();
const configLogger = new DefaultLogger('aalis:config', 'info', hub);

let dir: string;
let file: string;
let warns: string[];
let offHub: () => void;
let unwatch: (() => void) | null = null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aalis-large-int-'));
  file = join(dir, 'aalis.config.yaml');
  warns = [];
  offHub = hub.onEntry(e => {
    if (e.level === 'warn' && e.scope === 'aalis:config') warns.push(e.message);
  });
});

afterEach(() => {
  unwatch?.();
  unwatch = null;
  offHub();
  rmSync(dir, { recursive: true, force: true });
});

/** 打开时抛出的错误消息 */
function openError(open: () => unknown): string {
  try {
    open();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('应当拒收');
}

/** 消息里不带这个值：原文与舍入后的数都不出现 */
const NO_VALUE = /12345678901234567|9007199254740993|9007199254740992/;

describe('启动时拒收', () => {
  it.each([
    ['映射里的值', '    channelId: 1234567890123456789\n', 'plugins.p.channelId', 'line 4, column 16'],
    ['列表里的项', '    ids: [1, 9007199254740993]\n', 'plugins.p.ids[1]', 'line 4, column 14'],
    [
      '映射的键：点名它所在的映射',
      '    channels:\n      1234567890123456789: true\n',
      'plugins.p.channels',
      'line 5, column 7',
    ],
  ])('主配置里%s：拒启，消息点名键路径与行列、写明加引号，不带值，文件不动', (_label, tail, path, at) => {
    const text = `logLevel: info\nplugins:\n  p:\n${tail}`;
    writeFileSync(file, text);
    const message = openError(() => createFsYamlConfigProvider(file, configLogger));
    expect(message).toContain('Could not parse the config file');
    expect(message).toContain(`The integer at ${path} cannot be represented exactly; quote it`);
    expect(message).toContain(`(${at})`);
    expect(message).not.toMatch(NO_VALUE);
    expect(readFileSync(file, 'utf-8')).toBe(text);
  });

  it('密钥文件里没加引号的纯数字密钥：同样拒启，消息点名键与行列，不带值', () => {
    const secrets = join(dir, 'secrets.yaml');
    writeFileSync(secrets, 'p.token: 1234567890123456789\n');
    const message = openError(() => createFsSecretsProvider(secrets, configLogger));
    expect(message).toContain('Could not parse the secrets file');
    expect(message).toContain('The integer at p.token cannot be represented exactly');
    expect(message).toContain('(line 1, column 10)');
    expect(message).not.toMatch(NO_VALUE);
  });
});

it('热重载时写进这样的数：告警点名键路径与行列、不带值，不换文档，文件原样留着，保存被拒', async () => {
  writeFileSync(file, 'logLevel: info\nplugins: {}\n');
  const { provider } = createFsYamlConfigProvider(file, configLogger);
  const seen: unknown[] = [];
  unwatch = provider.watch?.(next => void seen.push(next)) ?? null;
  await settle();

  const edited = 'logLevel: info\nplugins:\n  p:\n    channelId: 1234567890123456789\n';
  atomicWrite(file, edited);
  expect(await waitFor(() => warns.some(w => w.includes('解析失败')))).toBe(true);
  const warn = warns.find(w => w.includes('解析失败'));
  expect(warn).toContain('plugins.p.channelId 处的整数超出能精确表示的范围，要原样保留请加引号写成字符串');
  expect(warn).toContain('第 4 行第 16 列');
  expect(warn).not.toMatch(NO_VALUE);
  await quiet();
  expect(seen).toEqual([]);
  expect(() => provider.save?.({ logLevel: 'info', plugins: {} }, NO_NOTES)).toThrow(ConfigSaveRefusedError);
  expect(readFileSync(file, 'utf-8')).toBe(edited);
});

it('能精确表示的大整数、写成浮点的大数照常读入；YAML 1.1 里 0 开头的八进制按 YAML 读，不当成舍入', () => {
  writeFileSync(
    file,
    'logLevel: info\nplugins:\n  p:\n    exact: 10000000000000000000\n    min: -9007199254740991\n    float: 1.5e20\n    hex: 0x1F\n',
  );
  expect(createFsYamlConfigProvider(file, configLogger).config.plugins?.p).toEqual({
    exact: 1e19,
    min: -9007199254740991,
    float: 1.5e20,
    hex: 31,
  });
  writeFileSync(file, '%YAML 1.1\n---\nlogLevel: info\nplugins:\n  p:\n    mode: 0755\n');
  expect(createFsYamlConfigProvider(file, configLogger).config.plugins?.p).toEqual({ mode: 0o755 });
});

it('整数按 YAML 的规则读了再判：1.1 里带下划线分组的超出范围照样拒启，0 开头的八进制大数能精确表示的照常读入', () => {
  const head = '%YAML 1.1\n---\nlogLevel: info\nplugins:\n  p:\n';
  writeFileSync(file, `${head}    channelId: 1_234_567_890_123_456_789\n`);
  const message = openError(() => createFsYamlConfigProvider(file, configLogger));
  expect(message).toContain('The integer at plugins.p.channelId cannot be represented exactly; quote it');
  expect(message).toContain('(line 6, column 16)');
  expect(message).not.toMatch(/1_234|1234567890123456/);
  // 2 的 63 次方写成八进制
  writeFileSync(file, `${head}    big: 01000000000000000000000\n`);
  expect(createFsYamlConfigProvider(file, configLogger).config.plugins?.p).toEqual({ big: 2 ** 63 });
});

describe('宿主写出超出安全整数范围的数：逐位写全，写出的文件照常读回', () => {
  // 外来的 JSON 里写成数字的 19 位以上的 id：解析出来已是最接近的双精度数
  const BIG = JSON.parse('12345678901234567890') as number;

  it('主配置：映射里的值、列表里的项、负数都写成精确的十进制，读回是同一个数', async () => {
    writeFileSync(file, 'logLevel: info\nplugins: {}\n');
    const { provider } = createFsYamlConfigProvider(file, configLogger);
    const p = { groupId: BIG, ids: [1, BIG], low: -BIG, safe: 9007199254740991, ratio: 1.5 };
    await provider.save?.({ logLevel: 'info', plugins: { p }, disabledPlugins: [] }, NO_NOTES);
    const text = readFileSync(file, 'utf-8');
    expect(text).toContain('groupId: 12345678901234567168\n');
    expect(text).toContain('low: -12345678901234567168\n');
    expect(text).toContain('safe: 9007199254740991\n');
    expect(createFsYamlConfigProvider(file, configLogger).config.plugins?.p).toEqual(p);
  });

  it('密钥文件：同样写全，读回是同一个数', async () => {
    const secrets = join(dir, 'secrets.yaml');
    writeFileSync(secrets, '');
    await createFsSecretsProvider(secrets, configLogger).provider.save?.({ 'p.pin': BIG, 'p.list': [BIG] });
    expect(readFileSync(secrets, 'utf-8')).toContain('p.pin: 12345678901234567168\n');
    expect(createFsSecretsProvider(secrets, configLogger).values).toEqual({ 'p.pin': BIG, 'p.list': [BIG] });
  });
});

it('大到读成 Infinity 的整数不是整数，不在这里点名：由文档的纯数据检查拒收并点名位置', () => {
  writeFileSync(file, `logLevel: info\nplugins:\n  p:\n    huge: ${'9'.repeat(400)}\n`);
  const { config, provider } = createFsYamlConfigProvider(file, configLogger);
  expect(() => createConfigStore(config, provider)).toThrow(
    'The config value at "plugins.p.huge" is not plain data: Infinity',
  );
});
