// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Markdown } from '../../packages/plugin-webui-client/src/markdown/Markdown.js';

/** 解析器跑了几遍 */
const parses = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../packages/plugin-webui-client/src/markdown/latex.js', async importOriginal => {
  const { mathAndTables } =
    await importOriginal<typeof import('../../packages/plugin-webui-client/src/markdown/latex.js')>();
  return {
    mathAndTables(this: { parser(text: string): unknown }, options: { streaming: boolean }) {
      const { parser } = this;
      this.parser = text => {
        parses.count += 1;
        return parser(text);
      };
      mathAndTables.call(this, options);
    },
  };
});

// ════════════════════════════════════════════════════════════
// 公式的写法：行内的 \( \)、\[ \]、$$ $$ 与按成文规则认出的单美元，跨行的 $$ 块与 \[ \] 块；认不出的照字面显示，后面的正文不受
// 影响；代码与链接地址一字不改；块公式留在所在的段落、列表项、引用、脚注里。格子里的公式与分隔行见 markdown.test.tsx
// ════════════════════════════════════════════════════════════

afterEach(cleanup);

/** 显示出来的样子压成一行：行内公式写成 ⟦源码⟧、块公式写成 【源码】、画不成的写成 ✗，表格一行一对花括号，其余照 HTML */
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
  it('\\( \\)、\\[ \\] 与同一行里成对的 $$，里面的内容不动', () => {
    expect(look('行内 \\(|x|\\) 与 \\[a|b\\] 与 $$x^2$$。')).toBe('<p>行内 ⟦|x|⟧ 与 ⟦a|b⟧ 与 ⟦x^2⟧。</p>');
    expect(look('$$\\text{当 $x>0$ 时}$$')).toBe('<p>⟦\\text{当 $x>0$ 时}⟧</p>');
    expect(look('\\(a \\\\ b\\)')).toBe('<p>⟦a \\\\ b⟧</p>');
    expect(look('$a\tb$ 与 $$a$$')).toBe('<p>⟦a\tb⟧ 与 ⟦a⟧</p>');
    expect(look('开区间$]0, 1[$与 $\\left[0, 1\\right[$ 上，$x$ 任取')).toBe(
      '<p>开区间⟦]0, 1[⟧与 ⟦\\left[0, 1\\right[⟧ 上，⟦x⟧ 任取</p>',
    );
    expect(look('$\\text{见 www.a.example}$ 与 $\\href{https://a.example}{x}$')).toBe(
      '<p>⟦\\text{见 www.a.example}⟧ 与 ⟦\\href{https://a.example}{x}⟧</p>',
    );
  });

  it.each([
    ['行内代码', '每月 $5，变量用 `$HOME`，$x$ 为甲', '<p>每月 $5，变量用 <code>$HOME</code>，⟦x⟧ 为甲</p>'],
    ['行内代码，价位', '人均 $$ 的店，写作 `$$`。', '<p>人均 $$ 的店，写作 <code>$$</code>。</p>'],
    ['行内代码，\\( \\)', '用 \\( 开头、`\\)` 收尾', '<p>用 ( 开头、<code>\\)</code> 收尾</p>'],
    ['链接的文字', '每月 $5，见 [变量$HOME](https://a.example)', '<p>每月 $5，见 <a>变量$HOME</a></p>'],
    ['链接里的行内代码', '[每月 $5 的 `$HOME`](https://a.example)', '<p><a>每月 $5 的 <code>$HOME</code></a></p>'],
    ['开头在链接的文字里', '[每月 $5](https://a.example)、$x$', '<p><a>每月 $5</a>、⟦x⟧</p>'],
    ['两头分在链接的文字与地址里', '[每月 $5](https://a.example/$a)', '<p><a>每月 $5</a></p>'],
    ['行内代码，中间没有中文', '$5 `$HOME`', '<p>$5 <code>$HOME</code></p>'],
    ['链接里的行内代码，中间没有中文', '[$5 `$HOME`](https://a.example)', '<p><a>$5 <code>$HOME</code></a></p>'],
    ['原始 HTML 的属性', '$5 <span title="US$">x</span>', '<p>$5 <span title="US$">x</span></p>'],
    ['裸网址，中间没有中文', '$5 https://a.example/$x', '<p>$5 <a>https://a.example/$x</a></p>'],
    ['裸网址，没写协议', '$5 www.a.example/$x', '<p>$5 <a>www.a.example/$x</a></p>'],
    ['图片的说明', '$5 ![US$](workspace:/a.png)', '<p>$5 <img></img></p>'],
    ['跨行的块公式', '$a \\[\nx\n\\] b$', '<p>$a【x】b$</p>'],
  ])('一头在外、一头在别的写法里的不是公式：%s', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });

  it('单美元：开头的 $ 右边紧跟非空白、结尾的 $ 左边紧跟非空白且右边不紧跟数字或 $、同一行、中间没有未转义的 $，才是公式', () => {
    expect(look('设 $x^2$ 与 $a$。')).toBe('<p>设 ⟦x^2⟧ 与 ⟦a⟧。</p>');
    expect(look('转义的 $a \\$ b$ 照样是一个')).toBe('<p>转义的 ⟦a \\$ b⟧ 照样是一个</p>');
    expect(look('转义之后 \\$$x$')).toBe('<p>转义之后 $⟦x⟧</p>');
    for (const text of [
      '$5 和 $10',
      '价格 $5,$10',
      '$ x$ 与 $x $',
      '$x$5',
      '图例 $$$a$$',
      '一个 $ 符号',
      '只有 $$b$ 一处',
      '$a$$b$',
      '$$ $$',
      '$$a$$$',
    ]) {
      expect(look(text), text).toBe(`<p>${text}</p>`);
    }
    expect(look('跨行 $a\nb$')).toBe('<p>跨行 $a<br>b$</p>');
    expect(look('转义 \\$x$')).toBe('<p>转义 $x$</p>');
    // 认不出的开头不吞掉后面真的公式
    expect(look('$5 和 $x$')).toBe('<p>$5 和 ⟦x⟧</p>');
  });

  it('美元符号之间有中文、没有 LaTeX 命令的，占满一整行才是公式', () => {
    for (const text of ['甲（$$）、乙（$$）都不错。', '$$ 一档的店和 $$ 一档的酒店', '这几档：$、$$、$，都有']) {
      expect(look(text), text).toBe(`<p>${text}</p>`);
    }
    expect(look('单价$5，数量为$x$，总价$5x$。')).toBe('<p>单价$5，数量为⟦x⟧，总价⟦5x⟧。</p>');
    expect(look('$5，$x$')).toBe('<p>$5，⟦x⟧</p>');
    expect(look('设$\\text{速度}$为 $v$')).toBe('<p>设⟦\\text{速度}⟧为 ⟦v⟧</p>');
    expect(look('- $$利润 = 收入 - 成本$$\n\n$速度 = 路程 / 时间$')).toBe(
      '<ul><li>⟦利润 = 收入 - 成本⟧</li></ul><p>⟦速度 = 路程 / 时间⟧</p>',
    );
    for (const text of ['公式：$速度 = 路程$', '$速度 = 路程$，见下', '**注** $速度 = 路程$']) {
      expect(look(text).replace(/<.*?>/g, ''), text).toBe(text.replaceAll('**', ''));
    }
  });

  it('有中文的公式占满段落里的一行', () => {
    expect(look('照这个算\n$速度 = 路程$\n  $$利润 = 收入$$  \n完')).toBe(
      '<p>照这个算<br>⟦速度 = 路程⟧<br>⟦利润 = 收入⟧<br>完</p>',
    );
    expect(look('代入得：$$\nx = 1\n$$\n$利润 = 收入$')).toBe('<p>代入得：【x = 1】⟦利润 = 收入⟧</p>');
    expect(look('> 代入得：\\[\n> x = 1\n> \\]\n>  $$利润 = 收入$$\n> 完')).toBe(
      '<blockquote><p>代入得：【x = 1】⟦利润 = 收入⟧<br>完</p></blockquote>',
    );
    expect(look('代入得：$$\nx = 1\n$$ $利润 = 收入$')).toBe('<p>代入得：【x = 1】$利润 = 收入$</p>');
  });

  it.each([
    ['下标', '其中 $m_{水}$ 是水的质量，$c_水$ 是比热容。', '<p>其中 ⟦m_{水}⟧ 是水的质量，⟦c_水⟧ 是比热容。</p>'],
    ['上标、嵌套的花括号', '记 $x^{(甲)}$ 与 $T_{{平均}，1}$。', '<p>记 ⟦x^{(甲)}⟧ 与 ⟦T_{{平均}，1}⟧。</p>'],
    ['整条式子后面有文字', '根据 $F_{合} = ma$ 可得 $a = 2$', '<p>根据 ⟦F_{合} = ma⟧ 可得 ⟦a = 2⟧</p>'],
    ['两个之间只隔着符号', '质量比 $m_{甲}$:$m_{乙}$=$2:3$。', '<p>质量比 ⟦m_{甲}⟧:⟦m_{乙}⟧=⟦2:3⟧。</p>'],
    ['$$ 写在一句话里', '所以：$$S_{阴影} = S_{大圆} - S_{小圆}$$', '<p>所以：⟦S_{阴影} = S_{大圆} - S_{小圆}⟧</p>'],
    ['圆括号里的逗号', '过点$(1，2)$与$B$', '<p>过点⟦(1，2)⟧与⟦B⟧</p>'],
    ['嵌套的圆括号', '记$f(g(1，2)，3)$', '<p>记⟦f(g(1，2)，3)⟧</p>'],
    ['区间的逗号', '在$[1，2]$与$[3，4)$上', '<p>在⟦[1，2]⟧与⟦[3，4)⟧上</p>'],
    ['花括号里的逗号', '集合 $A=\\{1，2，3\\}$ 有三个元素', '<p>集合 ⟦A=\\{1，2，3\\}⟧ 有三个元素</p>'],
    ['花括号里的汉字', '集合 $A=\\{x|x是偶数\\}$ 与 $B$', '<p>集合 ⟦A=\\{x|x是偶数\\}⟧ 与 ⟦B⟧</p>'],
    ['多层括号里的逗号', '记 $F(x，g(h(y)))$', '<p>记 ⟦F(x，g(h(y)))⟧</p>'],
    ['单位前面有间隔的命令', '速度 $v=5\\,米/秒$', '<p>速度 ⟦v=5\\,米/秒⟧</p>'],
    ['别的间隔的命令', '有 $a=1\\;米$、$b=2\\:米$、$c=3\\ 米$', '<p>有 ⟦a=1\\;米⟧、⟦b=2\\:米⟧、⟦c=3\\ 米⟧</p>'],
    ['正文里转义的感叹号', '单价$5，注意\\!，数量为$x$', '<p>单价$5，注意!，数量为⟦x⟧</p>'],
    [
      '两行价位之间有转义的感叹号',
      '甲店人均 $$，强烈推荐\\!\n乙店人均 $$，一般',
      '<p>甲店人均 $$，强烈推荐!<br>乙店人均 $$，一般</p>',
    ],
    ['成对的全角括号', '记 $f（x）=x+1$', '<p>记 ⟦f（x）=x+1⟧</p>'],
    [
      '套着写的全角括号',
      '记 $f（g（h（x）））=x$ 与 $（a+（b-c））^2$',
      '<p>记 ⟦f（g（h（x）））=x⟧ 与 ⟦（a+（b-c））^2⟧</p>',
    ],
    ['括号里有汉字的仍是正文', '单价$5(每份)$x$', '<p>单价$5(每份)⟦x⟧</p>'],
    ['全角括号里有汉字的仍是正文', '单价$5（每份）$x$', '<p>单价$5（每份）⟦x⟧</p>'],
  ])('下标、上标里的中文与半角括号里的中文标点，不算美元符号之间有中文：%s', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });

  it.each([
    [
      '后面的公式',
      '固定成本是 $100（$q=0$ 时），边际成本是 $5。',
      '<p>固定成本是 $100（⟦q=0⟧ 时），边际成本是 $5。</p>',
    ],
    ['后面的公式，不空格', '每份$5（$n$ 份起订）', '<p>每份$5（⟦n⟧ 份起订）</p>'],
    ['后面的公式，是右边半个', '（每份$5）$n$ 份', '<p>（每份$5）⟦n⟧ 份</p>'],
    ['另一个价位', "Joe's（$$） / Luigi's（$$）", "<p>Joe's（$$） / Luigi's（$$）</p>"],
  ])('金额与%s只隔着半个全角括号：金额照字面', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });

  it.each([
    [
      '行内代码',
      '每次 $5，正则 `\\d+` 匹配数字，数量为$x$。',
      '<p>每次 $5，正则 <code>\\d+</code> 匹配数字，数量为⟦x⟧。</p>',
    ],
    [
      '行内代码，两头没有配得上的',
      'shell 里 $HOME、换行 `\\n` 与$PATH 都会展开',
      '<p>shell 里 $HOME、换行 <code>\\n</code> 与$PATH 都会展开</p>',
    ],
    [
      '行内代码，$$ 在两行里',
      'shell 里 $$ 是进程号，换行写作 `\\n`。\n拼临时文件名也用 $$ 。',
      '<p>shell 里 $$ 是进程号，换行写作 <code>\\n</code>。<br>拼临时文件名也用 $$ 。</p>',
    ],
    [
      '\\( \\)',
      '设售价 \\(p\\)（$），弹性 \\(\\varepsilon = 2\\)，利润 \\(\\pi\\)（$）。',
      '<p>设售价 ⟦p⟧（$），弹性 ⟦\\varepsilon = 2⟧，利润 ⟦\\pi⟧（$）。</p>',
    ],
    [
      '单美元的，外面是 $$',
      '甲（$$）推荐，占比 $\\alpha$，乙（$$）一般',
      '<p>甲（$$）推荐，占比 ⟦\\alpha⟧，乙（$$）一般</p>',
    ],
    [
      '单美元的，前面还有金额，外面是 $$',
      '甲（$$）推荐，每份$5，占比$\\alpha$，乙（$$）一般',
      '<p>甲（$$）推荐，每份$5，占比⟦\\alpha⟧，乙（$$）一般</p>',
    ],
    [
      '单美元的，前面还有金额，$$ 在两行里',
      '人均 $$，约$80，折扣$\\approx 0.8$。\n另一家 $$，不打折。',
      '<p>人均 $$，约$80，折扣⟦\\approx 0.8⟧。<br>另一家 $$，不打折。</p>',
    ],
    [
      '跨行的 \\[ \\]，$$ 在前后两行里',
      '甲人均 $$ 左右，\\[\n\\alpha\n\\]\n乙人均 $$ 上下。',
      '<p>甲人均 $$ 左右，【\\alpha】乙人均 $$ 上下。</p>',
    ],
  ])('看有没有 LaTeX 命令时，夹在中间的行内代码与别的公式里的不算：%s', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });

  it('\\( 与 \\[ 没有收尾的、里面空着的按字面显示，后面真的公式照认', () => {
    expect(look('\\(a 与 \\(b\\)')).toBe('<p>(a 与 ⟦b⟧</p>');
    expect(look('\\[a 与 \\(b\\)')).toBe('<p>[a 与 ⟦b⟧</p>');
    expect(look('\\[a 与 \\[b\\]')).toBe('<p>[a 与 ⟦b⟧</p>');
    expect(look('用 \\( \\) 与 \\[ \\] 写')).toBe('<p>用 ( ) 与 [ ] 写</p>');
    expect(look('两个反斜杠 \\\\(x\\\\)')).toBe('<p>两个反斜杠 \\(x\\)</p>');
  });

  it('行内代码一字不改，照渲染器的配对认', () => {
    for (const [text, shown] of [
      ['和 `\\[y\\]` 与 `$x$`', '<p>和 <code>\\[y\\]</code> 与 <code>$x$</code></p>'],
      ['用 `` $a$ ` `` 写，再 $b$', '<p>用 <code>$a$ `</code> 写，再 ⟦b⟧</p>'],
      // 那一行还有反引号的三个反引号是行内代码，不是围栏
      ['```$a$``` 与 $b$', '<p><code>$a$</code> 与 ⟦b⟧</p>'],
      // 行内代码不跨段：隔着段落的两个反引号配不成对
      ['按 ` 键，$a$。\n\n再按 ` 键。', '<p>按 ` 键，⟦a⟧。</p><p>再按 ` 键。</p>'],
    ]) {
      expect(look(text), text).toBe(shown);
    }
  });

  it('链接与图片的地址、尖括号里的链接、裸网址原样保留；链接文字里的公式照常', () => {
    const hrefs = (text: string) => {
      const view = render(<Markdown text={text} />);
      const found = [...view.container.querySelectorAll('a')].map(a => a.getAttribute('href'));
      const math = view.container.querySelectorAll('.katex').length;
      view.unmount();
      return [...found, math];
    };
    expect(hrefs('[文档](https://api.example.com/items?$filter=a&$top=10)')).toEqual([
      'https://api.example.com/items?$filter=a&$top=10',
      0,
    ]);
    expect(hrefs('<https://files.example/$a/$b>')).toEqual(['https://files.example/$a/$b', 0]);
    expect(hrefs('见 https://api.example.com/items?$filter=a&$top=10 与 www.example.com/?$a=1&$b=2')).toEqual([
      'https://api.example.com/items?$filter=a&$top=10',
      'http://www.example.com/?$a=1&$b=2',
      0,
    ]);
    expect(look('[$x$](https://a.example) 后 $y$')).toBe('<p><a>⟦x⟧</a> 后 ⟦y⟧</p>');
    // 前面有金额的，不与地址里、链接文字开头的 $ 配对
    expect(hrefs('每月 $5，见 https://api.example.com/items?$filter=a&$top=10')).toEqual([
      'https://api.example.com/items?$filter=a&$top=10',
      0,
    ]);
    expect(hrefs('每月 $5，见 www.example.com/?$a=1')).toEqual(['http://www.example.com/?$a=1', 0]);
    expect(hrefs('每月 $5，见 [文档](/items?$filter=a)')).toEqual([0]);
    expect(hrefs('[$甲](https://a.example) 收 $189.5，[$乙](https://b.example) 收 $240')).toEqual([
      'https://a.example',
      'https://b.example',
      0,
    ]);
    expect(look('设 $f[x](y)$ 与 $[0, 1)$')).toBe('<p>设 ⟦f[x](y)⟧ 与 ⟦[0, 1)⟧</p>');
  });

  it('没配成链接的方括号里有网址、邮箱的照常显示', () => {
    expect(look('来源：[https://a.example/x]')).toBe('<p>来源：[<a>https://a.example/x</a>]</p>');
    expect(look('$x$ 见 [https://a.example/x?$a=1&$b=2] 与 [https://a.example/x?$c=1&$d=2]')).toBe(
      '<p>⟦x⟧ 见 [<a>https://a.example/x?$a=1&$b=2</a>] 与 [<a>https://a.example/x?$c=1&$d=2</a>]</p>',
    );
    expect(look('$x$，`https://a.example/?$a=1&$b=2` 即 [https://a.example/?$a=1&$b=2]')).toBe(
      '<p>⟦x⟧，<code>https://a.example/?$a=1&$b=2</code> 即 [<a>https://a.example/?$a=1&$b=2</a>]</p>',
    );
    expect(look('[https://a.example/x](https://a.exa', true)).toContain('<a>https://a.example/x');
    expect(look('$$\nx\n$$\n\n联系 [me@a.example]')).toBe('【x】<p>联系 [<a>me@a.example</a>]</p>');
    expect(look('设 $x$，见 [https://a.example/x]')).toBe('<p>设 ⟦x⟧，见 [<a>https://a.example/x</a>]</p>');
  });
});

