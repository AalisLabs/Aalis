import DOMPurify, { type Config } from 'dompurify';
import { mix, toHex } from 'khroma';
import { marked } from 'marked';
import mermaid, { type MermaidConfig } from 'mermaid';

// 画图的框架里跑的脚本，单独打包：把 Mermaid 交给外面的 Mermaid.tsx。
//
// 图里的字照写的显示。Mermaid 把每一段字净化成 HTML 再拿去各处用，`i<n` 从小于号起当成标签丢掉，`?a=1&section=2` 里的 `&sect` 当成
// 符号，不用 HTML 写字的图另把单独的大于号丢掉。先写成实体也不成：有的图按字折行，`&amp;` 从中间拆开；写成 SVG 的文字、交给 KaTeX
// 时实体原样显示或报错。所以交给净化时，属于字的这三个各换成一个替身，写进图里时再换回来：一个字还是一个字

const CHARS = '<>&';
/** 替身：Unicode 留给程序自己用的，不会是图里的字 */
const standIn = (text: string) => text.replace(/[<>&]/g, char => String.fromCharCode(0xfdd0 + CHARS.indexOf(char)));
/** 换回来，written 里有的写成那样 */
const restored = (text: string, written: Record<string, string> = {}) =>
  text.replace(/[\ufdd0-\ufdd2]/g, code => {
    const char = CHARS[code.charCodeAt(0) - 0xfdd0];
    return written[char] ?? char;
  });

/** 排版用的标签。大写的多半是泛型（`List<B>`）或组件 */
const LAYOUT =
  /^(?:a|b|big|center|code|del|div|em|font|h[1-6]|i|ins|kbd|li|mark|ol|p|pre|s|small|span|strong|sub|sup|table|tbody|td|th|thead|tr|tt|u|ul)$/;
/**
 * Mermaid 自己画的图标与公式、一个标签，或单独的一个尖括号。图里写的双引号属性它读源码时换成了单引号，里面可以再有单引号；双引号里的
 * 是它与 KaTeX 写的，可以有尖括号
 */
const MARKS = /<(svg|math) xmlns=".*?<\/\1>|<\/?([a-z][\w-]*)(?:\s(?:"[^"]*"|[^<>"])*)?\/?>|[<>]/gis;

/**
 * 属于字的换成替身。排版用的标签留下：换行与横线之外的要在这一段字里成对，落单的（`SELECT * FROM <table>`）是字；写成
 * 实体的是它代表的字
 */
function asWritten(html: string): string {
  const text = html.replace(/&(?:(lt|gt|amp);|(?!#?\w+;))/g, (_, name = 'amp') => standIn(ENTITIES[name]));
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
  return text.replace(MARKS, (mark, _drawn, _tag, index) => (kept.has(index) ? mark : standIn(mark)));
}

// Mermaid 用的是同一份 dompurify 与 marked（test/webui-client/mermaid.test.tsx 守着）。带 ADD_TAGS 的一次净化的是画好的整张 SVG，不是字
const { sanitize } = DOMPurify;
DOMPurify.sanitize = ((html: string, config?: Config) =>
  sanitize(config?.ADD_TAGS ? html : asWritten(html), config)) as typeof sanitize;

// Mermaid 的字只排粗体与斜体。链接、网址、行内代码、删除线、硬换行与反斜杠转义它认出来却不会写，写成 SVG 的文字时整个丢掉：不认，照写的显示
const unread = () => undefined;
/** 正在画的是类图 */
let isClass = false;
marked.use({
  tokenizer: {
    link: unread,
    autolink: unread,
    url: unread,
    codespan: unread,
    del: unread,
    br: unread,
    /** 类图的成员开头写着可见性的，反斜杠是 Mermaid 自己加的：照旧认 */
    escape(src) {
      return isClass && /^\\[+#~-]/.test(src) && src === this.lexer.tokens[0].raw ? false : undefined;
    },
  },
});

/** 净化写成的几样，`=` 是 Mermaid 自己换的 */
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', equals: '=', nbsp: '\u00a0' };
/** 当文字用的：不会成为标签 */
const plain = (html: string) =>
  restored(html.replace(/&(lt|gt|amp|equals|nbsp);/g, (_, name: string) => ENTITIES[name]));
/** 当 HTML 用的 */
const escaped = (html: string) => restored(html, { '<': '&lt;', '>': '&gt;', '&': '&amp;' });

/** 往图里写的两条路：给 owner 的元素写 property 时先经 change */
function written(owner: Element, property: 'textContent' | 'innerHTML', from: Node, change: (text: string) => string) {
  const { get, set } = Object.getOwnPropertyDescriptor(from, property) as Required<PropertyDescriptor>;
  Object.defineProperty(owner, property, {
    get,
    set(value) {
      set.call(this, change(`${value ?? ''}`));
    },
  });
}
written(SVGElement.prototype, 'textContent', Node.prototype, plain);
written(Element.prototype, 'innerHTML', Element.prototype, escaped);

async function draw(chart: string, config: MermaidConfig) {
  // 图里有公式才取 KaTeX，Mermaid 也是这样。写错的公式与正文里的一样照原文显示，不让整张图画不出
  if (chart.includes('$$')) {
    const { default: katex, renderToString } = await import('katex');
    const shown = { throwOnError: false, errorColor: 'inherit' };
    katex.renderToString = (tex, options) => renderToString(plain(tex), { ...options, ...shown });
  }
  mermaid.initialize(config);
  isClass = mermaid.detectType(chart).startsWith('class');
  // 开画时先清掉同一个 id 上次画坏留下的
  const { svg } = await mermaid.render('chart', chart);
  // 写在属性里的、直接建成文字节点的没有经过上面两条路
  return escaped(svg);
}

// Mermaid 清洗图里的网址要用它，Safari 到 17 才有
URL.canParse ??= url => {
  try {
    return Boolean(new URL(url));
  } catch {
    return false;
  }
};

Object.assign(window, {
  mermaid: {
    parse: mermaid.parse,
    mix: (color: string, other: string, percent: number) => toHex(mix(color, other, percent)),
    render: draw,
  },
});
