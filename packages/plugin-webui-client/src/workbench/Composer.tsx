import type { SessionMethodParams } from '@aalis/api-session-protocol';
import { ArrowUp, CircleStop, FileText, LoaderCircle, Paperclip, X } from 'lucide-react';
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Link, Outlet, useOutletContext } from 'react-router';
import { Button } from '../components/Button';
import { firstClick, isPlainClick } from '../components/gesture';
import { IconButton } from '../components/IconButton';
import { Select } from '../components/Select';
import { useToast } from '../components/Toast';
import { useConnection, useConnectionState } from '../connection';
import { speakerName } from '../format';
import { composing } from '../keys';
import { tr } from '../language';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import type { SessionSummary } from '../protocol/session-client';
import {
  actualOf,
  currentValue,
  dependencyOf,
  formatValue,
  hasChoices,
  type Option,
  type Row,
  selectOption,
  valueKey,
  withCurrent,
} from '../settings/field';
import { contextOf, sourceTitle, useLayers } from '../settings/layers';
import { useFieldOptions } from '../settings/options';
import { editKey } from '../settings/setting-rows';
import { useCommandMenu } from './CommandMenu';
import { NEW_SESSION, useDraft } from './drafts';
import type { QueueItem } from './live-session';
import './Composer.css';

// 输入框：Enter 发送、Shift+Enter 换行，输入法组字时的回车只上屏；触屏上回车换行，用按钮发送。附件一律接收，
// 只有附件也能发，读成 data URL 随消息发出（种类由服务端按内容判定）；附件按钮、粘贴与把文件拖到这一栏里是同一条路。
// 回合在跑、又没有要发的内容时，发送键换成停止。没有对话服务时不能用。打的字按会话存成草稿，状态留在输入框里，打字不牵动
// 会话的其余部分。输入框上方列出排着的消息，补完或记进聊天记录才从列表移走（群里一到就记的同时已在时间线上）。开头敲指令前缀时
// 弹出指令菜单（见 CommandMenu.tsx），首页的新会话还没有会话，不弹

export type OutgoingAttachment = NonNullable<SessionMethodParams<'turn/send'>['attachments']>[number];

/** 一条消息的附件合计上限：发出的帧要在连接的帧上限之内（data URL 比原文件大三分之一） */
const ATTACHMENTS_LIMIT_MB = 64;

interface PendingFile {
  id: number;
  name: string;
  size: number;
  /** 读完以后才有 */
  attachment?: OutgoingAttachment;
}

/**
 * 读成 base64 的 data URL：只带内容，类型一律写 application/octet-stream，浏览器报的类型不发（种类由服务端按内容判）。逗号后
 * 是内容；空文件 Chromium 给的是没有逗号的「data:」，内容为空
 */
function read(file: File): Promise<OutgoingAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const [, base64 = ''] = String(reader.result).split(',');
      resolve({ data: `data:application/octet-stream;base64,${base64}`, name: file.name });
    };
    reader.onerror = () => reject(reader.error ?? new Error(tr('fileUnreadable', { name: file.name })));
    reader.readAsDataURL(file);
  });
}

// 首发成功时，下一条消息的附件随新会话页交给刚创建的会话。读取中的文件仍写入同一份列表。
interface FileDraft {
  files: PendingFile[];
  show?(files: PendingFile[]): void;
  fail?(error: string): void;
}

type Forwarded = { sessionId: string; draft: FileDraft; text: string };
export function ComposerOutlet() {
  return <Outlet context={useRef<Forwarded>(undefined)} />;
}

interface ComposerProps {
  /** 草稿按它存，首页的新会话是 NEW_SESSION */
  sessionId: string;
  /** 发出一条消息；成功后清空输入，失败时原因写在输入框下面 */
  send?(content: string, attachments: OutgoingAttachment[], forward: (id: string) => void): Promise<void>;
  /** 回合在跑：停止这一轮 */
  onStop?: () => void;
  /** 输入框左下的快捷切换 */
  switches?: ReactNode;
}

let nextFileId = 0;

