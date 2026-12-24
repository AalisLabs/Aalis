// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { drawMarks } from '../../packages/plugin-session-server/src/marks.js';
import { setLanguage } from '../../packages/plugin-webui-client/src/language.js';
import { Markdown } from '../../packages/plugin-webui-client/src/markdown/Markdown.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { stream } from '../helpers/interleave.js';
import { serveMermaid } from './mermaid-frame.js';

// ════════════════════════════════════════════════════════════
// Markdown：不渲染原始 HTML；图片只认媒体地址（/api/media 与存储地址），外站图片显示成链接、不发请求；链接只许 http、https、
// mailto；公式渲染不信任输入；代码块按语法色令牌高亮，剪贴板不可用时没有复制按钮；Mermaid 用严格安全级别；plain 只认段落与列表
// ════════════════════════════════════════════════════════════

const mermaid = {
  mix: () => '',
  parse: vi.fn(async () => ({ config: {} })),
  render: vi.fn(async (..._: unknown[]) => '<svg><text>图</text></svg>'),
};
serveMermaid(frame => Object.assign(frame, { mermaid }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = (text: string, plain?: boolean, streaming?: boolean) =>
  render(<Markdown text={text} plain={plain} streaming={streaming} />).container;

describe('Markdown', () => {
  it('外站图片不发请求、显示成链接；媒体地址与存储地址的图片照常显示；file: 地址不是存储地址，只写替代文字', () => {
    const view = show(
      '![追踪](https://tracker.example/p.png)\n\n![本地](/api/media?uri=data%3A%2Fa.png)\n\n![存储](workspace:/b.png)' +
        '\n\n![本机](file:///zz-placeholder/c.png)',
    );
    const images = [...view.querySelectorAll('img')].map(img => img.getAttribute('src'));
    expect(images).toEqual(['/api/media?uri=data%3A%2Fa.png', '/api/media?uri=workspace%3A%2Fb.png']);
    expect(screen.getByText('本机').tagName).toBe('SPAN');
    const link = screen.getByRole('link', { name: '追踪' });
    expect(link.getAttribute('href')).toBe('https://tracker.example/p.png');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('图片取不到时显示替代：图标加「图片取不到」，读屏名字是替代文字，不留破图', () => {
    const view = show('![周报截图](workspace:/b.png)');
    fireEvent.error(view.querySelector('img') as HTMLImageElement);
    expect(view.querySelector('img')).toBeNull();
    expect(screen.getByRole('img', { name: '周报截图（取不到）' }).textContent).toBe('图片取不到');
  });

  it('链接只许 http、https 与 mailto，外链在新标签页打开', () => {
    show('[a](https://a.example) [b](mailto:x@a.example) [c](javascript:alert(1)) [d](file:///etc/passwd)');
    expect(screen.getByRole('link', { name: 'a' }).getAttribute('target')).toBe('_blank');
    expect(screen.getByRole('link', { name: 'b' }).getAttribute('href')).toBe('mailto:x@a.example');
    expect(screen.queryByRole('link', { name: 'c' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'd' })).toBeNull();
    expect(screen.getByText('c')).toBeTruthy();
  });

  it('原始 HTML 不渲染', () => {
    const view = show('<img src=x onerror="alert(1)"> <b>粗</b>');
    expect(view.querySelector('img')).toBeNull();
    expect(view.querySelector('b')).toBeNull();
    expect(view.textContent).toContain('<b>粗</b>');
  });

  it('会话服务写进她话里的引用与 @：画成一段引用，群友的昵称与原话照字面显示，记号、标签、链接与公式都不起作用', () => {
    const hostile = [
      '**粗** _斜_ ~~删~~ `码` $x^2$ $$y$$ \\(a\\) \\[b\\]',
      '[点我](https://a.example) ![图](/api/media?uri=x) [^1] <https://a.example>',
      '<b>粗</b> <img src=x onerror="alert(1)"> &amp; &lt;',
      '看https://a.example/x_y?z=1&w=2 www.a.example c@a.example',
      '`https://a.example/a`b**c** `d@a.example`',
      '(圆括号) [图片] 约~5 | a | b',
    ];
    for (const text of hostile) {
      const quoted = { role: 'user', content: text, timestamp: 1, metadata: { nickname: `${text}\n\n# 标题` } };
      const drawn = drawMarks(`**她**写的<reply id='1'/>看<at id='1'>${text.replaceAll('<', '')}</at>`, () => quoted);
      const view = show(toSource(drawn));
      const [before, quote, after] = view.querySelector('.markdown')?.children ?? [];
      expect(before.innerHTML).toBe('<strong>她</strong>写的');
      expect(quote.tagName).toBe('BLOCKQUOTE');
      const tags = [quote, after].flatMap(block => [...block.querySelectorAll('*')].map(each => each.tagName));
      expect(
        tags.filter(tag => tag !== 'P' && tag !== 'CODE'),
        text,
      ).toEqual([]);
      const name = `${text} # 标题`;
      const said = text.length > 60 ? `${text.slice(0, 60)}…` : text;
      expect(quote.textContent?.trim()).toBe(`引用 ${name}：${said}`);
      expect(after.textContent).toBe(`看@${text.replaceAll('<', '')}`);
      cleanup();
    }
  });

  it('公式照常渲染，不信任输入：\\href 不变成链接', () => {
    const view = show('$$\nE = mc^2\n$$\n\n$\\href{https://a.example}{x}$');
    expect(view.querySelectorAll('.katex')).toHaveLength(2);
    expect(view.querySelector('a[href="https://a.example"]')).toBeNull();
  });

  it('单个 ~ 不是删除线，~~删除~~ 照常', () => {
    let view = show('大约 ~5 分钟，~ 约等于');
    expect(view.querySelector('del')).toBeNull();
    expect(view.textContent).toBe('大约 ~5 分钟，~ 约等于');
    cleanup();
    view = show('~~删除~~');
    expect(view.querySelector('del')?.textContent).toBe('删除');
  });

  it('美元金额不变形；$x^2$、\\(x\\) 与单行的 $$x$$ 是行内公式，跨行的 $$ 块是块公式；行内代码里的 $x$ 原样', () => {
    for (const text of ['$5 和 $10', '价格 $5,$10']) {
      const view = show(text);
      expect(view.querySelector('.katex'), text).toBeNull();
      expect(view.textContent).toBe(text);
      cleanup();
    }
    let view = show('设 $x^2$ 与 \\(y\\) 与 $$z$$');
    expect(view.querySelectorAll('.katex')).toHaveLength(3);
    expect(view.querySelector('.katex-display')).toBeNull();
    cleanup();
    view = show('$$\nE = mc^2\n$$');
    expect(view.querySelector('.katex-display')).not.toBeNull();
    cleanup();
    view = show('写成 `$x$`');
    expect(view.querySelector('.katex')).toBeNull();
    expect(view.querySelector('code')?.textContent).toBe('$x$');
  });

  it('代码块上方一条细的标题行写语言名，复制按钮也在这一行，不压住代码；没写语言、剪贴板也不可用时没有标题行', async () => {
    let view = show('```sh\nnpm test\n```\n\n```\n纯文本\n```');
    let heads = [...view.querySelectorAll('.markdown-code-head')];
    expect(heads.map(head => head.textContent)).toEqual(['sh']);
    expect(heads[0].nextElementSibling?.tagName).toBe('PRE');
    cleanup();

    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(async () => {}) } });
    view = show('```sh\nnpm test\n```\n\n```\n纯文本\n```');
    heads = [...view.querySelectorAll('.markdown-code-head')];
    expect(heads.map(head => [head.textContent, head.querySelectorAll('button').length])).toEqual([
      ['sh', 1],
      ['', 1],
    ]);
  });

  it('代码块按语法色高亮；剪贴板不可用时没有复制按钮，可用时有', async () => {
    const code = '```js\nconst a = 1;\n```';
    let view = show(code);
    expect(view.querySelector('.hljs-keyword')).not.toBeNull();
    expect(screen.queryByRole('button', { name: '复制代码' })).toBeNull();
    cleanup();

    const writeText = vi.fn(async () => {});
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    view = show(code);
    fireEvent.click(screen.getByRole('button', { name: '复制代码' }));
    expect(writeText).toHaveBeenCalledWith('const a = 1;\n');
    expect(await screen.findByRole('button', { name: '已复制' })).toBeTruthy();
  });

  it('Mermaid 用严格安全级别，颜色取自主题令牌，画好的当图片显示；渲染失败时显示原文与原因', async () => {
    show('```mermaid\ngraph TD; A-->B\n```');
    expect(await screen.findByRole('img', { name: 'graph TD; A-->B' })).toBeTruthy();
    const [, config] = mermaid.render.mock.calls.at(-1) as [string, Record<string, unknown>];
    const dompurifyConfig = { FORBID_TAGS: ['style', 'img'] };
    expect(config).toMatchObject({
      securityLevel: 'strict',
      dompurifyConfig,
      secure: ['dompurifyConfig', 'theme', 'themeVariables', 'themeCSS'],
      theme: 'base',
    });
    expect(config.themeVariables).toBeTypeOf('object');
    cleanup();

    mermaid.parse.mockRejectedValueOnce(new Error('语法不对'));
    show('```mermaid\ngraph ???\n```');
    expect(await screen.findByText(/语法不对/)).toBeTruthy();
    expect(screen.getByText('graph ???')).toBeTruthy();
  });

  it('英文界面：Mermaid 渲染失败的说明按英文写，原因照原样', async () => {
    setLanguage({ chain: ['en'], timeZone: 'UTC', packs: new Map() });
    onTestFinished(() => setLanguage({ chain: [], timeZone: 'UTC', packs: new Map() }));
    mermaid.parse.mockRejectedValueOnce(new Error('bad syntax'));
    show('```mermaid\ngraph ???\n```');
    expect(await screen.findByText('The diagram couldn’t be drawn: bad syntax')).toBeTruthy();
  });

  it('plain 只认段落与列表（含嵌套列表、空行分段与裸换行），其余写法按原文显示', () => {
    let view = show('第一段\n第二行\n\n第二段\n\n- 一\n  - 甲\n\n1. 一', true);
    expect([...view.querySelectorAll('.markdown > *')].map(node => node.tagName)).toEqual(['P', 'P', 'UL', 'OL']);
    expect(view.querySelector('p')?.innerHTML).toBe('第一段<br>\n第二行');
    expect(view.querySelector('ul > li > ul > li')?.textContent).toBe('甲');
    cleanup();
    for (const text of [
      '[链接](https://a.example) ![图](https://a.example/p.png)',
      '[a]: https://a.example',
      '<https://a.example> https://a.example',
      '**强调** _斜体_ ~~删除~~ `代码`',
      '\\*转义\\* &amp; $$x$$',
      '$x$ \\(y\\)',
      '行尾\\\n下一行',
      '<b>粗</b>',
      '<div>块</div>',
      '# 标题',
      '标题\n===',
      '| a | b |\n| - | - |',
      '> 引用',
      '```\n代码块\n```',
      '---',
    ]) {
      view = show(text, true);
      expect(view.querySelector('.markdown :not(p):not(br)'), text).toBeNull();
      expect(view.textContent, text).toBe(text);
      cleanup();
    }
    view = show('    缩进的一行', true);
    expect(view.querySelector('pre, code')).toBeNull();
  });

  it('渲染出错的一段照原文显示，别的照常；来了新的文字再试', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const two = (text: string) => (
      <>
        <Markdown text={text} streaming />
        <Markdown text="**别的**" />
      </>
    );
    // 嵌套几千层的引用，渲染器的递归用光调用栈
    const deep = `甲\n${'> '.repeat(5000)}`;
    const { container, rerender } = render(two(deep));
    const shown = () => [...container.querySelectorAll('.markdown')].map(each => each.innerHTML);
    const source = `<p class="markdown-source">${deep.replaceAll('>', '&gt;')}</p>`;
    expect(shown()).toEqual([source, '<p><strong>别的</strong></p>']);
    rerender(two('**好了**'));
    expect(shown()[0]).toBe('<p><strong>好了</strong></p>');
    rerender(two(deep));
    expect(shown()[0]).toBe(source);
  });

  /** 一格的写法与它占的列数：行内代码里没转义的竖线照样分格 */
  const CELLS: Array<readonly [string, number]> = [
    ...['名称', '`k`', '`a \\| b`', 'a \\| b', '\\|', 'x \\\\', '**粗**'].map(text => [text, 1] as const),
    ['`a|b`', 2],
    ['`\\(a|b\\)`', 2],
    ['\\\\(a|b\\\\)', 2],
    ['\\\\(a|b\\)', 2],
  ];
  /** 四种写法的公式：\( \) 与 \[ \] 里的竖线不分格，单美元与 $$ 里没转义的照样分格 */
  const FORMULAS: Array<readonly [string, number]> = [
    ...['\\(P(A|B)\\)', '\\(|x|\\)', '\\(\\|x\\|\\)', '\\(x\\)', '\\[a|b\\]', '$x^2$', '$\\|x\\|$', '$$x_1$$'].map(
      text => [text, 1] as const,
    ),
    ['$P(A|B)$', 2],
    ['$$|x|$$', 3],
  ];

  it.each([
    ['行内代码与转义的竖线', CELLS],
    ['另混着四种写法的公式', [...CELLS, ...FORMULAS]],
  ])('随机的合法表格（合不合法由渲染器判）：对齐与表后面的代码块都不变，每一行照样显示成表头那么多格。%s', (_name, cells) => {
    // 固定种子（mulberry32）：每次生成同一批
    let seed = 20261222;
    const below = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const pick = <T,>(items: readonly T[]) => items[below(items.length)];
    const times = <T,>(n: number, make: () => T) => Array.from({ length: n }, make);
    /** 分隔行的格，也在表身里当占位；首尾不带竖线的表不用单个的 -，行首的「- 」是列表 */
    const dashes = ['---', ':-:', '--:', '-'];
    const table = () => {
      const header = times(1 + below(4), () => pick(cells));
      const cols = header.reduce((sum, [, width]) => sum + width, 0);
      const bare = header.length > 1 && below(3) === 0;
      const line = (texts: readonly string[]) => (bare ? texts.join(' | ') : `| ${texts.join(' | ')} |`);
      const body = times(below(5), () =>
        line(
          bare || below(2)
            ? times(1 + below(cols + 1), () => pick(cells)[0])
            : times(1 + below(cols), () => pick(dashes)),
        ),
      ).filter(row => row.includes('|'));
      const separator = times(cols, () => pick(bare ? dashes.slice(0, 3) : dashes));
      const aligns = separator.map(mark => ({ ':-:': 'center', '--:': 'right' })[mark] ?? '');
      return { cols, aligns, lines: [line(header.map(([text]) => text)), line(separator), ...body] };
    };
    /** 表格后面紧跟着的：什么也没有、分隔线、标题、围栏里列数不对的表格 */
    const after = [
      [],
      ['---'],
      ['## 标题'],
      ['````md', '```', '| a | b |', '|---|', '````'],
      ['~~~', '| a |', '|---|---|', '~~~'],
    ];
    for (let n = 0; n < 300; n++) {
      const { cols, aligns, lines } = table();
      const listed = below(4) === 0 ? lines.map((line, i) => (i ? `  ${line}` : `- ${line}`)) : lines;
      const rest = pick(after);
      const text = [...listed, ...rest].join('\n');
      const view = render(<Markdown text={text} />);
      const rows = [...(view.container.querySelector('table')?.querySelectorAll('tr') ?? [])];
      expect(
        rows.map(row => row.childElementCount),
        text,
      ).toEqual(Array(listed.length - 1).fill(cols));
      expect(
        [...rows[0].children].map(cell => (cell as HTMLElement).style.textAlign),
        text,
      ).toEqual(aligns);
      if (rest.length > 1) expect(view.container.querySelector('pre code')?.textContent).toContain(rest.at(-2));
      view.unmount();
    }
  });

  const looks = (el: Element) => el.innerHTML;

  it('随机的表格：每一格显示的与这一格单独显示的一样，分隔行多打、少打一根也照样。美元符号不隔着格子、隔着行配对', () => {
    const { int, chance, pick } = stream(20261222);
    const texts = [
      ...['名称', '**粗**', '`k`', '`$a`', '`$a$`', '\\|', 'x \\\\', '[$y$](https://a.example/?$b=1)', '一个 $ 符号'],
      ...['进价($)', '输入($/1M)', '5$/月', '$5', '$5 和 $10', '$$', '$$$', '人均 $$ 起', '\\$x', 'US$', '$/个'],
      ...[
        '$x^2$',
        '$\\|x\\|$',
        '$$x_1$$',
        '\\(x\\)',
        '\\(P(A|B)\\)',
        '\\(|x|\\)',
        '\\[a|b\\]',
        '\\(\\|x\\|\\)',
        '\\(a\\\\|b\\)',
        '$a$ 与 $b$',
      ],
    ];
    const alone = new Map(
      texts.map(text => {
        // 前面垫一个字：单独一行的 $$ 是公式块的开头
        const view = render(<Markdown text={`字${text}`} />);
        const html = looks(view.container.querySelector('p') as Element).slice(1);
        view.unmount();
        return [text, html] as const;
      }),
    );
    for (let n = 0; n < 300; n++) {
      const cols = 2 + int(3);
      const rows = Array.from({ length: 2 + int(4) }, () => Array.from({ length: cols }, () => pick(texts)));
      const row = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
      const separator = row(Array(cols + pick([0, 0, -1, 1])).fill('---'));
      const lines = [row(rows[0]), separator, ...rows.slice(1).map(row)];
      const [first, rest] = pick([
        ['', ''],
        ['- ', '  '],
        ['1. ', '   '],
        ['> ', '> '],
        ['> - ', '>   '],
      ]);
      const text = [
        ...(chance(0.5) ? ['前面一段 $a$，单价 $$ 起', ''] : []),
        ...lines.map((line, i) => (i ? rest : first) + line),
        ...(chance(0.5) ? ['', '后面一段 $$ 起，$b$'] : []),
      ].join('\n');
      const view = render(<Markdown text={text} />);
      const shown = [...(view.container.querySelector('table')?.querySelectorAll('tr') ?? [])].map(tr =>
        [...tr.children].map(looks),
      );
      expect(shown, text).toEqual(rows.map(cells => cells.map(cell => alone.get(cell))));
      view.unmount();
    }
  });

  it.each([
    ['增广矩阵', '\\[\\left[\\begin{array}{cc|c} 1 & 2 & 3 \\\\ 4 & 5 & 6 \\end{array}\\right]\\]'],
    ['真值表', '\\[\n\\begin{array}{|c|c|}\n\\hline\nP & Q \\\\\n\\hline\n\\end{array}\n\\]'],
    ['文字里的竖线', '\\(\\text{a|b}\\)'],
  ])('表格之外的公式里有竖线的照原样排：%s', (_name, text) => {
    const view = show(text);
    expect(view.querySelector('.katex-error')).toBeNull();
    expect(view.querySelector('.katex-html')?.textContent).not.toContain('vert');
  });

  it('正在输出时 Mermaid 只显示源码、不解析：半截的图不闪错误；输出完才画', async () => {
    mermaid.parse.mockClear();
    mermaid.parse.mockRejectedValue(new Error('半截的图'));
    const { rerender } = render(<Markdown text={'```mermaid\ngraph TD; A-->'} streaming />);
    rerender(<Markdown text={'```mermaid\ngraph TD; A-->B\n```'} streaming />);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mermaid.parse).not.toHaveBeenCalled();
    expect(screen.queryByText(/图没能画出来/)).toBeNull();
    expect(screen.getByText('graph TD; A-->B')).toBeTruthy();

    mermaid.parse.mockResolvedValue({ config: {} });
    rerender(<Markdown text={'```mermaid\ngraph TD; A-->B\n```'} />);
    expect(await screen.findByRole('img', { name: 'graph TD; A-->B' })).toBeTruthy();
  });

  const fenced = (chart: string) => `\`\`\`mermaid\n${chart}\n\`\`\``;
  it('几张图一张画完才画下一张', async () => {
    const drawing = deferred<string>();
    mermaid.parse.mockClear();
    mermaid.render.mockReturnValueOnce(drawing.promise);
    show(`${fenced('graph TD; A-->B')}\n\n${fenced('graph TD; C-->D')}`);
    await vi.waitFor(() => expect(mermaid.parse).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mermaid.parse).toHaveBeenCalledTimes(1);
    drawing.resolve('<svg></svg>');
    expect(await screen.findByRole('img', { name: 'graph TD; C-->D' })).toBeTruthy();
  });

  describe('把页面卡死过的图不再画', () => {
    const CHART = 'graph TD; A-->B';
    const STUCK = '图没能画出来：上次画到一半页面没有响应或关掉了，没有再画';
    afterEach(() => {
      vi.useRealTimers();
      localStorage.clear();
    });

    /** 另一个页面正画着这张图，交回它在等的那一步 */
    async function drawElsewhere() {
      const drawing = deferred<{ config: object }>();
      mermaid.parse.mockClear();
      mermaid.parse.mockReturnValueOnce(drawing.promise);
      vi.resetModules();
      const { Markdown: Elsewhere } = await import('../../packages/plugin-webui-client/src/markdown/Markdown.js');
      render(<Elsewhere text={fenced(CHART)} />);
      await vi.waitFor(() => expect(mermaid.parse).toHaveBeenCalled());
      return drawing;
    }
    /** 过 seconds 秒，在这个页面里打开 */
    function open(seconds: number, text = fenced(CHART)) {
      cleanup();
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + seconds * 1000 });
      return show(text);
    }

    it('显示源码与原因，点「重试」才画，画完了就不再拦；别的图照画，也不影响这一条', async () => {
      await drawElsewhere();
      const view = open(10, `${fenced(CHART)}\n\n${fenced('graph TD; C-->D')}`);
      expect(await screen.findByRole('img', { name: 'graph TD; C-->D' })).toBeTruthy();
      expect(view.querySelector('.markdown-mermaid-error')?.firstChild?.textContent).toBe(STUCK);
      expect(screen.getByText(CHART)).toBeTruthy();
      open(10);
      fireEvent.click(await screen.findByRole('button', { name: '重试' }));
      expect(screen.queryByText(/没有再画/)).toBeNull();
      expect(await screen.findByRole('img', { name: CHART })).toBeTruthy();
      open(10);
      expect(await screen.findByRole('img', { name: CHART })).toBeTruthy();
    });

    it('刚开画的不算，可能是别的标签页正在画', async () => {
      await drawElsewhere();
      open(1);
      expect(await screen.findByRole('img', { name: CHART })).toBeTruthy();
    });

    it.each(['切到别的会话再切回来', '换主题'])('这个标签页自己还在画的不算：图的代码取得慢，这期间%s', async how => {
      const drawing = deferred<{ config: object }>();
      mermaid.parse.mockClear();
      mermaid.parse.mockReturnValueOnce(drawing.promise);
      show(fenced(CHART));
      await vi.waitFor(() => expect(mermaid.parse).toHaveBeenCalled());
      if (how === '换主题') {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10_000 });
        onTestFinished(() => document.documentElement.removeAttribute('data-theme'));
        document.documentElement.setAttribute('data-theme', 'brand-dark');
      } else open(10);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(screen.queryByText(/没有再画/)).toBeNull();
      drawing.resolve({ config: {} });
      expect(await screen.findByRole('img', { name: CHART })).toBeTruthy();
    });

    it.each(['画好了', '画坏了'])('画到头的下次照画：%s', async how => {
      const drawing = await drawElsewhere();
      if (how === '画好了') {
        drawing.resolve({ config: {} });
        await screen.findByRole('img');
      } else {
        drawing.reject(new Error('语法不对'));
        await screen.findByText(/语法不对/);
        expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
      }
      open(10);
      expect(await screen.findByRole('img', { name: CHART })).toBeTruthy();
    });
  });

  it.each(['画好了', '画坏了'])('画到一半又接着输出：旧的%s也不换上', async how => {
    const drawing = deferred<string>();
    mermaid.render.mockClear();
    mermaid.render.mockReturnValueOnce(drawing.promise);
    const { rerender } = render(<Markdown text={'```mermaid\ngraph TD; A-->B\n```'} />);
    await vi.waitFor(() => expect(mermaid.render).toHaveBeenCalled());
    rerender(<Markdown text={'```mermaid\ngraph TD; A-->B-->'} streaming />);
    if (how === '画好了') drawing.resolve('<svg></svg>');
    else drawing.reject(new Error('旧的'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByText(/图没能画出来/)).toBeNull();
  });
});

