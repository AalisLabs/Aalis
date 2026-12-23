import type { HostPanelTab } from '@aalis/api-webui';
import { type LucideIcon, MessagesSquare } from 'lucide-react';
import {
  type CSSProperties,
  createContext,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, matchPath, Outlet, useLocation, useNavigate } from 'react-router';
import { useAppearance, useMediaQuery } from '../appearance';
import { Badge } from '../components/Badge';
import { appDisplayName } from '../connection';
import { isPageEscape, shortcutLabel, shortcutOf } from '../keys';
import { text, tr } from '../language';
import { PinnedRail } from '../pages/Pinned';
import { pageAt, paths, routes } from '../routes';
import { useMine } from '../sessions/mine';
import { readStored, writeStored } from '../storage';
import { t } from '../texts';
import { sideVeil, WALLPAPER_VEILS } from '../wallpaper';
import { ConnectionBar } from './ConnectionBar';
import { entryName, HOST_ENTRIES, type HostArea, useEntryCounts } from './entries';
import { QuickSwitch } from './QuickSwitch';
import './Shell.css';

// 外壳：图标栏、左栏、主区、右侧面板。左栏 64em 起、右侧面板 80em 起常驻，可收起，两侧之间的分隔条可以拖动调宽；
// 更窄时它们是按记住的栏宽盖进来的抽屉；48em 以下是手机，没有图标栏，按地址逐层进入，每层占满一屏。
// 收起状态与栏宽按设备存本浏览器。图标栏上方是「会话」，下面是 owner 固定的页面，底部是页面、运行状况、插件与设置；
// 不在某一区时点它回到刚才在这一区的地址（存本标签页，整页重载之后还在），已在这一区时点它收起或展开左栏（页面和运行状况没有左栏）。
// 角标只有运行状况一个

type Side = 'left' | 'right';

/** 图标栏上的几区：会话与宿主的入口；打开着插件页面时不在任何一区 */
type Area = 'sessions' | HostArea;

const DOCKED: Record<Side, string> = { left: '(min-width: 64em)', right: '(min-width: 80em)' };
const PHONE = '(max-width: 47.99em)';

/** 两侧的栏宽（rem）：默认值与可调的上下限 */
const WIDTHS: Record<Side, { initial: number; min: number; max: number }> = {
  left: { initial: 16.5, min: 13.75, max: 25 },
  right: { initial: 22.5, min: 18.75, max: 37.5 },
};
/** 分隔条上按一下方向键调的宽度（rem） */
const WIDTH_STEP = 1;

/** 一侧在常驻宽度下展开没有，调过的栏宽（rem，没调过是默认宽度） */
interface SideLayout {
  open: boolean;
  width?: number;
}
type Layout = Record<Side, SideLayout>;

const clampWidth = (side: Side, width: number) => Math.min(Math.max(width, WIDTHS[side].min), WIDTHS[side].max);

/** 本标签页存着的各区最近一次的地址：只取是字符串的 */
function storedAddresses(): Partial<Record<Area, string>> {
  const stored = readStored('lastAddress', 'tab') as Partial<Record<Area, unknown>> | undefined;
  const areas: Area[] = ['sessions', ...HOST_ENTRIES.map(entry => entry.area)];
  return Object.fromEntries(areas.flatMap(area => (typeof stored?.[area] === 'string' ? [[area, stored[area]]] : [])));
}

function storedLayout(): Layout {
  const stored = readStored('panels') as Partial<Record<Side, Partial<SideLayout>>> | undefined;
  const sideOf = (side: Side): SideLayout => {
    const { open, width } = stored?.[side] ?? {};
    return {
      open: typeof open === 'boolean' ? open : true,
      width: typeof width === 'number' && Number.isFinite(width) ? clampWidth(side, width) : undefined,
    };
  };
  return { left: sideOf('left'), right: sideOf('right') };
}

interface ShellControls {
  /** 打开着的抽屉 */
  drawer?: Side;
  /** 常驻宽度下收起或展开，覆盖式宽度下开关抽屉，手机上不起作用 */
  toggle(side: Side): void;
  /** 常驻宽度下展开，覆盖式宽度下打开抽屉，手机上不起作用 */
  reveal(side: Side): void;
  closeDrawer(): void;
  openSearch(): void;
  /** 两侧记住的栏宽（rem） */
  widths: Record<Side, number>;
  /** 定下栏宽并记住；不给宽度时恢复默认 */
  resize(side: Side, width?: number): void;
}