describe('代码块一字不改', () => {
  it.each([
    ['围栏', '前 $x$\n```sh\necho $HOME/$USER\n```\n后 $c$', 'echo $HOME/$USER\n'],
    ['围栏里 $$ 与 \\[ 独占一行', '```\n$$\nx\n$$\n\\[\ny\n\\]\n```', '$$\nx\n$$\n\\[\ny\n\\]\n'],
    ['里面有更短的围栏', '````md\n```\n$a$ 与 $b$\n````', '```\n$a$ 与 $b$\n'],
    ['~~~ 围栏', '~~~\n$a$\n```\n$b$\n~~~\n后', '$a$\n```\n$b$\n'],
    ['引用里的', '> ```sh\n> echo $HOME/$USER\n> ```', 'echo $HOME/$USER\n'],
    ['缩进四格的', '用法：\n\n    echo $HOME/$USER\n    kill $$\n    echo $$', 'echo $HOME/$USER\nkill $$\necho $$\n'],
    [
      '列表项里、比那一项再缩进四格的',
      '- 甲\n  - 乙：\\[\n    x\n    \\]\n\n        $$\n        echo $HOME\n          $$',
      '$$\necho $HOME\n  $$',
    ],
    ['缩进四格的表格源码', '示例：\n\n    | 进价($) | 售价($) |\n    |---|---|', '| 进价($) | 售价($) |\n|---|---|\n'],
  ])('%s', (_name, text, code) => {
    expect(look(text)).toContain(`<code>${code}</code>`.replace(/\n(?=<)/, ''));
  });

  it.each([
    ['围栏', '```sh\necho $HOME/$USER'],
    ['写在列表标记后面的', '- ```sh\n  echo $HOME/$USER'],
    ['引用里的', '> ```sh\n> echo $HOME/$USER'],
  ])('正在输出、还没闭合的：%s', (_name, text) => {
    expect(look(text, true)).toContain('<code>echo $HOME/$USER</code>');
  });
});

