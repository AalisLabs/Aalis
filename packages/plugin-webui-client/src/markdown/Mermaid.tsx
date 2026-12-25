/// <reference types="vite/client" />
import { BUILTIN_THEMES, DEFAULT_THEMES } from '@aalis/api-webui';
import { createContext, memo, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { Button } from '../components/Button';
import { tr } from '../language';
import { readStored, writeStored } from '../storage';
// 单独打包、只要地址的脚本，Vite 只有给 Worker 的这一种写法
import frameScript from './mermaid-frame?worker&url';

// Mermaid 图：用到时才加载。图的源码来自模型与工具输出，不可信，能自带样式、链接与图片地址，所以不进页面：
// - 在一个看不见的框架里画（要真的排版才量得出尺寸），Mermaid 也在框架里跑：图的样式只管得到框架里；框架的内容策略只放行
//   前端自己的脚本与内联的样式，图片节点与样式里写的地址都不取。
// - 画好的 SVG 当一张图片显示：浏览器里当图片的 SVG 不跑脚本、不取外面的东西，链接点不了，样式出不了这张图。
// - 框架与页面在同一个线程上，画的途中停不下来。源码里一个很大的数就能让 Mermaid 画不完，把页面卡死，所以正在画的记在浏览器里：
//   再打开时那张先不画，显示源码，由人点了再画。
// 颜色与字体每次渲染时从当前主题取，换主题后重画。图自己选的配色不作数：Mermaid 照它写的几种推别的，推出来的常有字与底一个颜色的。给某个
// 框、某条线、某一段单独写的照它写的，它们多半配着白底黑字写：深色主题下这样的图整张按浅色主题画、垫浅色的底
// 所在的消息还在输出时源码没写完，只显示源码，输出完再画

/** 所在的消息正在输出 */
export const Streaming = createContext(false);

interface ChartConfig {
  xyChart?: { showDataLabelOutsideBar?: boolean };
}

interface MermaidApi {
  /** 两种颜色混成一种，写成十六进制；percent 是头一种占多少 */
  mix(color: string, other: string, percent: number): string;
  /** 写错的抛错；config 是图自己写的配置 */
  parse(source: string): Promise<{ config: ChartConfig }>;
  /** 照这份配置画一张图，交回 SVG */
  render(source: string, config: Record<string, unknown>): Promise<string>;
}

const FRAME_POLICY = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'";

/** 装着的画图框架；脚本取不到时撤掉，下一次画图重新加载 */
let loading: Promise<MermaidApi> | undefined;
const load = () => {
  loading ??= new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.className = 'mermaid-frame';
    frame.srcdoc = `<meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}"><script type="module" src="${frameScript}"></script>`;
    frame.onload = () => {
      const { mermaid } = frame.contentWindow as Window & { mermaid?: MermaidApi };
      if (mermaid) {
        resolve(mermaid);
        return;
      }
      frame.remove();
      loading = undefined;
      reject(new Error(tr('mermaidNotLoaded')));
    };
    document.body.append(frame);
  });
  return loading;
};

