import type { SessionMethodResult } from '@aalis/api-session-protocol';
import { Folder, FolderUp } from 'lucide-react';
import {
  createContext,
  type FormEvent,
  type MouseEvent,
  memo,
  type ReactNode,
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { FetchError } from '../components/FetchError';
import { useToast } from '../components/Toast';
import { useSessionClient } from '../connection';
import { compareText } from '../format';
import { tr } from '../language';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  RequestError,
  type SessionSummary,
  type WorkspaceGroup,
} from '../protocol/session-client';
import { useMine } from './mine';
import './actions.css';
import './workspaces.css';

// 工作区的两个对话框：新建（路径框，下面是服务端逐层列出的本机文件夹）与取消登记的确认，由 WorkspaceActionsProvider 挂在
// 页面级、左栏经 useWorkspaceActions 打开。新的一组、删掉的会话都靠列表的推送出现与消失，这里不在本地先改

type Listing = SessionMethodResult<'dirs/list'>;

/** 项目工作区：带登记的目录，能取消登记 */
type ProjectWorkspace = WorkspaceGroup & { root: string };

/** 文件夹里的一个子文件夹：服务端回的位置是真实路径，只有根目录（没有上一级）以分隔符结尾，其余在中间接上分隔符 */
const inside = ({ path, parent }: Listing, name: string) =>
  parent === undefined && /[\\/]$/.test(path) ? path + name : `${path}/${name}`;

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
export const workspaceLabel = ({ key, name }: WorkspaceGroup, hints: ReadonlyMap<string, string>) =>
  hints.has(key) ? `${name} · ${hints.get(key)}` : name;

/**
 * 会话的场所在界面上的叫法：是工作区的用工作区的叫法（同名的带区分段），其余用场所的显示名；没有场所的（空记录的根会话，房间
 * 总有场所）算在默认工作区（各组的第一个），与左栏把它放在哪一组一致
 */
export function placeText(place: SessionSummary['place'], workspaces: readonly WorkspaceGroup[]): string | undefined {
  const workspace = place ? workspaces.find(each => each.key === place.key) : workspaces[0];
  return workspace ? workspaceLabel(workspace, workspaceHints(workspaces)) : place?.name;
}

/**
 * 点了之后列表就换掉的那些项用：鼠标、触屏连点的第二下起落在顶上来的那一项上，不算（双击一个文件夹只进一层）。按住回车
 * 不放的自动重复由全界面的那条规则管（keys.ts 的 ignoreHeldEnter）
 */
const firstClick = (run: () => void) => (event: MouseEvent) => {
  if (event.detail <= 1) run();
};

/**
 * 逐层选的文件夹列表：「上一级」与各个子文件夹，按界面语言的排法排；还没列出来时不显示。双击一个文件夹只进一层。只随
 * 列出的结果变：路径框里每打一个字整个对话框都重渲染，这一块不跟着重排、重画（子文件夹的数量不设上限）
 */
const Folders = memo(function Folders({
  listing,
  browse,
  ref,
}: {
  listing?: Listing;
  browse(at?: string): void;
  ref: Ref<HTMLUListElement>;
}) {
  const names = useMemo(() => (listing ? [...listing.dirs].sort(compareText) : []), [listing]);
  return (
    <ul className="folder-list" aria-label={tr('folders')} ref={ref} hidden={!listing}>
      {listing?.parent !== undefined && (
        <li>
          <button type="button" onClick={firstClick(() => browse(listing.parent))}>
            <FolderUp aria-hidden />
            {tr('parentFolder')}
          </button>
        </li>
      )}
      {listing &&
        names.map(name => {
          // 项的标识是它的位置，不是名字：进的文件夹下面有同名的子文件夹时，那是另一项，不沿用原来的按钮（与它的焦点）
          const at = inside(listing, name);
          return (
            <li key={at}>
              <button type="button" onClick={firstClick(() => browse(at))}>
                <Folder aria-hidden />
                {name}
              </button>
            </li>
          );
        })}
    </ul>
  );
});

