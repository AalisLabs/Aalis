import type { DateGroup } from '@aalis/api-session-protocol';
import { Folder, FolderPlus, MessagesSquare, Plus, Search, Table2 } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { Badge } from '../components/Badge';
import { Button } from '../components/Button';
import { ButtonLink } from '../components/ButtonLink';
import { Disclosure } from '../components/Disclosure';
import { IconButton } from '../components/IconButton';
import { List, ListItem } from '../components/List';
import { Menu } from '../components/Menu';
import { StatusText } from '../components/StatusText';
import { useConnection, useFeatures } from '../connection';
import { AttentionSummary } from '../health/AttentionList';
import { GetStarted } from '../health/GetStarted';
import { shortcutLabel } from '../keys';
import { text, tr } from '../language';
import { PinnedList } from '../pages/Pinned';
import type { RoomGroup, SessionSummary, WorkspaceGroup } from '../protocol/session-client';
import { addressOf, groupFromParams, inGroup, paths, type RoomGroupAddress, routes } from '../routes';
import { entryName, HOST_ENTRIES, useEntryCounts } from '../shell/entries';
import { SessionGate, SessionsFetchError } from '../shell/SessionGate';
import { Left, useNewSessionPath, usePhone, useShell } from '../shell/Shell';
import { readStored, writeStored } from '../storage';
import { useSessionActions } from './actions';
import { type DateRange, dateLabel, talkedAt, useArchiveDates, yearMonthLabel } from './archive';
import { useSessionList } from './live-list';
import { useMine } from './mine';
import { BackgroundStatus, SessionStatus, statusOf } from './status';
import { sessionTime } from './table';
import { dirsLabel } from './WorkspaceDirs';
import { useWorkspaceActions, workspaceHints, workspaceLabel } from './workspaces';
import './SessionList.css';

// 左栏的会话列表：只列根会话。「工作区」在上，一个工作区一组（默认工作区在最上），组默认展开；房间按适配器实例分组，组默认
// 折叠，这两种组的开合记在本浏览器；底部是默认折叠的「已归档」，按最后一次对话的日子分组、不再按地点分，底下的「全部归档」进归档页
// （表格，可按地点筛）。子会话不在这里展开，在会话面板的「后台」标签里按会话树列出；有后台工作的行写「后台 N」。
// 手机上它是第一层，没有图标栏，「开始使用」（没有能对话的模型时）、「需要处理」的摘要、宿主的入口（运行状况带数）与固定的页面列在会话上面

/** 浏览器存储里的键：开合与默认不同的组 */
const TOGGLED_GROUPS = 'toggledGroups';
/** 组内露出近这么久她开过口的房间，其余收进「其余 N 个」 */
const RECENT_REPLY_MS = 7 * 24 * 60 * 60_000;
/** 已归档的一组里一次多显示这么多个 */
const ARCHIVE_SHOWN = 50;

export function SessionList() {
  const { openSearch } = useShell();
  const navigate = useNavigate();
  const phone = usePhone();
  const newSessionPath = useNewSessionPath();
  const newSession = () => navigate(newSessionPath());
  return (
    <Left label={tr('sessions')}>
      {phone ? (
        <div className="header-bar session-list-header">
          <h1 className="session-list-title">{tr('sessions')}</h1>
          <IconButton icon={Search} label={tr('search')} onClick={openSearch} />
          <IconButton icon={Plus} label={tr('newSession')} onClick={newSession} />
        </div>
      ) : (
        <div className="header-bar session-list-header">
          <Button
            icon={Plus}
            title={tr('withShortcut', { label: tr('newSession'), shortcut: shortcutLabel('newSession') })}
            onClick={newSession}
          >
            {tr('newSession')}
          </Button>
          <IconButton icon={Search} label={tr('search')} shortcut={shortcutLabel('search')} onClick={openSearch} />
        </div>
      )}
      <div className="session-list-body">
        {phone && <GetStarted />}
        {phone && <AttentionSummary />}
        {phone && <Entries />}
        {phone && <PinnedList />}
        <SessionGate quiet={!phone}>
          <Sections />
        </SessionGate>
      </div>
    </Left>
  );
}

