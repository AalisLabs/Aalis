// ============================================================
// plan.ts — 渲染计划（纯函数层：源分类 / 画布定界 / 外壳文档 / 渲染请求）
//
// 引擎是无头浏览器，SVG 与 HTML 对它是同一件事——真正需要区分的只有
// 「画布怎么定界」：SVG 有 viewBox/width 的精确尺寸语义，直接算；
// HTML 交给排版引擎流式布局，宽度取参数、高度渲染后实测。
// 本文件零 IO 零浏览器依赖，全部可单测。
// ============================================================

import { unescape as percentDecode } from 'node:querystring';
import { isWebUrl } from '@aalis/api-storage';
import type { RenderRequest, RenderResource } from '@aalis/util-chromium';

export interface DrawCaps {
  /** HTML 模式与无宽度 SVG 的默认画布宽（px） */
  defaultWidth: number;
  /** 画布宽上限（px） */
  maxWidth: number;
  /** 画布总像素上限（width × height，防巨图拖垮渲染与投递） */
  maxPixels: number;
  /** 输入标记大小上限（字节） */
  maxSourceBytes: number;
  /** 截图缩放（deviceScaleFactor） */
  scale: number;
}

type SourceMode = 'svg' | 'html';

interface CanvasPlan {
  mode: SourceMode;
  /** 画布宽（CSS px，已 clamp） */
  width: number;
  /** 画布高：SVG 按尺寸语义先验可知；HTML 需渲染后实测 */
  height: number | 'auto';
  /** 外壳文档：离线渲染的入口 */
  html: string;
}

const clampInt = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, Math.floor(v)));

/**
 * 源分类：剥掉 BOM/空白/XML 序言/DOCTYPE/前导注释后，根元素是 <svg> 即 SVG 文档，
 * 否则一律按 HTML 片段处理（含"HTML 里嵌 SVG"的混合写法）。
 */
export function classifySource(source: string): SourceMode {
  let s = source.replace(/^﻿/, '');
  for (;;) {
    const t = s.trimStart();
    if (t.startsWith('<!--')) {
      const end = t.indexOf('-->');
      if (end < 0) break;
      s = t.slice(end + 3);
      continue;
    }
    if (/^<\?xml/i.test(t)) {
      const end = t.indexOf('?>');
      if (end < 0) break;
      s = t.slice(end + 2);
      continue;
    }
    if (/^<!doctype/i.test(t)) {
      const end = t.indexOf('>');
      if (end < 0) break;
      s = t.slice(end + 1);
      continue;
    }
    return /^<svg[\s/>]/i.test(t) ? 'svg' : 'html';
  }
  return 'html';
}