/**
 * 新建工作区：打开时从用户主目录列起，点一个文件夹进去、或回上一级，路径框随之变成当前位置；路径框也能直接写或粘贴，打开时
 * 空着（打开就粘贴的写法不被晚到的第一次列出盖掉），点了文件夹、回应到之前写的也不被它盖掉。「添加」提交路径框里的写法
 * （手写的去掉首尾空白，点选出来的原样交），服务端回的原因写在框里、不关。提交还没回就关掉、再打开的，先前那次的回应不动
 * 重开的框
 */
function AddWorkspaceDialog({ open, onClose }: { open: boolean; onClose(): void }) {
  const client = useSessionClient();
  const toast = useToast();
  const source = useProvider(SESSION_PROTOCOL);
  const formId = useId();
  const [path, setPath] = useState('');
  /**
   * 列出的结果最近一次写进路径框的那个写法：路径框还是它，就是点选出来的（之后列表又换了也是）。人改过路径框、改成了
   * 更早一次点选出来的写法的，算手写
   */
  const [picked, setPicked] = useState<string>();
  const [listing, setListing] = useState<Listing>();
  /** 没列出来的那一次：原因与它要列的文件夹（没有即主目录），「重试」再列它 */
  const [listError, setListError] = useState<{ error: Error; at?: string }>();
  /** 没做成的那一次：服务端回的原因；given 是交出去的写法，只在服务端判它不能用（参数错误）时记下，路径框凭它标成不合 */
  const [error, setError] = useState<{ text: string; given?: string }>();
  const [busy, setBusy] = useState(false);
  /** 最近一次列文件夹：先发后到的回应不盖掉后发的 */
  const latest = useRef(0);
  /** 人最近一次改路径框、或提交时已经发出的列文件夹数：在那之前发出的回应照样换列表，不改路径框 */
  const edited = useRef(0);
  /** 开、关各算一次：提交的回应只在这期间框没关过时才改它 */
  const opened = useRef(0);
  const folders = useRef<HTMLUListElement>(null);
  /**
   * 焦点最后落在的是不是这里的文件夹项或「重试」。它们随列表更新被摘掉时，焦点是从这里掉到页面上的，由下面两处接；
   * 人之后把焦点挪到了别处（路径框、「添加」）、焦点再因为别的事掉到页面上的，不归这里接
   */
  const fromHere = useRef(false);
  useEffect(() => {
    const track = ({ target }: Event) => {
      fromHere.current =
        target instanceof Element &&
        folders.current?.parentElement?.contains(target) === true &&
        target.closest('.folder-list, .fetch-error') !== null;
    };
    // 有的浏览器里用鼠标点按钮不给它焦点（只把原来的焦点放掉）：点在哪也算，点在别处就不再归这里接。只按下、没有点成的
    // （拖滚动条、触屏上滑动列表）不算
    document.addEventListener('focusin', track);
    document.addEventListener('click', track, true);
    return () => {
      document.removeEventListener('focusin', track);
      document.removeEventListener('click', track, true);
    };
  }, []);

  // 列表换了：滚动位置回到顶上（换的是同一个列表元素里的项，浏览器只把原来的位置夹到新的长度里）；人点了一项、
  // 原来有焦点的那一项不在了、焦点掉到页面上的，放到新列表的第一项上
  useEffect(() => {
    if (!listing || !folders.current) return;
    folders.current.scrollTop = 0;
    if (fromHere.current && document.activeElement === document.body) folders.current.querySelector('button')?.focus();
  }, [listing]);
  // 按下「重试」时它随上一次的原因一起卸下，焦点同样掉到页面上：又没列出来时放到重新出现的「重试」上
  useEffect(() => {
    if (fromHere.current && listError && document.activeElement === document.body) {
      folders.current?.parentElement?.querySelector<HTMLElement>('.fetch-error button')?.focus();
    }
  }, [listError]);

  const browse = useCallback(
    async (at?: string) => {
      const mine = ++latest.current;
      // 先清掉上一次的原因：同一句原因再出现时是重新出现的一行，读屏才会再播报
      setListError(undefined);
      try {
        const next = await client.request('dirs/list', at === undefined ? {} : { path: at });
        if (mine !== latest.current) return;
        setListing(next);
        if (at !== undefined && mine > edited.current) {
          setPath(next.path);
          setPicked(next.path);
        }
      } catch (err) {
        if (mine === latest.current) setListError({ error: err as Error, at });
      }
    },
    [client],
  );

  // 关上时就清掉框里的内容、作废还没回的请求：再打开时显示出来的那一刻框里已经是空的（留到打开之后再清，头一下显示的
  // 还是上一次的路径、原因与文件夹）
  useEffect(() => {
    opened.current++;
    if (open) {
      void browse();
      return;
    }
    latest.current++;
    setListing(undefined);
    setListError(undefined);
    setError(undefined);
    setBusy(false);
    setPath('');
    setPicked(undefined);
  }, [open, browse]);

  // 要交的写法：点选出来的是服务端回的真实路径，原样交（名字首尾可以有空白）；手写的去掉首尾空白
  const given = path === picked ? path : path.trim();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!given) return;
    const mine = opened.current;
    // 交出去的是框里此刻的写法：这之前点的文件夹、列出晚到的，照样换列表，不再改路径框
    edited.current = latest.current;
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
          <Button variant="primary" type="submit" form={formId} busy={busy} disabled={!path.trim()}>
            {tr('addEntry')}
          </Button>
        </>
      }
    >
      <form id={formId} className="session-form" onSubmit={submit}>
        <input
          aria-label={tr('folderPath')}
          value={path}
          aria-invalid={error?.given === given || undefined}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          data-autofocus
          onChange={event => {
            edited.current = latest.current;
            setPath(event.target.value);
          }}
        />
        {error && (
          <p className="session-form-error" role="alert">
            {error.text}
          </p>
        )}
        {listing && (
          <p className="folder-location" aria-live="polite">
            {listing.path}
          </p>
        )}
        <Folders listing={listing} browse={browse} ref={folders} />
        {/* 写在列表下方：这一行出现、消失时居中的对话框随之变高变矮，按钮行挪进的是它自己占过的地方，不是原先各行所在的位置 */}
        {listError && (
          <FetchError
            what={tr('folders')}
            error={listError.error}
            retry={() => void browse(listError.at)}
            inline
            source={source}
          />
        )}
      </form>
    </Dialog>
  );
}