export function Composer({ sessionId, send, onStop, switches }: ComposerProps) {
  const forwarded = useOutletContext<RefObject<Forwarded | undefined>>();
  const handoff = forwarded.current?.sessionId === sessionId ? forwarded.current : undefined;
  const { text, setText, busy, error, setError, sendDraft, takeRemainder } = useDraft(
    sessionId,
    handoff?.text || undefined,
  );
  const { session, features } = useConnection();
  const open = useConnectionState(session).status === 'open';
  const [draft] = useState<FileDraft>(() => handoff?.draft ?? { files: [] });
  const [files, show] = useState(draft.files);
  useLayoutEffect(() => {
    forwarded.current = undefined;
    draft.show = show;
    draft.fail = setError;
    return () => {
      draft.show = undefined;
      draft.fail = undefined;
    };
  }, [draft, forwarded, setError]);
  const setFiles = (update: (files: PendingFile[]) => PendingFile[]) => {
    draft.files = update(draft.files);
    draft.show?.(draft.files);
  };
  const [dropping, setDropping] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  // 连接断开时由连接横条或会话区写明原因，这里只写没有对话服务
  const disabled = !open || !features.send;
  const commandMenu = useCommandMenu(disabled || sessionId === NEW_SESSION ? undefined : sessionId, text, setText);
  const content = text.trim();
  const empty = !content && files.length === 0;
  const submitMessage =
    !disabled && !busy && !empty && files.every(file => file.attachment !== undefined) ? send : undefined;

  const add = (list: Iterable<File>) => {
    const added = [...list];
    const total = [...files, ...added].reduce((sum, file) => sum + file.size, 0);
    if (total > ATTACHMENTS_LIMIT_MB * 1024 * 1024) {
      setError(tr('attachmentsTooLarge', { mb: ATTACHMENTS_LIMIT_MB }));
      return;
    }
    setError(undefined);
    for (const file of added) {
      const id = ++nextFileId;
      setFiles(current => [...current, { id, name: file.name, size: file.size }]);
      read(file).then(
        attachment => setFiles(current => current.map(item => (item.id === id ? { ...item, attachment } : item))),
        (err: Error) => {
          setFiles(current => current.filter(item => item.id !== id));
          draft.fail?.(err.message);
        },
      );
    }
  };

  const submit = () => {
    if (!submitMessage) return;
    const sentIds = new Set(files.map(file => file.id));
    void sendDraft(async () => {
      await submitMessage(
        content,
        files.map(file => file.attachment as OutgoingAttachment),
        id => {
          forwarded.current = { sessionId: id, draft, text: takeRemainder() };
        },
      );
      // 只清掉发出去的：在途时接着打的字、新加的附件留着
      setFiles(current => current.filter(file => !sentIds.has(file.id)));
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.shiftKey ||
      composing(event.nativeEvent) ||
      commandMenu.onKeyDown(event) ||
      event.key !== 'Enter' ||
      matchMedia('(pointer: coarse)').matches
    )
      return;
    event.preventDefault();
    if (!event.repeat) submit();
  };

  const onPaste = (event: ClipboardEvent) => {
    const { clipboardData } = event;
    if (clipboardData.files.length === 0) return;
    // 表格、文档软件复制一段时，除了文字还附一张它的图：HTML 里有字的照文字粘贴。网页上复制的图片，HTML 里只有一个 img；复制的文件没有 HTML。
    // 浏览器粘进来的是纯文字，它是空的就没有文字可粘，照样收图
    const html = new DOMParser().parseFromString(clipboardData.getData('text/html'), 'text/html');
    if (html.body.textContent?.trim() && clipboardData.getData('text/plain').trim()) return;
    event.preventDefault();
    add(clipboardData.files);
  };

  // 文件拖到输入框所在的这一栏（会话的时间线与输入框）里就成为附件。不能用时也拦下默认处理，免得浏览器离开页面去打开文件
  const addDropped = useRef(add);
  const usable = useRef(!disabled);
  useEffect(() => {
    addDropped.current = add;
    usable.current = !disabled;
  });
  useEffect(() => {
    const column = form.current?.closest<HTMLElement>('.panel');
    if (!column) return;
    const carriesFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') === true;
    const over = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      if (usable.current) setDropping(true);
    };
    const leave = (event: DragEvent) => {
      if (!column.contains(event.relatedTarget as Node | null)) setDropping(false);
    };
    const drop = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      setDropping(false);
      if (usable.current) addDropped.current(event.dataTransfer?.files ?? []);
    };
    column.addEventListener('dragover', over);
    column.addEventListener('dragleave', leave);
    column.addEventListener('drop', drop);
    return () => {
      column.removeEventListener('dragover', over);
      column.removeEventListener('dragleave', leave);
      column.removeEventListener('drop', drop);
    };
  }, []);

  return (
    <form
      ref={form}
      className="composer"
      aria-label={tr('sendMessage')}
      data-dropping={(dropping && !disabled) || undefined}
      onSubmit={event => {
        event.preventDefault();
        submit();
      }}
    >
      {files.length > 0 && (
        <ul className="composer-files" aria-label={tr('attachments')}>
          {files.map(file => (
            <li key={file.id}>
              {file.attachment ? <FileText aria-hidden /> : <LoaderCircle aria-hidden className="spin" />}
              <span className="composer-file-name">{file.name}</span>
              <IconButton
                icon={X}
                label={tr('removeFile', { name: file.name })}
                onClick={firstClick(() => setFiles(current => current.filter(item => item.id !== file.id)))}
              />
            </li>
          ))}
        </ul>
      )}
      {commandMenu.menu}
      <textarea
        {...commandMenu.inputProps}
        aria-label={tr('message')}
        placeholder={disabled ? undefined : tr('sendMessage')}
        rows={2}
        value={text}
        disabled={disabled}
        onChange={event => setText(event.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      />
      <div className="composer-bar">
        <IconButton
          icon={Paperclip}
          label={tr('addAttachment')}
          disabled={disabled}
          onClick={() => picker.current?.click()}
        />
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={event => {
            if (event.target.files) add(event.target.files);
            event.target.value = '';
          }}
        />
        <div className="composer-switches">{switches}</div>
        <span className="composer-spacer" />
        {onStop && empty ? (
          <Button icon={CircleStop} onClick={firstClick(onStop)}>
            {tr('stop')}
          </Button>
        ) : (
          <Button variant="primary" type="submit" icon={ArrowUp} busy={busy} disabled={!submitMessage}>
            {tr('send')}
          </Button>
        )}
      </div>
      {open && !features.send && <p className="composer-note">{tr('noChatService')}</p>}
      {error && (
        <p className="composer-note" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** 排着的消息：一行一条，写说话人（内部注入写来源，同时间线上的消息）、写的话与附件个数；没有时不占位置 */
export function Queued({ queue }: { queue?: QueueItem }) {
  if (!queue?.entries.length) return null;
  return (
    <ul className="queued" aria-label={tr('queuedMessages')}>
      {queue.entries.map(({ speaker, text, attachments }, index) => (
        // 排着的消息随条目整份替换，没有各自的 id
        <li key={index}>
          <span className="queued-speaker">
            {speaker.source ? tr('messageFrom', { source: speaker.source }) : speakerName(speaker)}
          </span>
          <span className="queued-text">{text}</span>
          {attachments > 0 && (
            <span className="queued-attachments">{tr('queuedAttachments', { count: attachments })}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

interface ComposerSettingsProps {
  rows: readonly Row[];
  update(row: Row, value: unknown): Promise<unknown>;
  /** 这些行取的是哪一份（见 contextOf）：点开时写设了的项来自哪一层 */
  at: { summary?: SessionSummary; platform?: string; place?: string };
  /**
   * 不能在这里选的设置项点了去会话的「设置」标签：链接写它的地址，点按交给 openSettings（标签关着时先打开）；没有地址时
   * （新会话页）是按钮，点了交给 openSettings
   */
  settingsPath?: string;
  openSettings(): void;
}

/**
 * 输入框旁的快捷切换：composer 档的设置项只写此刻的值，名字在读屏标签与悬停提示里；能就地选的点开时顶上写值从哪来，改了即存。
 * 同一实例里声明 popoverOf 指向这一项的开关放在它弹层的列表下面
 */
export function ComposerSettings({ rows, update, at, settingsPath, openSettings }: ComposerSettingsProps) {
  const toast = useToast();
  const sessions = useProvider(SESSION_PROTOCOL);
  const [saving, setSaving] = useState<string[]>([]);
  const save = (row: Row, value: unknown) =>
    update(row, value).catch((err: Error) =>
      toast({
        kind: 'danger',
        text: tr('settingNotChanged', { label: row.field.label, error: err.message }),
        source: sessions,
      }),
    );
  const saveToggle = (row: Row, value: boolean) => {
    const key = editKey(row);
    setSaving(keys => [...keys, key]);
    void save(row, value).finally(() => setSaving(keys => keys.filter(item => item !== key)));
  };
  return rows
    .filter(row => row.prominence === 'composer')
    .map(row => {
      const dependency = dependencyOf(rows, row)?.value;
      if (!hasChoices(row.field)) {
        return (
          <SettingLink
            key={editKey(row)}
            row={row}
            dependency={dependency}
            settingsPath={settingsPath}
            openSettings={openSettings}
          />
        );
      }
      const toggles = rows.filter(each => each.plugin === row.plugin && each.field.session.popoverOf === row.key);
      return (
        <SettingSelect key={editKey(row)} row={row} dependency={dependency} at={at} save={save}>
          {toggles.length > 0
            ? toggles.map(toggle => (
                <Toggle key={toggle.key} row={toggle} busy={saving.includes(editKey(toggle))} save={saveToggle} />
              ))
            : undefined}
        </SettingSelect>
      );
    });
}

function settingText(row: Row, options: readonly Option[]) {
  if (row.effective !== undefined) return { shown: formatValue(row.field, row.effective, options) };
  const now = actualOf(row, options) ?? options.find(option => option.isDefault)?.label;
  return { now, shown: now ?? row.field.session.unset };
}

/** 弹层顶上的一句：值从哪来。设了的写「来自：<来源>」，没设的写此刻的值与声明给的「没设时」 */
function SourceNote({ row, now, at }: { row: Row; now?: string; at: ComposerSettingsProps['at'] }) {
  const source = row.source ?? 'default';
  const { value } = useLayers(row.effective !== undefined && source !== 'default');
  if (row.effective !== undefined) {
    const context = contextOf(at.summary, value?.layers ?? [], at.platform, at.place);
    return tr('originFrom', { layer: sourceTitle(value?.order ?? [], source, context) });
  }
  const unset = row.field.session.unset ?? '';
  return now === undefined ? tr('composerUnset', { unset }) : tr('composerNow', { now, unset });
}

/** 不能就地选的项：样子与就地选的选择器一样，只是不带箭头；点了打开「设置」。没有值时写名字 */
function SettingLink({
  row,
  dependency,
  settingsPath,
  openSettings,
}: { row: Row; dependency?: string } & Pick<ComposerSettingsProps, 'settingsPath' | 'openSettings'>) {
  const { known } = useFieldOptions(row.field, dependency);
  const { shown } = settingText(row, known);
  const name = shown === undefined ? row.field.label : tr('settingValue', { label: row.field.label, value: shown });
  const value = <span className="select-value">{shown ?? row.field.label}</span>;
  if (settingsPath === undefined) {
    return (
      <button
        type="button"
        className="select"
        data-variant="bare"
        aria-label={name}
        title={name}
        onClick={openSettings}
      >
        {value}
      </button>
    );
  }
  return (
    <Link
      className="select"
      data-variant="bare"
      to={settingsPath}
      aria-label={name}
      title={name}
      onClick={event => {
        if (!isPlainClick(event)) return;
        event.preventDefault();
        openSettings();
      }}
    >
      {value}
    </Link>
  );
}

/** 可选项没取到时列在选项末尾、不能选的一项 */
const FAILED = '\u0000failed';

function SettingSelect({
  row,
  dependency,
  at,
  save,
  children,
}: {
  row: Row;
  dependency?: string;
  at: ComposerSettingsProps['at'];
  save(row: Row, value: unknown): void;
  children?: ReactNode;
}) {
  const { field } = row;
  const { options, error, known } = useFieldOptions(field, dependency);
  const { now, shown } = settingText(row, known);
  const current = row.effective;
  const choices = withCurrent(field, options, current, known);
  const failed = error && tr('optionsFailed', { error: error.message });
  return (
    <Select
      variant="bare"
      aria-label={field.label}
      title={failed || field.label}
      note={<SourceNote row={row} now={now} at={at} />}
      value={current === undefined ? undefined : valueKey(field, current)}
      placeholder={shown ?? field.label}
      options={[
        ...choices.map(option => selectOption(field, option)),
        ...(failed ? [{ value: FAILED, label: failed, disabled: true }] : []),
      ]}
      onChange={key => save(row, (choices.find(option => option.key === key) as Option).value)}
    >
      {children}
    </Select>
  );
}

/** 放进别的项弹层里的开关：勾的是生效值（没设时是此刻实际在用的值），名字下面一行写字段的说明；改了即存 */
function Toggle({ row, busy, save }: { row: Row; busy: boolean; save(row: Row, value: boolean): void }) {
  const id = useId();
  const { label, description } = row.field;
  return (
    <label className="field-check">
      <input
        type="checkbox"
        aria-labelledby={description === undefined ? undefined : `${id}-name`}
        aria-describedby={description === undefined ? undefined : id}
        disabled={busy}
        checked={currentValue(row) === true}
        onChange={busy ? undefined : event => save(row, event.target.checked)}
      />
      {description === undefined ? (
        label
      ) : (
        <span className="field-check-text">
          <span id={`${id}-name`}>{label}</span>
          <span id={id} className="field-note">
            {description}
          </span>
        </span>
      )}
    </label>
  );
}
