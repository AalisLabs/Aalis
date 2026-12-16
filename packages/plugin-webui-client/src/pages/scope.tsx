import type { ActionView, DeclarativePageView, PageDataByType, PageRow } from '@aalis/api-webui';
import type { Localized, TextRef } from '@aalis/schema-i18n';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useState,
} from 'react';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { useToast } from '../components/Toast';
import { useConnection } from '../connection';
import { tr } from '../language';
import { useHost } from '../plugins/list';
import { useLatestRequest } from '../requests';
import { isRecord, messageOf, pageBase, postJson, useJson } from '../rest';
import { sameValue } from '../settings/field';
import { t } from '../texts';
import { ActionForm } from './ActionForm';

// 一个打开着的声明式页面：取数与动作都按它的实例、key 与会话（会话面板）走。整页在手动刷新与每次管理连接建立后重取；
// 一个组件在插件推来的 page.invalidate 指到它时重取（带会话的只认打开着这个会话的面板）。
// 动作按 effect 推出交互：带输入的弹表单，destructive 先确认，其余直接调；发出后到回来这个动作在这一行上算进行中。
// 成功时插件给的一句结果用 Toast 显示，失败按用户操作的失败显示（开着的表单写在表单上）。结果变了由插件 invalidate，
// 这里不自己重取

interface Scope {
  page: Localized<DeclarativePageView>;
  /** 会话面板的会话 */
  sessionId?: string;
  /** 整页重取的计数：PageScope 收的是手动刷新的次数，给组件的另加上管理连接建立的次数 */
  version: number;
}

/** 动作作用的那一行：行动作的 rowKey，以及给表单预填的这一行的值 */
export interface ActionTarget {
  rowKey: string;
  row: Localized<PageRow>;
}

interface Running {
  /** 这个动作在这一行（页面动作不带行）上还没回来 */
  busy(name: string, target?: ActionTarget): boolean;
  run(name: string, target?: ActionTarget): void;
}

const ScopeContext = createContext<Scope | undefined>(undefined);
const RunningContext = createContext<Running | undefined>(undefined);

/** 打开着的页面与它的会话 */
export function usePageScope(): Scope {
  const scope = useContext(ScopeContext);
  if (!scope) throw new Error(tr('pageScopeOutside'));
  return scope;
}

export function useActions(): Running & { actions: Readonly<Record<string, Localized<ActionView>>> } {
  const running = useContext(RunningContext);
  const { page } = usePageScope();
  if (!running) throw new Error(tr('pageActionsOutside'));
  return { ...running, actions: page.actions ?? {} };
}

const enc = encodeURIComponent;

/** 界面拿到的各种组件的数据 */
type PageData = Localized<PageDataByType>;

const PARSERS: { [T in keyof PageData]: (body: unknown) => PageData[T] } = {
  table: body => dataOf(body, Array.isArray, t('shapeRows')) as PageData['table'],
  info: body => dataOf(body, Array.isArray, t('shapeInfo')) as PageData['info'],
  markdown: body => dataOf(body, data => typeof data === 'string', t('shapeText')) as string,
};

function dataOf(body: unknown, test: (data: unknown) => boolean, shape: TextRef): unknown {
  const data = isRecord(body) ? body.data : undefined;
  if (!test(data)) throw new Error(tr('pageDataShape', { shape }));
  return data;
}

/** 一个组件的数据：详情里的组件带上选中的 rowKey */
export function usePageData<T extends keyof PageData>(
  type: T,
  componentId: string,
  rowKey?: string,
): { value?: PageData[T]; error?: Error; retry(): void } {
  const { page, sessionId, version } = usePageScope();
  const { admin } = useConnection();
  const [own, invalidate] = useReducer((n: number) => n + 1, 0);

  useEffect(
    () =>
      admin.on('page.invalidate', event => {
        if (event.instance !== page.instance || event.pageKey !== page.key) return;
        if (event.componentId !== undefined && event.componentId !== componentId) return;
        if (event.sessionId !== undefined && event.sessionId !== sessionId) return;
        invalidate();
      }),
    [admin, page.instance, page.key, componentId, sessionId],
  );

  const query = new URLSearchParams();
  if (sessionId !== undefined) query.set('sessionId', sessionId);
  if (rowKey !== undefined) query.set('rowKey', rowKey);
  const search = query.toString();
  const path = `${pageBase(page)}/data/${enc(componentId)}${search ? `?${search}` : ''}`;
  const result = useJson(path, PARSERS[type], `${version}:${own}`);
  return { ...result, retry: invalidate };
}

/** 弹出的确认框或表单：哪个动作、作用于哪一行 */
interface Pending {
  name: string;
  action: Localized<ActionView>;
  target?: ActionTarget;
}

const keyOf = (name: string, target?: ActionTarget) => JSON.stringify([name, target?.rowKey ?? null]);

