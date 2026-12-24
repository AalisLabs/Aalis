/// <reference types="vite/client" />
import { createContext, memo, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { tr } from '../language';
// 单独打包、只要地址的脚本，Vite 只有给 Worker 的这一种写法
import frameScript from './mermaid-frame?worker&url';

// Mermaid 图：用到时才加载。图的源码来自模型与工具输出，不可信，能自带样式、链接与图片地址，所以不进页面：
// - 在一个看不见的框架里画（要真的排版才量得出尺寸），Mermaid 也在框架里跑：图的样式只管得到框架里；框架的内容策略只放行
//   前端自己的脚本与内联的样式，图片节点与样式里写的地址都不取。
// - 画好的 SVG 当一张图片显示：浏览器里当图片的 SVG 不跑脚本、不取外面的东西，链接点不了，样式出不了这张图。
// 颜色与字体每次渲染时从当前主题取，换主题后重画。所在的消息还在输出时源码没写完，只显示源码，输出完再画

/** 所在的消息正在输出 */
export const Streaming = createContext(false);

interface MermaidApi {
  /** 两种颜色混成一种，写成十六进制；percent 是头一种占多少 */
  mix(color: string, other: string, percent: number): string;
  initialize(config: Record<string, unknown>): void;
  parse(source: string): Promise<unknown>;
  render(id: string, source: string): Promise<{ svg: string }>;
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
  lineColor: '--color-text-2',
  textColor: '--color-text',
  noteBkgColor: '--color-bg-side',
  noteTextColor: '--color-text',
  // 甘特图已完成的、关键的几条，排除的日子，竖线标记，带链接的任务的字，与饼图上的字与描边：缺省的是写死的颜色，只合浅色主题
  doneTaskBkgColor: '--color-bg-side',
  critBkgColor: '--color-danger-subtle',
  critBorderColor: '--color-danger-text',
  excludeBkgColor: '--color-fill-2',
  vertLineColor: '--color-accent-text',
  taskTextClickableColor: '--color-text',
  pieSectionTextColor: '--color-bg',
  pieStrokeColor: '--color-bg',
  pieOuterStrokeColor: '--color-bg',
  // 架构图的分组框：缺省是黑色
  archGroupBorderColor: '--color-border-control',
  // 事件图的泳道与白底的框：缺省是近白的底与边。框里的字是黑的，框的底留着缺省的浅色
  emSwimlaneBackgroundOdd: '--color-bg-side',
  emSwimlaneBackgroundStroke: '--color-border-control',
  emUiStroke: '--color-border-control',
  // 饼图各块照缺省从上面几样底色推，相邻的分不清
  ...Object.fromEntries([1, 2, 3, 4, 5, 6].map(n => [`pie${n}`, `--color-chart-${n}`])),
};

function themeVariables({ mix }: MermaidApi) {
  const style = getComputedStyle(document.documentElement);
  // 扇区缺省是半透明的，混进底色之后上面的字看不清
  const variables: Record<string, string> = { pieOpacity: '1' };
  for (const [name, token] of Object.entries(THEME_TOKENS)) {
    // 主题收的写法比 Mermaid 认的多（如不带百分号的 hsl），由浏览器写成 rgb
    const { color } = Object.assign(new Option().style, { color: style.getPropertyValue(token) });
    if (color) variables[name] = color;
  }
  // 各图的颜色十二种一轮（维恩图与提交图八种），图表色只有六种
  for (let n = 0; n < 12; n++) {
    const color = variables[`pie${(n % 6) + 1}`];
    // 饼图的后六块各与正文色对半调。离底色更远，上面的字（底色）更清楚
    if (n >= 6) variables[`pie${n + 1}`] = mix(color, variables.textColor, 50);
    // 维恩图的圈，圈里的字由它推
    variables[`venn${n + 1}`] = color;
    // 色阶（思维导图、时间线、看板、树图、雷达图）与提交图的分支，既当线又当字的底：往图底调淡，线与上面的正文色都看得清。
    // 缺省的在深色主题下是黑底或黑字
    variables[`cScale${n}`] = variables[`git${n}`] = mix(color, variables.background, 40);
    variables[`cScaleLabel${n}`] = variables[`gitBranchLabel${n}`] = variables.textColor;
    // 时间线各块的底边、提交图里突出的提交：缺省的是上面这几种的反色
    variables[`cScaleInv${n}`] = variables[`gitInv${n}`] = color;
  }
  const { background, primaryColor, primaryBorderColor, textColor } = variables;
  return {
    ...variables,
    textColor,
    darkMode: style.colorScheme === 'dark',
    // 这三种图的颜色各收在一项里，没给的取 Mermaid 写死的缺省，不看上面的
    xyChart: {
      backgroundColor: background,
      titleColor: textColor,
      // 写在柱里的数，与饼图扇区上的字一样用底色；写在柱外的见 themeCSS
      dataLabelColor: background,
      xAxisTitleColor: textColor,
      xAxisLabelColor: textColor,
      xAxisTickColor: textColor,
      xAxisLineColor: textColor,
      yAxisTitleColor: textColor,
      yAxisLabelColor: textColor,
      yAxisTickColor: textColor,
      yAxisLineColor: textColor,
      // 几组柱与线各取一种，逗号分开；变量的写法里可能带逗号，经 mix 写成十六进制
      plotColorPalette: [1, 2, 3, 4, 5, 6].map(n => mix(variables[`pie${n}`], background, 100)).join(),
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

/** 画一张图，回图片的地址 */
async function draw(chart: string): Promise<string> {
  const mermaid = await load();
  const variables = themeVariables(mermaid);
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    // 图里的字不带图片：Mermaid 等它们各自取到或出错，没有时限，而懒加载又不排版的浏览器一直不去取；图是排着队一张一张画的，
    // 后面的都画不出
    dompurifyConfig: { FORBID_TAGS: ['style', 'img'] },
    // 图自己写的配置改不了的，加在 Mermaid 原有的几项上
    secure: ['dompurifyConfig'],
    themeCSS: [
      // 标签是装在量好的框里的 HTML：图片里排字的倍率与框架里不同，字宽差一点时不裁掉
      'foreignObject { overflow: visible }',
      // 坐标图里的数，写在柱外的（竖着的柱在上面，横着的在右边）底下是图底
      `.plot text:is([dominant-baseline=auto], [text-anchor=start]) { fill: ${variables.textColor} }`,
    ].join('\n'),
    theme: 'base',
    themeVariables: variables,
    fontFamily: getComputedStyle(document.body).fontFamily,
  });
  await mermaid.parse(chart);
  // Mermaid 一张一张地画，开画时先清掉同一个 id 上次画坏留下的
  const { svg } = await mermaid.render('chart', chart);
  return imageUrl(svg);
}

/** 画好的 SVG 写成能单独当图片的 data: 地址 */
function imageUrl(html: string): string {
  const svg = new DOMParser().parseFromString(html, 'text/html').querySelector('svg') as SVGSVGElement;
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
  const [result, setResult] = useState<{ url: string } | { error: string }>();

  useEffect(() => {
    if (streaming) return;
    let stale = false;
    draw(chart).then(
      url => {
        if (!stale) setResult({ url });
      },
      (error: Error) => {
        if (!stale) setResult({ error: error.message });
      },
    );
    return () => {
      stale = true;
    };
  }, [chart, theme, streaming]);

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
      {result && <p className="markdown-mermaid-error">{tr('mermaidFailed', { error: result.error })}</p>}
      <pre>
        <code>{chart}</code>
      </pre>
    </div>
  );
});
