// ============================================================
// table.ts — 表格的写法：公式里的竖线不是列线，分隔行的列数照表头修好
// ============================================================

import type { TokenizeContext } from 'micromark-util-types';
import {
  columnOf,
  countCols,
  type Disguise,
  hide,
  leadOf,
  lineAt,
  nextDisplay,
  type Page,
  quoteNext,
  SEPARATOR,
  unbarred,
  undollared,
} from './formula.js';

/** 分隔行里写对了的各格 */
const marksOf = (separator: string) =>
  separator.split('|').flatMap(cell => /^[ \t>]*(:?-+:?)\s*$/.exec(cell)?.[1] ?? []);
/** 末尾的空格子不算，有几格 */
const filled = (text: string) => countCols(/^.*[^\s|]/s.exec(text)?.[0] ?? '');
/** 表头与分隔行的列数对得上时，有几列 */
const matching = (head: string, separator: string) => {
  const count = SEPARATOR.test(separator) ? countCols(separator) : 0;
  return count === marksOf(separator).length && count === countCols(head) ? count : 0;
};

/** 分隔行照表头修好的样子，与原来的一样长，长出来的写在换行后面 */
const mend = (separator: string, count: number) => {
  const marks = marksOf(separator);
  const cells = Array.from({ length: count }, (_, n) => marks[n] ?? '---');
  return `${separator.replace(/\S.*/s, old => '|'.padEnd(old.length))}\n${cells.join('|')}`;
};

/** 表身里像分隔行的一行真是分隔行。每格只有一个 `-` 的不是，那是占位的 */
const isRule = (separator: string) => /--|:/.test(separator);

/** 前面紧接着的是表格的一行 */
const isBody = ({ events }: TokenizeContext): boolean => {
  const last = events.findLast(([, { type }]) => type !== 'lineEnding' && type !== 'linePrefix');
  return /^table(?:Head|Row)$/.test(last?.[1].type ?? '');
};
/** 表格里从 at 起的一行，遮住公式与它里面的竖线 */
const read = (page: Page, at: number, inside: number) => unbarred(hide(page, at, inside, inside, true));
/**
 * 从 at 起的一行是表身：接着表格，表头写了外侧竖线的以竖线开头，没写的里面有竖线。别的行渲染器也当表身，只有里面有整块排的公式的不是，
 * 那是接在表格后面的一段
 */
export const isRow = (page: Page, self: TokenizeContext, at: number, inside: number): boolean => {
  if (!isBody(self)) return false;
  const line = read(page, at, inside);
  return page.barred ? line.startsWith('|') : line.includes('|');
};

/** 修了分隔行的表格里的一行，表头也是 */
export interface Row {
  /** 下一行从哪里起 */
  under: number;
  /** 有几格。没有竖线的、正在输出还没写完的是 0 */
  cols: number;
  /** 末尾的空格子不算，有几格。只有横线的里面没有内容，是 0；正在输出、还看不出下一行是不是分隔行的，可能是另一张的表头，也是 0 */
  filled: number;
  /** 下一行是占位的，不是分隔行 */
  isAboveFiller: boolean;
  /** 下一行是对得上它的分隔行，它是另一张的表头：那一张有几列 */
  heads: number;
  /** 下一行是对不上它的分隔行：那里写了几列 */
  written?: number;
}

/**
 * 一张表格前 n 行之后的一行是紧接着的另一张的表头：下一行是对得上它的分隔行，列数与这一张不同。这一条与这一张的分隔行写得一样宽、前面的
 * 表身也有这么宽的不算，那是又写了一遍
 */
const isNext = (table: Row[], { heads }: Row, n = table.length): boolean => {
  const [{ cols, written }] = table;
  return heads > 0 && heads !== cols && !(heads === written && table.slice(1, n).some(row => row.cols === heads));
};

/**
 * 第 n 行起的一张照表头修，修错了：表身的宽度说明错的是表头。
 * - 表头比分隔行多、表身每一行都放得进分隔行那么多列：多出来的竖线在表头的某一格里、没有转义，照它补列会让表身错位；
 * - 表身有放不进表头的（末尾的空格子不算）：表头漏了一格，照它修成表格的话，表身多出来的格子不显示
 *
 * 表头比分隔行多、正在输出时，写到放不进分隔行的一行才算修对：先当成修对的话，下一行可能又要改回来
 */
