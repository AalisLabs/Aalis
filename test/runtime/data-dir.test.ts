import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

// 写主配置时磁盘写满：写进一半就抛 ENOSPC。只在 disk.full 为真时生效，只拦有内容的写入（空的密钥文件照常建）。
// disk.paused 为真时有内容的写入只建出空文件就抛 paused：一次初始化建出了自己的临时主配置、还没写内容，停在这里。
// beforeWrite、beforeList 在一次写入、列目录之前调用，afterWrite、afterMkdtemp 在一次写入、建临时目录照常做完之后调用，
// 用来在两步文件操作之间安排另一个写入方
const disk = vi.hoisted(() => ({
  full: false,
  paused: false,
  beforeList: undefined as (() => void) | undefined,
  beforeWrite: undefined as ((file: string) => void) | undefined,
  afterWrite: undefined as ((file: string) => void) | undefined,
  afterMkdtemp: undefined as ((dir: string) => void) | undefined,
}));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    writeFileSync(...args: Parameters<typeof fs.writeFileSync>) {
      const [file, data, options] = args;
      if (disk.full && typeof data === 'string' && data !== '') {
        fs.writeFileSync(file, data.slice(0, data.length >> 1), options);
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }
      if (disk.paused && typeof data === 'string' && data !== '') {
        fs.writeFileSync(file, '', options);
        throw new Error('paused');
      }
      disk.beforeWrite?.(String(file));
      fs.writeFileSync(...args);
      disk.afterWrite?.(String(file));
    },
    mkdtempSync(...args: Parameters<typeof fs.mkdtempSync>) {
      const dir = fs.mkdtempSync(...args);
      disk.afterMkdtemp?.(String(dir));
      return dir;
    },
    readdirSync(...args: Parameters<typeof fs.readdirSync>) {
      disk.beforeList?.();
      return fs.readdirSync(...args);
    },
  };
});

import {
  derivePaths,
  HostArgsError,
  initDataDir,
  isDataDirInitialized,
  isFullyAbsolute,
  nameForms,
  parseHostArgs,
  resolveDataDir,
} from '../../packages/runtime/src/data-dir.js';
import { setupFileLogger } from '../../packages/runtime/src/file-logger.js';
import { createFsPluginLoader } from '../../packages/runtime/src/fs-loader.js';
import { createNodeModulesPluginLoader } from '../../packages/runtime/src/node-modules-loader.js';
import { createFsYamlConfigProvider } from '../../packages/runtime/src/providers.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// @aalis/runtime — 数据目录的解析、派生与初始化
//
// 覆盖顺序：--data → AALIS_DATA → 部署目录（安装集）下的 data/，给了 --profile / AALIS_PROFILE 时是 data-<名>/。
// 不在用户主目录下放缺省的数据目录。profile 名既拼进目录也拼进数据库名，格式要挡住跳出部署目录的写法；profile 与
// --data、AALIS_DATA 同时给出时报错，不静默挑一个（以为进了测试实例、实际写进主实例）。
// ════════════════════════════════════════════════════════════

const base = { name: 'aalis', env: {}, cwd: '/work', userHome: '/u', appDir: '/app' };

