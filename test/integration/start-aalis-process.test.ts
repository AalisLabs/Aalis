import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { acquireInstanceLock, nodeProcessProbe } from '../../packages/runtime/src/instance-lock.js';
import { parseLogLine } from '../../packages/schema-log/src/index.js';

// ════════════════════════════════════════════════════════════
// start — 真实子进程 e2e
//
// start 的编排（文件日志装载时机、宿主服务的提供、信号与退出）在进程内
// 无法单测：它挂全局 fatal handler、最终 process.exit。这里用 tsx 跑 test/fixtures/start-aalis-entry.ts
// （只走 runtime 源码），每个用例一个临时目录，缺省既是 cwd 也经 AALIS_DATA 当数据目录（个别用例另给数据目录或应用名），断言多在进程退出之后看退出码、输出与文件内容，
// 要看运行中变化的在进程活着时轮询，看到了再叫它退出；计时相关的用例都留足余量。
//
// 夹具启动后给自己发终止信号：旧日志轮转为 latest.1.log、文件日志照常写、SIGTERM 与 SIGHUP 优雅退出；另守加载完之后的告警把
// 各插件直接缺的服务点出来。命令行上出现宿主参数之外的参数时报错退出、不启动：带着它照常启动会落进不该进的实例。
// ════════════════════════════════════════════════════════════

const repoRoot = resolve(import.meta.dirname, '..', '..');
const tsxBin = join(repoRoot, 'node_modules', '.bin', 'tsx');
const fixture = join(repoRoot, 'test', 'fixtures', 'start-aalis-entry.ts');
const SENTINEL = 'SENTINEL: daemon log must survive\n';

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function run(cwd: string, argv: string[], env: Record<string, string> = {}, timeoutMs = 12_000): Promise<RunResult> {
  return new Promise((resolveRun, reject) => {
    // detached：让 tsx 包装脚本自成进程组。`.bin/tsx` 会再启动一个真正跑夹具的 node 子进程，超时时
    // 只杀包装层会留下孤儿守护进程（变异验证时实测），必须按进程组整体 SIGKILL。
    // 与进程内测试同一源码映射，避免 runtime 源码搭配陈旧的 core dist。
    // 数据目录取这个临时目录，用户主目录也指到这里：解析一旦回退到 ~/.aalis，也落在临时目录里，不碰开发者自己的实例。
    // 外面环境里的 AALIS_PROFILE 会与 AALIS_DATA 冲突，先去掉，用例显式传的照样生效。
    const inherited: Record<string, string | undefined> = { ...process.env };
    delete inherited.AALIS_PROFILE;
    const childEnv = { ...inherited, HOME: cwd, USERPROFILE: cwd, AALIS_DATA: cwd, ...env };
    const child = spawn(tsxBin, ['--tsconfig', join(repoRoot, 'tsconfig.test.json'), fixture, ...argv], {
      cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => {
      stdout += String(d);
    });
    child.stderr.on('data', d => {
      stderr += String(d);
    });
    // 子进程没有自己退出时，超时杀掉整个进程组，让用例以退出码/信号不符而红，而不是一直阻塞。
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
    child.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, stdout, stderr });
    });
  });
}

function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-start-e2e-'));
  writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
  mkdirSync(join(dir, 'logs'));
  writeFileSync(join(dir, 'logs', 'latest.log'), SENTINEL);
  return dir;
}

const readLog = (dir: string) => readFileSync(join(dir, 'logs', 'latest.log'), 'utf-8');
/** 日志文件的最后一条 */
const lastEntry = (dir: string) => parseLogLine(readLog(dir).split('\n').filter(Boolean).at(-1) as string);
/** 日志文件里有几条「e2e 积压」（见夹具的 AALIS_E2E_BACKLOG） */
const backlogIn = (dir: string, file: string) =>
  readFileSync(join(dir, 'logs', file), 'utf-8').split('e2e 积压').length - 1;
const hasRotated = (dir: string) => existsSync(join(dir, 'logs', 'latest.1.log'));

