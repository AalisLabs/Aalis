import { describe, expect, it } from 'vitest';
import { type CompressionUsage, compressionDue, compressionLine } from '../../packages/api-memory/src/index.js';

// ════════════════════════════════════════════════════════════
// compressionLine 是用量一维的线：压缩线为正时 E = min(压缩线 × 窗口, 裁剪预算的十六分之十五)，压缩线为 0 或没设时取
// 裁剪预算。
// compressionDue 有两维，任一维到线即该压缩。
// 用量一维：压缩线为正时，用量到 E、且可压缩部分至少是 E 的一半时该压缩；这次被硬裁剪过的，可压缩部分至少是 E 与用量中较小的
// 那个的四分之一就该压缩；压缩线为 0 或没设时不按用量判（这时 compressionLine 取的裁剪预算只是上限，不是触发线）。
// 条数一维：会话历史的条数到条数线即该压缩；条数线为 0 或没设时不按条数判。
// ════════════════════════════════════════════════════════════

/** 窗口 10 万、裁剪预算 9 万，没被硬裁剪、会话条数 0 */
const usage = (used: number, compressible: number, more: Partial<CompressionUsage> = {}): CompressionUsage => ({
  used,
  contextWindow: 100_000,
  tokenBudget: 90_000,
  compressible,
  trimmed: false,
  historyMessages: 0,
  ...more,
});

describe('compressionLine', () => {
  it('压缩线为正时取压缩线乘窗口与裁剪预算的十六分之十五中较小的那个，到线时离硬裁剪还有余量', () => {
    expect(compressionLine(usage(0, 0), 0.5)).toBe(50_000);
    expect(compressionLine(usage(0, 0), 0.95)).toBe(84_375);
  });

  it('窗口一百万、回复预留 131072 时，八成的压缩线照样是八成', () => {
    const large = { contextWindow: 1_000_000, tokenBudget: 1_000_000 - 131_072 - 512 };
    expect(compressionLine(large, 0.8)).toBe(800_000);
  });

  it('压缩线为 0 或没设时取裁剪预算', () => {
    expect(compressionLine(usage(0, 0), 0)).toBe(90_000);
    expect(compressionLine(usage(0, 0), undefined)).toBe(90_000);
  });
});

describe('compressionDue：用量一维', () => {
  it('压缩线为 0 或没设时不判用量：用量超过裁剪预算、被硬裁剪过也不判', () => {
    for (const trimmed of [false, true]) {
      expect(compressionDue(usage(99_000, 99_000, { trimmed }), {})).toBe(false);
      expect(compressionDue(usage(99_000, 99_000, { trimmed }), { compressAt: 0 })).toBe(false);
    }
  });

  it('用量到线、可压缩部分至少是线的一半时该压缩', () => {
    const lines = { compressAt: 0.5 };
    expect(compressionDue(usage(50_000, 25_000), lines)).toBe(true);
    expect(compressionDue(usage(49_999, 25_000), lines), '用量没到线').toBe(false);
    expect(compressionDue(usage(80_000, 24_999), lines), '能压掉的不到线的一半').toBe(false);
  });

  it('压缩线乘窗口高于裁剪预算的十六分之十五时以后者为线', () => {
    const lines = { compressAt: 0.8 };
    const budget = { tokenBudget: 64_000 };
    expect(compressionDue(usage(60_000, 30_000, budget), lines)).toBe(true);
    expect(compressionDue(usage(59_999, 30_000, budget), lines), '用量没到线').toBe(false);
    expect(compressionDue(usage(60_000, 29_999, budget), lines), '回差也按这条线的一半').toBe(false);
  });

  it.each([
    ['过线，按线的四分之一', 62_000, 15_000],
    ['没到线（窗口填得比实际大，裁短了才收下），按用量的四分之一', 14_000, 3500],
  ])('这次被硬裁剪过：用量没到线也算到线，能压掉的够不够这样判：%s', (_name, used, enough) => {
    // 线 = min(0.8 × 10 万, 6.4 万 × 15 / 16) = 6 万
    const lines = { compressAt: 0.8 };
    const trimmed = { tokenBudget: 64_000, trimmed: true };
    expect(compressionDue(usage(used, enough, trimmed), lines)).toBe(true);
    expect(compressionDue(usage(used, enough - 1, trimmed), lines)).toBe(false);
    if (used < 60_000)
      expect(compressionDue(usage(used, used, { tokenBudget: 64_000 }), lines), '没被裁剪过').toBe(false);
  });
});

describe('compressionDue：条数一维', () => {
  it('会话条数到条数线即该压缩，与用量无关', () => {
    const lines = { historyLimit: 300 };
    expect(compressionDue(usage(0, 0, { historyMessages: 300 }), lines)).toBe(true);
    expect(compressionDue(usage(0, 0, { historyMessages: 301 }), lines)).toBe(true);
    expect(compressionDue(usage(0, 0, { historyMessages: 299 }), lines), '没到线').toBe(false);
  });

  it('条数线为 0 或没设时不按条数判', () => {
    const many = usage(0, 0, { historyMessages: 100_000 });
    expect(compressionDue(many, {})).toBe(false);
    expect(compressionDue(many, { historyLimit: 0 })).toBe(false);
    expect(compressionDue(many, { compressAt: 0.8, historyLimit: 0 })).toBe(false);
  });

  it('两维谁先到谁触发', () => {
    const lines = { compressAt: 0.5, historyLimit: 300 };
    expect(compressionDue(usage(50_000, 25_000, { historyMessages: 10 }), lines), '用量先到').toBe(true);
    expect(compressionDue(usage(1000, 500, { historyMessages: 300 }), lines), '条数先到').toBe(true);
    expect(compressionDue(usage(1000, 500, { historyMessages: 299 }), lines), '都没到').toBe(false);
  });
});
