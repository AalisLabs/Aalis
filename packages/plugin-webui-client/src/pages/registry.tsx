import type { LayoutOperation, LayoutRecords, PageRef, PageView } from '@aalis/api-webui';
import type { Localized } from '@aalis/schema-i18n';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useState,
} from 'react';
import { FetchError } from '../components/FetchError';
import { useConnection } from '../connection';
import { tr } from '../language';
import { useHost } from '../plugins/list';
import { useLatestRequest } from '../requests';
import { getJson, isRecord, postJson, useJson } from '../rest';
import { paths } from '../routes';

// 插件登记的页面与 owner 的布局记录（固定的页面、会话面板的标签）：整页各取一份，页面表在插件登记表变了（plugins.changed）、
// 布局记录在别处改了（layout.changed）时重取，管理连接重连后两样都重取

interface Pages {
  /** 登记着的页面，按位置内的先后排好；没取到之前为 undefined，重取失败时留着上一次的 */
  pages?: readonly Localized<PageView>[];
  /** 最近一次取页面表失败的原因 */
  pagesError?: Error;
  layout?: LayoutRecords;
  /** 最近一次取布局记录失败的原因 */
  layoutError?: Error;
  /** 重取页面表与布局记录 */
  retry(): void;
  /** 改布局记录：按操作写入，写不进去时抛错 */
  changeLayout(operation: LayoutOperation): Promise<void>;
}

const Context = createContext<Pages | undefined>(undefined);

export function usePages(): Pages {
  const pages = useContext(Context);
  if (!pages) throw new Error(tr('pagesOutsideProvider'));
  return pages;
}

export function PageListError({ what }: { what: string }) {
  const { pages, pagesError, retry } = usePages();
  const host = useHost();
  return (
    pagesError && (
      <FetchError what={what} error={pagesError} retry={retry} stale={pages !== undefined} inline source={host} />
    )
  );
}

export function LayoutError() {
  const { layout, layoutError, retry } = usePages();
  const host = useHost();
  return (
    layoutError && (
      <FetchError
        what={tr('layoutRecord')}
        error={layoutError}
        retry={retry}
        stale={layout !== undefined}
        inline
        source={host}
      />
    )
  );
}

export const sameRef = (a: PageRef) => (b: PageRef) => a.instance === b.instance && a.pageKey === b.pageKey;

export const matchesPage = (placement: PageView['placement'], ref: PageRef) => (page: Localized<PageView>) =>
  page.placement === placement && sameRef(ref)(refOf(page));

export const refOf = (page: Localized<PageView>): PageRef => ({ instance: page.instance, pageKey: page.key });

/** 实例 id 第一个「:」之后是实例名；插件的第一个实例没有 */
export const instanceName = (instance: string): string | undefined => {
  const at = instance.indexOf(':');
  return at < 0 ? undefined : instance.slice(at + 1);
};

/** 多实例插件的东西在名字后面带实例名（「显示名（实例名）」），插件的第一个实例不带 */
export const withInstance = (label: string, instance: string): string => {
  const name = instanceName(instance);
  return name === undefined ? label : tr('qualifiedName', { name: label, qualifier: name });
};

/** 页面在图标栏、菜单与标签上的名字 */
export const pageName = (page: Localized<PageView>): string => withInstance(page.title, page.instance);

/** 页面自己的地址：位置为插件详情的在 /p/ 下，设置的在设置里；会话面板的页面只在会话里打开，没有 */
export const pageAddress = (page: Localized<PageView>): string | undefined =>
  page.placement === 'plugin'
    ? paths.page(refOf(page))
    : page.placement === 'settings'
      ? paths.settingsPage(refOf(page))
      : undefined;

function parsePages(body: unknown): Localized<PageView>[] {
  if (!isRecord(body) || !Array.isArray(body.pages)) throw new Error(tr('pagesMalformed'));
  return body.pages as Localized<PageView>[];
}

function parseLayout(body: unknown): LayoutRecords {
  const page = (ref: Record<string, unknown>) => typeof ref.instance === 'string' && typeof ref.pageKey === 'string';
  if (
    !isRecord(body) ||
    !Array.isArray(body.pinned) ||
    !body.pinned.every(ref => isRecord(ref) && page(ref)) ||
    !Array.isArray(body.panelTabs) ||
    !body.panelTabs.every(
      entry =>
        isRecord(entry) &&
        typeof entry.open === 'boolean' &&
        isRecord(entry.tab) &&
        ('host' in entry.tab ? typeof entry.tab.host === 'string' : page(entry.tab)),
    )
  ) {
    throw new Error(tr('layoutMalformed'));
  }
  return { pinned: body.pinned, panelTabs: body.panelTabs };
}

export function PagesProvider({ children }: { children: ReactNode }) {
  const { admin } = useConnection();
  const [pagesVersion, reloadPages] = useReducer((n: number) => n + 1, 0);
  const [layoutVersion, reloadLayout] = useReducer((n: number) => n + 1, 0);
  const pages = useJson('/api/pages', parsePages, pagesVersion);
  const [{ layout, layoutError }, setLayout] = useState<{ layout?: LayoutRecords; layoutError?: Error }>({});
  const begin = useLatestRequest();
  useEffect(() => {
    const current = begin();
    const controller = new AbortController();
    getJson('/api/layout', controller.signal)
      .then(parseLayout)
      .then(
        layout => {
          if (current()) setLayout({ layout });
        },
        (layoutError: Error) => {
          if (current()) setLayout(last => ({ ...last, layoutError }));
        },
      );
    return () => controller.abort();
  }, [begin, layoutVersion]);

  const changeLayout = useCallback(
    async (operation: LayoutOperation) => {
      const current = begin();
      try {
        const layout = parseLayout(await postJson('/api/layout', operation));
        if (current()) setLayout({ layout });
      } catch (error) {
        // 写入发起时作废了还在路上的读取，没写成就重取
        if (current()) reloadLayout();
        throw error;
      }
    },
    [begin],
  );

  const retry = useCallback(() => {
    reloadPages();
    reloadLayout();
  }, []);

  useEffect(() => {
    const offs = [
      admin.on('plugins.changed', reloadPages),
      admin.on('layout.changed', reloadLayout),
      admin.onReconnect(retry),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [admin, retry]);

  const value = useMemo<Pages>(
    () => ({
      pages: pages.value,
      pagesError: pages.error,
      layout,
      layoutError,
      retry,
      changeLayout,
    }),
    [pages.value, pages.error, layout, layoutError, retry, changeLayout],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