/** 显示出来的各张表格：一行一条，各格用 / 隔开 */
const tables = (view: Element) =>
  [...view.querySelectorAll('table')].map(table =>
    [...table.rows].map(row => [...row.cells].map(cell => cell.textContent).join(' / ')),
  );

describe('分隔行的列数与表头对不上', () => {
  it.each<[string, string, string[][]]>([
    ['多打的', '| A | B |\n|---|---|---|\n| 1 | 2 |', [['A / B', '1 / 2']]],
    ['少打的', '| A | B | C |\n|---|---|\n| 1 | 2 | 3 |', [['A / B / C', '1 / 2 / 3']]],
    ['多打的，后面紧跟着 ---', '| A | B |\n|---|---|---|\n| 1 | 2 |\n---\n后文', [['A / B', '1 / 2']]],
    ['少打的，后面紧跟着 ---', '| A | B |\n|---|\n---\n后文', [['A / B']]],
    ['首尾没有竖线的', 'A | B\n:-- | :-- | :--\n1 | 2', [['A / B', '1 / 2']]],
    ['紧跟在一段文字后面的', '说明：\n| A | B |\n|---|\n| 1 | 2 |', [['A / B', '1 / 2']]],
    [
      '两张各修各的',
      '| A | B |\n|---|\n| 1 | 2 |\n\n一段\n\n| X | Y |\n|---|---|---|\n| 3 | 4 |',
      [
        ['A / B', '1 / 2'],
        ['X / Y', '3 / 4'],
      ],
    ],
    ['紧跟在标题后面的第二张', '| a |\n|---|\n## 二\n| a | b |\n|---|', [['a'], ['a / b']]],
    ['紧跟在带竖线的列表项后面的第二张', '- | a | b |\n  |---|---|\n- | c | d |\n  |---|', [['a / b'], ['c / d']]],
    ['引用里的', '> | a | b |\n> |---|\n> | 1 | 2 |', [['a / b', '1 / 2']]],
    ['引用里、紧跟在一段文字后面的', '> 说明\n> | a | b |\n> |---|\n> | 1 | 2 |', [['a / b', '1 / 2']]],
    ['表头的行内代码里有没转义的竖线', '| `a|b` | c |\n|---|\n| 1 | 2 | 3 |', [['`a / b` / c', '1 / 2 / 3']]],
    ['表头带转义的竖线', '| a \\| b | c |\n|---|', [['a | b / c']]],
    ['表头的格子末尾是两个反斜杠', '| A\\\\| B |\n|---|\n| 1 | 2 |', [['A\\ / B', '1 / 2']]],
    ['行末有空格、制表符的', '| A | B |  \n|---|\t\n| 1 | 2 |  ', [['A / B', '1 / 2']]],
    ['中间少写了横线的', '| A | B | C |\n|---||---|\n| 1 | 2 | 3 |', [['A / B / C', '1 / 2 / 3']]],
    [
      '表身有一行没有竖线，后面紧跟着 ---',
      '| A | B |\n|---|\n| 1 | 2 |\n合计\n---\n后文',
      [['A / B', '1 / 2', '合计 / ']],
    ],
    [
      '表身有一行放不进分隔行',
      '| 名称 | 进价($) | 售价($) |\n|---|---|\n| 甲 | 1 |\n| 乙 | 1 | 2 |',
      [['名称 / 进价($) / 售价($)', '甲 / 1 / ', '乙 / 1 / 2']],
    ],
    [
      '放不进分隔行的一行后面还有放得进的',
      '| A | B | C |\n|---|---|\n| 1 | 2 | 3 |\n| 4 | 5 |',
      [['A / B / C', '1 / 2 / 3', '4 / 5 / ']],
    ],
    [
      '表身每一行也多打一根竖线：多出来的是空格子',
      '| A | B |\n|---|---||\n| 1 | 2 ||\n| 3 | 4 |  |',
      [['A / B', '1 / 2', '3 / 4']],
    ],
    ['换行是 CRLF 的', '| A | B |\r\n|---|\r\n| 1 | 2 |', [['A / B', '1 / 2']]],
    [
      '后面不空行接着列数不同的另一张',
      '| A | B |\n|---|---|---|\n| 1 | 2 |\n| X | Y | Z |\n|---|---|---|\n| 3 | 4 | 5 |',
      [
        ['A / B', '1 / 2'],
        ['X / Y / Z', '3 / 4 / 5'],
      ],
    ],
    [
      '后面不空行接着列数不同的另一张，分隔行一格只写一根横线与冒号',
      '| A | B |\n|---|\n| 1 | 2 |\n| X | Y | Z |\n|:-|:-|:-|\n| 3 | 4 | 5 |',
      [
        ['A / B', '1 / 2'],
        ['X / Y / Z', '3 / 4 / 5'],
      ],
    ],
    [
      '后面不空行接着列数不同的另一张，只写到它的分隔行',
      '| A | B |\n|---|---|---|\n| 1 | 2 |\n| X | Y | Z |\n|---|---|---|',
      [['A / B', '1 / 2'], ['X / Y / Z']],
    ],
    [
      '后面不空行接着的另一张，前面有一行也这么宽，两条分隔行格数不同',
      '| A | B | C |\n|---|---|---|---|\n| 1 | 2 |\n| X | Y |\n|---|---|\n| 3 | 4 |',
      [
        ['A / B / C', '1 / 2 / '],
        ['X / Y', '3 / 4'],
      ],
    ],
    [
      '后面不空行接着列数相同的，与渲染器一样并成一张',
      '| A | B |\n|---|\n| X | Y |\n|---|---|\n| 3 | 4 |',
      [['A / B', 'X / Y', '--- / ---', '3 / 4']],
    ],
    [
      '后面不空行接着列数相同的，表身的宽度连它一起看',
      '| A | B | C |\n|---|---|\n| 1 | 2 |\n| X | Y | Z |\n|---|---|---|',
      [['A / B / C', '1 / 2 / ', 'X / Y / Z', '--- / --- / ---']],
    ],
    [
      '引用里，后面不空行接着列数不同的另一张',
      '> | A | B |\n> |---|\n> | X |\n> |---|\n> | 3 |',
      [['A / B'], ['X', '3']],
    ],
    [
      '表身有一行用横线占位的，不当成另一张',
      '| A | B |\n|---|---|---|\n| 1 | 2 |\n| - | - |\n| 3 | 4 |',
      [['A / B', '1 / 2', '- / -', '3 / 4']],
    ],
    [
      '表身有一行少写一格、下一行用横线占位的，不当成另一张',
      '| 名称 | 价格 | 备注 |\n|---|---|\n| 甲 | 100 |\n| - | - |\n| 乙 | 200 |\n| 丙 | 300 | 缺货 |',
      [['名称 / 价格 / 备注', '甲 / 100 / ', '- / - / ', '乙 / 200 / ', '丙 / 300 / 缺货']],
    ],
    [
      '表身里的一行与它下面的横线自成一张的话，那张是修错了的：它在表身里，不看',
      '| A | B | C |\n|---|---|\n| 1 | 2 | 3 |\n| 合计 |\n|---|---|\n| 4 | 5 |',
      [['A / B / C', '1 / 2 / 3', '合计 /  / ', '--- / --- / ', '4 / 5 / ']],
    ],
    [
      '同上，它下面的横线缩进过',
      '| A | B | C |\n|---|---|\n| 1 | 2 | 3 |\n| 合计 |\n  |---|---|',
      [['A / B / C', '1 / 2 / 3', '合计 /  / ', '--- / --- / ']],
    ],
    [
      '后面紧跟着 ---，再后面有更宽的',
      '| A | B |\n|---|---|---|\n| 1 | 2 |\n---\n| X | Y | Z |\n|---|---|---|---|\n| 3 | 4 | 5 |',
      [
        ['A / B', '1 / 2'],
        ['X / Y / Z', '3 / 4 / 5'],
      ],
    ],
    ['后面紧跟着 ***，再后面有更宽的', '| A | B |\n|---|\n| 1 | 2 |\n***\n1 | 2 | 3', [['A / B', '1 / 2']]],
    ['后面紧跟着空的列表项，再后面有更宽的', '| A | B |\n|---|\n| 1 | 2 |\n-\n1 | 2 | 3', [['A / B', '1 / 2']]],
    ['后面紧跟着脚注', '| A[^1] | B |\n|---|\n| 1 | 2 |\n[^1]: 见 P(X|Y) 与 P(Y|X)', [['A1 / B', '1 / 2']]],
    [
      '表身的行内代码里有公式的写法与没转义的竖线',
      '| A | B | C |\n|---|---|\n| 1 | `\\[a|b \\tag{1}\\]` |',
      [['A / B / C', '1 / `[a / b \\tag{1}]`']],
    ],
    [
      '前一张不修的后面不空行接着的',
      '| a | b |\n|---|---|---|\n| 1 | 2 | 3 |\n| c | d | e |\n|---|---|\n| 4 | 5 | 6 |',
      [['c / d / e', '4 / 5 / 6']],
    ],
    [
      '前一张不修的后面不空行接着的，再后面又是另一张',
      '| a | b |\n|---|---|---|\n| 1 | 2 | 3 |\n| c | d | e |\n|---|---|\n| f | g |\n|---|---|\n| 1 | 2 |',
      [['c / d / e'], ['f / g', '1 / 2']],
    ],
    ['表头每一格都是横线的', '| - | - |\n|---|\n| 1 | 2 |', [['- / -', '1 / 2']]],
    [
      '表身里又写一遍多打的分隔行：里面没有内容，不算表身比表头宽',
      '| 名称 | 价格 |\n|---|---|---|\n| 甲 | 1 |\n|---|---|---|\n| 合计 | 1 |',
      [['名称 / 价格', '甲 / 1', '--- / ---', '合计 / 1']],
    ],
    [
      '同上，分隔行每格只写一根横线',
      '| 名称 | 价格 |\n|-|-|-|\n| 甲 | 1 |\n|-|-|-|\n| 合计 | 1 |',
      [['名称 / 价格', '甲 / 1', '- / -', '合计 / 1']],
    ],
    [
      '同上，隔开的一行每格只写一根横线',
      '| 名称 | 价格 |\n|---|---|---|\n| 甲 | 1 |\n| - | - | - |\n| 合计 | 1 |',
      [['名称 / 价格', '甲 / 1', '- / -', '合计 / 1']],
    ],
    [
      '少打的，前几行写得短，表身里又写了一遍分隔行',
      '| A | B | C |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n|---|---|\n| 5 | 6 | 7 |',
      [['A / B / C', '1 / 2 / ', '3 / 4 / ', '--- / --- / ', '5 / 6 / 7']],
    ],
    ['前面多缩进了几格的', '  | A | B |\n  |---|\n| 1 | 2 |', [['A / B', '1 / 2']]],
  ])('照表头修：%s', (_name, text, shown) => {
    expect(tables(show(text))).toEqual(shown);
  });

  it.each([
    ['到了列表外面', '- | A | B |\n  |---|\n1 | 2 | 3'],
    ['到了引用外面', '> | A | B |\n> |---|\n1 | 2 | 3'],
    ['进了引用', '| A | B |\n|---|\n> 1 | 2 | 3'],
    ['列表', '| A | B |\n|---|\n- 1 | 2 | 3'],
    ['标题', '| A | B |\n|---|\n# 1 | 2 | 3'],
    ['代码块', '| A | B |\n|---|\n```\n1 | 2 | 3\n```'],
    ['原始 HTML', '| A | B |\n|---|\n<div>1 | 2 | 3</div>'],
    ['块公式', '| A | B |\n|---|\n\\[\nx\n\\]\n1 | 2 | 3'],
  ])('紧跟在表格后面的另一块不算表身，它再宽也照修：%s', (_name, text) => {
    expect(tables(show(text))).toEqual([['A / B']]);
  });

  it('随机的几行，表头、分隔行与表身宽窄不一：都读得完', () => {
    const { int, pick } = stream(20261223);
    const lines = ['|---|', '|---|---|', '  |---|---|', '|---|---|---|', '| 甲 |', '| 乙 | 丙 |', '丁 | 戊 | 己', '庚'];
    for (let n = 0; n < 1500; n++) {
      const text = Array.from({ length: 2 + int(6) }, () => pick(lines)).join('\n');
      expect(show(text).querySelector('.markdown-source'), text).toBeNull();
      cleanup();
    }
  });

  it('修好的这一张与紧接着的另一张在同一个引用里；列表照样是紧的', () => {
    const quoted = show('> | A | B |\n> |---|\n> | X |\n> |---|\n> | 3 |');
    expect(quoted.querySelectorAll('blockquote')).toHaveLength(1);
    cleanup();
    expect(show('- | A | B |\n  |---|\n- 甲\n\n| X |\n|---|').querySelectorAll('li p')).toHaveLength(0);
  });

  it.each([
    ['左上角是全角空格', '\u3000| 甲 | 乙\n---|---|---\n价格 | 1 | 2'],
    ['末一格是不换行空格', '甲 | 乙 | \u00a0\n---|---|---\n1 | 2 | 3'],
  ])('首尾没有竖线、本来就对的不动：%s', (_name, text) => {
    const view = show(text);
    expect([view.querySelectorAll('th').length, view.querySelectorAll('td').length]).toEqual([3, 3]);
  });

  it('表格里连着 21 个以上英文、数字与符号的单元格标成长串，表头也认；到不了的（英文词、金额、时刻、短路径）与中文不标，对齐照留', () => {
    const view = show(
      '| `src/abcd/efgh/ijk.tsx` | 说明说明说明说明说明说明说明说明说明说明说明 |\n|--:|---|\n| `src/abcd/efgh/ijkl.ts` | internationalization |\n| `src/abcd/efgh/ijk.ts` | 见 `src/abcd/efgh/ijkl.ts` |\n| 2026-12-24T09:30:00Z | Authentication, 1,234,567.89 |',
    );
    const cells = [...view.querySelectorAll<HTMLElement>('th, td')];
    expect(cells.map(cell => 'long' in cell.dataset)).toEqual([true, false, true, false, false, true, false, false]);
    expect(cells[2].style.textAlign).toBe('right');
  });

  it('公式只按画出来的字数算：短公式的单元格不标成长串', () => {
    const cells = [
      ...show('| $x^2+y^2=z^2$ | 1,234.56 时 $v^2=u^2+2as$ |\n|---|---|').querySelectorAll<HTMLElement>('th'),
    ];
    expect(cells.map(cell => 'long' in cell.dataset)).toEqual([false, false]);
  });

  it('多于 12 个字的单元格标出来，留够宽度；短的与长串一样按字数', () => {
    const cells = [
      ...show(
        `| ${'说'.repeat(12)} | ${'说'.repeat(13)} | \`src/shell/Shell.tsx\` | ${'a'.repeat(30)} |\n|---|---|---|---|`,
      ).querySelectorAll<HTMLElement>('th'),
    ];
    expect(cells.map(cell => 'wide' in cell.dataset)).toEqual([false, true, true, true]);
  });

  it('对齐照留', () => {
    const cells = [...show('| A | B |\n|:-:|--:|:--|').querySelectorAll('th')];
    expect(cells.map(cell => cell.style.textAlign)).toEqual(['center', 'right']);
  });

  it('表头的公式里有竖线：不数成列线', () => {
    for (const separator of ['|---|---|', '|---|---|---|']) {
      const view = show(`| \\(P(A|B)\\) | 说明 |\n${separator}\n| 1 | 2 |`);
      expect(view.querySelectorAll('th')).toHaveLength(2);
      expect(view.querySelector('th .katex-html')?.textContent).toBe('P(A∣B)');
      cleanup();
    }
  });

  it.each([
    ['表头某一格里的竖线没转义，表身每一行都放得进分隔行', '| 是|否 | c |\n|---|---|\n| 1 | 2 |\n| 3 |'],
    ['表头漏了一格，表身照分隔行的列数写', '| 名称 |\n|---|---|\n| 甲 | 100 |'],
    ['分隔行多打一根竖线，表身比表头宽', '| 名称 | 价格 |\n|---|---||\n| 甲 | 100 | 好 |'],
    ['分隔行少打一列，表身比表头宽', '| 名称 | 价格 |\n|---|\n| 甲 | 100 | 缺货 |'],
    ['表身比表头宽的几行在没有竖线的一行后面', '| 名称 | 价格 |\n|---|---|---|\n合计\n| 甲 | 100 | 缺货 |'],
    ['表身比表头宽，行首没有竖线、是小于号', '范围 | 等级\n---|---|---\n<10 | 低 | 绿灯\n10-20 | 中 | 黄灯'],
    ['表身比表头宽，格子里有冒号与两根横线', '| 名称 | 时间 |\n|---|---|---|\n| 甲 | 10:30 | 好--快 |'],
    ['上一行没有竖线', '普通一段\n|---|---|'],
    ['只有一根竖线的不是表头', '|\n|---|'],
    ['带竖线的标题与它的下划线', '安装 | 使用\n---\n正文'],
    ['下一行只有竖线、没有横线', '| 甲 | 乙 |\n| | |'],
    ['一段的开头就是分隔行的样子', '前文\n\n|---|---|\n下文'],
    ['表身第一行用横线占位，格数与分隔行一样', '| 名称 | 价格 |\n|---|---|---|\n| - | - | - |\n| 甲 | 1 | 好 |'],
    [
      '表身中间一行用横线占位，格数与上一行一样',
      '| 名称 | 价格 |\n|---|---|---|\n| 甲 | 1 | 好 |\n| - | - | - |\n| 乙 | 2 | 好 |',
    ],
    [
      '表身中间一行用横线占位，比上一行少一格',
      '| 名称 | 价格 |\n|---|---|---|\n| 甲 | 1 | 好 |\n| - | - |\n| 乙 | 2 | 好 |',
    ],
    [
      '表头漏了一格，表身里又写了一遍分隔行',
      '| 名称 | 价格 |\n|---|---|---|\n| 甲 | 1 | 好 |\n| 乙 | 2 | 中 |\n|---|---|---|\n| 合计 | 3 | 无 |',
    ],
    [
      '表头漏了一格，表身中间一行用 -- 占位',
      '| 名称 | 价格 |\n|---|---|---|\n| 甲 | 1 | 好 |\n| 乙 | 2 | 中 |\n| -- | -- | -- |\n| 丙 | 3 | 好 |',
    ],
    [
      '表头某一格里的竖线没转义，表身里又写了两遍分隔行',
      '| 是|否 | c |\n|---|---|\n| 1 | 2 |\n合计\n| 3 | 4 |\n|---|---|\n| 5 | 6 |\n|---|---|\n| 7 | 8 |',
    ],
  ])('不改，也不是表格：%s', (_name, text) => {
    const view = show(text);
    expect(view.querySelector('table')).toBeNull();
    expect(view.textContent?.replaceAll('\n', '')).toBe(text.replace('\n---\n', '').replaceAll('\n', ''));
  });

  it('在引用里、前面多缩进了几格的，照样看表身的宽度', () => {
    for (const text of [
      '> | 是|否 | c |\n> |---|---|\n> | 1 | 2 |',
      '- > | 名称 |\n  > |---|---|\n  > | 甲 | 100 |',
      '甲 | 乙\n---|---|---\n```a``` | 1 | 2',
      '-\t| 名称 | 价格 |\n\t|---|---|---|\n\t| 甲 | 100 | 绿灯 |',
      '1.\t| 是|否 | 说明 |\n\t|---|---|\n\t| 甲 | 乙 |',
      ' | 名称 |\n|---|---|\n| 甲 | 100 |',
      '> | 名称 | 价格 |\n> |---|---|---|\n> | - | - |\n> | 甲 | 1 | 好 |',
    ]) {
      expect(tables(show(text)), text).toEqual([]);
      cleanup();
    }
  });

  it('不改的分隔行不当成下一行的表头', () => {
    for (const text of ['| 是|否 | c |\n|:--|-|\n| --- |', '普通一段\n|---|---|\n|---|\n| 1 | 2 |']) {
      expect(tables(show(text)), text).toEqual([]);
      cleanup();
    }
  });

  it('分隔行缩进四格、或是上一个列表项的续行：不是表格，照原文显示', () => {
    for (const text of ['| a | b |\n    |---|\n| 1 | 2 |', '- 一项\n| a | \\(b|c\\) |\n|---|']) {
      const view = show(text);
      expect(tables(view), text).toEqual([]);
      expect(view.textContent, text).toContain('\n|---|');
      cleanup();
    }
  });

  it('不改的，正在输出时写完的几行照样算表身', () => {
    const rows = '| 是|否 | c |\n|---|---|\n| 1 | 2 |';
    expect(show(`${rows}\n\n后文`, false, true).querySelector('table')).toBeNull();
    expect(show(`${rows}\n`, false, true).querySelector('table')).toBeNull();
  });

  it('引用后面紧跟的两根横线不是分隔行', () => {
    expect(show('> a | b\n--').querySelector('p')?.textContent).toBe('a | b\n--');
  });

  it('不改的那几行照纯文字认公式', () => {
    const view = show('| $P(A|B)$ | 说明 |\n|---|---|\n| 1 | 2 |');
    expect([view.querySelectorAll('table').length, view.querySelectorAll('.katex').length]).toEqual([0, 1]);
  });
});

