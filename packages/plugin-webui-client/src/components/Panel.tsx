import { ArrowDown, ArrowLeft, type LucideIcon } from 'lucide-react';
import { type ReactNode, useId, useRef, useState } from 'react';
import { useBack } from '../back';
import { tr } from '../language';
import { IconButton } from './IconButton';
import './Panel.css';

interface PanelProps {
  title: ReactNode;
  /** 标题前的图标 */
  icon?: LucideIcon;
  /** 标题旁的副信息，弱化色 */
  meta?: ReactNode;
  /** 头部右侧的图标按钮，最多三个，其余进「更多」 */
  actions?: ReactNode;
  /** 上一层的地址：手机上一层占满一屏，头部左边是回上一层的按钮 */
  back?: string;
  /** 头部下面常显的一条提示，不随正文滚动 */
  banner?: ReactNode;
  /** 正文下面常显的部分，不随正文滚动 */
  footer?: ReactNode;
  /** 正文贴着底部：停在底部时新内容出现在视野里，往上翻看时不被拽走；不在最底下时右下角浮着「回到最新」 */
  anchor?: 'end';
  children: ReactNode;
}

function Back({ to }: { to: string }) {
  const goBack = useBack();
  const label = tr('back');
  return (
    <button type="button" className="panel-back" aria-label={label} title={label} onClick={() => goBack(to)}>
      <ArrowLeft aria-hidden />
    </button>
  );
}

/**
 * 贴着底部的正文：滚动的起点在底部，停在起点时新内容出现在视野里，离开起点时浏览器让看着的那段不动。不在起点时
 * 「回到最新」浮在正文右下角、底部常显部分之上，点了回到起点，接着贴底跟随
 */
function EndAnchored({ children }: { children: ReactNode }) {
  const body = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  return (
    <>
      <div
        ref={body}
        className="panel-body"
        data-anchor="end"
        // 起点在底部：在最底下时 scrollTop 是 0，往上翻是负的；不到 1 像素的算在最底下
        onScroll={event => setAway(event.currentTarget.scrollTop < -1)}
      >
        <div className="panel-content">{children}</div>
      </div>
      {away && (
        <div className="panel-latest">
          <IconButton icon={ArrowDown} label={tr('jumpToLatest')} onClick={() => body.current?.scrollTo({ top: 0 })} />
        </div>
      )}
    </>
  );
}

/** 一栏：固定高度的头部，下面是可滚动的正文 */
export function Panel({ title, icon: Icon, meta, actions, back, banner, footer, anchor, children }: PanelProps) {
  const titleId = useId();
  return (
    <section className="panel" aria-labelledby={titleId}>
      <header className="header-bar panel-header">
        {back !== undefined && <Back to={back} />}
        {Icon && <Icon aria-hidden />}
        <h2 id={titleId} className="panel-title">
          {title}
        </h2>
        {meta && <span className="panel-meta">{meta}</span>}
        {actions && <div className="panel-actions">{actions}</div>}
      </header>
      {banner && <p className="panel-banner">{banner}</p>}
      {anchor ? <EndAnchored>{children}</EndAnchored> : <div className="panel-body">{children}</div>}
      {footer}
    </section>
  );
}
