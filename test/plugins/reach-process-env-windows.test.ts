import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { basicEnv, loginEnvs, sandboxEnv, workspaceEnvs } from '../../packages/plugin-reach/src/process-env.js';
import { onPlatform } from '../helpers/on-platform.js';

// ════════════════════════════════════════════════════════════
// Windows 上子进程的环境：没有 login shell，用守护进程的；变量名不分大小写，系统给的写法是 Path。名单与注入的几项用 Windows 认的名字
// ════════════════════════════════════════════════════════════

/** 改名换到名叫 busy 的一处时报 code：Windows 上正被别的程序开着、或同时有别的在换的换不掉，报没有权限 */
const host = vi.hoisted(() => ({ busy: '', code: 'EPERM' }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const rename = async (from: string, to: string) => {
    if (host.busy && basename(to) === host.busy)
      throw Object.assign(new Error(`${host.code}: rename`), { code: host.code });
    return fs.rename(from, to);
  };
  return { ...fs, rename };
});

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'zz-winenv-')));
  mkdirSync(join(base, 'home'));
  mkdirSync(join(base, 'tmp'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  Object.assign(host, { busy: '', code: 'EPERM' });
  rmSync(base, { recursive: true, force: true });
});

const env = (given: Record<string, string>, homeInTmp = false) =>
  sandboxEnv(given, join(base, 'tmp'), join(base, 'home', '.npmrc'), 'AALIS_', homeInTmp, undefined);
const onWindows = (...given: Parameters<typeof env>) => onPlatform('win32', () => env(...given));

describe('Windows 上子进程的环境', () => {
  it('不起 login shell，也不告警：用守护进程的环境；PATH 按这个写法取得到', async () => {
    vi.stubEnv('PATH', undefined);
    vi.stubEnv('Path', 'C:\\Windows\\system32');
    vi.stubEnv('SHELL', undefined);
    const logger = { warn: vi.fn() };
    const execFile = vi.fn();
    const spawn = vi.fn();
    const deps = { userHome: base, logger, signal: new AbortController().signal };
    await onPlatform('win32', async () => {
      const login = await loginEnvs({ ...deps, process: { present: true, use: { execFile } } } as never)();
      expect(login).toMatchObject({ PATH: 'C:\\Windows\\system32' });
      expect(login).not.toHaveProperty('Path');
      const sandbox = { present: true, use: { spawn } };
      expect(await workspaceEnvs({ ...deps, sandbox } as never).get('s', base, login, vi.fn())).toEqual(login);
    });
    expect([execFile, spawn, logger.warn].map(each => each.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it('不带登录环境时留下系统与找命令要的几项，名字不分大小写；别的不给', async () => {
    const kept = {
      PATH: 'C:\\Windows\\system32',
      PATHEXT: '.COM;.EXE',
      SystemRoot: 'C:\\Windows',
      SYSTEMDRIVE: 'C:',
      LC_ALL: 'C.UTF-8',
      ComSpec: 'C:\\Windows\\system32\\cmd.exe',
      USERPROFILE: 'C:\\Users\\zz',
      LOCALAPPDATA: 'C:\\Users\\zz\\AppData\\Local',
      TEMP: 'C:\\Users\\zz\\AppData\\Local\\Temp',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    };
    const login = { ...kept, GITHUB_TOKEN: 'zz-placeholder', DATABASE_URL: 'zz-placeholder' };
    expect(await onPlatform('win32', () => basicEnv(login))).toEqual(kept);
  });

  it('沙箱里 TEMP、TMP 指向本会话临时区；隔离档里 USERPROFILE、APPDATA、LOCALAPPDATA 也是：原来的读不到', async () => {
    const tmp = join(base, 'tmp');
    const user = 'C:\\Users\\zz';
    const own = { USERPROFILE: user, APPDATA: `${user}\\AppData\\Roaming`, LOCALAPPDATA: `${user}\\AppData\\Local` };
    const given = { Temp: 'C:\\t', TMP: 'C:\\t', ...own };
    const boxed = await onWindows(given);
    expect(boxed).toMatchObject({ TEMP: tmp, TMP: tmp, TMPDIR: tmp, ...own });
    expect(boxed).not.toHaveProperty('Temp');
    expect(await onWindows(given, true)).toMatchObject({
      HOME: tmp,
      USERPROFILE: tmp,
      APPDATA: tmp,
      LOCALAPPDATA: tmp,
    });
  });

  it('npm 配置的副本换不上去（同时起的别的命令正读着、正在换）：这条命令用自己写的那一份；别的错、别的系统上照报错', async () => {
    writeFileSync(join(base, 'home', '.npmrc'), 'registry=https://example.com/');
    host.busy = 'npmrc';
    const { npm_config_userconfig: npmrc } = await onWindows({});
    expect(readdirSync(join(base, 'tmp'))).toEqual([basename(npmrc)]);
    expect(readFileSync(npmrc, 'utf8')).toBe('registry=https://example.com/');
    await expect(onPlatform('linux', () => env({}))).rejects.toThrow('EPERM');
    host.code = 'ENOSPC';
    await expect(onWindows({})).rejects.toThrow('ENOSPC');
  });

  it('别的系统上不设 Windows 的几项', async () => {
    const boxed = await onPlatform('linux', () => env({}, true));
    expect(['TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA'].filter(name => name in boxed)).toEqual([]);
  });
});