const T = '| a | b |\n|---|---|\n| 1 | 2 |';
const LISTED = '1. 说明\n   | a | b |\n   |---|---|\n   | 1 | 2 |';
/** 公式画出来的字（不含读屏用的那份源码） */
const drawn = (el: Element) => [...el.querySelectorAll('.katex-html')].map(node => node.textContent);

describe('表格后面紧跟着的另一块（没有空行）：渲染器在新块那里收住表格，那一块不受表格规则影响', () => {
  it.each([
    ['下一个列表项', `${LISTED}\n2. 条件概率 $P(A|B)$`],
    ['列表', `${T}\n- 条件概率 $P(A|B)$`],
    ['引用', `${T}\n> 注：条件概率 $P(A|B)$`],
    ['标题', `${T}\n### 条件概率 $P(A|B)$`],
  ])('单美元公式照样是公式：%s', (_name, text) => {
    const view = show(text);
    expect(view.querySelectorAll('table tr')).toHaveLength(2);
    expect(view.querySelectorAll('.katex')).toHaveLength(1);
  });

  it.each([
    ['下一个列表项', `${LISTED}\n2. 数行数：\`cat $DIR/$FILE | wc -l\``],
    ['引用', `${T}\n> 数行数：\`cat $DIR/$FILE | wc -l\``],
  ])('行内代码一字不改：%s', (_name, text) => {
    expect(show(text).querySelector('code')?.textContent).toBe('cat $DIR/$FILE | wc -l');
  });

  it.each([
    ['$$ … $$', ['$$', '$$']],
    ['\\[ … \\]', ['\\[', '\\]']],
  ])('跨行的块公式照样是块公式，后面的正文还在：%s', (_name, [open, close]) => {
    const view = show(
      `${T}\n${open}|x| = \\begin{cases}\nx, & x \\ge 0 \\\\\n-x, & x < 0\n\\end{cases}${close}\n\n后面的正文`,
    );
    expect(view.querySelector('.katex-error')).toBeNull();
    expect(view.querySelectorAll('.katex-display')).toHaveLength(1);
    expect([...view.querySelectorAll('p')].map(p => p.textContent)).toContain('后面的正文');
  });
});

