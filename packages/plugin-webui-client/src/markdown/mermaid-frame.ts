import DOMPurify, { type Config } from 'dompurify';
import { mix, toHex } from 'khroma';
import mermaid from 'mermaid';

// 画图的框架里跑的脚本，单独打包：把 Mermaid 交给外面的 Mermaid.tsx。
//
// 图里的字照写的显示。Mermaid 把每一段字净化成 HTML 再拿去各处用，走样的有三处，都在它交出去的那一步改：
// - 交给净化时，`i<n` 从小于号起当成标签丢掉。这时的只是字，没有图的写法：不是排版标签的小于号先写成 `&lt;`
// - 写成 SVG 的文字、交给 KaTeX 时，那里不认 HTML，`&lt;` 原样显示或报错：先解开。解开的当文字用，不会成为标签

/** 排版用的标签。大写的多半是泛型（`List<B>`）或组件 */
const LAYOUT =
  /^(?:a|b|big|center|code|del|div|em|font|h[1-6]|i|ins|kbd|li|mark|ol|p|pre|s|small|span|strong|sub|sup|table|tbody|td|th|thead|tr|tt|u|ul)$/;
/** Mermaid 自己画的图标与公式（图里写的属性它读源码时换成了单引号，不会这样写）、一个标签，或只有小于号 */
const MARKS =
  /<(svg|math) xmlns=".*?<\/\1>|<\/?([a-z][\w-]*)(?:\s+[\w:-]+=(?:"[^"]*"|'[^']*'|[^\s"'<>]+))*\s*\/?>|</gis;

/** 排版用的标签留下，别的小于号是字。换行与横线之外的要在这一段字里成对，落单的（`SELECT * FROM <table>`）是字 */
function asWritten(text: string): string {
  const kept = new Set<number>();
  const open: Record<string, number[]> = {};
  for (const { 0: mark, 1: drawn, 2: tag = '', index } of text.matchAll(MARKS)) {
    if (drawn || /^[bh]r$/i.test(tag)) kept.add(index);
    else if (LAYOUT.test(tag)) {
      open[tag] ??= [];
      if (mark[1] !== '/') open[tag].push(index);
      else if (open[tag].length) kept.add(index).add(open[tag].pop() as number);
    }
  }
  return text.replace(MARKS, (mark, _drawn, _tag, index) => (kept.has(index) ? mark : mark.replaceAll('<', '&lt;')));
}

// Mermaid 用的是同一份 dompurify（test/webui-client/mermaid.test.tsx 守着）。带 ADD_TAGS 的一次净化的是画好的整张 SVG，不是字
const { sanitize } = DOMPurify;
DOMPurify.sanitize = ((html: string, config?: Config) =>
  sanitize(config?.ADD_TAGS ? html : asWritten(html), config)) as typeof sanitize;

/** 净化写成的几样，`=` 是 Mermaid 自己换的 */
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', equals: '=', nbsp: '\u00a0' };
const plain = (html: string) => html.replace(/&(lt|gt|amp|equals|nbsp);/g, (_, name: string) => ENTITIES[name]);

const { get, set } = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent') as Required<PropertyDescriptor>;
Object.defineProperty(SVGElement.prototype, 'textContent', {
  get,
  set(value) {
    set.call(this, plain(`${value ?? ''}`));
  },
});

Object.assign(window, {
  mermaid: {
    ...mermaid,
    mix: (color: string, other: string, percent: number) => toHex(mix(color, other, percent)),
    async render(id: string, chart: string) {
      // 图里有公式才取 KaTeX，Mermaid 也是这样。写错的公式与正文里的一样照原文显示，不让整张图画不出
      if (chart.includes('$$')) {
        const { default: katex, renderToString } = await import('katex');
        const shown = { throwOnError: false, errorColor: 'inherit' };
        katex.renderToString = (tex, options) => renderToString(plain(tex), { ...options, ...shown });
      }
      return mermaid.render(id, chart);
    },
  },
});
