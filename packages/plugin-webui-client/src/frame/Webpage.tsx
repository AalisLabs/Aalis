import { FRAME_SANDBOX } from '@aalis/api-webui';
import { useEffect, useState } from 'react';
import { useForgetPrevious } from '../back';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { FetchError } from '../components/FetchError';
import { tr } from '../language';
import { deleteJson, postJson } from '../rest';
import './Webpage.css';

// 网页组件：别人写的网页，一律当不可信。点开才向宿主要这一次的地址、画进隔离的框架，不随详情自动画：里面的脚本死循环时，
// 刷新页面不会又撞上它。框架自己跳去外站由宿主页面的 CSP 挡（只许框架到本服务）。关掉、换一行、离开页面与关标签页时
// 告诉宿主这个地址作废

interface WebpageProps {
  /** 点开这个组件的路由 */
  path: string;
  /** 会话面板的会话与详情里选中的那一行；换了要重新挂载 */
  target: { sessionId?: string; rowKey?: string };
  title: string;
  /** 页面所属的插件实例：没点开时去看它的日志 */
  source: string;
}

export function Webpage({ path, target, title, source }: WebpageProps) {
  /** 第几次点开，关着时没有：重试也算一次 */
  const [round, setRound] = useState<number>();
  const [result, setResult] = useState<{ src: string } | { error: Error }>();
  const forgetPrevious = useForgetPrevious();

  useEffect(() => {
    if (round === undefined) return;
    let closed = false;
    let token: string | undefined;
    // 没送到也不用管：下次点开这个组件时宿主就换掉它
    const release = () => {
      if (token) deleteJson(`/api/webpages/${token}`, { keepalive: true }).catch(() => {});
    };
    postJson<'POST /api/pages/:instance/:pageKey/webpages/:componentId'>(path, target).then(
      opened => {
        token = opened.token;
        if (closed) return release();
        forgetPrevious();
        setResult({ src: opened.src });
      },
      (error: Error) => {
        if (!closed) setResult({ error });
      },
    );
    window.addEventListener('pagehide', release);
    return () => {
      closed = true;
      window.removeEventListener('pagehide', release);
      release();
      setResult(undefined);
    };
  }, [round]);

  // IPv6 字面地址写不进网页响应头里的来源
  if (location.hostname.startsWith('[')) return <EmptyState title={tr('webpageNeedsHostName')} />;
  const open = () => setRound((round ?? 0) + 1);
  if (result && 'error' in result) return <FetchError what={title} error={result.error} retry={open} source={source} />;
  return (
    <div className="webpage">
      <div className="webpage-bar">
        {result ? (
          <Button onClick={() => setRound(undefined)}>{tr('webpageClose')}</Button>
        ) : (
          <Button busy={round !== undefined} onClick={open}>
            {tr('webpageOpen')}
          </Button>
        )}
        <span className="webpage-note">{tr('webpageNote')}</span>
      </div>
      {result && (
        <iframe
          className="webpage-frame"
          title={title}
          src={result.src}
          sandbox={FRAME_SANDBOX}
          referrerPolicy="no-referrer"
        />
      )}
    </div>
  );
}