describe('格子里的公式与它单独写出来时一样显示', () => {
  it.each([
    ['增广矩阵', '\\(\\left[\\begin{array}{cc|c} 1 & 2 & 3 \\\\ 0 & 1 & 2 \\end{array}\\right]\\)'],
    ['文字里的竖线', '\\(P(\\text{A|B})\\)'],
    ['文字里的绝对值', '\\(\\text{若 |x|<1}\\)'],
  ])('%s', (_name, text) => {
    const alone = show(`字${text}`);
    const want = [drawn(alone), alone.querySelectorAll('.katex-error').length];
    cleanup();
    const cell = show(`| 名 | 式 |\n|---|---|\n| 甲 | ${text} |`).querySelector('td:last-child') as Element;
    expect([drawn(cell), cell.querySelectorAll('.katex-error').length]).toEqual(want);
  });
});

describe('表身的一行格数比表头多：竖线在 $ 公式里的不分格，金额的 $ 不算公式', () => {
  /** 最后一行的各格，公式写成它的源码 */
  const lastRow = (text: string, streaming = false) => {
    const view = render(<Markdown text={text} streaming={streaming} />);
    const cells = [...view.container.querySelectorAll('tr:last-child > td')];
    const shown = cells.map(cell => cell.querySelector('annotation')?.textContent ?? cell.textContent);
    view.unmount();
    return shown;
  };

  it.each([
    ['一格里有', '| 名 | 值 |\n|---|---|\n| $P(A|B)$ | 2 |', ['P(A|B)', '2']],
    ['两格都有', '| 名 | 值 |\n|---|---|\n| $|x|$ | $|y|$ |', ['|x|', '|y|']],
    ['有中文，占满一格', '| 名 | 值 |\n|---|---|\n| $P(晴|云)$ | 2 |', ['P(晴|云)', '2']],
    ['前面有字，再前面一格是金额', '|名|价|值|\n|---|---|---|\n|甲|5$|概率$P(A|B)$|', ['甲', '5$', 'P(A|B)']],
    ['首尾没写竖线的表', '名 | 值\n---|---\n$|x|$ | 2', ['|x|', '2']],
    ['分隔行少一格的表', '| 名 | 值 |\n|---|\n| $|x|$ | 2 |', ['|x|', '2']],
    ['分隔行多一格的表', '| 名 | 值 |\n|---|---|---|\n| $|x|$ | 2 |', ['|x|', '2']],
    ['列表项里', '- | 名 | 值 |\n  |---|---|\n  | $|x|$ | 2 |', ['|x|', '2']],
    ['表头没写竖线', '名\n|---|\n| $|x|$ |', ['|x|']],
    ['还多写了一格', '| 名 | 值 |\n|---|---|\n| $|x|$ | 2 | 3 |', ['|x|', '2']],
    ['还少写了一格', '| 名 | 值 | 注 |\n|---|---|---|\n| $|x|$ | 2$ |', ['|x|', '2$', '']],
    ['数字开头的，旁边有金额', '| 名 | 价 | 值 |\n|---|---|---|\n| $2|x|$ | $5 | 20US$ |', ['2|x|', '$5', '20US$']],
    ['数字开头的，旁边另有公式', '|名|注|值|\n|---|---|---|\n|$2|x|$|甲|$\\alpha$|', ['2|x|', '甲', '\\alpha']],
    ['后面紧跟着字母的，旁边有金额', '|名|价|值|\n|---|---|---|\n|$|x|$cm|$5|$|y|$|', ['|x|', '$5', '|y|']],
    ['数字开头的，旁边金额的 $ 写在后面', '|名|值|\n|---|---|\n|$2|x|$|5$|', ['2|x|', '5$']],
    ['数字开头的，旁边的金额不到一元', '|名|值|\n|---|---|\n|$2|x|$|$.5|', ['2|x|', '$.5']],
    ['数字开头的，旁边有一个 $ 夹在字中间', '|名|值|\n|---|---|\n|$2|x|$|美$元|', ['2|x|', '美$元']],
    ['前后都是金额', '|名|价|值|\n|---|---|---|\n|$5|$|x|$|5$|', ['$5', '|x|', '5$']],
    ['前面两格都是金额', '|名|价|值|\n|---|---|---|\n|$5|$.5|$|x|$|', ['$5', '$.5', '|x|']],
    ['有中文、占满第一格的，首尾没写竖线', '名 | 值\n---|---\n$晴|云$ | 5$', ['晴|云', '5$']],
    ['有中文、占满一格的，旁边有金额', '|名|值|\n|---|---|\n|$晴|云$|5$|', ['晴|云', '5$']],
    ['有中文、占满一格的，旁边有一个 $ 写在字后面', '|名|值|\n|---|---|\n|$晴|云$|币$|', ['晴|云', '币$']],
    ['旁边有一个 $ 写在字前面', '|名|值|\n|---|---|\n|$a|b$|$币|', ['a|b', '$币']],
    ['前面有一个 $ 写在字后面', '|名|值|\n|---|---|\n|币$|$a|b$|', ['币$', 'a|b']],
    ['旁边两格都有一个 $ 写在字后面', '|名|价|值|\n|---|---|---|\n|$|x|$|币$|S$|', ['|x|', '币$', 'S$']],
    ['旁边有一个 $ 写在括号里', '|名|值|\n|---|---|\n|单价($)|$P(A|B)=0.5$|', ['单价($)', 'P(A|B)=0.5']],
    ['旁边有一个 $ 隔着空格写在后面', '|名|值|\n|---|---|\n|$P(A|B)$|$ 5|', ['P(A|B)', '$ 5']],
    ['旁边的行内代码里有 $，隔着一格金额', '|名|价|值|\n|---|---|---|\n|$|x|$|$5|`$`|', ['|x|', '$5', '$']],
    [
      '没有字母与数字，旁边还有一格',
      '|名|值|注|\n|---|---|---|\n|梯度的模|$||∇||$|非负|',
      ['梯度的模', '||∇||', '非负'],
    ],
    ['旁边的行内代码里有 $', '|名|值|\n|---|---|\n|$|x|$|`$`|', ['|x|', '$']],
  ])('是公式：%s', (_name, text, cells) => {
    expect(lastRow(text)).toEqual(cells);
  });

  it.each([
    ['格数与表头一样', '| 名 | 值 | 注 |\n|---|---|---|\n| $5|$x | 2 |', ['$5', '$x', '2']],
    ['前一格是金额，$ 写在前面', '|名|价|值|\n|---|---|---|\n|甲|$5|$P(A|B)$|', ['甲', '$5', 'P(A|B)']],
    ['同上，公式前面有字', '|名|价|值|\n|---|---|---|\n| 甲 | $5 | 概率$P(A|B)$ |', ['甲', '$5', 'P(A|B)']],
    ['同上，公式以命令开头', '|名|价|值|\n|---|---|---|\n|甲|$5|$\\alpha|x$|', ['甲', '$5', '\\alpha|x']],
    ['同上，绝对值', '|名|价|值|\n|---|---|---|\n|甲|$5|$|x|$|', ['甲', '$5', '|x|']],
    ['同上，括号', '|名|价|值|\n|---|---|---|\n|甲|$5|$(A|B)$|', ['甲', '$5', '(A|B)']],
    ['同上，绝对值前面有字', '|名|价|值|\n|---|---|---|\n| 甲 | $5 | 概率$|x|$ |', ['甲', '$5', '|x|']],
    ['同上，负的金额', '|名|价|值|\n|---|---|---|\n|$-5|$-5|$|x|$|', ['$-5', '$-5', '|x|']],
    ['公式后面紧跟着字母', '|名|值|\n|---|---|\n| $|x|$cm | 2 |', ['|x|', '2']],
    ['前一格是金额，公式后面紧跟着字母', '|名|价|值|\n|---|---|---|\n|甲|$5|$|x|$cm|', ['甲', '$5', '|x|']],
    ['公式后面紧跟着命令', '|名|值|\n|---|---|\n| $P(A|B)$\\, m | 2 |', ['P(A|B)', '2']],
    ['公式以数字开头', '|名|值|\n|---|---|\n| $2|x|$ | 1 |', ['2|x|', '1']],
    ['金额是字母，前面的不收尾', '|名|价|值|\n|---|---|---|\n|甲|$x|$y|z$|', ['甲', '$x', 'y|z']],
    ['金额的 $ 写在后面', '|名|原价|折后|\n|---|---|---|\n|甲|5$|4$|限今天|', ['甲', '5$', '4$']],
    ['货币记号里的', '|名|原价|折后|\n|---|---|---|\n|甲|5US$|4US$|限今天|', ['甲', '5US$', '4US$']],
    ['多写了一格，金额后面有公式', '| 名 | 价 | 值 |\n|---|---|---|\n| 甲 | $5 | 概率$p$ | 注 |', ['甲', '$5', 'p']],
    ['多写了一格，都是金额', '|名|价|\n|---|---|\n|$5|$10|$6|', ['$5', '$10']],
    ['多写了一格，金额后面只有公式', '|名|价|\n|---|---|\n|甲|$5|$x$|', ['甲', '$5']],
    ['多写了一格，金额写在大写字母后面', '|名|价|\n|---|---|\n|$5||S$|', ['$5', '']],
    ['行内代码里的 $', '| 名 | 值 |\n|---|---|\n| `$a` | $5 | 3 |', ['$a', '$5']],
    ['行内代码里的竖线', '| 名 | 值 |\n|---|---|\n| `a|b` | 2 |', ['`a', 'b`']],
    ['行内代码里的 $ 与竖线', '| 名 | 值 |\n|---|---|\n| `$a|b$` | 2 |', ['`$a', 'b$`']],
    ['转义的 $', '| 名 | 值 |\n|---|---|\n| \\$a|b$ | 2 |', ['$a', 'b$']],
  ])('照旧分格：%s', (_name, text, cells) => {
    expect(lastRow(text)).toEqual(cells);
  });

  it('正在输出时写完一行再定，不来回换', () => {
    const doc = '| 名 | 值 |\n|---|---|\n| $|x|$ | $|y|$ |\n';
    const seen = Array.from({ length: doc.length }, (_, end) => lastRow(doc.slice(0, end + 1), true).join(' / '));
    expect(seen.at(-2)).toBe('$ / x');
    expect(seen.at(-1)).toBe('|x| / |y|');
    expect(seen.slice(0, -1).filter(row => row.includes('|x|'))).toEqual([]);
  });
});

