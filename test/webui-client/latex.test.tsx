// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Markdown } from '../../packages/plugin-webui-client/src/markdown/Markdown.js';
import { stream } from '../helpers/interleave.js';

// ════════════════════════════════════════════════════════════
// 公式与表格的写法。公式只看定界符两头挨着什么，认不出的照字面显示；代码与链接里的不算；跨行的自成一块，没收尾的读到末尾。
// 格子里的公式，里面的竖线不当列线；分隔行的格数与表头不同时照表头修
// ════════════════════════════════════════════════════════════

afterEach(cleanup);

/** 显示出来的样子压成一行：行内公式写成 ⟦源码⟧、整块排的写成 【源码】、画不成的写成 ✗，表格一行一对花括号，其余照 HTML */
function look(text: string, streaming = false): string {
  const walk = (node: Node): string => {
    if (!(node instanceof Element)) return node.nodeValue ?? '';
    const math = () => node.querySelector('annotation')?.textContent;
    if (node.classList.contains('katex-error')) return '✗';
    if (node.classList.contains('katex-display')) return `【${math()}】`;
    if (node.classList.contains('katex')) return `⟦${math()}⟧`;
    if (node instanceof HTMLTableElement) {
      const rows = [...node.rows].map(row => `{${[...row.cells].map(cell => inner(cell)).join(' / ')}}`);
      return `<table>${rows.join('')}</table>`;
    }
    const tag = node.tagName.toLowerCase();
    if (tag === 'br' || tag === 'hr') return `<${tag}>`;
    return ['div', 'span'].includes(tag) ? inner(node) : `<${tag}>${inner(node)}</${tag}>`;
  };
  const inner = (node: Node) => [...node.childNodes].map(walk).join('');
  const view = render(<Markdown text={text} streaming={streaming} />);
  const shown = walk(view.container).replaceAll('<br>\n', '<br>');
  view.unmount();
  return shown.replace(/(?<=<[^<>]*>|】)\n|\n(?=<|【)/g, '');
}

