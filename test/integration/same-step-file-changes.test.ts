import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import checkpointPlugin from '../../packages/plugin-checkpoint/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import { type Call, errorsIn, playSteps } from '../fixtures/agent-steps.js';
import { type ReachDirs, reachDirs, removeDirs } from '../fixtures/reach-host.js';

// ════════════════════════════════════════════════════════════
// 模型在同一步里叫的几次文件改动，效果与一次一次叫一样：先写后追加的两段都在，几次追加按叫的先后，先写后编辑的编辑得到，夹在中间恢复旧
// 版本的也是。真的 agent、工具服务、文件工具、检查点、触及与本地存储，真的磁盘；模型是替身。
// ════════════════════════════════════════════════════════════

let dirs: ReachDirs;
let savedHome: string | undefined;
beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});
afterEach(() => {
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

/** 模型在一步里叫 calls 这几次。交回各次的错误与读工作目录里文件的办法 */
async function step(calls: readonly Call[], before?: (n: number) => Promise<void>) {
  const { results, work } = await playSteps(dirs, [calls], { plugins: [toolSystemPlugin], before });
  return { errors: errorsIn(results), read: (path: string) => readFileSync(join(work, path), 'utf-8') };
}

const ROUNDS = Array.from({ length: 60 }, (_, i) => i);
const LONG = 'X'.repeat(5000);

it('先写后追加：两段都在', async () => {
  const { errors, read } = await step(
    ROUNDS.flatMap(i => [
      ['file_write', { path: `a${i}`, content: LONG }],
      ['file_append', { path: `a${i}`, content: '尾' }],
    ]),
  );
  expect(errors).toEqual([]);
  expect(ROUNDS.filter(i => read(`a${i}`) !== `${LONG}尾`)).toEqual([]);
});

it('连着追加三次：按叫的先后', async () => {
  const { errors, read } = await step(
    ROUNDS.flatMap(i => ['1', '2', '3'].map(content => ['file_append', { path: `b${i}`, content }] as const)),
  );
  expect(errors).toEqual([]);
  expect(ROUNDS.filter(i => read(`b${i}`) !== '123')).toEqual([]);
});

it('先写后编辑、再改名：编辑得到，改名带着编辑后的内容', async () => {
  const { errors, read } = await step(
    ROUNDS.flatMap(i => [
      ['file_mkdir', { path: `d${i}` }],
      ['file_write', { path: `d${i}/c`, content: '原文' }],
      ['file_edit', { path: `d${i}/c`, oldText: '原文', newText: '改过' }],
      ['file_move', { from: `d${i}`, to: `e${i}` }],
    ]),
  );
  expect(errors).toEqual([]);
  expect(ROUNDS.filter(i => read(`e${i}/c`) !== '改过')).toEqual([]);
});

it('执行前的钩子让先叫的后到：仍按叫的先后', async () => {
  const { errors, read } = await step(
    [
      ['file_write', { path: 'f', content: '头' }],
      ['file_append', { path: 'f', content: '尾' }],
    ],
    async n => {
      if (n === 0) await new Promise(resolve => setTimeout(resolve, 50));
    },
  );
  expect(errors).toEqual([]);
  expect(read('f')).toBe('头尾');
});

it('先写、恢复旧版本、再追加：恢复盖掉先写的，追加在恢复之后，先写的那份存成旧版本', async () => {
  const files = Array.from({ length: 20 }, (_, i) => `g${i}`);
  /** 第二步列出来的旧版本 */
  const versionOf = (results: Array<Record<string, unknown>>, file: string) => {
    const listed = results.find(({ path, versions }) => versions && String(path).endsWith(`/${file}`));
    return (listed!.versions as Array<{ version: string }>)[0].version;
  };
  const { results, work } = await playSteps(
    dirs,
    [
      files.map(path => ['file_write', { path, content: '改过' }]),
      files.map(path => ['file_versions', { path }]),
      files.flatMap(path => [
        ['file_write', { path, content: LONG }],
        ['file_restore', results => ({ path, version: versionOf(results, path) })],
        ['file_append', { path, content: '尾' }],
      ]),
    ],
    {
      plugins: [checkpointPlugin, toolSystemPlugin],
      seed: dir => {
        for (const path of files) writeFileSync(join(dir, path), '原文');
      },
    },
  );
  expect(errorsIn(results)).toEqual([]);
  expect(files.map(path => readFileSync(join(work, path), 'utf-8'))).toEqual(files.map(() => '原文尾'));
  const restored = results.filter(result => 'restored' in result);
  expect(restored).toHaveLength(files.length);
  for (const each of restored) expect(each).toMatchObject({ before: { size: LONG.length } });
});
