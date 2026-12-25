import { sanitizeForCard } from '@aalis/api-approval';
import { BACKGROUND_TASK_NOTICE, type BackgroundTaskNoticeFacts } from '@aalis/api-tools';
import { Info, LoaderCircle, RotateCcw } from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { ENDING_TONES, endingText, useElapsed } from '../background/Background';
import { useBackground } from '../background/tasks';
import { Button } from '../components/Button';
import { Disclosure } from '../components/Disclosure';
import { Menu } from '../components/Menu';
import { StatusText } from '../components/StatusText';
import { useToast } from '../components/Toast';
import { appDisplayName, useFeatures } from '../connection';
import { clockTime, compactNumber, duration, speakerName } from '../format';
import { text, tr } from '../language';
import { Markdown } from '../markdown/Markdown';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import { SessionsFetchError } from '../shell/SessionGate';
import { t } from '../texts';
import { Attachments } from './Attachments';
import { awaitingApproval, groupSummary, hidden, rowsOf, unfinished } from './fold';
import type { Item, RewindItem, TimelineItem } from './live-session';
import { RewindDialog, type RewindTarget, useRewindUndo } from './Rewind';
import { rawJsonOpen } from './raw-json';
import { useSessionAction } from './session-action';
import { TOOL_ICONS, ToolCall } from './ToolCall';
import './Timeline.css';

// 时间线：条目按回合成段，同一回合的条目挨在一起（被别的消息隔开时一轮分成几段），回合的结局（停止、被打断、出错、没有回复）写在
// 这一轮最后一段的末尾，停止、被打断、出错的后面写模型与这一轮的 token，最近一轮被打断、没在跑时在它下面写原因与「继续」，回滚在段的
// 右上角（只给有检查点的回合，菜单按它能回滚什么出项）。没有输入的一轮（如空闲开话题）在第一段开头写来源。相隔超过 10 分钟的两段之间
// 插一行时间；房间是多人对话，逐条写说话人与时间。
// 回合进行时按批次收起工具调用，末尾一批、有失败或待审批等需要直接查看的批次保持展开。查找工具的调用不占行，失败与待审批的除外。
// 回合结束后按连续的思考与调用收起处理过程，跨批次保留查找与失败记录。正文、待审批和仍需直接展示的后台任务隔开处理过程。
// 没有回复、最后一段只有输入（与会话里的一步）的一轮在输入下面只写一行「没有回复」，中间只隔着不在回合里的提问与步骤的几轮合成
// 一行「N 轮没有回复」写在最后一轮，被并掉的几轮照常显示输入，房间不刷屏靠合并。
// 后台任务的结束通知按它带的事实画成一行状态，写给模型的那句话不显示；指令的回复是一张卡，只认段落与列表，其余通知是一行。
// 撤回通知指回了被撤回的那一条（target）时末尾有「查看原消息」，被它指着的消息在时间旁边写「已撤回」；补存档补回的提问写「后补」。
// 提问随附的转发按事实画成默认收起的块，没有事实的写一行

/** 指令回复的通知种类：api-session-protocol 的 COMMAND_REPLY_TOPIC */
const COMMAND_REPLY = 'command-reply';
const TIME_GAP_MS = 10 * 60_000;
const OUTCOMES = { aborted: t('stopped'), interrupted: t('turnInterrupted'), error: t('turnError') };

/** 一段：一个回合挨在一起的条目（turnId 相同），或一条不在回合里的条目 */
interface Block {
  key: string;
  turnId?: string;
  /** 这一轮的回合条目（推在哪一段都一样）：带来源，收尾时带结局；历史里没有回合记录的没有 */
  turn?: Item<'turn'>;
  /** 是这一轮的最后一段：结局写在它的末尾 */
  ending: boolean;
  /** 这一轮没有回复、只有输入与会话里的一步（按整轮判，各段相同）：没有可回滚的 */
  idle: boolean;
  /** 这一轮没有输入时，第一段开头写的来源 */
  source?: string;
  items: Exclude<TimelineItem, Item<'turn'>>[];
}

/** 进了一轮的输入：提问与通知带进入方式 */
const isInput = (item: TimelineItem) =>
  (item.kind === 'user-message' || item.kind === 'notice') && item.entry !== undefined;

/** 会话里的一步 */
const isStep = (item: TimelineItem) => item.kind === 'notice' && item.step !== undefined;

/** 不是她这一轮的产出：进了这一轮的输入与会话里的一步 */
const notOutput = (item: TimelineItem) => isInput(item) || isStep(item);

/** 开了一轮的输入 */
const opens = (item: TimelineItem) => 'entry' in item && item.entry === 'opened';

