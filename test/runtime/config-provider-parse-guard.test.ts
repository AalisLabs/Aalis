import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigSaveRefusedError } from '../../packages/core/src/index.js';
import { createFsYamlConfigProvider } from '../../packages/runtime/src/providers.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { NO_NOTES } from '../fixtures/app.js';
import { atomicWrite, quiet, settle, waitFor } from '../helpers/fs-watch.js';

const hub = new LogHub();
const configLogger = new DefaultLogger('aalis:config', 'info', hub);

// ════════════════════════════════════════════════════════════
// FsYamlConfigProvider 解析守卫 —— 坏配置必须有信号，好配置不受影响。
//
// 读盘与解析分开处理：重复键这类语法错误不能当成读不到，安静地沿用旧配置。
// 契约：读不到安静返回；解析失败告警且不投递；空/非映射同一道闸拒收；
// yaml-file.ts 里的 raw 只在解析成功后推进（同一份坏内容每次保存都重新告警）。
// ════════════════════════════════════════════════════════════

describe('FsYamlConfigProvider 解析守卫', () => {
  let dir: string;
  let file: string;
  let warns: string[];
  let offHub: () => void;
  let unwatch: (() => void) | null = null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aalis-parse-guard-'));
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

  it('语法错误：告警点名且不投递，进程继续用旧配置；改对后恢复投递', async () => {
    writeFileSync(file, 'logLevel: info\nplugins: {}\n', 'utf-8');
    const { provider } = createFsYamlConfigProvider(file, configLogger);
    const received: unknown[] = [];
    unwatch = provider.watch?.(cfg => received.push(cfg)) ?? null;
    await settle();

    atomicWrite(file, 'logLevel: info\n\tplugins: {}\n'); // tab 缩进
    expect(await waitFor(() => warns.some(w => w.includes('解析失败')))).toBe(true);
    await quiet();
    expect(received).toHaveLength(0);

    atomicWrite(file, 'mark: Fixed\nlogLevel: info\nplugins: {}\n');
    expect(await waitFor(() => received.length === 1)).toBe(true);
    expect((received[0] as { mark: string }).mark).toBe('Fixed');
  });

  it('同一份坏内容保存两次告警两次（raw 只在解析成功后推进）', async () => {
    writeFileSync(file, 'logLevel: info\nplugins: {}\n', 'utf-8');
    const { provider } = createFsYamlConfigProvider(file, configLogger);
    unwatch = provider.watch?.(() => {}) ?? null;
    await settle();

    const bad = 'logLevel: info\n\tplugins: {}\n';
    atomicWrite(file, bad);
    expect(await waitFor(() => warns.length === 1)).toBe(true);
    atomicWrite(file, bad); // 编辑器自动保存同样的坏内容
    expect(await waitFor(() => warns.length === 2)).toBe(true);

    // 文件没再动：不接着告警。坏着的时候宿主的保存每次都被拒，头一次拒写再核对一遍，之后的不
    await quiet();
    expect(warns).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      expect(() => provider.assertSavable?.()).toThrow(ConfigSaveRefusedError);
      await quiet();
      expect(warns).toHaveLength(3);
    }
  });

  it('空文件与裸标量：同一道闸拒收，不按默认值 reload、不写回垃圾', async () => {
    writeFileSync(file, 'logLevel: info\nplugins: {}\n', 'utf-8');
    const { provider } = createFsYamlConfigProvider(file, configLogger);
    const received: unknown[] = [];
    unwatch = provider.watch?.(cfg => received.push(cfg)) ?? null;
    await settle();

    atomicWrite(file, '');
    expect(await waitFor(() => warns.some(w => w.includes('得到 empty')))).toBe(true);
    atomicWrite(file, 'foo\n');
    expect(await waitFor(() => warns.some(w => w.includes('得到 string')))).toBe(true);
    await quiet();
    expect(received).toHaveLength(0);
  });

  it('解析告警不携带相邻行源文（密钥不入日志），但保留行列号', async () => {
    writeFileSync(file, 'logLevel: info\napiKey: sk-LEAK-abc123\nplugins: {}\n', 'utf-8');
    const { provider } = createFsYamlConfigProvider(file, configLogger);
    unwatch = provider.watch?.(() => {}) ?? null;
    await settle();

    // 语法错误制造在密钥行的相邻行——yaml 完整报错会把邻近源码摘录进消息
    atomicWrite(file, 'logLevel: info\napiKey: sk-LEAK-abc123\n\tbad: 1\n');
    expect(await waitFor(() => warns.some(w => w.includes('解析失败')))).toBe(true);
    const msg = warns.find(w => w.includes('解析失败'));
    expect(msg).not.toContain('sk-LEAK');
    expect(msg).toMatch(/第 \d+ 行/);
  });

  it('启动语法错误响亮拒启，且抛错消息同样不携带相邻行源文', () => {
    writeFileSync(file, 'apiKey: sk-LEAK-abc123\n\tbad: 1\n', 'utf-8');
    let thrown: Error | undefined;
    try {
      createFsYamlConfigProvider(file, configLogger);
    } catch (e) {
      thrown = e as Error;
    }
    expect(thrown?.message).toContain('Could not parse');
    expect(thrown?.message).not.toContain('sk-LEAK');
  });

  it('报错首行本身带原文的写法（yaml 的「Not a YAML token: …」）：只给错误码与行列，启动与监听都不带值', async () => {
    writeFileSync(file, 'apiKey: >- sk-LEAK-abc123\n', 'utf-8');
    let thrown: Error | undefined;
    try {
      createFsYamlConfigProvider(file, configLogger);
    } catch (e) {
      thrown = e as Error;
    }
    expect(thrown?.message).toMatch(/: UNEXPECTED_TOKEN \(line 1, column \d+\)$/);
    expect(thrown?.message).not.toContain('sk-LEAK');

    writeFileSync(file, 'logLevel: info\nplugins: {}\n', 'utf-8');
    const { provider } = createFsYamlConfigProvider(file, configLogger);
    unwatch = provider.watch?.(() => {}) ?? null;
    await settle();
    atomicWrite(file, 'logLevel: info\napiKey: >- sk-LEAK-abc123\n');
    expect(await waitFor(() => warns.some(w => w.includes('解析失败')))).toBe(true);
    expect(warns.find(w => w.includes('解析失败'))).not.toContain('sk-LEAK');
  });

  it('值是认不出的标签（没加引号、以 ! 开头，yaml 会丢掉标签、读成空串）：启动拒启，运行中不投递，之后的保存拒写、盘上原文还在；报错只给错误码与行列', async () => {
    writeFileSync(file, 'token: !tok-LEAK-000\nplugins: {}\n', 'utf-8');
    let thrown: Error | undefined;
    try {
      createFsYamlConfigProvider(file, configLogger);
    } catch (e) {
      thrown = e as Error;
    }
    expect(thrown?.message).toMatch(/: TAG_RESOLVE_FAILED \(line 1, column \d+\)$/);
    expect(thrown?.message).not.toContain('LEAK');

    writeFileSync(file, 'logLevel: info\nplugins: {}\n', 'utf-8');
    const { provider } = createFsYamlConfigProvider(file, configLogger);
    const received: unknown[] = [];
    unwatch = provider.watch?.(cfg => received.push(cfg)) ?? null;
    await settle();
    const edited = 'logLevel: info\ntoken: !tok-LEAK-000\nplugins: {}\n';
    atomicWrite(file, edited);
    expect(await waitFor(() => warns.some(w => w.includes('解析失败')))).toBe(true);
    expect(warns.find(w => w.includes('解析失败'))).toMatch(/TAG_RESOLVE_FAILED（第 2 行第 \d+ 列）$/);
    expect(warns.join('\n')).not.toContain('LEAK');
    await quiet();
    expect(received).toHaveLength(0);
    expect(() => provider.save?.({ logLevel: 'info', plugins: {} }, NO_NOTES)).toThrow();
    expect(readFileSync(file, 'utf-8')).toBe(edited);
  });

  it.each([
    ['1 与 "1"', '1', '"1"'],
    ['true 与 "true"', 'true', '"true"'],
  ])('同一个映射里同名的两个键，加不加引号都算（%s）：拒启，报错只给错误码与后一个键的行列', (_label, first, second) => {
    writeFileSync(file, `plugins:\n  p:\n    env:\n      ${first}: tok-LEAK-000\n      ${second}: other\n`, 'utf-8');
    let thrown: Error | undefined;
    try {
      createFsYamlConfigProvider(file, configLogger);
    } catch (e) {
      thrown = e as Error;
    }
    expect(thrown?.message).toMatch(/: DUPLICATE_KEY \(line 5, column 7\)$/);
    expect(thrown?.message).not.toContain('LEAK');
  });

  it.each([
    ['列表', '[tok-LEAK-000, b]'],
    ['映射', '{ tok-LEAK-000: b }'],
    ['别名', '*anchor '],
    ['带标签的标量', '!!int 1'],
  ])('以%s作键：拒启，报错只给错误码与键的行列', (_label, key) => {
    writeFileSync(file, `anchor: &anchor tok-LEAK-000\nplugins:\n  p:\n    env:\n      ${key}: first\n`, 'utf-8');
    let thrown: Error | undefined;
    try {
      createFsYamlConfigProvider(file, configLogger);
    } catch (e) {
      thrown = e as Error;
    }
    expect(thrown?.message).toMatch(/: NON_STRING_KEY \(line 5, column 7\)$/);
    expect(thrown?.message).not.toContain('LEAK');
  });

  it('看着像数字、布尔、空值的键照字面读，写回之后还是那个键：写法不同的不算同名', () => {
    const keys = ['4.10', '4.1', '007', '7', '0x10', '1e3', '12345678901234567890', 'true', '~', 'null'];
    writeFileSync(
      file,
      `plugins:\n  p:\n    prices:\n${keys.map((key, i) => `      ${key}: ${i}\n`).join('')}`,
      'utf-8',
    );
    const prices = Object.fromEntries(keys.map((key, i) => [key, i]));
    const { config, provider } = createFsYamlConfigProvider(file, configLogger);
    expect(config.plugins).toEqual({ p: { prices } });
    provider.save?.({ logLevel: 'info', plugins: { p: { prices } } }, NO_NOTES);
    expect(createFsYamlConfigProvider(file, configLogger).config.plugins).toEqual({ p: { prices } });
  });

  it('启动时裸标量：响亮拒启，不进 core 摊字符', () => {
    writeFileSync(file, 'foo\n', 'utf-8');
    expect(() => createFsYamlConfigProvider(file, configLogger)).toThrowError(/is not a mapping \(got string\)/);
  });

  it('启动时缺文件：warn 点名绝对路径，交回空的一份（不再无声）', () => {
    const { config } = createFsYamlConfigProvider(join(dir, 'nope.yaml'), configLogger);
    expect(config).toEqual({});
    expect(warns.some(w => w.includes('配置文件不存在') && w.includes('nope.yaml'))).toBe(true);
  });
});
