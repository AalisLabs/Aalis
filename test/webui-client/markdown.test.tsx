// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { drawMarks } from '../../packages/plugin-session-server/src/marks.js';
import { setLanguage } from '../../packages/plugin-webui-client/src/language.js';
import { Markdown } from '../../packages/plugin-webui-client/src/markdown/Markdown.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { serveMermaid } from './mermaid-frame.js';

// ════════════════════════════════════════════════════════════
// Markdown：不渲染原始 HTML；图片只认媒体地址（/api/media 与存储地址），外站图片显示成链接、不发请求；链接只许 http、https、
// mailto；公式渲染不信任输入；代码块按语法色令牌高亮，剪贴板不可用时没有复制按钮；Mermaid 用严格安全级别；plain 只认段落与列表；
// article 是整篇文档的写法（换行并成一段、不显示 HTML、相对地址只留文字、标题接在所在的那一块下面）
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

  it('外站图片没写替代文字、只写了空白的，链接的字是网址', () => {
    const view = show('![](https://a.example/a.png) ![ ](https://a.example/b.png)');
    expect([...view.querySelectorAll('a')].map(a => a.textContent)).toEqual([
      'https://a.example/a.png',
      'https://a.example/b.png',
    ]);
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

describe('整篇文档（article）', () => {
  const read = (text: string, article = 3) => render(<Markdown text={text} article={article} />).container;
  const headingsOf = (view: Element) =>
    [...view.querySelectorAll('h1, h2, h3, h4, h5, h6')].map(each => `${each.tagName} ${each.textContent}`);

  it('段内换行并成一段，写明的换行（行尾两个空格、反斜杠）照样换行；有公式的段落一样', () => {
    const view = read('第一行\n第二行  \n第三行\\\n第四行\n\n设 $x$\n为数');
    const [first, second] = view.querySelectorAll('p');
    expect(first.innerHTML).toBe('第一行\n第二行<br>\n第三行<br>\n第四行');
    expect(second.querySelector('.katex')).not.toBeNull();
    expect(second.querySelector('br')).toBeNull();
  });

  it('原始 HTML 不显示：整块的、夹在字里的与注释都是，夹在标签之间的字留着', () => {
    const view = read(
      '<!-- 目录 -->\n\n<div align="center"><img src="https://a.example/x.png"></div>\n\n甲<b>乙</b>丙',
    );
    expect(view.textContent?.trim()).toBe('甲乙丙');
    expect(view.querySelector('img, b')).toBeNull();
  });

  it('相对地址的链接与图片只留文字（页内的锚、本机的媒体地址与存储地址也是），网址的照常；外站图片显示成链接、不发请求', () => {
    const view = read(
      [
        '[文档](docs/a.md) [锚](#用法) [根](/LICENSE) [同协议](//a.example/x) [官网](https://a.example) [信](mailto:x@a.example)',
        '![相对图](./a.png) ![媒体](/api/media?uri=workspace%3A%2Fb.png) ![存储](workspace:/b.png) ![外站](https://a.example/b.png)',
      ].join('\n\n'),
    );
    expect(view.querySelector('img')).toBeNull();
    expect([...view.querySelectorAll('a')].map(a => [a.textContent, a.getAttribute('href')])).toEqual([
      ['官网', 'https://a.example'],
      ['信', 'mailto:x@a.example'],
      ['外站', 'https://a.example/b.png'],
    ]);
    expect(view.textContent).toContain('文档 锚 根 同协议 官网 信');
    expect(view.textContent).toContain('相对图 媒体 存储 外站');
  });

  it('开头的一级标题去掉，其余最高的一级接在 article 那一级、往下依次，最低到六级', () => {
    const text = '# 插件\n\n一句话\n\n## 用法\n\n### 细节\n\n## 注意';
    expect(headingsOf(read(text))).toEqual(['H3 用法', 'H4 细节', 'H3 注意']);
    expect(headingsOf(read(text, 4))).toEqual(['H4 用法', 'H5 细节', 'H4 注意']);
    expect(headingsOf(read('## 一\n\n### 二\n\n#### 三\n\n##### 四', 5))).toEqual(['H5 一', 'H6 二', 'H6 三', 'H6 四']);
  });

  it('标题前面只有 HTML 的也算开头；前面有正文的、不是第一个的一级标题留着；引用与列表里的标题一起挪', () => {
    expect(headingsOf(read('<p align="center">徽标</p>\n\n标题\n===\n\n### 甲'))).toEqual(['H3 甲']);
    expect(headingsOf(read('先说一句\n\n# 甲\n\n## 乙'))).toEqual(['H3 甲', 'H4 乙']);
    expect(headingsOf(read('# 甲\n\n# 乙\n\n> ## 丙\n\n- ### 丁'))).toEqual(['H3 乙', 'H4 丙', 'H5 丁']);
    expect(headingsOf(read('一个标题都没有'))).toEqual([]);
  });

  const BLANK = '说明里没有能在这里显示的内容：只有标题、HTML 或包里的图片';
  it.each([
    ['开头的标题', '# zz-plugin\n'],
    ['HTML 与注释', '<h1 align="center">天气</h1>\n\n<p align="center">要填密钥</p>\n\n<!-- 目录 -->'],
    ['没写替代文字的包内图片与分隔线', '# zz\n\n![](./a.png) ![ ](workspace:/b.png)\n\n> ![](/c.png)\n\n---'],
  ])('只有%s的，看得到的一样都没有：写一句话', (_name, text) => {
    const view = read(text);
    expect(view.textContent).toBe(BLANK);
    expect(view.querySelector('hr')).toBeNull();
  });

  it.each([
    ['一段代码', '```\nnpm i\n```'],
    ['一张 Mermaid 图', '```mermaid\nflowchart TD\n```'],
    ['一张外站图片', '![ ](https://a.example/b.png)'],
    ['一个公式', '$$x^2$$'],
    ['一个表格', '| 甲 |\n|---|'],
    ['包内图片的替代文字', '![截图](./a.png)'],
    ['开头标题之后的标题', '# zz\n\n## 用法'],
    ['夹在 HTML 标签之间的字', '<b>甲</b>'],
  ])('只有%s的照常显示', (_name, text) => {
    const { textContent } = read(text);
    expect(textContent?.trim()).not.toBe('');
    expect(textContent).not.toContain(BLANK);
  });

  it('不给 article 时照旧：换行、HTML、媒体地址的图片与标题都原样', () => {
    const view = show('# 甲\n\n乙\n丙 <b>丁</b> ![图](workspace:/b.png)');
    expect(headingsOf(view)).toEqual(['H1 甲']);
    expect(view.querySelector('br')).not.toBeNull();
    expect(view.textContent).toContain('<b>丁</b>');
    expect(view.querySelector('img')).not.toBeNull();
  });
});

it('整篇文档嵌套得太深、解析不了的，照原文显示', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const text = `${'>'.repeat(20_000)} x`;
  expect(render(<Markdown text={text} article={3} />).container.textContent).toBe(text);
});
