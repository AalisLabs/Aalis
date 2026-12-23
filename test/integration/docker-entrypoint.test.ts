// 容器入口脚本 docker/entrypoint.sh：第一次启动建项目、装依赖，之后直接启动；半路停下的从头补齐；一个卷只给一个容器用；停止与 /shutdown。
// npm、node、flock 与 sleep 用只记下参数的替身，记下的参数再交给脚手架与宿主自己的解析去认。
// 出镜像的工作流 .github/workflows/docker.yml：推镜像之前核入口脚本要用的 create-aalis@latest。
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { positionalArgs } from '../../packages/create-aalis/src/cli.js';
import { parseHostArgs } from '../../packages/runtime/src/data-dir.js';

const REPO = resolve(import.meta.dirname, '../..');
const ENTRYPOINT = join(REPO, 'docker/entrypoint.sh');

describe.skipIf(process.platform === 'win32')('容器入口脚本', () => {
  let bin: string;
  let root: string;
  let project: string;
  let env: Record<string, string>;
  /** 上一次 boot 的退出码 */
  let exitCode: number | null;

  // 替身只建一次、各用例共用：新建的可执行文件第一次跑时系统要先查一遍，很慢。怎么表现由环境变量定
  beforeAll(() => {
    bin = mkdtempSync(join(tmpdir(), 'entry-bin-'));
    const stub = (name: string, body: string) =>
      writeFileSync(
        join(bin, name),
        `#!/bin/sh\n{ pwd -P; echo ${name}; printf '%s\\n' "$@"; echo ==end==; } >> "$ROOT/calls"\n${body}\n`,
        { mode: 0o755 },
      );
    // 建项目时与脚手架一样：目录已经在就不建，先写 package.json；写到一半停下（HALF_CREATE）时别的文件还没有
    stub(
      'npm',
      `case "$1" in
  create)
    [ ! -e aalis-bot ] || exit 1
    mkdir -p aalis-bot/data; echo '{"new":true}' > aalis-bot/package.json
    [ -z "$HALF_CREATE" ] || exit 1
    echo node_modules/ > aalis-bot/.gitignore; echo new > aalis-bot/data/aalis.config.yaml; echo new > aalis-bot/index.mjs ;;
  install)
    mkdir -p node_modules/half; [ -z "$FAIL_INSTALL" ] || exit 1
    echo '{}' > node_modules/.package-lock.json ;;
esac`,
    );
    // UNTIL_TERM 时一直跑到收到 SIGTERM，再花一会儿收尾
    stub(
      'node',
      `[ -n "$UNTIL_TERM" ] || exit "$APP_EXIT"
trap '/bin/sleep 0.3; echo > "$ROOT/finished"; exit 0' TERM
echo > "$ROOT/up"; while :; do /bin/sleep 0.05; done`,
    );
    // 往给它的描述符里写：看得出占的是哪个文件
    stub('flock', 'echo held >&"$2"; exit "$BUSY"');
    stub('sleep', '[ -z "$STAY" ] || exec /bin/sleep 20');
  });

  afterAll(() => rmSync(bin, { recursive: true, force: true }));

  /** 跑一次入口脚本，回这一次依次调了什么 */
  function boot(more: Record<string, string> = {}): { cwd: string; argv: string[] }[] {
    writeFileSync(join(root, 'calls'), '');
    exitCode = 0;
    try {
      execFileSync('/bin/sh', [ENTRYPOINT], { cwd: project, env: { ...env, ...more }, stdio: 'pipe' });
    } catch (err) {
      exitCode = (err as { status: number | null }).status;
    }
    return readFileSync(join(root, 'calls'), 'utf8')
      .split('\n==end==\n')
      .slice(0, -1)
      .map(block => {
        const [cwd, ...argv] = block.split('\n');
        return { cwd, argv };
      })
      .filter(call => call.argv[0] !== 'flock');
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'entry-')));
    project = join(root, 'aalis-bot');
    mkdirSync(project);
    env = { PATH: `${bin}:/usr/bin:/bin`, ROOT: root, APP_EXIT: '75', BUSY: '0' };
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const read = (path: string) => readFileSync(join(project, path), 'utf8').trim();

  it('第一次启动：在旁边建好项目再搬进来，装依赖，再启动', () => {
    const calls = boot({ AALIS_CREATE_ARGS: '--lang zh-CN,en --tier minimal' });
    expect(calls.map(c => c.argv.slice(0, 2))).toEqual([
      ['npm', 'create'],
      ['npm', 'install'],
      ['node', 'index.mjs'],
    ]);
    expect(calls.slice(1).map(c => c.cwd)).toEqual([project, project]);
    expect(readdirSync(project).sort()).toEqual([
      '.container.lock',
      '.gitignore',
      'data',
      'index.mjs',
      'node_modules',
      'package.json',
    ]);

    const create = calls[0].argv;
    const args = create.slice(create.indexOf('--') + 1);
    expect(create.slice(2, create.indexOf('--'))).toEqual(['--yes', 'aalis@latest']);
    // 脚手架认得每一个参数，项目名与卷所在的那个目录同名
    expect(positionalArgs(args)).toEqual(['aalis-bot']);
    expect(args).toEqual(expect.arrayContaining(['--yes', '--no-install']));
    expect(args[args.indexOf('--webui-host') + 1]).toBe('0.0.0.0');
    expect(args.slice(-4)).toEqual(['--lang', 'zh-CN,en', '--tier', 'minimal']);

    expect(parseHostArgs(calls[2].argv.slice(2)).service).toBe(true);
  });

  it('装好之后再启动：不碰 npm', () => {
    boot();
    expect(boot().map(c => c.argv)).toEqual([['node', 'index.mjs', '--service']]);
  });

  it('装依赖失败时不启动；再启动时清掉装到一半的重装，不重建项目', () => {
    expect(boot({ FAIL_INSTALL: '1' }).map(c => c.argv[1])).toEqual(['create', 'install']);
    writeFileSync(join(project, 'node_modules/half/package.json'), '{}');
    expect(boot().map(c => c.argv[1])).toEqual(['install', 'index.mjs']);
    expect(existsSync(join(project, 'node_modules/half/package.json'))).toBe(false);
  });

  it('建项目建到一半停下：什么都没搬进来，再启动时重建，文件齐全', () => {
    expect(boot({ HALF_CREATE: '1' }).map(c => c.argv[1])).toEqual(['create']);
    expect(existsSync(join(project, 'package.json'))).toBe(false);
    expect(boot().map(c => c.argv[1])).toEqual(['create', 'install', 'index.mjs']);
    expect([read('index.mjs'), read('data/aalis.config.yaml')]).toEqual(['new', 'new']);
  });

  it('搬到一半停下的、先放了旧数据的：已经在的不动，缺的补上', () => {
    mkdirSync(join(project, 'data'));
    writeFileSync(join(project, 'data/aalis.config.yaml'), 'mine');
    expect(boot().map(c => c.argv[1])).toEqual(['create', 'install', 'index.mjs']);
    expect([read('data/aalis.config.yaml'), read('index.mjs'), read('package.json')]).toEqual([
      'mine',
      'new',
      '{"new":true}',
    ]);
  });

  it('上一次留下的实例锁与装包时的目录锁：卷没有别的容器在用时删掉；有时不删、不启动，以 1 退出', () => {
    boot();
    const locks = [
      'data/run/instance.3.lock',
      '.aalis-package-manager.lock',
      '.aalis-package-manager.lock.reclaim',
      '.aalis-package-manager.lock.0-1',
    ];
    const present = () => locks.filter(lock => existsSync(join(project, lock)));
    mkdirSync(join(project, 'data/run'));
    for (const file of [...locks, 'data/run/webui.json']) writeFileSync(join(project, file), '{}');
    expect(boot({ BUSY: '1' })).toEqual([]);
    expect(exitCode).toBe(1);
    expect(present()).toEqual(locks);
    expect(boot().map(c => c.argv[0])).toEqual(['node']);
    expect(present()).toEqual([]);
    expect(existsSync(join(project, 'data/run/webui.json'))).toBe(true);
  });

  it('占卷用的是打开着的那个锁文件，占不到不等', () => {
    boot();
    expect(readFileSync(join(root, 'calls'), 'utf8')).toMatch(/\nflock\n-n\n\d\n==end==\n/);
    expect(read('.container.lock')).toBe('held');
  });

  it('自己以 0 退出（/shutdown）时容器留着；别的退出码原样交给 Docker', () => {
    boot();
    expect(boot({ APP_EXIT: '0' }).map(c => c.argv)).toEqual([
      ['node', 'index.mjs', '--service'],
      ['sleep', 'infinity'],
    ]);
    expect(boot({ APP_EXIT: '75' }).map(c => c.argv[0])).toEqual(['node']);
    expect(exitCode).toBe(75);
  });

  /** 在后台跑入口脚本：exited 在它退出时交回退出码与信号 */
  function start(more: Record<string, string>) {
    const child = spawn('/bin/sh', [ENTRYPOINT], { cwd: project, env: { ...env, ...more }, stdio: 'ignore' });
    return { child, exited: new Promise<unknown[]>(done => child.on('exit', (...how) => done(how))) };
  }

  it('/shutdown 之后留着的容器，停的时候当场就停', async () => {
    boot();
    const { child, exited } = start({ APP_EXIT: '0', STAY: '1' });
    await expect.poll(() => readFileSync(join(root, 'calls'), 'utf8')).toContain('sleep\ninfinity');
    const asked = Date.now();
    child.kill('SIGTERM');
    expect(await exited).toEqual([null, 'SIGTERM']);
    expect(Date.now() - asked).toBeLessThan(10_000);
  }, 30_000);

  it.each(['SIGTERM', 'SIGINT'] as const)('停容器（%s）：转给 Aalis，等它收完尾才退出，不留着', async name => {
    boot();
    const { child, exited } = start({ UNTIL_TERM: '1' });
    await expect.poll(() => existsSync(join(root, 'up')), { timeout: 10_000 }).toBe(true);
    child.kill(name);
    child.kill(name);
    expect(await exited).toEqual([0, null]);
    expect(existsSync(join(root, 'finished'))).toBe(true);
    expect(readFileSync(join(root, 'calls'), 'utf8')).not.toContain('sleep\ninfinity');
  });
});

