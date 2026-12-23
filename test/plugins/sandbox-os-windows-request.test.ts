import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SandboxPolicy } from '../../packages/api-reach/src/index.js';
import { type View, viewer } from '../../packages/plugin-sandbox-os/src/mounts.js';
import { guardedIn } from '../../packages/plugin-sandbox-os/src/scan.js';
import {
  commandLineOf,
  hold,
  pinsOf,
  placesOf,
  requestOf,
  whyFailed,
} from '../../packages/plugin-sandbox-os/src/windows.js';
import { onPlatform } from '../helpers/on-platform.js';

// ════════════════════════════════════════════════════════════
// Windows 沙箱交给组件的请求与开着的各处。组件拿到请求之后拦不拦得住在 sandbox-os-windows 里，只在 Windows 上跑
// ════════════════════════════════════════════════════════════

const command = { cmd: 'cmd.exe', args: ['/d', '/c', '"echo a & echo b"'], verbatim: true, cwd: 'D:\\w' };

describe('交给组件的请求', () => {
  it('各处按样子分成三份，写成反斜杠；断网时出不去，环境里没有值的不写', async () => {
    const build = () =>
      requestOf({
        command,
        env: { PATH: 'C:\\x', LocalAppData: 'C:\\l', EMPTY: '', GONE: undefined },
        places: [
          { path: 'C:/', view: 'read' },
          { path: 'D:/w', view: 'write' },
          { path: 'D:/w/.env', view: 'hidden' },
          { path: 'D:/w/.git/hooks', view: 'read' },
        ],
      });
    const request = await onPlatform('win32', build);
    expect(request).toMatchObject({
      process: {
        cwd: 'D:\\w',
        commandLine: expect.stringContaining('set "LOCALAPPDATA=!SANDBOX_LOCALAPPDATA!"'),
        env: [
          'PATH=C:\\x',
          'LocalAppData=C:\\l',
          'EMPTY=',
          'SANDBOX_COMMAND="cmd.exe" /d /c "echo a & echo b"',
          'SANDBOX_LOCALAPPDATA=C:\\l',
        ],
      },
      filesystem: {
        readwritePaths: ['D:\\w'],
        readonlyPaths: ['C:\\', 'D:\\w\\.git\\hooks'],
        deniedPaths: ['D:\\w\\.env'],
      },
      network: { egress: { default: 'deny' } },
    });
    expect(request).not.toHaveProperty('network.ingress');
  });

  it('整条路径满 260 个字符的写成系统的长路径写法：照平常的写法组件整个起不来', async () => {
    const at = (length: number) => `D:/${'d'.repeat(length - 3)}`;
    const views = ['write', 'read', 'hidden', 'list'] as const;
    const places = views.flatMap(view => [259, 260].map(length => ({ path: at(length), view })));
    const request = await onPlatform('win32', () => requestOf({ command, env: {}, places }));
    const written = [`D:\\${'d'.repeat(256)}`, `\\\\?\\D:\\${'d'.repeat(257)}`];
    expect(request).toMatchObject({
      filesystem: { readwritePaths: written, readonlyPaths: written, deniedPaths: written },
      processContainer: { filesystem: { enumeratePaths: written } },
    });
  });

  it('联网时只经公网代理的端口', () => {
    expect(requestOf({ command, env: {}, places: [], proxyPort: 4567 })).toMatchObject({
      network: { egress: { default: 'deny' }, ingress: { default: 'allow', hostLoopback: 'allow' } },
      runtimeConfig: { networkProxy: 'http://127.0.0.1:4567' },
    });
  });

  it('程序名总带引号；参数照一般程序认的写法加引号，要求原样的不加', () => {
    const args = ['a', '', 'b c', 'say "hi"', 'C:\\dir with space\\', 'C:\\plain\\', '\\"'];
    expect(commandLineOf({ cmd: 'C:\\Program Files\\x.exe', args })).toBe(
      '"C:\\Program Files\\x.exe" a "" "b c" "say \\"hi\\"" "C:\\dir with space\\\\" C:\\plain\\ "\\\\\\""',
    );
    expect(commandLineOf(command)).toBe('"cmd.exe" /d /c "echo a & echo b"');
  });

  it('命令行长到 cmd 一行放不下的不起：放不下时它什么都不跑、退出码还是 0', () => {
    const long = (length: number) =>
      requestOf({ command: { cmd: 'x', args: ['y'.repeat(length)], cwd: 'D:\\w' }, env: {}, places: [] });
    expect(long(8000)).toBeDefined();
    expect(() => long(8191)).toThrow('太长');
  });
});

