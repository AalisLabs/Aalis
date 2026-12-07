import { expect, it } from 'vitest';
import { mapMarketplace } from '../../packages/plugin-webui-server/src/routes/marketplace-concurrency.js';

it('市场清单最多并发查询八个包，结果保持输入顺序', async () => {
  let active = 0;
  let peak = 0;
  const result = await mapMarketplace(
    Array.from({ length: 24 }, (_, i) => i),
    new AbortController().signal,
    async i => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 1));
      active--;
      return i * 2;
    },
  );
  expect(peak).toBe(8);
  expect(result).toEqual(Array.from({ length: 24 }, (_, i) => i * 2));
});

it('客户端断开后停止安排查询，舍弃未完成的清单', async () => {
  const controller = new AbortController();
  let started = 0;
  await expect(
    mapMarketplace(
      Array.from({ length: 30 }, (_, i) => i),
      controller.signal,
      async i => {
        started++;
        if (i === 0) controller.abort();
        return i;
      },
    ),
  ).resolves.toBeUndefined();
  expect(started).toBeLessThanOrEqual(8);
});
