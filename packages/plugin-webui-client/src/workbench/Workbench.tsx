import type { TextRef } from '@aalis/schema-i18n';
import {
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  LoaderCircle,
  PanelRight,
  SlidersHorizontal,
} from 'lucide-react';
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router';
import { useBack, useStillHere } from '../back';
import { TaskLog, taskName } from '../background/Background';
import { useBackground } from '../background/tasks';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { FetchError } from '../components/FetchError';
import { IconButton } from '../components/IconButton';
import { Menu } from '../components/Menu';
import { Panel } from '../components/Panel';
import { Tabs } from '../components/Tabs';
import { useToast } from '../components/Toast';
import { useConnection } from '../connection';
import { AttentionSummary } from '../health/AttentionList';
import { GetStarted } from '../health/GetStarted';
import { isPageEscape, shortcutLabel } from '../keys';
import { tr } from '../language';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import {
  ConnectionLostError,
  isNotFound,
  RequestError,
  type SessionClient,
  type SessionSummary,
} from '../protocol/session-client';
import { paths, type SessionAddress, useSessionAddress } from '../routes';
import { useSessionActions } from '../sessions/actions';
import { useMine } from '../sessions/mine';
import { BackgroundStatus, backgroundLabel } from '../sessions/status';
import { placeText, workspaceHints, workspaceLabel } from '../sessions/workspaces';
import { typeText, useLayers } from '../settings/layers';
import { SessionSettings } from '../settings/SessionSettings';
import { type SettingEdit, useNewSessionSettings, useSettingRows } from '../settings/setting-rows';
import { SessionGate, SessionsFetchError } from '../shell/SessionGate';
import { Aside, Main, phoneColumn, usePhone, useShell } from '../shell/Shell';
import { t } from '../texts';
import { ApprovalCard } from './ApprovalCard';
import { Composer, ComposerSettings, type OutgoingAttachment, Queued } from './Composer';
import { NEW_SESSION, restoreDraft } from './drafts';
import { awaitingApproval } from './fold';
import { useLiveSession } from './live-session';
import { useSessionTabs } from './panel-tabs';
import { SessionPanel } from './SessionPanel';
import { Timeline, useFold } from './Timeline';
import { UsageMeter, UsageTable } from './Usage';
import './Workbench.css';

// 会话工作台：头部（标题、场所与平台、回合进行中的运行指示、后台工作数、用量、全部折叠、会话面板、更多）、时间线、
// 审批卡、排着的消息、输入框与右侧面板。子会话的标题前写各级父会话，可以逐层退回。后台任务的日志桌面上在「后台」标签里，手机上从底部全屏弹出。
// 首页与 /new 是空白的新会话：发出第一条消息时先建会话，再打开它；地址带 workspace（场所键）时建在那个工作区里，它已不在
// 列表里时按默认工作区建。桌面的首页上方是「开始使用」（没有能对话的模型时）与「需要处理」的摘要（手机上它们在第一层）。
// 新会话页的输入框旁照样有快捷切换，右栏只有「设置」一个标签（手机上从头部的「设置」打开对话框），显示新会话会继承的值；
// 在这页改的记在页面上，发第一条消息时建好会话、写进它这一层，再发消息

function PanelToggle() {
  const shell = useShell();
  return (
    <IconButton
      icon={PanelRight}
      label={tr('sessionPanel')}
      shortcut={shortcutLabel('toggleRight')}
      onClick={() => shell.toggle('right')}
    />
  );
}

function WorkspaceError() {
  const { error, retry } = useMine();
  return error && <SessionsFetchError what={tr('sessionList')} error={error} retry={retry} />;
}

export function NewSession() {
  const [params] = useSearchParams();
  const { workspaces, sessions } = useMine();
  const asked = params.get('workspace') ?? undefined;
  const workspace = workspaces.find(each => each.key === asked);
  return (
    <NewSessionPage
      title={
        workspace
          ? tr('newSessionAt', { name: workspaceLabel(workspace, workspaceHints(workspaces)) })
          : tr('newSession')
      }
      // 列表还没取到时认不出地址里的工作区还在不在：照它建，在不在由服务端判；取到了、里面没有它，按默认工作区建
      target={workspace?.key ?? (sessions === undefined ? asked : undefined)}
      home={workspaces[0]?.key}
    />
  );
}