describe('parseHostArgs', () => {
  it('认得四个宿主参数，两种赋值写法都行；不带参数时都是缺省', () => {
    expect(parseHostArgs(['--data', 'h', '--profile=p', '--init', '--service'])).toEqual({
      data: 'h',
      profile: 'p',
      init: true,
      service: true,
    });
    expect(parseHostArgs([])).toEqual({ init: false, service: false });
  });

  it('`--` 跳过（pnpm 会原样传进来）', () => {
    expect(parseHostArgs(['--data', 'h', '--', '--init'])).toEqual({ data: 'h', init: true, service: false });
  });

  it.each([[['--data']], [['--data=']], [['--profile']]])('缺取值报错：%j', argv => {
    expect(() => parseHostArgs(argv)).toThrow(HostArgsError);
  });

  it.each([
    [['--data', '--service']],
    [['--data', '--init']],
    [['--data', '--wrong']],
    [['--data', '--']],
    [['--profile', '--init']],
  ])('分开写的取值是另一个以 -- 打头的参数时按缺值报错，不把它当成取值：%j', argv => {
    expect(() => parseHostArgs(argv)).toThrow(`${argv[0]} is missing a value`);
  });

  it('以 -- 打头的目录用等号写', () => {
    expect(parseHostArgs(['--data=--x'])).toEqual({ data: '--x', init: false, service: false });
  });

  it('等号写法的取值里可以有换行（目录名里合法），与分开写的结果相同', () => {
    const expected = { data: '/srv/a\nb', init: false, service: false };
    expect(parseHostArgs(['--data=/srv/a\nb'])).toEqual(expected);
    expect(parseHostArgs(['--data', '/srv/a\nb'])).toEqual(expected);
  });

  it.each([
    [['--init=yes'], '--init'],
    [['--service=1'], '--service'],
    [['--init='], '--init'],
  ])('不带取值的开关写了取值：报的是它不带取值，不说成不认识的参数，取值不带进报错：%j', (argv, flag) => {
    expect(() => parseHostArgs(argv)).toThrow(new HostArgsError(`${flag} takes no value`));
  });

  it.each([
    [['--root', '/x', '--init'], '--root'],
    [['--dat=/x'], '--dat'],
    [['--init', '--verbose'], '--verbose'],
    [['status'], 'status'],
    [['--data', 'h', 'doctor'], 'doctor'],
    [['--', 'status'], 'status'],
  ])('别的参数一律报错，不带着它落到缺省的数据目录上：%j', (argv, unknown) => {
    expect(() => parseHostArgs(argv)).toThrow(HostArgsError);
    expect(() => parseHostArgs(argv)).toThrow(
      `Unknown argument ${unknown}: the start command takes --data, --profile, --init, --service`,
    );
  });
});