describe('行内公式', () => {
  it.each([
    ['四种写法', '\\(|x|\\) 与 \\[a|b\\] 与 $$x^2$$ 与 $a$。', '⟦|x|⟧ 与 ⟦a|b⟧ 与 ⟦x^2⟧ 与 ⟦a⟧。'],
    ['里面有另一种定界符', '$$\\text{当 $x>0$ 时}$$', '⟦\\text{当 $x>0$ 时}⟧'],
    ['里面有转义的定界符', '$a \\$ b$ 与 \\(a \\\\ b\\)', '⟦a \\$ b⟧ 与 ⟦a \\\\ b⟧'],
    ['里面有中文', '其中 $m_{水}$ 是质量，$速度 = 路程 / 时间$', '其中 ⟦m_{水}⟧ 是质量，⟦速度 = 路程 / 时间⟧'],
    ['里面有网址、方括号', '$\\href{https://a.example}{x}$，$[0, 1)$', '⟦\\href{https://a.example}{x}⟧，⟦[0, 1)⟧'],
    ['紧挨着汉字与标点', '设$x$（$y$），比$m$:$n$=$2:3$', '设⟦x⟧（⟦y⟧），比⟦m⟧:⟦n⟧=⟦2:3⟧'],
    ['旁边有金额', '每件成本$8，设产量为$x$，共 $5。', '每件成本$8，设产量为⟦x⟧，共 $5。'],
    ['前面有金额，公式以命令开头', '每份$5，占比$\\alpha$', '每份$5，占比⟦\\alpha⟧'],
    ['后面有细空格与单位', '$9.8$\\, m', '⟦9.8⟧, m'],
    ['夹在两个金额中间', '固定成本 $100（$q=0$ 时），边际成本 $5', '固定成本 $100（⟦q=0⟧ 时），边际成本 $5'],
    ['旁边有转义的', '\\$$x$、\\$$$y$$ 与 \\$5', '$⟦x⟧、$⟦y⟧ 与 $5'],
    ['后面是序数、复数的词尾', '第 $n$th 项、第 $k$nd 个、各个 $x$s', '第 ⟦n⟧th 项、第 ⟦k⟧nd 个、各个 ⟦x⟧s'],
    ['里面有双竖线', '\\(\\|x\\|\\)', '⟦\\|x\\|⟧'],
    ['前面有没收尾的', '\\(a 与 \\[b 与 $c$', '(a 与 [b 与 ⟦c⟧'],
    ['前面有没收尾的同一种', '\\(a 与 \\(b\\)，\\[c 与 \\[d\\]', '(a 与 ⟦b⟧，[c 与 ⟦d⟧'],
  ])('是公式：%s', (_name, text, shown) => {
    expect(look(text)).toBe(`<p>${shown}</p>`);
  });

  it.each([
    ...['$5 和 $10', '价格 $5,$10', '一杯 $3.5，两杯 $6', '区间 $10-$20', '8$，共 13$', 'US$ 5 与 HK$ 6'],
    ...['$USER和$HOME', '第 $n$the 项', '$x$5', '$ x$ 与 $x $', '一个 $ 符号'],
    ...['$a$$b$', '图例 $$$a$$', '$$a$$$', '只有 $$b$ 一处', '$$ $$', '人均 $$ 起'],
    ...['甲（$$）、乙（$$）', '甲（$$）人均 $$ 起', '人均 $$ 的甲（$$）', '甲($$)人均 $$ 起', '人均 $$ 的甲($$)'],
    ...['甲店 $$，乙店 $$', '甲店 $$、乙店 $$。', '单价用$，总价也用$'],
    ...['售价（$）与成本（$）', '售价（$）与 5$', '共 $5（$）', '售价($)与 5$', '共 $5($)'],
  ])('照字面显示：%s', text => {
    expect(look(text)).toBe(`<p>${text}</p>`);
  });

  it('转义的定界符、隔着行的 $、里面空着的 \\( \\) 与 \\[ \\] 照字面显示', () => {
    expect(look('售价（$）\n成本（$）')).toBe('<p>售价（$）<br>成本（$）</p>');
    expect(look('\\$x$ 与 \\\\(x\\\\)')).toBe('<p>$x$ 与 \\(x\\)</p>');
    expect(look('见 \\\\[\nx\n\\] 与 \\[注\n后')).toBe('<p>见 \\[<br>x<br>] 与 [注<br>后</p>');
    expect(look('用 \\( \\) 与 \\[ \\] 写')).toBe('<p>用 ( ) 与 [ ] 写</p>');
  });

  it('正在输出时，收尾的 $ 是最后一个字的先照字面，等下一个字', () => {
    expect(look('区间 $10-$', true)).toBe('<p>区间 $10-$</p>');
    expect(look('设 $x$', true)).toBe('<p>设 $x$</p>');
    expect(look('设 $x$，', true)).toBe('<p>设 ⟦x⟧，</p>');
    expect(look('设 $x$')).toBe('<p>设 ⟦x⟧</p>');
    expect(look('设 \\(x\\)', true)).toBe('<p>设 ⟦x⟧</p>');
    expect(look('$$\nx\n$$', true)).toBe('【x】');
  });

  it.each([
    [
      '行内代码',
      '写作 `$x$`、`\\[y\\]` 与 `` $a$ ` ``',
      '写作 <code>$x$</code>、<code>\\[y\\]</code> 与 <code>$a$ `</code>',
    ],
    ['没收尾的写在行内代码里', '用 `$$x` 开头\n后', '用 <code>$$x</code> 开头<br>后'],
    [
      '跨行的，收尾写在行内代码里',
      '$$x\n与 `$$`，\\[\nx 与 `\\]`',
      '$$x<br>与 <code>$$</code>，[<br>x 与 <code>\\]</code>',
    ],
    ['三个反引号的行内代码', '```$a$``` 与 $b$', '<code>$a$</code> 与 ⟦b⟧'],
    [
      '一头在外、一头在行内代码里',
      '\\( 与 `\\)`，\\[ 与 `\\]`，$$ 与 `$$`，$5 与 `x$`',
      '( 与 <code>\\)</code>，[ 与 <code>\\]</code>，$$ 与 <code>$$</code>，$5 与 <code>x$</code>',
    ],
    [
      '网址',
      '$5 https://a.example/$x 与 www.a.example/?$a=1&$b=2',
      '$5 <a>https://a.example/$x</a> 与 <a>www.a.example/?$a=1&$b=2</a>',
    ],
    ['链接的地址', '每月 $5，见 [文档](https://a.example/$a)', '每月 $5，见 <a>文档</a>'],
    ['链接的文字里照认', '[$x$](https://a.example) 后 $y$', '<a>⟦x⟧</a> 后 ⟦y⟧'],
  ])('代码与链接：%s', (_name, text, shown) => {
    expect(look(text)).toBe(`<p>${shown}</p>`);
  });

  it.each([
    ['围栏', '```sh\necho $HOME/$USER\n$$\nx\n$$\n```', 'echo $HOME/$USER\n$$\nx\n$$'],
    ['引用里的 ~~~ 围栏', '> ~~~\n> $a$\n> ~~~', '$a$'],
    ['缩进四格的', '用法：\n\n    kill $$\n    echo $$', 'kill $$\necho $$'],
    ['正在输出、还没闭合的', '- ```sh\n  echo $HOME/$USER', 'echo $HOME/$USER'],
    ['围栏里，跨行的公式前后有字', '```\n设 $$\nx\n$$ 得\n```', '设 $$\nx\n$$ 得'],
    ['还没闭合的围栏里，同上', '说明：\n\n~~~\n设 $$\nx\n$$ 得', '设 $$\nx\n$$ 得'],
    ['还没闭合的围栏里又有反引号', '```\n用 `a` 设 $$\nx\n$$ 得', '用 `a` 设 $$\nx\n$$ 得'],
  ])('代码块一字不改：%s', (_name, text, code) => {
    expect(look(text, true)).toContain(`<code>${code}</code>`);
  });
});

