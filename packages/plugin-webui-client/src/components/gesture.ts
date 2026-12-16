import type { MouseEvent } from 'react';

// 非左键和按着修饰键的点击交给浏览器处理。
export const isPlainClick = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

/**
 * 点了之后这一项就没了、由别的项顶上来的那些按钮用（列表换了的文件夹项、移除了的一行）：鼠标、触屏连点的第二下起落在
 * 顶上来的那一项上，不算。按住回车不放的自动重复由全界面的那条规则管（keys.ts 的 ignoreHeldEnter）
 */
export const firstClick = (run: () => void) => (event: MouseEvent) => {
  if (event.detail <= 1) run();
};