describe('start 启动与停机（真实子进程）', () => {
  const dirs: string[] = [];
  const project = () => {
    const dir = makeProject();
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('真实启动入口在首次 apply 前完成裁剪和默认值合并，并保存同一份配置', async () => {
    const dir = project();
    writeFileSync(
      join(dir, 'aalis.config.yaml'),
      'logLevel: info\nplugins:\n  e2e-probe:\n    known: 2\n    unknown: true\n    nested:\n      typo: 1\n',
    );
    const r = await run(dir, []);
    expect(r.code).toBe(0);
    expect(r.signal).toBeNull();
    const expected = { known: 2, nested: { filled: 9 } };
    expect(JSON.parse(readFileSync(join(dir, 'first-config.json'), 'utf8'))).toEqual(expected);
    const stored = parse(readFileSync(join(dir, 'aalis.config.yaml'), 'utf8'));
    expect(stored.plugins['e2e-probe']).toEqual(expected);
    expect(r.stderr).toContain('unknown');
    expect(r.stderr).toContain('nested.typo');
  });

  it('加载完插件后配置文件对齐到各键的说明：同步没有要改的值也写上，行尾注释留着', async () => {
    const dir = project();
    // 值已经是规范化后的样子，同步没有要改的：说明只能来自加载完之后的那一次对齐
    writeFileSync(
      join(dir, 'aalis.config.yaml'),
      'logLevel: info\nplugins:\n  e2e-probe:\n    known: 7 # 我留的\n    nested:\n      filled: 9\ndisabledPlugins: []\n',
    );
    const r = await run(dir, []);
    expect(r.code).toBe(0);
    const saved = readFileSync(join(dir, 'aalis.config.yaml'), 'utf8');
    expect(saved.split('\n')[0]).toMatch(/^# /);
    expect(saved).toContain(
      '  e2e-probe:\n    # K\n    known: 7 # 我留的\n    # N\n    nested:\n      # F\n      filled: 9\n' +
        '    # T（填写后移进 secrets.yaml）\n    # token:\n',
    );
  });

  it('配置文件顶层的 logLevel 写成不可选的值：告警并按默认级别输出，不按 debug 全量输出', async () => {
    const dir = project();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: warning\nplugins: {}\n');
    const r = await run(dir, []);
    expect(r.code).toBe(0);
    const warning =
      '配置项 logLevel 的值 "warning" 不可用：不是可选值（"debug"、"info"、"warn"、"error"）之一，按默认值处理';
    expect(r.stderr).toContain(warning);
    const entries = readLog(dir)
      .trim()
      .split('\n')
      .map(line => JSON.parse(line.slice(line.indexOf(' ') + 1)) as { level: string; message: string });
    expect(entries).toContainEqual(expect.objectContaining({ level: 'warn', message: warning }));
    // 默认级别是 info：启动日志照常写，core 与配置同步的 debug 一条都不写
    expect(entries.map(e => e.level)).toContain('info');
    expect(entries.map(e => e.level)).not.toContain('debug');
  });

  it('配置文件顶层的 logLevel 管着 App 的日志器：写 debug 时 core 的 debug 日志也进日志文件', async () => {
    const dir = project();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: debug\nplugins: {}\n');
    const r = await run(dir, []);
    expect(r.code).toBe(0);
    const levels = readLog(dir)
      .trim()
      .split('\n')
      .map(line => (JSON.parse(line.slice(line.indexOf(' ') + 1)) as { level: string }).level);
    expect(levels).toContain('debug');
  });

  it('stopTimeoutSeconds 写成不是数字的值：告警写明按默认值处理，停完 exit 0', async () => {
    const dir = project();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nstopTimeoutSeconds: soon\nplugins: {}\n');
    const r = await run(dir, []);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('配置项 stopTimeoutSeconds 的值 "soon" 不可用：期望有限数值，得到 string，按默认值处理');
  });

  // 配置只收纯数据：YAML 能写出的别的值（.inf、带 !! 标签的值）读入就拒，不等到写回文件时被写成别的东西
  it.each([
    [
      '核心键写成 .inf',
      'aalis.config.yaml',
      'logLevel: info\nstopTimeoutSeconds: .inf\nplugins: {}\n',
      'The config value at "stopTimeoutSeconds" is not plain data: Infinity',
    ],
    [
      '插件配置里带 !!timestamp 标签的值',
      'aalis.config.yaml',
      'logLevel: info\nplugins:\n  e2e-probe:\n    since: !!timestamp 2020-01-01\n',
      'The config value at "plugins.e2e-probe.since" is not plain data: Date',
    ],
    [
      '密钥文件里带 !!set 标签的值',
      'secrets.yaml',
      'e2e-probe.token: !!set { a, b }\n',
      'Cannot accept the contents of secrets.yaml: The config value at "e2e-probe.token" is not plain data: Set',
    ],
  ])('%s：一行报错点名位置与种类后 exit 1，不带调用栈，不起插件，文件不改', async (_label, file, text, message) => {
    const dir = project();
    writeFileSync(join(dir, file), text);
    const r = await run(dir, []);
    expect(r.code, r.stderr).toBe(1);
    expect(r.stderr).toContain(`[aalis] ${message}\n`);
    expect(r.stderr).not.toMatch(/^\s+at /m);
    expect(readFileSync(join(dir, file), 'utf8')).toBe(text);
    expect(existsSync(join(dir, 'first-config.json'))).toBe(false);
  });

  it.each([
    [['probe', 'a'], 'probe'],
    [['--data', '.', 'status'], 'status'],
  ])('命令行上有宿主参数之外的参数（%j）：报错 exit 2，不启动，不取实例锁，不碰 logs/latest.log', async (argv, unknown) => {
    const dir = project();
    const r = await run(dir, argv);
    expect(r.signal).toBeNull();
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(
      `Unknown argument ${unknown}: the start command takes --data, --profile, --init, --service`,
    );
    expect(readLog(dir)).toBe(SENTINEL);
    expect(hasRotated(dir)).toBe(false);
    expect(existsSync(join(dir, 'run'))).toBe(false);
    expect(existsSync(join(dir, 'first-config.json'))).toBe(false);
  });

  it('显式 argv: [] 压过命令行参数；旧日志轮转为 latest.1.log、照常写文件日志，宿主提供插件来源与配置文档、它的服务都是独占登记，SIGTERM 优雅退出', async () => {
    const dir = project();
    writeFileSync(
      join(dir, 'aalis.config.yaml'),
      'logLevel: info\nplugins:\n  e2e-probe:\n    known: 3\n    stale: 1\nservicePreferences:\n  commands: e2e-probe\n',
    );
    // 命令行上有会报错的参数，但宿主显式传了 []：照常启动——命令行为空时测不出这条优先级
    const r = await run(dir, ['probe'], { AALIS_E2E_ARGV: '' });
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    const log = readLog(dir);
    expect(log).not.toContain(SENTINEL.trim());
    expect(readFileSync(join(dir, 'logs', 'latest.1.log'), 'utf-8')).toBe(SENTINEL);
    expect(log).toContain('插件已激活: e2e-probe');
    expect(log).toContain('已停止');
    // 文件日志开头三行是宿主记的版本，自上而下：宿主、core、内核
    const versionOf = (pkg: string) =>
      (JSON.parse(readFileSync(join(repoRoot, 'packages', pkg, 'package.json'), 'utf8')) as { version: string })
        .version;
    expect(log.split('\n', 3).map(line => parseLogLine(line)?.message)).toEqual([
      `Aalis Runtime ${versionOf('runtime')}`,
      `Aalis Core ${versionOf('core')}`,
      `Aalis Kernel ${versionOf('kernel')}`,
    ]);
    // 宿主在根上提供了 plugin-source：重扫可调，插件都已注册，新登记名单为空；经它登记的插件答得出是经它加载的
    expect(JSON.parse(readFileSync(join(dir, 'rescan.json'), 'utf8'))).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, 'loaded.json'), 'utf8'))).toBe(true);
    // 这里传入的加载器没有 reload：宿主不提供换代码的入口
    expect(JSON.parse(readFileSync(join(dir, 'reloaded.json'), 'utf8'))).toBeNull();
    // 宿主在根上提供了 host-config（插件读到的是规范化后的文档），并应用了文档里的服务偏好；host-logs 的实时接着日志中枢，
    // 历史读的是本轮的日志文件
    expect(JSON.parse(readFileSync(join(dir, 'host.json'), 'utf8'))).toEqual({
      probeConfig: { known: 3, nested: { filled: 9 } },
      preferred: 'e2e-probe',
      liveLogs: true,
      recentLogs: true,
    });
    // 宿主在根上提供的服务都是独占登记：再登记一个同名的提供者被拒，插件抢不走
    expect(JSON.parse(readFileSync(join(dir, 'exclusive.json'), 'utf8'))).toEqual([
      'host-paths',
      'host-logs',
      'host-config',
      'host-restart',
      'host-shutdown',
      'plugin-source',
    ]);
    // 配置同步裁掉 schema 外字段、回填默认值后落盘，服务偏好随文档写回，不被裁
    const saved = readFileSync(join(dir, 'aalis.config.yaml'), 'utf8');
    expect(saved).toContain('filled: 9');
    expect(saved).not.toContain('stale');
    expect(saved).toContain('servicePreferences:\n  commands: e2e-probe\n');
  });

  it('给 start 传 configSync.trimUnknownFields: false：配置文件里 schema 之外的字段留着，默认值照常回填', async () => {
    const dir = project();
    writeFileSync(
      join(dir, 'aalis.config.yaml'),
      'logLevel: info\nplugins:\n  e2e-probe:\n    known: 3\n    stale: 1\n',
    );
    const r = await run(dir, [], { AALIS_E2E_KEEP_UNKNOWN: '1' });
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    const saved = readFileSync(join(dir, 'aalis.config.yaml'), 'utf8');
    expect(saved).toContain('stale: 1');
    expect(saved).toContain('filled: 9');
  });

  it.each([
    ['SIGTERM', '前台', []],
    ['host-shutdown', '前台', []],
    ['host-shutdown', '以 --service 运行', ['--service']],
  ] as const)(
    '%s 引起的停机（%s）等到配置的上限（stopTimeoutSeconds）还没停完：记下还在关的插件，写完日志照常 exit 0，不等清理做完',
    async (signal, _label, argv) => {
      const dir = project();
      writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nstopTimeoutSeconds: 1\nplugins: {}\n');
      // 插件的清理要一分钟：等它的话到这里的时限也退不出来
      const r = await run(dir, [...argv], { AALIS_E2E_SLOW_MS: '60000', AALIS_E2E_SIGNAL: signal }, 20_000);
      expect(r.signal).toBeNull();
      expect(r.code).toBe(0);
      expect(readLog(dir)).toContain(
        '停机等了 1 秒还没做完，不再等。还在关的插件：e2e-probe（自己的初始化、撤回或清理没返回）',
      );
    },
    30_000,
  );

  it('有插件的初始化满 30 秒还没返回：日志里点出它，等它返回后照常启动完、停机', async () => {
    const dir = project();
    // 内联插件 e2e-slow 的初始化要 32 秒，启动等它
    const r = await run(dir, [], { AALIS_E2E_APPLY_MS: '32000' }, 50_000);
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    // 恰好一条、点的是 e2e-slow：接上了，只接了一次；这 32 秒里一直在等依赖的那几个插件不点
    const log = readLog(dir);
    expect(log.split('的初始化过了 30 秒还没返回，仍在等')).toHaveLength(2);
    expect(log).toContain('插件 \\"e2e-slow\\" 的初始化过了 30 秒还没返回，仍在等');
  }, 60_000);

  it('启动途中（有插件还在初始化）手改配置文件：不等启动完，当场按新配置重载', async () => {
    const dir = project();
    // e2e-slow 的初始化要 4 秒多，开始 600 毫秒后配置文件里 e2e-probe 的 known 从外面改成 8
    const r = await run(dir, [], { AALIS_E2E_APPLY_MS: '4000', AALIS_E2E_EDIT_KNOWN: '8' }, 30_000);
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    const applies = readFileSync(join(dir, 'applies.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as unknown);
    // e2e-probe 第二次初始化读到改后的值，那时 start 还没返回
    expect(applies).toEqual([
      { known: 7, started: false },
      { known: 8, started: false },
    ]);
    expect(existsSync(join(dir, 'started.1')), '前提：之后照常启动完').toBe(true);
  }, 45_000);

  it('SIGHUP（关掉所在的终端时 shell 发给前台作业）与 SIGTERM 一样走完停机：关闭日志落盘、放掉实例锁，exit 0', async () => {
    const dir = project();
    const r = await run(dir, [], { AALIS_E2E_SIGNAL: 'SIGHUP' });
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    expect(readLog(dir)).toContain('已停止');
    expect(r.stderr).not.toContain('to quit now');
    expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
  });

  it('插件经宿主的 host-shutdown 请求关机：与 SIGTERM 一样走完停机，关闭日志落盘、放掉实例锁，exit 0', async () => {
    const dir = project();
    const r = await run(dir, [], { AALIS_E2E_SIGNAL: 'host-shutdown' });
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    expect(readLog(dir)).toContain('已停止');
    expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
  });

  it.each([
    'SIGTERM',
    'SIGINT',
    'SIGHUP',
    'host-shutdown',
  ])('启动途中（插件还在激活）收到 %s 同样走完停机：插件收尾执行、关闭日志落盘、放掉实例锁，exit 0', async when => {
    const dir = project();
    const r = await run(dir, [], { AALIS_E2E_STARTUP_SIGNAL: when });
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    expect(existsSync(join(dir, 'disposed'))).toBe(true);
    expect(readLog(dir)).toContain('已停止');
    expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
    // 停机已开始：start 不返回
    expect(existsSync(join(dir, 'started.1'))).toBe(false);
  });

  // EIO：终端已挂断；EPIPE：输出接在管道上而读端已走。以 --service 运行时停完以 75 退出，交给服务管理器重新启动进程
  it.each([
    ['', 'EIO', 0, ''],
    ['', 'EPIPE', 0, ''],
    ['（以 --service 运行）', 'EIO', 75, '--service'],
    ['（以 --service 运行）', 'EPIPE', 75, '--service'],
  ])('stdout 写出错%s，错误码 %s：与 SIGHUP 一样走完停机，exit %i', async (_label, code, exit, argv) => {
    const dir = project();
    const r = await run(dir, [], { AALIS_E2E_ARGV: argv, AALIS_E2E_OUTPUT_ERROR: code });
    expect(r.signal).toBeNull();
    expect(r.code).toBe(exit);
    expect(readLog(dir)).toContain('已停止');
    expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
  });

  it('未处理的拒绝原因打印不出（自定义检查函数抛错）：崩溃记录照样写进日志文件，exit 1', async () => {
    const dir = project();
    const r = await run(dir, [], { AALIS_E2E_REJECT: '1', AALIS_E2E_SIGNAL: '' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Unhandled promise rejection: (error value could not be printed)');
    expect(readLog(dir)).toContain('Unhandled promise rejection: (error value could not be printed)');
  });

  it('同一拍里两个未处理的拒绝：两个都打印，原因里的控制字符写成 \\xNN，两条崩溃记录都在日志文件里、按先后排，exit 1', async () => {
    const dir = project();
    const r = await run(dir, [], { AALIS_E2E_REJECT: 'twice', AALIS_E2E_SIGNAL: '' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Unhandled promise rejection: Error: e2e 头一个');
    // 原因可以带着外面来的文字：其中的转义序列不交给终端执行
    expect(r.stderr).toContain('Unhandled promise rejection: Error: e2e 后一个\\x1b]0;标题\\x07');
    expect(r.stderr).not.toContain('\x1b');
    expect(readLog(dir)).toMatch(/Error: e2e 头一个[\s\S]*Error: e2e 后一个/);
  });

  it('停机途中插件的收尾留下未处理的拒绝：停机的退出不抢在前面，崩溃记录是日志文件的最后一行，exit 1', async () => {
    const dir = project();
    const r = await run(dir, [], { AALIS_E2E_DISPOSE_REJECT: '1' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Unhandled promise rejection: Error: e2e 收尾时漏接');
    const last = lastEntry(dir);
    expect(last?.message).toContain('Unhandled promise rejection: Error: e2e 收尾时漏接');
  });

  it('以 --service 运行、重启的停机途中插件的收尾留下未处理的拒绝：重启的退出同样不抢在前面，崩溃记录是日志文件的最后一行，exit 1', async () => {
    const dir = project();
    const r = await run(dir, ['--service'], { AALIS_E2E_MODE: 'restart', AALIS_E2E_DISPOSE_REJECT: '1' });
    expect(r.code).toBe(1);
    const last = lastEntry(dir);
    expect(last?.message).toContain('Unhandled promise rejection: Error: e2e 收尾时漏接');
  });

  it('停机走完、向父进程的回报还没落定时出了未捕获的异常：停机的退出同样不抢在前面，崩溃记录是日志文件的最后一行，exit 1', async () => {
    const dir = project();
    const r = await run(dir, [], { AALIS_E2E_STARTUP_SIGNAL: 'host-shutdown', AALIS_E2E_READY_THROW: '1' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Uncaught exception: Error: e2e 回报途中');
    const last = lastEntry(dir);
    expect(last?.message).toContain('Uncaught exception: Error: e2e 回报途中');
  });

  it('崩溃记录长过文件一次写入的长度、这期间还在记日志：崩溃记录没被别的日志插断，是日志文件的最后一行', async () => {
    const dir = project();
    const r = await run(dir, [], { AALIS_E2E_REJECT: 'long', AALIS_E2E_SIGNAL: '' }, 30_000);
    expect(r.code).toBe(1);
    const entries = readLog(dir).split('\n').filter(Boolean).map(parseLogLine);
    // 被插断的话，插进来的那条与崩溃记录的前后两半都读不成一条
    expect(entries.filter(entry => entry === null)).toEqual([]);
    expect(entries.at(-1)?.message === `Unhandled promise rejection: ${'x'.repeat(8 * 1024 * 1024)}`).toBe(true);
  }, 45_000);

  it('以 --service 运行、写出错引起的停机途中又收到 SIGTERM：走完停机，退出码按先来的那次（75）', async () => {
    const dir = project();
    // 插件的清理要 500 毫秒：SIGTERM 到的时候写出错引起的停机还没做完，两边的后续都接在同一次停机上
    const r = await run(dir, [], {
      AALIS_E2E_ARGV: '--service',
      AALIS_E2E_OUTPUT_ERROR: 'EPIPE',
      AALIS_E2E_SIGNAL: 'SIGTERM',
      AALIS_E2E_SLOW_MS: '500',
    });
    expect(r.signal).toBeNull();
    expect(r.code).toBe(75);
    expect(readLog(dir)).toContain('已停止');
  });

  // ENOSPC：输出重定向到写满的磁盘
  it('stdout 报别的写错误只丢掉这次输出，照常运行，收到 SIGTERM 时走完停机', async () => {
    const dir = project();
    const r = await run(dir, [], {
      AALIS_E2E_OUTPUT_ERROR: 'ENOSPC',
      AALIS_E2E_SIGNAL: 'SIGTERM',
    });
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain('Uncaught exception');
    // 停机是 SIGTERM 引起的，不是写出错引起的
    const log = readLog(dir);
    expect(log).toContain('e2e 写出错已处理');
    expect(log.indexOf('正在停止')).toBeGreaterThan(log.indexOf('e2e 写出错已处理'));
    expect(log).toContain('已停止');
  });

  it('Ctrl+C（SIGINT）开始停机时提示一次要立即退出改按 Ctrl+\\，停机途中再来的 SIGINT（npm start 一次 Ctrl+C 送来两个）不打断停机、不重复提示，exit 0', async () => {
    const dir = project();
    const r = await run(dir, [], { AALIS_E2E_SIGNAL: 'SIGINT,SIGINT' });
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    expect(r.stderr.split('[aalis] Shutting down; press Ctrl+\\ to quit now without waiting.')).toHaveLength(2);
    expect(readLog(dir)).toContain('已停止');
  });

  it('加载完仍在等 required 服务的插件各告警一句，点名没有提供者的服务', async () => {
    const dir = project();
    const r = await run(dir, [], { AALIS_E2E_APPLY_MS: '0' });
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    // 文件日志一行一条：前缀之后是 JSON
    const said = readLog(dir)
      .trim()
      .split('\n')
      .map(line => JSON.parse(line.slice(line.indexOf(' ') + 1)) as { level: string; scope: string; message: string })
      .filter(entry => entry.scope === 'aalis' && /^插件 "e2e-(orphan|middle|chained)"/.test(entry.message))
      .map(({ level, message }) => `${level} ${message}`);
    expect(said).toEqual([
      'warn 插件 "e2e-orphan" 依赖未满足，未激活：缺少服务 e2e-missing-svc',
      'warn 插件 "e2e-middle" 依赖未满足，未激活：缺少服务 e2e-broken-svc',
      'warn 插件 "e2e-chained" 依赖未满足，未激活：缺少服务 e2e-middle-svc',
    ]);
  });

  // 数据目录里的插件包由 plugin-custom-plugins 经插件来源的 addDirectory 装载：夹具带上真的 plugin-custom-plugins 与只够它用的存储替身
  describe('数据目录 self/custom-plugins 下的插件包', () => {
    /** 写一个插件包：每次激活留一个文件（内容是进程号），按文件出现认出跑的是哪一版 */
    const pluginPackage = (dir: string, name: string, version: string): void => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'index.js', keywords: ['aalis-plugin'] }),
      );
      writeFileSync(
        join(dir, 'index.js'),
        "import { writeFileSync } from 'node:fs';\n" +
          `export default { name: '${name}', apply() { writeFileSync('${name}-${version}', String(process.pid)); } };\n`,
      );
    };
    const appeared = (dir: string, file: string) =>
      expect.poll(() => existsSync(join(dir, file)), { timeout: 10_000 }).toBe(true);
    // 不自发信号：进程一直跑到用例给它发终止信号；中途断言不过时由 run 的时限收掉
    const env = { AALIS_E2E_PLUGINS_DIR: '1', AALIS_E2E_SIGNAL: '' };

    it('启动时已在的：装载，排在宿主的加载器交来的之后，不当成变了的再导入一遍', async () => {
      const dir = project();
      pluginPackage(join(dir, 'self', 'custom-plugins', 'mine'), 'zz-self', 'v1');
      const exited = run(dir, [], env, 25_000);
      try {
        await appeared(dir, 'zz-self-v1');
        // 夹具在 start 返回之后写的最后一个文件
        await appeared(dir, 'exclusive.json');
        process.kill(Number(readFileSync(join(dir, 'zz-self-v1'), 'utf-8')), 'SIGTERM');
      } finally {
        await exited;
      }
      const r = await exited;
      expect(r.signal).toBeNull();
      expect(r.code).toBe(0);
      const log = readLog(dir);
      expect(log).toContain('发现 3 个插件');
      expect(log).toContain('热加载插件: zz-self');
      expect(log).not.toContain('变了，重新导入');
    }, 40_000);

    it('启动之后放进去的：当场装载，构建产物变了换新，文件夹删了卸下', async () => {
      const dir = project();
      const late = join(dir, 'self', 'custom-plugins', 'late');
      const exited = run(dir, [], env, 25_000);
      try {
        await appeared(dir, 'exclusive.json');
        pluginPackage(late, 'zz-late', 'v1');
        await appeared(dir, 'zz-late-v1');
        pluginPackage(late, 'zz-late', 'v2');
        await appeared(dir, 'zz-late-v2');
        rmSync(late, { recursive: true });
        await expect.poll(() => readLog(dir), { timeout: 10_000 }).toContain('插件已卸载: zz-late');
        process.kill(Number(readFileSync(join(dir, 'zz-late-v2'), 'utf-8')), 'SIGTERM');
      } finally {
        await exited;
      }
      const r = await exited;
      expect(r.signal).toBeNull();
      expect(r.code).toBe(0);
      const log = readLog(dir);
      expect(log).toContain('热加载插件: zz-late');
      expect(log).toContain('里的插件 \\"zz-late\\" 变了，重新导入');
      expect(log).toContain('里已没有插件 \\"zz-late\\"，卸下');
    }, 40_000);

    it('不带 plugin-custom-plugins：宿主自己不装载这个目录', async () => {
      const dir = project();
      pluginPackage(join(dir, 'self', 'custom-plugins', 'mine'), 'zz-self', 'v1');
      const r = await run(dir, []);
      expect(r.code).toBe(0);
      expect(existsSync(join(dir, 'zz-self-v1'))).toBe(false);
      expect(readLog(dir)).toContain('发现 1 个插件');
    });
  });
});

describe('start 数据目录（真实子进程）', () => {
  const dirs: string[] = [];
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-data-e2e-'));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('数据目录没初始化：说明怎样初始化后 exit 1，不创建空的家、不写任何文件', async () => {
    const dir = tempDir();
    const r = await run(dir, []);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`The data directory is not initialized: ${dir}`);
    expect(r.stderr).toContain('--init');
    expect(existsSync(join(dir, 'aalis.config.yaml'))).toBe(false);
    expect(existsSync(join(dir, 'logs'))).toBe(false);
    expect(existsSync(join(dir, 'first-config.json'))).toBe(false);
  });

  it('--init：建数据目录（0700）、主配置与空的 secrets.yaml（0600）后退出，不加载插件；随后能正常启动', async () => {
    const dir = tempDir();
    const dataDir = join(dir, 'data');
    const r = await run(dir, ['--init'], { AALIS_DATA: dataDir });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`Initialized the data directory: ${dataDir}`);
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dataDir, 'secrets.yaml')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dataDir, 'secrets.yaml'), 'utf-8')).toBe('');
    expect(parse(readFileSync(join(dataDir, 'aalis.config.yaml'), 'utf-8'))).toEqual({
      logLevel: 'info',
      plugins: {},
    });
    // 只建宿主自己用的三个目录；放插件数据的各处由提供存储的插件建
    expect(readdirSync(dataDir).sort()).toEqual(['aalis.config.yaml', 'logs', 'run', 'secrets.yaml']);
    expect(existsSync(join(dir, 'first-config.json'))).toBe(false);
    rmSync(join(dir, 'gen.txt'));
    const started = await run(dir, [], { AALIS_DATA: dataDir });
    expect(started.code).toBe(0);
    expect(readFileSync(join(dataDir, 'logs', 'latest.log'), 'utf-8')).toContain('已停止');
  }, 30_000);

  it('--init 不识别系统语言：安装集里有 plugin-i18n 时插件段照样为空', async () => {
    const dir = tempDir();
    const dataDir = join(dir, 'data');
    const app = join(dir, 'install');
    const i18n = join(app, 'node_modules', '@aalis', 'plugin-i18n');
    mkdirSync(i18n, { recursive: true });
    writeFileSync(join(app, 'package.json'), '{"name":"x","private":true,"dependencies":{"@aalis/plugin-i18n":"*"}}');
    writeFileSync(
      join(i18n, 'package.json'),
      '{"name":"@aalis/plugin-i18n","keywords":["aalis-plugin"],"main":"index.js"}',
    );
    writeFileSync(join(i18n, 'index.js'), 'export default {};\n');
    const r = await run(dir, ['--init'], {
      AALIS_E2E_MODE: 'default-loader',
      AALIS_E2E_APP_DIR: app,
      AALIS_DATA: dataDir,
      LC_ALL: 'zh_CN.UTF-8',
    });
    expect(r.code).toBe(0);
    expect(parse(readFileSync(join(dataDir, 'aalis.config.yaml'), 'utf-8')).plugins).toEqual({});
  }, 30_000);

  // 靠权限位制造进不去：root 不受权限位限制，Windows 的 chmod 只切换只读属性
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '数据目录进不去（没有搜索权限）：启动与 --init 都报出是哪个目录、系统给的原因后 exit 1，不说成没初始化',
    async () => {
      const dir = tempDir();
      const dataDir = join(dir, 'data');
      mkdirSync(dataDir);
      writeFileSync(join(dataDir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
      chmodSync(dataDir, 0o400);
      try {
        const r = await run(dir, [], { AALIS_DATA: dataDir });
        expect(r.code).toBe(1);
        expect(r.stderr).toContain(`[aalis] Cannot read the data directory ${dataDir}: EACCES`);
        expect(r.stderr).not.toContain('not initialized');
        expect(r.stderr).not.toMatch(/^\s+at /m);
        rmSync(join(dir, 'gen.txt'));
        const init = await run(dir, ['--init'], { AALIS_DATA: dataDir });
        expect(init.code).toBe(1);
        expect(init.stderr).toContain(`EACCES: permission denied, stat '${join(dataDir, 'aalis.config.yaml')}'`);
        expect(init.stderr).not.toMatch(/^\s+at /m);
      } finally {
        chmodSync(dataDir, 0o700);
      }
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '默认加载器的安装集进不去（没有搜索权限）：报出是哪个目录、系统给的原因后 exit 1，不说成没有 package.json',
    async () => {
      const dir = tempDir();
      writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
      const app = join(dir, 'install');
      mkdirSync(app);
      writeFileSync(join(app, 'package.json'), '{"name":"x","private":true}');
      chmodSync(app, 0o400);
      try {
        const r = await run(dir, [], { AALIS_E2E_MODE: 'default-loader', AALIS_E2E_APP_DIR: app });
        expect(r.code).toBe(1);
        expect(r.stderr).toContain(`[aalis] Cannot read the install directory ${app}: EACCES`);
        expect(r.stderr).not.toContain('has no package.json');
        expect(r.stderr).not.toMatch(/^\s+at /m);
      } finally {
        chmodSync(app, 0o700);
      }
    },
    30_000,
  );

  it('--init 遇到已初始化的数据目录：拒绝并 exit 1，不覆盖', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: warn\nplugins: {}\n');
    const r = await run(dir, ['--init']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('already initialized');
    expect(r.stderr).not.toMatch(/^\s+at /m);
    expect(readFileSync(join(dir, 'aalis.config.yaml'), 'utf-8')).toBe('logLevel: warn\nplugins: {}\n');
  });

  it('--data 压过 AALIS_DATA，相对路径按启动时的 cwd 解析', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'other'));
    writeFileSync(join(dir, 'other', 'aalis.config.yaml'), 'logLevel: info\nplugins:\n  e2e-probe:\n    known: 5\n');
    const r = await run(dir, ['--data', 'other'], { AALIS_DATA: join(dir, 'missing') });
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'first-config.json'), 'utf8')).known).toBe(5);
  });

  it('没传 appDir：解析数据目录之前报错，exit 2，不写文件、不取实例锁', async () => {
    const dir = makeProject();
    dirs.push(dir);
    const r = await run(dir, [], { AALIS_E2E_MODE: 'no-app-dir' });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('start() is missing appDir');
    expect(readLog(dir)).toBe(SENTINEL);
    expect(existsSync(join(dir, 'run'))).toBe(false);
    expect(existsSync(join(dir, 'first-config.json'))).toBe(false);
  });

  it('默认加载器的安装集里没有 package.json：说明 appDir 要指向哪里后 exit 1，不带着零个插件启动', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    const app = join(dir, 'install');
    mkdirSync(app);
    const r = await run(dir, [], { AALIS_E2E_MODE: 'default-loader', AALIS_E2E_APP_DIR: app });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`The install directory ${app} has no package.json`);
    expect(r.stderr).toContain('appDir');
    expect(existsSync(join(dir, 'logs', 'latest.log'))).toBe(false);
    // 安装集有 package.json 就照常启动，一个插件都没有也一样
    writeFileSync(join(app, 'package.json'), '{"name":"x","private":true}');
    rmSync(join(dir, 'gen.txt'));
    const ok = await run(dir, [], { AALIS_E2E_MODE: 'default-loader', AALIS_E2E_APP_DIR: app });
    expect(ok.code).toBe(0);
    expect(readFileSync(join(dir, 'logs', 'latest.log'), 'utf-8')).toContain('已停止');
    // 默认加载器能重新导入：换代码的入口在，不是经它加载的包交回 false
    expect(JSON.parse(readFileSync(join(dir, 'reloaded.json'), 'utf8'))).toBe(false);
  }, 30_000);

  /** 以本测试进程为持有者写一份活着的锁：pid 在、开机与进程启动标识都是真的 */
  const liveLock = (dir: string, handoffToken = 'not-handed-over') => {
    mkdirSync(join(dir, 'run'), { recursive: true });
    const startId = nodeProcessProbe.startId(process.pid);
    const bootId = nodeProcessProbe.bootId();
    writeFileSync(
      join(dir, 'run', 'instance.4.lock'),
      JSON.stringify({
        pid: process.pid,
        ...(startId ? { startId } : {}),
        ...(bootId ? { bootId } : {}),
        handoffHash: createHash('sha256').update(handoffToken).digest('hex'),
      }),
    );
  };

  it('实例锁被活着的实例占着：报占用者后 exit 1，不轮转、不写正在用的日志', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    mkdirSync(join(dir, 'logs'));
    writeFileSync(join(dir, 'logs', 'latest.log'), SENTINEL);
    liveLock(dir);
    const r = await run(dir, []);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('An instance is already running');
    expect(r.stderr).toContain(`: pid ${process.pid} (lock file`);
    expect(r.stderr).toContain(join(dir, 'run', 'instance.4.lock'));
    // 判不了的几种情形都要提到：容器被强杀后在同一次开机内重启，新进程在另一个 pid 命名空间里
    expect(r.stderr).toContain('or a container was killed and restarted within the same boot');
    expect(readFileSync(join(dir, 'logs', 'latest.log'), 'utf-8')).toBe(SENTINEL);
    expect(existsSync(join(dir, 'logs', 'latest.1.log'))).toBe(false);
    expect(readdirSync(join(dir, 'run'))).toEqual(['instance.4.lock']);
  });

  it('以 --service 启动而锁被占：说明锁被占着、这算正常退出后 exit 0，服务管理器不会反复重新启动进程', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    liveLock(dir);
    const r = await run(dir, ['--service']);
    expect(r.code).toBe(0);
    expect(r.signal).toBeNull();
    expect(r.stderr).toContain('An instance is already running');
    expect(r.stderr).toContain('Started as a service, so this counts as a normal exit');
  });

  // 靠权限位制造写不进：root 不受权限位限制，Windows 的 chmod 只切换只读属性
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '取不了实例锁（run/ 写不进去）：一行说明后 exit 1，不往下启动',
    async () => {
      const dir = tempDir();
      writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
      mkdirSync(join(dir, 'run'), { mode: 0o500 });
      try {
        const r = await run(dir, []);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain(`Cannot acquire the instance lock in ${join(realpathSync.native(dir), 'run')}`);
        expect(existsSync(join(dir, 'logs', 'latest.log'))).toBe(false);
      } finally {
        chmodSync(join(dir, 'run'), 0o700);
      }
    },
  );

  it('/restart 经重启策略交接实例锁：第二代接手、令牌不留在环境里，第一代退出后只剩第二代持锁', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    // 第一代请求重启、启动第二代进程（继承本测试给的管道，run 会等到两代都退出）
    const r = await run(dir, [], { AALIS_E2E_MODE: 'restart' }, 30_000);
    expect(r.code).toBe(0);
    expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('2');
    // 第一代停完了：等第二代报就绪才退出，第二代启动时它还在
    expect(readFileSync(join(dir, 'gen1-alive.txt'), 'utf-8')).toBe('true');
    expect(JSON.parse(readFileSync(join(dir, 'lock.json'), 'utf8'))).toEqual({
      handoffInEnv: false,
      locks: ['instance.2.lock'],
      selfHolds: true,
    });
    expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
  }, 45_000);

  it('/restart 时第一代停完之后还排着一大批没写的日志：都写进它这一轮的文件才启动第二代，第二代那一轮的文件里没有', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    // 两万条要写一两秒，比第二代起来、轮转日志久：不等它们写完就启动第二代的话，后写的落进第二代那一轮的文件
    const r = await run(dir, [], { AALIS_E2E_MODE: 'restart', AALIS_E2E_BACKLOG: '20000' }, 45_000);
    expect(r.code).toBe(0);
    expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('2');
    expect([backlogIn(dir, 'latest.1.log'), backlogIn(dir, 'latest.log')]).toEqual([20000, 0]);
  }, 60_000);

  it('/restart 的第一代放开日志文件、等排着的写完时出了未捕获的异常：不启动第二代，崩溃记录是日志文件的最后一行，exit 1', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    const r = await run(
      dir,
      [],
      { AALIS_E2E_MODE: 'restart', AALIS_E2E_BACKLOG: '20000', AALIS_E2E_BACKLOG_THROW: '1' },
      45_000,
    );
    expect(r.code).toBe(1);
    expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('1');
    const last = lastEntry(dir);
    expect(last?.message).toContain('Uncaught exception: Error: e2e 放开日志文件途中出错');
    // 排着的都写完了才写崩溃记录、退出，一条不丢
    expect(backlogIn(dir, 'latest.log')).toBe(20000);
  }, 60_000);

  it('/restart 的第一代放开日志文件、等排着的写完时收到终止信号，停机退出之前又出了未捕获的异常：没启动第二代，日志文件还是它的，崩溃记录写在最后一行，exit 1', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    const r = await run(
      dir,
      [],
      {
        AALIS_E2E_MODE: 'restart',
        AALIS_E2E_BACKLOG: '20000',
        AALIS_E2E_BACKLOG_THROW: 'SIGTERM',
        AALIS_E2E_READY_THROW: '2',
      },
      45_000,
    );
    expect(r.code).toBe(1);
    expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('1');
    const last = lastEntry(dir);
    expect(r.stderr, '前提：退出之前出了未捕获的异常').toContain('e2e 回报途中');
    expect(last?.message).toContain('Uncaught exception: Error: e2e 回报途中');
  }, 60_000);

  it.each([
    ['再记一条日志', 'log', 0, 'e2e 第一代迟到的日志'],
    ['出了未处理的拒绝', 'reject', 1, 'Unhandled promise rejection'],
  ])(
    '/restart 把数据目录交给第二代之后第一代%s：只打到终端，不写进第二代那一轮的日志文件',
    async (_what, late, code, text) => {
      const dir = tempDir();
      writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
      // 第二代启动要 1.5 秒：它轮转完日志之后，第一代还在等它报就绪
      const r = await run(
        dir,
        [],
        { AALIS_E2E_MODE: 'restart', AALIS_E2E_APPLY_MS: '1500', AALIS_E2E_LATE: late },
        30_000,
      );
      expect(r.code).toBe(code);
      expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('2');
      expect(existsSync(join(dir, 'gen1-late')), '前提：第二代轮转之后第一代还在').toBe(true);
      expect(r.stderr).toContain(text);
      // 第二代走完了自己的停机：这一轮的文件里只有它自己的日志
      expect(readLog(dir)).toContain('已停止');
      expect(readLog(dir)).not.toContain(text);
    },
    45_000,
  );

  it('/restart 时第一代等到上限还没停完：启动第二代后退出；第二代等它退出时放了锁才取锁，照常持锁运行', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nstopTimeoutSeconds: 1\nplugins: {}\n');
    // 两代的插件清理都要一分钟：第一代的重启、第二代收到终止信号后的停机都只等 1 秒。第一代发起第二代之后退出得慢（多活 3 秒，
    // 这段时间锁还是它的）：第二代早就起来了，要等到它放了锁才取锁
    const r = await run(
      dir,
      [],
      { AALIS_E2E_MODE: 'restart', AALIS_E2E_SLOW_MS: '60000', AALIS_E2E_LINGER_MS: '3000' },
      30_000,
    );
    expect(r.code).toBe(0);
    expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('2');
    expect(readFileSync(join(dir, 'gen1-alive.txt'), 'utf-8'), '前提：第二代启动时第一代还没退出').toBe('true');
    expect(Number(readFileSync(join(dir, 'gen2-lock-at.txt'), 'utf-8'))).toBeGreaterThanOrEqual(
      Number(readFileSync(join(dir, 'gen1-exit-at.txt'), 'utf-8')),
    );
    expect(JSON.parse(readFileSync(join(dir, 'lock.json'), 'utf8'))).toMatchObject({
      handoffInEnv: false,
      selfHolds: true,
    });
    expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
  }, 45_000);

  it('等前任退出期间系统时钟向前跳了一分钟：等的期限按单调时钟算，前任放锁后照常取锁启动，不报占用', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    // 前任是本测试进程：占着锁，夹具带「等前任退出」的记号启动，开始等之后它的墙上时钟向前跳一分钟
    const predecessor = acquireInstanceLock(join(dir, 'run'));
    if (!predecessor.ok) throw new Error('前提：本测试进程应取到锁');
    const exited = run(dir, [], { AALIS_LOCK_WAIT: '1', AALIS_E2E_CLOCK_JUMP: '1' }, 30_000);
    try {
      await expect.poll(() => existsSync(join(dir, 'clock-jumped')), { timeout: 20_000 }).toBe(true);
      // 跳过之后再占一会儿：期限按墙上时钟算的话，这期间已经到期、报占用退出了
      await new Promise(r => setTimeout(r, 500));
    } finally {
      predecessor.lock.release();
      await exited;
    }
    const r = await exited;
    expect(r.stderr).not.toContain('An instance is already running');
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(join(dir, 'logs', 'latest.log'), 'utf-8')).toContain('已停止');
  }, 45_000);

  it('等前任退出等满 10 秒、锁还被活着的持有者占着：照锁被占着报占用，exit 1', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    const predecessor = acquireInstanceLock(join(dir, 'run'));
    if (!predecessor.ok) throw new Error('前提：本测试进程应取到锁');
    const started = performance.now();
    try {
      const r = await run(dir, [], { AALIS_LOCK_WAIT: '1' }, 25_000);
      expect(r.code, r.stderr).toBe(1);
      expect(r.stderr).toContain('An instance is already running');
      // 等满了才报：启动本身另要时间，从启动起算只会更长
      expect(performance.now() - started).toBeGreaterThanOrEqual(10_000);
    } finally {
      predecessor.lock.release();
    }
  }, 45_000);

  it('以 --service 运行、启动途中插件请求了重启：start 不当成启动完成往下走，停掉后以 75 退出、放掉锁', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    const r = await run(dir, ['--service'], { AALIS_E2E_STARTUP_SIGNAL: 'host-restart' });
    expect(r.code).toBe(75);
    expect(existsSync(join(dir, 'disposed'))).toBe(true);
    // start 没有返回：夹具在它返回之后当即写 started.<代数>
    expect(existsSync(join(dir, 'started.1'))).toBe(false);
    expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
  });

  it('以 --service 运行时 /restart 交给服务管理器：停掉后以 75 退出、放掉锁，不自行启动新进程', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    const r = await run(dir, ['--service'], { AALIS_E2E_MODE: 'restart' });
    expect(r.code).toBe(75);
    expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('1');
    expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
    // 退出前文件日志已写完：停机尾声的日志在 latest.log 里
    expect(readFileSync(join(dir, 'logs', 'latest.log'), 'utf-8')).toContain('已停止');
  });

  it.skipIf(process.platform === 'win32').each([
    ['以 --service 运行时 /restart', ['--service'], { AALIS_E2E_MODE: 'restart', AALIS_E2E_LINGER_MS: '1' }, 75],
    ['前台 /restart', [], { AALIS_E2E_MODE: 'restart', AALIS_E2E_LINGER_MS: '1' }, 0],
    ['收到 SIGTERM', [], {}, 0],
    ['出了未处理的拒绝', [], { AALIS_E2E_SIGNAL: '', AALIS_E2E_REJECT: '1' }, 1],
  ] as const)(
    '%s，退出时还有一次读文件不返回：退出钩子照跑、放掉锁，等 1 秒后以原来的退出码退出',
    async (_name, argv, env, code) => {
      const dir = tempDir();
      writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
      const pipe = join(dir, 'pipe');
      expect(spawnSync('mkfifo', [pipe]).status).toBe(0);
      const r = await run(dir, [...argv], { ...env, AALIS_E2E_STUCK_READ: pipe }, 20_000);
      expect({ code: r.code, signal: r.signal }).toEqual({ code, signal: null });
      expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
      if ('AALIS_E2E_LINGER_MS' in env && code !== 0) {
        expect(Date.now() - Number(readFileSync(join(dir, 'gen1-exit-at.txt'), 'utf-8'))).toBeGreaterThanOrEqual(1000);
      }
    },
    45_000,
  );

  it.skipIf(process.platform === 'win32')(
    '不返回的读占满了读写线程（日志也写不出去）：重启照样退得掉，以 75 退出、放掉锁',
    async () => {
      const dir = tempDir();
      writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
      const pipe = join(dir, 'pipe');
      expect(spawnSync('mkfifo', [pipe]).status).toBe(0);
      const env = { AALIS_E2E_MODE: 'restart', AALIS_E2E_STUCK_READ: pipe, AALIS_E2E_STUCK_READS: '4' };
      const r = await run(dir, ['--service'], { ...env, UV_THREADPOOL_SIZE: '4' }, 25_000);
      expect({ code: r.code, signal: r.signal }).toEqual({ code: 75, signal: null });
      expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
    },
    45_000,
  );

  it('前台 /restart 带着回滚凭据，第二代启动途中被关机：第一代不当成新版起不来，不回滚、不再启动进程，exit 0', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    // 第二代的插件在初始化里经宿主请求关机：它走完停机、以 0 退出，从头到尾没有启动完
    const r = await run(
      dir,
      [],
      { AALIS_E2E_MODE: 'restart', AALIS_E2E_ROLLBACK: 'e2e-update', AALIS_E2E_STARTUP_SIGNAL: 'host-shutdown@gen2' },
      30_000,
    );
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain('rolling back');
    // 旧版进程会是第三代
    expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('2');
    expect(existsSync(join(dir, 'started.2'))).toBe(false);
    expect(existsSync(join(dir, 'disposed')), '第二代走完了停机').toBe(true);
  }, 45_000);

  // 第二代的停机是有人要它停的：它以致命错误的退出码结束，也不是新版起不来，出错在停机之前还是之后都一样
  it.each([
    [
      '被关机、停的途中插件的收尾漏接了一个拒绝',
      'e2e 收尾时漏接',
      { AALIS_E2E_STARTUP_SIGNAL: 'host-shutdown@gen2', AALIS_E2E_DISPOSE_REJECT: 'gen2' },
    ],
    [
      '漏接了一个拒绝、致命错误的收尾途中被关机',
      'e2e 启动途中出错',
      { AALIS_E2E_STARTUP_SIGNAL: 'reject-shutdown@gen2' },
    ],
  ])(
    '前台 /restart 带着回滚凭据，第二代启动途中%s：第一代同样不回滚、不再启动进程，exit 0',
    async (_what, message, env) => {
      const dir = tempDir();
      writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
      const r = await run(dir, [], { AALIS_E2E_MODE: 'restart', AALIS_E2E_ROLLBACK: 'e2e-update', ...env }, 30_000);
      // 第二代自己照致命错误收场：崩溃记录是它那一轮日志的最后一条，以 1 退出
      expect(lastEntry(dir)?.message).toContain(`Unhandled promise rejection: Error: ${message}`);
      expect(readFileSync(join(dir, 'gen2-exit.txt'), 'utf-8')).toBe('1');
      expect(r.code).toBe(0);
      expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('2');
      expect(existsSync(join(dir, 'restored.txt'))).toBe(false);
    },
    45_000,
  );

  it.each([
    ['出了未捕获的异常，插件还没激活完', 'uncaught@gen2'],
    ['最后一个插件的初始化漏接了一个拒绝，报出来时插件都激活完了', 'reject@gen2'],
  ])(
    '前台 /restart 带着回滚凭据，第二代启动途中%s：第二代以 1 退出，第一代还原安装集、再启动一份旧版，exit 1',
    async (_what, signal) => {
      const dir = tempDir();
      writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
      const r = await run(
        dir,
        [],
        { AALIS_E2E_MODE: 'restart', AALIS_E2E_ROLLBACK: 'e2e-update', AALIS_E2E_STARTUP_SIGNAL: signal },
        30_000,
      );
      // 旧版进程一进来就退出，没有轮转日志：latest.log 还是第二代的那一轮
      expect(lastEntry(dir)?.message, '第二代的崩溃记录是它那一轮日志的最后一条').toContain('e2e 启动途中出错');
      expect(readFileSync(join(dir, 'gen2-exit.txt'), 'utf-8')).toBe('1');
      expect(r.code).toBe(1);
      expect(existsSync(join(dir, 'started.2')), '第二代没有当成启动完').toBe(false);
      expect(readFileSync(join(dir, 'restored.txt'), 'utf-8')).toBe('e2e-update');
      // 旧版进程是第三代
      expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('3');
    },
    45_000,
  );

  it('前台 /restart 带着回滚凭据，第二代启动途中又受理重启、等第三代报就绪时出了未捕获的异常：第一代不回滚、不再启动进程，第三代照常接手', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    const r = await run(
      dir,
      [],
      {
        AALIS_E2E_MODE: 'restart',
        AALIS_E2E_ROLLBACK: 'e2e-update',
        AALIS_E2E_STARTUP_SIGNAL: 'host-restart@gen2',
        AALIS_E2E_CHAIN_FATAL: '1',
      },
      40_000,
    );
    expect(r.stderr, '前提：第二代是出了未捕获的异常退出的').toContain('e2e 第二代等第三代报就绪时出错');
    // 出了致命错误的第二代没有当即退出，等过了第三代激活里的那 1.5 秒；退出码仍是致命错误的那一个
    expect(readFileSync(join(dir, 'gen2-exit.txt'), 'utf-8')).toBe('1 第三代已等完');
    // 数据目录已经在第三代手里：安装集没有被还原，也没有再启动一个旧版进程（它会是第四代）
    expect(existsSync(join(dir, 'restored.txt'))).toBe(false);
    expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('3');
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'lock.json'), 'utf8'))).toMatchObject({
      handoffInEnv: false,
      selfHolds: true,
    });
    expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
  }, 60_000);

  it('前台 /restart 已启动第二代、它还在启动时第一代收到 SIGTERM：第二代也停下，不留在后台', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    // 两代的启动都被慢插件拖住 3 秒：第一代等第二代的插件开始激活（已接上信号处理、还没报就绪）才给自己发信号
    const r = await run(
      dir,
      [],
      { AALIS_E2E_MODE: 'restart', AALIS_E2E_APPLY_MS: '3000', AALIS_E2E_RESTART_SIGNAL: 'SIGTERM@gen2' },
      30_000,
    );
    expect(r.code).toBe(0);
    expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('2');
    // 第二代没有走到 start 返回之后（夹具在那里写 started.<代数>）。它的停机走没走完不在这里断言：第一代给它的
    // 进程组发完终止信号就接着走自己的停机、退出，不等它
    expect(existsSync(join(dir, 'started.1')), '前提：第一代启动完了').toBe(true);
    expect(existsSync(join(dir, 'started.2'))).toBe(false);
  }, 45_000);

  it('前台 /restart 的新版起不来、回滚的重装途中第一代收到 SIGTERM：等重装做完才退出，不再启动旧版，exit 0', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    // 第二代一进来就退出；回滚的重装命令要 1.5 秒，它一开始第一代就给自己发信号。第一代退出的时刻由夹具记下（多活 1 毫秒）
    const r = await run(
      dir,
      [],
      {
        AALIS_E2E_MODE: 'restart',
        AALIS_E2E_ROLLBACK: 'e2e-update',
        AALIS_E2E_REINSTALL_MS: '1500',
        AALIS_E2E_RESTART_SIGNAL: 'SIGTERM@reinstall',
        AALIS_E2E_LINGER_MS: '1',
      },
      30_000,
    );
    expect(r.code).toBe(0);
    expect(Number(readFileSync(join(dir, 'gen1-exit-at.txt'), 'utf-8'))).toBeGreaterThanOrEqual(
      Number(readFileSync(join(dir, 'reinstalled-at.txt'), 'utf-8')),
    );
    // 新版那一次之后没有再启动：旧版进程会是第三代
    expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('2');
    expect(r.stderr).toContain('Rolled back; the old version was not started again because a shutdown was requested.');
    expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
    // 重装命令自成进程组（是组长）：不与第一代同在终端的前台进程组里，见伪终端里按 Ctrl+C 的那一条
    const group = JSON.parse(readFileSync(join(dir, 'reinstall-group.json'), 'utf-8')) as { pid: number; pgid: number };
    expect(group.pgid).toBe(group.pid);
  }, 45_000);

  it.each([
    ['前台', 'SIGTERM', []],
    ['以 --service 运行', 'SIGTERM', ['--service']],
    ['前台', 'host-shutdown', []],
    ['以 --service 运行', 'host-shutdown', ['--service']],
  ] as const)(
    '%s时 /restart 的停机途中收到 %s：停下，不启动第二代，exit 0',
    async (_label, signal, argv) => {
      const dir = tempDir();
      writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
      const r = await run(
        dir,
        [...argv],
        { AALIS_E2E_MODE: 'restart', AALIS_E2E_SLOW_MS: '1500', AALIS_E2E_RESTART_SIGNAL: signal },
        30_000,
      );
      expect(r.code).toBe(0);
      expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('1');
      expect(readFileSync(join(dir, 'logs', 'latest.log'), 'utf-8')).toContain('已停止');
      expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
    },
    45_000,
  );

  it.each([
    ['前台', []],
    ['以 --service 运行', ['--service']],
  ] as const)(
    '%s时 /restart 的停机等到上限、途中已收到 SIGTERM：不启动第二代，两边共用同一次停、到时的记录只有一条且写进了日志文件，exit 0',
    async (_label, argv) => {
      const dir = tempDir();
      writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nstopTimeoutSeconds: 2\nplugins: {}\n');
      // 插件的清理要一分钟。重启的停机先开始等；SIGTERM 在它等的途中到，引起的那次停机与它共用同一次带上限的停，不另计时
      const r = await run(
        dir,
        [...argv],
        { AALIS_E2E_MODE: 'restart', AALIS_E2E_SLOW_MS: '60000', AALIS_E2E_RESTART_SIGNAL: 'SIGTERM' },
        30_000,
      );
      expect(r.code).toBe(0);
      expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('1');
      expect(readFileSync(join(dir, 'logs', 'latest.log'), 'utf-8').split('停机等了 2 秒还没做完')).toHaveLength(2);
    },
    45_000,
  );

  it('respawn 交接：令牌对得上就接手活着的锁；令牌随即从环境里删掉，退出时放掉自己这一代', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    liveLock(dir, 'handoff-token');
    const r = await run(dir, [], { AALIS_LOCK_HANDOFF: 'handoff-token' });
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'lock.json'), 'utf8'))).toEqual({
      handoffInEnv: false,
      locks: ['instance.5.lock'],
      selfHolds: true,
    });
    expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
  });

  it('没指定数据目录时落在部署目录下的 data/，--profile 落在 data-<名>/ 并带 profile；经 --data 选中的不带 profile；交给插件的是真实路径', async () => {
    const dir = tempDir();
    for (const name of ['data', 'data-e2e']) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    }
    symlinkSync(join(dir, 'data-e2e'), join(dir, 'link'));
    const seen = async (argv: string[]) => {
      for (const file of ['gen.txt', 'paths.json']) rmSync(join(dir, file), { force: true });
      const r = await run(dir, argv, { AALIS_DATA: '' });
      expect(r.code, r.stderr).toBe(0);
      return JSON.parse(readFileSync(join(dir, 'paths.json'), 'utf8'));
    };
    const real = (name: string) => realpathSync.native(join(dir, name));
    expect(await seen([])).toEqual({ data: real('data'), profile: null });
    expect(await seen(['--profile', 'e2e'])).toEqual({ data: real('data-e2e'), profile: 'e2e' });
    expect(await seen(['--data', 'link'])).toEqual({ data: real('data-e2e'), profile: null });
  });

  it('启动时配置文件或密钥文件写坏：一行报错（错误码与行列，不带原文）后 exit 1，不带调用栈', async () => {
    for (const [file, label] of [
      ['aalis.config.yaml', 'config file'],
      ['secrets.yaml', 'secrets file'],
    ] as const) {
      const dir = tempDir();
      writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
      writeFileSync(join(dir, file), 'logLevel: info\ntoken: "PLACEHOLDER-NOT-SHOWN\n');
      const r = await run(dir, []);
      expect(r.code, file).toBe(1);
      expect(r.stderr).toMatch(
        new RegExp(`^\\[aalis\\] Could not parse the ${label} .+: \\S+ \\(line \\d+, column \\d+\\)$`, 'm'),
      );
      expect(r.stderr).not.toMatch(/^\s+at /m);
      expect(r.stderr).not.toContain('PLACEHOLDER-NOT-SHOWN');
      expect(existsSync(join(dir, 'first-config.json'))).toBe(false);
    }
  }, 30_000);

  it('插件配置段写成数组：一行报错点名那一段后 exit 1，不带调用栈，文件不改；留空的段照常启动', async () => {
    const dir = tempDir();
    const text = 'logLevel: info\nplugins:\n  e2e-probe: [1, 2]\n';
    writeFileSync(join(dir, 'aalis.config.yaml'), text);
    const r = await run(dir, []);
    expect(r.code, r.stderr).toBe(1);
    expect(r.stderr).toMatch(/^\[aalis\] plugins\.e2e-probe in the config document is not a mapping \(got array\)$/m);
    expect(r.stderr).not.toMatch(/^\s+at /m);
    expect(readFileSync(join(dir, 'aalis.config.yaml'), 'utf8')).toBe(text);

    const empty = tempDir();
    writeFileSync(join(empty, 'aalis.config.yaml'), 'logLevel: info\nplugins:\n  e2e-probe:\n');
    const ok = await run(empty, []);
    expect(ok.code, ok.stderr).toBe(0);
  }, 30_000);

  it('配置文件里手写的密钥：启动时移进 secrets.yaml（0600），插件拿到原值，配置文件里只剩引用', async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'aalis.config.yaml'),
      'logLevel: info\nplugins:\n  e2e-probe:\n    token: TOK-PLACEHOLDER\n',
    );
    const r = await run(dir, []);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'first-config.json'), 'utf8')).token).toBe('TOK-PLACEHOLDER');
    const configText = readFileSync(join(dir, 'aalis.config.yaml'), 'utf8');
    expect(configText).not.toContain('TOK-PLACEHOLDER');
    expect(parse(configText).plugins['e2e-probe'].token).toEqual({ $secret: 'e2e-probe.token' });
    expect(parse(readFileSync(join(dir, 'secrets.yaml'), 'utf8'))).toEqual({ 'e2e-probe.token': 'TOK-PLACEHOLDER' });
    expect(statSync(join(dir, 'secrets.yaml')).mode & 0o777).toBe(0o600);
  });

  it('同时给了 profile 与 AALIS_DATA：报冲突、exit 2，不静默挑一个', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    const r = await run(dir, ['--profile', 'test']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Both AALIS_DATA and --profile are set');
    expect(existsSync(join(dir, 'first-config.json'))).toBe(false);
  });
});

