import { describe, expect, it } from 'vitest';
import { inPool } from '../../packages/plugin-sandbox-os/src/pool.js';

// 几处要做的事同时在做的有上限：核对挂载、读受保护的文件的样子、备替身都经它

describe('同时在做的有上限', () => {
  it('至多 width 项同时在做，一项做完就补一项；结果照原来的先后', async () => {
    let running = 0;
    let most = 0;
    const results = await inPool([30, 1, 1, 1, 1], 2, async ms => {
      most = Math.max(most, ++running);
      await new Promise(resolve => setTimeout(resolve, ms));
      running--;
      return ms;
    });
    expect([results, most]).toEqual([[30, 1, 1, 1, 1], 2]);
  });

  it('有做不成的：抛它的错；没有要做的：空的', async () => {
    const fails = inPool([1, 2], 8, async n => {
      if (n === 2) throw new Error('第二项');
    });
    await expect(fails).rejects.toThrow('第二项');
    expect(await inPool([], 8, async () => 1)).toEqual([]);
  });
});
