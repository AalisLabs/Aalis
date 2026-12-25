import type { SessionMethodResult } from '@aalis/api-session-protocol';
import { Folder, FolderUp } from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { firstClick } from '../components/gesture';
import { useSessionClient } from '../connection';
import { compareText } from '../format';
import { tr } from '../language';
import { INVALID_PARAMS, RequestError } from '../protocol/session-client';
import { useLatestRequest } from '../requests';
import { SessionsFetchError } from '../shell/SessionGate';
import './actions.css';
import './FolderPicker.css';

// 选一个本机文件夹：路径框，下面是服务端逐层列出的文件夹。新建工作区与工作区的「目录」两个对话框共用；状态在 useFolderPicker
// 里，FolderPicker 只画它，放在调用方的表单里

type Listing = SessionMethodResult<'dirs/list'>;

/** 文件夹里的一个子文件夹：服务端回的位置是真实路径，只有根目录（没有上一级）以分隔符结尾，其余在中间接上分隔符 */
const inside = ({ path, parent }: Listing, name: string) =>
  parent === undefined && /[\\/]$/.test(path) ? path + name : `${path}/${name}`;

/** 选文件夹的状态：挂上时从用户主目录列起；点一个文件夹进去、或回上一级，路径框当场变成那个位置，也能直接写或粘贴 */
export function useFolderPicker() {
  const client = useSessionClient();
  const begin = useLatestRequest();
  /** 路径框里的写法；picked 是点选来的：服务端给的真实路径，名字首尾可以有空格，交的时候不去 */
  const [{ path, picked }, setPath] = useState<{ path: string; picked?: boolean }>({ path: '' });
  const [listing, setListing] = useState<Listing>();
  /** 没列出来的那一次（nth 是第几次列）：原因与它要列的文件夹（没有即用户主目录），「重试」再列它 */
  const [listError, setListError] = useState<{ error: Error; at?: string; nth: number }>();
  const count = useRef(0);

  const browse = useCallback(
    async (at?: string) => {
      const current = begin();
      const nth = ++count.current;
      if (at !== undefined) setPath({ path: at, picked: true });
      try {
        const next = await client.request('dirs/list', at === undefined ? {} : { path: at });
        if (!current()) return;
        setListing(next);
        setListError(undefined);
      } catch (error) {
        if (current()) setListError({ error: error as Error, at, nth });
      }
    },
    [client, begin],
  );
  useEffect(() => void browse(), [browse]);

  return { path, setPath, listing, listError, browse, /** 要交的写法 */ given: picked ? path : path.trim() };
}

/** 逐层选的文件夹列表：「上一级」与各个子文件夹，按界面语言的排法排。子文件夹的数量不设上限，不跟着路径框里打的字重画 */
const Folders = memo(function Folders({ listing, browse }: { listing: Listing; browse(at?: string): void }) {
  return (
    <ul className="folder-list" aria-label={tr('folders')}>
      {listing.parent !== undefined && (
        <li>
          <button type="button" onClick={firstClick(() => browse(listing.parent))}>
            <FolderUp aria-hidden />
            {tr('parentFolder')}
          </button>
        </li>
      )}
      {[...listing.dirs].sort(compareText).map(name => (
        <li key={name}>
          <button type="button" onClick={firstClick(() => browse(inside(listing, name)))}>
            <Folder aria-hidden />
            {name}
          </button>
        </li>
      ))}
    </ul>
  );
});

/** 提交没做成的原因 */
export interface Refusal {
  text: string;
  /** 服务端判不能用的那个写法；触及服务不在、连接断了说的不是写法，不给 */
  given?: string;
}

export const refusal = (error: Error, given: string, text = error.message): Refusal => ({
  text,
  given: error instanceof RequestError && error.code === INVALID_PARAMS ? given : undefined,
});

/**
 * 路径框与文件夹列表：error 是提交没做成的原因，写在路径框下；列不了（读不了、不存在）时在列表下方写原因与「重试」，
 * 路径框照样能提交。当前位置与列不了的原因对读屏有播报
 */
export function FolderPicker({ picker, error }: { picker: ReturnType<typeof useFolderPicker>; error?: Refusal }) {
  const { path, setPath, listing, listError, browse, given } = picker;
  return (
    <>
      <input
        aria-label={tr('folderPath')}
        value={path}
        aria-invalid={error?.given === given || undefined}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        data-autofocus
        onChange={event => setPath({ path: event.target.value })}
      />
      {error && (
        <p className="session-form-error" role="alert">
          {error.text}
        </p>
      )}
      {listing && (
        <>
          <p className="folder-location" aria-live="polite">
            {listing.path}
          </p>
          {/* 换一层就换一个列表元素：从顶上看起 */}
          <Folders key={listing.path} listing={listing} browse={browse} />
        </>
      )}
      {/* 写在列表下方：这一行出现、消失时居中的对话框随之变高变矮，按钮行挪进的是它自己占过的地方，不是原先各行所在的位置 */}
      {listError && (
        // 再没列出来时换一行：同一句原因读屏才会再念
        <SessionsFetchError
          key={listError.nth}
          what={tr('folders')}
          error={listError.error}
          retry={() => void browse(listError.at)}
        />
      )}
    </>
  );
}