describe('跨行的块公式', () => {
  it.each([
    ['定界符各占一行', '$$\nE = mc^2\n$$', '【E = mc^2】'],
    ['内容接在开头后面', '$$x = 1\n+ 2$$', '【x = 1\n+ 2】'],
    ['里面有单美元', '$$\n\\text{当 $x>0$ 时}\n$$', '【\\text{当 $x>0$ 时}】'],
    ['里面有空行', '$$\nx = 1\n\ny = 2\n$$', '【x = 1\n\ny = 2】'],
    ['里面空一行又缩进四格', '$$\n\n    x = 1\n\n$$', '【x = 1】'],
    ['里面的行像列表、引用、标题的下划线', '$$\na\n+ b\n> c\n---\n- d\n$$\n\n后', '【a\n+ b\n> c\n---\n- d】<p>后</p>'],
    [
      '夹在一句话里',
      '前 $$A = \\begin{bmatrix}\n1\n\\end{bmatrix}$$ 后',
      '<p>前【A = \\begin{bmatrix}\n1\n\\end{bmatrix}】后</p>',
    ],
    ['接在文字后面开头', '由此得到：$$\nE = mc^2\n$$', '<p>由此得到：【E = mc^2】</p>'],
    ['收尾后面接着文字', '设 $$\nx = 1\n$$ 其中 $x$ 为甲。', '<p>设【x = 1】其中 ⟦x⟧ 为甲。</p>'],
    ['里面空一行、收尾后面接着文字', '$$\nx = 1\n\ny = 2\n$$ 完', '<p>【x = 1\n\ny = 2】完</p>'],
    ['两块首尾在同一行', '$$\na\n$$ 与 $$\nb\n$$', '<p>【a】与【b】</p>'],
    ['两块首尾相接', '$$\na\n$$ $$\nb\n$$', '<p>【a】【b】</p>'],
    ['两块首尾相接，后一块的内容接在开头后面', '$$\na\n$$ $$b\n+ c$$', '<p>【a】【b\n+ c】</p>'],
    ['收尾那一行末尾有空白', '$$\nx = 1\n$$  \n后', '【x = 1】<p>后</p>'],
    ['前面有竖线、不在表格里', '当 |x| 时 $$|y|\n= \\alpha$$', '<p>当 |x| 时【|y|\n= \\alpha】</p>'],
    ['前后有不成对的单美元', '每份 $5：\\[\nx = 1\n\\] 共 3$', '<p>每份 $5：【x = 1】共 3$</p>'],
    ['两块之间隔着一行文字', '$$\na\n$$\n得\n$$\nb\n$$', '【a】<p>得</p>【b】'],
    ['续行缩进得多', '因此：\n      $$\n      x = 1\n      $$', '<p>因此：【x = 1】</p>'],
    ['开头有 BOM', '\uFEFF得：$$\nx = 1\n$$', '<p>得：【x = 1】</p>'],
    ['\\[ \\] 各占一行', '\\[\na|b\n\\]', '【a|b】'],
    ['\\[ \\] 与内容同一行', '所以 \\[ a\n= b \\]。', '<p>所以【a\n= b】。</p>'],
    ['里面空一行的 \\[ \\]，内容与定界符同一行', '\\[ x = 1\n\ny = 2 \\]', '【x = 1\n\ny = 2】'],
    ['没占满整行、里面只有换行命令', '设 $$x = 1 \\\\\ny = 2$$ 则', '<p>设【x = 1 \\\\\ny = 2】则</p>'],
    [
      '各行的缩进照留，只去掉共同的',
      '$$\n  \\begin{matrix}\n    1 \\\\\n    2\n  \\end{matrix}\n$$',
      '【\\begin{matrix}\n  1 \\\\\n  2\n\\end{matrix}】',
    ],
    ['CRLF 换行', '得：$$\r\nx = 1\r\n$$\r\n\r\n后', '<p>得：【x = 1】</p><p>后</p>'],
    ['标题下面', '## 推导 $$\nx = 1\n$$', '<h2>推导【x = 1】</h2>'],
    ['里面有单独的回车', '得：\n\n$$\n\ro_1 + \ro_2\n= \ro\n$$\n\n后', '<p>得：</p>【o_1 +\no_2\n=\no】<p>后</p>'],
    ['粗体的末尾是标点，后面紧跟着', '**解：**$$\nx = 1\n$$', '<p><strong>解：</strong>【x = 1】</p>'],
    ['粗体的末尾是标点，后面紧跟着 \\[ \\]', '**解：**\\[\nx = 1\n\\]', '<p><strong>解：</strong>【x = 1】</p>'],
    ['后面紧跟着粗体', '由 $$\nx = 1\n$$**（1）** 得', '<p>由【x = 1】<strong>（1）</strong> 得</p>'],
    ['后面紧跟着分隔线', '由此得：$$\nx = 1\n$$\n---\n后', '<p>由此得：【x = 1】</p><hr><p>后</p>'],
    [
      '后面紧跟着下一个编号',
      '1. 配方：\n\n由此得 $$\nx = 1\n$$\n2. 开方',
      '<ol><li>配方：</li></ol><p>由此得【x = 1】</p><ol><li>开方</li></ol>',
    ],
    [
      '引用里，后面紧跟着分隔线',
      '> 得：$$\n> x\n> $$\n> ---\n> 后',
      '<blockquote><p>得：【x】</p><hr><p>后</p></blockquote>',
    ],
    [
      '列表标记后面是制表符，里面有像列表项的行与空行',
      '1.\t解：$$\n\tx = a\n\t+ b\n\t$$\n2.\t再：\n\n\t$$\n\ty\n\n\tz\n\t$$',
      '<ol><li><p>解：【x = a\n+ b】</p></li><li><p>再：</p>【y\n\nz】</li></ol>',
    ],
    ['接在文字后面，里面有单独一行的 >', '因此：$$\nE(X)\n>\nE(Y)\n$$', '<p>因此：【E(X)\n>\nE(Y)】</p>'],
    [
      '引用里，接在文字后面，隔着只有 > 的一行',
      '> 人均 $$\n>\n> \\alpha $$',
      '<blockquote><p>人均 $$</p><p>\\alpha $$</p></blockquote>',
    ],
    ['列表项里，有以 > 开头的行', '1. 得：$$\nx\n> 0\n$$', '<ol><li>得：【x\n> 0】</li></ol>'],
    [
      '前面的文字里有大于号，里面有单独一行的 >',
      '因为 a > b，当 $x>0$ 时：$$\nE(X)\n>\nE(Y)\n$$',
      '<p>因为 a > b，当 ⟦x>0⟧ 时：【E(X)\n>\nE(Y)】</p>',
    ],
    [
      '引用里，有单独一行的 >',
      '> 得：$$\n> E(X)\n> >\n> E(Y)\n> $$',
      '<blockquote><p>得：【E(X)\n>\nE(Y)】</p></blockquote>',
    ],
    [
      '紧跟在列表项里的引用后面、没写 > 的一段里，有以 > 开头的行',
      '1. 题目：\n   > 已知 $x>0$\n得：$$\nx + 1\n> 1\n$$\n完',
      '<ol><li>题目：<blockquote><p>已知 ⟦x>0⟧<br>得：【x + 1\n> 1】完</p></blockquote></li></ol>',
    ],
    [
      '后面一行多缩进四格以上，以 > 开头：是正文里的大于号',
      '**第一步**：移项\n    $$\n    x = 1\n    $$\n    > 注意 $x$ 为正',
      '<p><strong>第一步</strong>：移项【x = 1】> 注意 ⟦x⟧ 为正</p>',
    ],
    [
      '列表项里，后面一行多缩进四格以上，以 > 开头',
      '1. 解不等式：\\[\n   x^2 - 1\n   \\]\n       > 0\n2. 完',
      '<ol><li>解不等式：【x^2 - 1】> 0</li><li>完</li></ol>',
    ],
    [
      '引用里，写在一行里，后面一行多缩进四格以上，以 > 开头',
      '> 得：$$x \\tag{1}$$\n>     > 0',
      '<blockquote><p>得：【x \\tag{1}】> 0</p></blockquote>',
    ],
    [
      '两层引用',
      '> > 得：$$\n> > x\n> > $$\n> > 完',
      '<blockquote><blockquote><p>得：【x】完</p></blockquote></blockquote>',
    ],
    [
      '两层引用，开头那一行只写了一个 >',
      '> > 已知\n> 得：\\[\n> x + 1\n> > 1\n> \\]\n> 完',
      '<blockquote><blockquote><p>已知<br>得：【x + 1\n> 1】完</p></blockquote></blockquote>',
    ],
    [
      '开头那一行没写 >，前一个公式的开头写了',
      '> 由 $$\na = b\n$$ 与 $$\nc\n> 0\n$$ 得证',
      '<blockquote><p>由【a = b】与【c\n> 0】得证</p></blockquote>',
    ],
    [
      '开头那一行写了 >，前一个公式里漏写了一行',
      '> 由 $$\na = b\n> $$ 与 $$\n> c\n> > 0\n> $$ 得证',
      '<blockquote><p>由【a = b】与【c\n> 0】得证</p></blockquote>',
    ],
    [
      '紧跟在引用后面、没写 > 的一段里，有以 > 开头的行',
      '> 证明 $x$ 为正。\n证明：$$\nx + 1\n> 0\n$$',
      '<blockquote><p>证明 ⟦x⟧ 为正。<br>证明：【x + 1\n> 0】</p></blockquote>',
    ],
  ])('%s', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });

  it.each([
    ['带编号的 $$', '$$E = mc^2 \\tag{1}$$', '【E = mc^2 \\tag{1}】'],
    ['带编号的 \\[ \\]，在句子里', '由 \\[ E \\tag{1} \\] 得', '<p>由【E \\tag{1}】得</p>'],
    ['带编号的 $$，前一对里有竖线', '由 $$|x|$$ 与 $$y \\tag{1}$$ 得', '<p>由 ⟦|x|⟧ 与【y \\tag{1}】得</p>'],
    ['一行写完的 align', '$$\\begin{align*} a &= b \\end{align*}$$', '【\\begin{align*} a &= b \\end{align*}】'],
    ['后面还有字，再后面是横线：同没有公式时一样是标题', '共 $$\nx\n$$ - 元\n---', '<h2>共【x】- 元</h2>'],
    ['列表项里，后面紧跟着下一项', '1. 得 $$\n   x\n   $$\n2. 再算', '<ol><li>得【x】</li><li>再算</li></ol>'],
    ['一行写完的 split', '\\[\\begin{split} a &= b \\end{split}\\]', '【\\begin{split} a &= b \\end{split}】'],
    ['aligned 照旧在行内', '$$\\begin{aligned} a \\end{aligned}$$', '<p>⟦\\begin{aligned} a \\end{aligned}⟧</p>'],
  ])('写在一行里、用了只有整块排才能用的命令的，整块排：%s', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });

  it.each([
    [
      '像列表的行，后一个接在文字后面',
      '展开：\n\\[\na\n+ b\n\\]\n同理，\\[\na\n- b\n\\]\n相加。',
      '<p>展开：</p>【a\n+ b】<p>同理，【a\n- b】相加。</p>',
    ],
    [
      '像引用的行，后一个接在文字后面',
      '得：\n$$\nx\n> 0\n$$\n因此：$$\ny\n$$\n成立。',
      '<p>得：</p>【x\n> 0】<p>因此：【y】成立。</p>',
    ],
    [
      '后面紧跟着下一项，那一项里也有公式',
      '1. 求导：\n\n\\[\na\n\\]\n2. \\[\n   b\n   \\]\n3. 代入：\n   $$\n   c\n   $$\n   完',
      '<ol><li>求导：</li></ol>【a】<ol><li>【b】</li><li>代入：【c】完</li></ol>',
    ],
    [
      '里面有空行、没跟着列表缩进，后一个跟着缩进四格',
      '1. 解：\\[\nx = 3\n\ny = 1\n\\]\n\n    相加：\n\n    \\[\n    2x = 4\n    \\]',
      '<ol><li><p>解：【x = 3\n\ny = 1】</p><p>相加：</p>【2x = 4】</li></ol>',
    ],
    [
      '像列表的行，后面缩进四格的是代码',
      '$$\na\n- b\n$$\n\n    $$\n    echo \\a\n    $$',
      '【a\n- b】<pre><code>$$\necho \\a\n$$</code></pre>',
    ],
    [
      '像列表的行，三块不空行接着写',
      '$$\n(a-b)^2 = a^2\n- 2ab\n+ b^2\n$$\n同理：$$\n(a+b)^2 = a^2\n+ 2ab\n+ b^2\n$$\n两式相减：\n$$\n4ab\n$$',
      '【(a-b)^2 = a^2\n- 2ab\n+ b^2】<p>同理：【(a+b)^2 = a^2\n+ 2ab\n+ b^2】两式相减：</p>【4ab】',
    ],
    [
      '像列表的行，引用里不空行接着写',
      '> $$\n> S = a\n> - b\n> $$\n> 同理：$$\n> T = c\n> - d\n> $$\n> 所以：\n> $$\n> S+T\n> $$',
      '<blockquote>【S = a\n- b】<p>同理：【T = c\n- d】所以：</p>【S+T】</blockquote>',
    ],
    [
      '像列表的行，后一个后面紧跟着分隔线',
      '$$\nS = a\n- b\n$$\n得：$$\nx\n$$ \n---\n后',
      '【S = a\n- b】<p>得：【x】</p><hr><p>后</p>',
    ],
    [
      '像列表的行，后一个后面紧跟着编号',
      '$$\nS = a\n- b\n$$\n得：$$\nx\n$$\n2. 开方',
      '【S = a\n- b】<p>得：【x】</p><ol><li>开方</li></ol>',
    ],
  ])('前一个公式里的行不影响后面的：%s', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });

  it('前后的行内公式、表格照常', () => {
    expect(look('$$a$$\n中间\n$$b$$')).toBe('<p>⟦a⟧<br>中间<br>⟦b⟧</p>');
    const eq = '由此得到：$$\nE = mc^2\n$$';
    expect(look(`${eq}\n\n其中 $$m > 0$$ 是质量。`)).toBe('<p>由此得到：【E = mc^2】</p><p>其中 ⟦m > 0⟧ 是质量。</p>');
    for (const separator of ['|---|---|---|', '|---|---|', '|---|---|---|---|']) {
      expect(look(`${eq}\n\n| \\(P(A|B)\\) | 进价($) | 售价($) |\n${separator}\n| $$E$$ | 1 | 2 |\n\n$$\ny\n$$`)).toBe(
        '<p>由此得到：【E = mc^2】</p><table>{⟦P(A|B)⟧ / 进价($) / 售价($)}{⟦E⟧ / 1 / 2}</table>【y】',
      );
    }
    expect(look('$$x = \\text{花 \\$5}\n+ y\n$$\n\n| 名 | 价 |\n|---|---|---|\n| 甲 | 1 |')).toBe(
      '【x = \\text{花 \\$5}\n+ y】<table>{名 / 价}{甲 / 1}</table>',
    );
  });

  it.each([
    ['$$ 单独一行收尾', '因此：$$\nx = 1\n$$', 'x = 1'],
    ['\\[ \\]，里面的竖线比表格的列多', '因此：\\[\nx = |y| + |z|\n\\]', 'x = |y| + |z|'],
    [
      '$$ 与 \\end 同一行收尾',
      '因此：$$\\begin{aligned}\na &= b\n\\end{aligned}$$',
      '\\begin{aligned}\na &= b\n\\end{aligned}',
    ],
  ])('紧跟在表格后面（没有空行）、接在文字后面开头：表格在开头那一行之前收住。%s', (_name, eq, math) => {
    for (const separator of ['|---|---|', '|---|', '|---|---|---|']) {
      expect(look(`| a | b |\n${separator}\n| 1 | 2 |\n${eq}\n\n后文`)).toBe(
        `<table>{a / b}{1 / 2}</table><p>因此：【${math}】</p><p>后文</p>`,
      );
    }
    expect(look('| a | b |\n|---|\n| 1 | 2 |\n$$\nx\n$$\n| c | d |\n|---|\n| 3 | 4 |')).toBe(
      '<table>{a / b}{1 / 2}</table>【x】<table>{c / d}{3 / 4}</table>',
    );
    for (const formula of ['\\[ |x| = |y| + |z|\n+ 1 \\]', '$$\\begin{array}{c|c}\n1 & 2\n\\end{array}$$']) {
      expect(look(`| a | b |\n|---|---|---|\n${formula}`)).toContain('<table>{a / b}</table>【');
      expect(look(`| a | b | c |\n|---|---|\n${formula}`)).toContain('<table>{a / b / c}</table>【');
    }
    expect(look('写 | 法\n---|---\n开头 | \\[\n结尾 | \\]')).toBe('<table>{写 / 法}{开头 / [}{结尾 / ]}</table>');
    expect(look('| a |\n|---|\n$$\nx\n$$ 与 $$\ny\n$$')).toBe('<table>{a}</table><p>【x】与【y】</p>');
  });

  it.each([
    ['引用里', '> 定理：\n> $$\n> x = 1\n> $$\n> 证毕', '<blockquote><p>定理：</p>【x = 1】<p>证毕</p></blockquote>'],
    ['引用里两块首尾相接', '> $$\n> a\n> $$ $$\n> b\n> $$', '<blockquote><p>【a】【b】</p></blockquote>'],
    ['引用里、接在文字后面', '> 定理：\\[ x\n> = 1 \\]', '<blockquote><p>定理：【x\n= 1】</p></blockquote>'],
    [
      '有序列表的一步里，后面还有说明与表格',
      '1. 第一步：\n\n    $$\n    x = 1\n    $$\n\n    | a | b |\n    |---|---|\n    | 1 | 2 |\n\n    其中 $x$ 为甲。\n\n2. 第二步',
      '<ol><li><p>第一步：</p>【x = 1】<table>{a / b}{1 / 2}</table><p>其中 ⟦x⟧ 为甲。</p></li><li><p>第二步</p></li></ol>',
    ],
    [
      '列表项里、接在文字后面',
      '- 公式：$$\n  x = 1\n  $$\n- 下一项',
      '<ul><li>公式：【x = 1】</li><li>下一项</li></ul>',
    ],
    ['列表项里、内容没有缩进', '- 公式：$$\nx = 1\n$$\n- 下一项', '<ul><li>公式：【x = 1】</li><li>下一项</li></ul>'],
    [
      '列表项里、\\[ \\] 的内容没有缩进，有一行像下一项',
      '- 公式：\\[\na\n- b\n\\]',
      '<ul><li>公式：【a\n- b】</li></ul>',
    ],
    ['列表项里、内容没有缩进，有一行以减号开头', '- 公式：$$\nx\n-y\n$$', '<ul><li>公式：【x\n-y】</li></ul>'],
    [
      '引用里、接着上一块写，里面有一行像列表项',
      '> \\[\n>   x \\] 与 $$ a\n> - \\alpha\n> $$',
      '<blockquote><p>【x】与【a\n- \\alpha】</p></blockquote>',
    ],
    [
      '引用里、紧跟在表格后面',
      '> | a |\n> |---|\n> 因此：$$\n> x\n> $$',
      '<blockquote><table>{a}</table><p>因此：【x】</p></blockquote>',
    ],
    [
      '列表项里的引用里',
      '- > $$\n  > x\n  > + y\n  > $$\n- 完',
      '<ul><li><blockquote>【x\n+ y】</blockquote></li><li>完</li></ul>',
    ],
    ['任务列表里', '- [ ] 推导：$$\n  x = 1\n  $$', '<ul><li><input></input> 推导：【x = 1】</li></ul>'],
    ['嵌套的列表里', '- 甲\n  1. 乙：$$\n     x = 1\n     $$', '<ul><li>甲<ol><li>乙：【x = 1】</li></ol></li></ul>'],
    ['引用里的列表里', '> - 乙：$$\n>   x > 1\n>   $$', '<blockquote><ul><li>乙：【x > 1】</li></ul></blockquote>'],
    ['列表标记后面就是公式', '- $$\n  x = 1\n  $$', '<ul><li>【x = 1】</li></ul>'],
    ['一段文字后面的列表项', '如下：\n1. $$\n   x = 1\n   $$', '<p>如下：</p><ol><li>【x = 1】</li></ol>'],
    ['列表项里、用制表符缩进、里面空一行', '- $$\n\tx\n\n\ty\n\t$$', '<ul><li>【x\n\ny】</li></ul>'],
    ['列表标记独占一行', '1.\n   $$\n   x = 1\n   $$', '<ol><li>【x = 1】</li></ol>'],
    [
      '引用后面缩进四格、算作上一段的续行',
      '> 甲\n    $$\n    x = 1\n    $$',
      '<blockquote><p>甲【x = 1】</p></blockquote>',
    ],
    ['列表后面、没有缩进的在列表外面', '- 甲\n$$\nx = 1\n$$', '<ul><li>甲</li></ul>【x = 1】'],
    [
      '列表项里没有收尾，收尾的在列表外面',
      '- $$\n  x\n\n外面\n\n$$\ny\n$$',
      '<ul><li>$$<br>x</li></ul><p>外面</p>【y】',
    ],
    [
      '列表项的续行没有缩进，内容里有像下一项的行',
      '1. 两边平方\n得：$$\na^2\n+ b^2\n= c^2\n$$\n2. 开方',
      '<ol><li>两边平方<br>得：【a^2\n+ b^2\n= c^2】</li><li>开方</li></ol>',
    ],
    [
      '列表项的续行没有缩进，内容的第一行就像下一项',
      '1. 移项\n得：$$\n- a\n+ b\n$$\n2. 开方',
      '<ol><li>移项<br>得：【- a\n+ b】</li><li>开方</li></ol>',
    ],
    [
      '引用的续行没有 >，内容里有像列表项的行',
      '> 两边平方\n得：$$\na^2\n- b^2\n$$\n\n完',
      '<blockquote><p>两边平方<br>得：【a^2\n- b^2】</p></blockquote><p>完</p>',
    ],
    [
      '开头那一行多缩进了一格',
      '1. 解：\n\n    $$\n   x\n   + y\n\n   z\n   $$',
      '<ol><li><p>解：</p>【x\n+ y\n\nz】</li></ol>',
    ],
    ['标题里', '## 式 \\[\na\n\\] 后\n正文', '<h2>式【a】后</h2><p>正文</p>'],
    ['列表后面的标题里', '- 一项\n## 式 \\[\na\n\\]', '<ul><li>一项</li></ul><h2>式【a】</h2>'],
    [
      '里面有小于号与空行，前后还有字',
      '由此得：\\[ a <b\n\nc> d \\] 成立，\\[ a <b\n \t\nc> d \\]',
      '<p>由此得：【a <b\n\nc> d】成立，【a <b\n\nc> d】</p>',
    ],
    ['隔着行的 HTML 里，空行上有空格', '甲 <!-- \\[ a\n  \nb \\] -->', '<p>甲 <!--【a\n\nb】--></p>'],
    ['隔着行的 HTML 里，空行上有制表符', '甲 <b title="\\[ a\n\t\nb \\]">', '<p>甲 <b title="【a\n\nb】"></p>'],
    ['同一行前面有行内公式', '$x$ 与 \\[\ny\n\\]', '<p>⟦x⟧ 与【y】</p>'],
    ['后面隔着制表符', '得 $$\nx\n$$\t后', '<p>得【x】后</p>'],
    ['后面一行多缩进了几格', '得 $$\nx\n$$\n  后', '<p>得【x】后</p>'],
    ['引用里，后面一行多缩进了几格', '> 得 $$\n> x\n> $$\n>   后', '<blockquote><p>得【x】后</p></blockquote>'],
    [
      '引用里的表格后面、没有 > 的在引用外面',
      '> | a | b |\n> |---|\n> | 1 | 2 |\n因此：$$\nx = 1\n$$',
      '<blockquote><table>{a / b}{1 / 2}</table></blockquote><p>因此：【x = 1】</p>',
    ],
  ])('留在原处：%s', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });
});

