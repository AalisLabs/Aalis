import type { HostPanelTab, PageRef } from '@aalis/api-webui';
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, LoaderCircle, PanelRight } from 'lucide-react';
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import { useBack } from '../back';
import { TaskLog, taskName } from '../background/Background';
import { useBackground } from '../background/tasks';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { FetchError } from '../components/FetchError';
import { IconButton } from '../components/IconButton';
import { Menu } from '../components/Menu';
import { Panel } from '../components/Panel';
import { useToast } from '../components/Toast';
import { useConnection, useFeatures, useSessionClient } from '../connection';
import { AttentionSummary } from '../health/AttentionList';
import { GetStarted } from '../health/GetStarted';
import { composing, shortcutLabel } from '../keys';
import { tr } from '../language';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import { RequestError, type SessionSummary, unlessLost } from '../protocol/session-client';
import { paths, useSessionAddress } from '../routes';
import { useSessionActions } from '../sessions/actions';
import { useMine } from '../sessions/mine';
import { BackgroundStatus, backgroundLabel } from '../sessions/status';
import { placeText, workspaceHints, workspaceLabel } from '../sessions/workspaces';
import { typeText, useLayers } from '../settings/layers';
import { useSettingRows } from '../settings/setting-rows';
import { SessionGate } from '../shell/SessionGate';
import { Main, usePhone, useShell } from '../shell/Shell';
import { t } from '../texts';
import { Composer, type ComposerHandle, ComposerSettings, type OutgoingAttachment, Queued } from './Composer';
import { clearSent, NEW_SESSION } from './drafts';
import { useLiveSession } from './live-session';
import { useSessionTabs } from './panel-tabs';
import { DirsButton, DirsDialog, dirsLabel, useDirsOps } from './SessionDirs';
import { SessionPanel } from './SessionPanel';
import { Timeline, useFold } from './Timeline';
import { UsageMeter, UsageTable } from './Usage';
import './Workbench.css';

// 会话工作台：头部（标题、场所与平台、回合进行中的运行指示、后台工作数、根会话的目录、用量、全部折叠、会话面板、更多）、
// 时间线、排着的消息、输入框与右侧面板。子会话的标题前写各级父会话，可以逐层退回。后台任务的日志桌面上在「后台」标签里，手机上从底部全屏弹出。
// 首页与 /new 是空白的新会话：发出第一条消息时先建会话，再打开它；地址带 workspace（场所键）时建在那个工作区里，它已不在
// 列表里时按默认工作区建。桌面的首页上方是「开始使用」（没有能对话的模型时）与「需要处理」的摘要（手机上它们在第一层）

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
  const client = useSessionClient();
  const navigate = useNavigate();
  const phone = usePhone();
  // 建好了、消息没发出去时，再发用同一个会话，不另建；换了工作区的另建，各记各的（同一页里换着查询串来回，回到先前
  // 那个工作区再发，用的是那时在它里面建好的）。是不是同一处：这一次要的与建它时要的一样（都不带，或带同一个键），或
  // 这一次要建在的工作区（不带即默认工作区的键）就是服务端回的、它实际落在的那个。后一半认的是「不带」与「带着默认
  // 工作区的键」同一处：先在不带工作区的页面建、再到带着默认工作区的键的页面发，列表还没到时也认得出；反过来
  // 要等列表到了、知道默认工作区的键才认得出
  const created = useRef<Array<{ asked?: string; place?: string; id: string }>>([]);
  const send = async (content: string, attachments: OutgoingAttachment[]) => {
    let made = created.current.find(each => each.asked === target || each.place === (target ?? home));
    if (!made) {
      const { session } = await client.request('session/create', target === undefined ? {} : { workspace: target });
      made = { asked: target, place: session.place?.key, id: session.id };
      created.current.push(made);
    }
    await client.request('turn/send', { sessionId: made.id, content, attachments });
    clearSent(NEW_SESSION, content);
    navigate(paths.session(made.id));
  };
  return (
    <Main>
      <Panel title={title} back={paths.home} footer={<Composer sessionId={NEW_SESSION} send={send} />}>
        {!phone && <GetStarted />}
        {!phone && <AttentionSummary />}
        <SessionGate>{null}</SessionGate>
      </Panel>
    </Main>
  );
});

export function SessionRoute() {
  const { sessionId, tab, panel } = useSessionAddress() as { sessionId: string; tab?: HostPanelTab; panel?: PageRef };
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
 * 根会话头部的副信息：场所是窗口的写「类型 · 平台」（类型的写法同设置的层列表，见 typeText），其余写场所的叫法（见 placeText：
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
  return [head, summary.platform].filter(Boolean).join(' · ');
}

