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
  // 甘特图已完成的几条、饼图上的字与描边：缺省的浅灰与黑色只合浅色主题
  doneTaskBkgColor: '--color-bg-side',
  pieSectionTextColor: '--color-bg',
  pieStrokeColor: '--color-bg',
  pieOuterStrokeColor: '--color-bg',
  // 饼图各块照缺省从上面几样底色推，相邻的分不清。Mermaid 十二块一轮
  ...Object.fromEntries(Array.from({ length: 12 }, (_, n) => [`pie${n + 1}`, `--color-chart-${(n % 6) + 1}`])),
};

function themeVariables() {
  const style = getComputedStyle(document.documentElement);
  // 扇区缺省是半透明的，混进底色之后上面的字看不清
  const variables: Record<string, string | boolean> = { darkMode: style.colorScheme === 'dark', pieOpacity: '1' };
  for (const [name, token] of Object.entries(THEME_TOKENS)) {
    const value = style.getPropertyValue(token).trim();
    if (value) variables[name] = value;
  }
  return variables;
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

/** 图里的字能用来排版的标签，别的照字面显示。大写的多半是泛型（`List<B>`） */
const LAYOUT_TAGS =
  /^(?:a|b|big|[bB][rR]|center|code|del|div|em|font|h[1-6]|hr|i|ins|kbd|li|mark|ol|p|pre|s|small|span|strong|sub|sup|table|tbody|td|th|thead|tr|tt|u|ul)$/;
/** 一处注记（`<<interface>>`）、一个标签，或只有小于号；箭头的开头与方块图的 `<[` 是图的写法，不算 */
const TAGS =
  /<<[^<>="'\n]+>>|<(?:\/?([a-z][\w-]*)(?:\s+[\w:-]+=(?:"[^"]*"|'[^']*'|[^\s"'<>]+))*\s*\/?>|(?![-.|[]|==))/gi;

/**
 * 图里的字照写的显示：里面有小于号的 Mermaid 当 HTML 净化，`i<n` 从小于号起当成标签丢掉；标题净化过又当纯文字写，`<`、`>`、`&`
 * 显示成 `&lt;` 这样。把小于号换成 Mermaid 自己的编号（`#lt;`）
 */
const asWritten = (chart: string) =>
  chart.replace(TAGS, (text, tag = '') =>
    text.startsWith('<<') || LAYOUT_TAGS.test(tag) ? text : `#lt;${text.slice(1).replaceAll('"', '#quot;')}`,
  );

/** 画一张图，回图片的地址 */
async function draw(source: string): Promise<string> {
  const chart = asWritten(source);
  const mermaid = await load();
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    // 图里的字不带图片：Mermaid 等它们各自取到或出错，没有时限，而懒加载又不排版的浏览器一直不去取；图是排着队一张一张画的，
    // 后面的都画不出
    dompurifyConfig: { FORBID_TAGS: ['style', 'img'] },
    // 图自己写的配置改不了的，加在 Mermaid 原有的几项上
    secure: ['dompurifyConfig'],
    // 标签是装在量好的框里的 HTML：图片里排字的倍率与框架里不同，字宽差一点时不裁掉
    themeCSS: 'foreignObject { overflow: visible }',
    theme: 'base',
    themeVariables: themeVariables(),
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