it('脚注里的块公式与后面的说明留在脚注里', () => {
  const view = render(<Markdown text={'正文[^1]\n\n[^1]: 推导：\n    $$\n    x = 1\n    $$\n    其中 x 为甲。'} />);
  expect(view.container.querySelector('pre')).toBeNull();
  const note = view.container.querySelector('section li');
  expect(note?.querySelectorAll('.katex-display')).toHaveLength(1);
  expect(note?.textContent).toContain('其中 x 为甲。');
});

it('脚注里的块公式：一开头就是，里面有空行与像列表项的行；没有跟着缩进的同样留在脚注里', () => {
  const shown = look('正文[^1]\n\n[^1]: $$\n    x = 1\n\n    - y\n    $$\n    其中 x 为甲。');
  expect(shown).toContain('<ol><li>【x = 1\n\n- y】<p>其中 x 为甲。');
  expect(look('正文[^1]\n\n[^1]: 推导：\\[\nx\n\n- y\n\\]\n\n正文')).toContain('<ol><li><p>推导：【x\n\n- y】');
  expect(look('正文[^1]\n\n[^1]: 推导\n    得：$$\na\n- b\n$$')).toContain('<ol><li><p>推导<br>得：【a\n- b】');
});

it('程序内部用的字、行分隔符与 NUL 写在原文里照样显示', () => {
  expect(look('甲\uFDD0乙\uFDD1丙\uFDD2丁\uFDD3戊 $x$')).toBe('<p>甲\uFDD0乙\uFDD1丙\uFDD2丁\uFDD3戊 ⟦x⟧</p>');
  expect(look('甲\0乙\u0001 $x$，$$\ny\n$$\0后')).toBe('<p>甲\uFFFD乙\u0001 ⟦x⟧，【y】\uFFFD后</p>');
  expect(look('$$\uFDD3\u2028 x \\tag{1}$$ 后 $y$')).toMatch(/后 ⟦y⟧<\/p>$/);
  expect(look('$$\nx\n$$\u2028后')).toBe('<p>【x】\u2028后</p>');
  expect(look('\uFEFF\uFEFF$x$ 与 `a`')).toBe('<p>⟦x⟧ 与 <code>a</code></p>');
});