const Context = createContext<ShellControls | undefined>(undefined);

export function useShell(): ShellControls {
  const controls = useContext(Context);
  if (!controls) throw new Error(tr('shellOutsideProvider'));
  return controls;
}

export function usePhone(): boolean {
  return useMediaQuery(PHONE);
}

/**
 * 新会话页的地址，可指明建在哪个工作区。桌面上直接到首页，不经 /new 转过去：转一道会重挂这一页，首发没发出去时就认不出已经建好的会话
 */
export function useNewSessionPath() {
  const home = usePhone() ? paths.newSession : paths.home;
  return (workspace?: string) => (workspace === undefined ? home : `${home}?${new URLSearchParams({ workspace })}`);
}

export function Shell() {
  const [layout, setLayout] = useState(storedLayout);
  const location = useLocation();
  // 直接打开（或刷新）带标签的会话地址时，右侧面板是抽屉的就开着它
  const [drawer, setDrawer] = useState<Side | undefined>(() =>
    [routes.sessionTab, routes.sessionPanel].some(route => matchPath(route, location.pathname)) &&
    !matchMedia(PHONE).matches &&
    !matchMedia(DOCKED.right).matches
      ? 'right'
      : undefined,
  );
  const [searching, setSearching] = useState(false);
  const navigate = useNavigate();
  const newSession = useNewSessionPath()();

  const countOf = useEntryCounts();
  const unread = useMine().sessions?.filter(session => session.unread).length ?? 0;

  const save = useCallback(
    (side: Side, fields: Partial<SideLayout>) => {
      const next = { ...layout, [side]: { ...layout[side], ...fields } };
      setLayout(next);
      writeStored('panels', next);
    },
    [layout],
  );

  /** 按一侧现在开着没有，定它接下来开不开 */
  const change = useCallback(
    (side: Side, decide: (open: boolean) => boolean) => {
      if (matchMedia(PHONE).matches) return;
      if (!matchMedia(DOCKED[side]).matches) {
        setDrawer(current => (decide(current === side) ? side : current === side ? undefined : current));
        return;
      }
      const open = decide(layout[side].open);
      if (open !== layout[side].open) save(side, { open });
    },
    [layout, save],
  );
  const toggle = useCallback((side: Side) => change(side, open => !open), [change]);

  const { wallpaper } = useAppearance();
  const widths = useMemo(
    () => ({
      left: layout.left.width ?? WIDTHS.left.initial,
      right: layout.right.width ?? WIDTHS.right.initial,
    }),
    [layout],
  );

  const controls = useMemo<ShellControls>(
    () => ({
      drawer,
      toggle,
      reveal: side => change(side, () => true),
      closeDrawer: () => setDrawer(undefined),
      openSearch: () => setSearching(true),
      widths,
      resize: (side, width) => save(side, { width }),
    }),
    [drawer, toggle, change, widths, save],
  );

  // 标签页标题前的数：「需要处理」加「我的」区完成未读的会话，都为 0 时只有应用的显示名
  const count = (countOf('health') ?? 0) + unread;
  useEffect(() => {
    document.title = count > 0 ? `(${count}) ${appDisplayName()}` : appDisplayName();
  }, [count]);

  useEffect(() => {
    if (!drawer) return;
    const resized = () => {
      if (matchMedia(DOCKED[drawer]).matches) setDrawer(undefined);
    };
    window.addEventListener('resize', resized);
    return () => window.removeEventListener('resize', resized);
  }, [drawer]);

  // 抽屉里的左栏点了会话、换了地址就收回
  useEffect(() => setDrawer(current => (current === 'left' ? undefined : current)), [location.key]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (drawer && isPageEscape(event)) {
        event.preventDefault();
        setDrawer(undefined);
        return;
      }
      const shortcut = shortcutOf(event);
      if (!shortcut) return;
      if (shortcut === 'search') setSearching(true);
      else if (shortcut === 'newSession') navigate(newSession);
      else {
        const side = shortcut === 'toggleLeft' ? 'left' : 'right';
        if (!document.querySelector(`.shell-${side}`)) return;
        toggle(side);
      }
      event.preventDefault();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [drawer, navigate, newSession, toggle]);

  const area = areaOf(location.pathname);
  // 每一区最近一次的地址：从别处点回这一区时回到它。只当记录用，改它不重画
  const [lastAddress] = useState(storedAddresses);
  useEffect(() => {
    if (!area) return;
    lastAddress[area] = location.pathname + location.search;
    writeStored('lastAddress', lastAddress, 'tab');
  }, [area, location, lastAddress]);
  const railItem = (to: Area, label: string, Icon: LucideIcon, home: string, count?: number) => (
    <RailItem
      key={to}
      label={label}
      icon={Icon}
      count={count}
      current={area === to}
      to={lastAddress[to] ?? home}
      toggleLeft={to === 'pages' || to === 'health' ? undefined : () => toggle('left')}
    />
  );

  return (
    <Context.Provider value={controls}>
      <div
        className="shell"
        data-phone={phoneColumn(location.pathname)}
        data-left={layout.left.open ? undefined : 'collapsed'}
        data-right={layout.right.open ? undefined : 'collapsed'}
        data-drawer={drawer}
        style={
          {
            '--left-w': `${widths.left}rem`,
            '--left-min': `${WIDTHS.left.min}rem`,
            '--right-w': `${widths.right}rem`,
            '--right-min': `${WIDTHS.right.min}rem`,
            '--wallpaper': wallpaper.url && `url("${wallpaper.url}")`,
            '--wallpaper-veil': `${WALLPAPER_VEILS[wallpaper.level]}%`,
            '--wallpaper-side-veil': `${sideVeil(wallpaper.level)}%`,
          } as CSSProperties
        }
      >
        <ConnectionBar />
        <div className="shell-columns">
          <nav className="shell-rail" aria-label={tr('iconBar')}>
            <div className="header-bar shell-rail-head">
              {railItem('sessions', tr('sessions'), MessagesSquare, paths.home)}
            </div>
            <PinnedRail />
            <div className="shell-rail-tail">
              {HOST_ENTRIES.map(entry =>
                railItem(entry.area, text(entry.label), entry.icon, entry.path, countOf(entry.area)),
              )}
            </div>
          </nav>
          <Outlet />
        </div>
        {drawer && (
          <button
            type="button"
            className="shell-scrim"
            data-side={drawer}
            tabIndex={-1}
            aria-label={tr('closeDrawer')}
            onClick={controls.closeDrawer}
          />
        )}
      </div>
      <QuickSwitch open={searching} onClose={() => setSearching(false)} />
    </Context.Provider>
  );
}

