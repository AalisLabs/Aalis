import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// ════════════════════════════════════════════════════════════
// 登记显示的状态不存，由登记上的目标、失败与它的激活现算（plugin-activation.ts 的 stateOf）：core 里没有任何一处写
// entry.state。entry.activation 只有两处写：起一次激活时挂上（activatePlugin），它关完的那个同步段里清掉
// （PluginManager 的 #released）。「同一个 id 上一次关完才起新的」「离开 deactivating 与放开登记是同一刻」都靠这两处：
// 多一处写就多一个可能对不上的地方。新增写入点先单独评估这项 core 改动，再更新这里写死的处数。
// ════════════════════════════════════════════════════════════

const SRC = join(__dirname, '../../packages/core/src');

/** 赋值写入点（排除 ==/=== 比较）。 */
const WRITE_RE = /\b(?:entry|other)\.(state|activation)\s*=(?!=)/g;

/** 文件 → { state 写入点数, activation 写入点数 } 的固定期望值。 */
const FROZEN: Record<string, { state: number; activation: number }> = {
  // activatePlugin 挂一次激活
  'orchestration/plugin-activation.ts': { state: 0, activation: 1 },
  // #released 清一次激活引用
  'orchestration/plugin.ts': { state: 0, activation: 1 },
};

function countWrites(content: string): { state: number; activation: number } {
  const counts = { state: 0, activation: 0 };
  for (const match of content.matchAll(WRITE_RE)) counts[match[1] as 'state' | 'activation']++;
  return counts;
}

describe('登记的状态不存、激活引用只有挂上与清掉两处写', () => {
  for (const [file, expected] of Object.entries(FROZEN)) {
    it(`${file}：state=${expected.state} / activation=${expected.activation}`, () => {
      const content = readFileSync(join(SRC, file), 'utf-8');
      expect(
        countWrites(content),
        `${file} 的 entry.state/entry.activation 写入点数变了。状态由 stateOf 现算，不写；激活引用只在起激活时挂上、` +
          `关完时清掉。确属必要的新写入点，单独评估后更新这里写死的处数。`,
      ).toEqual(expected);
    });
  }

  it('FROZEN 名单外的 core 源文件零写入点', () => {
    const offenders: string[] = [];
    for (const name of readdirSync(SRC, { recursive: true }) as string[]) {
      if (!/\.ts$/.test(name) || name.endsWith('.d.ts') || name.replace(/\\/g, '/') in FROZEN) continue;
      const content = readFileSync(join(SRC, name), 'utf-8');
      if (WRITE_RE.test(content)) offenders.push(name);
      WRITE_RE.lastIndex = 0;
    }
    expect(offenders, '新文件里出现 entry.state/entry.activation 写入点——单独评估后纳入 FROZEN').toEqual([]);
  });

  it('负对照：读取、宽松比较与严格比较均不算写入', () => {
    expect(
      countWrites(`
      const current = entry.activation;
      if (entry.state === 'active' || other.state == 'pending') return;
      if (entry.activation === current || other.activation == null) return;
    `),
    ).toEqual({ state: 0, activation: 0 });
  });

  it('正对照：额外的状态写入或激活引用写入会改变计数', () => {
    const file = 'orchestration/plugin-activation.ts';
    const original = readFileSync(join(SRC, file), 'utf8');
    expect(countWrites(`${original}\nentry.state = 'pending';`)).toEqual({ state: 1, activation: 1 });
    expect(countWrites(`${original}\nother.activation = undefined;`)).toEqual({ state: 0, activation: 2 });
  });
});
