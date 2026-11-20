import { Folder, X } from 'lucide-react';
import { type FormEvent, type Ref, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { useFocusOrigin } from '../components/focus';
import { firstClick } from '../components/gesture';
import { IconButton } from '../components/IconButton';
import { useToast } from '../components/Toast';
import { useSessionClient } from '../connection';
import { tr } from '../language';
import { SESSION_PROTOCOL, useProvider } from '../plugins/list';
import { INVALID_PARAMS, RequestError, type SessionSummary } from '../protocol/session-client';
import { FolderPicker, useFolderPicker } from '../sessions/FolderPicker';
import './SessionDirs.css';

// 会话的目录（根会话的摘要带的 dirs）：头部的按钮与「目录」对话框。目录跟着推送来的摘要变，这里不在本地先改

type Dirs = NonNullable<SessionSummary['dirs']>;

/** 入口上写的话：「目录」，有附加目录时带上个数。头部按钮的读屏名与手机上「更多」里那一项的文字都是它 */
export const dirsLabel = (dirs: Dirs) =>
  dirs.extra.length > 0 ? tr('sessionDirsWithExtra', { count: dirs.extra.length }) : tr('sessionDirs');

/**
 * 头部的目录按钮：文件夹图标，有附加目录时跟一个「+N」；悬停写主目录的完整路径，读屏名写「目录」与附加目录数。
 * 按钮上与读屏名里都不写主目录的名字：项目工作区里它就是副信息里的场所名，默认工作区与窗口的文件夹名没有信息量
 * （窗口的还是转义过的）
 */
export function DirsButton({ dirs, onOpen, ref }: { dirs: Dirs; onOpen(): void; ref?: Ref<HTMLButtonElement> }) {
  const count = dirs.extra.length;
  return (
    <button
      ref={ref}
      type="button"
      className="header-meter dirs-button"
      aria-label={dirsLabel(dirs)}
      title={dirs.home}
      onClick={onOpen}
    >
      <Folder aria-hidden />
      {count > 0 && `+${count}`}
    </button>
  );
}

type Kind = 'add' | 'remove';

/** 一次没做成：写给人看的那一句（框里与页面上的提示条写的是同一句，写明是哪个目录）与提示条上「查看日志」的来源 */
interface Failure {
  readonly id: number;
  readonly kind: Kind;
  /** 说的是哪个目录：添加时交出去的写法，移除的那一行 */
  readonly path: string;
  readonly text: string;
  readonly source: string | undefined;
  /** 添加没成是因为服务端判这个写法不能用（参数错误）：路径框凭它标成不合；触及服务不在、连接断了、内部错误说的不是写法 */
  readonly refused?: boolean;
}

/**
 * 从一个会话里增删它所在场所的附加目录：请求与在途的标记记在会话页上，不随「目录」对话框关掉而丢。请求没回时关掉再打开，
 * 那一行与「添加」照旧不能点，同一个请求不再发一遍。没做成时，框开着（open）的把原因写在框里：框是模态的，页面上的提示条
 * 在它下面，看不到也点不到；框关着的、会话页已经卸下的（换了会话、离开了会话区）弹提示条。原因一条一条记，不合并：
 * 添加同时只有一个在途，移除每行各自在途，两行都没做成时框里各写一行（同一句原因的后一条也是新出现的一行，读屏才会再
 * 播报）。同一件事（添加，或某一行的移除）的原因在它的下一次尝试开始时先清掉，别的行的不动；写在框里的原因在框关掉时全清掉。
 *
 * 原因出现在哪里按页面提交时框开没开定，不按回包那一刻记着的开关：框关上、会话页卸下可能已经定了、页面还没换过来（推来的
 * 摘要不带目录了、导航还没提交），那一刻回来的原因写进框里就跟着框一起没了。所以回包只把原因记下（latest 当场改，failed
 * 是它提交了的那一份）：提交之后框开着的算写出来了；关着的、没在框里写出来过的弹提示条，然后放掉这次提交里的那几条；
 * 会话页卸下时、框不是人关的而是随摘要不带目录没了时（kept），还留着的都弹提示条（框没了，写在框里的也看不到了），
 * 卸下之后才回来的直接弹
 */
export function useDirsOps(sessionId: string, open: boolean, kept: boolean) {
  const client = useSessionClient();
  const toast = useToast();
  const sessions = useProvider(SESSION_PROTOCOL);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<readonly Failure[]>([]);
  const latest = useRef<readonly Failure[]>([]);
  /** 在开着的框里写出来过的原因：框关上时不再弹提示条 */
  const written = useRef(new WeakSet<Failure>());
  const mounted = useRef(false);
  const count = useRef(0);

  const keep = useCallback((next: readonly Failure[]) => {
    latest.current = next;
    setFailed(next);
  }, []);
  const notify = useCallback(
    (failure: Failure) => toast({ kind: 'danger', text: failure.text, source: failure.source }),
    [toast],
  );
  /** 新一次尝试开始：先清掉同一件事上一次留着的原因（添加是上一次添加的，移除是同一行上一次的） */
  const clear = (kind: Kind, path?: string) =>
    keep(latest.current.filter(each => each.kind !== kind || (path !== undefined && each.path !== path)));
  const fail = (reason: Omit<Failure, 'id'>) => {
    const failure = { ...reason, id: ++count.current };
    if (mounted.current) keep([...latest.current, failure]);
    else notify(failure);
  };

  useEffect(() => {
    if (open) {
      for (const failure of failed) written.current.add(failure);
      return;
    }
    // 框不是人关的（kept：摘要不带目录了，框跟着没）：写在框里的也看不到了，一并弹提示条
    for (const failure of failed) if (kept || !written.current.has(failure)) notify(failure);
    // 只放掉这次提交里的几条：提交之后、这里跑之前又回来的留给下一次
    if (failed.length > 0) keep(latest.current.filter(each => !failed.includes(each)));
  }, [open, kept, failed, notify, keep]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      latest.current.forEach(notify);
    };
  }, [notify]);

  return {
    adding,
    removing,
    addError: failed.find(each => each.kind === 'add'),
    removeErrors: failed.filter(each => each.kind === 'remove'),
    /** 加一个附加目录（人给的写法），交回做成没有 */
    async add(path: string): Promise<boolean> {
      setAdding(true);
      clear('add');
      try {
        await client.request('session/dirs/add', { sessionId, path });
        return true;
      } catch (err) {
        const text = tr('actionFailed', { action: tr('addExtraDirOf', { path }), error: (err as Error).message });
        const refused = err instanceof RequestError && err.code === INVALID_PARAMS;
        fail({ kind: 'add', path, text, source: sessions, refused });
        return false;
      } finally {
        setAdding(false);
      }
    },
    /** 去掉一个附加目录：请求回来之前这一行不能再点（连点两下，第二次只会得到「附加目录里没有」） */
    async remove(path: string): Promise<void> {
      setRemoving(paths => new Set(paths).add(path));
      clear('remove', path);
      try {
        await client.request('session/dirs/remove', { sessionId, path });
      } catch (err) {
        const text = tr('actionFailed', { action: tr('removeExtraDirOf', { path }), error: (err as Error).message });
        fail({ kind: 'remove', path, text, source: sessions });
      } finally {
        setRemoving(paths => new Set([...paths].filter(each => each !== path)));
      }
    },
  };
}

