// ============================================================
// latex.ts — 公式与表格的写法，在解析 Markdown 时认。只改显示，存下的原文不动
//
// 公式是解析器的一条语法：代码、链接、转义、段落与格子到哪里为止都由解析器管，这里不另写一套认法。整块排的公式能跨行，里面的行不能
// 当成列表、引用、表格的一行：解析器读到它的开头时当场定下末尾，到末尾为止的每一行都归它。自成一行的是一块（block）；段落、标题、表格照
// 自带的读，只是隔着一层替身（through）；外面的列表项、引用、脚注这时都算接上（held）。
// 一头在外、一头在代码或链接里的不是公式：文里有这两样时先解析一遍，记下它们在哪里。
// 公式到哪里为止见 formula.ts，表格的分隔行见 table.ts
// ============================================================

import { blankLine, blockQuote, content, headingAtx, htmlText, list, setextUnderline } from 'micromark-core-commonmark';
import type * as Micromark from 'micromark-util-types';
import type { Code, Construct, Effects, Event, State, Token, TokenizeContext, TokenType } from 'micromark-util-types';
import {
  ANY_FORMULA,
  columnOf,
  type Disguise,
  displaysIn,
  FORMULA,
  HIDDEN,
  hide,
  INDENT,
  isLatest,
  isProse,
  leadOf,
  lineAt,
  nextDisplay,
  type Page,
  reach,
} from './formula.js';
import { isRow, tables, wrongIn } from './table.js';

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    mathInline: 'mathInline';
    mathDisplay: 'mathDisplay';
    mathChunk: 'mathChunk';
  }
}

/** 语法树的节点，只写这里用到的。解析完再补上的节点（没配成链接的 `[` 后面的网址）没有 position */
interface Node {
  type: string;
  value?: string;
  children?: Node[];
  position?: { start: { offset: number }; end: { offset: number } };
  data?: object;
  /** 列表项里有几段。不写的话，各段的外壳去掉，连成一行 */
  spread?: boolean;
}
interface Processor {
  parser: (text: string) => Node;
  data(): { micromarkExtensions?: Micromark.Extension[]; fromMarkdownExtensions?: object[] };
}
/** 照记号写出语法树的一方 */
interface Compiler {
  stack: Node[];
  enter(node: Node, token: Token): void;
  exit(token: Token): void;
  sliceSerialize(token: Token): string;
}

/** remark 插件：认公式，修表格的分隔行。排在 remark-gfm 后面。streaming 为这段还在输出 */
export function mathAndTables(this: unknown, { streaming }: { streaming: boolean }) {
  const processor = this as Processor;
  const { parser } = processor;
  const data = processor.data();
  const page = { source: '', streaming } as Page;
  data.micromarkExtensions = [...data.micromarkExtensions!, syntax(page, data.micromarkExtensions![0])];
  data.fromMarkdownExtensions = [...data.fromMarkdownExtensions!, nodes(page)];
  const parse = (owners?: Uint32Array, refused = new Set<number>()): Node => {
    Object.assign(page, {
      owners,
      open: false,
      displays: new Map(),
      ends: new Set(),
      barred: false,
      lines: new Map(),
      quotes: new Set(),
      mended: [],
      refused,
    });
    const tree = parser(page.source);
    // 表身到哪里为止由解析器定，读完才知道修得对不对：修错了的记下不修，再读一遍
    const wrong = page.mended.flatMap(rows => wrongIn(rows, page.streaming));
    for (const separator of wrong) refused.add(separator);
    return wrong.length ? parse(owners, refused) : tree;
  };
  processor.parser = original => {
    // 解析器去掉开头的 BOM，记号的位置不算它；CRLF 与单独的回车都是换行；NUL 照解析器换成别的字，空出来给替身用
    const source = original.replace(/^\uFEFF+/, '').replace(/\r\n?/g, '\n');
    page.source = source.replaceAll('\0', '\uFFFD');
    const owned = MAY_OWN.test(source) && ANY_FORMULA.test(source);
    const tree = parse(owned ? ownersOf(page.source, parse()) : new Uint32Array());
    keepMarks(page, tree);
    return tree;
  };
}

