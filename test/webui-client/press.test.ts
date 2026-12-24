// @vitest-environment jsdom
import { fireEvent } from '@testing-library/dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { afterPress } from '../../packages/plugin-webui-client/src/press';

// ════════════════════════════════════════════════════════════
// 会挪动版面的一步（设置的一行收起）在指针按着时等这一下点完再做：按下与点击之间版面挪了，浏览器不发点击
// ════════════════════════════════════════════════════════════

let log: string[];
const later = (step: string) => afterPress(() => log.push(step));
/** jsdom 没有 PointerEvent，fireEvent 带不上 buttons */
const move = (buttons: number) => fireEvent(document.body, new MouseEvent('pointermove', { bubbles: true, buttons }));
/** 点击、按键自己的处理函数，看它与等着的一步谁先 */
const listen = () => log.push('处理函数');
beforeEach(() => {
  vi.useFakeTimers();
  log = [];
  for (const type of ['click', 'keydown'] as const) document.body.addEventListener(type, listen);
});
afterEach(() => {
  for (const type of ['click', 'keydown'] as const) document.body.removeEventListener(type, listen);
  // 做完的不再影响下一条
  vi.runAllTimers();
  later('当场');
  expect(log.at(-1)).toBe('当场');
  vi.useRealTimers();
});

it('没按着时当场做；按着时等点击的处理函数做完再做', () => {
  later('没按着');
  expect(log).toEqual(['没按着']);

  fireEvent.pointerDown(document.body);
  later('等着的');
  vi.advanceTimersByTime(5000);
  fireEvent.pointerUp(document.body);
  fireEvent.click(document.body);
  expect(log).toEqual(['没按着', '处理函数']);
  vi.advanceTimersByTime(0);
  expect(log).toEqual(['没按着', '处理函数', '等着的']);
});

it('触屏抬手之后才补发点击：抬手到点击之间来的也等点击', () => {
  fireEvent.pointerDown(document.body, { pointerType: 'touch' });
  fireEvent.pointerUp(document.body, { pointerType: 'touch' });
  vi.advanceTimersByTime(100);
  later('换焦点时收起');
  fireEvent.click(document.body);
  vi.advanceTimersByTime(0);
  expect(log).toEqual(['处理函数', '换焦点时收起']);
});

it('松开之后没有点击的（挪开了才松手）过一会儿就做；被系统接走的（滚动、手势）当场做', () => {
  fireEvent.pointerDown(document.body);
  later('挪开了');
  fireEvent.pointerUp(document.body);
  vi.advanceTimersByTime(500);
  expect(log).toEqual(['挪开了']);

  fireEvent.pointerDown(document.body);
  later('滚走了');
  fireEvent.pointerCancel(document.body);
  expect(log).toEqual(['挪开了', '滚走了']);
});

it.each([
  ['敲键盘', () => fireEvent.keyDown(document.body, { key: 'Enter' }), ['等着的', '处理函数']],
  ['指针没按着键地移动', () => move(0), ['等着的']],
])('收不到松开的（按出右键菜单、拖滚动条）：之后%s就当松开了，那个键做的事不再等', (_how, act, done) => {
  fireEvent.pointerDown(document.body);
  fireEvent.contextMenu(document.body);
  later('等着的');
  move(2);
  vi.advanceTimersByTime(5000);
  expect(log).toEqual([]);
  act();
  expect(log).toEqual(done);
});

it('松开之后马上又按下：两次按着时要做的都等第二下点完', () => {
  fireEvent.pointerDown(document.body);
  later('第一次');
  fireEvent.pointerUp(document.body);
  fireEvent.pointerDown(document.body);
  later('第二次');
  vi.advanceTimersByTime(5000);
  expect(log).toEqual([]);
  fireEvent.pointerUp(document.body);
  fireEvent.click(document.body);
  vi.advanceTimersByTime(0);
  expect(log).toEqual(['处理函数', '第一次', '第二次']);
});
