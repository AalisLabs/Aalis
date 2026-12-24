import { expect, it } from 'vitest';
import { type Flavor, runSequence } from './memory-vector-model.js';

// 随机排开的操作序列对着参照模型核（模型与两可的几种见 memory-vector-model.ts）。
// 加大种子数：AALIS_FUZZ_SEEDS=2000；复现单个种子并打印全程记录：AALIS_FUZZ_SEED=38。
const ONE = Number(process.env.AALIS_FUZZ_SEED);
const SEEDS = Number(process.env.AALIS_FUZZ_SEEDS) || 20;
const FROM = Number(process.env.AALIS_FUZZ_FROM) || 1;

it.each<Flavor>([
  'mixed',
  'unreadable',
  'finalize',
  'clear',
  'switch',
])('随机操作序列（%s）：静下来时与历史对得上', async flavor => {
  const bad: string[] = [];
  for (const seed of ONE ? [ONE] : Array.from({ length: SEEDS }, (_, i) => FROM + i)) {
    const { problems, trace } = await runSequence(seed, flavor);
    if (problems.length) bad.push(`种子 ${seed}：${problems.join('；')}`);
    if (ONE) console.info(trace.join('\n'));
  }
  expect(bad).toEqual([]);
}, 3_600_000);