/** 地址所在的区：插件页面（/p/ 地址）不算任何一区；市场不占 /plugins/ 下的名字，归插件区 */
function areaOf(pathname: string): Area | undefined {
  if (pageAt(pathname)) return undefined;
  if (matchPath(routes.market, pathname)) return 'plugins';
  for (const entry of HOST_ENTRIES) if (matchPath({ path: entry.path, end: false }, pathname)) return entry.area;
  return 'sessions';
}

/**
 * 手机上占满一屏的一栏：第一层、插件树与设置目录是左栏；会话面板的标签与插件的会话面板是右侧面板（用量从底部弹出，不算）
 */
export function phoneColumn(pathname: string): Side | 'main' {
  if ([routes.home, routes.plugins, routes.settings].some(route => matchPath(route, pathname))) return 'left';
  const tab = matchPath(routes.sessionTab, pathname)?.params.tab;
  if (matchPath(routes.sessionPanel, pathname) || (tab !== undefined && tab !== ('usage' satisfies HostPanelTab))) {
    return 'right';
  }
  return 'main';
}

interface RailItemProps {
  label: string;
  icon: LucideIcon;
  /** 角标上的数，没有时不带角标 */
  count?: number;
  current: boolean;
  to: string;
  /** 这一区有左栏：已在这一区时点它收起或展开左栏 */
  toggleLeft?(): void;
}

/** 图标栏上宿主的一区 */
function RailItem({ label, icon: Icon, count, current, to, toggleLeft }: RailItemProps) {
  const name = entryName(label, count);
  return (
    <Link
      to={to}
      className="shell-rail-item"
      aria-current={current ? 'page' : undefined}
      aria-label={name}
      title={current && toggleLeft ? tr('railToggleLeft', { name, shortcut: shortcutLabel('toggleLeft') }) : name}
      onClick={event => {
        if (!current || !toggleLeft) return;
        event.preventDefault();
        toggleLeft();
      }}
    >
      <Icon aria-hidden />
      {count !== undefined && <Badge tone="attention">{count}</Badge>}
      <span className="shell-rail-name" aria-hidden>
        {label}
      </span>
    </Link>
  );
}

