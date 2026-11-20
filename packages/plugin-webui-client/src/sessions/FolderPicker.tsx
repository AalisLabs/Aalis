import type { SessionMethodResult } from '@aalis/api-session-protocol';
import { Folder, FolderUp } from 'lucide-react';
import { memo, type Ref, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FetchError } from '../components/FetchError';
import { useFocusOrigin } from '../components/focus';
import { firstClick } from '../components/gesture';
import { useSessionClient } from '../connection';
import { compareText } from '../format';
import { tr } from '../language';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import './actions.css';
import './FolderPicker.css';

// 选一个本机文件夹：路径框，下面是服务端逐层列出的文件夹。新建工作区与工作区的「目录」两个对话框共用；状态在 useFolderPicker
// 里（一直挂着的对话框关上时清掉、打开时从用户主目录列起；打开才挂上的每次都是新的），FolderPicker 只画它，放在调用方的表单里

type Listing = SessionMethodResult<'dirs/list'>;

/** 文件夹里的一个子文件夹：服务端回的位置是真实路径，只有根目录（没有上一级）以分隔符结尾，其余在中间接上分隔符 */
const inside = ({ path, parent }: Listing, name: string) =>
  parent === undefined && /[\\/]$/.test(path) ? path + name : `${path}/${name}`;

/**
 * 选文件夹的状态：打开时从用户主目录列起，点一个文件夹进去、或回上一级，路径框随之变成当前位置；路径框也能直接写或粘贴，
 * 打开时空着（打开就粘贴的写法不被晚到的第一次列出盖掉），点了文件夹、回应到之前改过路径框的也不被它盖掉。先发后到的列出
 * 不盖掉后发的。用键盘进一个文件夹之后列表换了，原来有焦点的那一项不在了，焦点放到新列表的第一项上
 */
export function useFolderPicker(open: boolean) {
  const client = useSessionClient();
  const [path, setPath] = useState('');
  /**
   * 列出的结果最近一次写进路径框的那个写法：路径框还是它，就是点选出来的（之后列表又换了也是）。人改过路径框、改成了
   * 更早一次点选出来的写法的，算手写
   */
  const [picked, setPicked] = useState<string>();
  /** 路径框此刻的值：清空要当场知道清没清（请求在路上时人改过的不清），等不到下一次渲染 */
  const now = useRef('');
  const write = useCallback((next: string) => {
    now.current = next;
    setPath(next);
  }, []);
  const [listing, setListing] = useState<Listing>();
  /** 没列出来的那一次：原因与它要列的文件夹（没有即用户主目录），「重试」再列它 */
  const [listError, setListError] = useState<{ error: Error; at?: string }>();
  /** 最近一次列文件夹：先发后到的回应不盖掉后发的 */
  const latest = useRef(0);
  /** 最近一次改路径框、或提交时已经发出的列文件夹数：在那之前发出的回应照样换列表，不改路径框 */
  const edited = useRef(0);
  const folders = useRef<HTMLUListElement>(null);
  /** 焦点最后落在的是不是这里的文件夹项或「重试」：它们随列表更新被摘掉、焦点掉到页面上时，由下面两处接 */
  const fromHere = useFocusOrigin(
    target =>
      folders.current?.parentElement?.contains(target) === true &&
      target.closest('.folder-list, .fetch-error') !== null,
  );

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
          write(next.path);
          setPicked(next.path);
        }
      } catch (err) {
        if (mine === latest.current) setListError({ error: err as Error, at });
      }
    },
    [client, write],
  );

  // 关上时就清掉、作废还没回的列出：再打开时显示出来的那一刻是空的（留到打开之后再清，头一下显示的还是上一次的路径、
  // 原因与文件夹）
  useEffect(() => {
    if (open) {
      void browse();
      return;
    }
    latest.current++;
    setListing(undefined);
    setListError(undefined);
    write('');
    setPicked(undefined);
  }, [open, browse, write]);

  return {
    path,
    listing,
    listError,
    folders,
    browse,
    /** 要交的写法：点选出来的是服务端回的真实路径，原样交（名字首尾可以有空白）；手写的去掉首尾空白 */
    given: path === picked ? path : path.trim(),
    /** 人改路径框：之后才回来的列出不再改它 */
    edit(value: string) {
      edited.current = latest.current;
      write(value);
    },
    /** 提交时调：交出去的是框里此刻的写法，这之前点的文件夹、列出晚到的，照样换列表，不再改路径框 */
    pin() {
      edited.current = latest.current;
    },
    /** 提交成功之后清空路径框：只在它还是交出去时的那个写法时清，这期间人改过、点进了别的文件夹的不动；交回清了没有 */
    clear(submitted: string): boolean {
      if (now.current !== submitted) return false;
      write('');
      return true;
    },
  };
}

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

type FolderPickerState = ReturnType<typeof useFolderPicker>;

/**
 * 路径框与文件夹列表：error 是提交时服务端回的原因，写在路径框下；列不了（读不了、不存在）时在列表下方写原因与「重试」
 * （再列没列出来的那个文件夹），路径框照样能提交。当前位置与列不了的原因对读屏有播报
 */
export function FolderPicker({
  picker,
  error,
  invalid,
}: {
  picker: FolderPickerState;
  error?: string;
  /** 这句原因说的是不是路径框里现在这个写法（服务端判它不能用）：是就把路径框标成不合 */
  invalid: boolean;
}) {
  const { listing, listError, browse } = picker;
  const source = useProvider(SESSION_PROTOCOL);
  return (
    <>
      <input
        aria-label={tr('folderPath')}
        value={picker.path}
        aria-invalid={invalid || undefined}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        data-autofocus
        onChange={event => picker.edit(event.target.value)}
      />
      {error && (
        <p className="session-form-error" role="alert">
          {error}
        </p>
      )}
      {listing && (
        <p className="folder-location" aria-live="polite">
          {listing.path}
        </p>
      )}
      <Folders listing={listing} browse={browse} ref={picker.folders} />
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
    </>
  );
}
