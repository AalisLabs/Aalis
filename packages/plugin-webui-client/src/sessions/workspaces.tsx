import {
  createContext,
  type FormEvent,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { useSessionClient } from '../connection';
import { tr } from '../language';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  RequestError,
  type SessionSummary,
  type WorkspaceGroup,
} from '../protocol/session-client';
import { FolderPicker, useFolderPicker } from './FolderPicker';
import { HoldingsLine } from './holdings';
import { useMine } from './mine';
import { DirsDialog, useDirsOps } from './WorkspaceDirs';
import './actions.css';

// 工作区的对话框：新建（路径框，下面是服务端逐层列出的本机文件夹）、目录（见 WorkspaceDirs）与取消登记的确认，由
// WorkspaceActionsProvider 挂在页面级、左栏经 useWorkspaceActions 打开。新的一组、删掉的会话、改了的目录都靠列表的推送
// 出现与消失，这里不在本地先改

/** 项目工作区：带登记的目录，能取消登记 */
type ProjectWorkspace = WorkspaceGroup & { root: string };

/**
 * 同名的工作区里各个项目工作区的区分段：登记的目录里最后一段之前、足以把同名的几个分开的最短几段（上一级不同就是上一级的
 * 名字）。不重名的没有；默认工作区没有目录，自己不带，与它同名的项目工作区带。目录照它自己的写法切段：斜杠开头的只按斜杠切
 * （反斜杠在那里是名字里的普通字符），其余（盘符开头的）两种分隔符都认
 */