/** 手机第一层的宿主入口 */
function Entries() {
  const countOf = useEntryCounts();
  return (
    <List label={tr('entries')}>
      {HOST_ENTRIES.map(({ area, label, icon: Icon, path }) => {
        const count = countOf(area);
        const name = text(label);
        return (
          <ListItem
            key={area}
            to={path}
            title={
              // 带数时读屏读后面的整句
              <span className="pinned-title" aria-hidden={count !== undefined || undefined}>
                <Icon aria-hidden />
                {name}
              </span>
            }
            meta={
              count !== undefined && (
                <>
                  <span aria-hidden>
                    <Badge tone="attention">{count}</Badge>
                  </span>
                  <span className="visually-hidden">{entryName(name, count)}</span>
                </>
              )
            }
          />
        );
      })}
    </List>
  );
}

function Sections() {
  const mine = useMine();
  if (mine.error) return <SessionsFetchError what={tr('sessionList')} error={mine.error} retry={mine.retry} />;
  if (!mine.sessions) return null;
  return (
    <>
      <Workspaces sessions={mine.sessions} workspaces={mine.workspaces} />
      {mine.groups.length > 0 && (
        <Section title={tr('rooms')}>
          {mine.groups.map(group => (
            <RoomGroupItem key={JSON.stringify(addressOf(group))} group={group} />
          ))}
        </Section>
      )}
      <Archive />
    </>
  );
}

/** 一个分区：标题行右侧可以放这一区的操作 */
function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <div className="session-group-header">
        <h2 id={id} className="section-heading session-list-heading session-section-title">
          {title}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

/** 与默认不同的组：工作区的场所键，或房间组的地址 */
function toggledGroups(): unknown[] {
  const stored = readStored(TOGGLED_GROUPS);
  return Array.isArray(stored) ? stored : [];
}

/** 一组展开着没有，与开合它的动作：默认按 initial，开合记在本浏览器 */
function useGroupOpen(key: string, initial: boolean) {
  const [toggled, setToggled] = useState(() => toggledGroups().includes(key));
  const toggle = () => {
    const others = toggledGroups().filter(other => other !== key);
    writeStored(TOGGLED_GROUPS, toggled ? others : [...others, key]);
    setToggled(!toggled);
  };
  return [initial !== toggled, toggle] as const;
}

/**
 * 「工作区」一块：一个工作区一组，默认工作区在最上，其后按服务端给的先后；组里是场所是它的会话，没有场所的（空记录）归默认
 * 工作区。标题行右侧是新建工作区，触及服务在（功能位 workspaces）才有。新建、目录与取消登记的对话框不在这里（见
 * WorkspaceActionsProvider），这里只打开它们。同名的项目工作区各带一个区分段（见 workspaceHints）
 */
function Workspaces({ sessions, workspaces }: { sessions: SessionSummary[]; workspaces: WorkspaceGroup[] }) {
  const features = useFeatures();
  const actions = useWorkspaceActions();
  const home = workspaces[0]?.key;
  const hints = workspaceHints(workspaces);
  return (
    <Section
      title={tr('workspaces')}
      action={features.workspaces && <IconButton icon={FolderPlus} label={tr('newWorkspace')} onClick={actions.add} />}
    >
      {workspaces.map(workspace => (
        <WorkspaceItem
          key={workspace.key}
          workspace={workspace}
          hint={hints.get(workspace.key)}
          label={workspaceLabel(workspace, hints)}
          sessions={sessions.filter(s => (s.place?.key ?? home) === workspace.key)}
          onDirs={() => actions.dirs(workspace.key)}
          onRemove={() => actions.remove(workspace.key)}
        />
      ))}
    </Section>
  );
}

/**
 * 一个工作区的一组：组头是折叠开关（名字、同名时的区分段 hint 与没归档的根会话数写在一行里；宽度不够时先不写会话数，
 * 名字与区分段平分宽度、各自省尾巴（短的那个不到一半时整段留着），见 SessionList.css；项目工作区悬停写登记的目录）、在这个工作区里新建会话；
 * 「更多」里是目录（这一组带目录时，即触及服务在时）与项目工作区的取消登记，两样都没有时不画；加号、「更多」与组里列表的读屏名用 label（同名的带着区分段），折叠开关的读屏名取自它的内容（名字、区分段与会话数）。组默认展开
 */
