import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLatestRequest } from './requests';
import { readRecord, readStored, writeRecord, writeStored } from './storage';

// 壁纸：铺在会话与新会话页各栏后面的一张图，上面盖一层主题的底色（外壳写变量，Shell.css 用它们画）。与主题分开选：换主题时图
// 不变，盖的底色跟着主题换。图与显露程度存本浏览器，各存各的：改程度碰不到存着的图，别的标签页刚换上、移除了的不会被写回去

/**
 * 显露程度：主区盖的那层底色的不透明度（百分数）；图标栏与两侧的字小而密，透出的只有主区的一半。按最不利的图（浅色主题配纯黑、
 * 深色主题配纯白）算，内置主题上正文在每一档都过 4.5 的对比度（悬停着的次要按钮上的除外）；直接写在底上的，适中另保住次要字，
 * 淡另保住弱化字、链接与状态字
 */
export const WALLPAPER_VEILS = { faint: 92, medium: 85, strong: 75 } as const;
export type WallpaperLevel = keyof typeof WALLPAPER_VEILS;
export const sideVeil = (level: WallpaperLevel) => (100 + WALLPAPER_VEILS[level]) / 2;

const IMAGE = 'wallpaper';
const LEVEL = 'wallpaperLevel';

function storedLevel(): WallpaperLevel {
  const stored = String(readStored(LEVEL));
  return Object.hasOwn(WALLPAPER_VEILS, stored) ? (stored as WallpaperLevel) : 'medium';
}

/** 读出选的文件，与原来的文件脱开（之后改了、删了都不影响）；读不了或浏览器认不出里面的图片时为 undefined */
async function readImage(file: File): Promise<Blob | undefined> {
  let url: string | undefined;
  try {
    const blob = new Blob([await file.arrayBuffer()], { type: file.type });
    url = URL.createObjectURL(blob);
    const image = new Image();
    image.src = url;
    await image.decode();
    return blob;
  } catch {
    return undefined;
  } finally {
    if (url) URL.revokeObjectURL(url);
  }
}

export interface WallpaperControl {
  /** 铺着的图的地址；没设壁纸时没有 */
  url?: string;
  level: WallpaperLevel;
  /** 正在读选的文件：这期间不能再选、不能移除，免得与读完换上的图互相盖掉 */
  reading: boolean;
  /** 最近一次选的文件里浏览器认不出图片，没有换 */
  unreadable: boolean;
  /** 铺着的（移除了的是没有图）没存下：重新打开页面、换语言重建界面之后是原来存着的 */
  unsaved: boolean;
  chooseLevel(level: WallpaperLevel): void;
  /** 换成选的文件里的图 */
  choose(file: File): void;
  remove(): void;
}

export function useWallpaper(): WallpaperControl {
  const [url, setUrl] = useState<string>();
  const [level, setLevel] = useState(storedLevel);
  const [reading, setReading] = useState(false);
  const [unreadable, setUnreadable] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  // 取回、换上、移除共用一个代次：只认最后一次，界面卸下之后都不认。读选的文件另用一个：读完换不成时，存着的照样取回来铺上
  const beginChange = useLatestRequest();
  const beginRead = useLatestRequest();
  useEffect(() => {
    const current = beginChange();
    void readRecord(IMAGE).then(stored => {
      if (current() && stored instanceof Blob) setUrl(URL.createObjectURL(stored));
    });
  }, [beginChange]);
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);

  const chooseLevel = useCallback((next: WallpaperLevel) => {
    setLevel(next);
    writeStored(LEVEL, next);
  }, []);
  const change = useCallback(
    async (image?: Blob) => {
      const current = beginChange();
      setUrl(image && URL.createObjectURL(image));
      setUnreadable(false);
      setUnsaved(false);
      const saved = await writeRecord(IMAGE, image);
      if (current()) setUnsaved(!saved);
    },
    [beginChange],
  );
  const choose = useCallback(
    async (file: File) => {
      const current = beginRead();
      setReading(true);
      const image = await readImage(file);
      if (!current()) return;
      setReading(false);
      if (image) await change(image);
      else setUnreadable(true);
    },
    [beginRead, change],
  );
  const remove = useCallback(() => void change(), [change]);
  return useMemo(
    () => ({ url, level, reading, unreadable, unsaved, chooseLevel, choose, remove }),
    [url, level, reading, unreadable, unsaved, chooseLevel, choose, remove],
  );
}