it('有中文的公式占满一格时照样是公式，前后还有字的按字面显示', () => {
  const rows = [
    '$速度 = 路程 / 时间$',
    '$$利润 = 收入 - 成本$$',
    '$F_{合} = ma$',
    '约 $速度 = 路程$',
    '$速度 = 路程$ 左右',
  ];
  const view = show(`| 名 | 式 |\n|---|---|\n${rows.map(row => `| 甲 | ${row} |`).join('\n')}`);
  const cells = [...view.querySelectorAll('td:last-child')];
  expect(cells.map(cell => cell.querySelectorAll('.katex').length)).toEqual([1, 1, 1, 0, 0]);
  expect(cells.slice(3).map(cell => cell.textContent)).toEqual(rows.slice(3));
});

it.each([
  ['带编号的 $$', '$$E = mc^2 \\tag{1}$$\\(E\\) 为能量', ['E = mc^2 \\tag{1}', 'E']],
])('一格里整块排的公式后面紧挨着 \\( \\)，各是各的：%s', (_name, cell, shown) => {
  const view = show(`| 编号 | 公式 |\n|---|---|\n| 1 | ${cell} |`);
  expect([...view.querySelectorAll('annotation')].map(node => node.textContent)).toEqual(shown);
  expect(view.querySelectorAll('td .katex-display')).toHaveLength(1);
});

