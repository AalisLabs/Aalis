import { type KeyboardEvent, useEffect, useId, useState } from 'react';
import { useNavigate } from 'react-router';
import { Dialog } from '../components/Dialog';
import { isSessionless, useConnectionState, useSessionClient } from '../connection';
import { lower, partsText } from '../format';
import { composing, moveOption } from '../keys';
import { tr } from '../language';
import { pageAddress, pageName, usePages, withInstance } from '../pages/registry';
import { labelOf, pluginMatches, usePlugins } from '../plugins/list';
import { statusOf } from '../plugins/status';
import type { RoomGroup, SessionSummary, WorkspaceGroup } from '../protocol/session-client';
import { addressOf, inGroup, paths } from '../routes';
import { placeText } from '../sessions/workspaces';
import './QuickSwitch.css';

// 快速切换：会话由会话服务按名称、id 与「平台:群号」搜（根会话）；输入了字时另搜已归档的，接在没归档的后面、出处前写「已归档」，
// 并按名字找有自己地址的页面（位置为插件详情或设置的）与插件（显示名、包名、实例 id），不分大小写。三组依次列出，方向键跨组选、
// 回车打开；会话服务不在时只找页面与插件

const RESULT_LIMIT = 20;

interface Found {
  sessions: SessionSummary[];
  /** 没归档的房间的分组，另搜了已归档的时并上已归档的房间的分组 */
  groups: RoomGroup[];
  workspaces: WorkspaceGroup[];
}

/** 一项结果：名字、后面那句出处与去处，各项的去处不重 */
interface Option {
  title: string;
  where?: string;
  to: string;
}

/**
 * 会话的出处：owner 的会话写它的场所的叫法（见 placeText：工作区同名的带区分段，没有场所的算在默认工作区）；房间写它的组名
 */
function where(session: SessionSummary, groups: RoomGroup[], workspaces: WorkspaceGroup[]): string {
  if (session.kind === 'owner') return placeText(session.place, workspaces) ?? '';
  const group = groups.find(g => inGroup(session, addressOf(g)));
  return group?.label ?? session.platform ?? '';
}

export function QuickSwitch({ open, onClose }: { open: boolean; onClose(): void }) {
  return (
    <Dialog open={open} title={tr('search')} onClose={onClose}>
      <Search onClose={onClose} />
    </Dialog>
  );
}