/**
 * 同一 turnId 相邻的条目成一段。回合条目不占段：它排在这一轮的回合记录处（实时、快照与历史同一个位置，写下回合记录之前在这一轮的
 * 最下面），与这一轮的条目之间夹着别的消息时它单独那一段不要；这一轮没有别的条目时它自成一段
 */
function toBlocks(items: readonly TimelineItem[]): Block[] {
  const runs: Array<Pick<Block, 'key' | 'turnId' | 'items'>> = [];
  const turns = new Map<string, Item<'turn'>>();
  const withInputs = new Set<string | undefined>();
  const busy = new Set<string | undefined>();
  for (const item of items) {
    if (item.kind === 'turn') turns.set(item.turnId, item);
    else if (isInput(item)) withInputs.add(item.turnId);
    else if (!isStep(item)) busy.add(item.turnId);
    const last = runs.at(-1);
    const run =
      item.turnId !== undefined && last?.turnId === item.turnId
        ? last
        : { key: item.itemId, turnId: item.turnId, items: [] };
    if (run !== last) runs.push(run);
    if (item.kind !== 'turn') run.items.push(item);
  }
  // 这一轮从开轮的输入开始：它们记进聊天记录之前，这一轮可能已经有识别附件那一步，房间里这期间还可能夹进别人的话。排在开轮输入
  // 那一段之前、只有这一轮的步骤的段并进那一段，开轮的输入排在段的最前面。从后往前并，几段步骤照原来的先后排在一起
  const openings = new Map<string, TimelineItem[]>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const { turnId, items } = runs[i];
    if (turnId === undefined || !items.length) continue;
    if (items.every(isStep)) openings.get(turnId)?.unshift(...items.splice(0));
    else if (items.some(opens)) openings.set(turnId, items);
  }
  for (const run of runs) run.items.sort((a, b) => Number(opens(b)) - Number(opens(a)));
  const filled = new Set(runs.flatMap(run => (run.items.length > 0 ? [run.turnId] : [])));
  const kept = runs.filter(run => run.items.length > 0 || !filled.has(run.turnId));
  const lastOf = new Map(kept.map((run, index) => [run.turnId, index]));
  const opened = new Set<string>();
  return kept.map((run, index) => {
    if (run.turnId === undefined) return { ...run, ending: false, idle: false };
    const turn = turns.get(run.turnId);
    const first = !opened.has(run.turnId);
    opened.add(run.turnId);
    return {
      ...run,
      turn,
      ending: lastOf.get(run.turnId) === index,
      idle: turn?.outcome === 'silent' && !busy.has(run.turnId),
      source: first && !withInputs.has(run.turnId) ? turn?.source : undefined,
    };
  });
}

// 保留下来的段没有条目时必有回合记录。
const timeAt = (block: Block, index: 0 | -1) => (block.items.at(index) ?? block.turn!).at;

/** 这一段末尾写的结局：只写在这一轮的最后一段 */
const outcomeOf = (block: Block) => (block.ending ? block.turn?.outcome : undefined);
/** 没有回复、这一段只有输入与会话里的一步的一轮 */
const quiet = (block: Block) => outcomeOf(block) === 'silent' && block.items.every(notOutput);
/** 只有不在回合里的提问与步骤的一段 */
const asking = (block: Block) =>
  block.turnId === undefined && block.items.every(item => item.kind === 'user-message' || isStep(item));

/**
 * 每段写几轮没有回复：没有回复的一轮写 1；只有输入（与会话里的一步）的几轮中间只隔着不在回合里的提问与步骤时并到最后一轮，前面的
 * 写 0（不写结局，输入照常显示）。不是没有回复的段为 undefined
 */
function silentCounts(blocks: readonly Block[]): Array<number | undefined> {
  const counts: Array<number | undefined> = blocks.map(block => (outcomeOf(block) === 'silent' ? 1 : undefined));
  let previous: number | undefined;
  blocks.forEach((block, index) => {
    if (quiet(block)) {
      if (previous !== undefined) {
        counts[index] = (counts[previous] as number) + 1;
        counts[previous] = 0;
      }
      previous = index;
    } else if (!asking(block)) previous = undefined;
  });
  return counts;
}

/** 段尾写的结局：停止、被打断、出错，或没有回复（合并了几轮的写轮数，被并掉的不写） */
function outcomeLine(block: Block, silent: number | undefined): string | undefined {
  const outcome = outcomeOf(block);
  if (outcome === 'aborted' || outcome === 'interrupted' || outcome === 'error') return text(OUTCOMES[outcome]);
  if (!silent) return undefined;
  return silent > 1 ? tr('silentTurns', { count: silent }) : tr('noReply');
}