/** 图里的颜色 → 取值的令牌 */
const THEME_TOKENS = {
  background: '--color-bg',
  primaryColor: '--color-surface-raised',
  primaryTextColor: '--color-text',
  primaryBorderColor: '--color-border-control',
  secondaryColor: '--color-bg-side',
  tertiaryColor: '--color-bg',
  // 分组框与备注的边、时序图里正在处理的一段的边：缺省的从底色推，贴着图底看不出
  tertiaryBorderColor: '--color-border-control',
  noteBorderColor: '--color-border-control',
  activationBorderColor: '--color-border-control',
  lineColor: '--color-text-2',
  textColor: '--color-text',
  noteBkgColor: '--color-bg-side',
  noteTextColor: '--color-text',
  // 甘特图已完成的、进行中的、关键的几条，排除的日子，竖线标记，带链接的任务的字，与饼图上的字与描边：缺省的是写死的颜色、只合
  // 浅色主题，进行中的是把主色再调亮、在浅色主题下成了白的
  doneTaskBkgColor: '--color-bg-side',
  activeTaskBkgColor: '--color-accent-subtle',
  activeTaskBorderColor: '--color-accent-text',
  critBkgColor: '--color-danger-subtle',
  critBorderColor: '--color-danger-text',
  excludeBkgColor: '--color-fill-2',
  vertLineColor: '--color-accent-text',
  taskTextClickableColor: '--color-text',
  pieSectionTextColor: '--color-bg',
  pieStrokeColor: '--color-bg',
  pieOuterStrokeColor: '--color-bg',
  // 时序图的编号，底下的圆是正文色：缺省的是线色的反色
  sequenceNumberColor: '--color-bg',
  // 架构图的分组框：缺省是黑色
  archGroupBorderColor: '--color-border-control',
  // 事件图的泳道与白底的框：缺省是近白的底与边。框的底留着缺省的浅色，里面的字见 themeCSS
  emSwimlaneBackgroundOdd: '--color-bg-side',
  emSwimlaneBackgroundStroke: '--color-border-control',
  emUiStroke: '--color-border-control',
  // 饼图各块照缺省从上面几样底色推，相邻的分不清
  ...Object.fromEntries([1, 2, 3, 4, 5, 6].map(n => [`pie${n}`, `--color-chart-${n}`])),
};

/** 由浏览器写成 rgb：主题收的写法比 Mermaid 认的多（如不带百分号的 hsl） */
const toRgb = (color: string) => Object.assign(new Option().style, { color }).color;

/** 主题里的颜色，take 取一个令牌的值 */
const themeColors = (take: (token: string) => string): Record<string, string> =>
  Object.fromEntries(
    Object.entries(THEME_TOKENS)
      .map(([name, token]) => [name, toRgb(take(token))])
      .filter(([, color]) => color),
  );

/** 交给 Mermaid 的颜色，没给的由它从这些推 */
function themeVariables(
  { mix }: MermaidApi,
  colors: Record<string, string>,
  darkMode: boolean,
  { xyChart }: ChartConfig,
) {
  const mixed: Record<string, string> = {};
  // 各图的颜色十二种一轮（维恩图与提交图八种），图表色只有六种
  for (let n = 0; n < 12; n++) {
    const color = colors[`pie${(n % 6) + 1}`];
    // 饼图的后六块各与正文色对半调。离底色更远，上面的字（底色）更清楚
    if (n >= 6) mixed[`pie${n + 1}`] = mix(color, colors.textColor, 50);
    // 维恩图的圈，圈里的字由它推
    mixed[`venn${n + 1}`] = color;
    // 色阶（思维导图、时间线、看板、树图、雷达图）与提交图的分支，既当线又当字的底：往图底调淡，线与上面的正文色都看得清。
    // 缺省的在深色主题下是黑底或黑字
    mixed[`cScale${n}`] = mixed[`git${n}`] = mix(color, colors.background, 40);
    mixed[`cScaleLabel${n}`] = mixed[`gitBranchLabel${n}`] = colors.textColor;
    // 时间线各块的底边、提交图里突出的提交：缺省的是上面这几种的反色
    mixed[`cScaleInv${n}`] = mixed[`gitInv${n}`] = color;
  }
  const { background, primaryColor, primaryBorderColor, textColor } = colors;
  return {
    darkMode,
    // 扇区缺省是半透明的，混进底色之后上面的字看不清
    pieOpacity: '1',
    ...colors,
    ...mixed,
    // 这三种图的颜色各收在一项里，没给的取 Mermaid 写死的缺省，不看上面的
    xyChart: {
      backgroundColor: background,
      titleColor: textColor,
      // 写在柱里的数，与饼图扇区上的字一样用底色
      dataLabelColor: xyChart?.showDataLabelOutsideBar ? textColor : background,
      xAxisTitleColor: textColor,
      xAxisLabelColor: textColor,
      xAxisTickColor: textColor,
      xAxisLineColor: textColor,
      yAxisTitleColor: textColor,
      yAxisLabelColor: textColor,
      yAxisTickColor: textColor,
      yAxisLineColor: textColor,
      // 几组柱与线各取一种，逗号分开；变量的写法里可能带逗号，经 mix 写成十六进制
      plotColorPalette: [1, 2, 3, 4, 5, 6].map(n => mix(colors[`pie${n}`], colors.background, 100)).join(),
    },
    treeView: { labelColor: textColor, lineColor: primaryBorderColor },
    packet: {
      titleColor: textColor,
      startByteColor: textColor,
      endByteColor: textColor,
      labelColor: textColor,
      blockFillColor: primaryColor,
      blockStrokeColor: primaryBorderColor,
    },
  };
}

