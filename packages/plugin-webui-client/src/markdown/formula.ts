// ============================================================
// formula.ts — 公式的写法：从原文里认出公式从哪里到哪里
//
// 行内公式都在同一行里，照 FORMULA 认；两个 `$` 之间是正文的另见 isProse。整块排的公式能跨行：nextDisplay 从它的开头往后看，当场定下
// 末尾。段落与表格一行一行地读，由 hide 把一行里整块排的公式遮住，它们读到的就只是一行
// ============================================================

import type { Point, TokenizeContext } from 'micromark-util-types';
import type { Row } from './table.js';

/** 正在解析的一篇 */
export interface Page {
  source: string;
  streaming: boolean;
  /** 每个字在哪一段代码、链接里，各段一个号，都不在的没有号。还没找出来时不认行内公式 */
  owners?: Uint32Array;
  /** 读到了跨行公式的中间 */
  open: boolean;
  /** 整块排的公式从哪里到哪里 */
  displays: Map<number, number>;
  /** 整块排的与占满一整行的公式各到哪里为止 */
  ends: Set<number>;
  /** 跨行公式里的各行从哪里读起，按行号 */
  lines: Map<number, Point>;
  /** 引用的各个 > 在哪里：解析器读到的，与它还没读到的行里照前面那一行算的 */
  quotes: Set<number>;
  /** 正读的这一张表格，表头开头写没写竖线 */
  barred: boolean;
  /** 照表头修了分隔行的各张表格，各有这几行 */
  mended: Row[][];
  /** 不修的分隔行，从哪里起 */
  refused: Set<number>;
}

/** 替身里顶替公式的字，开头的一个与后面的各个：原文里没有这两样，解析器也不把它们当成标点、空白或换行 */
const HEAD = '\r';
export const HIDDEN = '\0';

// ---- 行内公式 ----

/** `\(...\)` 与 `\[...\]`：同一行，里面不全是空白，不再有同样的开闭 */
const BRACKETS = [
  String.raw`\\\((?!\s*\\\))(?:[^\\\n]|\\[^()\n])*\\\)`,
  String.raw`\\\[(?!\s*\\\])(?:[^\\\n]|\\[^[\]\n])*\\\]`,
];
const SINGLE = String.raw`\$(?![\s$])(?:[^$\\\n]|\\.)*(?<!\s)\$(?![\d$])`;
/**
 * 行内公式：`\(...\)`、`\[...\]`、`$$...$$`，与单美元的 `$...$`。单美元开头的 `$` 右边紧跟非空白，结尾的 `$` 左边紧跟非空白、右边不紧跟
 * 数字或 `$`，中间没有未转义的 `$`。认不出的按字面显示（如「$5 和 $10」）
 */
const INLINE = [...BRACKETS, String.raw`\$\$(?!\$|\s*\$\$)(?:[^$\\\n]|\\.|\$(?!\$))*\$\$(?!\$)`, SINGLE].join('|');
export const FORMULA = new RegExp(INLINE, 'y');
export const ANY_FORMULA = new RegExp(String.raw`${INLINE}|\$\$|\\\[`);

/** 行内代码、`\(...\)` 与 `\[...\]`（这里可以跨行，不跨过顶替了整块排的公式的字）、转义。里面只隔着列线的（`| \( | \) |`）不是公式 */
const PIECES = [
  '(?<!`)(`+)(?!`).*?(?<!`)\\1(?!`)',
  ...BRACKETS.map(each => String.raw`(?!\\[([]\s[\s|]*\\[)\]])${each.replaceAll('\\n', HEAD)}`),
  String.raw`\\.`,
];
const INNER = new RegExp([...PIECES, SINGLE].join('|'), 'g');
/** 里面有 LaTeX 命令，夹着的行内代码与别的公式不算。`\!` 不算：正文里的感叹号也这样转义 */
function hasCommand(tex: string): boolean {
  const pieces = new RegExp(INNER);
  for (let piece = pieces.exec(tex); piece; piece = pieces.exec(tex)) {
    if (/^\\[a-zA-Z\\{},;: ]$/.test(piece[0])) return true;
    // 金额的 $ 不与后面的配对
    if (isProse(piece[0])) pieces.lastIndex = piece.index + 1;
  }
  return false;
}

/** 下标与上标 */
const SCRIPT = /[_^](?:\{(?:[^{}]|\{[^{}]*\})*\}|.)/gu;
/** 一对括号，半角的或全角的，里面没有同样的 */
const BRACKETED = /[([]([^()[\]]*)[)\]]|（([^（）]*)）/g;
/**
 * `$` 也用来写金额与价位：两个之间有中文、没有 LaTeX 命令的是正文（「单价$5，数量为$x$」「甲（$$）、乙（$$）」），占满一整行或一整格的
 * 除外。下标与上标里的中文、半角括号里的中文标点、成对的全角括号本身不算
 */
