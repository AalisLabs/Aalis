import DOMPurify, { type Config } from 'dompurify';
import { mix, rgba as opaque, toHex } from 'khroma';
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

const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
/** 计算后的颜色里的红、绿、蓝与不透明度；没填的与渐变当作透明。rgb 之外的写法由画布换算 */
function channels(color: string): number[] {
  if (color.startsWith('rgb')) return [...(color.match(/[\d.]+/g) ?? []), 1].slice(0, 4).map(Number);
  if (color === 'none' || !canvas) return [0, 0, 0, 0];
  canvas.fillStyle = 'transparent';
  canvas.fillStyle = color;
  canvas.clearRect(0, 0, 1, 1);
  canvas.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = canvas.getImageData(0, 0, 1, 1).data;
  return [red, green, blue, alpha / 255];
}
/**
 * 一层颜色：红、绿、蓝与不透明度，照 WCAG 2 有多亮（连同它加上的 0.05，两种相除就是对比度）。亮度自己算：khroma 的只收字符串，一张图里
 * 要算几十万次
 */
const layerOf = (parts: number[]) => ({
  parts,
  light: [0.2126, 0.7152, 0.0722].reduce((sum, weight, n) => {
    const part = parts[n] / 255;
    return sum + weight * (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
  }, 0.05),
});
type Layer = ReturnType<typeof layerOf>;
const [CLEAR, BLACK, WHITE] = [
  [0, 0, 0, 0],
  [0, 0, 0, 1],
  [255, 255, 255, 1],
].map(layerOf);
/** 底是什么说不准：最暗与最亮的都可能 */
const UNKNOWN = [BLACK, WHITE];
/** 一层淡到 fade 成 */
const faded = (layer: Layer, fade: number) => {
  const [red, green, blue, alpha] = layer.parts;
  return fade === 1 || !alpha ? layer : layerOf([red, green, blue, alpha * fade]);
};
const painted = (color: string, fade = 1) => faded(layerOf(channels(color)), fade);
/** 一层上再叠一层，合起来看是哪一种 */
const over = (under: Layer, layer: Layer): Layer => {
  const alpha = layer.parts[3];
  const through = under.parts[3] * (1 - alpha);
  if (!alpha) return under;
  if (!through) return layer;
  const sum = alpha + through;
  return layerOf([0, 1, 2].map(n => (layer.parts[n] * alpha + under.parts[n] * through) / sum).concat(sum));
};
const contrast = (one: Layer, other: Layer) => Math.max(one.light / other.light, other.light / one.light);

/** 对比度低于它的算看不清。亮绿的底配白字是 2.8，图里常这样写，照它写的 */
const LEGIBLE = 2.5;
/** 线与点低于它的算看不见。界面线色的照字的标准看：换掉不丢意思，它压在常见的浅底上是 1.4 到 2 */
const VISIBLE = 1.5;
/** 浏览器窗口里的一处 */
type Position = Pick<DOMPoint, 'x' | 'y'>;
/** 连着两头的线：看板里标优先级的不是，它的颜色就是它的意思 */
const LINKS = 'line:not(.node *), .edgePaths path, .flowchart-link, [class^=messageLine], [marker-start], [marker-end]';
/** 照线看的。维恩图的圈也是：它的边与底写的是一种颜色 */
const LINES = `${LINKS}, .venn-circle path:last-of-type`;
/** 一条线从头到尾匀着看这么多处：看不见的一截占到 8% 就碰得到。手绘样子的线每一截描两遍，同一截看两回 */
const SPOTS = 14;
/** 头一处与末一处离线端这么远，箭头就画在那里 */
const ARROW = 4;
/** 手绘样子的框与分组填的底：一道道粗的斜线，颜色写在描边上 */
const HATCH = ':is(.rough-node, .cluster) path:first-child:not(:only-child)';
/** 手绘的框，还有圆角框、类图的框这些，画成两层：填色的一层，再是描边的一层 */
const OUTLINE = `:is(${HATCH}, path[stroke=none]) + path[fill=none]`;
/** 字压着的线不到这么粗的不算：盖不住多少笔画 */
const THICK = 2;
/** 一段字的外框四边各收进来字号的这么多倍。笔画到不了外框的边；不收的话，分组的名字这样正好挨着边的，算伸到了外面 */
const SLACK = 0.15;
/**
 * 字外面描的一圈，写成 SVG 的与写成 HTML 的看起来一样。宽度取最小的：照 1 比 1 显示，笔画边上九成五的地方与紧挨着的一圈对比度到得了
 * LEGIBLE。SVG 的描边有一半压在字下面；HTML 的描边转角是尖的，用八个方向各一份影子
 */
const RING = {
  fill: (color: string) => ({ paintOrder: 'stroke', stroke: color, strokeWidth: '3px', strokeLinejoin: 'round' }),
  color: (color: string) => ({
    textShadow: ['1px 0', '.7px .7px', '0 1px', '-.7px .7px', '-1px 0', '-.7px -.7px', '0 -1px', '.7px -.7px']
      .map(at => `${at} ${color}`)
      .join(),
  }),
};
type Edges = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;
/** 外框四边各往外挪 by */
const grown = ({ left, right, top, bottom }: Edges, by: number): Edges => ({
  left: left - by,
  right: right + by,
  top: top - by,
  bottom: bottom + by,
});
const meets = (p: Edges, q: Edges) => p.left <= q.right && p.right >= q.left && p.top <= q.bottom && p.bottom >= q.top;
const holds = (p: Edges, { x, y }: Position) => p.left <= x && p.right >= x && p.top <= y && p.bottom >= y;
const wraps = (p: Edges, q: Edges) => p.left <= q.left && p.right >= q.right && p.top <= q.top && p.bottom >= q.bottom;
const middleOf = ({ left, right, top, bottom }: Edges): Position => ({ x: (left + right) / 2, y: (top + bottom) / 2 });
/** 元素里直接写着的字占的各块，一行一块；写成 SVG 的与公式是元素的外框。字会伸到元素外面：元素写了宽高、字比它多的 */
function linesOf(element: Element): Edges[] {
  const texts = [...element.childNodes].filter(node => node instanceof Text && node.data.trim());
  if (element instanceof SVGElement || !texts.length) return [element.getBoundingClientRect()];
  return texts.flatMap(text => {
    const range = document.createRange();
    range.selectNode(text);
    return [...range.getClientRects()];
  });
}
/** 把外面行内的一层断开的排法 */
const BLOCK = /^(?:block|flex|grid|table|list-item|flow-root)(?: |$)/;
/** 几种颜色里最清楚的一个，一样清楚的取前面的 */
const clearest = (seen: (color: string) => number, colors: string[]) =>
  colors.map(color => ({ color, times: seen(color) })).reduce((best, each) => (each.times > best.times ? each : best));

/**
 * 看不清的字、看不见的线与点换一种颜色。图自己写的颜色、Mermaid 写死的与主题的配在一起，不一定看得清。线与点换成图底 paper、正文色 ink 与
 * 两者正中间的一种里最清楚的一个：一头压在浅的底上、一头在深的底上的，只有中间的一种两头都看得见；看几处的按最差的一处算。字换成图底与
 * 正文色里清楚的一个；两种都可能看不清的，外面描一圈图底的颜色，压在哪里都像压着图底，原来的颜色在图底上看得清就不换。底下是什么照画的先后
 * 叠：图底，先于它画的各个形状，字还有它所在的 HTML 的底。lineColor 是界面的线色
 */
function clear(svg: SVGSVGElement, paper: string, ink: string, lineColor: string): void {
  const middle = mix(paper, ink, 50);
  /** 图画出来是写的几倍大：比窗口宽的图照窗口缩小 */
  const { a: zoom } = svg.getScreenCTM() as DOMMatrix;
  const lowest = painted(paper);
  // 当图片显示时链接不是链接，字色跟着外面一层
  for (const link of svg.querySelectorAll('a')) link.style.color ||= 'inherit';
  // 时序图圈出的一段压在里面的字与线下面：与字色分不开的往图底调淡
  if (svg.matches('[aria-roledescription=sequence]')) {
    for (const band of svg.querySelectorAll<SVGElement>('rect.rect')) {
      const fill = over(lowest, painted(getComputedStyle(band).fill));
      const [red, green, blue] = fill.parts;
      if (contrast(fill, painted(ink)) < LEGIBLE) band.style.fill = mix(opaque(red, green, blue, 1), paper, 20);
    }
  }
  /** 画过的形状。layer 是它填的颜色；没有填色、只有一条粗线的（isLine），是那条线的颜色 */
  const shapes: { shape: SVGGeometryElement; toShape: DOMMatrix; box: Edges; layer: Layer; isLine: boolean }[] = [];
  /** 一处在不在一个形状围着的里面。连着两头的线与斜线围不出里面，几千段的斜线逐处去问还很慢。Chrome 与 Edge 到 136 才收 DOMPoint */
  const covers = ({ shape, toShape, box, isLine }: (typeof shapes)[number], { x, y }: Position) =>
    holds(box, { x, y }) &&
    !shape.matches(isLine ? LINKS : HATCH) &&
    shape.isPointInFill(Object.assign(svg.createSVGPoint(), { x, y }).matrixTransform(toShape));
  /** 量一种颜色在 points 几处的对比度，取最差的一处 */
  function seenAt(points: Position[]): (color: string) => number {
    const xs = points.map(({ x }) => x);
    const ys = points.map(({ y }) => y);
    const around = { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
    // 先挑出够得着的：大图里逐处把所有的形状比一遍，慢好几倍
    const near = shapes.filter(({ box, isLine }) => !isLine && meets(box, around));
    // 叠得一样的几处只算一次
    const stacks = points.map((point): [string, Layer[]] => {
      const above: Layer[] = [];
      // 从上往下找到不透明的一层为止，再下面的看不见
      for (let n = near.length - 1; n >= 0 && above.at(-1)?.parts[3] !== 1; n--) {
        const { shape, box, layer } = near[n];
        // 斜线的外框整个当作底
        if (covers(near[n], point) || (holds(box, point) && shape.matches(HATCH))) above.push(layer);
      }
      return [above.map(({ parts }) => parts).join(), above];
    });
    const unders = [...new Map(stacks).values()].map(above => above.reduceRight(over, lowest));
    return color => Math.min(...unders.map(under => contrast(under, over(under, painted(color)))));
  }
  /** 线与点：现在的颜色在 points 有一处对比度不到 least 的，换成哪个 */
  function better(now: string, least: number, points: Position[]): string | undefined {
    const seen = seenAt(points);
    if (seen(now) >= least) return;
    return clearest(seen, [now, paper, ink, middle]).color;
  }

  /** 各个元素连同外面各层淡到几成 */
  const fades = new Map<Element | null, number>();
  /** 描了一圈的字与它里面的：圈是里面的字也跟着有的，它们一样描 */
  const ringed = new Set<Element | null>();
  /**
   * 一段字压着的各个形状合起来，最暗与最亮能是什么颜色：从图底往上，外框碰着它的一样样叠上去。一块填了色的把它的四角与正中间都装在里面
   * 的，底就是叠了之后的；别的叠与不叠都可能，几块合起来盖满的也是。宁可多算，不漏掉哪一种底
   */
  function under(lines: Edges[]): [dark: Layer, light: Layer] {
    /** 从上往下的各层，把这段字整个装着的 isWhole */
    const layers: { layer: Layer; isWhole: boolean }[] = [];
    const own = {
      left: Math.min(...lines.map(line => line.left)),
      right: Math.max(...lines.map(line => line.right)),
      top: Math.min(...lines.map(line => line.top)),
      bottom: Math.max(...lines.map(line => line.bottom)),
    };
    const spots = [own.left, own.right].flatMap(x => [own.top, own.bottom].map(y => ({ x, y }))).concat(middleOf(own));
    for (let n = shapes.length - 1; n >= 0; n--) {
      const { box, layer, isLine } = shapes[n];
      if (!meets(box, own)) continue;
      // 先都比外框，再去问：几千个点叠在一处时快好几倍
      const isWhole = spots.every(at => holds(box, at)) && spots.every(at => covers(shapes[n], at));
      // 围成一圈的线把它装在里面，碰不着它
      if (isLine && isWhole) continue;
      layers.push({ layer, isWhole });
      // 不透明的整个装着它，再下面的看不见
      if (isWhole && layer.parts[3] === 1) break;
    }
    let [dark, light] = [lowest, lowest];
    for (const { layer, isWhole } of layers.reverse()) {
      let darker = over(dark, layer);
      let lighter = over(light, layer);
      if (darker.light > lighter.light) [darker, lighter] = [lighter, darker];
      if (isWhole || darker.light < dark.light) dark = darker;
      if (isWhole || lighter.light > light.light) light = lighter;
    }
    return [dark, light];
  }

  /**
   * 写成 HTML 的一层：它的底最暗与最亮能是什么，画在哪几块（行内的一行一块），淡到几成，怎么排。读一次存着：表格的几千格外面
   * 是同样的几层
   */
  const htmls = new Map<Element, { backs: Layer[]; boxes: Edges[]; fade: number; display: string }>();
  function htmlOf(element: Element) {
    let html = htmls.get(element);
    if (!html) {
      const { display, backgroundColor, backgroundImage, opacity } = getComputedStyle(element);
      const back = painted(backgroundColor);
      const backs = backgroundImage === 'none' ? [back, back] : UNKNOWN;
      const boxes = backs[0].parts[3] ? [...element.getClientRects()] : [];
      html = { backs, boxes, fade: Number(opacity), display };
      htmls.set(element, html);
    }
    return html;
  }

  /**
   * 量一段字写成一种颜色时看不看得清：不管底下是什么，至少比旁边亮几倍，或至少暗几倍。字与紧挨着它的一点从里往外垫着同样的底：字外面
   * 描的一圈 ring，HTML 的各层，再是压着的形状。写了不透明度的一层，里面的几样叠好了一起淡。HTML 的一层，每一行字都整个落在它画出的一块
   * 里的才算垫着，一行都碰不着的不算，只垫着一截的说不准底是什么
   */
  function legibility(element: Element, fontSize: string) {
    const lines = linesOf(element).map(line => grown(line, -SLACK * zoom * Number.parseFloat(fontSize)));
    /** HTML 的各层，从里往外，看不出来的不算 */
    const nest: { backs: Layer[]; fade: number }[] = [];
    // 里面是块的行内元素，底不垫在那个块下面（它报的方框照样有那一块）；里面是 inline-block、表格的一格这类的照样垫着
    let block = false;
    let at = element;
    for (; !(at instanceof SVGElement); at = at.parentElement as Element) {
      const { display, fade, backs, boxes } = htmlOf(at);
      const isBacked = !(display === 'inline' && block) && lines.some(line => boxes.some(box => meets(box, line)));
      const isWhole = lines.every(line => boxes.some(box => wraps(box, line)));
      if (isBacked || fade < 1) nest.push({ backs: !isBacked ? [CLEAR, CLEAR] : isWhole ? backs : UNKNOWN, fade });
      if (display !== 'inline') block = BLOCK.test(display);
    }
    const outside = fades.get(at) as number;
    const shown = under(lines).map((below, n) => (inner: Layer) => {
      const nested = nest.reduce((top, { backs, fade }) => faded(over(backs[n], top), fade), inner);
      return over(below, faded(nested, outside)).light;
    });
    return (ring: Layer) => {
      const beside = shown.map(look => look(ring));
      /** 量过的颜色：套了几百层的，量一次要叠几百层 */
      const known = new Map<string, number>();
      return (color: string) => {
        let least = known.get(color);
        if (least === undefined) {
          const text = over(ring, painted(color));
          const times = shown.map((look, n) => look(text) / beside[n]);
          least = Math.max(Math.min(...times), 1 / Math.max(...times));
          known.set(color, least);
        }
        return least;
      };
    };
  }

  let copies = 0;
  for (const element of svg.querySelectorAll('*')) {
    const box = element.getBoundingClientRect();
    if (!box.width && !box.height) continue;
    const style = getComputedStyle(element);
    const fade = (fades.get(element.parentElement) ?? 1) * Number(style.opacity);
    fades.set(element, fade);
    if (ringed.has(element.parentElement)) ringed.add(element);
    // 象限图的点一起看：两个写在一处的，互相不算底
    if (element.matches('.data-points')) {
      for (const dot of element.querySelectorAll('circle')) {
        const fill = better(getComputedStyle(dot).fill, VISIBLE, [middleOf(dot.getBoundingClientRect())]);
        if (fill) dot.style.fill = fill;
      }
    }
    if (element instanceof SVGGeometryElement) {
      const toScreen = element.getScreenCTM();
      // 压扁成一条线的看不见，也不是谁的底。求不出逆的矩阵，Firefox 给的是 null，Chrome 照样给、求逆时才抛错
      if (!toScreen || toScreen.a * toScreen.d === toScreen.b * toScreen.c) continue;
      const isHatched = element.matches(HATCH);
      const paint = isHatched ? 'stroke' : 'fill';
      // 填着界面线色、所在的一组里没有字的小形状（状态图起点的圆、分叉与汇合的横条）照线一样看
      if (style[paint] === lineColor && !element.closest('[id]')?.textContent?.trim()) {
        const clearer = better(lineColor, LEGIBLE, [middleOf(box)]);
        if (clearer) element.style[paint] = clearer;
      }
      // 直线有填色也画不出来
      const isFilled = !(element instanceof SVGLineElement);
      const fill = painted(style[paint], isFilled ? fade * (isHatched ? 1 : Number(style.fillOpacity)) : 0);
      const shown = fill.parts[3];
      const thickness = Number.parseFloat(style.strokeWidth);
      const layer = shown ? fill : painted(style.stroke, thickness >= THICK ? fade : 0);
      const reach = grown(box, shown ? 0 : (zoom * thickness) / 2);
      const drawn = { shape: element, toShape: toScreen.inverse(), box: reach, layer, isLine: !shown };
      // 描边的一层多半一条边一截，围不出面积，不当成又一样压在字下面的；圆的围得出，填的颜色盖着前一层
      if (layer.parts[3] && (!element.matches(OUTLINE) || covers(drawn, middleOf(box)))) shapes.push(drawn);
      // 半透明的底会透出投影，底就不是算出来的那种颜色了。几条 path 画成的框，投影写在外面一层上
      if (shown && shown < 1)
        for (const at of [element, element.closest<SVGElement>('.outer-path')]) at?.style.setProperty('filter', 'none');
      // 写成透明的线照旧
      if (!element.matches(LINES) || !channels(style.stroke)[3]) continue;
      const gap = (element.getTotalLength() - 2 * ARROW) / (SPOTS - 1);
      const points = Array.from({ length: SPOTS }, (_, n) =>
        element.getPointAtLength(ARROW + gap * n).matrixTransform(toScreen),
      );
      const line = better(style.stroke, style.stroke === lineColor ? LEGIBLE : VISIBLE, points);
      if (!line) continue;
      element.style.stroke = line;
      // 画在它上面的字，压着的是换了之后的颜色
      if (!shown) drawn.layer = painted(line, fade);
      for (const end of ['marker-start', 'marker-end']) {
        const id = /#([^"]+)/.exec(style.getPropertyValue(end))?.[1];
        const shared = svg.querySelector(`[id="${id}"]`);
        if (!shared) continue;
        // 几条线共用一个箭头：给这条线另复制一个。名字的末尾不变，Mermaid 有的样式按末尾认
        const own = shared.cloneNode(true) as Element;
        own.id = `${copies++}-${id}`;
        shared.after(own);
        element.style.setProperty(end, `url("#${own.id}")`);
        for (const arrow of own.querySelectorAll<SVGElement>('*')) {
          arrow.style.stroke = line;
          if (channels(getComputedStyle(arrow).fill)[3]) arrow.style.fill = line;
        }
      }
      continue;
    }
    // 公式里的分数线这些跟着外面一层的颜色：公式整个看，里面单独写了颜色或底的一层另看
    const isUnit = element.closest('math')
      ? element.matches('math, [mathcolor], [mathbackground]')
      : [...element.childNodes].some(node => node instanceof Text && node.data.trim());
    if (!isUnit) continue;
    // 时序图的编号，底下的圆是线端的标记，量不到；两样的颜色是配好的
    if (element.matches('.sequenceNumber')) continue;

    const property = element instanceof SVGElement ? 'fill' : 'color';
    const now = style[property];
    // 写成透明的照旧
    if (!channels(now)[3]) continue;
    const measure = legibility(element, style.fontSize);
    const seen = measure(CLEAR);
    const isRinged = ringed.has(element);
    if (!isRinged && seen(now) >= LEGIBLE) continue;
    const plain = clearest(seen, [now, ink, paper]);
    // 描了一圈的压着的是那一圈。写的颜色看不清、又不如正文色的才换：很淡的，两种都够不到 LEGIBLE
    const ringSeen = measure(lowest);
    const inRing = clearest(color => Math.min(ringSeen(color), LEGIBLE), [now, ink]);
    // 换一种就看得清的不描；很淡的，描了还不如不描清楚的也不描
    const isPlain = !isRinged && plain.times >= inRing.times;
    const { color } = isPlain ? plain : inRing;
    const { style: written } = element as SVGElement;
    if (color !== now) {
      written.setProperty(property, color, 'important');
      // 底照字色写的（currentColor），跟着变了
      htmls.delete(element);
    }
    if (isPlain) continue;
    Object.assign(written, RING[property](paper));
    ringed.add(element);
  }
}

async function draw(chart: string, config: MermaidConfig, paper: string, ink: string) {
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
  const drawn = document.createElement('div');
  drawn.innerHTML = svg;
  document.body.append(drawn);
  clear(drawn.firstElementChild as SVGSVGElement, paper, ink, config.themeVariables.lineColor);
  drawn.remove();
  return drawn.innerHTML;
}

/** 前面的图画完了。各张的配置不一样，而 Mermaid 只有一份配置，画的途中也在读：一张画完才换成下一张的 */
let drawn: Promise<unknown> = Promise.resolve();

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
    render(...args: Parameters<typeof draw>) {
      const picture = drawn.then(() => draw(...args));
      drawn = picture.catch(() => {});
      return picture;
    },
  },
});
