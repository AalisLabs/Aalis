import { mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { issueCredential } from '../../packages/plugin-reach/src/credential.js';
import { sessionTmpOf, sweepSessionTmp } from '../../packages/plugin-reach/src/session-tmp.js';
import { namedIn } from '../../packages/plugin-sandbox-os/src/scan.js';
import { removeTree } from '../../packages/util-node-nofollow/src/index.js';
import { LIMITS, PROJECT, reachOf } from '../fixtures/reach.js';
import { removeTemp, tempDir } from '../fixtures/skill-dirs.js';
import { onPlatform } from '../helpers/on-platform.js';

// Windows 上 unix socket 的文件系统自己也打不开：带类型列目录时报成链接，查属性报 EACCES，只删得掉。建它的程序随命令结束被停掉时，它留在会话临时区里

const failing = vi.hoisted(() => ({ code: 'EACCES' }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const isSocket = (at: unknown) => process.platform === 'win32' && String(at).endsWith('.sock');
  const lstat = async (at: string, options?: object) => {
    if (isSocket(at)) throw Object.assign(new Error(`${failing.code}: lstat '${at}'`), { code: failing.code });
    return fs.lstat(at, options);
  };
  const readdir = async (at: string, options?: { withFileTypes?: boolean }) => {
    const found = await fs.readdir(at, options as { withFileTypes: true });
    const linked = { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => true };
    if (options?.withFileTypes) for (const entry of found) if (isSocket(entry.name)) Object.assign(entry, linked);
    return found;
  };
  return { ...fs, lstat, readdir };
});

const temps: string[] = [];
let base: string;
let tmp: string;
beforeEach(() => {
  failing.code = 'EACCES';
  base = tempDir('zz-socket-file-');
  temps.push(base);
  tmp = sessionTmpOf(base, 's1');
  mkdirSync(join(tmp, 'credential'), { recursive: true });
  writeFileSync(join(tmp, 'credential', 'agent.sock'), '');
});
afterEach(() => removeTemp(temps));

it('下一条命令之前量上限：不算大小，照常许执行；查不了属性的别的项照旧量不出', async () => {
  const limits = { ...LIMITS, folders: [tmp] };
  const credential = issueCredential(() => reachOf({ ...PROJECT, tier: 'isolated', limits }), {
    npmrc: '/u/.npmrc',
    instancePrefix: 'AALIS_',
    owner: false,
    baseEnv: async () => ({}),
    canonical: async path => path,
    noSandbox: () => undefined,
    expectWrite: () => () => {},
    touched: () => undefined,
  });
  const verdict = () => onPlatform('win32', () => credential.require([{ effect: 'exec', host: false }]));
  expect(await verdict()).toEqual({ allowed: true });
  failing.code = 'EPERM';
  expect(await verdict()).toMatchObject({ allowed: false, message: expect.stringContaining('EPERM') });
});

it('装着它的目录删得掉，它自己也删得掉', async () => {
  writeFileSync(join(tmp, 'one.sock'), '');
  await onPlatform('win32', () => removeTree(join(tmp, 'one.sock')));
  await onPlatform('win32', () => removeTree(join(tmp, 'credential')));
  expect(readdirSync(tmp)).toEqual([]);
});

it('清扫：不看它改没改过，久没改动的临时区照样清掉', async () => {
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  for (const at of [join(tmp, 'credential'), tmp]) utimesSync(at, old, old);
  const warn = vi.fn();
  const remove = vi.fn(async () => {});
  await onPlatform('win32', () =>
    sweepSessionTmp(base, () => undefined, remove, Date.now(), { warn }, new AbortController().signal),
  );
  expect(warn).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledWith(Buffer.from(basename(tmp), 'hex').toString());
});

it('沙箱起命令之前按名字找：跳过它，同一个目录里别的照找', async () => {
  writeFileSync(join(tmp, 'credential', '.env'), '');
  const found = await onPlatform('win32', () => namedIn(tmp, path => path.endsWith('.env')));
  expect(found.map(({ path }) => basename(path))).toEqual(['.env']);
});