function WorkspaceItem({
  workspace,
  hint,
  label,
  sessions,
  onDirs,
  onRemove,
}: {
  workspace: WorkspaceGroup;
  hint?: string;
  label: string;
  sessions: SessionSummary[];
  onDirs(): void;
  onRemove(): void;
}) {
  const [open, toggle] = useGroupOpen(workspace.key, true);
  const navigate = useNavigate();
  const newSessionPath = useNewSessionPath();
  const { name, root, dirs } = workspace;
  // 「目录」那一项的文字随附加目录数变：给它一个不变的标识，菜单开着时有焦点的它不算没了
  const more = [
    ...(dirs ? [{ id: 'dirs', label: dirsLabel(dirs), onSelect: onDirs }] : []),
    ...(root === undefined ? [] : [{ label: tr('unregisterWorkspace'), danger: true, onSelect: onRemove }]),
  ];
  return (
    <div>
      <div className="section-heading session-group-header">
        <Disclosure expanded={open} title={root} onToggle={toggle}>
          <Folder aria-hidden />
          <span className="workspace-heading">
            <span className="workspace-name">
              <span>{name}</span>
              {hint !== undefined && <span className="session-group-hint">{hint}</span>}
            </span>
            <span className="session-group-count">{tr('workspaceSessions', { count: sessions.length })}</span>
          </span>
        </Disclosure>
        <IconButton
          icon={Plus}
          label={tr('newSessionIn', { name: label })}
          onClick={() => navigate(newSessionPath(workspace.key))}
        />
        {more.length > 0 && <Menu label={tr('workspaceMore', { name: label })} items={more} />}
      </div>
      {open &&
        (sessions.length === 0 ? (
          <p className="session-list-note">{tr('noSessions')}</p>
        ) : (
          <List label={label}>
            {sessions.map(session => (
              <SessionRow key={session.id} session={session} />
            ))}
          </List>
        ))}
    </div>
  );
}

function RoomGroupItem({ group }: { group: RoomGroup }) {
  const address = addressOf(group);
  const [expanded, toggle] = useGroupOpen(JSON.stringify(address), false);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const shown = pathname === routes.rooms ? groupFromParams(params) : undefined;
  const tableOpen = shown !== undefined && inGroup(shown, address);
  return (
    <div>
      <div className="section-heading session-group-header">
        <Disclosure expanded={expanded} onToggle={toggle}>
          <MessagesSquare aria-hidden />
          <span className="session-group-label">{group.label}</span>
          <span className="session-group-count">{tr('roomCount', { count: group.rooms })}</span>
        </Disclosure>
        <IconButton
          icon={Table2}
          label={tr('roomTable', { group: group.label })}
          aria-current={tableOpen ? 'page' : undefined}
          onClick={() => navigate(paths.rooms(address))}
        />
      </div>
      {expanded && <GroupRooms query={address} label={group.label} accounts={group.accounts} />}
    </div>
  );
}

function GroupRooms({ query, label, accounts }: { query: RoomGroupAddress; label: string; accounts: number }) {
  const list = useSessionList(query);
  const current = useParams().sessionId;
  const [all, setAll] = useState(false);
  if (list.error) return <SessionsFetchError what={tr('sessionList')} error={list.error} retry={list.retry} />;
  if (!list.sessions) return null;
  const now = Date.now();
  const surfaced = list.sessions.filter(
    s =>
      s.error ||
      s.interrupted ||
      s.running ||
      s.background > 0 ||
      s.id === current ||
      (s.lastReplyAt !== undefined && now - s.lastReplyAt <= RECENT_REPLY_MS),
  );
  const rest = list.sessions.length - surfaced.length;
  return (
    <List label={label}>
      {(all ? list.sessions : surfaced).map(session => (
        <SessionRow key={session.id} session={session} account={accounts > 1} />
      ))}
      {rest > 0 && (
        <li>
          <button type="button" className="room-group-more" onClick={() => setAll(!all)}>
            {all ? tr('showLess') : tr('restCount', { count: rest })}
          </button>
        </li>
      )}
    </List>
  );
}

/**
 * 「已归档」：默认折叠，展开时只取日期组、列组头（只写日期）；组默认折叠，展开一组才取它的会话。往年一年一组，展开出它的月。
 * 有归档的会话时组头底下是「全部归档」，进归档页
 */
function Archive() {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label={tr('archived')}>
      <div className="section-heading session-group-header">
        <Disclosure expanded={open} onToggle={() => setOpen(!open)}>
          {tr('archived')}
        </Disclosure>
      </div>
      {open && <ArchiveDates />}
    </section>
  );
}

function ArchiveDates() {
  const dates = useArchiveDates();
  if (dates.error) return <SessionsFetchError what={tr('sessionList')} error={dates.error} retry={dates.retry} />;
  if (!dates.value) return null;
  if (dates.value.length === 0) return <p className="session-list-note">{tr('noArchived')}</p>;
  return (
    <>
      {dates.value.map(group =>
        group.span === 'year' ? (
          <ArchiveYear key={group.year} group={group} />
        ) : (
          <ArchiveDate key={group.span === 'month' ? group.month : group.span} label={dateLabel(group)} range={group} />
        ),
      )}
      <div className="session-list-note">
        <ButtonLink to={paths.archive} variant="text">
          {tr('allArchived')}
        </ButtonLink>
      </div>
    </>
  );
}