export function isProse(text: string): boolean {
  if (text[0] !== '$') return false;
  let bare = text.replace(SCRIPT, '');
  // 从里往外去掉一层层的括号
  for (let was = ''; was !== bare; ) {
    was = bare;
    bare = was.replace(BRACKETED, (_, half?: string, full = '') => half?.replace(/[、。，；：！？]/g, '') ?? full);
  }
  return /[\p{Script=Han}、。，；：！？（）]/u.test(bare) && !hasCommand(text.replace(/^\$+|\$+$/g, ''));
}

// ---- 表格的列线 ----

/** 一行的缩进与引用的 > */
export const INDENT = /^[ \t>]*/;
const BARS = new RegExp(PIECES.join('|'), 'g');
/** 遮住公式里的竖线，它们不是列线 */
export const unbarred = (line: string) =>
  line.replace(BARS, piece => (/^\\[([]/.test(piece) ? 'x'.repeat(piece.length) : piece));
const DOLLARS = new RegExp([...PIECES, String.raw`\$`].join('|'), 'g');
/** 左边不紧跟字母或数字，里面不只是列线与键盘上的标点 */
const PAIR = new RegExp(String.raw`(?<!\w)(?!\$[\s!-#%-/:-@[-\x60{-~]*\$)${SINGLE}`, 'uy');
/**
 * 表身的一行比表头多出几格时，遮住单美元的公式里的竖线。`$` 也用来写金额，每个 `$` 是落单的还是与后一个配成公式，挑算下来最小的一种：
 * - 落单的算 2，右边紧跟数字、左边紧跟数字或大写字母的是金额（`$5`、`5$`、`US$`），不算；
 * - 配成公式的不算，开头右边紧跟数字的（`$2|x|$`）算 1。左边紧跟字母或数字的不开头，两个之间只有列线与键盘上的标点的、是正文的
 *   （{@link isProse}）不配；
 * - 遮完与表头不一样多格的算 3
 */
export function undollared(line: string, cols: number): string {
  const at = [...line.matchAll(DOLLARS)].flatMap(({ 0: piece, index }) => (piece === '$' ? index : []));
  at.push(line.length);
  /** 正好与表头一样多格时剩下几根竖线 */
  const goal = countBars(line) - countCols(line) + cols;
  /** 到第 n 个 $ 为止的几种配法：剩下几根竖线的（比 goal 多的都当一样多），最小的一种 */
  const best = at.map(() => new Map<number, { cost: number; text: string }>());
  const add = (n: number, bars: number, cost: number, text: string, next: string) => {
    const left = Math.min(bars + countBars(next), goal + 1);
    const was = best[n].get(left);
    if (!was || cost < was.cost) best[n].set(left, { cost, text: text + next });
  };
  add(0, 0, 0, '', line.slice(0, at[0]));
  for (const [n, start] of at.slice(0, -1).entries()) {
    const end = reach(PAIR, line, start);
    const formula = line.slice(start, end);
    /** 占满一格 */
    const fills = () => /(?:^[ \t>]*|\|\s*)$/.test(line.slice(0, start)) && /^\s*(?:\||$)/.test(line.slice(end));
    const isPair = end === at[n + 1] + 1 && (!isProse(formula) || fills());
    const opensNumber = /^\$[-+.]?\d/.test(line.slice(start, start + 3));
    const alone = opensNumber || /[\dA-Z]/.test(line.charAt(start - 1)) ? 0 : 2;
    for (const [bars, { cost, text }] of best[n]) {
      add(n + 1, bars, cost + alone, text, line.slice(start, at[n + 1]));
      if (isPair)
        add(n + 2, bars, cost + Number(opensNumber), text + formula.replaceAll('|', 'x'), line.slice(end, at[n + 2]));
    }
  }
  const [{ text }] = [...best.at(-1)!]
    .map(([bars, { cost, text }]) => ({ cost: bars === goal ? cost : cost + 3, text }))
    .sort((p, q) => p.cost - q.cost);
  return text;
}
const countBars = (text: string) => text.replace(/\\[\\|]/g, 'x').split('|').length - 1;
/** 一行有几格，与渲染器同一个数法：首尾的竖线不分格，`\|` 与 `\\` 是转义，行内代码里没转义的竖线照样分格，空白只有空格与制表符 */
export const countCols = (text: string) => {
  const bare = text.replace(INDENT, '').replace(/\\[\\|]/g, 'x');
  return bare
    .replace(/[ \t]+$/, '')
    .replace(/^\||\|$/g, '')
    .split('|').length;
};

// ---- 整块排的公式 ----

/** 下一个列表项或标题 */
const NEXT = /^[ \t>]*(?:[-*+]|\d+[.)]|#{1,6})[ \t]/;
const FENCE = /^[ \t>]*(?:`{3}|~{3})/;
/** 表格的分隔行：只有 `|`、`-`、`:` 与空白，至少一个 `-`；`|` 与 `:` 一个也没有的是分隔线或标题的下划线 */
export const SEPARATOR = /^(?=.*-)(?=.*[|:])[ \t>]*[|:-][|:\- \t]*$/;
/** 只有整块排的公式里能用的 */
const DISPLAY_ONLY = /\\tag\b|\\begin\{(?:align|alignat|equation|gather|split|CD)\*?\}/;

/** 从 at 起的下一个合乎 wanted 的定界符、转义或换行，代码与链接里的定界符跳过。转义整个算一个，两个以上的 $ 整串算一个 */
function nextMark({ source, owners }: Page, at: number, wanted: RegExp): RegExpExecArray | null {
  const pattern = /\\[^\n]|\$\$+|\n/g;
  pattern.lastIndex = at;
  for (;;) {
    const mark = pattern.exec(source);
    if (!mark || (wanted.test(mark[0]) && (mark[0] === '\n' || !owners?.[mark.index]))) return mark;
  }
}

/**
 * 从 at 起、开头在这一行里的下一个整块排的公式：跨行的 `$$...$$` 与 `\[...\]`，和写在一行里、用了只有整块排才能用的命令的。
 * inside 为这一段从第几格写起，own 为 at 这一行从第几格写起。isRow 为表格的一行：它就是原文的一行，公式不跨行。
 *
 * `$$` 也用来写价位（「人均 $$」），成对的要占满整行才算：开头后面就换行、收尾在行首，或开头在行首、收尾后面就换行；没占满的，
 * 里面要有 LaTeX 命令。`\[` 与 `\]` 没有这一条。正在输出时末尾还没收尾的先画写完的几行；`$$` 只有独占一行开头的、写完的几行里有命令
 * 的才这样，别的到收尾才算公式：多半是价位。开头后面就换行、头一行还没写完的照原文显示。这几种不算，照字面显示：
 * - 里面有空行：开头独占一行、收尾在行首的与收了尾的 `\[` 除外；
 * - 里面有代码围栏或表格的分隔行；
 * - `$$` 在表格的一行里，而里面有竖线：到了别的格子里；
 * - `$$` 里有一行缩进得比这一段、也比开头那一行少，又像下一个列表项或标题、或在空行后面：已经到了那个列表项或引用外面；
 * - 没收尾的，后面紧接着下一个列表项或标题；没收尾的 `$$`，后面有 `\[`：公式里没有它
 *
 * 开头那一行前面有几个引用的 >，后面各行行首至多也是这几个，再往后的是大于号；是公式时记进 quotes
 */
export function nextDisplay(
  page: Page,
  at: number,
  inside: number,
  own: number,
  isRow = false,
): [number, number] | undefined {
  const { source, streaming } = page;
  let from = at;
  for (;;) {
    const open = nextMark(page, from, /^(?:\$\$|\\\[|\n)$/);
    if (!open || open[0] === '\n') return undefined;
    const start = open.index;
    const dollars = open[0] === '$$';
    from = start + 2;
    const close = nextMark(page, from, dollars ? /^\$/ : /^\\[[\]]/);
    if (close ? close[0] !== (dollars ? '$$' : '\\]') : !streaming || nextMark(page, from, /^\\\[$/)) continue;
    const body = source.slice(from, close?.index);
    const lines = body.split('\n');
    const isOneLine = lines.length === 1;
    // 刚开了个头，或表格的这一行里没有收尾
    if (isOneLine ? !close : isRow) continue;
    const isAcross = isRow && /(?<!\\)\|/.test(body);
    if (isOneLine && !DISPLAY_ONLY.test(body)) {
      // 是行内公式
      if (!isAcross) from = close!.index + 2;
      continue;
    }
    if (isAcross && dollars) continue;
    const lead = leadIn(page, start);
    const leads = lines.map((line, n) => (n ? lead.exec(line)![0] : ''));
    const bare = lines.map((line, n) => line.slice(leads[n].length).trim());
    let end = close ? close.index + 2 : source.length;
    // 末尾的空行（包括只有引用的 > 的）不归没收尾的
    if (end === from + body.length) end = from + lines.slice(0, bare.findLastIndex(Boolean) + 1).join('\n').length;
    const begins = !source.slice(at, start).trim();
    const opens = !bare[0];
    const closes = !close || !bare.at(-1);
    // 还没收尾的，最后一行没写完：不画它（见 latex.ts 的 nodes），也不看里面写了什么
    const drawn = close ? lines : lines.slice(0, -1);
    const isUnsure = !(begins && opens) && isLatest(page, end);
    const fills = close
      ? !isUnsure && ((opens && closes) || (begins && !lineAt(source, end).trim()))
      : opens && (begins || lines.length === 2);
    if (!bare.some(Boolean) || (dollars && !fills && !hasCommand(drawn.join('\n')))) continue;
    const spaced = (begins && opens && closes) || (!dollars && close);
    const broken = lines.some((line, n) => {
      if (n === 0) return false;
      if (!bare[n]) return !spaced && n < lines.length - 1;
      const edge = !close && opens && n === 1 ? inside : dollars ? Math.min(inside, own) : 0;
      const left = widthOf(leads[n]) < edge && ((n > 1 && !bare[n - 1]) || NEXT.test(line));
      return left || (n < drawn.length && SEPARATOR.test(line)) || FENCE.test(line);
    });
    if (broken) continue;
    let line = from;
    for (const [n, { length }] of lines.entries()) {
      quote(page, line, leads[n]);
      line += length + 1;
    }
    return [start, end];
  }
}

/** 一行开头引用的 > 与空白：与 end 前面这一行里读到的一样多，至多这几个 */
function leadIn({ source, quotes }: Page, end: number): RegExp {
  let count = 0;
  for (let at = source.lastIndexOf('\n', end - 1) + 1; at < end; at++) if (quotes.has(at)) count++;
  return new RegExp(`^(?:[ \\t]*>){0,${count}}[ \\t]*`);
}
/** 从 at 起的 lead 里的 > 都是引用的 */
const quote = ({ quotes }: Page, at: number, lead: string) => {
  for (const { index } of lead.matchAll(/>/g)) quotes.add(at + index);
};
/** 从 at 起的一行解析器还没读到，它接着前面那一行：先记下引用的 > */
export const quoteNext = (page: Page, at: number) =>
  quote(page, at, leadIn(page, at - 1).exec(lineAt(page.source, at))![0]);

// ---- 一行的替身 ----

/** 让解析器自带的构造隔着替身读，见 latex.ts 的 through */
export interface Disguise {
  /** 从这里起的第 n 行的替身，给不出的不认。里面换行后面的是补给它的，不在原文里 */
  look(this: TokenizeContext, n: number): string | undefined;
  /** 要不要与从 next 起的下一行隔开：读到这一行为止，后面的构造也不接着它算 */
  apart?(next: number): boolean;
}

const DISPLAYS = new RegExp(`${HEAD}${HIDDEN}*`, 'g');
/** 一行的替身里，整块排的公式各从哪里到哪里 */
export const displaysIn = (line: string) =>
  [...line.matchAll(DISPLAYS)].map(({ 0: { length }, index }) => [index, index + length]);

/** 从 at 起的一行的替身，与原文一样长：公式里的换行也顶替掉，所以跨行的公式不断行。参数见 nextDisplay */
export function hide(page: Page, at: number, inside: number, own: number, isRow = false): string {
  let line = '';
  for (;;) {
    const from = at + line.length;
    const found = nextDisplay(page, from, inside, own, isRow);
    if (!found) return line + lineAt(page.source, from);
    line += page.source.slice(from, found[0]) + HEAD.padEnd(found[1] - found[0], HIDDEN);
  }
}

// ---- 位置 ----

/** 从 at 起合乎 pattern（带 y）的一截到哪里为止，没有时是 at */
export function reach(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : at;
}
/** 正在输出，end 后面还没写到字。收尾的 $ 到这里时先不算：接着写数字或 $ 的不是收尾，写别的字的没占满整行 */
export const isLatest = ({ source, streaming }: Page, end: number) =>
  streaming && reach(/[ \t]*/y, source, end) === source.length;
/** 从 at 起到行末 */
export const lineAt = (text: string, at: number) => text.slice(at, reach(/[^\n]*/y, text, at));
/** 一截行首有多宽：制表符补到下一个四的倍数 */
const widthOf = (lead: string) =>
  [...lead].reduce((width, char) => (char === '\t' ? width - (width % 4) + 4 : width + 1), 0);
/** at 所在的一行里，它前面的 */
export const leadOf = (text: string, at: number) => text.slice(text.lastIndexOf('\n', at) + 1, at);
/** 正要读的一行从第几格写起。它自己多缩进的几格不算，脚注的记号也不算：后面的行不必缩进得那么多 */
export function columnOf({ source }: Page, { events, now }: TokenizeContext): number {
  const last = events.at(-1)?.[1];
  const { offset } = last?.type === 'linePrefix' ? last.start : now();
  return widthOf(leadOf(source, offset).replace(/\[\^.+\]:[ \t]*/, ''));
}