it('解析的遍数不随公式的个数涨：没有代码、链接的只一遍，有的两遍', () => {
  const passes = (text: string, streaming = false): number => {
    parses.count = 0;
    look(text, streaming);
    return parses.count;
  };
  const steps = Array.from({ length: 30 }, (_, n) => `\n\n    第 ${n} 步：\\[\nx = 1\n\ny = ${n}\n\\]`).join('');
  expect(passes(`1. 解：${steps}`)).toBe(1);
  expect(passes(`1. 解：${steps}\n\n    即 \`x\``)).toBe(2);
  expect(passes('| 进价($) | 售价($) |\n|---|---|---|\n| 1 | 2 |')).toBe(1);
  expect(passes('用 `cd $HOME`，没有公式')).toBe(1);
  // 照表头修好之后发现不该修的，几张都一起改回来
  const table = '| 是|否 | 说明 |\n|---|---|\n| 1 | 2 |\n\n';
  expect(passes(table.repeat(3))).toBe(2);
  // 不空行接着写的几张也是，后面的在前一张退成文字之后才露出来
  const next = '| a | b |\n|---|---|---|\n| 1 | 2 | 3 |\n| c | d | e |\n|---|---|---|---|\n| 1 | 2 | 3 | 4 |';
  expect(passes(next)).toBe(2);
  // 正在输出，紧跟在一行文字后面，每一行后面都隔着分隔行
  expect(passes(`如下：\n| a | b | c |\n${'|---|---|\n| 1 | 2 | 3 |\n'.repeat(20)}`, true)).toBe(1);
});

describe('表格的一行与紧接着表格的公式', () => {
  const OUTER = '| 情形 | 值 |\n|---|---|\n| 1 | 2 |';
  const OUTER_SHOWN = '<table>{情形 / 值}{1 / 2}</table>';

  it.each([
    [
      '收尾后面的字里也有',
      '$$|x| = \\begin{cases}\nx \\\\\n-x\n\\end{cases}$$ 其中 $|x|$ 是绝对值。',
      false,
      '<p>【|x| = \\begin{cases}\nx \\\\\n-x\n\\end{cases}】其中 ⟦|x|⟧ 是绝对值。</p>',
    ],
    ['定界符各占一行', '$$\n|x| = 1\n$$ 其中 $|x|$ 是绝对值。', false, '<p>【|x| = 1】其中 ⟦|x|⟧ 是绝对值。</p>'],
    ['开头后面空一格', '\\[ | x - 1 | + | x + 2 |\n\\ge 3 \\]', false, '【| x - 1 | + | x + 2 |\n\\ge 3】'],
    ['开头后面空一格，写在一行里', '$$ | x | = a \\tag{1} $$', false, '【| x | = a \\tag{1}】'],
    ['正在输出、还没收尾', '$$\n|x| = a\n+ b\n', true, '【|x| = a\n+ b】'],
    ['格数正好与表头一样', '$$ a | b\n+ c $$', false, '【a | b\n+ c】'],
    ['前面的行内公式里也有', '当 \\(P(A|B)\\) 时 $$\n|x| = 1\n$$', false, '<p>当 ⟦P(A|B)⟧ 时【|x| = 1】</p>'],
    [
      '前面的字里也有',
      '由 $P(A|B)$ 的定义得 $$\nx = 1\n$$ 证毕。',
      false,
      '<p>由 ⟦P(A|B)⟧ 的定义得【x = 1】证毕。</p>',
    ],
  ])('写了外侧竖线的，不以竖线开头的公式在表格外面，里面照样有竖线：%s', (_name, text, streaming, shown) => {
    expect(look(`${OUTER}\n${text}`, streaming)).toBe(`${OUTER_SHOWN}${shown}`);
  });

  it.each([
    [
      '里面与后面的字里有竖线',
      '$$\n|x| = 1\n$$ 其中 $|x|$ 是绝对值，结论到此为止。',
      '<p>【|x| = 1】其中 ⟦|x|⟧ 是绝对值，结论到此为止。</p>',
    ],
    ['接在字后面', '因此：$$\ny = 1\n$$ 其中 $|x|$ 是绝对值。', '<p>因此：【y = 1】其中 ⟦|x|⟧ 是绝对值。</p>'],
    ['写在一行里', '\\[ P(A|B) \\tag{1} \\]', '【P(A|B) \\tag{1}】'],
  ])('没写外侧竖线的，开头那一行没有竖线的公式在表格外面：%s', (_name, text, shown) => {
    expect(look(`情形 | 值\n---|---\n1 | 2\n${text}`)).toBe(`<table>{情形 / 值}{1 / 2}</table>${shown}`);
  });

  it.each([
    [
      '首格是开头的记号，后文提到收尾的',
      '写法|用处\n---|---\n$$|块公式\n\\[|块公式\n\n收尾写 \\]，不要漏。',
      '<table>{写法 / 用处}{$$ / 块公式}{[ / 块公式}</table><p>收尾写 ]，不要漏。</p>',
    ],
    [
      '首格的记号后面有字',
      '写法 | 用处\n---|---\n\\[ 或 $$ | 块公式\n\n## 说明\n\n- 第一条\n\n收尾要写 \\]。',
      '<table>{写法 / 用处}{[ 或 $$ / 块公式}</table><h2>说明</h2><ul><li>第一条</li></ul><p>收尾要写 ]。</p>',
    ],
    [
      '首格的记号后面有带竖线的行内公式',
      '写法 | 用处\n---|---\n\\[ 与 \\(a|b\\) | 块公式\n\n收尾写 \\]。',
      '<table>{写法 / 用处}{[ 与 ⟦a|b⟧ / 块公式}</table><p>收尾写 ]。</p>',
    ],
    [
      '收尾在另一行的末格',
      '记号 | 说明\n---|---\n\\[ 或 $$ | 块公式开头\n收尾 | \\] 或 $$',
      '<table>{记号 / 说明}{[ 或 $$ / 块公式开头}{收尾 / ] 或 $$}</table>',
    ],
    [
      '价位',
      '现在 | 目标\n---|---\n$$ 中档 | $\n$ 低档 | $$',
      '<table>{现在 / 目标}{$$ 中档 / $}{$ 低档 / $$}</table>',
    ],
    [
      '末格是开头的记号，后文提到收尾的',
      '用处 | 写法\n---|---\n行内公式 | \\(\n块公式 | \\[\n\n收尾分别是 \\] 与 \\)。',
      '<table>{用处 / 写法}{行内公式 / (}{块公式 / [}</table><p>收尾分别是 ] 与 )。</p>',
    ],
    [
      '收尾在下一行的首格',
      '记号 | 对应\n---|---\n$$ | \\[ 开头\n\\] 收尾 | $$',
      '<table>{记号 / 对应}{$$ / [ 开头}{] 收尾 / $$}</table>',
    ],
    [
      '末格留空，后文提到收尾的',
      '写法 | 用处 | 备注\n---|---|---\n\\[ | 块公式 |\n\\( | 行内公式 | 最常用\n\n## 说明\n\n- 第一条\n\n收尾要写 \\]。',
      '<table>{写法 / 用处 / 备注}{[ / 块公式 / }{( / 行内公式 / 最常用}</table><h2>说明</h2><ul><li>第一条</li></ul><p>收尾要写 ]。</p>',
    ],
    [
      '末格留空，收尾在下一行',
      '写法 | 用处 | 备注\n---|---|---\n\\[ | 块公式开头 |\n\\] | 块公式收尾 |',
      '<table>{写法 / 用处 / 备注}{[ / 块公式开头 / }{] / 块公式收尾 / }</table>',
    ],
    [
      '少写一格，格子里又有竖线',
      '写法 | 用处 | 备注\n---|---|---\n\\[ | 里面可以写 $|x|$\n\\] | 收尾',
      '<table>{写法 / 用处 / 备注}{[ / 里面可以写 ⟦|x|⟧ / }{] / 收尾 / }</table>',
    ],
    [
      '写了外侧竖线的末格，后文提到收尾的',
      '| 用处 | 写法 |\n|---|---|\n| 块公式 | \\[\n\n收尾是 \\]。',
      '<table>{用处 / 写法}{块公式 / [}</table><p>收尾是 ]。</p>',
    ],
  ])('一行里的记号不与别的行、表格后面的配成一对：%s', (_name, text, shown) => {
    expect(look(text)).toBe(shown);
  });

  it.each([
    ['一行刚写完、换了行', '| 写法 | 用处 |\n|---|---|\n| \\[ | 块公式 |\n'],
    ['不写外侧竖线，一行刚写完、换了行', '写法 | 用处\n---|---\n\\[ | 块公式\n'],
    ['首格后面有字，下一行写到收尾', '写法 | 用处\n---|---\n\\[ 开头 | 块公式\n\\] 收尾'],
    ['两行同一档，下一行写到 $$', '价位 | 店\n---|---\n$$ 中档 | 甲店\n$$'],
    ['竖线两边不空格，下一行写到收尾', '写法|用处\n---|---\n\\[|开头\n\\]'],
    ['末格留空', '价位 | 店 | 备注\n---|---|---\n$$ | 甲店 |\n$ | 乙店 | 要预约\n'],
  ])('正在输出时同样：%s', (_name, text) => {
    expect(look(text, true)).not.toMatch(/[⟦【✗]/);
  });

  it.each([
    ['写了外侧竖线', '| 甲 | 乙 |\n|---|---|\n| 1 | $$\nx = 1\n$$ |', '{甲 / 乙}{1 / $$}{x = 1 / }{$$ / }'],
    [
      '没写外侧竖线',
      '甲 | 乙\n---|---\n1 | $$\nx = 1\n$$ | 其中 $|x|$ 是绝对值',
      '{甲 / 乙}{1 / $$}{x = 1 / }{$$ / 其中 ⟦|x|⟧ 是绝对值}',
    ],
    [
      '同一行后面那一格写在一行里的照认',
      '| 甲 | 乙 |\n|---|---|\n| $$ | $$y \\tag{1}$$ |',
      '{甲 / 乙}{$$ / 【y \\tag{1}】}',
    ],
  ])('表格的一行就是原文的一行，格子里跨行写的公式按字面显示：%s', (_name, text, shown) => {
    expect(look(text)).toBe(`<table>${shown}</table>`);
  });
});