it('前一格是 $$ 价位：后一格整块排的 $$ 照样是公式', () => {
  const view = show(
    '| 价位 | 模型 |\n|---|---|\n| $$ | $$y \\tag{1}$$ |\n| $$ | $$a|b \\tag{2}$$ |\n| $$a\\|b$$ 与 $$z \\tag{3}$$ | $$ |',
  );
  expect([...view.querySelectorAll('td .katex-display annotation')].map(node => node.textContent)).toEqual([
    'y \\tag{1}',
    'z \\tag{3}',
  ]);
  expect(view.querySelector('td')?.textContent).toBe('$$');
});

it.each([
  ['带编号的', '| \\[ | $$y \\tag{1}$$ |\n| \\] | 尾 |', ['[', '⟦y \\tag{1}⟧', ']', '尾']],
])('一格里单独的定界符与后面某一行配不成一对，同一行后面那一格的公式照样是公式：%s', (name, rows, shown) => {
  const view = show(`| 甲 | 乙 |\n|---|---|\n${rows}`, false, name.startsWith('正在'));
  const cells = [...view.querySelectorAll('td')].map(cell => {
    const math = cell.querySelector('.katex-display annotation')?.textContent;
    return math ? `⟦${math}⟧` : cell.textContent;
  });
  expect(cells).toEqual(shown);
});

