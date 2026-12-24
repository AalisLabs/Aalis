// 指针按着的这一会儿：从按下到点击发完。浏览器只在按下与松开落在同一个元素上时发出点击：中间版面挪了，这一下就点空

/** 松开之后至多等点击这么久：触屏抬手之后浏览器才补发 mousedown（焦点这时才换）与点击，挪开了才松手的没有点击 */
const CLICK_WAIT_MS = 400;

let pressed = false;
let timer: ReturnType<typeof setTimeout> | undefined;
/** 等这一下完了再做的 */
const steps: (() => void)[] = [];

const over = () => {
  clearTimeout(timer);
  pressed = false;
  for (const run of steps.splice(0)) run();
};
const overIn = (ms: number) => {
  clearTimeout(timer);
  timer = setTimeout(over, ms);
};

const down = () => {
  clearTimeout(timer);
  pressed = true;
};
window.addEventListener('pointerdown', down, true);
window.addEventListener('pointerup', () => overIn(CLICK_WAIT_MS), true);
// 点击先交给它的处理函数
window.addEventListener('click', () => overIn(0), true);
// 被系统接走的（滚动、手势）没有点击
window.addEventListener('pointercancel', over, true);
// 松开有时收不到（macOS 上按出右键菜单、拖滚动条）：指针没按着键地移动，或敲了键盘，就是早松开了
window.addEventListener('pointermove', event => event.buttons === 0 && over(), true);
window.addEventListener('keydown', over, true);

/** 会挪动版面的一步：没按着时当场做，按着时等点击发完再做 */
export function afterPress(run: () => void) {
  if (pressed) steps.push(run);
  else run();
}
