import {
  HOST_PANEL_TABS,
  type HostPanelTab,
  type LayoutRecords,
  type PageRef,
  type PageView,
  type PanelTabRef,
} from '@aalis/api-webui';
import type { Localized, TextRef } from '@aalis/schema-i18n';
import { type MouseEvent, useEffect, useMemo, useReducer, useRef } from 'react';
import { type NavigateOptions, useNavigate } from 'react-router';
import { useBack, useStillHere } from '../back';
import { isPlainClick } from '../components/gesture';
import { useToast } from '../components/Toast';
import { useAdminRefresh, useConnection } from '../connection';
import { text, tr } from '../language';
import { pageName, refOf, sameRef, usePages } from '../pages/registry';
import { useHost } from '../plugins/list';
import { useLatestRequest } from '../requests';
import { isRecord, useJson } from '../rest';
import { paths } from '../routes';
import { useShell } from '../shell/Shell';
import { t } from '../texts';
import type { PlanItem, UsageItem } from './live-session';

// 会话右侧面板的标签：宿主的标签与插件的会话面板走同一张表（布局记录的 panelTabs，按 owner 排的顺序、各带开关），
// 由一个合成函数按「此刻可用」排成标签栏与「+」。宿主标签按数据出现；插件标签要这个会话适用，适用与否由 webui-server
// 按会话算好，插件启停、适用与否随会话而定的会话面板页面（conditional）带本会话或不带会话的 page.invalidate、每次管理连接建立后
// 重取；适用于全部会话的页面推来的 invalidate 只是它的数据变了，不重取

interface HostData {
  plan?: PlanItem;
  usage?: UsageItem;
  /** 有子会话，或这个会话有后台任务（含保留着的结束的） */
  background: boolean;
  /** 会话设置服务在（功能位 settings） */
  settings: boolean;
  /** 检查点服务在（功能位 changes） */
  changes: boolean;
  phone: boolean;
}

/** 宿主的标签：名字，与此刻可不可用 */
const HOST_TABS: Record<HostPanelTab, { title: TextRef; available(data: HostData): boolean }> = {
  plan: { title: t('plan'), available: ({ plan }) => plan !== undefined && plan.entries.length > 0 },
  settings: { title: t('settings'), available: ({ settings }) => settings },
  // 手机上用量从会话头的百分比打开底部抽屉
  usage: { title: t('usage'), available: ({ usage, phone }) => usage !== undefined && !phone },
  background: { title: t('background'), available: ({ background }) => background },
  changes: { title: t('changes'), available: ({ changes }) => changes },
};

/** 宿主标签的名字；前端还不认识的宿主标签（webui-server 比前端新）没有 */
export const hostTabTitle = (host: string): string | undefined =>
  Object.hasOwn(HOST_TABS, host) ? text(HOST_TABS[host as HostPanelTab].title) : undefined;

/** 布局记录没取到时：宿主的标签都开着 */
const NEW_RECORD: LayoutRecords['panelTabs'] = HOST_PANEL_TABS.map(host => ({ tab: { host }, open: true }));

/** 标签栏与「+」里的一项 */
interface PanelTab {
  ref: PanelTabRef;
  /** 宿主标签是它的名字，插件标签是页面的地址，两者不会重 */
  key: string;
  title: string;
  /** 插件标签的页面 */
  page?: Localized<PageView>;
}

const sameTab = (a: PanelTabRef) => (b: PanelTabRef) =>
  'host' in a ? 'host' in b && a.host === b.host : !('host' in b) && sameRef(a)(b);

function pageTab(page: Localized<PageView>): PanelTab {
  const ref = refOf(page);
  return { ref, key: paths.page(ref), title: pageName(page), page };
}

/**
 * 标签栏：表里开着、此刻可用的，按表的顺序。「+」：表里关着、此刻可用的，加上适用、还不在表里的插件页面（按页面的先后）
 */
function composeTabs(
  entries: LayoutRecords['panelTabs'],
  available: (tab: HostPanelTab) => boolean,
  applicable: readonly Localized<PageView>[],
): { bar: PanelTab[]; add: PanelTab[] } {
  const usable = (ref: PanelTabRef): PanelTab | undefined => {
    if (!('host' in ref)) {
      const page = applicable.find(candidate => sameRef(ref)(refOf(candidate)));
      return page && pageTab(page);
    }
    // 记录里可能有前端还不认识的宿主标签（webui-server 比前端新），当作不可用
    const title = hostTabTitle(ref.host);
    if (title === undefined || !available(ref.host)) return undefined;
    return { ref, key: ref.host, title };
  };
  const bar: PanelTab[] = [];
  const add: PanelTab[] = [];
  for (const { tab, open } of entries) {
    const found = usable(tab);
    if (found) (open ? bar : add).push(found);
  }
  for (const page of applicable) {
    if (!entries.some(({ tab }) => sameTab(tab)(refOf(page)))) add.push(pageTab(page));
  }
  return { bar, add };
}