const isWrong = (rows: Row[], n: number, streaming: boolean): boolean => {
  const { cols, written } = rows[n];
  if (written === undefined) return false;
  // 表身里的一张，下一行是它的分隔行
  const table = [rows[n], ...rows.slice(n ? n + 2 : 1)];
  let [width, most] = [0, 0];
  for (let k = 1; k < table.length && !isNext(table, table[k], k); k++) {
    [width, most] = [Math.max(width, table[k].cols), Math.max(most, table[k].filled)];
  }
  return most > cols || (cols > written && (streaming || width > 0) && width <= written);
};

/**
 * 一张修了的表格修错了的话，要不修的各分隔行从哪里起：它自己的，与它退成文字之后露出来的：占位的，又写了一遍的，与表身里的另几张里也修
 * 错了的
 */
export const wrongIn = (rows: Row[], streaming: boolean): number[] => {
  const isAgain = ({ heads }: Row) => heads > 0 && heads !== rows[0].cols;
  return isWrong(rows, 0, streaming)
    ? rows.flatMap((row, n) => (row.isAboveFiller || isAgain(row) || isWrong(rows, n, streaming) ? [row.under] : []))
    : [];
};

/**
 * 表格的替身。分隔行的列数对不上表头的按表头修好：模型常多打或少打一根竖线，渲染器遇到列数不等会把整张表当成一段文字。多的截断，少的补
 * `---`，对齐符号照留。边读边记下各行有几格，读完再看修得对不对（{@link wrongIn}）。修好的后面不空行接着列数不同的另一张时，两张各是
 * 各的
 */
export function tables(page: Page): Disguise {
  /** 正读的这一张，没修的没有 */
  let table: Row[] | undefined;
  /** 正读的这一张，表头有几格 */
  let cols = 0;
  /** 正读的一行从第几格写起 */
  let inside = 0;

  const rowOf = (at: number, line: string): Row => {
    const under = at + line.length + 1;
    const separator = lineAt(page.source, under);
    const right = matching(line, separator);
    const isCounted = line.includes('|') && (!page.streaming || under <= page.source.length);
    const isPending = page.streaming && /^[ \t>|:-]*$/.test(page.source.slice(under));
    return {
      under,
      cols: isCounted ? countCols(line) : 0,
      filled: isPending || SEPARATOR.test(line) ? 0 : filled(line),
      isAboveFiller: SEPARATOR.test(separator) && !isRule(separator),
      heads: isRule(separator) ? right : 0,
      written: isCounted && !right && SEPARATOR.test(separator) ? marksOf(separator).length : undefined,
    };
  };

  return {
    look(n) {
      const at = this.now().offset;
      if (n > 0) return table ? mend(lineAt(page.source, at), table[0].cols) : lineAt(page.source, at);
      inside = columnOf(page, this);
      const line = read(page, at, inside);
      const row = rowOf(at, line);
      if (isBody(this)) {
        const isAfter = !isRow(page, this, at, inside) && nextDisplay(page, at, inside, inside);
        // 到了列表项、引用外面的一行解析器也不当表身
        if (isAfter || this.parser.lazy[this.now().line]) return undefined;
        // 比表头多的格子不显示：`$` 公式里的竖线不算、正好与表头一样多的，多出来的是公式里的
        const shown = row.cols > cols ? undollared(line, cols) : line;
        table?.push(rowOf(at, shown));
        return shown;
      }
      const separator = lineAt(page.source, row.under);
      if (!SEPARATOR.test(separator)) return undefined;
      // 正在输出，跨行公式的开头后面没写完的一行归公式（见 nextDisplay）
      if (hide(page, at, inside, inside).length > line.length) return undefined;
      table = undefined;
      cols = countCols(line);
      page.barred = line.startsWith('|');
      // 不修的分隔行不是下一行的表头
      if (page.refused.has(at - leadOf(page.source, at).length)) page.refused.add(row.under);
      if (page.refused.has(row.under)) return undefined;
      if (matching(line, separator)) return line;
      if (row.written === undefined) {
        page.refused.add(row.under);
        return undefined;
      }
      table = [row];
      // 试探能不能打断一段文字的，读完分隔行就停，没有表身可比
      if (!this.interrupt) page.mended.push(table);
      return line;
    },
    apart: next => {
      if (!table) return false;
      quoteNext(page, next);
      const row = rowOf(next, read(page, next, inside));
      // 正在输出的，那一条分隔行写完一行才算
      return isNext(table, row) && (!page.streaming || page.source.includes('\n', row.under));
    },
  };
}
