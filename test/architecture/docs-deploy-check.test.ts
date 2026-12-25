import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

// 文档站部署前的检查：部署上去的要是 GitHub 上发布分支的头，站里写的提交与源码链接才点得开、对得上

const SCRIPT = join(__dirname, '../../docs/check-deploy.mts');
/** 从 git 钩子里跑这组用例时，钩子带来的 GIT_DIR 等会让 git 指回外面的仓库 */
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));

let dir: string;
let repo: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, env });

function check() {
  const { status, stderr } = spawnSync(process.execPath, [SCRIPT], { cwd: join(repo, 'docs'), env, encoding: 'utf-8' });
  return { status, stderr: stderr.trim() };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aalis-docs-deploy-'));
  repo = join(dir, 'repo');
  mkdirSync(join(repo, 'docs'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ repository: { url: `git+file://${dir}/remote.git` } }));
  writeFileSync(join(repo, 'docs/index.md'), '# 首页\n');
  git('init', '-q', '-b', 'dev');
  git('init', '-q', '--bare', join(dir, 'remote.git'));
  git('add', '.');
  git('commit', '-q', '-m', '一');
  git('push', '-q', join(dir, 'remote.git'), 'dev');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('在发布分支上、都提交了、和 GitHub 上是同一个提交：放行', () => {
  expect(check()).toEqual({ status: 0, stderr: '' });
});

it('有没提交的改动：不部署', () => {
  writeFileSync(join(repo, 'docs/new.md'), '# 新的一篇\n');
  expect(check()).toEqual({ status: 1, stderr: '不部署：有没提交的改动' });
});

it('提交还没推送：不部署', () => {
  git('commit', '-q', '--allow-empty', '-m', '二');
  expect(check()).toEqual({ status: 1, stderr: '不部署：本地的 dev 与 GitHub 上的不是同一个提交' });
});

it('不在发布分支上：推送过也不部署', () => {
  git('switch', '-q', '-c', 'feat/x');
  git('push', '-q', join(dir, 'remote.git'), 'feat/x');
  expect(check()).toEqual({ status: 1, stderr: '不部署：现在在 feat/x，文档站只从 dev、main 部署' });
});