describe.skipIf(process.platform === 'win32')(
  '出镜像的工作流：npm 上的 create-aalis@latest 不是仓里这一版就不推镜像',
  () => {
    const { version } = JSON.parse(readFileSync(join(REPO, 'packages/create-aalis/package.json'), 'utf8'));
    let bin: string;
    beforeEach(() => {
      bin = mkdtempSync(join(tmpdir(), 'workflow-bin-'));
    });
    afterEach(() => rmSync(bin, { recursive: true, force: true }));

    /** 照 Actions 的跑法跑推镜像那一步之前的脚本；npm 是替身，只认查这一版的那条命令，回应由 answer 给 */
    function beforePush(answer: string) {
      writeFileSync(
        join(bin, 'npm'),
        `#!/bin/sh\n[ "$*" = 'view create-aalis@latest version' ] || exit 9\n${answer}\n`,
        { mode: 0o755 },
      );
      const { steps } = parse(readFileSync(join(REPO, '.github/workflows/docker.yml'), 'utf8')).jobs.image as {
        steps: { uses?: string; run?: string }[];
      };
      const push = steps.findIndex(step => step.uses?.startsWith('docker/build-push-action@'));
      const script = steps.slice(0, push).map(step => step.run ?? '');
      const env = { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` };
      return spawnSync('bash', ['-e', '-c', script.join('\n')], { cwd: REPO, env, encoding: 'utf8' });
    }

    it('是同一版：照常推', () => {
      expect(beforePush(`echo ${version}`)).toMatchObject({ status: 0, stdout: '' });
    });

    it('不是同一版（还没发 npm，或候选版没挂 latest）：这次运行失败，写明两边各是哪一版', () => {
      const { status, stdout } = beforePush('echo 0.0.1');
      expect(status).toBe(1);
      expect(stdout).toContain(`::error::npm 上的 create-aalis@latest 是 0.0.1，仓里是 ${version}`);
    });

    it('查不到 npm 上的版本：这次运行失败', () => {
      expect(beforePush('echo E404 >&2; exit 1').status).toBe(1);
    });
  },
);