/** 工具卡、思考、提问随附的转发与附件描述的折叠：默认收起，「全部展开」「全部折叠」改默认并清掉逐张的设置 */
export function useFold() {
  const [all, setAll] = useState(false);
  const [single, setSingle] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  return {
    all,
    isOpen: (itemId: string) => single.get(itemId) ?? all,
    toggle: (itemId: string) => setSingle(map => new Map(map).set(itemId, !(map.get(itemId) ?? all))),
    setAll: (open: boolean) => {
      setAll(open);
      setSingle(new Map());
    },
  };
}

type Fold = ReturnType<typeof useFold>;

interface TimelineProps {
  snapshotId: number;
  sessionId: string;
  /** 房间：逐条写说话人与时间 */
  room: boolean;
  personal: boolean;
  items: readonly TimelineItem[];
  streaming: ReadonlySet<string>;
  running: boolean;
  /** 最近一轮被打断、没在跑（会话摘要的 interrupted） */
  interrupted: boolean;
  /** 最近一轮出错或被打断的原因（会话摘要的 reason） */
  reason?: string;
  fold: Fold;
  before?: string;
  loadEarlier(): Promise<void>;
  /** 这个会话能回滚的回合：只有列出的回合出回滚入口 */
  rewind?: RewindItem;
  /** 删了对话的回滚之后，把那一轮 owner 发的文字放回输入框 */
  restore(prompt: string): void;
  /** 打开一个后台任务的日志 */
  openLog(taskId: string): void;
}

type TurnState = Pick<TimelineProps, 'personal' | 'interrupted' | 'reason'>;
interface EntriesProps extends Omit<TimelineProps, 'items' | 'restore' | 'rewind' | keyof TurnState> {
  /** 被撤回的消息：已加载的撤回通知的 target */
  recalled: ReadonlySet<string>;
}

export function Timeline({ items, restore, rewind, ...props }: TimelineProps) {
  const { before, loadEarlier } = props;
  const blocks = useMemo(() => {
    const all = toBlocks(items);
    const counts = silentCounts(all);
    return all.flatMap((block, index) => {
      const outcomeText = outcomeLine(block, counts[index]);
      const visible = block.items.some(item => block.turn?.outcome !== undefined || !hidden(item));
      return visible || block.source !== undefined || outcomeText !== undefined ? [{ block, outcomeText }] : [];
    });
  }, [items]);
  // 时间线从最新往前连续加载：一条消息出现时，比它晚的撤回通知都已加载
  const recalled = useMemo(
    () => new Set(items.flatMap(item => (item.kind === 'notice' && item.target !== undefined ? [item.target] : []))),
    [items],
  );
  const lastTurn = useMemo(() => items.findLast(item => item.kind === 'turn'), [items]);
  const latest = lastTurn?.turnId;
  const [rewinding, setRewinding] = useState<RewindTarget>();
  const checkpoints = useMemo(() => new Map(rewind?.turns.map(turn => [turn.turnId, turn])), [rewind]);
  const undo = useRewindUndo(props.sessionId);
  return (
    <section className="timeline" aria-label={tr('conversation')}>
      {before !== undefined && <Earlier key={props.snapshotId} load={loadEarlier} />}
      {blocks.map(({ block, outcomeText }, index) => {
        const previous = blocks[index - 1]?.block;
        const start = timeAt(block, 0);
        const gap = !previous || start - timeAt(previous, -1) > TIME_GAP_MS;
        return (
          <Fragment key={block.key}>
            {gap && (
              <p className="timeline-time">
                <time dateTime={new Date(start).toISOString()}>{clockTime(start)}</time>
              </p>
            )}
            <TurnBlock
              {...props}
              recalled={recalled}
              block={block}
              last={index === blocks.length - 1}
              latestTurn={latest}
              outcomeText={outcomeText}
              checkpoint={block.turnId === undefined ? undefined : checkpoints.get(block.turnId)}
              onUndo={() => void undo(block.turnId as string)}
              onRewind={scope =>
                setRewinding({
                  turnId: block.turnId as string,
                  scope,
                  range: props.personal,
                })
              }
            />
          </Fragment>
        );
      })}
      {props.running && <Processing since={lastTurn?.outcome === undefined ? lastTurn?.at : undefined} />}
      <RewindDialog
        sessionId={props.sessionId}
        target={rewinding}
        items={items}
        restore={restore}
        onClose={() => setRewinding(undefined)}
      />
    </section>
  );
}

/**
 * 回合在跑时时间线最后一行：「正在处理」与这一轮开始以来的用时（与思考同一个写法），不论她在想、在调工具还是在输出。还没收到这一轮的
 * 回合条目时不知道从哪一刻算，只写「正在处理」
 */