describe('首尾没有竖线的表格，第一格里的定界符与后面几行的配不成一对', () => {
  const rowsOf = (view: Element) =>
    [...view.querySelectorAll('tr')].map(row => [...row.children].map(cell => cell.textContent).join(' / '));

  it.each([
    ['独占一格的', '\\[ | 开头\n\\] | 收尾', ['[ / 开头', '] / 收尾']],
    ['中间有 LaTeX 命令那样的字', '$$ | D:\\alpha\n$$ | 乙', ['$$ / D:\\alpha', '$$ / 乙']],
    ['后一行的在末一格', '$$ | $\n$ | $$', ['$$ / $', '$ / $$']],
    ['前面有字的', '甲店 $$ | D:\\shops\n乙店 $$ | D:\\bars', ['甲店 $$ / D:\\shops', '乙店 $$ / D:\\bars']],
    ['后面有字的', '\\[ 开头 | 甲\n\\] 收尾 | 乙', ['[ 开头 / 甲', '] 收尾 / 乙']],
    ['正在输出、还没有收尾的', '$ | 甲\n$$ | 乙\n$$$ | 丙', ['$ / 甲', '$$ / 乙', '$$$ / 丙']],
    ['正在输出、后面有字、还没有收尾的', '$$ 中档 | 甲\n不定 | 乙', ['$$ 中档 / 甲', '不定 / 乙']],
  ])('%s', (name, rows, shown) => {
    const view = show(`写法 | 用处\n---|---\n${rows}`, false, name.startsWith('正在'));
    expect(rowsOf(view)).toEqual(['写法 / 用处', ...shown]);
    expect(view.querySelector('.katex, .katex-error')).toBeNull();
  });

  it.each([
    ['同上，正在输出', '1 | 2\n$$\n|x| = |y|\n+ 1\n', true, ['|x| = |y|\n+ 1'], 1],
    ['不在表格里的一块，格数正好与表头一样', '1 | 2\n\n$$P(A|B)\n= 1$$', false, ['P(A|B)\n= 1'], 1],
  ])('照样是公式，不套一层段落：%s', (_name, rows, streaming, shown, bodyRows) => {
    const view = show(`写法 | 用处\n---|---\n${rows}`, false, streaming);
    expect(view.querySelector('p')).toBeNull();
    expect([...view.querySelectorAll('.katex-display annotation')].map(node => node.textContent)).toEqual(shown);
    expect(view.querySelectorAll('tbody tr')).toHaveLength(bodyRows);
  });
});

