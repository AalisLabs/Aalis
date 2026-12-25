import {
  createContext,
  type FormEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
} from 'react';
import { Button } from '../components/Button';
import { Dialog, useDialogRequest } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { useSessionClient } from '../connection';
import { tr } from '../language';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import {
  INTERNAL_ERROR,
  isNotFound,
  RequestError,
  type SessionSummary,
  type WorkspaceGroup,
} from '../protocol/session-client';
import { FolderPicker, type Refusal, refusal, useFolderPicker } from './FolderPicker';
import { HoldingsLine } from './holdings';
import { useMine } from './mine';
import { DirsDialog } from './WorkspaceDirs';
import './actions.css';

// 工作区的对话框：新建（路径框，下面是服务端逐层列出的本机文件夹）、目录（见 WorkspaceDirs）与取消登记的确认，由
// WorkspaceActionsProvider 挂在页面级、左栏经 useWorkspaceActions 打开。新的一组、删掉的会话、改了的目录都靠列表的推送
// 出现与消失，这里不在本地先改

/** 项目工作区：带登记的目录，能取消登记 */
type ProjectWorkspace = WorkspaceGroup & { root: string };
const isProject = (each: WorkspaceGroup): each is ProjectWorkspace => each.root !== undefined;

const hintsByList = new WeakMap<readonly WorkspaceGroup[], ReadonlyMap<string, string>>();

/**
 * 同名的工作区里各个项目工作区的区分段：登记的目录里最后一段之前、足以把同名的几个分开的最短几段（上一级不同就是上一级的
 * 名字）。不重名的没有；默认工作区没有目录，自己不带，与它同名的项目工作区带。目录照它自己的写法切段：斜杠开头的只按斜杠切
 * （反斜杠在那里是名字里的普通字符），其余（盘符开头的）两种分隔符都认
 */
export function workspaceHints(workspaces: readonly WorkspaceGroup[]): ReadonlyMap<string, string> {
  const cached = hintsByList.get(workspaces);
  if (cached) return cached;
  const hints = new Map<string, string>();
  const counts = new Map<string, number>();
  const projects = new Map<string, Array<{ key: string; parent: string[] }>>();
  for (const { key, name, root } of workspaces) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if (root === undefined) continue;
    const same = projects.get(name) ?? [];
    const separator = root.startsWith('/') ? '/' : /[\\/]/;
    same.push({ key, parent: root.split(separator).filter(Boolean).slice(0, -1) });
    projects.set(name, same);
  }
  for (const [name, same] of projects) {
    if (counts.get(name) === 1) continue;
    const deepest = same.reduce((depth, project) => Math.max(depth, project.parent.length), 0);
    for (let depth = 1; ; depth++) {
      const tails = same.map(project => project.parent.slice(-depth).join('/'));
      if (new Set(tails).size < same.length && depth < deepest) continue;
      for (const [index, project] of same.entries()) hints.set(project.key, tails[index] || '/');
      break;
    }
  }
  hintsByList.set(workspaces, hints);
  return hints;
}

/** 工作区的叫法：同名的在名字后面带上区分段 */
export function workspaceLabel({ key, name }: WorkspaceGroup, hints: ReadonlyMap<string, string>): string {
  const hint = hints.get(key);
  return hint === undefined ? name : tr('qualifiedName', { name, qualifier: hint });
}

/**
 * 会话的场所在界面上的叫法：是工作区的用工作区的叫法（同名的带区分段），其余用场所的显示名；没有场所的（空记录的根会话，房间
 * 总有场所）算在默认工作区（各组的第一个），与左栏把它放在哪一组一致
 */
export function placeText(place: SessionSummary['place'], workspaces: readonly WorkspaceGroup[]): string | undefined {
  const workspace = place ? workspaces.find(each => each.key === place.key) : workspaces[0];
  return workspace ? workspaceLabel(workspace, workspaceHints(workspaces)) : place?.name;
}

/** 新建工作区：路径框加服务端逐层列出的文件夹。「添加」提交路径框里的写法，服务端回的原因写在框里、不关；框已经关了的弹提示条 */
function AddWorkspaceDialog({ onClose }: { onClose(): void }) {
  const client = useSessionClient();
  const toast = useToast();
  const source = useProvider(SESSION_PROTOCOL);
  const formId = useId();
  const picker = useFolderPicker();
  const [error, setError] = useState<Refusal>();
  const { busy, begin } = useDialogRequest('add');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const { given } = picker;
    if (!given) return;
    const finish = begin();
    setError(undefined);
    try {
      await client.request('workspace/add', { path: given });
      if (finish()) onClose();
    } catch (err) {
      const failure = refusal(err as Error, given);
      if (finish()) {
        setError(failure);
        return;
      }
      const action = tr('newWorkspaceAt', { path: given });
      toast({ kind: 'danger', text: tr('actionFailed', { action, error: failure.text }), source });
    }
  };

  return (
    <Dialog
      open
      title={tr('newWorkspace')}
      size="form"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{tr('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} busy={busy} disabled={!picker.given}>
            {tr('addEntry')}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit}>
        <fieldset className="session-form" disabled={busy}>
          <FolderPicker picker={picker} error={error} />
        </fieldset>
      </form>
    </Dialog>
  );
}