function Search({ onClose }: { onClose(): void }) {
  const client = useSessionClient();
  const state = useConnectionState(client);
  const open = state.status === 'open';
  const { pages, pagesError } = usePages();
  const { plugins, instances, error: pluginsError } = usePlugins();
  const navigate = useNavigate();
  const listId = useId();
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<Found>();
  const [error, setError] = useState<Error>();
  /** 选中那一项的去处：结果重排时跟着那一项走；它不在了或还没选过时是第一项 */
  const [active, setActive] = useState<string>();

  useEffect(() => {
    if (!open) {
      setFound(undefined);
      setError(undefined);
      setActive(undefined);
      return;
    }
    const removed = new Set<string>();
    const remaining = (session: SessionSummary) => !removed.has(session.id);
    const typed = query.trim();
    const search = (archived?: true) =>
      client.request('sessions/list', { query: typed || undefined, archived, limit: RESULT_LIMIT });
    let disposed = false;
    /** 这一次取数途中又有了变化 */
    let changed: boolean | undefined;
    // 推送接连到来时，在途的这一次照常用，落定之后再取一次
    const load = async () => {
      do {
        changed = false;
        try {
          const [next, archived] = await Promise.all([search(), typed ? search(true) : undefined]);
          if (disposed) return;
          setFound({
            ...next,
            sessions: [...next.sessions, ...(archived?.sessions ?? [])].filter(remaining),
            groups: [...next.groups, ...(archived?.archivedGroups ?? [])],
          });
          setError(undefined);
        } catch (err) {
          if (disposed) return;
          setError(err as Error);
        }
      } while (changed);
      changed = undefined;
    };
    void load();
    const off = client.on('sessions/changed', ({ removes, upserts }) => {
      // 删除立即生效，匹配、排序和截取由会话服务按当前搜索词重算。
      for (const id of removes) removed.add(id);
      for (const session of upserts) removed.delete(session.id);
      if (removes.length) setFound(list => list && { ...list, sessions: list.sessions.filter(remaining) });
      if (changed === undefined) void load();
      else changed = true;
    });
    return () => {
      disposed = true;
      off();
    };
  }, [client, query, open]);

  const needle = lower(query.trim());
  const sessions = found?.sessions.map((session): Option => {
    const place = where(session, found.groups, found.workspaces);
    return {
      title: session.title,
      where: session.archived ? partsText([tr('archived'), place]) : place,
      to: paths.session(session.id),
    };
  });
  const sections = [
    { label: tr('sessions'), options: sessions ?? [] },
    {
      label: tr('pages'),
      options: needle
        ? (pages ?? [])
            .flatMap((page): Option[] => {
              const to = pageAddress(page);
              const title = pageName(page);
              return to && lower(title).includes(needle)
                ? [{ title, where: instances.get(page.instance)?.label, to }]
                : [];
            })
            .slice(0, RESULT_LIMIT)
        : [],
    },
    {
      label: tr('plugins'),
      options: needle
        ? (plugins ?? [])
            .filter(row => pluginMatches(row, needle))
            .slice(0, RESULT_LIMIT)
            .map((row): Option => {
              const status = statusOf(row);
              return {
                title: withInstance(labelOf(row), row.instanceId),
                where: status.state && status.short,
                to: paths.plugin(row.instanceId),
              };
            })
        : [],
    },
  ].filter(section => section.options.length > 0);
  const options = sections.flatMap(section => section.options);
  let nextIndex = 0;
  const current = Math.max(
    0,
    options.findIndex(option => option.to === active),
  );
  const optionId = (index: number) => `${listId}-${index}`;

  const notes = [
    error && tr('quickSwitchSessionsFailed', { error: error.message }),
    needle && !pages && pagesError && tr('quickSwitchPagesFailed', { error: pagesError.message }),
    needle && !plugins && pluginsError && tr('quickSwitchPluginsFailed', { error: pluginsError.message }),
  ].filter((note): note is string => Boolean(note));
  // 会话服务不在时会话的搜索等它回来，页面与插件照样有结果
  const settled = isSessionless(state) || found !== undefined || error !== undefined;

  const choose = (option: Option) => {
    onClose();
    navigate(option.to);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (options.length === 0 || composing(event.nativeEvent)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      choose(options[current]);
    } else if (moveOption(event.key, current, options.length, optionId, i => setActive(options[i].to)))
      event.preventDefault();
  };

  return (
    <div className="quick-switch">
      <input
        type="search"
        role="combobox"
        aria-label={tr('quickSwitchLabel')}
        aria-expanded={options.length > 0}
        aria-controls={listId}
        aria-activedescendant={options.length > 0 ? optionId(current) : undefined}
        placeholder={tr('quickSwitchPlaceholder')}
        value={query}
        data-autofocus
        onChange={event => {
          setQuery(event.target.value);
          setFound(undefined);
          setError(undefined);
          setActive(undefined);
        }}
        onKeyDown={onKeyDown}
      />
      {notes.map(note => (
        <p key={note} className="quick-switch-note" role="alert">
          {note}
        </p>
      ))}
      {settled && options.length === 0 && notes.length === 0 && (
        <p className="quick-switch-note">{tr('quickSwitchNothing')}</p>
      )}
      <div id={listId} role="listbox" aria-label={tr('quickSwitchResults')} className="quick-switch-results">
        {sections.map(section => (
          // biome-ignore lint/a11y/useSemanticElements: 列表框里的一组选项只能用 role="group"，fieldset 是表单控件的分组
          <div key={section.label} role="group" aria-label={section.label} className="quick-switch-group">
            <div className="section-heading quick-switch-heading" aria-hidden>
              {section.label}
            </div>
            {section.options.map(option => {
              const index = nextIndex++;
              return (
                <button
                  key={option.to}
                  type="button"
                  id={optionId(index)}
                  role="option"
                  aria-selected={index === current}
                  tabIndex={-1}
                  className="quick-switch-option"
                  onClick={() => choose(option)}
                  onMouseMove={() => setActive(option.to)}
                >
                  <span className="quick-switch-title">{option.title}</span>
                  {option.where && <span className="quick-switch-where">{option.where}</span>}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
