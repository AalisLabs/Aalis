import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createConfigStore } from '../../packages/core/src/config-store.js';
import { createFsSecretsProvider, createFsYamlConfigProvider } from '../../packages/runtime/src/providers.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { NO_NOTES } from '../fixtures/app.js';
import { quiet, settle, waitFor } from '../helpers/fs-watch.js';

const hub = new LogHub();
const secretsLogger = new DefaultLogger('aalis:secrets', 'info', hub);

// ════════════════════════════════════════════════════════════
// @aalis/runtime — secrets.yaml
//
// 与配置文件共用读写与监听（写前比对、原子写、监听外部修改、按内容去重），不同的几处见 createFsSecretsProvider 的说明。
// 解析出错只记错误码与行列，不记 yaml 的报错原文。
// ════════════════════════════════════════════════════════════

let dir: string;
let file: string;
let warns: string[];
let detach: () => void;
let unwatch: (() => void) | null = null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aalis-secrets-'));
  file = join(dir, 'secrets.yaml');
  warns = [];
  detach = hub.onEntry(entry => {
    if (entry.level === 'warn' && entry.scope === 'aalis:secrets') warns.push(entry.message);
  });
});

afterEach(() => {
  unwatch?.();
  unwatch = null;
  detach();
  rmSync(dir, { recursive: true, force: true });
});

describe('createFsSecretsProvider', () => {
  it('交回给人看的称呼：文件名', () => {
    expect(createFsSecretsProvider(file, secretsLogger).label).toBe('secrets.yaml');
    expect(createFsSecretsProvider(join(dir, 'vault.yaml'), secretsLogger).label).toBe('vault.yaml');
  });

  it('运行中改了内容：照新内容投递；改成空文件或只剩注释：按空的密钥文件投递，之后照常写回，不拒写', async () => {
    writeFileSync(file, 'k: v\n');
    const { provider } = createFsSecretsProvider(file, secretsLogger);
    const seen: unknown[] = [];
    unwatch = provider.watch?.(next => seen.push(next)) ?? null;
    await settle();
    writeFileSync(file, 'k: w\n');
    expect(await waitFor(() => seen.length > 0)).toBe(true);
    expect(seen.splice(0)).toEqual([{ k: 'w' }]);
    const tmp = `${file}.edit`;
    writeFileSync(tmp, '# 全部注释掉了\n');
    renameSync(tmp, file);
    expect(await waitFor(() => seen.length > 0)).toBe(true);
    expect(seen).toEqual([{}]);
    expect(() => provider.save?.({ k: 'new' })).not.toThrow();
  });

  it('运行中删掉文件：不投递，之后的写入照常建出文件、不拒写', async () => {
    writeFileSync(file, 'k: v\n');
    const { provider } = createFsSecretsProvider(file, secretsLogger);
    const seen: unknown[] = [];
    unwatch = provider.watch?.(next => seen.push(next)) ?? null;
    await settle();
    rmSync(file);
    await quiet();
    expect(seen).toEqual([]);
    provider.save?.({ k: 'v', k2: 'new' });
    expect(readFileSync(file, 'utf-8')).toBe('k: v\nk2: new\n');
  });

  it('值是认不出的标签（`k: !xxx`，yaml 会丢掉标签、读成空串）：不收这份文件，报错只给错误码与行列，不经 process.emitWarning 把原文打到 stderr', () => {
    const emitted: unknown[] = [];
    const original = process.emitWarning;
    process.emitWarning = ((warning: unknown) => void emitted.push(warning)) as typeof process.emitWarning;
    let thrown: Error | undefined;
    try {
      writeFileSync(file, 'k: !sk-LEAK-PLACEHOLDER\n');
      createFsSecretsProvider(file, secretsLogger);
    } catch (e) {
      thrown = e as Error;
    } finally {
      process.emitWarning = original;
    }
    expect(emitted).toEqual([]);
    expect(thrown?.message).toMatch(/: TAG_RESOLVE_FAILED \(line 1, column \d+\)$/);
    expect(thrown?.message).not.toContain('LEAK');
    expect(warns).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('k: !sk-LEAK-PLACEHOLDER\n');
  });

  it('不改变读到的值的 YAML 警告（不认识的指令）只记错误码与行列，照常读入，不经 process.emitWarning 把原文打到 stderr', () => {
    const emitted: unknown[] = [];
    const original = process.emitWarning;
    process.emitWarning = ((warning: unknown) => void emitted.push(warning)) as typeof process.emitWarning;
    try {
      writeFileSync(file, '%sk-LEAK-PLACEHOLDER x\n---\nk: v\n');
      const { values } = createFsSecretsProvider(file, secretsLogger);
      expect(values).toEqual({ k: 'v' });
    } finally {
      process.emitWarning = original;
    }
    expect(emitted).toEqual([]);
    expect(warns).toEqual(['密钥文件有可疑写法：BAD_DIRECTIVE（第 1 行第 1 列）']);
  });

  it('以集合作键（`[sk-…]: x`）：不收这份文件，报错只给错误码与行列，键的原文不进报错、也不经 process.emitWarning 打到 stderr', () => {
    const emitted: unknown[] = [];
    const original = process.emitWarning;
    process.emitWarning = ((warning: unknown) => void emitted.push(warning)) as typeof process.emitWarning;
    let thrown: Error | undefined;
    try {
      writeFileSync(file, '[sk-LEAK-PLACEHOLDER]: x\n');
      createFsSecretsProvider(file, secretsLogger);
    } catch (e) {
      thrown = e as Error;
    } finally {
      process.emitWarning = original;
    }
    expect(emitted).toEqual([]);
    expect(thrown?.message).toMatch(/: NON_STRING_KEY \(line 1, column 1\)$/);
    expect(thrown?.message).not.toContain('LEAK');
  });

  it('文件不存在：按空映射，不告警；第一次保存时建出，权限 0600', () => {
    const { values, provider } = createFsSecretsProvider(file, secretsLogger);
    expect(values).toEqual({});
    expect(warns).toEqual([]);
    provider.save?.({ 'p.apiKey': 'sk-PLACEHOLDER' });
    expect(readFileSync(file, 'utf-8')).toBe('p.apiKey: sk-PLACEHOLDER\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('只有配置文件、没有密钥文件：保存时建出密钥文件，配置引用着的键各一条空的，权限 0600；重新读入、再保存都不再写它', async () => {
    const configPath = join(dir, 'aalis.config.yaml');
    writeFileSync(configPath, 'plugins:\n  "@x/p":\n    apiKey: { $secret: "@x/p.apiKey" }\n');
    const open = () => {
      const { config, provider } = createFsYamlConfigProvider(configPath, secretsLogger);
      return createConfigStore(config, provider, createFsSecretsProvider(file, secretsLogger));
    };
    await open().persist(NO_NOTES);
    expect(readFileSync(file, 'utf-8')).toBe('"@x/p.apiKey": ""\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const { ino } = statSync(file);
    await open().persist(NO_NOTES);
    expect(statSync(file).ino).toBe(ino);
  });

  it('原文件权限更宽（0644）时，写回后仍是 0600，不沿用原文件的权限位', () => {
    writeFileSync(file, 'k: v\n');
    chmodSync(file, 0o644);
    const { values, provider } = createFsSecretsProvider(file, secretsLogger);
    expect(values).toEqual({ k: 'v' });
    provider.save?.({ k: 'v2' });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