/** 从 SVG 根元素上解析尺寸语义（width/height 属性优先，viewBox 兜底）。 */
export function parseSvgCanvas(svg: string): { width?: number; height?: number; aspect?: number } {
  const root = svg.match(/<svg[^>]*>/i)?.[0] ?? '';
  const num = (attr: string): number | undefined => {
    // 只认纯数字与 px（em/%/pt 等相对单位对画布定界无意义，忽略走 viewBox）。
    // 属性名锚到属性边界：\b 会让 stroke-width="4" 命中 width（连字符是非单词字符），
    // 实测被当画布宽渲出 16×4800 竖条。
    const m = root.match(new RegExp(`(?:^|[\\s"'])${attr}\\s*=\\s*["']\\s*([0-9.]+)\\s*(?:px)?\\s*["']`, 'i'));
    const v = m ? Number(m[1]) : Number.NaN;
    return Number.isFinite(v) && v > 0 ? v : undefined;
  };
  const width = num('width');
  const height = num('height');
  const vb = root.match(/\bviewBox\s*=\s*["']\s*([-0-9.]+)[\s,]+([-0-9.]+)[\s,]+([0-9.]+)[\s,]+([0-9.]+)\s*["']/i);
  const vbW = vb ? Number(vb[3]) : Number.NaN;
  const vbH = vb ? Number(vb[4]) : Number.NaN;
  const aspect = Number.isFinite(vbW) && Number.isFinite(vbH) && vbW > 0 && vbH > 0 ? vbH / vbW : undefined;
  return { width, height, aspect };
}

/**
 * 画布定界：
 * - SVG：width/height 属性直取；只有 viewBox 时按纵横比配默认宽；都没有则默认宽配 3:2。
 *   （内联 SVG 不定界会随视口伸缩——实测坑，必须显式定死。）
 * - HTML：宽 = 请求宽或默认宽，高渲染后实测。
 * 全部经 maxWidth 与 maxPixels 收口。
 */
export function resolveCanvas(source: string, requestedWidth: number | undefined, caps: DrawCaps): CanvasPlan {
  const mode = classifySource(source);
  const reqW = requestedWidth && requestedWidth > 0 ? requestedWidth : undefined;

  let width: number;
  let height: number | 'auto';
  if (mode === 'svg') {
    const c = parseSvgCanvas(source);
    if (c.width && c.height) {
      width = clampInt(reqW ?? c.width, 16, caps.maxWidth);
      height = Math.max(16, Math.round(width * (c.height / c.width)));
    } else {
      const aspect = c.aspect ?? 2 / 3;
      width = clampInt(reqW ?? caps.defaultWidth, 16, caps.maxWidth);
      height = Math.max(16, Math.round(width * aspect));
    }
    // 总像素收口：等比缩小；窄边到了下限 16 的，长边按余下的像素再收
    if (width * height > caps.maxPixels) {
      const k = Math.sqrt(caps.maxPixels / (width * height));
      width = Math.max(16, Math.floor(width * k));
      height = Math.max(16, Math.min(Math.floor(height * k), Math.floor(caps.maxPixels / width)));
      width = Math.min(width, Math.floor(caps.maxPixels / height));
    }
  } else {
    width = clampInt(reqW ?? caps.defaultWidth, 16, caps.maxWidth);
    height = 'auto';
  }

  return { mode, width, height, html: buildShell(source, mode, width, height) };
}

/**
 * 外壳文档：body 归零边距；SVG 模式用定宽定高容器把根 SVG 撑满（杜绝随视口伸缩）；
 * HTML 模式定宽、高度自流（最低 16）。字体栈兜底中文与 emoji（macOS 自带；Linux 需装 Noto CJK 与 Noto Color Emoji，
 * 见 docs/plugins/plugin-draw.md「系统依赖」；模型可在标记内自定覆盖）。写明图标，不写的话浏览器自己会要 favicon.ico，混进页面要过的
 * 网址里。
 */
export function buildShell(source: string, mode: SourceMode, width: number, height: number | 'auto'): string {
  const head = '<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><style>';
  const base =
    'html,body{margin:0;padding:0}' +
    'body{font-family:"PingFang SC","Hiragino Sans GB","Noto Sans CJK SC","Apple Color Emoji",sans-serif}';
  if (mode === 'svg') {
    return (
      `${head}${base}` +
      `#aalis-draw{width:${width}px;height:${height}px;overflow:hidden}` +
      `#aalis-draw>svg{display:block;width:100%;height:100%}</style></head>` +
      `<body><div id="aalis-draw">${source}</div></body></html>`
    );
  }
  return (
    `${head}${base}` +
    `#aalis-draw{width:${width}px;min-height:16px}</style></head>` +
    `<body><div id="aalis-draw">${source}</div></body></html>`
  );
}

/** 外壳文档的网址：保留域名下的 https 网址，离线渲染只响应它与引用的图、其余请求一律中止 */
export const DRAW_ENTRY = 'https://draw.invalid/';

/** 第 i 张（从 0 起）引用的图在 source 里的写法；它的网址是这个写法接在外壳文档的网址后面 */
export const imageName = (i: number): string => `img${i + 1}`;

/**
 * 交给离线渲染库的请求：资源是外壳文档与引用的图；量 #aalis-draw 的框截图。
 * HTML 模式视口先按 600 高排版，量高后按像素上限限高（maxPixels ÷ 宽）；SVG 模式视口与限高都是定好的画布高。
 * signal 是工具执行器给这次调用的中止信号，中止时渲染随之停下
 */
export function renderRequest(
  plan: CanvasPlan,
  scale: number,
  maxPixels: number,
  signal?: AbortSignal,
  images: readonly RenderResource[] = [],
): RenderRequest {
  const fixed = plan.height === 'auto' ? null : plan.height;
  return {
    entry: DRAW_ENTRY,
    resources: new Map([
      [DRAW_ENTRY, { body: new TextEncoder().encode(plan.html), contentType: 'text/html; charset=utf-8' }],
      ...images.map((image, i) => [DRAW_ENTRY + imageName(i), image] as const),
    ]),
    viewport: { width: plan.width, height: fixed ?? 600, deviceScaleFactor: scale },
    clip: { kind: 'element', selector: '#aalis-draw', maxHeight: fixed ?? Math.floor(maxPixels / plan.width) },
    signal,
  };
}

/**
 * 页面要过的网址与给的图对照：source 里用了没给的抛错（画里会缺图），给了没用上的交回一句 warnings。source 里写的地址除了 img1、img2
 * 这几个都没给；外链（别的主机的 http、https 网址）不算，照旧拦下、缺着画：外链的字体与样式缺了也画得出
 */
export function checkImages(request: RenderRequest, requested: readonly string[]): string[] {
  const shell = new TextDecoder().decode(request.resources.get(DRAW_ENTRY)?.body);
  // 接在外壳文档网址后面的写回 source 里的样子。本机的绝对路径与相对地址落在同一个网址上，开头有没有斜杠看 source
  const written = (url: string) => {
    if (!url.startsWith(DRAW_ENTRY)) return url;
    const path = percentDecode(url.slice(DRAW_ENTRY.length - 1));
    const absolute = shell
      .split(path)
      .slice(0, -1)
      .some(before => !/[\w.]$/.test(before));
    return absolute ? path : path.slice(1);
  };
  const missing = requested.filter(
    url => !request.resources.has(url) && (url.startsWith(DRAW_ENTRY) || !isWebUrl(url)),
  );
  if (missing.length > 0) {
    throw new Error(
      `source 里用了没给的：${missing.map(written).join('、')}。会话里的图把引用写进 images，source 里按次序写成 img1、img2（这次给了 ${request.resources.size - 1} 张）`,
    );
  }
  const unused = [...request.resources.keys()].filter(url => !requested.includes(url));
  return unused.length > 0 ? [`${unused.map(written).join('、')} 给了却没有用上，source 里没有画到。`] : [];
}
