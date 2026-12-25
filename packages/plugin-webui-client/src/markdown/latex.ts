// ============================================================
// latex.ts — 公式与表格的写法：解析之前逐行理一遍，公式在解析时认。只改显示，存下的原文不动
//
// 公式只看定界符两头挨着什么，不看里面写了什么
// ============================================================

import type * as Micromark from 'micromark-util-types';
import type { Construct, State, Token } from 'micromark-util-types';

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    math: 'math';
    mathChunk: 'mathChunk';
  }
}

interface Processor {
  parser: (text: string) => unknown;
  data(): { micromarkExtensions?: Micromark.Extension[]; fromMarkdownExtensions?: object[] };
}
/** 照记号写出语法树的一方 */
interface Compiler {
  enter(node: object, token: Token): void;
  exit(token: Token): void;
  sliceSerialize(token: Token): string;
}

// ---- 公式 ----

// 转义的定界符不算；里面有反引号（\x60）的不是公式，反引号归代码
const PAREN = String.raw`\\\((?!\s*\\\))(?:[^\\\x60]|\\[^()])*\\\)`;
const BRACKET = String.raw`\\\[(?!\s*\\\])(?:[^\\\x60]|\\[^[\]])*\\\]`;
/** 「（$$）」「甲店 $$，」这样后面就是标点的写的是价位、单位，不开头；前面就是括号的不收尾 */
const double = (inner: string) =>
  String.raw`(?<!(?<!\\)\$)\$\$(?![$)），。、；：]|\s*\$\$)(?:[^$\\\x60${inner}]|\\[\s\S]|\$(?!\$))*(?<![(（])\$\$(?!\$)`;