it.each([
  ['\\[ \\] 里的竖线不当列线', '\\[ |x| \\tag{1} \\]', 1],
  ['$$ 里的竖线是列线', '$$a|b \\tag{1}$$', 0],
])('一格里写在一行、整块排的公式：%s', (_name, math, count) => {
  const view = show(`| 甲 | 乙 |\n|---|---|\n| 1 | ${math} |`);
  expect(view.querySelectorAll('td:last-child .katex-display')).toHaveLength(count);
});

it('格子里公式前面的制表符不显示', () => {
  const [cell] = show('|\t\\(a|b\\) | 乙 |\n|---|---|').querySelectorAll('th');
  expect([cell.childNodes.length, cell.querySelectorAll('.katex').length]).toEqual([1, 1]);
});

it.each([
  ['分隔行少打一列', '| 名称 | 价格 | 备注 |\n|---|---|\n| 甲 | 100 | 好 |\n| 乙 | 200 | 中 |'],
  [
    '后面紧跟着 --- 与更宽的一张',
    '| A | B |\n|---|---|---|\n| 1 | 2 |\n---\n| X | Y | Z |\n|---|---|---|\n| 3 | 4 | 5 |',
  ],
  ['分隔行少打一列，第一行也少写一格', '| 店 | 人均 | 备注 |\n|---|---|\n| 甲 | 100 |\n| 乙 | 200 | 要排队 |'],
  ['分隔行少打一列，是表头某一格里的竖线没转义', '| 是|否 | c |\n|---|---|\n| 1 | 2 |\n| 3 |\n'],
  ['同上，表身里又写了一遍分隔行', '| 是|否 | c |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n|---|---|\n| 5 | 6 |'],
  [
    '引用里，后面不空行接着更宽的一张，分隔行写了冒号与制表符',
    '> | A | B |\n> |---|---|---|\n> | 1 | 2 |\n> | X | Y | Z |\n>\t|:--|:--|:--|\n> | 3 | 4 | 5 |',
  ],
  [
    '又写了一遍分隔行，它的上一行少写了一格',
    '| A | B | C |\n|---|---|---|---|\n| 1 | 2 | 3 |\n| 合计 | 6 |\n|---|---|---|---|\n| 4 | 5 | 6 |',
  ],
  ['后面不空行接着更宽的一张', '| A | B |\n|---|---|---|\n| 1 | 2 |\n| X | Y | Z |\n|---|---|---|\n| 3 | 4 | 5 |'],
])('流式输出：显示成表格之后不再退回纯文字：%s', (_name, doc) => {
  const back: string[] = [];
  let was = 0;
  for (let i = 1; i <= doc.length; i++) {
    const now = show(doc.slice(0, i), false, true).querySelectorAll('table').length;
    cleanup();
    if (now < was) back.push(doc.slice(0, i));
    was = now;
  }
  expect(back).toEqual([]);
});

it.each([
  ['一段文字', '如下：\n', ''],
  ['列表项里的文字', '- 如下：\n', '  '],
  ['引用里的文字', '> 如下：\n', '> '],
])('流式输出：分隔行少打一列的紧跟在%s后面，写完放不进分隔行的一行就显示成表格', (_name, before, lead) => {
  const rows = ['| A | B | C |', '|---|---|', '| 1 | 2 | 3 |'].map(line => `${lead}${line}\n`);
  expect(tables(show(before + rows.join(''), false, true))).toEqual([['A / B / C', '1 / 2 / 3']]);
});

it.each([
  ['末尾', '|---|---||'],
  ['开头', '||---|---|'],
  ['中间', '|---||---|'],
])('分隔行多打一根竖线照样显示成表格：%s', (_name, separator) => {
  expect(show(`| a | b |\n${separator}\n| 1 | 2 |`).querySelectorAll('td')).toHaveLength(2);
});

it('表格前面那一段的 $$ 单位按字面显示，与这一段单独写出来时一样', () => {
  const alone = show('人均 $$ 的店如下：');
  expect(alone.textContent).toBe('人均 $$ 的店如下：');
  cleanup();
  const view = show('人均 $$ 的店如下：\n\n| 店 | 人均 |\n|---|---|\n| 甲 | $$ |');
  expect(view.querySelector('.katex')).toBeNull();
  expect(view.querySelector('p')?.textContent).toBe('人均 $$ 的店如下：');
});

it.each([
  ['同一行的 \\( 与 \\)', '| \\( | \\) |', ['(', ')']],
  ['同一行的 \\[ 与 \\]', '| \\[ | \\] |', ['[', ']']],
  ['隔着行的 \\[ 与 \\]', '| \\[ | 左 |\n| \\] | 右 |', ['[', '左', ']', '右']],
])('隔着格子的配不成一对：%s', (_name, rows, shown) => {
  const cells = [...show(`| 开头 | 结尾 |\n|---|---|\n${rows}`).querySelectorAll('td')];
  expect(cells.map(cell => cell.textContent)).toEqual(shown);
});

it('表格前面有公式与以 $$ 收尾的跨行公式块：公式照画，表格照样一格一格地认', () => {
  const view = show('设 $x$ 如下。\n\n$$|x| = \\begin{cases}\nx\n\\end{cases}$$\n\n| 进价($) | 售价($) |\n|---|---|');
  expect(view.querySelectorAll('.katex-display')).toHaveLength(1);
  expect(view.querySelectorAll('p > .katex')).toHaveLength(1);
  expect(tables(view)).toEqual([['进价($) / 售价($)']]);
});

it('代码块里的表格一字不改', () => {
  for (const text of [
    '示例：\n\n    | a | b |\n    |---|\n    | 1 | 2 |',
    '```md\n> ```js\n> x\n> ```\n| a | b |\n|---|---|---|\n```',
  ]) {
    const want = text.startsWith('示例')
      ? '| a | b |\n|---|\n| 1 | 2 |\n'
      : '> ```js\n> x\n> ```\n| a | b |\n|---|---|---|\n';
    expect(show(text).querySelector('pre code')?.textContent).toBe(want);
    cleanup();
  }
});

it('表身里用 - 占位的一行照原样显示：前面有一行没有竖线的（渲染器照样算表身）', () => {
  const view = show('| a | b | c |\n|---|---|---|\n合计\n| 1 | 2 | 3 |\n| - | - |');
  expect([...view.querySelectorAll('tr:last-child td')].map(td => td.textContent)).toEqual(['-', '-', '']);
});

it('以 ~~~ 或 ``` 开头的一格里，公式照样是公式', () => {
  expect(show('| a | b |\n|---|---|\n| ~~~ 与 $x$ | 2 |').querySelectorAll('.katex')).toHaveLength(1);
});