export function workspaceHints(workspaces: readonly WorkspaceGroup[]): Map<string, string> {
  const hints = new Map<string, string>();
  const projects = workspaces.flatMap(({ key, name, root }) =>
    root === undefined
      ? []
      : [
          {
            key,
            name,
            parent: root
              .split(root.startsWith('/') ? '/' : /[\\/]/)
              .filter(Boolean)
              .slice(0, -1),
          },
        ],
  );
  for (const name of new Set(projects.map(project => project.name))) {
    if (workspaces.filter(each => each.name === name).length < 2) continue;
    const same = projects.filter(project => project.name === name);
    const deepest = Math.max(...same.map(project => project.parent.length));
    for (let depth = 1; ; depth++) {
      const tails = same.map(project => project.parent.slice(-depth).join('/'));
      if (new Set(tails).size < same.length && depth < deepest) continue;
      for (const [index, project] of same.entries()) hints.set(project.key, tails[index] || '/');
      break;
    }
  }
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

/**
 * 新建工作区：路径框加服务端逐层列出的文件夹（见 useFolderPicker）。「添加」提交路径框里的写法，服务端回的原因写在框里、
 * 不关。提交还没回就关掉、再打开的，先前那次的回应不动重开的框
 */
function AddWorkspaceDialog({ open, onClose }: { open: boolean; onClose(): void }) {
  const client = useSessionClient();
  const toast = useToast();
  const source = useProvider(SESSION_PROTOCOL);
  const formId = useId();
  const picker = useFolderPicker(open);
  /** 没做成的那一次：服务端回的原因；given 是交出去的写法，只在服务端判它不能用（参数错误）时记下，路径框凭它标成不合 */
  const [error, setError] = useState<{ text: string; given?: string }>();
  const [busy, setBusy] = useState(false);
  /** 开、关各算一次：提交的回应只在这期间框没关过时才改它 */
  const opened = useRef(0);

  // 关上时就清掉提交的原因、作废还没回的提交：再打开时显示出来的那一刻框里已经是空的（路径框与文件夹那一半在
  // useFolderPicker 里）
  useEffect(() => {
    opened.current++;
    setError(undefined);
    setBusy(false);
  }, [open]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const { given } = picker;
    if (!given) return;
    const mine = opened.current;
    picker.pin();
    setBusy(true);
    setError(undefined);
    try {
      await client.request('workspace/add', { path: given });
      if (mine === opened.current) onClose();
    } catch (err) {
      const text = (err as Error).message;
      // 框还是这一次打开的写在框里（触及服务不在、连接断了、内部错误说的不是这个写法，不标路径框）；已经关了（或关了
      // 再开）的写不进去，弹提示条，写明是哪个目录
      if (mine === opened.current) {
        setError({ text, given: err instanceof RequestError && err.code === INVALID_PARAMS ? given : undefined });
      } else {
        const action = tr('newWorkspaceAt', { path: given });
        toast({ kind: 'danger', text: tr('actionFailed', { action, error: text }), source });
      }
    } finally {
      if (mine === opened.current) setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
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
      <form id={formId} className="session-form" onSubmit={submit}>
        <FolderPicker picker={picker} error={error?.text} invalid={error?.given === picker.given} />
      </form>
    </Dialog>
  );
}

/**
 * 取消登记的确认：写明会删掉的会话数（含已归档的与子会话）、文件夹里的文件不动，会一起停掉的由 HoldingsLine 那一行列出；焦点落在「取消」上。
 * 当前打开的会话在被删之列时，会话页随推送里的删除回首页。删要等：忙碌状态按工作区记，等的时候把框关了、去开别的工作区
 * 的框，那个框不带着这一个的忙碌状态；再打开它自己的框，按钮还是忙碌的。做完时关的是发出请求时开着的那一次（onClose 是
 * 那一次渲染给的），之后重开的框不被它关上。服务端回没有这个工作区时不当成出错（别的页面正在取消登记它，或它已经不在了）
 */
function RemoveWorkspaceDialog({
  target,
  label,
  onClose,
}: {
  target?: ProjectWorkspace;
  /** target 在界面上的叫法（同名的带区分段），写进标题 */
  label?: string;
  /** 关掉这一次打开的确认框；框已经不是这一次打开的了就什么都不做 */
  onClose(): void;
}) {
  const client = useSessionClient();
  const toast = useToast();
  const source = useProvider(SESSION_PROTOCOL);
  /** 正在取消登记的那几个工作区的场所键 */
  const [inFlight, setInFlight] = useState<ReadonlySet<string>>(new Set());
  const busy = target !== undefined && inFlight.has(target.key);

  const remove = async ({ key, name }: ProjectWorkspace) => {
    // 提示里写这一次打开时的叫法：回来时这一组可能已经没了，几个工作区的取消登记也可以同时在途
    const called = label ?? name;
    setInFlight(keys => new Set(keys).add(key));
    try {
      await client.request('workspace/remove', { key });
    } catch (err) {
      // 没有这个工作区：它已经不在了，或别的页面正在取消登记它，要的结果已经有了或就要有了
      if (err instanceof RequestError && err.reason === 'not-found') return;
      const error = (err as Error).message;
      // 内部错误是删会话出的错，这时工作区已经取消登记了；参数不合时没有取消登记，断线时不知道做没做成
      const text =
        err instanceof RequestError && err.code === INTERNAL_ERROR
          ? tr('unregisteredUnclean', { name: called, error })
          : tr('actionFailed', { action: tr('unregisterNamed', { name: called }), error });
      toast({ kind: 'danger', text, source });
    } finally {
      setInFlight(keys => new Set([...keys].filter(each => each !== key)));
      onClose();
    }
  };

  return (
    <Dialog
      open={target !== undefined}
      title={target ? tr('unregisterWorkspaceConfirm', { name: label ?? target.name }) : ''}
      onClose={onClose}
      footer={
        target && (
          <>
            <Button data-autofocus onClick={onClose}>
              {tr('cancel')}
            </Button>
            <Button variant="primary" danger busy={busy} onClick={() => void remove(target)}>
              {tr('unregisterWorkspace')}
            </Button>
          </>
        )
      }
    >
      {target && <HoldingsLine params={{ workspace: target.key }} withChildren={false} />}
      {target && <p>{tr('unregisterWorkspaceNote', { count: target.sessions, root: target.root })}</p>}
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

/**
 * 工作区的对话框挂在这里，不挂在左栏里：左栏收起（平板宽度下的抽屉、桌面上折叠）或卸下（离开会话区）时，开着的框不跟着
 * 被藏起来，在框里按的键不经左栏，取消登记的忙碌状态、目录增删的在途标记与没做成的原因也不随左栏卸下而丢。目录与取消登记
 * 的框只记场所键，每打开一次记一个新的对象，关的时候认得出框还是不是那一次打开的。两种框关掉之后焦点都由浏览器还给打开
 * 那一刻有焦点的元素：从「更多」里选一项时菜单先把焦点还给了「更多」
 */
export function WorkspaceActionsProvider({ children }: { children: ReactNode }) {
  const [adding, setAdding] = useState(false);
  const [dirs, setDirs] = useState<{ key: string }>();
  const [removing, setRemoving] = useState<{ key: string }>();
  const actions = useMemo(
    () => ({
      add: () => setAdding(true),
      dirs: (key: string) => setDirs({ key }),
      remove: (key: string) => setRemoving({ key }),
    }),
    [],
  );
  return (
    <Context.Provider value={actions}>
      {children}
      <AddWorkspaceDialog open={adding} onClose={() => setAdding(false)} />
      <Dirs open={dirs?.key} onClose={() => setDirs(current => (current === dirs ? undefined : current))} />
      <RemoveWorkspace
        removing={removing?.key}
        onClose={() => setRemoving(current => (current === removing ? undefined : current))}
      />
    </Context.Provider>
  );
}

/**
 * 各工作区的目录：一个工作区一份增删的状态（在途的请求与没做成的原因，见 useDirsOps），按场所键挂在各组的每一组上、随它在
 * 各组里而在：关掉框、去开别的工作区的框，这一份不丢也不串；工作区没了时跟着卸下（还留着的原因弹提示条）。开着的那个工作区
 * 不带目录了（触及服务下线）或没了（取消登记）时关上，记着的键一起放掉（之后它再带上目录、再出现在各组里，框不自己开）
 */
function Dirs({ open, onClose }: { open: string | undefined; onClose(): void }) {
  const mine = useMine();
  // 列表重取（按了「重试」）到取回之前交出的各组是空的：沿用上一份取到的，各工作区在途的增删不跟着卸掉
  const [workspaces, setWorkspaces] = useState(mine.workspaces);
  if (mine.sessions !== undefined && mine.workspaces !== workspaces) setWorkspaces(mine.workspaces);
  const gone = open !== undefined && workspaces.find(each => each.key === open)?.dirs === undefined;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);
  const hints = workspaceHints(workspaces);
  return (
    <>
      {workspaces.map(group => (
        <DirsOf
          key={group.key}
          group={group}
          label={workspaceLabel(group, hints)}
          open={group.key === open}
          onClose={onClose}
        />
      ))}
    </>
  );
}

/** 一个工作区的目录：开着、这一组带着目录时画出框；开着而这一组此刻不带目录时框不是人关的（useDirsOps 的 kept） */
function DirsOf({
  group,
  label,
  open,
  onClose,
}: {
  group: WorkspaceGroup;
  label: string;
  open: boolean;
  onClose(): void;
}) {
  const ops = useDirsOps(group.key, open && group.dirs !== undefined, open);
  return open && group.dirs ? <DirsDialog name={label} dirs={group.dirs} ops={ops} onClose={onClose} /> : null;
}

/**
 * 取消登记的确认：按最新的各组找出要取消登记的那一组，推送改了会话数时跟着变，这一组在别处取消登记了就关上，记着的键
 * 一起放掉（同一个键的工作区之后再出现在各组里时，框不自己开）。订阅列表的只有这一块与目录那一块（Dirs）：列表每来一条
 * 推送，新建的框不跟着重渲染
 */
function RemoveWorkspace({ removing, onClose }: { removing: string | undefined; onClose(): void }) {
  const { workspaces } = useMine();
  const target = workspaces.find((each): each is ProjectWorkspace => each.key === removing && each.root !== undefined);
  const gone = removing !== undefined && target === undefined;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);
  return (
    <RemoveWorkspaceDialog
      target={target}
      label={target && workspaceLabel(target, workspaceHints(workspaces))}
      onClose={onClose}
    />
  );
}
