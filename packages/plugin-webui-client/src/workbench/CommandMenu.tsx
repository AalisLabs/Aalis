import type { SessionMethodResult } from '@aalis/api-session-protocol';
import { type KeyboardEvent, useEffect, useId, useState } from 'react';
import { useSessionClient } from '../connection';
import { lower } from '../format';
import { composing } from '../keys';
import { tr } from '../language';
import { useLatestRequest } from '../requests';

// 输入框的指令菜单：开头敲指令前缀时列出这条连接在这个会话里能用的指令（会话服务的 commands/list，过滤同 /help），写法与一句
// 说明；按前缀之后打的字筛选，写法开头对上的在前、含着它的在后。上下键选，回车或 Tab 补全成写法加一个空格（补全成分组的写法时
// 接着列它下面的；打的字已与选中的一项相同时回车照常发出），点一项同样补全；Esc 关上，删掉前缀再敲才重新弹出。指令随插件上下线
// 增减，会话服务没有变更通知：每次弹出时现取；还没取到过前缀（或上次没取到）时，打第一个字时取。取不到（没有指令服务、断线）时
// 不弹。写法里没有换行，多行的对不上

type Listing = SessionMethodResult<'commands/list'>;
type Entry = Listing['commands'][number];

/** sessionId 不给（首页的新会话还没有会话）时不取、不弹 */
export function useCommandMenu(sessionId: string | undefined, text: string, setText: (text: string) => void) {
  const client = useSessionClient();
  const begin = useLatestRequest();
  const listId = useId();
  const [listing, setListing] = useState<Listing>();
  const [dismissed, setDismissed] = useState(false);
  /** 选中的一项：打的字变了回到第一项 */
  const [pick, setPick] = useState({ query: '', index: 0 });
  const asking = sessionId !== undefined && (listing ? text.startsWith(listing.prefix) : text !== '');

  useEffect(() => client.onReady(() => setListing(undefined)), [client]);

  // 回来时菜单已经关了的照样收下：前缀与列表都还是新的
  useEffect(() => {
    if (!asking) return;
    setDismissed(false);
    return client.onReady(() => {
      const current = begin();
      const accept = (result?: Listing) => {
        if (current()) setListing(result);
      };
      client.request('commands/list', { sessionId }).then(accept, () => accept());
    });
  }, [asking, client, sessionId, begin]);

  const prefix = listing?.prefix ?? '';
  const query = lower(text.slice(prefix.length));
  const leading: Entry[] = [];
  const rest: Entry[] = [];
  if (asking && listing && !dismissed) {
    for (const entry of listing.commands) {
      const position = lower(entry.name).indexOf(query);
      if (position === 0) leading.push(entry);
      else if (position > 0) rest.push(entry);
    }
  }
  const found = [...leading, ...rest];
  const index = pick.query === query ? Math.min(pick.index, found.length - 1) : 0;
  const optionId = (i: number) => `${listId}-${i}`;

  const complete = (entry: Entry) => setText(`${prefix}${entry.name} `);

  /** 菜单开着时接管上下键、回车、Tab 与 Esc；接管了返回 true */
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (found.length === 0 || event.shiftKey || composing(event.nativeEvent)) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + found.length) % found.length;
      setPick({ query, index: next });
      document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Tab' || (event.key === 'Enter' && lower(found[index].name) !== query)) {
      if (event.key !== 'Enter' || !event.repeat) complete(found[index]);
    } else if (event.key === 'Escape') setDismissed(true);
    else return false;
    event.preventDefault();
    return true;
  };

  const open = found.length > 0;
  const menu = open && (
    <div id={listId} role="listbox" aria-label={tr('commandMenu')} className="composer-commands">
      {found.map((entry, i) => (
        <button
          key={entry.name}
          type="button"
          id={optionId(i)}
          role="option"
          aria-selected={i === index}
          tabIndex={-1}
          className="composer-command"
          // 点选不把焦点从输入框移走
          onMouseDown={event => event.preventDefault()}
          onClick={() => complete(entry)}
          onMouseMove={() => setPick({ query, index: i })}
        >
          <span className="composer-command-name">
            {prefix}
            {entry.name}
          </span>
          <span className="composer-command-summary">{entry.summary}</span>
        </button>
      ))}
    </div>
  );
  const inputProps = {
    'aria-autocomplete': 'list' as const,
    'aria-controls': open ? listId : undefined,
    'aria-activedescendant': open ? optionId(index) : undefined,
  };
  return { menu, onKeyDown, inputProps };
}
