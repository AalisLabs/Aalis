import {
  BUILTIN_THEME_NAMES,
  BUILTIN_THEMES,
  type BuiltinThemeId,
  type ContrastIssue,
  DEFAULT_THEMES,
  type PluginTheme,
  parseTheme,
  THEME_FILE_FORMAT,
  THEME_FILE_VERSION,
  THEME_TOKENS,
  type Theme,
  type ThemeFile,
  type ThemeKind,
  type ThemeToken,
  themeContrastIssues,
} from '@aalis/api-webui';
import type { TextRef } from '@aalis/schema-i18n';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useAdminRefresh } from './connection';
import { download } from './download';
import { text, tr } from './language';
import { isRecord, useJson } from './rest';
import { readStored, writeStored } from './storage';
import { t } from './texts';
import { useWallpaper, type WallpaperControl } from './wallpaper';

// 外观：主题的选择、导入的主题与插件经贡献点提供的主题，界面大小，以及壁纸（wallpaper.ts）。选择、界面大小与导入的主题存本
// 浏览器（首帧主题脚本读 appearance）；插件提供的主题取自 GET /api/themes，插件启停、每次管理连接建立后重取。正在用的主题不在了（导入的移除、
// 插件停用）时用同深浅的偏中性，回来了就回到它。内置主题的颜色在页面头部的规则里，只换 data-theme；导入与插件提供的另把
// 令牌逐个写进根元素的内联样式，首帧脚本照存着的令牌做同样的事

/** 导入的主题文件最多这么大 */
const THEME_FILE_MAX_BYTES = 16 * 1024;

type ThemeOrigin = { kind: 'builtin' } | { kind: 'imported' } | { kind: 'plugin'; instance: string };

export interface ThemeEntry {
  id: string;
  theme: Theme;
  origin: ThemeOrigin;
}

/** 界面大小的几档：写在 <html data-size> 上，各档的根字号在 tokens.css；字、图标与按 rem 写的尺寸随根字号一起缩放 */
export const SIZES = ['standard', 'large', 'x-large'] as const;
export type Size = (typeof SIZES)[number];

/** 跟随系统时深浅各选一个；不跟随时选一个，记下它的深浅，它不在了时回到同深浅的偏中性 */
type Choice = { follow: true; dark: string; light: string } | { follow: false; theme: string; kind: ThemeKind };

/** 导入的结果：被拒时的原因是文字对象（主题文件的校验原因取自 api-webui 的字典），显示时按界面的语言写 */
export type ImportResult =
  | { ok: true; entry: ThemeEntry; replaced: boolean; issues: ContrastIssue[] }
  | { ok: false; errors: TextRef[] };

const DEFAULT_CHOICE: Choice = { follow: true, ...DEFAULT_THEMES };

/** 内置主题：名字按 id 取 api-webui 的字典，按界面的语言写（换语言时界面重挂，重新取） */
const builtins = (): ThemeEntry[] =>
  Object.entries(BUILTIN_THEMES).map(([id, file]) => ({
    id,
    theme: {
      name: text(BUILTIN_THEME_NAMES[id as BuiltinThemeId]),
      kind: file.kind as ThemeKind,
      colors: file.colors as Record<ThemeToken, string>,
    },
    origin: { kind: 'builtin' },
  }));

const importedEntry = (theme: Theme): ThemeEntry => ({
  id: `imported:${theme.kind}:${theme.name}`,
  theme,
  origin: { kind: 'imported' },
});

const fileOf = (theme: Theme): ThemeFile => ({
  format: THEME_FILE_FORMAT,
  version: THEME_FILE_VERSION,
  name: theme.name,
  kind: theme.kind,
  colors: theme.colors,
});

/** 存着的主题按主题文件的格式校验：认不出的丢掉 */
function themeOf(value: unknown): Theme | undefined {
  const parsed = isRecord(value)
    ? parseTheme({ ...value, format: THEME_FILE_FORMAT, version: THEME_FILE_VERSION })
    : undefined;
  return parsed?.ok ? parsed.theme : undefined;
}