export function PageScope({ page, sessionId, version, children }: Scope & { children: ReactNode }) {
  const { admin } = useConnection();
  const [opens, opened] = useReducer((n: number) => n + 1, 0);
  useEffect(() => admin.onOpen(opened), [admin]);
  const toast = useToast();
  const host = useHost();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<Pending>();
  const begin = useLatestRequest(pending);
  const actions: Readonly<Record<string, Localized<ActionView>>> = page.actions ?? {};

  useLayoutEffect(() => {
    if (pending && !sameValue(pending.action, actions[pending.name])) {
      setPending(undefined);
      toast({ kind: 'danger', text: tr('pageActionChanged', { action: pending.action.label }) });
    }
  }, [pending, actions, toast]);

  /** 调一个动作，回来之前这个动作在这一行上算进行中；成功时 Toast 写插件给的结果，失败时把错误交给调用方 */
  const call = useCallback(
    async (name: string, target?: ActionTarget, input?: Record<string, unknown>) => {
      const key = keyOf(name, target);
      setBusy(current => new Set(current).add(key));
      try {
        const body = {
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(target === undefined ? {} : { rowKey: target.rowKey }),
          ...(input === undefined ? {} : { input }),
        };
        const message = messageOf(await postJson(`${pageBase(page)}/actions/${enc(name)}`, body));
        if (message !== undefined) toast({ kind: 'success', text: message });
      } finally {
        setBusy(current => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }
    },
    [page, sessionId, toast],
  );

  /** 动作没做成时宿主记一行告警，「查看日志」去看宿主 */
  const failed = useCallback(
    (action: Localized<ActionView>, err: unknown) =>
      toast({
        kind: 'danger',
        text: tr('actionFailed', { action: action.label, error: (err as Error).message }),
        source: host,
      }),
    [toast, host],
  );

  const running = useMemo<Running>(
    () => ({
      busy: (name, target) => busy.has(keyOf(name, target)),
      run(name, target) {
        const action = actions[name];
        if (action.input || action.effect === 'destructive') setPending({ name, action, target });
        else call(name, target).catch(err => failed(action, err));
      },
    }),
    [actions, busy, call, failed],
  );

  /**
   * 对话框里发出的调用。对话框在回来之前可以关掉，这一行照样显示进行中；回来时只关发起它的那个（之后打开的不动）。
   * 失败时发起它的表单还开着就写在表单上，其余用 Toast 报
   */
  const submit = useCallback(
    async (mine: Pending, input?: Record<string, unknown>) => {
      const current = begin();
      try {
        await call(mine.name, mine.target, input);
      } catch (err) {
        if (mine.action.input && current()) throw err;
        failed(mine.action, err);
      }
      setPending(current => (current === mine ? undefined : current));
    },
    [begin, call, failed],
  );

  const scope = useMemo(() => ({ page, sessionId, version: version + opens }), [page, sessionId, version, opens]);
  return (
    <ScopeContext.Provider value={scope}>
      <RunningContext.Provider value={running}>
        {children}
        <ActionDialog
          pending={pending}
          busy={pending !== undefined && busy.has(keyOf(pending.name, pending.target))}
          submit={input => (pending ? submit(pending, input) : Promise.resolve())}
          onClose={() => setPending(undefined)}
        />
      </RunningContext.Provider>
    </ScopeContext.Provider>
  );
}

/**
 * 带输入的动作弹表单，destructive 先确认：确认框的标题是按钮上的字加问号，正文是插件给的确认文案（没写时是默认的警示，
 * 带输入的写在表单里），焦点落在「取消」上。对话框一直挂着，关上时焦点回到打开它的按钮
 */
function ActionDialog({
  pending,
  busy,
  submit,
  onClose,
}: {
  pending?: Pending;
  /** 这个动作在这一行上还没回来 */
  busy: boolean;
  submit(input?: Record<string, unknown>): Promise<void>;
  onClose(): void;
}) {
  const formId = useId();
  const action = pending?.action;
  // destructive 动作没写确认文案时写宿主的默认警示，与插件前端的确认框同一句
  const warning = action?.effect === 'destructive' ? (action.confirm ?? tr('defaultConfirm')) : undefined;
  return (
    <Dialog
      open={action !== undefined}
      title={action ? (action.input ? action.label : tr('confirmAction', { action: action.label })) : ''}
      size={action?.input ? 'form' : 'confirm'}
      onClose={onClose}
      footer={
        action && (
          <>
            <Button data-autofocus={action.input ? undefined : true} onClick={onClose}>
              {tr('back')}
            </Button>
            <Button
              variant="primary"
              danger={action.effect === 'destructive'}
              busy={busy}
              {...(action.input ? { type: 'submit', form: formId } : { onClick: () => void submit() })}
            >
              {action.label}
            </Button>
          </>
        )
      }
    >
      {pending?.action.input ? (
        <ActionForm
          key={keyOf(pending.name, pending.target)}
          id={formId}
          warning={warning}
          fields={pending.action.input}
          busy={busy}
          row={pending.target?.row}
          submit={submit}
        />
      ) : (
        <p>{warning}</p>
      )}
    </Dialog>
  );
}