/** 当前主题：<html data-theme> 或写在它内联样式上的令牌（导入与插件提供的主题）变了就重画 */
function useTheme(): string {
  return useSyncExternalStore(
    listener => {
      const observer = new MutationObserver(listener);
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
      return () => observer.disconnect();
    },
    () => `${document.documentElement.getAttribute('data-theme')}|${document.documentElement.getAttribute('style')}`,
  );
}

/** Mermaid 写死成黑、深灰的线与箭头 */
const HARD_STROKES = ['black', ...['000', '000000', '444444'].map(hex => `#${hex}`)].map(
  color => `[stroke='${color}']`,
);

/** 正在画的图何时开画，一张一项，几个标签页共用。画的途中页面卡死、被关掉了，它就留着 */
const drawing = (chart: string) => `mermaid-drawing.${chart}`;
/** 画了这么多毫秒还没画完的算没画成，不到的可能是别的标签页正在画 */
const STUCK_MS = 5_000;
const isStuck = (chart: string) => Date.now() - Number(readStored(drawing(chart))) > STUCK_MS;

/** 前面的图画完了。各张的配置不一样，而 Mermaid 只有一份配置，画的途中也在读：一张画完才画下一张 */
let drawn: Promise<unknown> = Promise.resolve();
/** 排着队画一张图，回图片的地址。上次没画完的不画、不回，人点了要画的（isAsked）照画 */
function draw(chart: string, isAsked: boolean): Promise<string | undefined> {
  const url = drawn.then(async () => {
    // 轮到了才看：这个标签页先前开画的都画完、记录都删了，留着的是别处的
    if (!isAsked && isStuck(chart)) return;
    const mermaid = await load();
    writeStored(drawing(chart), Date.now());
    return toImage(mermaid, chart).finally(() => writeStored(drawing(chart), undefined));
  });
  drawn = url.catch(() => {});
  return url;
}

/** 默认的浅色主题 */
const LIGHT: Record<string, string> = BUILTIN_THEMES[DEFAULT_THEMES.light].colors;

/**
 * 颜色配着白底写的：自己写了样式、选了主题、圈出了一段的，与 Mermaid 写死了颜色的 C4 图、Wardley 图。只看源码里有没有这些词，认多了
 * 只是那张图是浅色的
 */
const COLORED = /style|classDef|theme|color|^\s*(?:(?:rect|box)\s|C4|wardley)/im;

async function toImage(mermaid: MermaidApi, chart: string): Promise<string> {
  const { config } = await mermaid.parse(chart);
  const page = getComputedStyle(document.documentElement);
  const isDark = page.colorScheme === 'dark';
  const isOnLight = isDark && COLORED.test(chart);
  const colors = themeColors(token => (isOnLight ? LIGHT[token] : page.getPropertyValue(token)));
  const svg = await mermaid.render(chart, settings(mermaid, colors, isDark && !isOnLight, config));
  return imageUrl(svg, isOnLight ? colors.background : '');
}