/** 只有记号，里面什么都没有 */
const isEmpty = ({ children }: Node): boolean => !!children && children.length < 2 && children.every(isEmpty);

/**
 * 公式后面一行只写了列表或引用的记号（两个公式之间的 `+`、`>>`），解析器读成空的列表或引用，记号就不见了：照原文放回去。正在输出、刚写到
 * 这里的多半是列表，先不动
 */
function keepMarks(page: Page, parent: Node): void {
  const { source, streaming, ends } = page;
  const { children = [] } = parent;
  for (const [n, node] of children.entries()) {
    if (!/^(?:list|blockquote)$/.test(node.type) || !isEmpty(node)) {
      keepMarks(page, node);
      continue;
    }
    const { start, end } = node.position!;
    if (!isAfterFormula(page, start.offset) || (streaming && !source.slice(end.offset).trim())) continue;
    const value = lineAt(source, start.offset).trimEnd();
    children[n] = { type: 'paragraph', children: [{ type: 'text', value }] };
    parent.spread = true;
    // 再后面一行也只有一个记号的，同样放回去
    ends.add(start.offset + value.length);
  }
}

/** 有代码、链接或原始 HTML 的样子 */
const MAY_OWN = /`|\]\(|\]:|<[a-z!?/]|:\/\/|www\./i;

/** 代码、链接这些各在哪里，链接的地址另算一段。裸网址到 `}` 为止：再往后是公式里 `\href{...}` 的 */
function ownersOf(source: string, tree: Node): Uint32Array {
  const owners = new Uint32Array(source.length);
  /** 分了几段，看完了哪里 */
  let [count, at] = [0, 0];
  const visit = ({ type, position, children = [] }: Node): void => {
    if (!position) {
      // 补上的网址照它的字往后找，里面没有公式：一个字一段
      const url = type === 'link' ? children[0].value! : '';
      const from = url ? source.indexOf(url, at) : -1;
      if (from >= 0) for (at = from; at < from + url.length; at++) owners[at] = ++count;
      return;
    }
    const [from, to] = [position.start.offset, position.end.offset];
    if (/^(?:inlineCode|html|definition|link|image)/.test(type)) {
      owners.fill(++count, from, /\w/.test(source[from]) ? Math.min(to, reach(/[^}]*/y, source, from)) : to);
      owners.fill(++count, children.at(-1)?.position?.end.offset ?? to, to);
    }
    children.forEach(visit);
    at = to;
  };
  visit(tree);
  return owners;
}

/** 加给解析器的语法。gfm 为 remark-gfm 加的那一份：里面的表格与脚注换成包过的 */
function syntax(page: Page, gfm: Micromark.Extension): Micromark.Extension {
  gfm.flow!.null = [through(page, (gfm.flow!.null as Construct[])[0], tables(page))];
  gfm.document![91] = [held(page, (gfm.document![91] as Construct[])[0])];
  const items = Object.fromEntries([...'*+-0123456789'].map(mark => [mark.charCodeAt(0), held(page, item(page))]));
  // 自带的段落要等别的构造都不认才轮到：排在最后，就代替了它
  const paragraph = Object.assign(through(page, content, running(page, true)), { add: 'after' as const });
  return {
    disable: { null: ['htmlText', 'setextUnderline'] },
    document: { ...items, 62: held(page, quoted(page)) },
    flow: {
      35: through(page, headingAtx, running(page, false)),
      36: block(page),
      45: underline(page),
      61: underline(page),
      92: block(page),
      null: paragraph,
    },
    text: { 36: formula(page), 60: inlineHtml, 92: formula(page) },
  };
}

/** 换行都记成小于 -2 的数，制表符是 -2 与后面补的 -1 */
const isBreak = (code: Code) => code !== null && code < -2;

/** 一直读到 end，记成 type。一个字一笔：换行要单独记，解析器照它把读到的分回各行 */
function reads(page: Page, self: TokenizeContext, effects: Effects, type: TokenType, end: number, then: State): State {
  const step: State = code => {
    // 制表符后面补的空位不在原文里
    if (code === null || (code !== -1 && self.now().offset >= end)) {
      effects.exit(type);
      return then(code);
    }
    if (type === 'mathDisplay') page.open = isBreak(code);
    effects.enter('mathChunk');
    effects.consume(code);
    effects.exit('mathChunk');
    return step;
  };
  effects.enter(type);
  return step;
}

/** 段落、标题与格子里的公式 */
const formula = (page: Page): Construct => ({
  name: 'formula',
  tokenize(effects, ok, nok) {
    const { source, owners, displays } = page;
    const at = this.now().offset;
    const before = this.events.at(-1)?.[1].type;
    // 一串 $ 从头认起，转义过的不算在内
    if (!owners || (source[at] === '$' && this.previous === 36 && before !== 'characterEscape')) return nok;
    const display = displays.get(at);
    // 整块排的前后本来就另起一行：后面的空白与换行不要，连同下一行引用的 >
    if (display) {
      let last = reach(/[ \t]*\n?/y, source, display);
      while (/[ \t]/.test(source[last]) || page.quotes.has(last)) last++;
      return reads(page, this, effects, 'mathDisplay', last, ok);
    }
    const end = reach(FORMULA, source, at);
    const alone = isProse(source.slice(at, end));
    if (end === at || owners[at] !== owners[end - 1] || (source[at] === '$' && isLatest(page, end))) return nok;
    // 整块排的公式把后面的换行也读掉了，它后面的看原文
    const inLine = before === 'mathDisplay' ? leadOf(source, at).replace(INDENT, '') : before;
    if (alone && inLine && inLine !== 'lineEnding' && inLine !== 'linePrefix') return nok;
    return reads(page, this, effects, 'mathInline', end, code => {
      // 表格的一格在这之前就收住了
      if (this.now().offset < end) return nok(code);
      return alone ? effects.check(blankLine, ok, nok)(code) : ok(code);
    });
  },
});

/** 自成一行的公式 */
const block = (page: Page): Construct => ({
  name: 'formulaBlock',
  get concrete() {
    return page.open;
  },
  tokenize(effects, ok, nok) {
    const at = this.now().offset;
    const inside = columnOf(page, this);
    if (isRow(page, this, at, inside)) return nok;
    const [start, end = at] = nextDisplay(page, at, inside, inside) ?? [];
    if (start !== at || lineAt(page.source, end).trim()) return nok;
    page.ends.add(end);
    const last = end + lineAt(page.source, end).length;
    return this.interrupt ? ok : reads(page, this, effects, 'mathDisplay', last, ok);
  },
});

/** 列表项、引用、脚注：公式读完之前每一行都算接上。引用的 > 一层去掉一个，大于号与缩进留给公式 */
function held(page: Page, construct: Construct): Construct {
  const tokenize: Construct['tokenize'] = function (effects, ok, nok) {
    if (!page.open) return construct.continuation!.tokenize.call(this, effects, ok, nok);
    // 公式的开头那一行没跟着缩进时，列表项记着要收
    this.containerState!._closeFlow = undefined;
    const mark = markFrom(page, this);
    return page.quotes.has(mark) ? reads(page, this, effects, 'linePrefix', mark + 1, ok) : ok;
  };
  return { ...construct, continuation: { ...construct.continuation, tokenize } };
}

/** 引用的 > 要是有，在哪里 */
const markFrom = ({ source }: Page, self: TokenizeContext) => reach(/[ \t]*/y, source, self.now().offset);

/**
 * at 前面隔着空白与引用的 > 是整块排的公式，或占满一整行的行内公式。渲染器把编号、横线读成什么要看前面是不是一段文字：不从 1 起的编号打不断
 * 它，横线把它变成标题。公式自成一块，后面的编号照样另起列表，横线照样是分隔线
 */
function isAfterFormula({ source, ends }: Page, at: number): boolean {
  while (/[\s>]/.test(source[at - 1])) at--;
  return ends.has(at);
}

/** 列表项的开头 */
const item = (page: Page): Construct => ({
  ...list,
  tokenize(effects, ok, nok) {
    if (isAfterFormula(page, this.now().offset)) this.interrupt = false;
    return list.tokenize.call(this, effects, ok, nok);
  },
});

/** 标题的下划线 */
const underline = (page: Page): Construct => ({
  ...setextUnderline,
  name: 'underline',
  tokenize(effects, ok, nok) {
    return isAfterFormula(page, this.now().offset) ? nok : setextUnderline.tokenize.call(this, effects, ok, nok);
  },
});

/** 引用，读到的 > 记进 quotes */
function quoted(page: Page): Construct {
  const marks = (tokenize: Construct['tokenize']): Construct['tokenize'] =>
    function (effects, ok, nok) {
      const mark = markFrom(page, this);
      const read: State = code => {
        page.quotes.add(mark);
        return ok(code);
      };
      return tokenize.call(this, effects, read, nok);
    };
  const { tokenize, continuation } = blockQuote;
  return { ...blockQuote, tokenize: marks(tokenize), continuation: { tokenize: marks(continuation!.tokenize) } };
}

/** 行内的 HTML 到不了空行后面。段落里本来没有空行，跨行公式里的有，自带的读到会出错，由这个代替 */
const inlineHtml: Construct = {
  tokenize(effects, ok, nok) {
    let [blank, done] = [false, false];
    const leave = (then: State) => (code: Code) => {
      done = true;
      return then(code);
    };
    const until = (state: State | undefined): State | undefined => {
      if (done) return state;
      return code => {
        if (blank && isBreak(code)) return nok(code);
        blank = isBreak(code) || (blank && (code === 32 || code === -2 || code === -1));
        return until(state!(code));
      };
    };
    return until(htmlText.tokenize.call(this, effects, leave(ok), leave(nok)))!;
  },
};

/** 段落与标题的替身 */
function running(page: Page, isParagraph: boolean): Disguise {
  let inside = 0;
  return {
    look(n) {
      const at = this.now().offset;
      // 只看它打不打断前面的段落：段落打断不了，标题看这一行就知道，往后读的话，这几行会算成前面那一段的
      if (this.interrupt) return isParagraph ? undefined : lineAt(page.source, at);
      const own = columnOf(page, this);
      if (n === 0) inside = own;
      return hide(page, at, inside, own);
    },
  };
}

/** 让自带的构造隔着替身读，记下的仍是原文 */
function through(page: Page, construct: Construct, disguise: Disguise): Construct {
  const { resolve, resolveAll } = construct;
  return {
    ...construct,
    get concrete() {
      return page.open;
    },
    resolve: resolve && ((events, context) => byLine(page, resolve(byLine(page, events), context))),
    resolveAll: resolveAll && ((events, context) => byLine(page, resolveAll(events, context))),
    tokenize(effects, ok, nok) {
      let [line, start, n, fresh, done] = ['', 0, 0, true, false];
      /** 正读到的字，补给它的是 undefined */
      let real: Code | undefined;
      /** 补的记号占不到字，effects 不收 */
      const added: Token[] = [];
      const push = (side: Event[0], token: Token) => {
        this.events.push([side, token, this]);
        return token;
      };
      const add = (type: TokenType) => push('enter', { type, start: this.now(), end: this.now() });
      const leave = (then: State) => () => {
        done = true;
        if (disguise.apart?.(this.now().offset + 1)) push('exit', add('whitespace'));
        return then(real!);
      };
      const disguised: Effects = {
        ...effects,
        enter: (type, fields) => (real === undefined ? added[added.push(add(type)) - 1] : effects.enter(type, fields)),
        exit: type => (added.length ? push('exit', added.pop()!) : effects.exit(type)),
        consume: () => {
          if (real === undefined) return;
          fresh = isBreak(real);
          page.open = fresh && line[this.now().offset - start] === HIDDEN;
          effects.consume(real);
        },
      };
      let state: State | undefined = construct.tokenize.call(this, disguised, leave(ok), leave(nok));
      const step: State = code => {
        const now = this.now();
        if (fresh && page.open) page.lines.set(now.line, now);
        else if (fresh) {
          const seen = disguise.look.call(this, n++);
          if (seen === undefined) return nok(code);
          [line, start] = [seen, now.offset];
          for (const [from, to] of displaysIn(line)) {
            page.displays.set(start + from, start + to);
            page.ends.add(start + to);
          }
          const text = line.trim();
          if (reach(FORMULA, text, 0) === text.length) page.ends.add(start + line.trimEnd().length);
        }
        fresh = false;
        const shown = code === -1 ? undefined : line[now.offset - start];
        real = undefined;
        if (shown === '\n') for (const each of line.slice(now.offset - start + 1)) state = state!(each.charCodeAt(0));
        real = code;
        const same = code === null || !shown || shown === page.source[now.offset];
        state = state!(same ? code : shown.charCodeAt(0));
        return done ? state : step;
      };
      return step;
    },
  };
}

/** 要再解析的一块里有公式的换行时，照换行分成几块：解析器靠「一行一块」把里面的记号放回各行 */
function byLine(page: Page, events: Event[]): Event[] {
  let piece: Token | undefined;
  return events.flatMap(([side, token, context]) => {
    // 这样的一块，开头后面就是它的末尾
    const out: Event[] = [[side, piece ?? token, context]];
    piece = side === 'enter' && token.contentType ? token : undefined;
    for (let line = token.start.line + 1; piece && line <= piece.end.line; line++) {
      const start = page.lines.get(line);
      if (!start || start.offset >= piece.end.offset) continue;
      const rest: Token = { ...piece, start, previous: piece };
      if (rest.next) rest.next.previous = rest;
      Object.assign(piece, { end: start, next: rest });
      out.push(['exit', piece, context], ['enter', rest, context]);
      piece = rest;
    }
    return out;
  });
}

const CLOSE = /(?:\$\$|\\\])\s*$/;
/** 环境、花括号、`\left` 与 `\right` 的开头与收尾 */
const OPENS = /\\(?:begin|left)(?![a-zA-Z])|\{/;
const SHUTS = /\\(?:end|right)(?![a-zA-Z])|\}/;

/** 还没收尾的公式写完了这几行，画哪几行：到环境、花括号、`\left` 与 `\right` 都收了尾的一行为止，没有这样一行的全画 */
function whole(lines: string[]): string[] {
  let [depth, count] = [0, 0];
  for (const [n, line] of lines.entries()) {
    const bare = line.replace(/\\[^a-zA-Z]/g, '');
    depth += bare.split(OPENS).length - bare.split(SHUTS).length;
    if (depth === 0 && line.trim()) count = n + 1;
  }
  return lines.slice(0, count || undefined);
}

/**
 * 公式的节点。整块排的去掉各行共同的缩进与首尾的空行，紧挨在前面的空白与换行也不要：它本来就另起一行。正在输出、还没收尾的，没写完的
 * 最后一行与没收尾的环境不画：LaTeX 写到一半排不出来，画的话会在公式与源码之间来回换
 */
function nodes(page: Page) {
  function enter(this: Compiler, token: Token): void {
    const display = token.type === 'mathDisplay';
    const text = this.sliceSerialize(token);
    const mark = /^\$(?!\$)/.test(text) ? 1 : 2;
    let value = text.slice(mark, -mark);
    if (display) {
      const isShut = CLOSE.test(text);
      const lines = text.slice(2).replace(CLOSE, '').split('\n');
      if (!isShut && token.end.offset === page.source.length) lines.pop();
      if (!lines.some(line => line.trim())) {
        // 头一行还没写完：照原文显示，自成一块的是一段
        const isAlone = !/^(?:paragraph|heading)$/.test(this.stack.at(-1)!.type);
        if (isAlone) this.enter({ type: 'paragraph', children: [] }, token);
        this.enter({ type: 'text', value: text }, token);
        if (isAlone) this.exit(token);
        return;
      }
      const [first, ...rest] = (isShut ? lines : whole(lines)).map(line => line.trimEnd());
      const indent = Math.min(...rest.filter(Boolean).map(line => /^\s*/.exec(line)![0].length));
      value = [first, ...rest.map(line => line.slice(indent))].join('\n').trim();
      const before = this.stack.at(-1)!.children!.at(-1);
      if (before?.type === 'text') before.value = before.value!.trimEnd();
    }
    const className = ['language-math', display ? 'math-display' : 'math-inline'];
    const data = { hName: 'code', hProperties: { className }, hChildren: [{ type: 'text', value }] };
    this.enter({ type: display ? 'math' : 'inlineMath', value, data }, token);
  }
  function exit(this: Compiler, token: Token): void {
    this.exit(token);
  }
  return { enter: { mathInline: enter, mathDisplay: enter }, exit: { mathInline: exit, mathDisplay: exit } };
}