/**
 * 新会话页的正文：要建在哪个工作区（target，不给即默认工作区）、默认工作区的键（home）与标题由上一层算好交来。订阅会话
 * 列表的是上一层，列表每来一条推送它重渲染一次；交下来的三样没变时这里不跟着（输入框、「开始使用」与「需要处理」都在这里）
 */
const NewSessionPage = memo(function NewSessionPage({
  title,
  target,
  home,
}: {
  title: string;
  target?: string;
  home?: string;
}) {
  const { session: client, features } = useConnection();
  const navigate = useNavigate();
  const phone = usePhone();
  // 建好了、消息没发出去时，再发用同一个会话，不另建；换了工作区的另建，各记各的（同一页里换着查询串来回，回到先前
  // 那个工作区再发，用的是那时在它里面建好的）。是不是同一处：这一次要的与建它时要的一样（都不带，或带同一个键），或
  // 这一次要建在的工作区（不带即默认工作区的键）就是服务端回的、它实际落在的那个。后一半认的是「不带」与「带着默认
  // 工作区的键」同一处：先在不带工作区的页面建、再到带着默认工作区的键的页面发，列表还没到时也认得出；反过来
  // 要等列表到了、知道默认工作区的键才认得出
  const created = useRef<Array<{ asked?: string; place?: string; id: string; written: Map<string, SettingEdit> }>>([]);
  const shell = useShell();
  const place = target ?? home;
  const settings = useNewSessionSettings(place, target);
  const stillHere = useStillHere();
  useEffect(
    () =>
      client.on('sessions/changed', ({ removes }) => {
        created.current = created.current.filter(each => !removes.includes(each.id));
      }),
    [client],
  );
  const [dialog, setDialog] = useState(false);
  const send = async (content: string, attachments: OutgoingAttachment[], forward: (id: string) => void) => {
    let made = created.current.find(each => each.asked === target || each.place === place);
    if (!made) {
      const { session } = await client.request('session/create', target === undefined ? {} : { workspace: target });
      made = { asked: target, place: session.place?.key, id: session.id, written: new Map() };
      created.current.push(made);
    }
    if (made.written.size && (!settings.rows || settings.error)) await settings.waitForRows();
    try {
      await writeEdits(client, made.id, settings.draft, made.written);
      await client.request('turn/send', { sessionId: made.id, content, attachments });
    } catch (error) {
      if (isNotFound(error)) created.current = created.current.filter(each => each !== made);
      throw error;
    }
    const index = created.current.indexOf(made);
    if (index === -1) return;
    created.current.splice(index, 1);
    if (!stillHere()) return;
    forward(made.id);
    // 新会话页换成这个会话，不另加一层：后退回到进新会话页之前的那一层，不再先退到空的新会话页
    navigate(paths.session(made.id), { replace: true });
  };
  const openSettings = () => (phone ? setDialog(true) : shell.reveal('right'));
  const tab = place === undefined ? <WorkspaceError /> : <SessionSettings settings={settings} newIn={place} />;
  return (
    <>
      <Main wallpaper>
        <Panel
          title={title}
          back={paths.home}
          actions={
            features.settings &&
            (phone ? (
              <IconButton icon={SlidersHorizontal} label={tr('settings')} onClick={openSettings} />
            ) : (
              <PanelToggle />
            ))
          }
          footer={
            <Composer
              sessionId={NEW_SESSION}
              send={send}
              switches={
                settings.rows && (
                  <ComposerSettings
                    rows={settings.rows}
                    update={settings.update}
                    at={{ platform: settings.platform, place }}
                    openSettings={openSettings}
                  />
                )
              }
            />
          }
        >
          {!phone && <GetStarted />}
          {!phone && <AttentionSummary />}
          <SessionGate>{null}</SessionGate>
        </Panel>
      </Main>
      {features.settings && !phone && (
        <Aside label={tr('sessionPanel')}>
          <Tabs
            label={tr('sessionPanel')}
            items={[{ key: 'settings', title: tr('settings') }]}
            value="settings"
            onChange={() => undefined}
          >
            {tab}
          </Tabs>
        </Aside>
      )}
      {phone && (
        <Dialog
          open={dialog}
          title={tr('settings')}
          onClose={() => setDialog(false)}
          footer={<Button onClick={() => setDialog(false)}>{tr('close')}</Button>}
        >
          {tab}
        </Dialog>
      )}
    </>
  );
});

/**
 * 首发前写入新会话的设置，失败时不发消息。written 记下已写入的值和断线时结果未定的键。
 * 再发时只补写变动或未定的项，恢复继承的写 null。
 */
