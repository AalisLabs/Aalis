import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

// ════════════════════════════════════════════════════════════
// 安装目录锁的真实竞争：几个 Node 进程同时在同一个安装目录里装包，恰有一个在里面；持锁的被强杀之后，下一批里恰有一个
// 回收它的锁进去。锁、回收与判活都是真文件、真进程号，npm 是替身。
// ════════════════════════════════════════════════════════════

const repoRoot = resolve(import.meta.dirname, '..', '..');
const contender = join(repoRoot, 'test', 'fixtures', 'package-manager-contender.ts');
const LOCK = '.aalis-package-manager.lock';
const CONTENDERS = 4;

let root: string;
let signals: string;
const children: ChildProcess[] = [];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-pm-race-')));
  signals = mkdtempSync(join(tmpdir(), 'aalis-pm-race-signals-'));
  writeFileSync(join(root, 'package.json'), '{}');
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const dir of [root, signals]) rmSync(dir, { recursive: true, force: true });
});

/** 启动一个参赛者；said(line) 等它报出某一行，先退出即失败、带上它的 stderr */
function contend(go: string, done: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', contender, root, go, done], {
    cwd: repoRoot,
    env: { ...process.env, TSX_TSCONFIG_PATH: join(repoRoot, 'tsconfig.test.json') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let out = '';
  let err = '';
  child.stdout.on('data', data => {
    out += data;
  });
  child.stderr.on('data', data => {
    err += data;
  });
  const exited = new Promise<void>(settle => child.on('close', () => settle()));
  const said = (line: RegExp) =>
    new Promise<string>((found, fail) => {
      const look = () => {
        const match = line.exec(out)?.[0];
        if (match) found(match);
      };
      child.stdout.on('data', look);
      look();
      void exited.then(() => fail(new Error(`参赛者没报 ${line} 就退出：${out}${err}`)));
    });
  return { child, exited, said };
}

/** 几个参赛者都就绪之后同时发令，都报了结果才交回；拿到锁的那几个还在里面 */
async function race(round: string) {
  const [go, done] = [join(signals, `${round}-go`), join(signals, `${round}-done`)];
  const all = Array.from({ length: CONTENDERS }, () => contend(go, done));
  await Promise.all(all.map(one => one.said(/READY/)));
  writeFileSync(go, '');
  const results = await Promise.all(all.map(one => one.said(/IN|OUT/)));
  const inside = all.filter((_, i) => results[i] === 'IN');
  /** 放持锁的出来，等各参赛者自己退出 */
  const finish = async () => {
    writeFileSync(done, '');
    await Promise.all(all.map(one => one.exited));
  };
  return { inside, finish };
}

it('几个进程同时装包，每轮恰有一个在里面，出来之后安装目录里不留锁与候选文件', async () => {
  for (const round of ['一', '二', '三']) {
    const { inside, finish } = await race(round);
    expect(inside, `第${round}轮`).toHaveLength(1);
    expect(readdirSync(root)).toContain(LOCK);
    await finish();
    expect(readdirSync(root)).toEqual(['package.json']);
  }
}, 90_000);

it('持锁的进程被强杀，锁留在原处；下一批里恰有一个回收它进去，其余照旧进不去', async () => {
  const first = await race('强杀前');
  const [holder] = first.inside;
  holder.child.kill('SIGKILL');
  await holder.exited;
  expect(existsSync(join(root, LOCK))).toBe(true);
  const second = await race('强杀后');
  expect(second.inside).toHaveLength(1);
  await second.finish();
  expect(readdirSync(root)).toEqual(['package.json']);
}, 90_000);