// 伪终端：python3 的 pty 模块开一对主从端，夹具自成会话、以从端为控制终端（如同在终端窗口里直接运行），读着主端直到夹具写出
// ready（文件名可换）。之后按 action：close 关掉主端，即关掉终端窗口：系统挂断从端、给会话首进程（夹具）发 SIGHUP，之后读从端得到结尾、
// 写从端报 EIO；keys 先按 Ctrl+C，读到停机提示（打出 hint）再按 Ctrl+\；ctrl-c 只按一次 Ctrl+C，之后照读主端，直到从端都已关掉。
// 不经 tsx 的包装进程，夹具本身就是会话首进程。夹具没写 ready 就退出时照报它的结局；之后至多等 limit 秒，
// 还没退出就 SIGKILL 并报 hung。
const PTY_HARNESS = `
import fcntl, os, pty, select, sys, termios, time
ready, limit, action, cmd = sys.argv[1], float(sys.argv[2]), sys.argv[3], sys.argv[4:]
master, slave = pty.openpty()
pid = os.fork()
if pid == 0:
    try:
        os.setsid()
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        for fd in (0, 1, 2):
            os.dup2(slave, fd)
        os.execv(cmd[0], cmd)
    finally:
        os._exit(127)
os.close(slave)
deadline = time.time() + limit
out = b''
def pump(done):
    global out
    while not done() and time.time() < deadline:
        if select.select([master], [], [], 0.05)[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                return
            if not chunk:
                return
            out += chunk
pump(lambda: os.path.exists(ready))
if action == 'keys':
    os.write(master, b'\\x03')
    pump(lambda: b'to quit now' in out)
    if b'to quit now' in out:
        print('hint')
    os.write(master, b'\\x1c')
elif action == 'ctrl-c':
    os.write(master, b'\\x03')
    pump(lambda: False)
else:
    os.close(master)
deadline = time.time() + limit
while time.time() < deadline:
    done, status = os.waitpid(pid, os.WNOHANG)
    if done:
        print('signal %d' % os.WTERMSIG(status) if os.WIFSIGNALED(status) else 'exit %d' % os.WEXITSTATUS(status))
        sys.exit(0)
    time.sleep(0.05)
os.kill(pid, 9)
os.waitpid(pid, 0)
print('hung')
`;