describe('resolveDataDir', () => {
  it('覆盖顺序：--data 压过 AALIS_DATA，AALIS_DATA 压过部署目录下的 data/', () => {
    const env = { AALIS_DATA: '/env-data' };
    expect(resolveDataDir({ ...base, env, args: { data: '/arg-data' } })).toEqual({ dir: '/arg-data' });
    expect(resolveDataDir({ ...base, env, args: {} })).toEqual({ dir: '/env-data' });
    expect(resolveDataDir({ ...base, args: {} })).toEqual({ dir: '/app/data' });
  });

  it('命令行与环境变量里的相对路径按启动时的 cwd 解析', () => {
    expect(resolveDataDir({ ...base, args: { data: 'h' } })).toEqual({ dir: '/work/h' });
    expect(resolveDataDir({ ...base, env: { AALIS_DATA: 'h' }, args: {} })).toEqual({ dir: '/work/h' });
  });

  it('profile 得到部署目录下的 data-<名>/', () => {
    expect(resolveDataDir({ ...base, args: { profile: 'test-1' } })).toEqual({
      dir: '/app/data-test-1',
      profile: 'test-1',
    });
    expect(resolveDataDir({ ...base, env: { AALIS_PROFILE: 'p' }, args: {} })).toEqual({
      dir: '/app/data-p',
      profile: 'p',
    });
  });

  it('命令行的 --profile 压过环境变量 AALIS_PROFILE', () => {
    expect(resolveDataDir({ ...base, env: { AALIS_PROFILE: 'env' }, args: { profile: 'arg' } }).profile).toBe('arg');
  });

  it.each([
    [{ data: '/h', profile: 'p' }, {}, '--data and --profile'],
    [{ profile: 'p' }, { AALIS_DATA: '/h' }, 'AALIS_DATA and --profile'],
    [{ data: '/h' }, { AALIS_PROFILE: 'p' }, '--data and AALIS_PROFILE'],
    [{}, { AALIS_DATA: '/h', AALIS_PROFILE: 'p' }, 'AALIS_DATA and AALIS_PROFILE'],
  ])('profile 与 --data、AALIS_DATA 同时给出时报错：%j %j', (args, env, named) => {
    expect(() => resolveDataDir({ ...base, args, env })).toThrow(`Both ${named} are set`);
  });

  it.each(['../x', 'a/b', 'Test', '-x', '', 'a'.repeat(33), 'a.b', 'a_b'])('拒绝不合法的 profile 名：%j', profile => {
    expect(() => resolveDataDir({ ...base, args: { profile } })).toThrow(HostArgsError);
  });

  it.each(['a', '0', 'a'.repeat(32)])('接受合法的 profile 名：%j', profile => {
    expect(resolveDataDir({ ...base, args: { profile } }).dir).toBe(`/app/data-${profile}`);
  });

  it('环境变量名跟着应用名走：读 <名的大写>_DATA 与 <名的大写>_PROFILE，别的应用的不读，报错里写的也是它', () => {
    const myapp = { ...base, name: 'myapp' };
    const others = { AALIS_DATA: '/a', AALIS_PROFILE: 'p' };
    expect(resolveDataDir({ ...myapp, env: { ...others, MYAPP_DATA: '/t' }, args: {} })).toEqual({
      dir: '/t',
    });
    expect(resolveDataDir({ ...myapp, env: others, args: {} })).toEqual({ dir: '/app/data' });
    expect(resolveDataDir({ ...myapp, env: { MYAPP_PROFILE: 'q' }, args: {} })).toEqual({
      dir: '/app/data-q',
      profile: 'q',
    });
    expect(() => resolveDataDir({ ...myapp, env: { MYAPP_DATA: '/t', MYAPP_PROFILE: 'q' }, args: {} })).toThrow(
      'Both MYAPP_DATA and MYAPP_PROFILE are set',
    );
  });

  it('部署目录必须是绝对路径：不按 cwd 猜，别的来源胜出时也照样报', () => {
    expect(() => resolveDataDir({ ...base, appDir: 'rel', args: {} })).toThrow(HostArgsError);
    expect(() => resolveDataDir({ ...base, appDir: 'rel', env: { AALIS_DATA: '/h' }, args: {} })).toThrow(
      'appDir must be an absolute path',
    );
  });

  it('环境变量设成空串视同没设', () => {
    expect(resolveDataDir({ ...base, env: { AALIS_DATA: '', AALIS_PROFILE: '' }, args: {} })).toEqual({
      dir: '/app/data',
    });
    expect(resolveDataDir({ ...base, env: { AALIS_DATA: '/h', AALIS_PROFILE: '' }, args: {} })).toEqual({
      dir: '/h',
    });
    expect(resolveDataDir({ ...base, env: { AALIS_DATA: '', AALIS_PROFILE: 'p' }, args: {} })).toEqual({
      dir: '/app/data-p',
      profile: 'p',
    });
  });

  it('经 --data 或 AALIS_DATA 选中的数据目录不带 profile：目录名像 data-<名> 或旧的 ~/.aalis-<名> 也一样', () => {
    expect(resolveDataDir({ ...base, args: { data: '/app/data-test' } })).toEqual({
      dir: '/app/data-test',
    });
    expect(resolveDataDir({ ...base, env: { AALIS_DATA: '~/.aalis-test' }, args: {} })).toEqual({
      dir: '/u/.aalis-test',
    });
  });

  it('开头的 ~ 展开成用户主目录；「~用户名」写法报错', () => {
    expect(resolveDataDir({ ...base, args: { data: '~/x' } })).toEqual({ dir: '/u/x' });
    expect(resolveDataDir({ ...base, env: { AALIS_DATA: '~' }, args: {} })).toEqual({ dir: '/u' });
    expect(() => resolveDataDir({ ...base, args: { data: '~bob/x' } })).toThrow('"~user" paths are not supported');
  });

  it.each(['relative-home', ''])('用户主目录不是绝对路径（%j）时展开 ~ 报错，不交回相对的数据目录', userHome => {
    expect(() => resolveDataDir({ ...base, userHome, args: { data: '~/x' } })).toThrow(HostArgsError);
    expect(() => resolveDataDir({ ...base, userHome, env: { AALIS_DATA: '~' }, args: {} })).toThrow(
      'is not an absolute path',
    );
    // 用不到主目录时照常解析
    expect(resolveDataDir({ ...base, userHome, args: { data: 'h' } })).toEqual({ dir: '/work/h' });
  });

  it('启动目录已不存在（cwd 取不到）时，绝对路径照常可用，相对路径报错', () => {
    const noCwd = { env: {}, userHome: '/u', appDir: '/app' };
    expect(resolveDataDir({ name: 'aalis', ...noCwd, args: { data: '/abs/h' } })).toEqual({ dir: '/abs/h' });
    expect(resolveDataDir({ name: 'aalis', ...noCwd, args: {} })).toEqual({ dir: '/app/data' });
    expect(() => resolveDataDir({ name: 'aalis', ...noCwd, args: { data: 'rel' } })).toThrow(
      'The current directory no longer exists',
    );
  });
});