describe('整块排的公式', () => {
  it.each([
    ['定界符各占一行', '$$\nE = mc^2\n$$', '【E = mc^2】'],
    [
      '矩阵写在两个 $$ 之间',
      '$$A = \\begin{bmatrix}\n1 \\\\\n2\n\\end{bmatrix}$$',
      '【A = \\begin{bmatrix}\n1 \\\\\n2\n\\end{bmatrix}】',
    ],
    ['\\[ \\]', '\\[\na|b\n\\]', '【a|b】'],
    ['里面有空行与 $', '$$\n\\text{当 $x>0$}\n\ny = 2\n$$', '【\\text{当 $x>0$}\n\ny = 2】'],
    ['里面的行像列表、引用、标题的下划线', '$$\na\n+ b\n> c\n---\n- d\n$$\n\n后', '【a\n+ b\n> c\n---\n- d】<p>后</p>'],
    ['夹在一段文字里', '设$$\nx = 1\n$$ 其中 $x$ 为甲。', '<p>设</p>【x = 1】<p>其中 ⟦x⟧ 为甲。</p>'],
    ['收尾后面紧跟着字', '设\\[\nx\n\\]，得', '<p>设</p>【x】<p>，得</p>'],
    ['内容写在开头那一行', '得 $$(a + b)^2 \\\\\n= c$$ 成立', '<p>得</p>【(a + b)^2 \\\\\n= c】<p>成立</p>'],
    [
      '接在文字后面，里面有空行，行像列表、引用、标题的下划线',
      '由此得：$$\na\n+ b\n\n> c\n---\n- d\n$$\n后',
      '<p>由此得：</p>【a\n+ b\n\n> c\n---\n- d】<p>后</p>',
    ],
    ['前后有 ~~~', '好的~~~ 得：$$\nx\n$$ 完~~~', '<p>好的~~~ 得：</p>【x】<p>完~~~</p>'],
    ['里面有单个 $', '得 $$\n\\text{当 $x$}\n$$', '<p>得</p>【\\text{当 $x$}】'],
    ['里面有行内代码的不是', '$$\nx `a`\n$$', '<p>$$<br>x <code>a</code><br>$$</p>'],
    ['缩进四格以上，接着上一段', '因此：\n      $$\n      x = 1\n      $$', '<p>因此：<br>【x = 1】</p>'],
    ['收尾那一行末尾有空白', '$$\nx = 1\n$$  \n后', '【x = 1】<p>后</p>'],
    ['两块不空行接着写', '得：$$\na\n$$\n又得：\n$$\nb\n$$', '<p>得：</p>【a】<p>又得：</p>【b】'],
    ['两块接在同一行', '$$\na\n$$ $$\nb\n$$', '【a】【b】'],
    ['两块之间隔着一行文字', '$$\na\n$$\n得\n$$\nb\n$$', '【a】<p>得</p>【b】'],
    ['CRLF 换行、开头有 BOM', '\uFEFF得：$$\r\nx = 1\r\n$$\r\n\r\n后', '<p>得：</p>【x = 1】<p>后</p>'],
    ['写在一行里的，两行上的不配成一对', '$$速度$$ (v) 与\n$$路程$$ (s)', '<p>⟦速度⟧ (v) 与<br>⟦路程⟧ (s)</p>'],
    ['写在一行里、用了 \\tag，后面有制表符', '\\[ E_1 \\tag{1} \\]\t\n后', '【E_1 \\tag{1}】<p>后</p>'],
    ['写在一行里、用了 \\tag', '由\\[ E \\tag{1} \\] 得', '<p>由【E \\tag{1}】 得</p>'],
    ['写在一行里、用了 align', '$$\\begin{align*} a &= b \\end{align*}$$', '【\\begin{align*} a &= b \\end{align*}】'],
    [
      '写在一行里、行内画得出的照旧在行内',
      '$$\\begin{aligned} a \\end{aligned}$$',
      '<p>⟦\\begin{aligned} a \\end{aligned}⟧</p>',
    ],
  ])('%s', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });

  it.each([
    ['引用里', '> 定理：\n> $$\n> x = 1\n> $$\n> 证毕', '<blockquote><p>定理：</p>【x = 1】<p>证毕</p></blockquote>'],
    [
      '列表项里、接在文字后面',
      '- 公式：$$\n  x = 1\n  $$\n- 下一项',
      '<ul><li>公式：【x = 1】</li><li>下一项</li></ul>',
    ],
    [
      '列表项里、没跟着缩进',
      '1. 甲：$$\nx\n\n+ y\n$$\n2. 乙\n   \\[\nz\n\\]',
      '<ol><li>甲：【x\n\n+ y】</li><li>乙【z】</li></ol>',
    ],
    ['引用里、没写 >', '> 得：$$\nx\n$$ 完', '<blockquote><p>得：</p>【x】<p>完</p></blockquote>'],
    ['引用里、里面空一行', '> 得：$$\n> a\n>\n> + b\n> $$', '<blockquote><p>得：</p>【a\n\n+ b】</blockquote>'],
    ['标题里', '#### 得 $$\nx\n$$', '<h4>得</h4>【x】'],
    ['列表标记后面就是', '1. $$\n   x = 1\n   $$', '<ol><li>【x = 1】</li></ol>'],
    [
      '列表项里的引用里',
      '- > $$\n  > x\n  > + y\n  > $$\n- 完',
      '<ul><li><blockquote>【x\n+ y】</blockquote></li><li>完</li></ul>',
    ],
    ['列表后面、没有缩进的在列表外面', '- 甲\n$$\nx = 1\n$$', '<ul><li>甲</li></ul>【x = 1】'],
  ])('画在原处：%s', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });

  it.each(['推导：\n    $$', '推导：$$'])('画在原处：脚注里的与后面的说明留在脚注里：%j', open => {
    expect(look(`正文[^1]\n\n[^1]: ${open}\n    x = 1\n    $$\n    其中 x 为甲。`)).toContain(
      '<li><p>推导：</p>【x = 1】<p>其中 x 为甲。',
    );
  });

  it.each([
    ['隔着空行，不在行首', '甲店人均 $$\n\n乙店人均 $$', '<p>甲店人均 $$</p><p>乙店人均 $$</p>'],
    ['隔着列表项', '- 人均 $$\n- 另一家 $$', '<ul><li>人均 $$</li><li>另一家 $$</li></ul>'],
    ['相邻两行', '人均 $$ 的有甲店，\n人均 $$ 的有乙店', '<p>人均 $$ 的有甲店，<br>人均 $$ 的有乙店</p>'],
    [
      '隔着列表项，后面有括号',
      '- 甲：$$ (约 9)\n- 乙：$$ (约 8)',
      '<ul><li>甲：$$ (约 9)</li><li>乙：$$ (约 8)</li></ul>',
    ],
    ['只有一处，写在行末', '- 人均：$$\n- 菜系：川菜\n\n完', '<ul><li>人均：$$</li><li>菜系：川菜</li></ul><p>完</p>'],
    ['同上，后面一行是英文', 'Price: $$\nRating: 4.5', '<p>Price: $$<br>Rating: 4.5</p>'],
    ['隔着代码块', '人均 $$\n```\nx\n```\n$$ 起', '<p>人均 $$</p><pre><code>x</code></pre><p>$$ 起</p>'],
  ])('$$ 不成对，照字面显示：%s', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });

  it.each([
    ['自成一块', '推导：\n\n$$\na = b\n\n- c\n', '<p>推导：</p>【a = b\n\n- c】'],
    ['自成一块，中文与数字开头', '$$\n速度 = 3 \\\\\n2x', '【速度 = 3 \\\\\n2x】'],
    ['自成一块，\\[', '\\[\n速度 = 3', '【速度 = 3】'],
    ['内容写在开头那一行', '$$a = b \\\\\n+ c', '【a = b \\\\\n+ c】'],
    ['接在文字后面，在列表项里', '- 推导：$$\n  a = b\n  + c\n', '<ul><li>推导：【a = b\n+ c】</li></ul>'],
    [
      '接在文字后面，命令开头，在引用里',
      '> 得 $$\n> \\frac{a}{b}\n> ',
      '<blockquote><p>得</p>【\\frac{a}{b}】</blockquote>',
    ],
    ['花括号没配齐的画不出', '$$\nx = \\frac{1', '✗'],
  ])('没收尾的读到末尾，正在输出时边写边画：%s', (_name, text, shown) => {
    expect(look(text, true)).toBe(shown);
  });

  it('没收尾、这一项里后面也没有字的照字面显示', () => {
    expect(look('- $$\n- 便宜')).toBe('<ul><li>$$</li><li>便宜</li></ul>');
  });
});

