import { type KeyboardEvent, useEffect, useId, useState } from 'react';
import { useNavigate } from 'react-router';
import { Dialog } from '../components/Dialog';
import { isSessionless, useConnectionState, useSessionClient } from '../connection';
import { lower, partsText } from '../format';
import { composing, moveOption } from '../keys';
import { tr } from '../language';
import { pageAddress, pageName, usePages, withInstance } from '../pages/registry';
import { labelOf, pluginMatches, usePluginNames, usePlugins } from '../plugins/list';
import { statusOf } from '../plugins/status';
import type { RoomGroup, SessionSummary, WorkspaceGroup } from '../protocol/session-client';
import { useLatestRequest } from '../requests';
import { addressOf, inGroup, paths } from '../routes';
import { placeText } from '../sessions/workspaces';
import './QuickSwitch.css';

// 快速切换：会话由会话服务按名称、id 与「平台:群号」搜（根会话）；输入了字时另搜已归档的，接在没归档的后面、出处前写「已归档」，
// 并按名字找有自己地址的页面（位置为插件详情或设置的）与插件（显示名、包名、实例 id），不分大小写。三组依次列出，方向键跨组选、
// 回车打开；会话服务不在时只找页面与插件

const RESULT_LIMIT = 20;

interface Found {
  sessions: SessionSummary[];
  groups: RoomGroup[];
  workspaces: WorkspaceGroup[];
}

/** 一项结果：名字、后面那句出处与去处 */
interface Option {
  key: string;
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
  const { plugins, error: pluginsError } = usePlugins();
  const { instances } = usePluginNames();
  const navigate = useNavigate();
  const listId = useId();
  const [query, setQuery] = useState('');
  const begin = useLatestRequest();
  const [found, setFound] = useState<Found>();
  const [error, setError] = useState<Error>();
  const [active, setActive] = useState(0);

  useEffect(() => {
    if (!open) {
      setFound(undefined);
      setError(undefined);
      setActive(0);
      return;
    }
    const removed = new Set<string>();
    const remaining = (session: SessionSummary) => !removed.has(session.id);
    const typed = query.trim();
    const search = (archived?: true) =>
      client.request('sessions/list', { query: typed || undefined, archived, limit: RESULT_LIMIT });
    const load = () => {
      const current = begin();
      Promise.all([search(), typed ? search(true) : undefined]).then(
        ([next, archived]) => {
          if (!current()) return;
          setFound({ ...next, sessions: [...next.sessions, ...(archived?.sessions ?? [])].filter(remaining) });
          setError(undefined);
        },
        (err: Error) => {
          if (current()) setError(err);
        },
      );
    };
    load();
    const off = client.on('sessions/changed', ({ removes, upserts }) => {
      // 删除立即生效，匹配、排序和截取由会话服务按当前搜索词重算。
      for (const id of removes) removed.add(id);
      for (const session of upserts) removed.delete(session.id);
      if (removes.length) setFound(list => list && { ...list, sessions: list.sessions.filter(remaining) });
      load();
    });
    return () => {
      begin();
      off();
    };
  }, [client, query, open, begin]);

  const needle = lower(query.trim());
  const sessions = found?.sessions.map((session): Option => {
    const place = where(session, found.groups, found.workspaces);
    return {
      key: session.id,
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
                ? [{ key: to, title, where: instances.get(page.instance)?.label, to }]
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
                key: row.instanceId,
                title: withInstance(labelOf(row), row.instanceId),
                where: status.state && status.short,
                to: paths.plugin(row.instanceId),
              };
            })
        : [],
    },
  ].filter(section => section.options.length > 0);
  const options = sections.flatMap(section => section.options);
  const current = Math.min(active, options.length - 1);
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
    } else if (moveOption(event.key, current, options.length, optionId, setActive)) event.preventDefault();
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
          setActive(0);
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
              const index = options.indexOf(option);
              return (
                <button
                  key={option.key}
                  type="button"
                  id={optionId(index)}
                  role="option"
                  aria-selected={index === current}
                  tabIndex={-1}
                  className="quick-switch-option"
                  onClick={() => choose(option)}
                  onMouseMove={() => setActive(index)}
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