/** 抽屉打开时焦点移进去；关上时焦点在里面就还给打开前的元素 */
function useDrawer(side: Side) {
  const { drawer, closeDrawer } = useShell();
  const ref = useRef<HTMLElement>(null);
  const open = drawer === side;
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    return () => {
      // 换页或设置服务退出后，只有仍有右栏的页面才保留右抽屉。
      if (side === 'right' && !document.querySelector('.shell-right')) closeDrawer();
      if (ref.current?.contains(document.activeElement)) opener?.focus();
    };
  }, [open]);
  return ref;
}

const SEPARATOR_LABEL = { left: t('resizeLeft'), right: t('resizeRight') };

interface SeparatorProps {
  side: Side;
  /** 拖动中的栏宽（rem）只用在这一栏上，松手时撤掉（给 undefined），再按松手的位置定下或收起 */
  onDrag(width?: number): void;
}

/**
 * 两侧停靠时栏与主区之间的分隔条（只在常驻宽度下显示）：按住拖动、方向键调宽，Home、End 到上下限，双击恢复默认；
 * 拖到下限以下松手即收起，与按钮、快捷键收起是同一个状态，栏宽留着拖动前的，展开时回到它
 */
function Separator({ side, onDrag }: SeparatorProps) {
  const { widths, toggle, resize } = useShell();
  const drag = useRef<{ pointer: number; from: number; rem: number; to?: number }>(undefined);
  const { min, max } = WIDTHS[side];
  /** 往外是加宽：左栏的分隔条往右，右侧面板的往左 */
  const outward = side === 'left' ? 1 : -1;

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // 不让按住拖动时选中旁边的文字
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      pointer: event.clientX,
      from: widths[side],
      rem: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current) return;
    current.to = current.from + ((event.clientX - current.pointer) * outward) / current.rem;
    onDrag(clampWidth(side, current.to));
  };
  const end = (commit: boolean) => {
    const to = drag.current?.to;
    drag.current = undefined;
    onDrag(undefined);
    // 没有移动过的是点按，不改栏宽
    if (!commit || to === undefined) return;
    if (to < min) toggle(side);
    else resize(side, clampWidth(side, to));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    let next: number;
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      next = widths[side] + (event.key === 'ArrowRight' ? outward : -outward) * WIDTH_STEP;
    } else if (event.key === 'Home') next = min;
    else if (event.key === 'End') next = max;
    else return;
    event.preventDefault();
    resize(side, clampWidth(side, next));
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: <hr> 不能获得焦点、不能拖动，可调的分隔条只能用 role="separator"
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={text(SEPARATOR_LABEL[side])}
      aria-valuenow={widths[side]}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title={tr('resizeHint')}
      className="shell-resize"
      data-side={side}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={() => end(true)}
      onPointerCancel={() => end(false)}
      onDoubleClick={() => resize(side)}
      onKeyDown={onKeyDown}
    />
  );
}

/** 左栏，内容跟着图标栏的当前项 */
export function Left({ label, children }: { label: string; children: ReactNode }) {
  const ref = useDrawer('left');
  const [dragged, setDragged] = useState<number>();
  return (
    <>
      <nav
        ref={ref}
        className="shell-left"
        aria-label={label}
        tabIndex={-1}
        style={{ '--left-w': dragged === undefined ? undefined : `${dragged}rem` } as CSSProperties}
      >
        {children}
      </nav>
      <Separator side="left" onDrag={setDragged} />
    </>
  );
}

/** 主区。wallpaper：设了壁纸时，打开着这一页就铺在外壳各栏的后面 */
export function Main({ wallpaper, children }: { wallpaper?: boolean; children: ReactNode }) {
  const { url } = useAppearance().wallpaper;
  return (
    <main className="shell-main" data-wallpaper={(wallpaper && url !== undefined) || undefined}>
      {children}
    </main>
  );
}

/** 右侧面板，只跟着会话出现 */
export function Aside({ label, children }: { label: string; children: ReactNode }) {
  const ref = useDrawer('right');
  const [dragged, setDragged] = useState<number>();
  return (
    <>
      <Separator side="right" onDrag={setDragged} />
      <aside
        ref={ref}
        className="shell-right"
        aria-label={label}
        tabIndex={-1}
        style={{ '--right-w': dragged === undefined ? undefined : `${dragged}rem` } as CSSProperties}
      >
        {children}
      </aside>
    </>
  );
}