/**
 * 取消登记的确认：写明会删掉的会话数（含已归档的与子会话）、文件夹里的文件不动，会一起停掉的由 HoldingsLine 那一行列出；焦点落在「取消」上。
 * 当前打开的会话在被删之列时，会话页随推送里的删除回首页
 */
function RemoveWorkspaceDialog({
  target: { key, root, sessions },
  label,
  onClose,
}: {
  target: ProjectWorkspace;
  /** target 在界面上的叫法（同名的带区分段） */
  label: string;
  onClose(): void;
}) {
  const client = useSessionClient();
  const toast = useToast();
  const source = useProvider(SESSION_PROTOCOL);
  const { busy, begin } = useDialogRequest(key);

  const remove = async () => {
    const finish = begin();
    try {
      await client.request('workspace/remove', { key });
    } catch (err) {
      // 没有这个工作区：别的页面正在取消登记它，或它已经不在了，要的结果已经有了。内部错误是删会话出的错，这时工作区已经
      // 取消登记了；别的是没有取消登记，或断线了不知道
      if (!isNotFound(err)) {
        const error = (err as Error).message;
        const unclean = err instanceof RequestError && err.code === INTERNAL_ERROR;
        const text = unclean
          ? tr('unregisteredUnclean', { name: label, error })
          : tr('actionFailed', { action: tr('unregisterNamed', { name: label }), error });
        toast({ kind: 'danger', text, source });
      }
    }
    if (finish()) onClose();
  };

  return (
    <Dialog
      open
      title={tr('unregisterWorkspaceConfirm', { name: label })}
      onClose={onClose}
      footer={
        <>
          <Button data-autofocus onClick={onClose}>
            {tr('cancel')}
          </Button>
          <Button variant="primary" danger busy={busy} onClick={() => void remove()}>
            {tr('unregisterWorkspace')}
          </Button>
        </>
      }
    >
      <HoldingsLine params={{ workspace: key }} />
      <p>{tr('unregisterWorkspaceNote', { count: sessions, root })}</p>
    </Dialog>
  );
}

/** 工作区的三个操作：打开新建工作区的对话框，打开某个工作区的目录，打开取消登记某个工作区的确认框 */
interface WorkspaceActions {
  add(): void;
  dirs(key: string): void;
  remove(key: string): void;
}

const Context = createContext<WorkspaceActions | undefined>(undefined);

export function useWorkspaceActions(): WorkspaceActions {
  const actions = useContext(Context);
  if (!actions) throw new Error(tr('workspaceActionsOutsideProvider'));
  return actions;
}

/** 一个工作区的对话框：哪一种，与这个工作区的场所键 */
interface OfWorkspace {
  kind: 'dirs' | 'remove';
  workspace: string;
}

/** 工作区的对话框挂在这里，不挂在左栏里：左栏收起（平板宽度下的抽屉、桌面上折叠）或卸下（离开会话区）时，开着的框不跟着没 */
export function WorkspaceActionsProvider({ children }: { children: ReactNode }) {
  const [opened, setOpened] = useState<'add' | OfWorkspace>();
  const actions = useMemo(
    () => ({
      add: () => setOpened('add'),
      dirs: (workspace: string) => setOpened({ kind: 'dirs', workspace }),
      remove: (workspace: string) => setOpened({ kind: 'remove', workspace }),
    }),
    [],
  );
  const onClose = useCallback(() => setOpened(undefined), []);
  return (
    <Context.Provider value={actions}>
      {children}
      {opened === 'add' && <AddWorkspaceDialog onClose={onClose} />}
      {typeof opened === 'object' && <WorkspaceDialog {...opened} onClose={onClose} />}
    </Context.Provider>
  );
}

/** 开着的「目录」或取消登记的确认：跟着推送来的各组变，这个工作区没了、不带目录了（触及服务下线）就关上 */
function WorkspaceDialog({ kind, workspace: key, onClose }: OfWorkspace & { onClose(): void }) {
  const { workspaces } = useMine();
  const target = workspaces.find(each => each.key === key);
  const gone = kind === 'dirs' ? target?.dirs === undefined : target?.root === undefined;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);
  if (!target) return null;
  const label = workspaceLabel(target, workspaceHints(workspaces));
  if (kind === 'dirs') {
    return target.dirs ? <DirsDialog workspace={key} name={label} dirs={target.dirs} onClose={onClose} /> : null;
  }
  return isProject(target) ? <RemoveWorkspaceDialog target={target} label={label} onClose={onClose} /> : null;
}
