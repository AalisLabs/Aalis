import { Check, CircleAlert, X } from 'lucide-react';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { tr } from '../language';
import { Button } from './Button';
import { LogsLink } from './FetchError';
import { firstClick } from './gesture';
import { IconButton } from './IconButton';
import './Toast.css';

// 插件与后台事件走「需要处理」，不弹 Toast。

interface ToastInput {
  /** 语气：与颜色令牌同名 */
  kind: 'success' | 'danger';
  text: string;
  /** 撤销一类的后续操作 */
  action?: { label: string; run(): void };
  /** 出错的来源插件实例：出错的这一条带「查看日志」 */
  source?: string;
}

const LIMIT = 3;
const DURATION_MS = 4_000;
const ACTION_DURATION_MS = 8_000;
const ICONS = { success: Check, danger: CircleAlert };

const ShowToast = createContext<(toast: ToastInput) => void>(() => {
  throw new Error(tr('toastOutsideProvider'));
});

/** 弹一条 Toast：成功 4 秒后消失，带动作的 8 秒，出错的不自动消失 */
export const useToast = () => useContext(ShowToast);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Array<ToastInput & { id: number }>>([]);
  const nextId = useRef(0);
  const show = useCallback((toast: ToastInput) => {
    const id = ++nextId.current;
    setToasts(list => {
      // 出错的不自动消失：自动重复的同一句（每来一条回复标一次已读，次次失败）不往上堆。带后续操作的照加，各条的操作各管各的
      const showing = list.some(item => item.text === toast.text && item.source === toast.source);
      if (toast.kind === 'danger' && !toast.action && showing) return list;
      const next = [...list, { ...toast, id }];
      // 上限只管会到时消失的，旧的先走；出错的不自动消失，留到用户关掉
      const over = new Set(next.filter(item => item.kind !== 'danger').slice(0, -LIMIT));
      return next.filter(item => !over.has(item));
    });
  }, []);
  const dismiss = useCallback((id: number) => setToasts(list => list.filter(toast => toast.id !== id)), []);
  // 鼠标停在通知上或键盘聚焦其中时全部暂停计时，离开后各自接着剩下的时间
  const [hovered, setHovered] = useState(false);
  const [focus, setFocus] = useState<HTMLElement | null>(null);
  // 关闭或挤掉带焦点的通知时，浏览器可能不派发失焦事件。
  useLayoutEffect(() => {
    if (focus && !focus.isConnected) setFocus(null);
  });

  return (
    <ShowToast.Provider value={show}>
      {children}
      <section
        className="toasts"
        aria-label={tr('notifications')}
        aria-live="polite"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={event => setFocus(event.target)}
        onBlur={() => setFocus(null)}
      >
        {toasts.map(toast => (
          <ToastItem key={toast.id} toast={toast} paused={hovered || focus !== null} onDismiss={dismiss} />
        ))}
      </section>
    </ShowToast.Provider>
  );
}

interface ToastItemProps {
  toast: ToastInput & { id: number };
  paused: boolean;
  onDismiss(id: number): void;
}

function ToastItem({ toast, paused, onDismiss }: ToastItemProps) {
  const remaining = useRef(
    toast.kind === 'danger' ? Number.POSITIVE_INFINITY : toast.action ? ACTION_DURATION_MS : DURATION_MS,
  );
  const Icon = ICONS[toast.kind];

  useEffect(() => {
    if (paused || remaining.current === Number.POSITIVE_INFINITY) return;
    const startedAt = Date.now();
    const timer = setTimeout(() => onDismiss(toast.id), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current -= Date.now() - startedAt;
    };
  }, [paused, onDismiss, toast.id]);

  return (
    <div className="toast" data-kind={toast.kind} role={toast.kind === 'danger' ? 'alert' : undefined}>
      <Icon aria-hidden />
      <p className="toast-text">{toast.text}</p>
      {toast.action && (
        <Button
          variant="text"
          onClick={firstClick(() => {
            toast.action?.run();
            onDismiss(toast.id);
          })}
        >
          {toast.action.label}
        </Button>
      )}
      {toast.kind === 'danger' && toast.source && <LogsLink source={toast.source} />}
      <IconButton icon={X} label={tr('close')} onClick={firstClick(() => onDismiss(toast.id))} />
    </div>
  );
}