function SessionView({ sessionId, tab, panel }: { sessionId: string; tab?: HostPanelTab; panel?: PageRef }) {
  const client = useSessionClient();
  const { approvals } = useConnection();
  const features = useFeatures();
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
  const composer = useRef<ComposerHandle>(null);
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
    plan,
    usage,
    background: (summary?.childCount ?? 0) > 0 || own.length > 0 || background > 0 || backgroundError !== undefined,
    settings: features.settings,
  });
  /** 打开着日志的后台任务 */
  const [log, setLog] = useState<string>();
  const [dirsOpen, setDirsOpen] = useState(false);
  const dirsOps = useDirsOps(sessionId, dirsOpen && summary?.dirs !== undefined, dirsOpen);
  const dirsEntry = useRef<HTMLButtonElement>(null);
  // 关掉「目录」对话框时浏览器把焦点还给它打开那一刻有焦点的元素。框随摘要不带目录没了又出现时，再出现的那个不是从
  // 入口打开的：那一刻焦点在页面上的，关掉后也落在页面上，入口还在就放回它上面（那一刻人已经点进了别处的，浏览器
  // 还给别处，不动）。入口在桌面上是头部的目录按钮，手机上是「更多」
  useLayoutEffect(() => {
    if (!dirsOpen) return;
    return () => {
      if (document.activeElement === document.body) dirsEntry.current?.focus();
    };
  }, [dirsOpen]);
  const turnId = live.items.findLast(item => item.kind === 'turn' && item.outcome === undefined)?.turnId;

  const stop = useCallback(() => {
    client.request('turn/abort', { sessionId, ...(turnId === undefined ? {} : { turnId }) }).catch((err: Error) => {
      // 这一轮已经结束了
      if (err instanceof RequestError && err.reason === 'expected-turn-mismatch') return;
      toast({ kind: 'danger', text: tr('actionFailed', { action: t('stop'), error: err.message }), source: sessions });
    });
  }, [client, sessionId, turnId, toast, sessions]);

  // Esc 停止正在跑的一轮；弹层先拦下自己的 Esc：菜单、抽屉自己取消这次按键；模态对话框开着时这次 Esc 归它，不论焦点在哪
  // （焦点可以落在页面上：框里按下的按钮随即不可用、有焦点的元素被移走、人点了框里不能聚焦的文字，这时按键的目标是 body）。
  // 按住不放的自动重复不算：第一下关掉了弹层，后面的几下落在页面上，不是来停这一轮的
  useEffect(() => {
    if (!running) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented || composing(event)) return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      stop();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [running, stop]);

  // 看着会话时，她的回复不算未读（只有「我的」区有未读）
  const unread = summary?.unread === true;
  useEffect(() => {
    if (!unread) return;
    const markSeen = () => {
      if (document.visibilityState === 'visible') client.request('session/markSeen', { sessionId }).catch(unlessLost);
    };
    markSeen();
    document.addEventListener('visibilitychange', markSeen);
    return () => document.removeEventListener('visibilitychange', markSeen);
  }, [client, sessionId, unread]);

  if (live.removed) return <Navigate to={paths.home} replace />;

  const send = async (content: string, attachments: OutgoingAttachment[]) => {
    await client.request('turn/send', { sessionId, content, attachments });
    clearSent(sessionId, content);
  };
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
  const logged = phone ? own.find(task => task.id === log) : undefined;
  const parent = summary?.ancestors?.at(-1);
  const compress = () =>
    client.request('session/compress', { sessionId }).catch((err: Error) =>
      toast({
        kind: 'danger',
        text: tr('actionFailed', { action: t('compaction'), error: err.message }),
        source: sessions,
      }),
    );

  const foldLabel = fold.all ? tr('collapseAll') : tr('expandAll');
  const toggleFold = () => fold.setAll(!fold.all);
  const dirs = summary?.dirs;
  const openDirs = () => setDirsOpen(true);
  // 手机的顶栏右边只放用量与「更多」，目录、全部展开与会话面板收进「更多」
  const menu = summary && [
    ...(phone
      ? [
          ...(dirs ? [{ id: 'dirs', label: dirsLabel(dirs), onSelect: openDirs }] : []),
          ...(background > 0 ? [{ label: backgroundLabel(background), onSelect: openBackground }] : []),
          { label: foldLabel, onSelect: toggleFold },
          // 标签都关了时停在面板上，从「+」打开
          { label: tr('sessionPanel'), onSelect: () => navigate(tabs.pathOf((tabs.bar[0] ?? tabs.add[0]).ref)) },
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
      <Main>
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
              {dirs && !phone && <DirsButton dirs={dirs} onOpen={openDirs} ref={dirsEntry} />}
              {usage && <UsageMeter usage={usage} onOpen={openUsage} />}
              {!phone && (
                <>
                  <IconButton
                    icon={fold.all ? ChevronsDownUp : ChevronsUpDown}
                    label={foldLabel}
                    onClick={toggleFold}
                  />
                  <IconButton
                    icon={PanelRight}
                    label={tr('sessionPanel')}
                    shortcut={shortcutLabel('toggleRight')}
                    onClick={() => shell.toggle('right')}
                  />
                </>
              )}
              {menu && (
                <Menu
                  label={tr('more')}
                  items={menu}
                  dot={phone && background > 0}
                  ref={phone ? dirsEntry : undefined}
                />
              )}
            </>
          }
          footer={
            <>
              <Queued queue={live.queue} />
              <Composer
                ref={composer}
                sessionId={sessionId}
                send={send}
                onStop={running ? stop : undefined}
                switches={
                  settings.rows && (
                    <ComposerSettings
                      rows={settings.rows}
                      update={settings.update}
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
                  sessionId={sessionId}
                  room={summary.kind === 'room'}
                  items={live.items}
                  streaming={live.streaming}
                  approvalOf={id => approvals.get(id) ?? live.approvals.get(id)}
                  running={running}
                  fold={fold}
                  before={live.before}
                  loadEarlier={live.loadEarlier}
                  restore={prompt => composer.current?.restore(prompt)}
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
        plan={plan}
        usage={usage}
        settings={settings}
        tasks={own}
        log={log}
        onLog={setLog}
      />
      {dirsOpen && dirs && <DirsDialog dirs={dirs} ops={dirsOps} onClose={() => setDirsOpen(false)} />}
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