async function writeEdits(
  client: SessionClient,
  sessionId: string,
  { edits, keys }: ReturnType<typeof useNewSessionSettings>['draft'],
  written: Map<string, SettingEdit>,
): Promise<void> {
  // 每次回执后重新核对整份草稿，包括等待期间改过的前几项。
  const next = () => {
    for (const id of keys) {
      const old = written.get(id);
      const edit = edits.get(id);
      if (edit && edit.value !== old?.value) return { id, change: edit };
      if (!edit && old) return { id, change: { ...old, value: null } };
    }
  };
  for (let item = next(); item; item = next()) {
    const { id, change } = item;
    const { plugin, key, value, label } = change;
    try {
      await client.request('session/config/update', { sessionId, plugin, key, value });
    } catch (err) {
      if (isNotFound(err)) throw err;
      // 断线时写入可能已经生效。保留键，下一次无论继续覆盖还是恢复继承都要明确写入。
      if (err instanceof ConnectionLostError) written.set(id, { ...change, value: null });
      throw new Error(tr('settingNotApplied', { label, error: (err as Error).message }));
    }
    if (value === null) written.delete(id);
    else written.set(id, change);
  }
}

export function SessionRoute() {
  const { sessionId, tab, panel } = useSessionAddress();
  return <SessionView key={sessionId} sessionId={sessionId} tab={tab} panel={panel} />;
}

/** 子会话的标题前写各级父会话，点哪一级回到哪一级 */
function SessionTitle({ summary }: { summary: SessionSummary }) {
  if (!summary.ancestors) return summary.title;
  return (
    <span className="session-trail">
      {summary.ancestors.map(ancestor => (
        <Fragment key={ancestor.id}>
          <Link to={paths.session(ancestor.id)}>{ancestor.title}</Link>
          <ChevronRight aria-hidden />
        </Fragment>
      ))}
      <span>{summary.title}</span>
    </span>
  );
}

/**
 * 根会话头部的副信息：场所是窗口的写「类型（平台）」（类型的写法同设置的层列表，见 typeText），其余写场所的叫法（见 placeText：
 * 工作区同名的带区分段，没有场所的算在默认工作区，与左栏一致）。自成一个组件：工作区的叫法取自会话列表，列表每来一条推送
 * 订阅它的组件就重渲染一次，订阅放在会话页上会带着整页时间线一起
 */
function Where({ summary }: { summary: SessionSummary }) {
  const inWindow = summary.place?.kind === 'window';
  const layers = useLayers(inWindow);
  const { workspaces } = useMine();
  const head = inWindow
    ? typeText(layers.value?.layers ?? [], summary.platform, summary.chat?.type)
    : placeText(summary.place, workspaces);
  const { platform } = summary;
  return head && platform ? tr('qualifiedName', { name: head, qualifier: platform }) : head || platform;
}