it.each([
  [
    '编号',
    '**推导**\n    1. 由题意得 $$\n    x = 1\n    $$\n    2. 代入得 $y = 2$\n    3. 所以 $z = 3$',
    '<p><strong>推导</strong><br>1. 由题意得【x = 1】2. 代入得 ⟦y = 2⟧<br>3. 所以 ⟦z = 3⟧</p>',
  ],
  ['引用里的编号', '> 得：$$\n> x\n> $$\n>     2. 代入 $y$', '<blockquote><p>得：【x】2. 代入 ⟦y⟧</p></blockquote>'],
  [
    '列表项里的编号，照列表项的缩进算',
    '- 得：$$\n  x\n  $$\n      2. 代入 $y$',
    '<ul><li>得：【x】2. 代入 ⟦y⟧</li></ul>',
  ],
  ['横线', '得：$$\nx = 1\n$$\n    ---\n    后', '<p>得：【x = 1】---<br>后</p>'],
  [
    '没写引用的 > 的编号',
    '> 得：$$\n> x\n> $$\n    2. 代入 $y$',
    '<blockquote><p>得：【x】2. 代入 ⟦y⟧</p></blockquote>',
  ],
  [
    '大于号后面像编号',
    '解得：$$\nx^2 - 1\n$$\n    > 0. 所以 $x$ 大于 1',
    '<p>解得：【x^2 - 1】> 0. 所以 ⟦x⟧ 大于 1</p>',
  ],
  [
    '编号项里，大于号后面像编号',
    '1. 解不等式：\\[\n   x^2 - 1\n   \\]\n       > 3) 时 $x$ 成立\n2. 完',
    '<ol><li>解不等式：【x^2 - 1】> 3) 时 ⟦x⟧ 成立</li><li>完</li></ol>',
  ],
  [
    '引用里，再一个大于号后面像编号',
    '> 得：$$\n> x\n> $$\n>     > 2. 代入 $y$',
    '<blockquote><p>得：【x】> 2. 代入 ⟦y⟧</p></blockquote>',
  ],
  ['大于号后面是横线', '得：$$\nx\n$$\n    > ---', '<p>得：【x】> ---</p>'],
  ['引用里两个制表符后面的横线', '> 得：$$\n> x\n> $$\n>\t\t---', '<blockquote><p>得：【x】---</p></blockquote>'],
  ['没写引用的 > 的横线', '> 得：$$\n> x\n> $$\n    ---\n> 后', '<blockquote><p>得：【x】---<br>后</p></blockquote>'],
  [
    '列表项里的引用，没写 > 的编号照列表项的缩进算',
    '- > 得：$$\n  > x\n  > $$\n      2. 代入 $y$',
    '<ul><li><blockquote><p>得：【x】2. 代入 ⟦y⟧</p></blockquote></li></ul>',
  ],
])('跨行公式后面一行多缩进四格以上，照样接着这一段，不成代码块：%s', (_name, text, shown) => {
  expect(look(text)).toBe(shown);
});

it.each([
  ['列表项', '- 得：$$\n  x\n  $$\n     2. 代入 $y$', '<ul><li>得：【x】<ol><li>代入 ⟦y⟧</li></ol></li></ul>'],
  ['编号后面是制表符', '得：$$\nx\n$$\n2.\t代入 $y$', '<p>得：【x】</p><ol><li>代入 ⟦y⟧</li></ol>'],
  [
    '脚注，编号',
    '见[^1]\n\n[^1]: 得：$$\n    x\n    $$\n    2. 代入 $y$',
    '<ol><li><p>得：【x】</p><ol><li>代入 ⟦y⟧</li></ol>',
  ],
  [
    '列表项，公式在没跟着缩进的一行里',
    '- 得：\n即 $$\nx\n$$\n     2. 代入 $y$',
    '<ul><li>得：<br>即【x】<ol><li>代入 ⟦y⟧</li></ol></li></ul>',
  ],
  ['后面是引用', '得：$$\nx\n$$\n> 2. 代入 $y$', '<p>得：【x】</p><blockquote><ol><li>代入 ⟦y⟧</li></ol></blockquote>'],
  ['脚注，分隔线', '见[^1]\n\n[^1]: 得：$$\n    x\n    $$\n    ---\n    后', '<ol><li><p>得：【x】</p><hr><p>后'],
  [
    '> 后面不空格的引用，分隔线',
    '>得：$$\n>x\n>$$\n>    ---\n>后',
    '<blockquote><p>得：【x】</p><hr><p>后</p></blockquote>',
  ],
  [
    '> 后面不空格的引用里的列表项，分隔线',
    '>- 得：$$\n>  x\n>  $$\n>      ---',
    '<blockquote><ul><li>得：【x】<hr></li></ul></blockquote>',
  ],
  ['> 后面是制表符的', '> 得：$$\n> x\n> $$\n>\t---\n> 后', '<blockquote><p>得：【x】</p><hr><p>后</p></blockquote>'],
])('跨行公式后面的编号与分隔线，去掉外面的缩进之后不到四格的另起：%s', (_name, text, shown) => {
  expect(look(text)).toContain(shown);
});

it.each([
  ...['+', '-', '*', '2.', '>', '>>', '> >'].map(mark => [
    `接在字后面，${mark}`,
    `和为：$$\nx\n$$\n${mark}\n$$\ny\n$$`,
    `<p>和为：【x】</p><p>${mark}</p>【y】`,
  ]),
  ['公式独占各行', '\\[\nx\n\\]\n+\n\\[\ny\n\\]', '【x】<p>+</p>【y】'],
  ['隔着空行', '$$\nx\n$$\n\n+\n\n$$\ny\n$$', '【x】<p>+</p>【y】'],
  ['各写在一行里，隔着空行', '$$x$$\n\n+\n\n$$y$$', '<p>⟦x⟧</p><p>+</p><p>⟦y⟧</p>'],
  ['三个公式', '和为：$$\nx\n$$\n+\n$$\ny\n$$\n+\n$$\nz\n$$', '<p>和为：【x】</p><p>+</p>【y】<p>+</p>【z】'],
  [
    '编号项里，公式独占各行',
    '1. 和为\n\n   $$\n   x\n   $$\n   +\n   $$\n   y\n   $$\n2. 完',
    '<ol><li><p>和为</p>【x】<p>+</p>【y】</li><li><p>完</p></li></ol>',
  ],
  [
    '各项之间没有空行的列表里',
    '- 和为：$$\n  x\n  $$\n  +\n  固定成本\n- 单价',
    '<ul><li><p>和为：【x】</p><p>+</p><p>固定成本</p></li><li><p>单价</p></li></ul>',
  ],
  [
    '各项之间没有空行的列表里，各写在一行里',
    '- 和为：\n  $x$\n  +\n  $y$',
    '<ul><li><p>和为：<br>⟦x⟧</p><p>+</p><p>⟦y⟧</p></li></ul>',
  ],
  ['公式没跟着列表项缩进', '- 和为：$$\nx\n$$\n+\n$$\ny\n$$', '<ul><li>和为：【x】</li></ul><p>+</p>【y】'],
  ['引用里，隔着空行', '> $$\n> x\n> $$\n>\n> +\n> 完', '<blockquote>【x】<p>+</p><p>完</p></blockquote>'],
  ['连着两行，后面有空格', '$$\nx\n$$\n1. \n+ \n甲', '【x】<p>1.</p><p>+</p><p>甲</p>'],
  ['引用里再空两行引用', '> $$\n> x\n> $$\n> >\n> >\n> 甲', '<blockquote>【x】<p>></p><p>甲</p></blockquote>'],
  ['写在末尾', '和为：$$\nx\n$$\n+', '<p>和为：【x】</p><p>+</p>'],
])('公式后面一行只写了一个记号，照字面显示，不成空的列表或引用：%s', (_name, text, shown) => {
  expect(look(text)).toBe(shown);
});