function Processing({ since }: { since: number | undefined }) {
  const elapsed = useElapsed(since);
  return (
    <div className="notice">
      <LoaderCircle aria-hidden className="spin" />
      <p>{elapsed === undefined ? tr('processing') : tr('processingFor', { duration: elapsed })}</p>
    </div>
  );
}

function Earlier({ load }: { load(): Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error>();
  const run = () => {
    setBusy(true);
    setError(undefined);
    load()
      .catch((err: Error) => setError(err))
      .finally(() => setBusy(false));
  };
  return (
    <div className="timeline-earlier">
      <Button variant="text" busy={busy} onClick={run}>
        {tr('earlierMessages')}
      </Button>
      {error && <SessionsFetchError what={tr('earlierMessages')} error={error} retry={run} />}
    </div>
  );
}

interface TurnBlockProps extends EntriesProps, TurnState {
  block: Block;
  last: boolean;
  /** 时间线里最近一轮的回合 id */
  latestTurn?: string;
  outcomeText?: string;
  /** 这一轮的检查点能回滚什么；没有检查点的没有 */
  checkpoint?: RewindItem['turns'][number];
  onRewind(scope: RewindTarget['scope']): void;
  /** 撤销这一轮上一次文件回滚 */
  onUndo(): void;
}

function TurnBlock({
  block,
  last,
  latestTurn,
  outcomeText,
  checkpoint,
  onRewind,
  onUndo,
  personal: range,
  interrupted,
  reason,
  ...props
}: TurnBlockProps) {
  const features = useFeatures();
  const { tasks } = useBackground();
  const settled = block.turn === undefined || block.turn.outcome !== undefined;
  // 回滚要聊天记录里有这一轮的东西：回合记录，或者不是步骤的条目（步骤不进聊天记录）
  const recorded = block.turn !== undefined || block.items.some(item => !isStep(item));
  // 改过文件、没回滚过的能回滚文件，回滚过、没撤销的能撤销，有对话的能删对话
  const files = checkpoint?.files === true && !checkpoint.undo;
  const canRewindFiles = files || (range && checkpoint?.chat);
  const choices = [
    ...(canRewindFiles ? [{ label: tr(range ? 'rangeCode' : 'rewindCode'), onSelect: () => onRewind('code') }] : []),
    ...(checkpoint?.undo ? [{ label: tr('rewindUndo'), onSelect: onUndo }] : []),
    ...(checkpoint?.chat
      ? [{ label: tr(range ? 'rangeChat' : 'rewindChat'), danger: true, onSelect: () => onRewind('chat') }]
      : []),
    ...(canRewindFiles && checkpoint.chat
      ? [
          {
            label: tr(range ? 'rangeBoth' : 'rewindCodeAndChat'),
            danger: true,
            onSelect: () => onRewind('code-and-chat'),
          },
        ]
      : []),
  ];
  const rewindable = features.rewind && choices.length > 0 && recorded && settled && !props.running && !block.idle;
  const outcome = outcomeOf(block);
  // 没有回复的几轮会合成一行，不写用量
  const spent =
    outcome === 'silent'
      ? []
      : [...modelMeta(block.turn?.model), ...(block.turn?.unfinishedRequest ? [tr('unfinishedRequest')] : [])];
  // 最近一轮被打断、没在跑：结局下面写原因与「继续」
  const resumable = interrupted && outcome === 'interrupted' && block.turnId === latestTurn && features.send;
  return (
    <div className="turn">
      {block.source !== undefined && <p className="message-meta">{tr('messageFrom', { source: block.source })}</p>}
      <TurnEntries
        {...props}
        last={last}
        entries={block.items}
        finished={block.turn?.outcome !== undefined}
        live={!settled && block.ending}
        taskVisible={id => tasks === undefined || ['running', 'failed'].includes(tasks.get(id)?.status ?? '')}
      />
      {outcomeText && (
        <p className="turn-ending">
          <span className="turn-outcome" data-outcome={outcome}>
            {outcomeText}
          </span>
          {spent.map(text => (
            <span key={text}>{text}</span>
          ))}
        </p>
      )}
      {resumable && (
        <div className="turn-resume">
          {reason && <p className="turn-outcome">{reason}</p>}
          <ContinueButton sessionId={props.sessionId} method="turn/resume" />
        </div>
      )}
      {rewindable && (
        <div className="turn-rewind">
          <Menu label={tr(range ? 'rangeTitle' : 'rewindTurn')} icon={RotateCcw} items={choices} />
        </div>
      )}
    </div>
  );
}

interface EntryProps extends EntriesProps {
  item: Exclude<TimelineItem, Item<'turn'>>;
  last?: boolean;
}

type ProcessEntry = Item<'reasoning'> | Item<'tool-call'>;

const processEntries = (items: readonly ProcessEntry[], props: EntriesProps) => (
  <div className="tool-group-items">
    {items.map(item => (
      <Entry key={item.itemId} item={item} {...props} />
    ))}
  </div>
);

function TurnEntries({
  entries,
  finished,
  live,
  taskVisible,
  last,
  ...props
}: EntriesProps & {
  entries: Block['items'];
  finished: boolean;
  live: boolean;
  last: boolean;
  taskVisible(id: string): boolean;
}) {
  const rows = (items: Block['items']) =>
    rowsOf(items, live, taskVisible).map(row =>
      'group' in row ? (
        <CallGroup key={row.group[0].itemId} group={row.group} {...props} />
      ) : (
        <Entry key={row.item.itemId} item={row.item} last={last} {...props} />
      ),
    );
  if (!finished) return rows(entries);

  const parts: React.ReactNode[] = [];
  let run: ProcessEntry[] = [];
  const flush = () => {
    if (!run.length) return;
    const batch = run[0].kind === 'tool-call' ? run[0].batch : undefined;
    const showRows =
      run.length === 1
        ? !hidden(run[0])
        : batch !== undefined &&
          run.some(item => item.kind === 'tool-call' && item.taskId !== undefined) &&
          run.every(item => item.kind === 'tool-call' && item.batch === batch && !hidden(item));
    if (showRows) {
      parts.push(...rows(run));
    } else {
      const key = `process/${run[0].itemId}`;
      const open = props.fold.isOpen(key);
      const thoughts = run.filter(item => item.kind === 'reasoning').length;
      const calls = run.length - thoughts;
      const failures = run.filter(item => item.kind === 'tool-call' && item.status === 'failed').length;
      parts.push(
        <div key={key} className="tool-group">
          <Disclosure expanded={open} onToggle={() => props.fold.toggle(key)}>
            <span>
              {tr('turnProcess', {
                parts: [
                  ...(thoughts > 0 ? [t('processThoughts', { count: thoughts })] : []),
                  ...(calls > 0 ? [t('processCalls', { count: calls })] : []),
                ],
              })}
              {failures > 0 && <span className="process-failures">{tr('processFailures', { count: failures })}</span>}
            </span>
          </Disclosure>
          {open && processEntries(run, props)}
        </div>,
      );
    }
    run = [];
  };
  for (const item of entries) {
    if (
      !props.streaming.has(item.itemId) &&
      (item.kind === 'reasoning' ||
        (item.kind === 'tool-call' &&
          !awaitingApproval(item) &&
          !unfinished(item) &&
          !(item.taskId && taskVisible(item.taskId))))
    ) {
      run.push(item);
    } else {
      flush();
      parts.push(<Entry key={item.itemId} item={item} last={last} {...props} />);
    }
  }
  flush();
  return parts;
}

/** 收成一行的一批工具调用：点开才渲染里面的条目，开合与工具卡一样跟着「全部展开」「全部折叠」 */
function CallGroup({ group, ...props }: EntriesProps & { group: Item<'tool-call'>[] }) {
  const key = `calls/${group[0].itemId}`;
  const open = props.fold.isOpen(key);
  const { kind, summary } = groupSummary(group);
  const Icon = TOOL_ICONS[kind];
  return (
    <div className="tool-group">
      <button type="button" className="tool-line" aria-expanded={open} onClick={() => props.fold.toggle(key)}>
        <Icon aria-hidden />
        <span className="tool-line-text">{summary}</span>
      </button>
      {open && processEntries(group, props)}
    </div>
  );
}

function Entry({ item, last, ...props }: EntryProps) {
  const { sessionId, room, streaming, fold } = props;
  switch (item.kind) {
    case 'user-message':
      return (
        <UserMessage
          item={item}
          room={room}
          recalled={props.recalled.has(item.itemId)}
          sessionId={sessionId}
          fold={fold}
        />
      );
    case 'agent-message':
      return (
        <AgentMessage
          item={item}
          room={room}
          recalled={props.recalled.has(item.itemId)}
          sessionId={sessionId}
          streaming={streaming.has(item.itemId)}
          fold={fold}
        />
      );
    case 'reasoning':
      return (
        <Reasoning
          item={item}
          streaming={streaming.has(item.itemId)}
          open={fold.isOpen(item.itemId)}
          onToggle={() => fold.toggle(item.itemId)}
        />
      );
    case 'tool-call':
      return (
        <ToolCall
          item={item}
          sessionId={sessionId}
          open={fold.isOpen(item.itemId)}
          onToggle={() => fold.toggle(item.itemId)}
          openLog={props.openLog}
        />
      );
    case 'notice': {
      if (item.topic === COMMAND_REPLY && item.step === undefined) {
        return (
          <div className="command-reply" role="note" aria-label={tr('commandReply')}>
            <Markdown text={item.text} plain />
            <Attachments attachments={item.attachments} sessionId={sessionId} itemId={item.itemId} fold={fold} />
          </div>
        );
      }
      const facts = taskNoticeFacts(item);
      if (facts) {
        return <TaskNotice facts={facts} taskId={item.noticeId} openLog={props.openLog} />;
      }
      return (
        <Notice
          key={props.snapshotId}
          item={item}
          sessionId={sessionId}
          fold={fold}
          continuable={item.canContinue === true && last === true && !props.running}
          before={props.before}
          loadEarlier={props.loadEarlier}
        />
      );
    }
  }
}

interface MessageProps {
  room: boolean;
  /** 撤回通知指着它 */
  recalled: boolean;
  sessionId: string;
  fold: Fold;
}

function MessageHead({ item, recalled }: { item: Item<'user-message'> | Item<'agent-message'>; recalled: boolean }) {
  const user = item.kind === 'user-message';
  return (
    <p className="message-head">
      <span className="message-speaker">{user ? speakerName(item.speaker) : appDisplayName()}</span>
      <time>{clockTime(item.at)}</time>
      {user && item.backfilled && <span className="message-mark">{tr('backfilled')}</span>}
      {recalled && <span className="message-mark">{tr('recalled')}</span>}
    </p>
  );
}

function UserMessage({ item, room, recalled, sessionId, fold }: MessageProps & { item: Item<'user-message'> }) {
  return (
    <div
      className="message"
      data-from="user"
      data-room={room || undefined}
      data-item={item.itemId}
      title={clockTime(item.at)}
    >
      {room && <MessageHead item={item} recalled={recalled} />}
      {item.speaker.source && <p className="message-meta">{tr('messageFrom', { source: item.speaker.source })}</p>}
      {item.text && <p className="message-text">{item.text}</p>}
      {item.forwards?.map(({ facts }, i) => {
        const key = `${item.itemId}/forward/${i}`;
        return <Forwarded key={key} facts={facts} open={fold.isOpen(key)} onToggle={() => fold.toggle(key)} />;
      })}
      <Attachments attachments={item.attachments} sessionId={sessionId} itemId={item.itemId} fold={fold} />
    </div>
  );
}

/** 模型与这一轮的 token，没报的不写 */
function modelMeta(info: Item<'turn'>['model']): string[] {
  const { model, promptTokens, cachedPromptTokens, completionTokens } = info ?? {};
  return [
    model,
    promptTokens === undefined
      ? undefined
      : cachedPromptTokens === undefined
        ? tr('tokensIn', { count: compactNumber(promptTokens) })
        : tr('tokensInCached', { count: compactNumber(promptTokens), cached: compactNumber(cachedPromptTokens) }),
    completionTokens === undefined ? undefined : tr('tokensOut', { count: compactNumber(completionTokens) }),
  ].filter((text): text is string => Boolean(text));
}

interface AgentMessageProps extends MessageProps {
  item: Item<'agent-message'>;
  streaming: boolean;
}

function AgentMessage({ item, room, recalled, sessionId, streaming, fold }: AgentMessageProps) {
  const meta = [...modelMeta(item.model), item.undelivered?.reason].filter((text): text is string => Boolean(text));
  return (
    <div
      className="message"
      data-from="agent"
      data-undelivered={item.undelivered ? '' : undefined}
      data-item={item.itemId}
      aria-busy={streaming || undefined}
      title={clockTime(item.at)}
    >
      {room && <MessageHead item={item} recalled={recalled} />}
      {/* 结构化输出的一轮里还没定的话是信封原样，只写「正在生成」，发出时换成正文 */}
      {item.pending ? (
        <StatusText state="running">{tr('generating')}</StatusText>
      ) : (
        item.text && <Markdown text={item.text} streaming={streaming} />
      )}
      {item.raw !== undefined && <RawJson raw={item.raw} />}
      <Attachments attachments={item.attachments} sessionId={sessionId} itemId={item.itemId} fold={fold} />
      {meta.length > 0 && (
        <p className="message-meta">
          {meta.map(text => (
            <span key={text}>{text}</span>
          ))}
        </p>
      )}
    </div>
  );
}

/** 回复的原始 JSON：模型交出的信封，解得开的排好缩进；默认展不展开照设置「外观」里存在本浏览器的 */
function RawJson({ raw }: { raw: string }) {
  const [open, setOpen] = useState(rawJsonOpen);
  return (
    <div className="message-raw">
      <Disclosure expanded={open} onToggle={() => setOpen(!open)}>
        {tr('rawJson')}
      </Disclosure>
      {open && <pre className="message-raw-text">{indented(raw)}</pre>}
    </div>
  );
}

function indented(raw: string): string {
  try {
    JSON.parse(raw);
  } catch {
    return raw;
  }
  // 只排字符串外的空白，保留数值的原始写法、键的顺序与重复的键。
  let indent = '';
  return raw.replace(/"(?:[^"\\]|\\.)*"|\s+|\{\s*\}|\[\s*\]|[{}[\],:]/g, token => {
    if (token.startsWith('"')) return token;
    if (token === ':') return ': ';
    if (token === ',') return `,\n${indent}`;
    if (token === '{' || token === '[') {
      indent += '  ';
      return `${token}\n${indent}`;
    }
    if (token === '}' || token === ']') {
      indent = indent.slice(2);
      return `\n${indent}${token}`;
    }
    return token.replace(/\s/g, '');
  });
}