function parseRefs(body: unknown): PageRef[] {
  if (!isRecord(body) || !Array.isArray(body.pages)) throw new Error(tr('sessionPanelMalformed'));
  return body.pages as PageRef[];
}

export interface SessionTabs {
  bar: PanelTab[];
  add: PanelTab[];
  /** 适用的页面、页面表或布局记录没取到：标签可能不全 */
  error?: Error;
  retry(): void;
  pathOf(ref: PanelTabRef): string;
  /** 切到一个标签：不在标签栏里的先打开（open-tab），写入成功再切 */
  show(ref: PanelTabRef, options?: NavigateOptions): void;
  /** 关掉一个标签，回到不带标签的会话地址（上一条历史就是它时退回去） */
  close(ref: PanelTabRef): void;
}

function useTabChange(changeLayout: ReturnType<typeof usePages>['changeLayout']) {
  const toast = useToast();
  const host = useHost();
  const stillHere = useStillHere();
  const beginNavigation = useLatestRequest();
  return (op: 'open-tab' | 'close-tab', tab: PanelTabRef, then: () => void) => {
    const current = beginNavigation();
    void changeLayout({ op, tab }).then(
      () => {
        if (current() && stillHere()) then();
      },
      (err: Error) =>
        toast({
          kind: 'danger',
          text: tr('actionFailed', {
            action: t(op === 'open-tab' ? 'panelTabOpen' : 'panelTabClose'),
            error: err.message,
          }),
          source: host,
        }),
    );
  };
}

/** 从会话以外的页面直达宿主标签。普通点击先写布局，直接访问地址仍按布局选择标签。 */
export function usePanelLink() {
  const { layout, changeLayout } = usePages();
  const change = useTabChange(changeLayout);
  const navigate = useNavigate();
  const { reveal } = useShell();
  return (sessionId: string, host: HostPanelTab) => {
    const to = paths.session(sessionId, host);
    const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
      if (!isPlainClick(event)) return;
      const ref = { host };
      const matches = sameTab(ref);
      event.preventDefault();
      const go = () => {
        reveal('right');
        navigate(to);
      };
      if (layout?.panelTabs.some(({ tab, open }) => open && matches(tab))) go();
      else change('open-tab', ref, go);
    };
    return { to, onClick };
  };
}

export function useSessionTabs(sessionId: string, data: HostData): SessionTabs {
  const navigate = useNavigate();
  const goBack = useBack();
  const { admin } = useConnection();
  const { pages, pagesError, pagesPending, layout, layoutError, retry: retryPages, changeLayout } = usePages();
  const change = useTabChange(changeLayout);
  const [version, refetch] = useReducer((n: number) => n + 1, 0);
  const sessionPages = useMemo(() => pages?.filter(page => page.placement === 'session'), [pages]);
  const pending = useRef(new Set<string>());
  useAdminRefresh('plugins.changed', refetch);
  useEffect(() => {
    const key = (ref: PageRef) => JSON.stringify([ref.instance, ref.pageKey]);
    const conditional = pagesPending ? undefined : sessionPages?.filter(page => page.conditional);
    if (conditional && pending.current.size) {
      if (conditional.some(page => pending.current.has(key(refOf(page))))) refetch();
      pending.current.clear();
    }
    return admin.on('page.invalidate', event => {
      if (event.sessionId !== undefined && event.sessionId !== sessionId) return;
      if (!conditional) pending.current.add(key(event));
      else if (conditional.some(page => sameRef(event)(refOf(page)))) refetch();
    });
  }, [admin, sessionId, sessionPages, pagesPending]);

  const applicable = useJson(`/api/session-pages?${new URLSearchParams({ sessionId })}`, parseRefs, version);
  const { bar, add } = composeTabs(
    layout?.panelTabs ?? NEW_RECORD,
    tab => HOST_TABS[tab].available(data),
    (sessionPages ?? []).filter(page => applicable.value?.some(sameRef(refOf(page)))),
  );

  const pathOf = (ref: PanelTabRef) =>
    'host' in ref ? paths.session(sessionId, ref.host) : paths.sessionPanel(sessionId, ref);

  return {
    bar,
    add,
    error: applicable.error ?? layoutError ?? pagesError,
    retry: () => {
      refetch();
      retryPages();
    },
    pathOf,
    show(ref, options) {
      const go = () => navigate(pathOf(ref), options);
      if (bar.some(tab => sameTab(tab.ref)(ref))) go();
      else change('open-tab', ref, go);
    },
    close: ref => change('close-tab', ref, () => goBack(paths.session(sessionId))),
  };
}
