import { describe, expect, it } from 'vitest';
import { scriptedInstance, terminalOn } from '../fixtures/terminal.js';

// ════════════════════════════════════════════════════════════
// 帮助页的滚动：Home、End 各有一行写在帮助页上，按下去真的滚到顶、滚到底；视图说明里的 scroll 是钳制过的真实值。
// 终端客户端接在照会话协议回应的替身上（假 TTY，20 行 100 列：帮助页一屏放不下）
// ════════════════════════════════════════════════════════════

/** 打开帮助页，先按完 prelude 里的按键，再按 key，交回按键前后的最后一帧 */
async function framesAroundKey(key: string, prelude: string[] = []): Promise<{ before: string; after: string }> {
  const instance = scriptedInstance();
  const term = await terminalOn(async () => instance.endpoint, { rows: 20, columns: 100 });
  try {
    await term.ctrl('g');
    for (const name of prelude) await term.key(name);
    const before = term.frame();
    await term.key(key);
    return { before, after: term.frame() };
  } finally {
    await term.exit();
  }
}

const scrollOf = (frame: string): { total: number; scroll: number } => {
  const m = frame.match(/help · (\d+) 行 · scroll (\d+)/);
  expect(m, `帧里没有帮助页的视图说明：${JSON.stringify(frame.slice(-200))}`).not.toBeNull();
  const [, total, scroll] = m as RegExpMatchArray;
  return { total: Number(total), scroll: Number(scroll) };
};

describe('帮助页滚动', () => {
  it('按 End 滚到底部：scroll 是钳制后的真实最大值，页尾的提示可见，顶部标题移出视野', async () => {
    const { before, after } = await framesAroundKey('end');
    expect(scrollOf(before).scroll, '起始在顶部').toBe(0);
    expect(before, '视图容不下整页时本用例才有意义').toContain('视图切换');
    expect(before).toMatch(/End\s+到底部/);
    const { total, scroll } = scrollOf(after);
    // 正文 14 行：20 行的终端减去头部、分隔线、底栏与视图说明的框（3 行）
    expect(scroll).toBe(total - 14);
    expect(after).toContain('输入 /help 列出 Aalis 的指令');
    expect(after).not.toContain('视图切换');
  });

  it('按 Home 从底部回到顶部（先 End 滚下去，再 Home 滚回来）', async () => {
    const { before, after } = await framesAroundKey('home', ['end']);
    expect(scrollOf(before).scroll, 'Home 之前先真的不在顶部').toBeGreaterThan(0);
    expect(scrollOf(after).scroll).toBe(0);
    expect(after).toContain('视图切换');
  });
});
