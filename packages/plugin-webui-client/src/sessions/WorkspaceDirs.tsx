import { X } from 'lucide-react';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { firstClick } from '../components/gesture';
import { IconButton } from '../components/IconButton';
import { useToast } from '../components/Toast';
import { useSessionClient } from '../connection';
import { tr } from '../language';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import type { WorkspaceGroup } from '../protocol/session-client';
import { FolderPicker, type Refusal, refusal, useFolderPicker } from './FolderPicker';
import './WorkspaceDirs.css';

// 工作区的目录（工作区的各组带的 dirs）：「目录」对话框与它的增删。目录跟着推送来的各组变，这里不在本地先改

type Dirs = NonNullable<WorkspaceGroup['dirs']>;

/** 入口上写的话：「目录」，有附加目录时带上个数。工作区那一行「更多」里那一项的文字（也是它的读屏名）是它 */
export const dirsLabel = (dirs: Dirs) =>
  dirs.extra.length > 0 ? tr('workspaceDirsWithExtra', { count: dirs.extra.length }) : tr('workspaceDirs');

/**
 * 「目录」对话框：主目录（只读）；附加目录逐行列出，行尾移除（只是移出可写范围，文件不动，不另确认）；下面是路径框加文件夹
 * 列表，「添加」把路径框里的写法交出去，加成了清空路径框。各行的移除与「添加」互不相干：在途时只有自己不能再点，没做成的
 * 原因各写各的，下一次再试时才清掉；框已经关了的弹提示条
 */
export function DirsDialog({
  workspace,
  name,
  dirs,
  onClose,
}: {
  /** 工作区的场所键 */
  workspace: string;
  /** 工作区在界面上的叫法（同名的带区分段），写进标题 */
  name: string;
  dirs: Dirs;
  onClose(): void;
}) {
  const client = useSessionClient();
  const toast = useToast();
  const source = useProvider(SESSION_PROTOCOL);
  const formId = useId();
  const picker = useFolderPicker();
  /** 各件事走到哪：在途，或没做成的原因；做成了的不留。移除按目录记，添加记在空的名下 */
  const [progress, setProgress] = useState<ReadonlyMap<string, 'busy' | Refusal>>(new Map());
  const shown = useRef(true);
  useEffect(
    () => () => {
      shown.current = false;
    },
    [],
  );

  const change = async (method: 'workspace/dirs/add' | 'workspace/dirs/remove', path: string): Promise<boolean> => {
    const adding = method === 'workspace/dirs/add';
    const put = (value?: 'busy' | Refusal) =>
      setProgress(old => {
        const next = new Map(old);
        next.delete(adding ? '' : path);
        return value ? next.set(adding ? '' : path, value) : next;
      });
    put('busy');
    try {
      await client.request(method, { key: workspace, path });
      put();
      return true;
    } catch (err) {
      const action = tr(adding ? 'addExtraDirOf' : 'removeExtraDirOf', { path });
      const failure = refusal(err as Error, path, tr('actionFailed', { action, error: (err as Error).message }));
      if (shown.current) put(failure);
      else toast({ kind: 'danger', text: failure.text, source });
      return false;
    }
  };
  const adding = progress.get('');
  const add = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const { given, path } = picker;
    if (!given || !(await change('workspace/dirs/add', given))) return;
    // 在途时人改过的不清。「添加」这时不能点，焦点原先在它上面的放回路径框；人挪到了别处的不动
    picker.setPath(current => (current.path === path ? { path: '' } : current));
    if (!document.activeElement?.matches(':enabled')) form.querySelector<HTMLElement>('[data-autofocus]')?.focus();
  };

  return (
    <Dialog
      open
      title={tr('workspaceDirsOf', { name })}
      size="form"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{tr('close')}</Button>
          <Button variant="primary" type="submit" form={formId} busy={adding === 'busy'} disabled={!picker.given}>
            {tr('addEntry')}
          </Button>
        </>
      }
    >
      <dl className="page-info dirs-info">
        <div className="page-info-item">
          <dt>{tr('homeDir')}</dt>
          <dd>{dirs.home}</dd>
        </div>
        <div className="page-info-item">
          <dt>{tr('extraDirs')}</dt>
          <dd>
            {dirs.extra.length === 0 ? (
              tr('noExtraDirs')
            ) : (
              <ul className="dirs-extra">
                {dirs.extra.map(path => (
                  <li key={path}>
                    <span>{path}</span>
                    <IconButton
                      icon={X}
                      label={tr('removeExtraDir', { path })}
                      disabled={progress.get(path) === 'busy'}
                      onClick={firstClick(() => void change('workspace/dirs/remove', path))}
                    />
                  </li>
                ))}
              </ul>
            )}
            <p className="dirs-note">{tr('extraDirsShared')}</p>
            {[...progress].map(
              ([path, value]) =>
                path !== '' &&
                value !== 'busy' && (
                  <p key={path} className="session-form-error" role="alert">
                    {value.text}
                  </p>
                ),
            )}
          </dd>
        </div>
      </dl>
      <form id={formId} className="session-form" onSubmit={add}>
        <FolderPicker picker={picker} error={adding === 'busy' ? undefined : adding} />
      </form>
    </Dialog>
  );
}
