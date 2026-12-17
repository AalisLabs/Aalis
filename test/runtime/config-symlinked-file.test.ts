import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigDocument } from '../../packages/core/src/index.js';
import { createFsSecretsProvider, createFsYamlConfigProvider } from '../../packages/runtime/src/providers.js';
import { NO_NOTES } from '../fixtures/app.js';
import { settle, waitFor } from '../helpers/fs-watch.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 数据目录里的配置文件与密钥文件常链接到别处（dotfiles 仓库、别的磁盘）：读、写前比对、原子写与监听都落在链接指向的
// 那份上，保存之后链接还在，别处改了那份热重载收得到。临时文件建在那份旁边，改名不跨目录：链接指向别的磁盘时
// 跨目录的改名会失败。不是链接的文件照旧。
// ════════════════════════════════════════════════════════════

// 记下每次改名的两端：临时文件建在哪个目录只在改名时看得到
const renames = vi.hoisted(() => [] as Array<[string, string]>);
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      renames.push([String(args[0]), String(args[1])]);
      fs.renameSync(...args);
    },
  };
});

let base: string;
let stop: (() => void) | undefined;

beforeEach(() => {
  // 取真实路径：系统临时目录本身可能经链接到达，比对路径时两边要是同一种写法
  base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-cfg-link-')));
  mkdirSync(join(base, 'data'));
  mkdirSync(join(base, 'dotfiles'));
  renames.length = 0;
});

afterEach(() => {
  stop?.();
  stop = undefined;
  rmSync(base, { recursive: true, force: true });
});

/** 在数据目录里放一个文件：链接时内容写在 dotfiles 里、数据目录里放指向它的链接。given 是交给宿主的路径，real 是实际那份 */
function place(name: string, content: string, linked: boolean): { given: string; real: string } {
  const given = join(base, 'data', name);
  const real = linked ? join(base, 'dotfiles', name) : given;
  writeFileSync(real, content, { mode: 0o600 });
  if (linked) symlinkSync(real, given);
  return { given, real };
}

const KINDS = [
  ['链接到别处的', true],
  ['不是链接的', false],
] as const;

describe.each(KINDS)('%s配置文件与密钥文件', (_label, linked) => {
  it('保存密钥文件：写进实际那份，权限 0600，给的路径保持原样，临时文件在实际那份旁边改名', () => {
    const file = place('secrets.yaml', 'k: sk-test-000\n', linked);
    const { values, provider } = createFsSecretsProvider(file.given, silentLogger());
    expect(values).toEqual({ k: 'sk-test-000' });
    provider.save?.({ k: 'sk-test-001' });
    expect(lstatSync(file.given).isSymbolicLink()).toBe(linked);
    expect(readFileSync(file.real, 'utf-8')).toBe('k: sk-test-001\n');
    expect(statSync(file.real).mode & 0o777).toBe(0o600);
    expect(renames.map(([from, to]) => [dirname(from), to])).toEqual([[dirname(file.real), file.real]]);
  });

  it('保存主配置：写进实际那份，给的路径保持原样', () => {
    const file = place('aalis.config.yaml', 'logLevel: info\nplugins: {}\n', linked);
    const { provider } = createFsYamlConfigProvider(file.given, silentLogger());
    provider.save?.({ logLevel: 'debug', plugins: {} }, NO_NOTES);
    expect(lstatSync(file.given).isSymbolicLink()).toBe(linked);
    expect(readFileSync(file.real, 'utf-8')).toContain('logLevel: debug');
  });

  it('实际那份被外部改了：热重载照常投递，之后的保存不被拒、写进实际那份', async () => {
    const file = place('aalis.config.yaml', 'logLevel: info\nplugins: {}\n', linked);
    const { provider } = createFsYamlConfigProvider(file.given, silentLogger());
    const seen: Partial<ConfigDocument>[] = [];
    stop = provider.watch?.(next => void seen.push(next));
    await settle();
    writeFileSync(file.real, 'logLevel: debug\nplugins: {}\n');
    expect(await waitFor(() => seen.length === 1)).toBe(true);
    expect(seen[0]?.logLevel).toBe('debug');
    provider.save?.({ ...seen[0], logLevel: 'warn' } as ConfigDocument, NO_NOTES);
    expect(readFileSync(file.real, 'utf-8')).toContain('logLevel: warn');
    expect(lstatSync(file.given).isSymbolicLink()).toBe(linked);
  });

  it('拒写说明里的路径是实际读写的那份', () => {
    const file = place('aalis.config.yaml', 'logLevel: info\nplugins: {}\n', linked);
    const { provider } = createFsYamlConfigProvider(file.given, silentLogger());
    writeFileSync(file.real, 'logLevel: debug\nplugins: {}\n');
    expect(() => provider.save?.({ logLevel: 'info', plugins: {} }, NO_NOTES)).toThrow(`（${file.real}）`);
  });
});