describe('isFullyAbsolute 与宿主件的路径参数', () => {
  it('Windows 上要带盘符或 UNC 前缀：只以分隔符开头的路径按当前盘解析，仍依赖 cwd', () => {
    expect(isFullyAbsolute('C:\\aalis', 'win32')).toBe(true);
    expect(isFullyAbsolute('D:/aalis', 'win32')).toBe(true);
    expect(isFullyAbsolute('\\\\nas\\share', 'win32')).toBe(true);
    expect(isFullyAbsolute('\\aalis', 'win32')).toBe(false);
    expect(isFullyAbsolute('/aalis', 'win32')).toBe(false);
    expect(isFullyAbsolute('C:aalis', 'win32')).toBe(false);
  });

  it('宿主件的路径参数拒收相对路径，不按调用那一刻的 cwd 解析', async () => {
    expect(() => createFsYamlConfigProvider('aalis.config.yaml', silentLogger())).toThrow(
      'Config file path must be an absolute path',
    );
    expect(() => createFsPluginLoader('packages')).toThrow('Packages directory must be an absolute path');
    expect(() => createNodeModulesPluginLoader('.')).toThrow('Install directory must be an absolute path');
    await expect(setupFileLogger('logs/latest.log', 'aalis:runtime')).rejects.toThrow(
      'Log file path must be an absolute path',
    );
  });
});

describe('nameForms', () => {
  it.each([
    ['Aalis', 'aalis'],
    ['MyApp', 'myapp'],
    ['myapp', 'myapp'],
    ['App2', 'app2'],
    ['A', 'a'],
    ['a'.repeat(32), 'a'.repeat(32)],
  ])('宿主应用给的名字原样是显示名，它的小写是应用名：%j', (given, name) => {
    expect(nameForms(given)).toEqual({ name, displayName: given });
  });

  it.each([
    '',
    'My App',
    'my-app',
    'my_app',
    '1app',
    '../x',
    'a/b',
    'a.b',
    'a'.repeat(33),
    // 小写是英文字母、自己不是的字符（开尔文符号的小写是 k）
    '\u212a',
    'café',
  ])('只许字母与数字、字母开头、32 个字符以内，别的不认：%j', given => {
    expect(nameForms(given)).toBeUndefined();
  });
});

describe('derivePaths', () => {
  it('宿主自己用的各处都挂在数据目录下，安装集单独给', () => {
    const p = derivePaths('/h', '/app', { name: 'aalis', profile: 'p' });
    expect(p).toEqual({
      name: 'aalis',
      displayName: 'aalis',
      data: '/h',
      profile: 'p',
      app: '/app',
      config: '/h/aalis.config.yaml',
      secrets: '/h/secrets.yaml',
      logs: '/h/logs',
      run: '/h/run',
    });
    expect('profile' in derivePaths('/h', '/app', { name: 'aalis' })).toBe(false);
  });

  it('主配置文件名跟着应用名走，应用名与显示名一并交给插件；显示名没给时就是应用名', () => {
    const p = derivePaths('/h', '/app', { name: 'myapp', displayName: 'My App' });
    expect(p.name).toBe('myapp');
    expect(p.displayName).toBe('My App');
    expect(derivePaths('/h', '/app', { name: 'myapp' }).displayName).toBe('myapp');
    expect(p.config).toBe('/h/myapp.config.yaml');
    expect(p.secrets).toBe('/h/secrets.yaml');
  });

  it('交给插件的路径对象是冻结的：一处改了不会带偏别的插件', () => {
    const p = derivePaths('/h', '/app', { name: 'aalis' });
    expect(Object.isFrozen(p)).toBe(true);
  });
});