const focusPath = (form: HTMLFormElement | null) => form?.querySelector<HTMLElement>('[data-autofocus]')?.focus();

/**
 * 「目录」对话框：主目录（只读）；附加目录逐行列出，行尾移除（只是移出可写范围，文件不动，不另确认；一行没了、下一行顶上来，
 * 双击或按住回车不放不会连它一起移除）；下面是路径框加文件夹列表，「添加」把路径框里的写法交出去，加成了清空路径框（这期间
 * 人改过的不动）。增删与它们的原因在 ops 里（见 useDirsOps）。打开着才挂上。框开着时焦点不落到框外：有焦点的那一行不在了、
 * 或加成之后「添加」不可用了，焦点换个地方放
 */
export function DirsDialog({
  dirs,
  ops,
  onClose,
}: {
  dirs: Dirs;
  ops: ReturnType<typeof useDirsOps>;
  onClose(): void;
}) {
  const formId = useId();
  const picker = useFolderPicker(true);
  const form = useRef<HTMLFormElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const extraList = useRef<HTMLUListElement>(null);
  /**
   * 焦点最后落在附加目录哪一行的移除键上、还是「添加」上：它们没了或不可用了、焦点掉到页面上时，下面两处各接各的。点在一行的
   * 路径文字上不算：那时焦点没有在哪一行的按钮上
   */
  const origin = useFocusOrigin(target => {
    const list = extraList.current;
    const item = list?.contains(target.closest('button')) ? target.closest('li') : null;
    if (list && item) return { row: dirs.extra[[...list.children].indexOf(item)] };
    return submit.current?.contains(target) ? ('submit' as const) : undefined;
  });

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const { given, path } = picker;
    if (!given) return;
    picker.pin();
    if (!(await ops.add(given))) return;
    const cleared = picker.clear(path);
    // 路径框清空后「添加」不可用：焦点还在它上面的放回路径框（没清空的——这期间人点进了别的文件夹——「添加」仍然能用，
    // 不动）；焦点从它上面掉到页面上的同样放回路径框。这期间人挪到别处的、焦点从别处掉下来的不动
    const fell = origin.current === 'submit' && document.activeElement === document.body;
    if (fell || (cleared && document.activeElement === submit.current)) focusPath(form.current);
  };

  // 有一行随推送来的摘要没了（这里移除的，或别的页面移除的），焦点原先在各行的按钮上、跟着掉到页面上：放到顶上来的那一行的
  // 移除键上（没的是末尾一行时放到前一行）。焦点是从别处掉下来的（按了「重试」、点进了一个文件夹）不归这里接。那一行自己的移除也在路上时按钮不可用、聚不上焦：往后、再往前找一个能点的，
  // 都不能点、或没有别的行了放到路径框。行都还在的推送不动焦点。几行在同一次页面提交里一起没了时，顶上来的按焦点最近
  // 所在的那一行算（它前面留下几行，顶上来的就是第几行），它不在没了的几行里按其中最靠上的一行算
  const before = useRef(dirs.extra);
  useEffect(() => {
    const rows = before.current;
    before.current = dirs.extra;
    const gone = rows.filter(path => !dirs.extra.includes(path));
    const from = origin.current;
    if (gone.length === 0 || typeof from !== 'object' || document.activeElement !== document.body) return;
    const lost = gone.find(path => path === from.row) ?? gone[0];
    const at = rows.slice(0, rows.indexOf(lost)).filter(path => dirs.extra.includes(path)).length;
    const buttons = [...(extraList.current?.querySelectorAll('button') ?? [])];
    const target = [...buttons.slice(at), ...buttons.slice(0, at).reverse()].find(button => !button.disabled);
    if (target) target.focus();
    else focusPath(form.current);
  }, [dirs.extra]);

  return (
    <Dialog
      open
      title={tr('sessionDirs')}
      size="form"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{tr('close')}</Button>
          <Button ref={submit} variant="primary" type="submit" form={formId} busy={ops.adding} disabled={!picker.given}>
            {tr('addEntry')}
          </Button>
        </>
      }
    >
      <dl className="page-info dirs-info">
        <div className="page-info-item">
          <dt>{tr('homeDir')}</dt>
          <dd>{dirs.home}</dd>
        </div>
        <div className="page-info-item">
          <dt>{tr('extraDirs')}</dt>
          <dd>
            {dirs.extra.length === 0 ? (
              tr('noExtraDirs')
            ) : (
              <ul className="dirs-extra" ref={extraList}>
                {dirs.extra.map(path => (
                  <li key={path}>
                    <span>{path}</span>
                    <IconButton
                      icon={X}
                      label={tr('removeExtraDir', { path })}
                      disabled={ops.removing.has(path)}
                      onClick={firstClick(() => void ops.remove(path))}
                    />
                  </li>
                ))}
              </ul>
            )}
            <p className="dirs-note">{tr('extraDirsShared')}</p>
            {ops.removeErrors.map(each => (
              <p key={each.id} className="session-form-error" role="alert">
                {each.text}
              </p>
            ))}
          </dd>
        </div>
      </dl>
      <form id={formId} className="session-form" ref={form} onSubmit={add}>
        <FolderPicker
          picker={picker}
          error={ops.addError?.text}
          invalid={ops.addError?.refused === true && ops.addError.path === picker.given}
        />
      </form>
    </Dialog>
  );
}