/**
 * 取消登记的确认：写明会删掉的会话数（含已归档的与子会话）、在跑的回合会停下、文件夹里的文件不动；焦点落在「取消」上。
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
      {target && tr('unregisterWorkspaceNote', { count: target.sessions, root: target.root })}
    </Dialog>
  );
}

/** 工作区的两个操作：打开新建工作区的对话框，打开取消登记某个工作区的确认框 */
interface WorkspaceActions {
  add(): void;
  remove(key: string): void;
}

const Context = createContext<WorkspaceActions | undefined>(undefined);

export function useWorkspaceActions(): WorkspaceActions {
  const actions = useContext(Context);
  if (!actions) throw new Error(tr('workspaceActionsOutsideProvider'));
  return actions;
}

/**
 * 工作区的两个对话框挂在这里，不挂在左栏里：左栏收起（平板宽度下的抽屉、桌面上折叠）或卸下（离开会话区）时，开着的框不跟着
 * 被藏起来，在框里按的键不经左栏，取消登记的忙碌状态也不随左栏卸下而丢。取消登记的确认框只记场所键，每打开一次记一个
 * 新的对象，关的时候认得出框还是不是那一次打开的
 */
export function WorkspaceActionsProvider({ children }: { children: ReactNode }) {
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<{ key: string }>();
  const actions = useMemo(() => ({ add: () => setAdding(true), remove: (key: string) => setRemoving({ key }) }), []);
  return (
    <Context.Provider value={actions}>
      {children}
      <AddWorkspaceDialog open={adding} onClose={() => setAdding(false)} />
      <RemoveWorkspace
        removing={removing?.key}
        onClose={() => setRemoving(current => (current === removing ? undefined : current))}
      />
    </Context.Provider>
  );
}

/**
 * 取消登记的确认：按最新的各组找出要取消登记的那一组，推送改了会话数时跟着变，这一组在别处取消登记了就关上，记着的键
 * 一起放掉（同一个键的工作区之后再出现在各组里时，框不自己开）。订阅列表的只有这一块：列表每来一条推送，新建的框不跟着
 * 重渲染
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