describe('initDataDir', () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), 'aalis-dataDir-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('建目录与两个文件，权限收紧，主配置只有日志级别与空的插件段；之后算已初始化', () => {
    const paths = derivePaths(join(tmp(), 'h'), '/app', { name: 'aalis' });
    expect(isDataDirInitialized(paths)).toBe(false);
    initDataDir(paths);
    expect(isDataDirInitialized(paths)).toBe(true);
    expect(statSync(paths.data).mode & 0o777).toBe(0o700);
    expect(statSync(paths.config).mode & 0o777).toBe(0o600);
    expect(statSync(paths.secrets).mode & 0o777).toBe(0o600);
    expect(parseYaml(readFileSync(paths.config, 'utf-8'))).toEqual({ logLevel: 'info', plugins: {} });
    expect(readFileSync(paths.secrets, 'utf-8')).toBe('');
    // 只建宿主自己用的：存放插件数据的各个目录由提供存储的一方定位置、自己建
    expect(readdirSync(paths.data).sort()).toEqual(['aalis.config.yaml', 'logs', 'run', 'secrets.yaml']);
  });

  it('数据目录的路径上放的是普通文件：照系统给的原因抛，不说成没初始化', () => {
    const file = join(tmp(), 'h');
    writeFileSync(file, '');
    expect(() => isDataDirInitialized(derivePaths(file, '/app', { name: 'aalis' }))).toThrow(/ENOTDIR/);
  });

  it('已存在的空目录沿用并收紧为 0700', () => {
    const dataDir = join(tmp(), 'h');
    mkdirSync(dataDir);
    // 显式放宽：umask 为 077 时 mkdir 建出来就是 0700，不放宽这条用例什么也测不到
    chmodSync(dataDir, 0o755);
    expect(statSync(dataDir).mode & 0o777).toBe(0o755);
    initDataDir(derivePaths(dataDir, '/app', { name: 'aalis' }));
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
  });

  it('已初始化时拒绝，不碰现有文件', () => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    writeFileSync(paths.config, 'logLevel: warn\n');
    writeFileSync(paths.secrets, 'k: v\n');
    expect(() => initDataDir(paths)).toThrow('already initialized');
    expect(readFileSync(paths.config, 'utf-8')).toBe('logLevel: warn\n');
    expect(readFileSync(paths.secrets, 'utf-8')).toBe('k: v\n');
  });

  it('上次初始化中途失败（布局与 secrets.yaml 在、主配置没写）时可以重来：不清掉 secrets.yaml，并收紧它的权限', () => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    mkdirSync(paths.logs);
    mkdirSync(paths.run);
    writeFileSync(paths.secrets, 'k: v\n');
    chmodSync(paths.secrets, 0o644);
    writeFileSync(join(paths.data, '.DS_Store'), '');
    initDataDir(paths);
    expect(isDataDirInitialized(paths)).toBe(true);
    expect(readFileSync(paths.secrets, 'utf-8')).toBe('k: v\n');
    expect(statSync(paths.secrets).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['secrets.yaml', '目录'],
    ['logs', '文件'],
    ['run', '文件'],
    ['.DS_Store', '目录'],
  ])('已有的 %s 类型不对（是%s）时当成别人的条目拒绝：它与目录的权限都不改，不建别的条目，不写主配置', (name, kind) => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    const entry = join(paths.data, name);
    if (kind === '目录') mkdirSync(entry);
    else writeFileSync(entry, '');
    chmodSync(entry, 0o750);
    chmodSync(paths.data, 0o755);
    expect(() => initDataDir(paths)).toThrow(`it contains ${name}`);
    expect(statSync(entry).mode & 0o777).toBe(0o750);
    expect(statSync(paths.data).mode & 0o777).toBe(0o755);
    expect(readdirSync(paths.data)).toEqual([name]);
    expect(isDataDirInitialized(paths)).toBe(false);
  });

  // 密钥文件、日志目录可以链到别处：类型顺着符号链接看
  it.skipIf(process.platform === 'win32')(
    '已有的 secrets.yaml、logs 是指向文件、目录的符号链接：算宿主自己的条目，照常初始化',
    () => {
      const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
      const elsewhere = tmp();
      writeFileSync(join(elsewhere, 'secrets.yaml'), 'k: v\n');
      mkdirSync(join(elsewhere, 'logs'));
      symlinkSync(join(elsewhere, 'secrets.yaml'), paths.secrets);
      symlinkSync(join(elsewhere, 'logs'), paths.logs);
      initDataDir(paths);
      expect(isDataDirInitialized(paths)).toBe(true);
      expect(readFileSync(paths.secrets, 'utf-8')).toBe('k: v\n');
    },
  );

  it.skipIf(process.platform === 'win32').each([
    ['指向目录', true],
    ['悬空', false],
  ])('已有的 secrets.yaml 是符号链接、%s：当成别人的条目拒绝，目录的权限不改，不建别的条目', (_label, exists) => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    const target = join(tmp(), 'target');
    if (exists) mkdirSync(target);
    symlinkSync(target, paths.secrets);
    chmodSync(paths.data, 0o755);
    expect(() => initDataDir(paths)).toThrow('it contains secrets.yaml');
    expect(statSync(paths.data).mode & 0o777).toBe(0o755);
    expect(readdirSync(paths.data)).toEqual(['secrets.yaml']);
  });

  it('写主配置时断了（磁盘写满）不算已初始化，再初始化一次就成', () => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    disk.full = true;
    try {
      expect(() => initDataDir(paths)).toThrow('ENOSPC');
    } finally {
      disk.full = false;
    }
    expect(isDataDirInitialized(paths)).toBe(false);
    initDataDir(paths);
    expect(parseYaml(readFileSync(paths.config, 'utf-8'))).toEqual({ logLevel: 'info', plugins: {} });
    expect(readdirSync(paths.data).sort()).toEqual(['aalis.config.yaml', 'logs', 'run', 'secrets.yaml']);
  });

  it('以 .init- 打头的普通文件挡住初始化，目录权限与内容不变', () => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    chmodSync(paths.data, 0o755);
    writeFileSync(join(paths.data, '.init-settings'), 'x');
    expect(() => initDataDir(paths)).toThrow(HostArgsError);
    expect(() => initDataDir(paths)).toThrow('not empty (it contains .init-settings)');
    expect(statSync(paths.data).mode & 0o777).toBe(0o755);
    expect(readdirSync(paths.data)).toEqual(['.init-settings']);
  });

  it('上次初始化断在发布之前留下的临时目录（名字以 .init- 打头）不挡初始化，也不沿用：主配置是 0600 的默认内容，留下的那份不改、不删', () => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    const leftover = join(paths.data, '.init-leftover', 'aalis.config.yaml');
    mkdirSync(dirname(leftover));
    writeFileSync(leftover, 'unfinished');
    chmodSync(leftover, 0o644);
    initDataDir(paths);
    expect(statSync(paths.config).mode & 0o777).toBe(0o600);
    expect(parseYaml(readFileSync(paths.config, 'utf-8'))).toEqual({ logLevel: 'info', plugins: {} });
    expect(readFileSync(leftover, 'utf-8')).toBe('unfinished');
    expect(statSync(leftover).mode & 0o777).toBe(0o644);
    expect(readdirSync(paths.data).sort()).toEqual([
      '.init-leftover',
      'aalis.config.yaml',
      'logs',
      'run',
      'secrets.yaml',
    ]);
  });

  it('两次初始化交叠：第一次写完临时主配置、发布之前，第二次建出了自己的临时主配置、还没写内容：第一次发布出来的是完整的默认内容', () => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    disk.afterWrite = file => {
      if (file === paths.secrets) return;
      disk.afterWrite = undefined;
      disk.paused = true;
      try {
        expect(() => initDataDir(paths)).toThrow('paused');
      } finally {
        disk.paused = false;
      }
    };
    try {
      initDataDir(paths);
    } finally {
      disk.afterWrite = undefined;
    }
    expect(parseYaml(readFileSync(paths.config, 'utf-8'))).toEqual({ logLevel: 'info', plugins: {} });
    expect(readdirSync(paths.data).sort()).toEqual(['aalis.config.yaml', 'logs', 'run', 'secrets.yaml']);
  });

  it('两次初始化交叠：第一次看过主配置不在、列目录之前第二次已经做完：第一次报已初始化，不把刚发布的主配置报成别人的条目', () => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    disk.beforeList = () => {
      disk.beforeList = undefined;
      initDataDir(paths);
    };
    try {
      expect(() => initDataDir(paths)).toThrow('already initialized');
    } finally {
      disk.beforeList = undefined;
    }
    expect(readdirSync(paths.data).sort()).toEqual(['aalis.config.yaml', 'logs', 'run', 'secrets.yaml']);
  });

  it('两次初始化交叠：第一次建密钥文件之前第二次已经做完：第一次报已初始化，第二次发布的主配置不动', () => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    disk.beforeWrite = file => {
      if (file !== paths.secrets) return;
      disk.beforeWrite = undefined;
      initDataDir(paths);
    };
    try {
      expect(() => initDataDir(paths)).toThrow('already initialized');
    } finally {
      disk.beforeWrite = undefined;
    }
    expect(parseYaml(readFileSync(paths.config, 'utf-8'))).toEqual({ logLevel: 'info', plugins: {} });
    expect(readdirSync(paths.data).sort()).toEqual(['aalis.config.yaml', 'logs', 'run', 'secrets.yaml']);
  });

  it('建密钥文件失败、原因不是它已存在（如只读文件系统）：系统给的错原样抛出，不说成那里不是文件', () => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    disk.beforeWrite = file => {
      if (file === paths.secrets)
        throw Object.assign(new Error('EROFS: read-only file system, open'), { code: 'EROFS' });
    };
    try {
      expect(() => initDataDir(paths)).toThrow('EROFS');
    } finally {
      disk.beforeWrite = undefined;
    }
    expect(isDataDirInitialized(paths)).toBe(false);
  });

  it('建出这一次的临时目录之后、写主配置之前，里面出现了同名文件（secrets.yaml 的硬链接）：独占创建失败、报错，不写进那个文件，临时目录照样删掉', () => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    writeFileSync(paths.secrets, 'k: v\n');
    disk.afterMkdtemp = dir => linkSync(paths.secrets, join(dir, 'aalis.config.yaml'));
    try {
      expect(() => initDataDir(paths)).toThrow('EEXIST');
    } finally {
      disk.afterMkdtemp = undefined;
    }
    expect(readFileSync(paths.secrets, 'utf-8')).toBe('k: v\n');
    expect(isDataDirInitialized(paths)).toBe(false);
    expect(readdirSync(paths.data).sort()).toEqual(['logs', 'run', 'secrets.yaml']);
  });

  it('写完临时主配置、发布之前主配置出现了（另一次初始化先做完、已被改过）：报已初始化，不盖掉它，这一次的临时目录不留', () => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    disk.afterWrite = file => {
      if (file === paths.secrets) return;
      disk.afterWrite = undefined;
      writeFileSync(paths.config, 'logLevel: warn\nplugins: {}\n');
    };
    try {
      expect(() => initDataDir(paths)).toThrow(`The data directory is already initialized: ${paths.data}`);
    } finally {
      disk.afterWrite = undefined;
    }
    expect(readFileSync(paths.config, 'utf-8')).toBe('logLevel: warn\nplugins: {}\n');
    expect(readdirSync(paths.data).sort()).toEqual(['aalis.config.yaml', 'logs', 'run', 'secrets.yaml']);
  });

  // 靠权限位制造进不去：root 不受权限位限制，Windows 的 chmod 只切换只读属性
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '数据目录没有搜索权限：isDataDirInitialized 抛出带 EACCES 的错，不当成没初始化',
    () => {
      const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
      writeFileSync(paths.config, 'logLevel: info\nplugins: {}\n');
      chmodSync(paths.data, 0o400);
      try {
        expect(() => isDataDirInitialized(paths)).toThrow(/EACCES/);
      } finally {
        chmodSync(paths.data, 0o700);
      }
    },
  );

  it.each(['state', 'self'])('主配置不在、插件的数据目录（%s）在时拒绝：不往已有的数据上铺一份默认配置', name => {
    const paths = derivePaths(tmp(), '/app', { name: 'aalis' });
    mkdirSync(join(paths.data, name));
    expect(() => initDataDir(paths)).toThrow(`not empty (it contains ${name})`);
    expect(existsSync(paths.secrets)).toBe(false);
  });

  it('安装集的 package.json 坏了也照常初始化', () => {
    const app = tmp();
    writeFileSync(join(app, 'package.json'), '{ not json');
    const paths = derivePaths(join(tmp(), 'h'), app, { name: 'aalis' });
    initDataDir(paths);
    expect(isDataDirInitialized(paths)).toBe(true);
  });

  it('目录里有布局以外的东西时拒绝：不把用户主目录或仓库改成 0700、再往里铺布局', () => {
    const dataDir = tmp();
    chmodSync(dataDir, 0o755);
    writeFileSync(join(dataDir, 'notes.txt'), 'x');
    mkdirSync(join(dataDir, 'src'));
    expect(() => initDataDir(derivePaths(dataDir, '/app', { name: 'aalis' }))).toThrow(
      'not empty (it contains notes.txt, src)',
    );
    expect(statSync(dataDir).mode & 0o777).toBe(0o755);
    expect(existsSync(join(dataDir, 'logs'))).toBe(false);
    expect(existsSync(join(dataDir, 'secrets.yaml'))).toBe(false);
  });
});