function settings(mermaid: MermaidApi, colors: Record<string, string>, darkMode: boolean, config: ChartConfig) {
  const { background, textColor, lineColor, primaryBorderColor } = colors;
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    // 图里的字不带图片：Mermaid 等它们各自取到或出错，没有时限，而懒加载又不排版的浏览器一直不去取；图是排着队一张一张画的，
    // 后面的都画不出
    dompurifyConfig: { FORBID_TAGS: ['style', 'img'] },
    // 图自己写的配置改不了的，加在 Mermaid 原有的几项上
    secure: ['dompurifyConfig', 'theme', 'themeVariables', 'themeCSS'],
    themeCSS: [
      // 跟着字色走的线（甘特图的刻度）与没给颜色的字，当图片显示时没有页面的颜色可用
      `& { color: ${textColor} }`,
      // 事件图的框是写死的浅色，深色主题下里面的字也用深的
      `.em-box { color: ${LIGHT['--color-text']} }`,
      // 标签是装在量好的框里的 HTML：图片里排字的倍率与框架里不同，字宽差一点时不裁掉
      'foreignObject { overflow: visible }',
      `:is(${HARD_STROKES}) { stroke: ${lineColor} }`,
      // 方块图的分组：缺省把边调到两成
      `.node .composite { stroke: ${primaryBorderColor} }`,
      // 提交图里挑拣来的提交：圆是字的颜色，里面的图标写死成白的
      `.commit-cherry-pick:is([fill], [stroke]) { fill: ${background}; stroke: ${background} }`,
    ].join('\n'),
    theme: 'base',
    themeVariables: themeVariables(mermaid, colors, darkMode, config),
    // C4 图的字写死成白的，这几种框的底缺省太浅
    c4: Object.fromEntries(
      ['', 'db_', 'queue_'].flatMap(shape => [
        [`component_${shape}bg_color`, colors.pie1],
        [`external_system_${shape}bg_color`, lineColor],
        [`external_container_${shape}bg_color`, lineColor],
        [`external_component_${shape}bg_color`, lineColor],
      ]),
    ),
    fontFamily: getComputedStyle(document.body).fontFamily,
  };
}

/** 画好的 SVG 写成能单独当图片的 data: 地址；paper 是另垫的底，没给的透出界面的 */
function imageUrl(html: string, paper: string): string {
  const svg = new DOMParser().parseFromString(html, 'text/html').querySelector('svg') as SVGSVGElement;
  svg.style.background = paper;
  // 图自己写的宽是 100%，当图片时没有外面可比：按画布的大小给
  const [, , width, height] = (svg.getAttribute('viewBox') ?? '').split(' ');
  svg.setAttribute('width', width);
  svg.setAttribute('height', height);
  // HTML 标签上写着的 xmlns 解析后是普通属性，写成 XML 时会与元素自己的重一份，整张图就读不出
  for (const element of svg.querySelectorAll('[xmlns]')) element.removeAttribute('xmlns');
  return `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
}

export const Mermaid = memo(function Mermaid({ chart }: { chart: string }) {
  const theme = useTheme();
  const streaming = useContext(Streaming);
  const [result, setResult] = useState<{ url: string } | { error: string; canRetry?: boolean }>();
  /** 人点了要画 */
  const [isAsked, setIsAsked] = useState(false);

  useEffect(() => {
    if (streaming) return;
    let stale = false;
    draw(chart, isAsked).then(
      url => {
        if (!stale) setResult(url ? { url } : { error: tr('mermaidStuck'), canRetry: true });
      },
      (error: Error) => {
        if (!stale) setResult({ error: error.message });
      },
    );
    return () => {
      stale = true;
    };
  }, [chart, theme, streaming, isAsked]);

  if (result && 'url' in result) {
    return (
      <div className="markdown-mermaid">
        {/* 替代文字是源码：图里的字都在里面 */}
        <img src={result.url} alt={chart} onError={() => setResult({ error: tr('mermaidUnreadable') })} />
      </div>
    );
  }
  return (
    <div className="markdown-mermaid">
      {result && (
        <p className="markdown-mermaid-error">
          {tr('mermaidFailed', { error: result.error })}
          {result.canRetry && (
            <Button
              variant="text"
              onClick={() => {
                setResult(undefined);
                setIsAsked(true);
              }}
            >
              {tr('retry')}
            </Button>
          )}
        </p>
      )}
      <pre>
        <code>{chart}</code>
      </pre>
    </div>
  );
});
