import { sanitizeForCard } from '@aalis/api-approval';
import { useCallback, useEffect, useRef, useState } from 'react';
import { DiffView } from '../components/DiffView';
import { Disclosure } from '../components/Disclosure';
import { FetchError } from '../components/FetchError';
import { text, tr } from '../language';
import type { SessionClient } from '../protocol/session-client';
import { useSessionQuery } from '../settings/setting-rows';
import { t } from '../texts';
import type { RewindItem } from './live-session';
import './Changes.css';

// 会话面板的「改动」标签：上方一行说明，下面是这个会话经文件工具改过的文件（检查点记下的；状态与路径，改名的写原路径），
// 点开一个在它下面显示与改动前的差异。打开标签时取；一轮结束或回滚检查点变化时重取列表与打开着的文件，
// 重取时留着上一次的

const STATUS = {
  added: t('changeAdded'),
  modified: t('changeModified'),
  deleted: t('changeDeleted'),
  renamed: t('changeRenamed'),
} as const;

interface ChangeVersion {
  ended?: number;
  rewind?: RewindItem;
}

/** request 要是稳定的函数 */
function useRefreshed<T>(request: (client: SessionClient) => Promise<T>, { ended, rewind }: ChangeVersion) {
  const query = useSessionQuery(request);
  const { retry } = query;
  const seen = useRef({ ended, rewind });
  useEffect(() => {
    if (seen.current.ended === ended && seen.current.rewind === rewind) return;
    seen.current = { ended, rewind };
    retry();
  }, [ended, rewind, retry]);
  return query;
}

export function ChangesTab({ sessionId, ...version }: { sessionId: string } & ChangeVersion) {
  const [open, setOpen] = useState<string>();
  const list = useRefreshed(
    useCallback((client: SessionClient) => client.request('changes/list', { sessionId }), [sessionId]),
    version,
  );
  const files = list.value?.files;
  return (
    <div className="session-panel-section">
      <p className="session-panel-note">{tr('changesNote')}</p>
      {list.error && (
        <FetchError what={tr('changesList')} error={list.error} retry={list.retry} stale={files !== undefined} />
      )}
      {files?.length === 0 && <p>{tr('changesEmpty')}</p>}
      {files && files.length > 0 && (
        <ul className="changes">
          {files.map(file => (
            <li key={file.path}>
              <Disclosure
                expanded={open === file.path}
                onToggle={() => setOpen(open === file.path ? undefined : file.path)}
              >
                <span className="changes-status">{text(STATUS[file.status])}</span>
                <span>
                  {sanitizeForCard(file.path)}
                  {file.from !== undefined && tr('changesFrom', { from: sanitizeForCard(file.from) })}
                </span>
              </Disclosure>
              {open === file.path && <FileDiff sessionId={sessionId} path={file.path} {...version} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 一个文件与改动前的差异：文本差异、与改动前相同、二进制或看不了的原因 */
function FileDiff({ sessionId, path, ...version }: { sessionId: string; path: string } & ChangeVersion) {
  const diff = useRefreshed(
    useCallback((client: SessionClient) => client.request('changes/file', { sessionId, path }), [sessionId, path]),
    version,
  );
  if (diff.error) return <FetchError what={tr('changesFile')} error={diff.error} retry={diff.retry} inline />;
  const result = diff.value;
  if (result?.kind === 'text' && result.hunks.length > 0) return <DiffView hunks={result.hunks} />;
  if (!result) return null;
  const note =
    result.kind === 'text' ? tr('changesSame') : result.kind === 'binary' ? tr('changesBinary') : result.reason;
  return <p className="session-panel-note">{note}</p>;
}