describe('表格', () => {
  it('隔着格子、隔着行的定界符配不成一对', () => {
    expect(look('| 进价($) | 售价($) |\n|---|---|\n| $x$ | \\(y\\) |')).toBe(
      '<table>{进价($) / 售价($)}{⟦x⟧ / ⟦y⟧}</table>',
    );
    expect(look('| 甲 | 乙 |\n|---|---|\n| $a | b$ |')).toBe('<table>{甲 / 乙}{$a / b$}</table>');
    expect(look('开头 | \\[\n---|---\n结尾 | \\]')).toBe('<table>{开头 / [}{结尾 / ]}</table>');
  });

  it.each([
    ['\\( \\) 与 \\[ \\]', '| \\(|x|\\) | \\[P(A|B)\\] |', '⟦|x|⟧ / ⟦P(A|B)⟧'],
    ['$ 与 $$', '| $P(A|B)$ | $$|x|$$ |', '⟦P(A|B)⟧ / ⟦|x|⟧'],
    [
      '双竖线',
      '| $\\|x\\|$ 与 \\(\\|x\\|\\) | $$\\|x\\|$$ 与 $D(P\\|Q)$ |',
      '⟦\\|x\\|⟧ 与 ⟦\\|x\\|⟧ / ⟦\\|x\\|⟧ 与 ⟦D(P\\|Q)⟧',
    ],
    [
      '单、双都有',
      '| \\(P(A|B)\\) 与 \\(\\|x\\|\\) | $|x|$ 与 $\\|x\\|$ |',
      '⟦P(A|B)⟧ 与 ⟦\\|x\\|⟧ / ⟦|x|⟧ 与 ⟦\\|x\\|⟧',
    ],
    [
      '列格式与 \\text 里的，旁边有转义的反斜杠',
      '  | \\(\\begin{array}{c|c} a & \\text{a|b} \\end{array}\\) | \\\\ |',
      '⟦\\begin{array}{c|c} a & \\text{a|b} \\end{array}⟧ / \\',
    ],
    [
      '写在行内代码里的照字面',
      '| `$a|b$` 与 `$a\\|b$` | ``\\(a|b\\)`` 与 `\\(c|d\\)` |',
      '<code>$a|b$</code> 与 <code>$a|b$</code> / <code>\\(a|b\\)</code> 与 <code>\\(c|d\\)</code>',
    ],
  ])('公式里的竖线不当列线，表头与表身都一样：%s', (_name, row, shown) => {
    expect(look(`| 甲 | 乙 |\n|---|---|\n${row}`)).toBe(`<table>{甲 / 乙}{${shown}}</table>`);
    expect(look(`> ${row}\n> |---|---|\n> | 1 | 2 |`)).toBe(
      `<blockquote><table>{${shown}}{1 / 2}</table></blockquote>`,
    );
  });

  it('一行没有多出格来的，$ 照金额看，里面的竖线照样分格', () => {
    expect(look('| 甲 | 乙 |\n|---|---|\n|$5|6$|\n|$5|6$|7|')).toBe('<table>{甲 / 乙}{$5 / 6$}{⟦5|6⟧ / 7}</table>');
    expect(look('| 甲 | 乙 |\n|---|---|\n|\\$5|6$|7|')).toBe('<table>{甲 / 乙}{$5 / 6$}</table>');
  });

  it('正在输出时，收尾的 $ 还没等到下一个字，里面的竖线照字面显示', () => {
    expect(look('| 甲 |\n|---|\n| $a|b$', true)).toBe('<table>{甲}{$a|b$}</table>');
  });

  it.each([
    ['跨行的 $$', '| 1 | 2 |', '$$|x| = 1 \\\\\ny$$', '【|x| = 1 \\\\\ny】'],
    ['跨行的 \\[ \\]', '| 1 | 2 |', '\\[\ny\n\\]', '【y】'],
    ['一行的，开头写公式', '\\[z\\] | 2\n$$x$$ | $|y|$', '\\[\ny\n\\]', '【y】', '{⟦z⟧ / 2}{⟦x⟧ / ⟦|y|⟧}'],
  ])('表格到跨行的公式为止，后面的竖线不动：%s', (_name, rows, math, shown, cells = '{1 / 2}') => {
    expect(look(`甲 | 乙\n---|---\n${rows}\n${math}\n其中 $|x|$ 与 $|y|$`)).toBe(
      `<table>{甲 / 乙}${cells}</table>${shown}<p>其中 ⟦|x|⟧ 与 ⟦|y|⟧</p>`,
    );
  });

  it('引用里的表格到引用为止，后面的竖线不动', () => {
    expect(look('> | 甲 | 乙 |\n> |---|---|\n> | 1 | 2 |\n其中 $|x|$ 与 $|y|$')).toBe(
      '<blockquote><table>{甲 / 乙}{1 / 2}</table></blockquote><p>其中 ⟦|x|⟧ 与 ⟦|y|⟧</p>',
    );
  });

  it.each([
    ['多打的', '| A | B |\n|---|---|---|\n| 1 | 2 |', '<table>{A / B}{1 / 2}</table>'],
    ['少打的', '| A | B | C |\n|---|---|\n| 1 | 2 | 3 |', '<table>{A / B / C}{1 / 2 / 3}</table>'],
    ['末尾多一根竖线', '| A | B |\n|---|---||\n| 1 | 2 |', '<table>{A / B}{1 / 2}</table>'],
    ['开头多一根竖线', '| A | B |\n||---|---|\n| 1 | 2 |', '<table>{A / B}{1 / 2}</table>'],
    ['中间空着一格', '| A | B | C |\n|---||---|\n| 1 | 2 | 3 |', '<table>{A / B / C}{1 / 2 / 3}</table>'],
    ['表头的格子末尾是两个反斜杠', '| A\\\\| B |\n|---|\n| 1 | 2 |', '<table>{A\\ / B}{1 / 2}</table>'],
    ['一行首尾写竖线、一行不写', '| A | B |\n---|---|---\n| 1 | 2 |', '<table>{A / B}{1 / 2}</table>'],
    ['表头写在列表记号后面', '- | A | B |\n  |---|\n  | 1 | 2 |', '<ul><li><table>{A / B}{1 / 2}</table></li></ul>'],
    ['首尾没有竖线', 'A | B\n:-- | :-- | :--\n1 | 2', '<table>{A / B}{1 / 2}</table>'],
    ['紧跟在一行文字后面', '说明：\n| A | B |\n|---|\n| 1 | 2 |', '<p>说明：</p><table>{A / B}{1 / 2}</table>'],
    [
      '列表项里',
      '1. 见表\n   | A | B |\n   |---|\n   | 1 | 2 |',
      '<ol><li>见表<table>{A / B}{1 / 2}</table></li></ol>',
    ],
    [
      '引用里，引用里的列表项里',
      '> | A | B | C |\n> |---|---|\n> | 1 | 2 | 3 |\n>\n> - | A | B |\n>   |---|---|---|\n>   | 1 | 2 |',
      '<blockquote><table>{A / B / C}{1 / 2 / 3}</table><ul><li><table>{A / B}{1 / 2}</table></li></ul></blockquote>',
    ],
    ['表头带转义的竖线', '| a \\| b | c |\n|---|\n| 1 | 2 |', '<table>{a | b / c}{1 / 2}</table>'],
    [
      '两张各修各的',
      '| A | B |\n|---|\n\n一段\n\n| X |\n|---|---|\n| 3 |',
      '<table>{A / B}</table><p>一段</p><table>{X}{3}</table>',
    ],
    [
      '围栏后面的，围栏写在列表记号后面',
      '- ```\n  a\n  ```\n\n| A | B |\n|---|\n| 1 | 2 |',
      '<ul><li><pre><code>a</code></pre></li></ul><table>{A / B}{1 / 2}</table>',
    ],
    ['CRLF 换行', '| A | B |\r\n|---|\r\n| 1 | 2 |', '<table>{A / B}{1 / 2}</table>'],
  ])('分隔行的格数照表头修：%s', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });

  it('正在输出时，分隔行写到一半就照表头补齐，写下去不再变回文字', () => {
    const [head, separator] = ['| A | B | C |\n', '|:--|:-:|:--|--|'];
    for (let end = 3; end <= separator.length; end++)
      expect(look(head + separator.slice(0, end), true), separator.slice(0, end)).toBe('<table>{A / B / C}</table>');
  });

  it('修过的分隔行，对齐照留', () => {
    const view = render(<Markdown text={'| A | B | C |\n|:-:|--:|\n| 1 | 2 | 3 |'} />);
    expect([...view.container.querySelectorAll('td')].map(cell => cell.style.textAlign)).toEqual([
      'center',
      'right',
      '',
    ]);
  });

  it.each([
    ['代码围栏里的', '````\n```\n| a | b |\n|---|\n````', '<pre><code>```\n| a | b |\n|---|</code></pre>'],
    [
      '缩进四格的代码里，格数对的',
      '示例：\n\n    | a | b |\n    | --- | --- |\n    | 1 | 2 |',
      '<p>示例：</p><pre><code>| a | b |\n| --- | --- |\n| 1 | 2 |</code></pre>',
    ],
    ['上一行没有竖线', '普通一段\n|---|---|\n后', '<p>普通一段<br>|---|---|<br>后</p>'],
    ['标题的下划线', '安装 | 使用\n---\n正文', '<h2>安装 | 使用</h2><p>正文</p>'],
    ['只有竖线的空行', '| 甲 | 乙 |\n| | | |\n后', '<p>| 甲 | 乙 |<br>| | | |<br>后</p>'],
    ['表身里又写了一遍分隔行', '| a | b |\n|---|---|\n| 1 |\n|:-|:-|', '<table>{a / b}{1 / }{:- / :-}</table>'],
  ])('不动：%s', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });

  it('列数本来就对的一个字也不改：表头里有各种竖线与空白的随机表格', () => {
    const { int, chance, pick } = stream(20261225);
    /** 一格的写法与它占的列数：行内代码里没转义的竖线照样分格，$ 里的照分隔行的格数分格 */
    const cells: Array<readonly [string, number]> = [
      ...['名称', '`a \\| b`', 'a \\| b', '\\|', 'x \\\\', '$\\|x\\|$', '\\(a|b\\)', '\u3000', '\u00a0'].map(
        text => [text, 1] as const,
      ),
      ['`a|b`', 2],
      ['$P(A|B)$', 2],
      ['$$|x|$$', 3],
    ];
    for (let n = 0; n < 300; n++) {
      const header = Array.from({ length: 2 + int(3) }, () => pick(cells));
      const cols = header.reduce((sum, [, width]) => sum + width, 0);
      const marks = Array.from({ length: cols }, () => pick(['---', ':-:', '--:']));
      const isBare = chance(0.3);
      const lines = [header.map(([text]) => text), marks, Array<string>(cols).fill('1')].map(texts =>
        isBare ? texts.join(' | ') : `| ${texts.join(' | ')} |`,
      );
      const text = lines.map((line, k) => (!(n % 4) ? `${k ? '  ' : '- '}${line}` : line)).join('\n');
      const view = render(<Markdown text={text} />);
      const body = [...view.container.querySelectorAll<HTMLElement>('td')];
      expect(
        body.map(cell => cell.style.textAlign),
        text,
      ).toEqual(marks.map(mark => ({ ':-:': 'center', '--:': 'right' })[mark] ?? ''));
      view.unmount();
    }
  });
});

it('随机拼的几行都读得完，不退成源码', () => {
  const { int, pick } = stream(20261225);
  const lines = [
    ...[
      '$$',
      '\\[',
      '\\]',
      '$$x$$',
      '$$x = 1',
      '+ b$$',
      '所以：$$',
      '$$ 其中 $x$',
      '\\[ x \\] ',
      '价 $5，',
      '$x$ 与',
      '    $$',
    ],
    ...[
      '- 甲',
      '- $$',
      '  x',
      '1. 乙',
      '   $$',
      '\t$$',
      '> $$',
      '> y',
      '[^1]: $$',
      '',
      '',
      '---',
      '=',
      '# 题',
      '```',
      '`$a`',
    ],
    ...['| a | b |', '|---|---|', '|---|', '| $x$ | \\(y\\) |', '甲 | 乙 | 丙'],
  ];
  for (let n = 0; n < 1000; n++) {
    const text = Array.from({ length: 2 + int(7) }, () => pick(lines)).join('\n');
    const view = render(<Markdown text={text} />);
    expect(view.container.querySelector('.markdown-source'), text).toBeNull();
    view.unmount();
  }
});