/** 往年的一年：展开出这一年里有会话的各月，月往里缩一级，读屏名带上年 */
function ArchiveYear({ group }: { group: Extract<DateGroup, { span: 'year' }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <div className="section-heading session-group-header">
        <Disclosure expanded={open} onToggle={() => setOpen(!open)}>
          {dateLabel(group)}
        </Disclosure>
      </div>
      {open && (
        <div className="archive-months">
          {group.months.map(month => (
            <ArchiveDate
              key={month.month}
              label={tr('archiveMonth', { month: month.month })}
              name={yearMonthLabel(group.year, month.month)}
              range={month}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** 一个日期组：组头写 label，读屏名是 name（看得到的字分不清是哪一年时带上年），展开才取这一组的会话 */
function ArchiveDate({ label, name = label, range }: { label: string; name?: string; range: DateRange }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <div className="section-heading session-group-header">
        <Disclosure expanded={open} label={name === label ? undefined : name} onToggle={() => setOpen(!open)}>
          {label}
        </Disclosure>
      </div>
      {open && <ArchivedSessions label={name} range={range} />}
    </div>
  );
}

/** 一组里最后一次对话从新到旧，先显示 ARCHIVE_SHOWN 个，「再显示」接着显示 */
function ArchivedSessions({ label, range: { from, to } }: { label: string; range: DateRange }) {
  const list = useSessionList({ archived: true, from, to });
  const [shown, setShown] = useState(ARCHIVE_SHOWN);
  if (list.error) return <SessionsFetchError what={tr('sessionList')} error={list.error} retry={list.retry} />;
  if (!list.sessions) return null;
  if (list.sessions.length === 0) return <p className="session-list-note">{tr('noArchived')}</p>;
  const rest = list.sessions.length - shown;
  return (
    <List label={label}>
      {list.sessions.slice(0, shown).map(session => (
        <SessionRow key={session.id} session={session} />
      ))}
      {rest > 0 && (
        <li>
          <button type="button" className="room-group-more" onClick={() => setShown(shown + ARCHIVE_SHOWN)}>
            {tr('showMore', { count: Math.min(rest, ARCHIVE_SHOWN) })}
          </button>
        </li>
      )}
    </List>
  );
}

/**
 * 会话的一行：整行可点，「更多」收改名、归档、删除（已归档的是恢复、删除）。
 * 房间以外的是双行，状态句在第二行；房间是单行，不正常时状态代替时间写在右侧。有审批等着批时写「等你批准」，不看别的状态；
 * 最要紧的状态之外有后台工作时写「后台 N」。
 * 时间写最后活动，已归档的写最后一次对话（归档按它分组）
 */
function SessionRow({ session, account }: { session: SessionSummary; account?: boolean }) {
  const actions = useSessionActions();
  const current = useParams().sessionId === session.id;
  const { approvals } = useConnection();
  const awaiting = [...approvals.values()].some(approval => approval.sessionId === session.id);
  const status = statusOf(session);
  const said = awaiting ? (
    <StatusText state="attention">{tr('waitingApproval')}</StatusText>
  ) : status === 'unread' || status === undefined ? (
    session.background > 0 && <BackgroundStatus count={session.background} />
  ) : (
    <SessionStatus session={session} status={status} />
  );
  const at = session.archived ? talkedAt(session) : session.updatedAt;
  const time = sessionTime(at);
  const room = session.kind === 'room';
  const items = [
    ...(session.archived
      ? [{ label: tr('restore'), onSelect: () => actions.unarchive([session]) }]
      : [
          { label: tr('rename'), onSelect: () => actions.rename(session) },
          { label: tr('archive'), onSelect: () => actions.archive([session]) },
        ]),
    { label: tr('delete'), danger: true, onSelect: () => actions.remove([session]) },
  ];
  return (
    <ListItem
      to={paths.session(session.id)}
      title={
        <>
          {session.title}
          {account && <span className="session-account">{session.account}</span>}
        </>
      }
      detail={room ? undefined : said}
      meta={room ? said || time : time}
      marker={status === 'running' || status === 'interrupted' ? undefined : status}
      current={current}
      menu={<Menu label={tr('more')} items={items} />}
    />
  );
}