function storedChoice(stored: unknown): Choice {
  if (!isRecord(stored)) return DEFAULT_CHOICE;
  if (stored.follow === false && typeof stored.theme === 'string') {
    const builtin = builtins().find(entry => entry.id === stored.theme);
    const kind = stored.kind === 'dark' || stored.kind === 'light' ? stored.kind : (builtin?.theme.kind ?? 'dark');
    return { follow: false, theme: stored.theme, kind };
  }
  const slot = (kind: ThemeKind) =>
    typeof stored[kind] === 'string' ? (stored[kind] as string) : DEFAULT_THEMES[kind];
  return { follow: true, dark: slot('dark'), light: slot('light') };
}

/** 上次存下的插件主题：插件主题取回之前先用它们，页面不会先闪成偏中性 */
function storedPalettes(palettes: unknown): ThemeEntry[] {
  if (!isRecord(palettes)) return [];
  return Object.entries(palettes).flatMap(([id, value]) => {
    const theme = id.startsWith('plugin:') ? themeOf(value) : undefined;
    // id 是 plugin: 加贡献点的全局键（<插件实例 id>/<局部 id>）
    return theme
      ? [{ id, theme, origin: { kind: 'plugin', instance: id.slice('plugin:'.length, id.lastIndexOf('/')) } }]
      : [];
  });
}

function storedImports(): ThemeEntry[] {
  const stored = readStored('themes');
  return (Array.isArray(stored) ? stored : []).flatMap(file => {
    const parsed = parseTheme(file);
    return parsed.ok ? [importedEntry(parsed.theme)] : [];
  });
}

function parsePluginThemes(body: unknown): ThemeEntry[] {
  if (!isRecord(body) || !Array.isArray(body.themes)) throw new Error(tr('pluginThemesMalformed'));
  return (body.themes as PluginTheme[]).map(({ id, instance, theme }) => ({
    id: `plugin:${id}`,
    theme,
    origin: { kind: 'plugin', instance },
  }));
}

export function useMediaQuery(media: string): boolean {
  return useSyncExternalStore(
    listener => {
      const query = matchMedia(media);
      query.addEventListener('change', listener);
      return () => query.removeEventListener('change', listener);
    },
    () => matchMedia(media).matches,
  );
}

/** 换上一个主题：内置的只换 data-theme，其余另把令牌与深浅逐个写进根元素的内联样式 */
function applyTheme({ id, theme, origin }: ThemeEntry): void {
  const root = document.documentElement;
  for (const token of THEME_TOKENS) root.style.removeProperty(token);
  root.style.removeProperty('color-scheme');
  if (origin.kind !== 'builtin') {
    for (const token of THEME_TOKENS) root.style.setProperty(token, theme.colors[token]);
    root.style.setProperty('color-scheme', theme.kind);
  }
  root.dataset.theme = id;
}

/** 把主题导出成主题文件，经下载链接交给浏览器 */
export function downloadTheme(theme: Theme): void {
  download(
    new Blob([`${JSON.stringify(fileOf(theme), null, 2)}\n`], { type: 'application/json' }),
    `${theme.name.replace(/[\\/:*?"<>|]/g, '-')}.json`,
  );
}

interface Appearance {
  /** 可选的主题：内置的、导入的、插件提供的 */
  themes: readonly ThemeEntry[];
  choice: Choice;
  /** 实际用着的：选中的不在了时是同深浅的偏中性 */
  shown: { dark: ThemeEntry; light: ThemeEntry; current: ThemeEntry };
  /** 插件主题最近一次没取到的原因 */
  pluginError?: Error;
  /** 重取插件主题 */
  retryPluginThemes(): void;
  choose(choice: Choice): void;
  size: Size;
  chooseSize(size: Size): void;
  importTheme(file: File): Promise<ImportResult>;
  removeImported(id: string): void;
  wallpaper: WallpaperControl;
}

const Context = createContext<Appearance | undefined>(undefined);