function SessionView({ sessionId, tab, panel }: SessionAddress) {
  const { session: client, features, approvals } = useConnection();
  const phone = usePhone();
  const shell = useShell();
  const navigate = useNavigate();
  const goBack = useBack();
  const actions = useSessionActions();
  const toast = useToast();
  const sessions = useProvider(SESSION_PROTOCOL);
  const live = useLiveSession(sessionId);
  const settings = useSettingRows(
    useMemo(() => (features.settings ? { sessionId } : undefined), [features.settings, sessionId]),
  );
  const fold = useFold();
  const { summary, usage, plan } = live;
  const { tasks, error: backgroundError } = useBackground();
  const own = useMemo(
    () => [...(tasks?.values() ?? [])].filter(task => task.sessionId === sessionId),
    [tasks, sessionId],
  );
  const running = summary?.running === true;
  const background = summary?.background ?? 0;
  // 任务表没取到时也可用：头部的「后台 N」点了要落到标签上，取数的错误与重试在标签里
  const tabs = useSessionTabs(sessionId, {
    phone,
    plan,
    usage,
    background: (summary?.childCount ?? 0) > 0 || own.length > 0 || background > 0 || backgroundError !== undefined,
    settings: features.settings,
    changes: features.changes,
  });
  /** 打开着日志的后台任务 */
  const [log, setLog] = useState<string>();
  const turnId = live.items.findLast(item => item.kind === 'turn' && item.outcome === undefined)?.turnId;

  const reportFailure = useCallback(
    (action: TextRef, err: Error) =>
      toast({ kind: 'danger', text: tr('actionFailed', { action, error: err.message }), source: sessions }),
    [toast, sessions],
  );
  const canStop = running && turnId !== undefined;
  const stop = useCallback(() => {
    client.request('turn/abort', { sessionId, turnId }).catch((err: Error) => {
      // 这一轮已经结束了
      if (err instanceof RequestError && err.reason === 'expected-turn-mismatch') return;
      reportFailure(t('stop'), err);
    });
  }, [client, sessionId, turnId, reportFailure]);

  // 抽屉打开时，Esc 只关抽屉。
  useEffect(() => {
    if (!canStop || shell.drawer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isPageEscape(event)) return;
      event.preventDefault();
      stop();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [canStop, stop, shell.drawer]);

  // 看着会话时，她的回复不算未读（只有「我的」区有未读）
  const { pathname } = useLocation();
  const logged = phone ? own.find(task => task.id === log) : undefined;
  const unread = live.current && summary?.unread === true && !logged && (!phone || phoneColumn(pathname) === 'main');
  useEffect(() => {
    if (!unread) return;
    const markSeen = () => {
      if (document.visibilityState !== 'visible') return;
      client.request('session/markSeen', { sessionId }).catch((err: Error) => {
        if (err instanceof ConnectionLostError) return;
        reportFailure(t('markSeen'), err);
      });
    };
    markSeen();
    document.addEventListener('visibilitychange', markSeen);
    return () => document.removeEventListener('visibilitychange', markSeen);
  }, [client, sessionId, unread, summary?.lastReplyAt, live.snapshotId, reportFailure]);

  if (live.removed) return <Navigate to={paths.home} replace />;

  // 手机上用量从底部弹出；别的宽度上是面板的「用量」标签，关着时先打开
  const openUsage = () => {
    if (phone) navigate(paths.session(sessionId, 'usage'));
    else tabs.show({ host: 'usage' });
    shell.reveal('right');
  };
  const closeUsage = () => goBack(paths.session(sessionId));
  // 「后台」标签：关着时先打开
  const openBackground = () => {
    tabs.show({ host: 'background' });
    shell.reveal('right');
  };
  const openLog = (taskId: string) => {
    setLog(taskId);
    if (!phone) openBackground();
  };
  const parent = summary?.ancestors?.at(-1);
  const compress = () =>
    client.request('session/compress', { sessionId }).catch((err: Error) => reportFailure(t('compaction'), err));

  // 按时间线排，只画这条连接收到的审批。工具行带上结算或审批从连接与快照撤下，任一边先到都收卡。工具行还在没翻出的更早历史里的
  // （快照从一轮中间切开时）排在最前，行的推送先存着的按存着的那一份收卡
  const cards = [];
  if (live.current && (approvals.size || live.approvals.size)) {
    const rows = new Set(live.items.map(item => item.itemId));
    for (const approval of new Map([...live.approvals, ...approvals]).values()) {
      if (approval.sessionId !== sessionId || approval.callId === undefined || rows.has(approval.callId)) continue;
      const row = live.replacements.get(approval.callId);
      if (row && !(row.kind === 'tool-call' && awaitingApproval(row) && row.approvalId === approval.id)) continue;
      cards.push(approval);
    }
    for (const item of live.items) {
      if (item.kind !== 'tool-call' || !awaitingApproval(item)) continue;
      const approval = approvals.get(item.approvalId) ?? live.approvals.get(item.approvalId);
      if (approval) cards.push(approval);
    }
  }
  // 发出时带上正显示的卡里最上面的一张：打字回的「同意」应答的是它（会话服务只在只有文字、是应答词时认）
  const [showing] = cards;
  const send = async (content: string, attachments: OutgoingAttachment[]) => {
    const answering = showing && { approvalId: showing.id, contentHash: showing.contentHash };
    await client.request('turn/send', { sessionId, content, attachments, answering });
  };

  const foldLabel = fold.all ? tr('collapseAll') : tr('expandAll');
  const toggleFold = () => fold.setAll(!fold.all);
  // 手机的顶栏右边只放用量与「更多」，全部展开与会话面板收进「更多」
  const firstTab = tabs.bar[0] ?? tabs.add[0];
  const menu = summary && [
    ...(phone
      ? [
          ...(background > 0 ? [{ label: backgroundLabel(background), onSelect: openBackground }] : []),
          { label: foldLabel, onSelect: toggleFold },
          // 标签都关了时停在面板上，从「+」打开
          ...(firstTab ? [{ label: tr('sessionPanel'), onSelect: () => navigate(tabs.pathOf(firstTab.ref)) }] : []),
        ]
      : []),
    { label: tr('rename'), onSelect: () => actions.rename(summary) },
    summary.archived
      ? { label: tr('restore'), onSelect: () => actions.unarchive([summary]) }
      : { label: tr('archive'), onSelect: () => actions.archive([summary]) },
    ...(features.compress ? [{ label: tr('compactConversation'), onSelect: () => void compress() }] : []),
    { label: tr('delete'), danger: true, onSelect: () => actions.remove([summary]) },
  ];

  return (
    <>
      <Main wallpaper>
        <Panel
          title={summary && <SessionTitle summary={summary} />}
          // 子会话的标题前已写着各级父会话，不另写场所
          meta={summary && !summary.parentId && <Where summary={summary} />}
          back={parent ? paths.session(parent.id) : paths.home}
          anchor="end"
          banner={summary?.kind === 'room' && tr('ownerInRoom', { room: summary.title })}
          actions={
            <>
              {running && <LoaderCircle className="spin" role="img" aria-label={tr('turnRunning')} />}
              {background > 0 && !phone && (
                <button type="button" className="header-meter" title={tr('openBackgroundTab')} onClick={openBackground}>
                  <BackgroundStatus count={background} />
                </button>
              )}
              {usage && <UsageMeter usage={usage} onOpen={openUsage} />}
              {!phone && (
                <>
                  <IconButton
                    icon={fold.all ? ChevronsDownUp : ChevronsUpDown}
                    label={foldLabel}
                    onClick={toggleFold}
                  />
                  <PanelToggle />
                </>
              )}
              {menu && <Menu label={tr('more')} items={menu} dot={phone && background > 0} />}
            </>
          }
          footer={
            <>
              {cards.length > 0 && (
                <SessionGate quiet>
                  {cards.map(approval => (
                    <ApprovalCard key={approval.id} approval={approval} />
                  ))}
                </SessionGate>
              )}
              <Queued queue={live.queue} />
              <Composer
                sessionId={sessionId}
                send={live.snapshotId ? send : undefined}
                onStop={canStop ? stop : undefined}
                switches={
                  settings.rows && (
                    <ComposerSettings
                      rows={settings.rows}
                      update={settings.update}
                      at={{ summary, platform: settings.platform }}
                      settingsPath={paths.session(sessionId, 'settings')}
                      openSettings={() => {
                        tabs.show({ host: 'settings' });
                        shell.reveal('right');
                      }}
                    />
                  )
                }
              />
            </>
          }
        >
          <SessionGate>
            {live.error ? (
              <FetchError what={tr('session')} error={live.error} retry={live.retry} source={sessions} />
            ) : (
              summary && (
                <Timeline
                  snapshotId={live.snapshotId}
                  sessionId={sessionId}
                  room={summary.kind === 'room'}
                  personal={summary.kind === 'owner'}
                  items={live.items}
                  streaming={live.streaming}
                  running={running}
                  interrupted={summary.interrupted}
                  reason={summary.reason}
                  fold={fold}
                  before={live.before}
                  loadEarlier={live.loadEarlier}
                  rewind={live.rewind}
                  restore={prompt => restoreDraft(sessionId, prompt)}
                  openLog={openLog}
                />
              )
            )}
          </SessionGate>
        </Panel>
      </Main>
      <SessionPanel
        sessionId={sessionId}
        tabs={tabs}
        tab={tab}
        panel={panel}
        summary={summary}
        rewind={live.rewind}
        plan={plan}
        usage={usage}
        settings={settings}
        tasks={own}
        log={log}
        onLog={setLog}
      />
      {phone && tab === 'usage' && usage && (
        <Dialog
          open
          title={tr('contextUsage')}
          onClose={closeUsage}
          footer={<Button onClick={closeUsage}>{tr('close')}</Button>}
        >
          <UsageTable usage={usage} session={summary} />
        </Dialog>
      )}
      {logged && (
        <Dialog
          open
          size="full"
          title={taskName(logged)}
          onClose={() => setLog(undefined)}
          footer={<Button onClick={() => setLog(undefined)}>{tr('close')}</Button>}
        >
          <TaskLog task={logged} />
        </Dialog>
      )}
    </>
  );
}