/** 跨行的 `$$`：开头在行末、收尾在行首，或开头后面（括号、正负号不算）是半角的字。别的多半是价位，后面是汉字与标点 */
const LINES = String.raw`(?=\$\$[ \t]*(?:[([{|+-]*[\w\\]|\r?\n(?:[^$]|\$(?!\$))*\n[ \t>]*\$\$))${double('')}`;
/** 读到有字的最后一行：引用里刚换行时只有一个 `>`，不算 */
const REST = String.raw`[\s\S]*[^\s>][^\r\n]*`;
/** 后面再没有收尾的，读到末尾，与没收尾的代码围栏一样。`$$` 后面、或下一行开头是命令或单独一个字母，写在行末的价位不算 */
const UNCLOSED = String.raw`\$\$(?:[ \t]*\r?\n[ \t>]*)?(?=\\[A-Za-z]|[A-Za-z][^A-Za-z])(?![\s\S]*\$\$)${REST}|\\\[[ \t]*\r?\n(?![\s\S]*\\\])${REST}`;
/** 序数与复数的词尾，如「$n$th」 */
const ENDING = '(?:st|nd|rd|th|s)(?![A-Za-z])';
/** 同一行的两个 `$$`，或两个 `$`：中间没有别的 `$`，里侧都紧跟非空白，外侧都不紧挨字母或数字，后面也不是命令（多半是金额与变量名） */
const DOLLARS = String.raw`${double(String.raw`\r\n`)}|(?<![A-Za-z\d]|(?<!\\)\$)\$(?![\s$)），。、；：])(?:[^$\\\x60\r\n]|\\.)*(?<![\s(（])\$(?!(?!${ENDING})[A-Za-z\d$]|\\[A-Za-z])`;
/** 段落、标题与格子里的 */
const INLINE = new RegExp([PAREN, BRACKET, LINES, DOLLARS].join('|'), 'y');
/** 自成一块的：行首开头、行末收尾，中间可以有空行。没收尾的，`$$` 独占一行就算 */
const BLOCK = new RegExp(
  String.raw`(?:${double('')}|${BRACKET})[ \t]*(?![^\r\n])|${UNCLOSED}|\$\$[ \t]*\r?\n(?![\s\S]*\$\$)${REST}`,
  'y',
);
/** 整块排的：里面有换行，或用了只有整块排才能用的命令 */
const DISPLAY = /^(?:\$\$|\\\[)[\s\S]*?(?:[\r\n]|\\tag\b|\\begin\{(?:align|alignat|equation|gather|split|CD)\*?\})/;

/** remark 插件：认公式，补齐表格的分隔行。排在 remark-gfm 后面。streaming 为这段还在输出 */
export function mathAndTables(this: unknown, { streaming }: { streaming: boolean }) {
  const processor = this as Processor;
  const { parser } = processor;
  const data = processor.data();
  const page = { source: '', streaming };
  const [block, inline] = [formula(page, BLOCK), formula(page, INLINE)];
  data.micromarkExtensions!.push({ flow: { 36: block, 92: block }, text: { 36: inline, 92: inline } });
  data.fromMarkdownExtensions!.push({ enter: { math: enter }, exit: { math: exit } });
  processor.parser = text => {
    // 解析器去掉开头的 BOM，记号的位置不算它
    page.source = fitTables(isolate(text.replace(/^\uFEFF+/, '')));
    return parser(page.source);
  };
}

/** 从原文里找到末尾，一直读到那里。先读到了这一段、这一格或这一个列表项末尾的不是公式 */
const formula = (page: { source: string; streaming: boolean }, pattern: RegExp): Construct => ({
  name: 'formula',
  // 自成一块的，里面的行不当成列表、引用
  concrete: pattern === BLOCK,
  tokenize(effects, ok, nok) {
    pattern.lastIndex = this.now().offset;
    const text = pattern.exec(page.source)?.[0];
    // 自成一块的只收整块排的，别的归段落
    if (!text || (pattern === BLOCK && !DISPLAY.test(text))) return nok;
    const end = pattern.lastIndex;
    // 后面还没写到：接着写数字的是「$10-$20」这样的金额
    if (page.streaming && pattern === INLINE && end === page.source.length && text.endsWith('$')) return nok;
    if (this.interrupt) return ok;
    const step: State = code => {
      if (code !== -1 && this.now().offset >= end) {
        effects.exit('math');
        return ok(code);
      }
      if (code === null) return nok(code);
      // 一个字一笔：换行要单独记，解析器照它把读到的分回各行
      effects.enter('mathChunk');
      effects.consume(code);
      effects.exit('mathChunk');
      return step;
    };
    effects.enter('math');
    return step;
  },
});

/** 格子里公式的竖线，见 escapeBars：画的时候换回来，没画成公式的照字符引用显示成竖线 */
const BAR = '&vert;';

function enter(this: Compiler, token: Token): void {
  const text = this.sliceSerialize(token).trim();
  const isDisplay = DISPLAY.test(text);
  const tex = text.replace(/^(?:\$\$?|\\[([])|(?:\$\$?|\\[)\]])$/g, '').trim();
  const value = tex.replaceAll(BAR, '|');
  const className = ['language-math', isDisplay ? 'math-display' : 'math-inline'];
  const data = { hName: 'code', hProperties: { className }, hChildren: [{ type: 'text', value }] };
  this.enter({ type: isDisplay ? 'math' : 'inlineMath', value, data }, token);
}
function exit(this: Compiler, token: Token): void {
  this.exit(token);
}

// ---- 解析之前理一遍 ----

/** 行首的引用、列表项与标题的记号 */
const PREFIX = /^(?:[ \t]*(?:>|(?:[-*+]|#{1,6}|\d+[.)])[ \t]))*[ \t]*/;
/** 不看的：代码、同一行里成对的 `$$`、转义的反斜杠 */
const SKIPPED = String.raw`(?<tick>\x60+(?!\x60)|(?<=^[ \t>]*)~{3,}(?!~))[\s\S]*?(?<![\x60~])\k<tick>(?![\x60~])|(?<=^[ \t>]*)(?:\x60{3}|~{3})[\s\S]*|\$\$[^$\r\n]+\$\$|\\\\`;
const MATH = new RegExp(String.raw`${SKIPPED}|(?<math>(?<!\|[ \t]*)(?:${LINES}|${BRACKET}|${UNCLOSED}))[ \t]*`, 'gm');

/** 跨行的公式自成一块，前后还有字的各另起一行，里面的行才不会当成列表、引用与表格。写在格子里的不动 */
const isolate = (text: string) =>
  text.replace(MATH, (all: string, ...args) => {
    const [at, source, { math }] = args.slice(-3) as [number, string, { math?: string }];
    const own = math?.match(/\n[ \t>]*(?=[^\s>])/g)?.sort((a, b) => a.length - b.length)[0];
    if (!own) return all;
    const before = source.slice(source.lastIndexOf('\n', at) + 1, at);
    const prefix = PREFIX.exec(before)![0];
    // 模型常不跟着列表、引用缩进：缩得不够的照开头那一行的来，留在同一项里
    const opener = `\n${prefix.replace(/#+[ \t]/g, '').replace(/[^>\s]/g, ' ')}`;
    const lead = opener.length > own.length ? opener : own;
    const after = source.charAt(at + all.length);
    return `${before === prefix ? '' : lead}${math!.replaceAll(own, lead)}${/\S/.test(after) ? lead : ''}`;
  });

const SEPARATOR = /^(?=.*-)(?=.*\|)[|:-][ \t\r|:-]*$/;
/** 照 GFM 切成格：首尾的竖线不分格，`\|` 是格子里的竖线 */
const cellsOf = (row: string) =>
  row
    .replace(PREFIX, '')
    .replace(/\\[\\|]/g, 'x')
    .replace(/^\||\|?[ \t\r]*$/g, '')
    .split('|');
/** 公式里没转义的竖线写成 BAR，不当列线。行内代码里不认字符引用，写成 codeBar */
const escapeBars = (row: string, math: string, codeBar: string) =>
  row.replace(new RegExp(String.raw`(\x60+)[^\x60]*\x60+|${math}|\\.`, 'g'), (text, tick) =>
    text.replace(/(\\.)|\|/g, (_, escaped) => escaped ?? (tick ? codeBar : BAR)),
  );
/** 表头与表身的一行。`$` 也用来写金额，GFM 里行内代码的竖线也分格，多出格来了才看它们里面的 */
const fitRow = (row: string, cols: number) => {
  const fitted = escapeBars(row, `${PAREN}|${BRACKET}`, '|');
  return cellsOf(fitted).length > cols ? escapeBars(fitted, DOLLARS, '\\|') : fitted;
};

/**
 * 分隔行的格数与表头不同时，照表头补齐或裁掉：差一格，整张表就显示成带竖线的文字。代码围栏里的不动。
 * 表格到空行、跨行的公式或别的引用、列表项为止
 */
function fitTables(text: string): string {
  const lines = text.split('\n');
  let [fence, table, cols] = ['', '', 0];
  lines.forEach((line, n) => {
    const prefix = PREFIX.exec(line)![0];
    const rest = line.slice(prefix.length);
    const mark = /^(?:`{3,}|~{3,})/.exec(rest)?.[0];
    if (mark && (!fence || mark.startsWith(fence))) fence = fence ? '' : mark;
    if (fence) return;
    if (!cols && SEPARATOR.test(rest) && lines[n - 1]?.includes('|')) {
      const cells = cellsOf(rest).map(cell => /^:?-+:?$/.exec(cell.trim())?.[0]);
      lines[n - 1] = fitRow(lines[n - 1], cells.length);
      cols = cellsOf(lines[n - 1]).length;
      table = prefix.trim();
      if (cells.length === cols && !cells.includes(undefined)) return;
      lines[n] = `${prefix}|${Array.from({ length: cols }, (_, k) => cells[k] ?? '---').join('|')}|`;
    } else if (!rest.trim() || prefix.trim() !== table || /^(?:\$\$(?!.*\$\$)|\\\[(?!.*\\\]))/.test(rest)) cols = 0;
    else if (cols) lines[n] = fitRow(line, cols);
  });
  return lines.join('\n');
}