export function useAppearance(): Appearance {
  const appearance = useContext(Context);
  if (!appearance) throw new Error(tr('appearanceOutsideProvider'));
  return appearance;
}

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [initial] = useState(() => {
    const stored = readStored('appearance') as { size?: unknown; palettes?: unknown } | undefined;
    const size: Size = SIZES.find(each => each === stored?.size) ?? 'standard';
    return { choice: storedChoice(stored), size, cached: storedPalettes(stored?.palettes) };
  });
  const [choice, setChoice] = useState(initial.choice);
  const [size, chooseSize] = useState(initial.size);
  const [imported, setImported] = useState(storedImports);
  const latest = useRef(imported);
  // 文件读完才知道主题标识。只在并发读取期间记住每个标识最后一次成功导入或移除的先后。
  const imports = useRef({ next: 0, reading: 0, applied: new Map<string, number>() });
  const [version, refetch] = useReducer((n: number) => n + 1, 0);
  const plugin = useJson('/api/themes', parsePluginThemes, version);
  const systemDark = useMediaQuery('(prefers-color-scheme: dark)');
  const wallpaper = useWallpaper();

  useAdminRefresh('plugins.changed', refetch);

  const themes = useMemo(
    () => [...builtins(), ...imported, ...(plugin.value ?? initial.cached)],
    [imported, plugin.value, initial.cached],
  );
  const find = useCallback(
    (id: string, kind: ThemeKind) =>
      themes.find(entry => entry.id === id && entry.theme.kind === kind) ??
      (themes.find(entry => entry.id === DEFAULT_THEMES[kind]) as ThemeEntry),
    [themes],
  );
  const shown = useMemo(() => {
    const dark = find(choice.follow ? choice.dark : DEFAULT_THEMES.dark, 'dark');
    const light = find(choice.follow ? choice.light : DEFAULT_THEMES.light, 'light');
    const current = choice.follow ? (systemDark ? dark : light) : find(choice.theme, choice.kind);
    return { dark, light, current };
  }, [choice, find, systemDark]);

  const current = shown.current;
  useLayoutEffect(() => applyTheme(current), [current]);
  useLayoutEffect(() => {
    document.documentElement.dataset.size = size;
  }, [size]);

  // 首帧脚本读的：选择、界面大小，以及选中的、此刻在的非内置主题的令牌
  useEffect(() => {
    const chosen = choice.follow ? [shown.dark, shown.light] : [shown.current];
    const palettes = Object.fromEntries(
      chosen.filter(entry => entry.origin.kind !== 'builtin').map(entry => [entry.id, entry.theme]),
    );
    writeStored('appearance', { ...choice, palettes, size });
  }, [choice, shown, size]);

  const saveImports = useCallback((next: ThemeEntry[]) => {
    latest.current = next;
    setImported(next);
    writeStored(
      'themes',
      next.map(entry => fileOf(entry.theme)),
    );
  }, []);

  const importTheme = useCallback(
    async (file: File): Promise<ImportResult> => {
      if (file.size > THEME_FILE_MAX_BYTES) {
        return { ok: false, errors: [t('themeFileTooLarge', { kb: THEME_FILE_MAX_BYTES / 1024 })] };
      }
      const batch = imports.current;
      const order = ++batch.next;
      batch.reading++;
      try {
        let value: unknown;
        try {
          value = JSON.parse(await file.text());
        } catch {
          return { ok: false, errors: [t('themeFileNotJson')] };
        }
        const parsed = parseTheme(value);
        if (!parsed.ok) return parsed;
        const entry = importedEntry(parsed.theme);
        const replaced = latest.current.some(existing => existing.id === entry.id);
        if ((batch.applied.get(entry.id) ?? 0) < order) {
          batch.applied.set(entry.id, order);
          saveImports([...latest.current.filter(existing => existing.id !== entry.id), entry]);
        }
        return { ok: true, entry, replaced, issues: themeContrastIssues(parsed.theme) };
      } finally {
        if (--batch.reading === 0) batch.applied.clear();
      }
    },
    [saveImports],
  );

  const removeImported = useCallback(
    (id: string) => {
      const batch = imports.current;
      batch.applied.set(id, ++batch.next);
      saveImports(latest.current.filter(entry => entry.id !== id));
    },
    [saveImports],
  );

  const value = useMemo<Appearance>(
    () => ({
      themes,
      choice,
      shown,
      pluginError: plugin.error,
      retryPluginThemes: refetch,
      choose: setChoice,
      size,
      chooseSize,
      importTheme,
      removeImported,
      wallpaper,
    }),
    [themes, choice, shown, plugin.error, size, importTheme, removeImported, wallpaper],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