it.each([
  ['减号，内容在下一行', '得：$$\nx\n$$\n-\n  代入\n-\n  完', '<p>得：【x】</p><ul><li>代入</li><li>完</li></ul>'],
  ['编号，内容在下一行', '$$\nx\n$$\n1.\n   $$\n   y\n   $$', '【x】<ol><li>【y】</li></ol>'],
  ['头一项空着', '得：$$\nx\n$$\n1.\n2. 代入', '<p>得：【x】</p><ol><li></li><li>代入</li></ol>'],
  ['几项都空着', '$$\nx\n$$\n1.\n2.', '【x】<ol><li></li><li></li></ol>'],
  ['编号后面有全角空格', '得：$$\nx\n$$\n2. \u3000代入', '<p>得：【x】</p><ol><li>\u3000代入</li></ol>'],
  ['引用，内容在下一行', '得：$$\nx\n$$\n>\n> 代入', '<p>得：【x】</p><blockquote><p>代入</p></blockquote>'],
  ['前面不是公式', '甲\n\n+\n\n乙', '<p>甲</p><ul><li></li></ul><p>乙</p>'],
])('公式后面的列表与引用里有内容的，照样是列表与引用：%s', (_name, text, shown) => {
  expect(look(text)).toBe(shown);
});

it('正在输出，公式后面刚写到一个记号：后面多半是列表，先照列表显示，写了下一行才知道不是', () => {
  expect(look('$$\nx\n$$\n\n- ', true)).toBe('【x】<ul><li></li></ul>');
  expect(look('$$\nx\n$$\n\n- 一', true)).toBe('【x】<ul><li>一</li></ul>');
  expect(look('$$\nx\n$$\n\n+\n$$', true)).toBe('【x】<p>+</p><p>$$</p>');
});

it.each([
  ['等号', '$$x$$\n=\n$$y$$', '<p>⟦x⟧<br>=<br>⟦y⟧</p>'],
  ['减号', '$$x$$\n-\n$$y$$', '<p>⟦x⟧</p><p>-</p><p>⟦y⟧</p>'],
  ['分隔线', '于是\n\\(x\\)\n---\n后', '<p>于是<br>⟦x⟧</p><hr><p>后</p>'],
  ['公式缩进了几格', '于是\n  $x$\n=\n完', '<p>于是<br>⟦x⟧<br>=<br>完</p>'],
  ['编号', '- $x$ \n  2. 代入', '<ul><li>⟦x⟧<ol><li>代入</li></ol></li></ul>'],
  ['公式前后有字的照旧', '得 $x$\n---', '<h2>得 ⟦x⟧</h2>'],
  ['公式后面有字的照旧', '$x$ 的解\n---', '<h2>⟦x⟧ 的解</h2>'],
])('写在一行里的公式占满这一行的，后面一行与跨行公式后面的一样读：%s', (_name, text, shown) => {
  expect(look(text)).toBe(shown);
});

describe('不成对的 $$ 按字面显示，不把后面的正文画成公式', () => {
  it.each([
    ['行末的单位，后面还有列表项', '**甲店**\n- 人均：$$\n- 招牌：烤鸭\n\n周末要排队。'],
    ['两家店各写一个', '1. 甲\n   - 人均：$$\n   - 菜系：粤菜\n2. 乙\n   - 人均：$$\n   - 菜系：川菜'],
    ['两段各提到一次', '人均 $$ 的店有甲。\n\n人均 $$ 的店也有乙。'],
    ['同一段的两行各提到一次', '甲人均 $$ 左右。\n乙人均 $$ 上下。'],
    ['各在行末', '甲人均：$$\n乙人均：$$'],
    ['行首各一个', '$$ 甲店\n$$ 乙店'],
    ['图例', '- **$$**：中等\n- **$$$**：贵'],
    ['三个的不是收尾', '$$\n中等\n$$$'],
    ['独占一行、后面隔着空行又提到一次', '价位：\n\n$$\n\n这一档的店，人均 $$'],
    ['图例，一行一个', '$：便宜\n$$：中等\n$$$：贵\n\n推荐 $$ 的。'],
    ['只有开头', '设 $$\nx = 1'],
    ['原始 HTML 里的', '<div>\n$$\nx\n$$\n</div>'],
    ['中间隔着标题', '- $$\n# 标题\n$$'],
    ['图例，一行一个，单独成项', '- $$\n- $$'],
    ['隔着空行', '人均 $$\n\n\\alpha $$'],
    ['隔着空行，开头在行首', '$$x = 1\n\ny = 2\n$$'],
    ['隔着代码块', '进程号 $$\n```\nx\n```\n$$'],
    ['隔着 ~~~ 的代码块', '进程号 $$\n~~~\nx\n~~~\n$$'],
    ['三个的不是收尾，后面还有两个的', '$$\n中等\n$$$\n贵\n$$'],
  ])('%s', (_name, text) => {
    const shown = look(text);
    expect(shown).not.toMatch(/[⟦【✗\uFDD0\uFDD1]/);
    expect(shown.split('$$').length).toBe(text.split('$$').length);
  });

  it('隔着行的两个链接、两个链接定义，地址里的 $$ 不配成一对，原始 HTML 的属性里的同样', () => {
    expect(look('<a title="$$\\alpha"> 甲\n<a title="$$"> 乙')).toBe(
      '<p><a title="$$\\alpha"> 甲<br><a title="$$"> 乙</p>',
    );
    const links = '[甲](https://a.example/$$?\\alpha)\n[乙](https://b.example/$$)';
    expect(look(links)).toBe('<p><a>甲</a><br><a>乙</a></p>');
    expect(look('[甲][a] [乙][b]\n\n[a]: https://a.example/$$?\\alpha\n[b]: https://b.example/$$')).toBe(
      '<p><a>甲</a> <a>乙</a></p>',
    );
    expect(look('[甲][a]\n\n[a]: /x/$$\n- 一项\n$$')).toBe('<p>甲</p><ul><li>一项<br>$$</li></ul>');
  });

  it('前后真的公式照认', () => {
    expect(look('人均 $$ 的店，评分 $x$。')).toBe('<p>人均 $$ 的店，评分 ⟦x⟧。</p>');
    expect(look('人均 $$ 左右。\n$$\nx = 1\n$$')).toBe('<p>人均 $$ 左右。</p>【x = 1】');
    expect(look('人均：$$\n\n$$\nx = 1\n$$')).toBe('<p>人均：$$</p>【x = 1】');
    expect(look('\\[ 见下\n\\[\nx\n\\]')).toBe('<p>[ 见下</p>【x】');
  });

  it('行首的单位后面的表格照样是表格', () => {
    for (const legend of ['- $：便宜\n- $$：中等', '$$ 是人均 100。', '\\[ 见下']) {
      expect(look(`${legend}\n\n| 店 | 价位 |\n|---|---|\n| 甲 | $$ |\n| 乙 | \\] |`)).toContain(
        '<table>{店 / 价位}{甲 / $$}{乙 / ]}</table>',
      );
    }
  });
});