interface ReasoningProps {
  item: Item<'reasoning'>;
  streaming: boolean;
  open: boolean;
  onToggle(): void;
}

/**
 * 思考：在想时写从开始想起走着的用时，想完写用了多久，没记用时的（旧的历史）只写「思考」；后面写 token，服务商报了思考用的 token 的
 * 写它，没报的（在想时还没报）写按收到的字数估的。服务商不给思考文字的没有可展开的内容，只写一行，没报 token 的不写
 */
function Reasoning({ item, streaming, open, onToggle }: ReasoningProps) {
  const elapsed = useElapsed(streaming ? item.at : undefined);
  const { durationMs, tokens } = item;
  const time =
    elapsed !== undefined
      ? tr('reasoningStreaming', { duration: elapsed })
      : durationMs === undefined
        ? tr('reasoning')
        : tr('reasoningDone', { duration: duration(durationMs) });
  const count =
    tokens !== undefined
      ? tr('reasoningTokens', { tokens: compactNumber(tokens) })
      : item.text
        ? tr('reasoningTokensAbout', { tokens: compactNumber(approxTokens(item.text)) })
        : '';
  const label = time + count;
  if (!item.text) return <p className="reasoning">{label}</p>;
  return (
    <div className="reasoning">
      <Disclosure expanded={open} onToggle={onToggle}>
        {label}
      </Disclosure>
      {open && (
        <div className="reasoning-text">
          <Markdown text={item.text} streaming={streaming} />
        </div>
      )}
    </div>
  );
}