describe('各处的样子', () => {
  it('与最近的上级不同的才写，按层数比、不按字面；盘根的样子传不到里面的文件夹，根下的都写；盖住的里面又放开了东西的，换成只列得出', () => {
    const at = (path: string, view: View) => ({ path, view, dir: true });
    const items = [
      at('D:/w/.git/hooks', 'read'),
      at('D:/w', 'write'),
      at('D:/', 'read'),
      at('D:/w/.git', 'write'),
      at('D:/w/.git/x', 'write'),
      at('D:/w-2', 'read'),
      at('D:/w/.env', 'hidden'),
      at('D:/w/.env/deep/open', 'read'),
      at('D:/w/.env/deep', 'hidden'),
      at('D:/w/.env/deep/shut', 'hidden'),
      at('E:/none', 'hidden'),
      at('E:/none/open', 'write'),
      at('F:/', 'write'),
      at('F:/', 'write'),
      at('F:/code', 'write'),
      at('F:/code/x', 'write'),
      at('F:/shut', 'hidden'),
      at('F:/shut/more', 'hidden'),
      at('F:/code/x/.env', 'hidden'),
      { ...at('F:/code/x/.env.local', 'hidden'), dir: false },
    ];
    expect(placesOf(items, ['F:/code/x']).map(({ path, view }) => `${path} ${view}`)).toEqual([
      'D:/ read',
      'D:/w write',
      'D:/w/.env list',
      'D:/w/.env/deep/open read',
      'D:/w/.env/deep/shut hidden',
      'D:/w/.git/hooks read',
      'D:/w-2 read',
      'E:/none list',
      'E:/none/open write',
      'F:/ write',
      'F:/code write',
      'F:/code/x/.env list',
      'F:/code/x/.env.local hidden',
      'F:/shut hidden',
    ]);
  });

  it.each([
    ['组合与分解两种写法', '프로젝트'.normalize('NFD'), '프로젝트'.normalize('NFC')],
    ['ß 与 ss', 'strasse', 'straße'],
  ])('%s：折叠后一样，在盘上是两个目录，里面盖住的各自写上', async (_, one, two) => {
    const written = [one, two].map(name => ({ path: `D:/w/${name}/.env`, view: 'hidden' as const, dir: false }));
    const places = await onPlatform('win32', () =>
      placesOf([{ path: 'D:/w', view: 'write', dir: true }, ...written], ['D:/w']),
    );
    expect(places.slice(1)).toEqual(expect.arrayContaining(written.map(({ path, view }) => ({ path, view }))));
  });

  it('组件自己没起来时写的原因认得出；命令自己写的别的不当成它', () => {
    const said = (stderr: string, code = 0xffffffff) => whyFailed({ code, signal: null, stdout: '', stderr });
    expect(said('\n{"error":{"code":"backend_error","message":"no such container"}}\n')).toBe('no such container');
    // 拒掉请求的退出码是 1，前面还有几行别的
    const rejected = '\n{"error":{"code":"policy_validation","message":"bad path"}}\n';
    expect(said(`WARNING: bad path${rejected}`, 1)).toBe('bad path');
    expect(said(rejected, 0)).toBeUndefined();
    expect(said('oops')).toBeUndefined();
    for (const own of ['1', '{"a":1}', '{"error":{"code":"insufficient_quota","message":"no"}}'])
      expect(said(own)).toBeUndefined();
  });
});

describe('命令跑着时开着的各处', () => {
  let base: string;
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'zz-pins-')));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));
  const put = (...paths: string[]) => {
    for (const path of paths) {
      mkdirSync(dirname(join(base, path)), { recursive: true });
      writeFileSync(join(base, path), 'old');
    }
  };
  const found = () => {
    const policy: SandboxPolicy = {
      readDeny: [{ pattern: '/\\.env$' }],
      write: [base],
      approvedWrite: [],
      writeDeny: [{ pattern: '/\\.env$' }, { pattern: '/\\.git/(hooks(/|$)|config$)' }, { pattern: '/\\.vscode$' }],
      alwaysDeny: [],
      network: 'off',
      unixSockets: [],
      dirs: [],
    };
    return guardedIn([base], policy, viewer(policy));
  };
  const relative = (items: ReadonlyArray<{ path: string }>) => items.map(({ path }) => path.slice(base.length + 1));

  it('每个装着受保护的项的目录一处，根下的不用；下面有开着的不再另开；目录先于文件：开着的文件别的程序换不掉', async () => {
    put('.env', '.git/config', '.git/hooks/x', 'pkg/.env', 'pkg/deep/er/.env', 'other/.env', 'plain/x');
    expect(relative(pinsOf(await found())).sort()).toEqual(['.git/hooks', 'other/.env', 'pkg/deep/er/.env']);
  });

  it('命令自己删得掉、挪得走的不算：里面没有受保护的文件的 .vscode', async () => {
    put('app/.vscode/extensions.json', 'app/.env', 'lib/.vscode/x');
    expect(relative(pinsOf(await found()))).toEqual(['app/.env']);
  });

  it('找到之后换成了另一个的、没了的：都不开，叫调用方重新找', async () => {
    put('pkg/.env', 'other/.env');
    const pins = pinsOf(await found());
    const release = await hold(pins);
    await release?.();
    expect(release).toBeDefined();
    renameSync(join(base, 'pkg'), join(base, 'moved'));
    expect(await hold(pins)).toBeUndefined();
    put('pkg/.env');
    expect(await hold(pins)).toBeUndefined();
  });
});