describe('正在输出时末尾还没闭合的块公式先画写完的几行', () => {
  it.each([
    ['接在文字后面', '推导：$$\\begin{aligned}\na &= b\n', '<p>推导：✗</p>'],
    ['行首', '$$x = 1 \\\\\ny = 2\n', '【x = 1 \\\\\ny = 2】'],
    ['行首，没有命令', '$$x = 1\ny = 2\n', '<p>$$x = 1<br>y = 2</p>'],
    ['独占一行', '$$\nx = 1\n', '【x = 1】'],
    ['列表标记后面', '- $$\n  x = 1\n', '<ul><li>【x = 1】</li></ul>'],
    ['开头后面就换行', '设 $$\nx = 1 \\\\\n', '<p>设【x = 1 \\\\】</p>'],
    ['开头后面就换行，没有命令', '设 $$\nx = 1\n', '<p>设 $$<br>x = 1</p>'],
    ['最后一行没写完', '设 $$\nx \\le 1\ny = \\frac{1', '<p>设【x \\le 1】</p>'],
    ['只有没写完的一行里有命令', '设 $$\nx = 1\ny = \\frac{1', '<p>设 $$<br>x = 1<br>y = \\frac{1</p>'],
    ['头一行没写完', '设 $$\nx = 1', '<p>设 $$<br>x = 1</p>'],
    ['头一行没写完，是减号开头的，不是标题', '得：\n\\[\n-', '<p>得：</p><p>\\[<br>-</p>'],
    ['头一行没写完，是等号开头的，不是标题', '得：$$\n=', '<p>得：$$<br>=</p>'],
    ['头一行没写完，是大于号开头的，不是引用', '$$\n> 0', '<p>$$<br>> 0</p>'],
    ['头一行没写完，像列表项，在引用里', '> $$\n>\n> 1. x', '<blockquote><p>$$<br><br>1. x</p></blockquote>'],
    ['头一行没写完，像列表项，前面是没缩进的列表项', '- 甲\n$$\n+ x', '<ul><li>甲</li></ul><p>$$<br>+ x</p>'],
    ['头一行没写完，在标题里', '# 得 $$\n-', '<h1>得 $$<br>-</h1>'],
    ['头一行没写完，像表格的分隔行', '得：\\[\n|-', '<p>得：\\[<br>|-</p>'],
    ['头一行没写完，像列表项里的分隔行', '- 得：\\[\n  - |', '<ul><li>得：\\[<br>- |</li></ul>'],
    ['头一行没写完，像引用里的分隔行', '得 $$\n>-|', '<p>得 $$<br>>-|</p>'],
    ['头一行没写完，里面的记号不起作用', '- \\[\n  a *b* c', '<ul><li>\\[<br>a *b* c</li></ul>'],
    ['\\[', '设 \\[\nx = 1\n', '<p>设【x = 1】</p>'],
    ['\\[ 里有中文', '设 \\[\n速度 = 3\n', '<p>设【速度 = 3】</p>'],
    ['行首的 $$，里面有中文', '$$\n速度 = 3\n', '【速度 = 3】'],
    ['接在文字后面的 $$，有中文也有命令', '设 $$\n速度 = 3 \\\\\n', '<p>设【速度 = 3 \\\\】</p>'],
    ['收尾的 $$ 后面还没写到，后面可能还有字', '设 $$\nx = 1\n$$ ', '<p>设 $$<br>x = 1<br>$$</p>'],
    ['收尾的 $$ 后面写到了', '设 $$\nx = 1\n$$\n', '<p>设【x = 1】</p>'],
    ['行首的 $$，收尾后面写到了', '$$x = 1\ny = 2$$\n', '【x = 1\ny = 2】'],
    ['独占一行的 $$，内容与收尾在同一行', '$$\nx = 1$$', '【x = 1】'],
    [
      '价位后面的 \\[，它里面的命令不算 $$ 的',
      '人均：$$\n折扣 \\[\nx = \\alpha\n',
      '<p>人均：$$<br>折扣【x = \\alpha】</p>',
    ],
    ['引用里', '> $$\n> x = 1\n', '<blockquote>【x = 1】</blockquote>'],
    ['收尾的 $$ 只到了一半', '$$\nx = 1\n$', '【x = 1】'],
    ['收尾的 \\] 只到了一半', '\\[\nx = 1\n\\', '【x = 1】'],
    ['接在跨行的行内代码后面', '`a\nb` \\[\nx\n', '<p><code>a b</code>【x】</p>'],
    ['引用里，末尾是只有 > 的一行', '> 得：\\[\n> x\n>', '<blockquote><p>得：【x】</p></blockquote>'],
    ['末尾是换行命令', '$$\nx \\\\\n', '【x \\\\】'],
    ['里面空了一行', '$$\nx = 1\n\ny\n', '【x = 1\n\ny】'],
    ['接在文字后面，写到单独一行的 >', '因此：\\[\nE(X)\n>\n', '<p>因此：【E(X)\n>】</p>'],
    ['\\[ 里面空了一行', '\\[\nx = 1\n\ny\n', '【x = 1\n\ny】'],
    ['后一行的环境还没收尾', '\\[\nf(x) = 1 \\\\\n+ \\begin{cases}\nx\n', '【f(x) = 1 \\\\】'],
    ['头一个环境还没收尾', '$$\n\\begin{aligned}\na &= b\n', '✗'],
    [
      '跨行的括号收了尾',
      '$$\ny = 1 \\\\\nx = \\left( a\n+ b \\right)\n',
      '【y = 1 \\\\\nx = \\left( a\n+ b \\right)】',
    ],
    [
      '照字面写的花括号与箭头不用收尾',
      '$$\ny = 1 \\\\\nA = \\{ a \\\\\nb \\leftarrow c \\rightarrow d\n',
      '【y = 1 \\\\\nA = \\{ a \\\\\nb \\leftarrow c \\rightarrow d】',
    ],
    ['刚写了开头，后面还空着', '设 \\[\n', '<p>设 [</p>'],
  ])('%s', (_name, text, shown) => {
    expect(look(text, true)).toBe(shown);
  });

  it('收了尾的整块画，里面的括号没配齐也不只画前几行', () => {
    expect(look('$$\nx = 1 \\\\\n\\left( a\n$$', true)).toBe('✗');
  });

  it('已经画出来的公式，后面的字到了也不变回源码', () => {
    for (const doc of [
      '1. 两边平方\n得：\\[\na\n+ b\n= c\n\\]\n2. 开方',
      '得：$$\nv = 3\n路程 = \\alpha\n$$',
      '所以 $$\nP = 3 × 5\n总价 = 15 元\n$$\n完',
      '设 $$\nx_1 = 1\ny_1 = 2 （米）\nz = 3\n$$ 完',
      '1. 两边平方\n得：\\[ a\n+ b\n\\]\n2. 开方',
      '> 甲\n得：\\[\na\n- b\n\\]\n\n后',
      '1. 解：\n\n   $$\n   x\n   + y\n\n   z\n   $$\n   其中 $x$ 与 `$y`。\n2. 完',
      '$$\na\n- b\n$$\n同理：$$\nc\n+ d\n$$\n完',
      '| 名 | 式 |\n|---|---|\n| 甲 | \\[\nx\n+ y\n\\] |\n| 乙 | $z$ |',
      '1. 题目：\n   > 已知 $x>0$\n得：$$\nx + 1\n> 1\n$$\n完',
      '> > 已知\n得：\\[\nx + 1\n> 1\n\\]',
      '> 由 $$\na = b\n$$ 与 $$\nc\n> 0\n$$ 得证',
      '正文[^1]\n\n[^1]: > 已知\n得：$$\nx\n> 0\n$$',
    ]) {
      let was = 0;
      for (let end = 1; end <= doc.length; end++) {
        const now = look(doc.slice(0, end), true).match(/[【⟦]/g)?.length ?? 0;
        expect(now, doc.slice(0, end)).toBeGreaterThanOrEqual(was);
        was = now;
      }
    }
  });

  it.each([
    ['一行的公式', '$$\n\\sum_{i=1}^{n} x_i = \\left( \\frac{a}{b} \\right)^2\n$$\n\n后'],
    ['几行的公式', '得：\\[\nx = \\frac{a}{b}\n= \\sqrt{c}\n\\]\n\n后'],
    [
      '两个跨行的环境',
      '$$\nA = \\begin{bmatrix}\n1 & 2 \\\\\n3 & 4\n\\end{bmatrix}, \\quad\nB = \\begin{bmatrix}\n5 & 6\n\\end{bmatrix}\n$$\n\n后',
    ],
    ['后一行以 |- 开头，写到这两个字像表格的分隔行', '$$\n|3| = 3 \\\\\n|-3| = 3\n$$\n\n后'],
    ['跨行的括号在后一行开头', '$$\ny = 1 \\\\\nx = \\left( a\n+ b \\right)\n$$\n\n后'],
    ['跨行的花括号在后一行开头', '$$\ny = 1 \\\\\nx = \\frac{\na + b\n}{2}\n$$\n\n后'],
  ])('不在公式与源码之间来回换：%s', (_name, doc) => {
    const kinds = Array.from(doc, (_, end) => (look(doc.slice(0, end + 1), true).includes('【') ? '画出来' : '照字面'));
    expect(kinds.filter((kind, n) => kind !== kinds[n - 1])).toEqual(['照字面', '画出来']);
  });

  it('写了一半的一行里有命令的，不拿来判前一行的 $$ 是不是公式', () => {
    for (const rest of ['折扣约 $\\approx 0.8$。', '折扣约 \\(\\alpha\\)。', '写 `\\d+`。']) {
      const doc = `甲店人均 $$ 左右。\n${rest}`;
      for (let end = 1; end <= doc.length; end++) expect(look(doc.slice(0, end), true)).not.toMatch(/[【✗]/);
    }
  });

  it.each([
    ['行末的价位', '人均：$$\n地址：某路 5 号\n评分：**4.5**\n'],
    ['行末的价位，后面没有中文', 'Price: $$\nRating: 4.5/5\nAddress: 12 Main St\n\nGood.'],
    ['行首的价位', '价位：\n$ 人均 50 以下\n$$ 人均 50–150\n$$$ 人均 150 以上\n'],
    ['列表项开头的价位', '- $：便宜\n- $$：中等\n- $$$：贵\n'],
    ['行首的价位，后面接着写正文', '$$ 级：适合约会\n环境安静，菜量不大\n\n完'],
    ['同一行里两个同一档的价位', '$$ 甲店，$$ 乙店'],
    ['后一个价位高一档', '$$/$$$ 两档'],
    ['价格区间', '大约 $10-$20 一位，另加 $5/$8 的茶位费。'],
    ['带逗号的价格区间', '票价 $1,000~$2,000。'],
    ['行首的价格区间', '$5到$10 一位'],
  ])('价位与后面的正文写到哪里都不画成公式：%s', (_name, doc) => {
    for (let end = 1; end <= doc.length; end++) expect(look(doc.slice(0, end), true)).not.toMatch(/[【⟦✗]/);
  });

  it('行内公式收尾的 $ 后面写到了字才画，写完了的当场画；\\( \\) 不用等', () => {
    expect(look('设 $x$', true)).toBe('<p>设 $x$</p>');
    expect(look('设 $x$，', true)).toBe('<p>设 ⟦x⟧，</p>');
    expect(look('设 $x$')).toBe('<p>设 ⟦x⟧</p>');
    expect(look('设 \\(x\\)', true)).toBe('<p>设 ⟦x⟧</p>');
  });

  it('行首的价位后面，正在写的一行看得见', () => {
    expect(look('$$ 级：适合约会\n环境安静，菜量', true)).toBe('<p>$$ 级：适合约会<br>环境安静，菜量</p>');
  });

  it('单行的、后面接着正文的按字面显示', () => {
    for (const text of [
      '价格 $$5',
      '人均：$$\n| 店 | 价 |\n|---|---|\n',
      '人均 $$ 的店如下：\n第一家',
      '人均 $$, WiFi: yes\n4.5\n',
      '人均 $$ 的店如下：\n\n再一段',
      '人均 $$\n\n再一段',
      '- 人均：$$\n- 招牌：烤鸭',
      '- 人均：$$\n> - 招牌：烤鸭',
      '$$',
      '$$\n',
      '$$\n$',
      '> $$\n> \n> x',
      '$$E = mc^2 \\tag{1}',
      '见 \\[\nx\n\n再一段',
      '- 见 \\[\n- 下一项',
      '1. **甲店**\n人均：$$\n2. **乙店**\n环境不错',
      '> 甲店\n人均：$$\n# 乙店',
    ]) {
      expect(look(text, true), text).not.toMatch(/[⟦【✗]/);
    }
  });
});

it('写在一行里的 $$ 公式不与后面几行的配：中间的列表项照样是列表项', () => {
  expect(look('$$x$$\n- 和\n$$y$$')).toBe('<p>⟦x⟧</p><ul><li>和<br>⟦y⟧</li></ul>');
});

it.each(['-', '--', '---', '='])('正在输出，跨行公式后面刚写了 %s：公式那一段不闪成标题', line => {
  expect(look(`得：$$\nx\n$$\n${line}`, true)).toMatch(/^<p>得：【x】/);
});

it.each([
  ['公式后面还有字，横线', '得 $$\nx\n$$ 的解\n---', '<h2>得【x】的解</h2>'],
  ['公式后面还有字，编号', '得 $$\nx\n$$ 的解\n2. 代入', '<p>得【x】的解<br>2. 代入</p>'],
  ['没有公式，等号', '标题\n===', '<h1>标题</h1>'],
])('前一行不是公式收住的，后面一行照渲染器自己的规则：%s', (_name, text, shown) => {
  expect(look(text)).toBe(shown);
});
