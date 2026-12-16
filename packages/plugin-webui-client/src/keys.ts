// 快捷键按平台取修饰键：Mac 上是 ⌘，其余是 Ctrl，另一个按下时不算。字母照 key 认；Option、Alt 把 key 变成了别的字符时
// 按物理键位认，这样不同键盘布局下不会把别的字母误认成快捷键。不占浏览器保留的 ⌘N、⌘T、⌘W、Ctrl+Tab

interface Shortcut {
  key: string;
  shift?: boolean;
  alt?: boolean;
}

const SHORTCUTS = {
  search: { key: 'k' },
  newSession: { key: 'o', shift: true },
  toggleLeft: { key: 'b' },
  toggleRight: { key: 'b', alt: true },
} satisfies Record<string, Shortcut>;

type ShortcutName = keyof typeof SHORTCUTS;

const isMac = () => /Mac|iPhone|iPad|iPod/.test(navigator.platform);

/** 悬停提示与菜单项右侧写的键 */
export function shortcutLabel(name: ShortcutName): string {
  const { key, shift, alt }: Shortcut = SHORTCUTS[name];
  const letter = key.toUpperCase();
  if (isMac()) return `${alt ? '⌥' : ''}${shift ? '⇧' : ''}⌘${letter}`;
  return ['Ctrl', alt && 'Alt', shift && 'Shift', letter].filter(Boolean).join('+');
}

export function shortcutOf(event: KeyboardEvent): ShortcutName | undefined {
  if (event.defaultPrevented) return undefined;
  const mac = isMac();
  if (!(mac ? event.metaKey : event.ctrlKey) || (mac ? event.ctrlKey : event.metaKey)) return undefined;
  const letter = /^[a-z]$/i.test(event.key)
    ? event.key.toLowerCase()
    : /^Key([A-Z])$/.exec(event.code)?.[1].toLowerCase();
  return (Object.keys(SHORTCUTS) as ShortcutName[]).find(name => {
    const { key, shift, alt }: Shortcut = SHORTCUTS[name];
    return key === letter && Boolean(shift) === event.shiftKey && Boolean(alt) === event.altKey;
  });
}

/** 在选中的标签上关闭它的键，按平台写：Mac 上标着 delete 的键送出 Backspace（fn+delete 才送出 Delete），两个都认 */
export function closeTabKey(): { aria: string; label: string; matches(key: string): boolean } {
  return isMac()
    ? { aria: 'Backspace', label: '⌫', matches: key => key === 'Backspace' || key === 'Delete' }
    : { aria: 'Delete', label: 'Delete', matches: key => key === 'Delete' };
}

export function moveOption(key: string, at: number, size: number, id: (i: number) => string, set: (i: number) => void) {
  if (key !== 'ArrowDown' && key !== 'ArrowUp') return false;
  const next = (at + (key === 'ArrowDown' ? 1 : -1) + size) % size;
  set(next);
  document.getElementById(id(next))?.scrollIntoView({ block: 'nearest' });
  return true;
}

/** 输入法组字时的按键（回车上屏、Esc 取消候选）不算：Safari 在组字结束后仍会送出这次按键的 keydown，keyCode 是 229 */
export function composing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

// 模态对话框打开时，即使焦点落到正文，Esc 也归它。按住 Esc 关掉弹层后，自动重复的按键不再作用于下层。
export function isPageEscape(event: KeyboardEvent): boolean {
  return (
    event.key === 'Escape' &&
    !event.repeat &&
    !event.defaultPrevented &&
    !composing(event) &&
    !document.querySelector('dialog[open]')
  );
}

/**
 * 这一次按住回车：第一下落在的元素，与按下的是哪一个回车（主键盘与小键盘各有一个，记 code）。元素用弱引用：它被摘掉之后，
 * 不因为这里记着就连同所在的整棵子树留在内存里
 */
let held: { readonly in: WeakRef<EventTarget>; readonly code: string } | undefined;

/** 是回车这个键：输入法上屏的那一下 key 不一定是 Enter（有的浏览器给 Process），按下的键在 code 里 */
const isEnter = (event: KeyboardEvent) =>
  event.key === 'Enter' || event.code === 'Enter' || event.code === 'NumpadEnter';

/**
 * 按住回车不放时自动重复的那几下不算：取消默认动作（点按钮、交表单），也不往下传（各处自己写的回车处理收不到它）。
 * 第一下已经做了事，焦点常常随之被挪到别的元素上（对话框开了或关了、列表换了、一行没了、编辑框出现了），后面的几下
 * 不该落在它上面再做一遍。在多行输入里按住的不拦：照常换行，这个多行输入上组件自己的回车处理也照常收到（会话输入框
 * 的回车照它自己的规则）；只认第一下就落在这个多行输入里的，带 Ctrl、Cmd 的不是换行（是组件自己的快捷键），照拦。
 * 别的键不管
 */
function ignoreHeldEnter(event: KeyboardEvent): void {
  // 第一下：回车这个键。途中另按的别的键（修饰键、经过输入法的别的键）不算重新开始。带 Ctrl、Cmd 的第一下是组件自己的
  // 快捷键，不是在这个多行输入里换行的开头：不记落点
  if (!event.repeat) {
    if (isEnter(event)) {
      held =
        event.ctrlKey || event.metaKey ? undefined : { in: new WeakRef(event.target as EventTarget), code: event.code };
    }
    return;
  }
  if (event.key !== 'Enter') return;
  const newline = event.target instanceof HTMLTextAreaElement && !event.ctrlKey && !event.metaKey;
  if (newline && event.target === held?.in.deref()) return;
  event.preventDefault();
  event.stopPropagation();
}

/**
 * 按住的那个回车松开，这一次按住结束：记下的落点不留给下一次。下一次按住的第一下页面没收到时，留着的话落到同一个多行输入上的
 * 自动重复会被当成在它里面按住的。另一个回车的松开不算：主键盘与小键盘的回车交替按住时，后按的那个还按着
 */
function releaseHeldEnter(event: KeyboardEvent): void {
  if (isEnter(event) && event.code === held?.code) held = undefined;
}

/** 窗口失去焦点，这一次按住同样结束：之后回车的松开页面收不到 */
function forgetHeldEnter(): void {
  held = undefined;
}

/**
 * 把按住回车的规则装到文档上，返回摘掉它的函数。装在捕获阶段：先于元素上各处自己的按键处理，也才拦得住往下传；
 * 同样装在文档或窗口捕获阶段的别的监听不归它拦
 */
export function watchHeldEnter(): () => void {
  document.addEventListener('keydown', ignoreHeldEnter, true);
  document.addEventListener('keyup', releaseHeldEnter, true);
  window.addEventListener('blur', forgetHeldEnter);
  return () => {
    document.removeEventListener('keydown', ignoreHeldEnter, true);
    document.removeEventListener('keyup', releaseHeldEnter, true);
    window.removeEventListener('blur', forgetHeldEnter);
  };
}
