import { type MouseEvent, type ReactNode, type SyntheticEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { useLatestRequest } from '../requests';
import './Dialog.css';

/** 对话框打开后多久内不接受确认 */
const ARM_MS = 500;

/**
 * 确认在对话框打开后一小段时间内不算数：交回判一次点按算不算的函数。shown 变成真值、换成另一个真值时重新起算。
 * 打开对话框的那一下连点、早就瞄着那个位置的一下，不该落到刚出现的确认上。对话框真正打开后才起算：Dialog 的 showModal
 * 在提交时执行，这里紧接着它、在同一次提交里记下时刻，两者之间插不进点按（等到提交之后的副作用里才记，框已经点得到、
 * 时刻还是上一次的）。按点按发生的时刻判断，主线程忙时排队晚到的也算在内
 */
export function useArmed(shown: unknown) {
  const openedAt = useRef(0);
  useLayoutEffect(() => {
    if (shown) openedAt.current = performance.now();
  }, [shown]);
  return (event: SyntheticEvent) => event.timeStamp - openedAt.current >= ARM_MS;
}

// 对话框关闭或换目标时作废这一轮请求对框内状态的写入，操作本身仍会完成。
export function useDialogRequest(target: unknown) {
  const [busy, setBusy] = useState(false);
  const start = useLatestRequest(target);
  useLayoutEffect(() => setBusy(false), [target]);
  const begin = () => {
    const current = start();
    setBusy(true);
    return () => {
      if (!current()) return false;
      setBusy(false);
      return true;
    };
  };
  return { busy, begin };
}

interface DialogProps {
  open: boolean;
  title: string;
  /** Esc 经它交给调用方，由调用方关掉 */
  onClose(): void;
  /**
   * 确认框窄，带表单的宽；full 在手机上占满全屏，正文是一块自己滚动的区域（日志）；read 是读长文的：更宽，高度不随正文变，
   * 正文里放标签页，由标签页的内容区滚动
   */
  size?: 'confirm' | 'form' | 'full' | 'read';
  /** 按钮行：「取消」在左，确认的动作在右。打开时焦点落在标了 data-autofocus 的元素上 */
  footer?: ReactNode;
  children: ReactNode;
}

/**
 * 模态对话框：浏览器负责焦点圈在框内、背景不可操作，关闭后焦点回到打开它的元素。按钮行里危险的确认（危险的主要按钮）
 * 在打开后一小段时间内不接受点按：手机上菜单与对话框都贴底弹出，菜单项与确认按钮叠在同一处，连点的第二下不落到刚出现的
 * 确认上。按下的那一下一并拦掉：不拦的话浏览器在按下时就把焦点带到危险的确认上，之后按回车落在它上面
 */
export function Dialog({ open, title, onClose, size = 'confirm', footer, children }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  // 关上都经 close()，浏览器这才把焦点还给打开它的元素：open 变假时是，开着被卸下时也是。卸下时要赶在节点离开文档之前，
  // 所以用 useLayoutEffect（它的清理在节点摘掉之前跑）。打开的操作发生在框架文档里时（插件前端请宿主开确认框）浏览器
  // 记不到那个元素，关上后焦点停在 body 或关上的框里：这时还给打开时宿主的焦点元素（框架所在的 iframe；它已不在文档里时
  // focus() 什么都不做）
  useLayoutEffect(() => {
    if (!open) return;
    const dialog = ref.current as HTMLDialogElement;
    const opener = document.activeElement as HTMLElement | null;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    return () => {
      dialog.close();
      const focused = document.activeElement;
      if (focused === document.body || dialog.contains(focused)) opener?.focus();
    };
  }, [open]);
  // 有焦点的那一个被摘掉（移除了的一行、换掉的列表）：焦点放到顶上来的那一个上，没有就放回打开时的那一个，不掉出对话框
  useLayoutEffect(() => {
    if (!open) return;
    const dialog = ref.current as HTMLDialogElement;
    let focused: Node | null = document.activeElement;
    const remember = (event: FocusEvent) => {
      focused = event.target as Node;
    };
    const observer = new MutationObserver(records => {
      const gone = records.find(({ removedNodes }) => [...removedNodes].some(node => node.contains(focused)));
      if (!gone || document.activeElement !== document.body) return;
      const { previousSibling: before, target } = gone;
      const next = before ? (before.nextSibling ?? before) : target.firstChild;
      const button = next instanceof Element ? next.querySelector<HTMLElement>('button:enabled') : null;
      (button ?? dialog.querySelector<HTMLElement>('[data-autofocus]'))?.focus();
    });
    dialog.addEventListener('focusin', remember);
    observer.observe(dialog, { childList: true, subtree: true });
    return () => {
      dialog.removeEventListener('focusin', remember);
      observer.disconnect();
    };
  }, [open]);
  const armed = useArmed(open);
  const hold = (event: MouseEvent) => {
    if (armed(event) || !(event.target as Element).closest('button[data-danger][data-variant="primary"]')) return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <dialog
      ref={ref}
      className="dialog"
      data-size={size}
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
    >
      {open && (
        <>
          <h2 id={titleId} className="dialog-title">
            {title}
          </h2>
          <div className="dialog-body">{children}</div>
          {footer && (
            <div className="dialog-footer" onClickCapture={hold} onMouseDownCapture={hold}>
              {footer}
            </div>
          )}
        </>
      )}
    </dialog>
  );
}