/** 中日韩文字与全角符号 */
const WIDE = /[\u2E80-\u9FFF\uA000-\uA4FF\uAC00-\uD7FF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;

/**
 * 文字大约多少 token，只供显示：中日韩文字与全角符号每字约 0.6，其余每字约 0.3（常见模型的经验值）。估上下文用量的那一份为不超
 * 限额保守取高（中文每字 1.5），拿来显示会比服务商报的实数高出一截
 */
function approxTokens(text: string): number {
  let wide = 0;
  let narrow = 0;
  for (const char of text) {
    if (WIDE.test(char)) wide++;
    else narrow++;
  }
  return Math.round(wide * 0.6 + narrow * 0.3);
}

type ForwardFacts = NonNullable<NonNullable<Item<'user-message'>['forwards']>[number]['facts']>;

/** 提问随附的一段转发：按钮写条数与参与者，点开是转发的文字；没有事实的写一行、不能展开 */
function Forwarded({ facts, open, onToggle }: { facts?: ForwardFacts; open: boolean; onToggle(): void }) {
  if (!facts) return <p className="forwarded">{tr('forwardedNoContent')}</p>;
  const more = facts.unlisted ?? 0;
  return (
    <div className="forwarded">
      <Disclosure expanded={open} onToggle={onToggle}>
        {tr('forwardedChat', {
          count: facts.count,
          names: facts.participants,
          more,
          total: facts.participants.length + more,
        })}
      </Disclosure>
      {open && (
        <p className="forwarded-text">
          {facts.text}
          {facts.cutOff && `\n${tr('forwardedCutOff')}`}
        </p>
      )}
    </div>
  );
}

/** 后台任务结束通知带的事实；不是结束通知或事实不合 api-tools 约定的形状时没有，按普通通知画 */
function taskNoticeFacts({ topic, facts }: Item<'notice'>): BackgroundTaskNoticeFacts | undefined {
  if (topic !== BACKGROUND_TASK_NOTICE || !facts) return undefined;
  const { tool, status, durationMs, exitCode } = facts;
  if (typeof tool !== 'string' || (status !== 'completed' && status !== 'failed') || typeof durationMs !== 'number') {
    return undefined;
  }
  return { tool, status, durationMs, ...(typeof exitCode === 'number' ? { exitCode } : {}) };
}

/** 结束通知：一行写工具名、结局与用时；登记表里还有这个任务时点开它的日志 */
function TaskNotice({
  facts,
  taskId,
  openLog,
}: {
  facts: BackgroundTaskNoticeFacts;
  taskId?: string;
  openLog(taskId: string): void;
}) {
  const { tasks } = useBackground();
  const task = taskId === undefined ? undefined : tasks?.get(taskId);
  const ending = endingText(facts, facts.durationMs);
  return (
    <button type="button" className="tool-line" disabled={!task} onClick={task && (() => openLog(task.id))}>
      <TOOL_ICONS.generic aria-hidden />
      <span className="tool-line-text">{tr('backgroundTaskNamed', { tool: sanitizeForCard(facts.tool) })}</span>
      <span className="tool-line-status" title={ending}>
        <StatusText state={ENDING_TONES[facts.status]}>{ending}</StatusText>
      </span>
    </button>
  );
}

interface NoticeProps {
  item: Item<'notice'>;
  sessionId: string;
  fold: Fold;
  /** 工具调用达到上限、可以让她继续：只给最后一段里的，回合不在跑时 */
  continuable: boolean;
  /** 更早一页历史的游标与取它的办法：「查看原消息」往前翻页找被撤回的那一条 */
  before?: string;
  loadEarlier(): Promise<void>;
}

function Notice({ item, sessionId, fold, continuable, before, loadEarlier }: NoticeProps) {
  const features = useFeatures();
  const spinning = item.step === 'running';
  const Icon = spinning ? LoaderCircle : Info;
  return (
    <div className="notice">
      <Icon aria-hidden className={spinning ? 'spin' : undefined} />
      <div className="notice-body">
        <p>{item.text}</p>
        <Attachments attachments={item.attachments} sessionId={sessionId} itemId={item.itemId} fold={fold} />
      </div>
      {item.target !== undefined && <ViewOriginal target={item.target} before={before} loadEarlier={loadEarlier} />}
      {continuable && features.send && <ContinueButton sessionId={sessionId} method="turn/continue" />}
    </div>
  );
}

/**
 * 「查看原消息」：被撤回的那一条（条目 id 为 target）画出来了就滚到它、短暂高亮；还没加载时往前一页页翻，每个游标只取一次，
 * 取回的一页画出之后再找；翻到底还没有时换成一句它已不在会话里。翻页没取到时提示原因，可以再点
 */
function ViewOriginal({
  target,
  before,
  loadEarlier,
}: Pick<NoticeProps, 'before' | 'loadEarlier'> & { target: string }) {
  const toast = useToast();
  const sessions = useProvider(SESSION_PROTOCOL);
  const button = useRef<HTMLButtonElement>(null);
  const requested = useRef<string>(undefined);
  const [seeking, setSeeking] = useState(false);
  const [gone, setGone] = useState(false);
  useEffect(() => {
    if (!seeking) return;
    const shown = button.current?.closest('.timeline')?.querySelectorAll<HTMLElement>('[data-item]') ?? [];
    const original = [...shown].find(element => element.dataset.item === target);
    if (original) {
      setSeeking(false);
      original.scrollIntoView({ block: 'center' });
      original.setAttribute('data-flash', '');
      original.addEventListener('animationend', () => original.removeAttribute('data-flash'), { once: true });
    } else if (before === undefined) {
      setSeeking(false);
      setGone(true);
    } else if (requested.current !== before) {
      requested.current = before;
      loadEarlier().catch((err: Error) => {
        requested.current = undefined;
        setSeeking(false);
        toast({
          kind: 'danger',
          text: tr('actionFailed', { action: t('viewOriginal'), error: err.message }),
          source: sessions,
        });
      });
    }
  }, [seeking, target, before, loadEarlier, toast, sessions]);
  if (gone) return <p>{tr('originalGone')}</p>;
  return (
    <Button ref={button} variant="text" busy={seeking} onClick={() => setSeeking(true)}>
      {tr('viewOriginal')}
    </Button>
  );
}

/**
 * 「继续」：工具调用达到上限后请她接着做（turn/continue），或接着做被打断的一轮（turn/resume）。请求在途时不能再点，没成时提示原因
 */
function ContinueButton({ sessionId, method }: { sessionId: string; method: 'turn/continue' | 'turn/resume' }) {
  const action = useSessionAction(t('continueTurn'), client => client.request(method, { sessionId }));
  return <Button {...action}>{tr('continueTurn')}</Button>;
}