const python3 = process.platform !== 'win32' && spawnSync('python3', ['-c', 'pass'], { timeout: 10_000 }).status === 0;

describe.skipIf(!python3)('start 在终端里运行（真实子进程，伪终端）', () => {
  const dirs: string[] = [];
  /** respawn 出来、不归伪终端管的后代里还没看到退出的：用例结束时杀掉 */
  const respawned: number[] = [];

  afterEach(() => {
    for (const pid of respawned.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* 已退出 */
      }
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** 在伪终端里跑夹具，dir 里出现 ready 文件后关掉终端或按键；返回夹具的结局：exit N、signal N 或 hung */
  const runInTerminal = (
    dir: string,
    action: 'close' | 'keys' | 'ctrl-c',
    extraEnv: Record<string, string> = {},
    ready = 'ready',
  ): Promise<string> =>
    new Promise((resolveRun, reject) => {
      const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
      const inherited: Record<string, string | undefined> = { ...process.env };
      delete inherited.AALIS_PROFILE;
      const child = spawn(
        'python3',
        ['-I', '-c', PTY_HARNESS, join(dir, ready), '15', action, process.execPath, '--import', tsxLoader, fixture],
        {
          cwd: dir,
          env: {
            ...inherited,
            HOME: dir,
            USERPROFILE: dir,
            AALIS_DATA: dir,
            AALIS_E2E_MODE: 'tty',
            TSX_TSCONFIG_PATH: join(repoRoot, 'tsconfig.test.json'),
            ...extraEnv,
          },
          stdio: ['ignore', 'pipe', 'inherit'],
        },
      );
      let out = '';
      child.stdout.on('data', d => {
        out += String(d);
      });
      child.on('error', reject);
      child.on('close', () => resolveRun(out.trim()));
    });

  // 停机途中有往终端的写：e2e-probe 收尾时的 warn 经控制台日志写 stderr
  it('关掉所在的终端：走完停机，关闭日志落盘、放掉实例锁，exit 0；停机途中写终端报的 EIO 不打断停机', async () => {
    const dir = makeProject();
    dirs.push(dir);
    expect(await runInTerminal(dir, 'close')).toBe('exit 0');
    expect(existsSync(join(dir, 'uncaught.txt')) ? readFileSync(join(dir, 'uncaught.txt'), 'utf-8') : '').toBe('');
    const log = readLog(dir);
    expect(log).toContain('e2e-probe 收尾');
    expect(log).toContain('已停止');
    expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
  }, 45_000);

  // respawn 出来的后代自成会话：关掉终端时收不到 SIGHUP，只在之后往已挂断的终端写日志时得到 EIO
  it('respawn 出来的后代在终端关掉后写日志：走完停机，关闭日志落盘、放掉实例锁，exit 0', async () => {
    const dir = makeProject();
    dirs.push(dir);
    // 伪终端里跑的是第一代：交出实例锁、第二代就绪后以 0 退出
    expect(await runInTerminal(dir, 'close', { AALIS_E2E_MODE: 'tty-respawn' })).toBe('exit 0');
    respawned.push(Number(readFileSync(join(dir, 'ready'), 'utf-8')));
    await expect.poll(() => existsSync(join(dir, 'gen2-exit.txt')), { timeout: 15_000 }).toBe(true);
    // 它退出了：号不再留着收尾时杀，之后这个号可能归别的进程
    respawned.length = 0;
    expect(existsSync(join(dir, 'uncaught.txt')) ? readFileSync(join(dir, 'uncaught.txt'), 'utf-8') : '').toBe('');
    expect(readFileSync(join(dir, 'gen2-exit.txt'), 'utf-8')).toBe('0');
    expect(readLog(dir)).toContain('已停止');
    expect(readdirSync(join(dir, 'run')).filter(n => n.endsWith('.lock'))).toEqual([]);
  }, 45_000);

  // 终端把 Ctrl+C 变成 SIGINT、把 Ctrl+\ 变成 SIGQUIT。
  // e2e-probe 的收尾拖 20 秒，正常停机要等它；以 SIGQUIT 结束说明没等停机
  it('在终端里按 Ctrl+C：终端上出现改按 Ctrl+\\ 的提示，接着按 Ctrl+\\ 当场退出，不等停机做完', async () => {
    const dir = makeProject();
    dirs.push(dir);
    expect(await runInTerminal(dir, 'keys', { AALIS_E2E_SLOW_MS: '20000' })).toBe('hint\nsignal 3');
  }, 45_000);

  // 终端把 Ctrl+C 变成 SIGINT 发给前台进程组：重装命令在这一组里的话也收到，被打断
  it('回滚的重装途中在终端里按 Ctrl+C：重装命令自成进程组、标准输入读到结束而不是终端，照常做完；不再启动旧版，exit 0', async () => {
    const dir = makeProject();
    dirs.push(dir);
    // 伪终端里跑的是第一代：第二代（新版）一进来就退出，回滚的重装命令要 1.5 秒，它一开始就按 Ctrl+C
    const outcome = await runInTerminal(
      dir,
      'ctrl-c',
      { AALIS_E2E_MODE: 'restart', AALIS_E2E_ROLLBACK: 'e2e-update', AALIS_E2E_REINSTALL_MS: '1500' },
      'reinstalling',
    );
    expect(outcome).toBe('exit 0');
    expect(existsSync(join(dir, 'reinstalled-at.txt'))).toBe(true);
    const group = JSON.parse(readFileSync(join(dir, 'reinstall-group.json'), 'utf-8')) as { pid: number; pgid: number };
    expect(group.pgid).toBe(group.pid);
    expect(existsSync(join(dir, 'reinstall-stdin-end'))).toBe(true);
    // 新版那一次之后没有再启动：旧版进程会是第三代
    expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('2');
  }, 45_000);
});

// 以本包为底座的另一个应用给自己的名字：环境变量名、主配置文件名、日志的 scope 与早期提示的前缀都跟着它走
describe('start 应用名（真实子进程）', () => {
  const dirs: string[] = [];
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-name-e2e-'));
    dirs.push(dir);
    return dir;
  };
  const scopesOf = (dir: string) =>
    readLog(dir)
      .split('\n')
      .filter(Boolean)
      .map(line => parseLogLine(line)?.scope);

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('给的名字是 MyApp：数据目录从 MYAPP_DATA 读、不读别的应用的，主配置是 myapp.config.yaml，日志的 scope 以 myapp 开头，插件读到应用名 myapp 与显示名 MyApp', async () => {
    const dir = tempDir();
    // AALIS_DATA 指着一个没初始化的目录：读了它就起不来
    const other = tempDir();
    // logLevel 写成不可选的值：宿主自己记一条告警，scope 是 <名>:config
    writeFileSync(join(dir, 'myapp.config.yaml'), 'logLevel: warning\nplugins: {}\n');
    // 上一轮的日志改名保留不成（最旧的那一份的位置被一个非空目录占着）：文件日志自己记一条告警，scope 是 <名>:runtime
    mkdirSync(join(dir, 'logs', 'latest.5.log', 'occupied'), { recursive: true });
    writeFileSync(join(dir, 'logs', 'latest.4.log'), 'older\n');
    const r = await run(dir, [], {
      AALIS_E2E_NAME: 'MyApp',
      MYAPP_DATA: dir,
      AALIS_DATA: other,
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'))).toEqual({
      name: 'myapp',
      displayName: 'MyApp',
      config: join(realpathSync.native(dir), 'myapp.config.yaml'),
    });
    const scopes = scopesOf(dir);
    expect(scopes).toContain('myapp');
    expect(scopes).toContain('myapp:config');
    expect(scopes).toContain('myapp:runtime');
    expect(scopes.filter(scope => scope !== 'myapp' && !scope?.startsWith('myapp:'))).toEqual([]);
    expect(existsSync(join(dir, 'aalis.config.yaml'))).toBe(false);
  }, 30_000);

  it('没传 name：动数据目录之前报错，exit 2，不顶着别的应用的名字启动', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    const r = await run(dir, [], { AALIS_E2E_MODE: 'no-name' });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('start() is missing name');
    expect(existsSync(join(dir, 'logs'))).toBe(false);
    expect(existsSync(join(dir, 'run'))).toBe(false);
    expect(existsSync(join(dir, 'first-config.json'))).toBe(false);
  });

  it('早期提示以应用名（给的名字的小写）打头；--init 建出的主配置是 <应用名>.config.yaml，随后能正常启动', async () => {
    const dir = tempDir();
    const dataDir = join(dir, 'home');
    const env = { AALIS_E2E_NAME: 'MyApp', MYAPP_DATA: dataDir };
    const cold = await run(dir, [], env);
    expect(cold.code).toBe(1);
    expect(cold.stderr).toContain(`[myapp] The data directory is not initialized: ${dataDir}`);
    expect(cold.stderr).not.toContain('[aalis]');
    rmSync(join(dir, 'gen.txt'));
    const init = await run(dir, ['--init'], env);
    expect(init.code).toBe(0);
    expect(init.stdout).toContain(`[myapp] Initialized the data directory: ${dataDir}`);
    expect(readdirSync(dataDir).filter(name => name.endsWith('.config.yaml'))).toEqual(['myapp.config.yaml']);
    rmSync(join(dir, 'gen.txt'));
    const started = await run(dir, [], env);
    expect(started.code).toBe(0);
    expect(readFileSync(join(dataDir, 'logs', 'latest.log'), 'utf-8')).toContain('已停止');
  }, 45_000);

  it('应用名不合法：一行报错后 exit 2，不启动', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'aalis.config.yaml'), 'logLevel: info\nplugins: {}\n');
    const r = await run(dir, [], { AALIS_E2E_NAME: 'My-App' });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Invalid application name "My-App"');
    expect(existsSync(join(dir, 'logs'))).toBe(false);
  });

  it('/restart 的两代之间，实例锁的交接令牌走 <名的大写>_LOCK_HANDOFF：第二代接手、令牌不留在环境里', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'myapp.config.yaml'), 'logLevel: info\nplugins: {}\n');
    const r = await run(
      dir,
      [],
      { AALIS_E2E_MODE: 'restart', AALIS_E2E_NAME: 'myapp', MYAPP_DATA: dir, AALIS_DATA: tempDir() },
      30_000,
    );
    expect(r.code).toBe(0);
    expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('2');
    expect(JSON.parse(readFileSync(join(dir, 'gen2-lock-env.json'), 'utf8'))).toEqual(['MYAPP_LOCK_HANDOFF']);
    expect(JSON.parse(readFileSync(join(dir, 'lock.json'), 'utf8'))).toEqual({
      handoffInEnv: false,
      locks: ['instance.2.lock'],
      selfHolds: true,
    });
    expect(r.stderr).not.toContain('[aalis]');
  }, 45_000);

  it('以 --service 运行时 /restart 带着回滚凭据：说明不会自动回滚的那一句以应用名打头', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'myapp.config.yaml'), 'logLevel: info\nplugins: {}\n');
    const r = await run(dir, ['--service'], {
      AALIS_E2E_MODE: 'restart',
      AALIS_E2E_NAME: 'myapp',
      MYAPP_DATA: dir,
      AALIS_E2E_ROLLBACK: 'e2e',
    });
    expect(r.code).toBe(75);
    expect(r.stderr).toContain('[myapp] Running as a service');
    expect(r.stderr).not.toContain('[aalis]');
  }, 30_000);

  it('/restart 时第一代没停完：告诉第二代等它退出的记号走 <名的大写>_LOCK_WAIT，第二代照常持锁运行', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'myapp.config.yaml'), 'logLevel: info\nstopTimeoutSeconds: 1\nplugins: {}\n');
    const r = await run(
      dir,
      [],
      {
        AALIS_E2E_MODE: 'restart',
        AALIS_E2E_NAME: 'myapp',
        MYAPP_DATA: dir,
        AALIS_E2E_SLOW_MS: '60000',
        AALIS_E2E_ROLLBACK: 'e2e',
      },
      30_000,
    );
    expect(r.code).toBe(0);
    // 带着回滚凭据：重启策略说明一句不会自动回滚，以应用名打头
    expect(r.stderr).toContain('[myapp] The app did not finish stopping');
    expect(readFileSync(join(dir, 'gen.txt'), 'utf-8').trim()).toBe('2');
    expect(JSON.parse(readFileSync(join(dir, 'gen2-lock-env.json'), 'utf8'))).toEqual(['MYAPP_LOCK_WAIT']);
    expect(JSON.parse(readFileSync(join(dir, 'lock.json'), 'utf8'))).toMatchObject({
      handoffInEnv: false,
      selfHolds: true,
    });
  }, 45_000);
});
