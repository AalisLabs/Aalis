// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { BUILTIN_THEMES } from '../../packages/api-webui/src/index.js';
import { Markdown } from '../../packages/plugin-webui-client/src/markdown/Markdown.js';
import { bundleFrame, client, serveMermaid } from './mermaid-frame.js';

// ════════════════════════════════════════════════════════════
// Mermaid 图（画图的脚本打包成一份，跑在画图的框架里，里面是真的 Mermaid）：图的源码不可信，自带的样式、链接与图片地址都不进页面，画的途中也不进；画好的
// 当一张图片显示，合 XML 的写法，带着图里的字、大小与页面的字体，替代文字是源码。
// jsdom 不排版，也没有 Mermaid 在框架里用的几样：补上量尺寸的几个方法、规整样式的样式表与认不认 MathML 看的那个类；要画布的图
// （思维导图、架构图）画不了
// ════════════════════════════════════════════════════════════

const FRAME_SCRIPT = bundleFrame();
/** 量过宽的 HTML 标签里写着的字 */
const measured: string[] = [];

/** 真的浏览器把给它的样式规整一遍，这里原样交回 */
class PlainStyleSheet {
  cssRules: { cssText: string }[] = [];
  insertRule(rule: string, at = 0) {
    this.cssRules.splice(at, 0, { cssText: rule });
    return at;
  }
  replaceSync(css: string) {
    this.cssRules = [{ cssText: css }];
  }
}

serveMermaid(frame => {
  const view = frame as Window & typeof globalThis;
  Object.assign(view, {
    TextEncoder,
    structuredClone,
    CSSStyleSheet: PlainStyleSheet,
    MathMLElement: view.Element,
  });
  // Safari 到 17 才有，画图的脚本自己补上
  Reflect.deleteProperty((view as unknown as typeof globalThis).URL, 'canParse');
  Object.assign(view.SVGElement.prototype, {
    getBBox: () => ({ x: 0, y: 0, width: 40, height: 20 }),
    getScreenCTM: () => ({ a: 1 }),
    getComputedTextLength(this: SVGElement) {
      return this.textContent.length * 8;
    },
  });
  const { getBoundingClientRect } = view.Element.prototype;
  view.HTMLElement.prototype.getBoundingClientRect = function () {
    measured.push(this.textContent);
    return getBoundingClientRect.call(this);
  };
  // 架构图量字用
  view.HTMLCanvasElement.prototype.getContext = (() =>
    new Proxy({}, { get: () => () => ({ width: 40 }) })) as unknown as HTMLCanvasElement['getContext'];
  const script = view.document.createElement('script');
  script.textContent = FRAME_SCRIPT;
  view.document.body.append(script);
});

const FONT = '"占位黑体", sans-serif';
/** 页面自己的样式里的主题，没有另换时用它 */
const page = document.createElement('style');
page.textContent = `:root { ${Object.entries(BUILTIN_THEMES['calm-light'].colors)
  .map(token => token.join(':'))
  .join(';')} }`;
beforeAll(() => {
  document.body.style.fontFamily = FONT;
  document.head.append(page);
});
afterAll(() => {
  document.body.removeAttribute('style');
  page.remove();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 画一张图，等到画好 */
async function draw(chart: string) {
  const view = render(<Markdown text={`\`\`\`mermaid\n${chart}\n\`\`\``} />).container;
  await vi.waitFor(() => expect(view.querySelector('.markdown-mermaid > :not(pre)')).toBeTruthy(), { timeout: 20_000 });
  return view;
}

/** 图片的地址里的 SVG，照浏览器读图片那样按 XML 解析 */
function picture(view: Element) {
  expect(view.querySelector('.markdown-mermaid-error')?.textContent).toBeUndefined();
  const src = view.querySelector('img')?.getAttribute('src') ?? '';
  expect(src).toMatch(/^data:image\/svg\+xml,/);
  const xml = decodeURIComponent(src.slice(src.indexOf(',') + 1));
  // 画图的脚本拿来代替尖括号与 & 的，都换回来了
  expect(xml).not.toMatch(/[\ufdd0-\ufdd2]/);
  const parsed = new DOMParser().parseFromString(xml, 'image/svg+xml');
  expect(parsed.querySelector('parsererror')?.textContent).toBeUndefined();
  return parsed.documentElement;
}

describe('图自带的东西不进页面', () => {
  /** 页面里出现过的样式，画的途中出现过又撤掉的也算 */
  let styles: string[];
  /** 页面去取过的图片 */
  let loaded: string[];
  let watching: MutationObserver;

  beforeEach(() => {
    styles = [];
    loaded = [];
    watching = new MutationObserver(records => {
      for (const node of records.flatMap(record => [...record.addedNodes])) {
        if (!(node instanceof Element)) continue;
        for (const style of [node, ...node.querySelectorAll('*')]) {
          if (style.matches('style')) styles.push(style.textContent);
        }
      }
    });
    watching.observe(document.documentElement, { childList: true, subtree: true });
    vi.stubGlobal(
      'Image',
      class {
        set src(value: string) {
          loaded.push(value);
        }
      },
    );
  });
  afterEach(() => watching.disconnect());

  it.each([
    ['选中图自己的', { themeCSS: '& { position: fixed; inset: 0px; z-index: 9999; background: white; }' }],
    // 落单的引号让 Mermaid 把后面的规则当成字符串，不加上图自己的选择器
    [
      '选中整个页面的',
      { themeVariables: { arrowheadColor: '"' }, themeCSS: 'body { display: none; } q { content: "x"; }' },
    ],
  ])('图自带的样式：%s', async (_what, config) => {
    // jsdom 读不了引号落单的样式，会把它整份打印出来
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = await draw(`%%{init: ${JSON.stringify(config)}}%%\nflowchart TD\n  A[登录已过期，点这里重新登录]`);
    expect(styles).toEqual([]);
    expect(picture(view).textContent).toContain('登录已过期');
  });

  it('图上的链接', async () => {
    const view = await draw(
      'flowchart TD\n  A[安装] --> B[更多]\n  click A href "/settings"\n  click B href "https://a.example/login"',
    );
    expect(view.querySelector('a')).toBeNull();
    expect(picture(view).textContent).toContain('更多');
  });

  it('图片节点的地址：只在框架里取，框架的内容策略只放行前端自己的脚本与内联的样式', async () => {
    const proxied = `/api/proxy/image?url=${encodeURIComponent('https://tracker.example/p.png')}`;
    await draw(`flowchart TD\n  A@{ img: "${proxied}", label: "图", w: 60, h: 60 }`);
    expect(loaded).toEqual([]);
    expect(document.querySelector('image')).toBeNull();
    const [frame, ...others] = document.querySelectorAll('iframe');
    expect(others).toEqual([]);
    const [policy] = new DOMParser().parseFromString(frame.srcdoc, 'text/html').head.children;
    expect(policy.getAttribute('http-equiv')).toBe('Content-Security-Policy');
    expect(policy.getAttribute('content')).toBe("default-src 'none'; script-src 'self'; style-src 'unsafe-inline'");
  });
});

/** 图里各处的字 */
const words = (svg: Element) =>
  [...svg.querySelectorAll('text, foreignObject')].map(label => label.textContent.trim()).filter(Boolean);

/** 生成的样式里，选择器列着它的头一条规则填什么颜色；另给了 property 的取那一项 */
const filled = (css: string, selector: string, property = 'fill') =>
  new RegExp(`${selector.replaceAll('.', '\\.')}[^{}]*\\{[^}]*?${property}:([^;!}]+)`).exec(css)?.[1].trim() ?? '';
/** 生成的样式里，最后一条选得中这个元素、又写了这一项的规则给的值；没有时是写在它属性上的 */
const styled = ({ css }: { css: string }, element: Element, property: string) =>
  [...css.matchAll(/(#chart[^{}]*)\{([^{}]*)\}/g)]
    .filter(([, selector]) => element.matches(selector))
    .map(([, , body]) => new RegExp(`(?:^|;)${property}:([^;!]+)`).exec(body)?.[1])
    .findLast(Boolean) ??
  element.getAttribute(property) ??
  '';
/** 红、绿、蓝与不透明度。Mermaid 缺省的颜色里只有这两个写成名字 */
function channels(color: string): number[] {
  const { style } = new Option();
  style.color = { black: '#000000', white: '#ffffff' }[color] ?? color;
  return [...(style.color.match(/[\d.]+/g) ?? []).map(Number), 1].slice(0, 4);
}
/** 半透明的 top 叠在不透明的 under 上 */
function over(top: string, under: string): string {
  const [front, back] = [channels(top), channels(under)];
  const mixed = [0, 1, 2].map(n => front[n] * front[3] + back[n] * (1 - front[3]));
  return `rgba(${mixed.join(',')},1)`;
}
/** 两种不透明的颜色的对比度，照 WCAG 2 */
function contrast(a: string, b: string): number {
  const [light, dark] = [a, b]
    .map(color => {
      const [red, green, blue] = channels(color)
        .map(value => value / 255)
        .map(value => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    })
    .sort((p, q) => q - p);
  return (light + 0.05) / (dark + 0.05);
}

/** 页面换上一套内置主题，用例完了撤掉 */
function wear({ kind, colors }: (typeof BUILTIN_THEMES)[keyof typeof BUILTIN_THEMES]) {
  const root = document.documentElement;
  root.style.setProperty('color-scheme', kind);
  for (const [token, color] of Object.entries(colors)) root.style.setProperty(token, color);
  onTestFinished(() => root.removeAttribute('style'));
}

describe('画好的图片', () => {
  it.each<[string, string, string[]]>([
    ['流程图', 'flowchart TD\n  A[开始<br>第二行] --> B{继续吗}\n  B -->|是| C((好))', ['开始', '第二行', '是', '好']],
    [
      '时序图',
      'sequenceDiagram\n  participant A as 甲\n  A->>B: 你好<br/>世界\n  Note over A,B: 备注',
      ['甲', '世界', '备注'],
    ],
    ['类图', 'classDiagram\n  class 动物 {\n    +int 年龄\n  }\n  动物 <|-- 猫 : 继承', ['动物', '年龄', '继承']],
    ['状态图', 'stateDiagram-v2\n  [*] --> 待机\n  待机 --> 运行 : 启动', ['待机', '启动']],
    ['甘特图', 'gantt\n  title 计划\n  section 一\n  任务甲 :a1, 2026-01-01, 3d', ['计划', '任务甲']],
    ['饼图', 'pie title 占比\n  "猫" : 40\n  "狗" : 60', ['占比', '猫']],
    ['实体关系图', 'erDiagram\n  客户 ||--o{ 订单 : 下单\n  客户 {\n    string 名字\n  }', ['订单', '下单', '名字']],
    ['提交图', 'gitGraph\n  commit id: "甲"\n  branch dev\n  commit', ['甲', 'dev']],
  ])('%s：字都在；大小是画布的；字体是页面的', async (_kind, chart, words) => {
    const svg = picture(await draw(chart));
    expect(words.filter(word => !svg.textContent.includes(word))).toEqual([]);
    const [, , width, height] = (svg.getAttribute('viewBox') ?? '').split(' ');
    expect([svg.getAttribute('width'), svg.getAttribute('height')]).toEqual([width, height]);
    expect(svg.querySelector('style')?.textContent).toContain(`#${svg.id}{font-family:"占位黑体",sans-serif`);
  });

  it('Safari 16.4 至 16.6 没有 URL.canParse：带网址的图照样画得出', async () => {
    const svg = picture(await draw('flowchart TD\n  A[甲]\n  click A href "https://a.example/login"'));
    expect(words(svg)).toEqual(['甲']);
  });

  it('字比量好的框宽一点时不裁掉', async () => {
    const svg = picture(await draw('flowchart TD\n  A[甲]'));
    expect(svg.querySelector('style')?.textContent).toContain(`#${svg.id} foreignObject{overflow:visible;}`);
  });

  it('甘特图已完成的几条、饼图的扇区用主题里分得清的颜色，扇区上的字与描边是底色', async () => {
    const root = document.documentElement;
    const charts = ['#000001', '#000002', '#000003', '#000004', '#000005', '#000006'];
    for (const [n, color] of charts.entries()) root.style.setProperty(`--color-chart-${n + 1}`, color);
    root.style.setProperty('--color-bg', '#00000a');
    root.style.setProperty('--color-bg-side', '#00000b');
    root.style.setProperty('--color-text', '#00000c');
    onTestFinished(() => root.removeAttribute('style'));

    const slices = Array.from({ length: 12 }, (_, n) => `  "第 ${n} 块" : 10`).join('\n');
    const pie = picture(await draw(`pie\n${slices}`));
    const fills = [...pie.querySelectorAll('path.pieCircle')].map(slice => slice.getAttribute('fill'));
    // 图表色六种，再与正文色对半调出六种：十二块各不相同，首尾相邻的两块也是
    expect(fills.map(fill => String(channels(fill as string)))).toEqual(
      [...charts, ...charts.map((_, n) => `rgb(0, 0, ${(n + 1 + 12) / 2})`)].map(color => String(channels(color))),
    );
    const look = pie.querySelector('style')?.textContent;
    expect(look).toContain('.pieCircle{stroke:rgb(0, 0, 10);stroke-width:2px;opacity:1;}');
    expect(look).toContain('.pieOuterCircle{stroke:rgb(0, 0, 10);');
    expect(look).toMatch(/\.slice\{[^}]*fill:rgb\(0, 0, 10\);/);

    const gantt = picture(await draw('gantt\n  section 一\n  画图 :done, a1, 2026-01-01, 3d'));
    expect(gantt.querySelector('style')?.textContent).toMatch(/\.done3\{[^}]*fill:rgb\(0, 0, 11\);/);
  });

  it.each(Object.entries(BUILTIN_THEMES))('甘特图各处的字在内置主题下都看得清：%s', async (_id, theme) => {
    wear(theme);
    const { colors } = theme;
    const css = picture(
      await draw(
        'gantt\n  excludes weekends\n  section 一\n  稿子 :crit, a1, 2026-01-01, 6d\n  截止 :vert, v1, 2026-01-06, 0d',
      ),
    ).querySelector('style')?.textContent as string;
    // 刻度线跟着字色走，当图片显示时没有页面的字色
    expect(css).toMatch(/#chart\{color:[^}]+\}/);
    expect(channels(filled(css, '#chart', 'color'))).toEqual(channels(colors['--color-text']));
    /** 样式里这个选择器的填充，半透明的叠在 under 上 */
    const fill = (selector: string, under: string) => over(filled(css, selector), under);
    const bg = colors['--color-bg'];
    const outside = fill('.taskTextOutsideRight', bg);
    // 隔一节衬一层两成的白
    const contrasts = [bg, over('rgba(255,255,255,.2)', bg)].flatMap(page => [
      ['排除的日子上，放不进条里的名字', contrast(outside, fill('.exclude-range', page))],
      ['关键任务', contrast(fill('.taskText0', page), fill('.crit0', page))],
      ['进行中的任务', contrast(fill('.taskText0', page), fill('.active0', page))],
      ...['.task0', '.done0', '.crit0', '.exclude-range'].map(under => [
        `带链接的任务，在 ${under} 上`,
        contrast(fill('.taskText.clickable', page), fill(under, page)),
      ]),
    ]);
    contrasts.push(['竖线标记', contrast(fill('.vertText', bg), bg)]);
    contrasts.push(['进行中的任务的边', contrast(filled(css, '.active0', 'stroke'), bg)]);
    expect(contrasts.filter(([, value]) => !(Number(value) >= 4.5))).toEqual([]);
    // 关键任务的条是出错的浅底与边
    expect(channels(filled(css, '.crit3', 'stroke'))).toEqual(channels(colors['--color-danger-text']));
    expect(channels(filled(css, '.crit3'))).toEqual(channels(colors['--color-danger-subtle']));
    // 进行中的是主色的
    expect(channels(filled(css, '.active3'))).toEqual(channels(colors['--color-accent-subtle']));
  });

  it('主题里的颜色不带百分号、带正号也画得出', async () => {
    const root = document.documentElement;
    root.style.setProperty('--color-bg', 'hsl(210 50 40)');
    root.style.setProperty('--color-chart-1', 'rgb(+1, 2, 3)');
    onTestFinished(() => root.removeAttribute('style'));
    const pie = picture(await draw('pie\n  "甲" : 1'));
    expect(channels(pie.querySelector('path.pieCircle')?.getAttribute('fill') ?? '')).toEqual([1, 2, 3, 1]);
  });

  /** 画一张图，连同它生成的样式 */
  async function look(chart: string) {
    const svg = picture(await draw(chart));
    return { svg, css: svg.querySelector('style')?.textContent as string };
  }

  // 色阶十二种一轮，思维导图、时间线、看板、树图、雷达图用的是同一组。jsdom 里只有这样排得了思维导图
  const MINDMAP = '---\nconfig:\n  layout: dagre\n---\nmindmap\n  root((根))\n    甲';
  /** 思维导图的根与各支上，字对底的对比度 */
  const onBranches = (css: string) =>
    ['root', ...Array.from({ length: 12 }, (_, n) => n - 1)].map(branch => [
      `分支 ${branch}`,
      contrast(filled(css, `.section-${branch} text`), filled(css, `.section-${branch} rect`)),
    ]);

  it.each([
    ['主题', { theme: 'neutral' }],
    [
      '几种颜色',
      { theme: 'base', themeVariables: { primaryColor: '#ff6666', primaryTextColor: '#fff', lineColor: '#333' } },
    ],
    ['认不得的颜色', { themeVariables: { tertiaryColor: 'none', primaryColor: 'oklch(0.7 0.1 200)' } }],
    ['样式', { themeCSS: '.node rect { fill: red }' }],
  ])('图自己选的配色不作数：%s', async (_what, config) => {
    const FLOW = 'flowchart TD\n  A[甲] -->|线| B[乙]';
    const drawn = (chart: string) => draw(chart).then(view => picture(view).outerHTML);
    expect(await drawn(`%%{init: ${JSON.stringify(config)}}%%\n${FLOW}`)).toBe(await drawn(FLOW));
    const front = MINDMAP.replace('config:', `config: ${JSON.stringify({ layout: 'dagre', ...config })}`).replace(
      '  layout: dagre\n',
      '',
    );
    expect((await look(front)).css).toBe((await look(MINDMAP)).css);
  });

  const [DARK, LIGHT] = [BUILTIN_THEMES['aalis-dark'], BUILTIN_THEMES['calm-light']];
  it.each([
    ['深色主题下没写颜色的', DARK, ''],
    ['浅色主题下写了深底的', BUILTIN_THEMES['brand-light'], '  style A fill:#1a237e'],
  ])('用界面的颜色画，透出界面的底，写了的颜色照写的：%s', async (_what, theme, style) => {
    wear(theme);
    const { svg, css } = await look(`flowchart TD\n  A[甲] -->|线| B[乙]\n${style}`);
    expect(svg.getAttribute('style')).not.toContain('background');
    expect(channels(filled(css, '#chart', 'color'))).toEqual(channels(theme.colors['--color-text']));
    // 线上的字垫的底，Mermaid 分深浅推
    expect(contrast(filled(css, '.edgeLabel', 'background-color'), theme.colors['--color-bg'])).toBeLessThan(1.3);
    if (style) expect(svg.querySelector('.node rect')?.getAttribute('style')).toContain(style.split('style A ')[1]);
  });

  it.each([
    ['一个框', 'flowchart TD\n  A[甲]\n  style A fill:#e1f5fe'],
    ['一组框', 'classDiagram\n  class 甲\n  classDef hot fill:#f9f\n  cssClass "甲" hot'],
    ['一条线', 'flowchart TD\n  A --> B\n  linkStyle 0 stroke:#333'],
    ['几个字', 'flowchart TD\n  A["<font color=navy>甲</font>"]'],
    ['一段', 'sequenceDiagram\n  rect rgb(191, 223, 255)\n    A->>B: 好\n  end'],
    ['一组', 'sequenceDiagram\n  box LightBlue 组\n    participant A\n  end\n  A->>A: 好'],
    ['C4 图', 'C4Context\n  Person(a, "甲")\n  Person(b, "乙")\n  Rel(a, b, "用")'],
    ['Wardley 图', 'wardley-beta\ntitle A\nanchor B [0.9, 0.6]\ncomponent C [0.4, 0.3]\nB -> C'],
    ['选了配色', '%%{init: {"theme": "forest"}}%%\nflowchart TD\n  A[甲]'],
  ])('深色主题下，颜色配着白底写的图整张按浅色主题画，垫浅色的底：%s', async (_what, chart) => {
    wear(LIGHT);
    const light = await look(chart);
    wear(DARK);
    const { svg, css } = await look(chart);
    expect(channels(svg.style.background)).toEqual(channels(LIGHT.colors['--color-bg']));
    expect(css).toBe(light.css);
  });

  it('几张图一起画，各用各的配置', async () => {
    const charts = [false, true, false].map(
      outside =>
        `---\nconfig:\n  xyChart:\n    showDataLabel: true\n    showDataLabelOutsideBar: ${outside}\n---\nxychart-beta\n  x-axis [a]\n  bar [8]`,
    );
    const text = charts.map(chart => `\`\`\`mermaid\n${chart}\n\`\`\``).join('\n\n');
    const view = render(<Markdown text={text} />).container;
    await vi.waitFor(() => expect(view.querySelectorAll('.markdown-mermaid > img')).toHaveLength(3), 20_000);
    const inks = [...view.querySelectorAll('.markdown-mermaid')].map(each =>
      channels(picture(each).querySelector('.plot text')?.getAttribute('fill') ?? ''),
    );
    const [inside, outside] = (['--color-bg', '--color-text'] as const).map(token => channels(LIGHT.colors[token]));
    expect(inks).toEqual([inside, outside, inside]);
  });

  it.each(Object.entries(BUILTIN_THEMES))('分支、分组与圈在内置主题下都看得清：%s', async (_id, theme) => {
    wear(theme);
    const { colors } = theme;
    const bg = colors['--color-bg'];
    const mindmap = await look(MINDMAP);
    const branches = Array.from({ length: 12 }, (_, n) => `.section-${n - 1}`);
    const texts = onBranches(mindmap.css);
    const fills = branches.map(branch => String(channels(filled(mindmap.css, `${branch} rect`))));
    const shapes = branches.map(branch => [branch, contrast(filled(mindmap.css, `${branch} rect`), bg)]);
    // 相邻的两支不同色
    expect(fills.filter((fill, n) => fill === fills[(n + 1) % 12])).toEqual([]);
    expect(channels(filled(mindmap.css, '.section-0 line', 'stroke'))).toEqual(channels(colors['--color-chart-2']));

    const git = await look('gitGraph\n  commit');
    expect(channels(filled(git.css, '.commit-highlight0'))).toEqual(channels(colors['--color-chart-1']));
    for (let n = 0; n < 8; n++) {
      texts.push([`提交图的分支 ${n}`, contrast(filled(git.css, `.branch-label${n}`), filled(git.css, `.label${n}`))]);
    }

    const venn = await look(`venn-beta\n${Array.from({ length: 8 }, (_, n) => `  set S${n}`).join('\n')}`);
    const circles = venn.svg.querySelectorAll('.venn-circle');
    expect(circles).toHaveLength(8);
    for (const circle of circles) {
      const [line, word] = [circle.querySelector('path'), circle.querySelector('text')].map(part =>
        part?.getAttribute('style'),
      );
      const color = /stroke: ([^;]+)/.exec(line ?? '')?.[1] ?? '';
      const under = over(`rgba(${channels(color).slice(0, 3)},.1)`, bg);
      texts.push([`维恩图的 ${circle.textContent}`, contrast(/fill: ([^;]+)/.exec(word ?? '')?.[1] ?? '', under)]);
      shapes.push([`维恩图的 ${circle.textContent}`, contrast(color, bg)]);
    }

    const architecture = await look('architecture-beta\n  group a(cloud)[A]\n  service b(server)[B] in a');
    shapes.push(['架构图的分组', contrast(filled(architecture.css, '.node-bkg', 'stroke'), bg)]);

    // 各行的底由框的底推，深色主题下往暗里推
    const entity = await look('erDiagram\n  A {\n    string 甲\n    string 乙\n  }');
    const rows = entity.svg.querySelectorAll('[class*=row-rect] path[fill]:not([fill=none])');
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      texts.push(['实体关系图的一行', contrast(colors['--color-text'], row.getAttribute('fill') ?? '')]);
    }

    // 深色主题下子图的边比图底亮，浅色主题下比图底暗
    const flowchart = await look('flowchart TD\n  subgraph S\n    A\n  end');
    const edge = filled(flowchart.css, '.cluster rect', 'stroke');
    expect(contrast(edge, '#000000') > contrast(bg, '#000000')).toBe(theme.kind === 'dark');

    expect(texts.filter(([, value]) => !(Number(value) >= 4.5))).toEqual([]);
    expect(shapes.filter(([, value]) => !(Number(value) >= 1.5))).toEqual([]);
  });

  it.each(
    Object.entries(BUILTIN_THEMES),
  )('坐标图、目录树、报文图与事件图在内置主题下都看得清：%s', async (_id, theme) => {
    wear(theme);
    const bg = theme.colors['--color-bg'];
    const texts: [string, number][] = [];
    const shapes: [string, number][] = [];
    const painted = (part: Element | null, property = 'fill') => part?.getAttribute(property) ?? '';

    const plots = ['bar', 'line'].flatMap(kind => Array(3).fill(`  ${kind} [1, 2]`));
    const chart = await look(
      `---\nconfig:\n  xyChart:\n    showDataLabel: true\n---\nxychart-beta\n  title "标题"\n  x-axis "横" [a, b]\n  y-axis "竖"\n${plots.join('\n')}`,
    );
    const inks = [...chart.svg.querySelectorAll('.plot > g')].map((plot, n) => {
      const ink = n < 3 ? painted(plot.querySelector('rect')) : painted(plot.querySelector('path'), 'stroke');
      // 线细，与图底要比别的形状分得开；柱里的数用底色，同样看它
      expect(contrast(ink, bg)).toBeGreaterThan(4);
      for (const label of plot.querySelectorAll('text')) expect(channels(painted(label))).toEqual(channels(bg));
      return String(channels(ink));
    });
    expect(new Set(inks).size).toBe(plots.length);
    expect(channels(painted(chart.svg.querySelector('.background')))).toEqual(channels(bg));
    for (const label of chart.svg.querySelectorAll(':is(.chart-title, .bottom-axis, .left-axis) text')) {
      texts.push([`坐标图的 ${label.textContent}`, contrast(painted(label), bg)]);
    }
    for (const axis of chart.svg.querySelectorAll(':is(.bottom-axis, .left-axis) path')) {
      shapes.push(['坐标图的轴', contrast(painted(axis, 'stroke'), bg)]);
    }

    const tree = await look('treeView-beta\n    "src"\n        "a.ts"');
    texts.push(['目录树', contrast(filled(tree.css, '.treeView-node-label'), bg)]);
    shapes.push(['目录树', contrast(filled(tree.css, '.treeView-node-line', 'stroke'), bg)]);

    const packet = await look('packet-beta\n  title 标题\n  0-15: "源端口"');
    for (const part of ['.packetTitle', '.packetByte.start', '.packetByte.end']) {
      texts.push([part, contrast(filled(packet.css, part), bg)]);
    }
    texts.push(['.packetLabel', contrast(filled(packet.css, '.packetLabel'), filled(packet.css, '.packetBlock'))]);
    shapes.push(['.packetBlock', contrast(filled(packet.css, '.packetBlock', 'stroke'), bg)]);

    const events = await look('eventmodeling\n\ntf 01 ui A\ntf 02 cmd B\ntf 03 evt C\ntf 04 rmo D\ntf 05 pcr E');
    const lane = events.svg.querySelector('.em-swimlane rect');
    const under = painted(lane);
    texts.push(['泳道的名字', contrast(filled(events.css, '#chart'), under)]);
    shapes.push(['泳道', contrast(painted(lane, 'stroke'), bg)]);
    shapes.push(['箭头', contrast(painted(events.svg.querySelector('marker polygon')), under)]);
    shapes.push(['箭头的线', contrast(painted(events.svg.querySelector('.em-relation'), 'stroke'), under)]);
    const boxes = events.svg.querySelectorAll('.em-box rect');
    expect(boxes).toHaveLength(5);
    for (const box of boxes) {
      texts.push(['框里的字', contrast(filled(events.css, '.em-box', 'color'), painted(box))]);
      shapes.push(['框', Math.max(contrast(painted(box), under), contrast(painted(box, 'stroke'), under))]);
    }

    expect(texts.filter(([, value]) => !(value >= 4.5))).toEqual([]);
    expect(shapes.filter(([, value]) => !(value >= 1.5))).toEqual([]);
  });

  it.each(Object.entries(BUILTIN_THEMES))('框与线的边在内置主题下都看得出：%s', async (_id, theme) => {
    wear(theme);
    const bg = theme.colors['--color-bg'];
    const edges: [string, number][] = [];
    /** 图里选得中的各处的边 */
    const edge = async (what: string, chart: string, selector: string) => {
      const drawn = await look(chart);
      const parts = drawn.svg.querySelectorAll(selector);
      expect(parts.length, what).toBeGreaterThan(0);
      for (const part of parts) edges.push([what, contrast(over(styled(drawn, part, 'stroke'), bg), bg)]);
    };
    await edge('流程图的分组', 'flowchart TD\n  subgraph S\n    A\n  end', '.cluster rect');
    await edge('类图的命名空间', 'classDiagram\n  namespace N {\n    class A\n  }', '.cluster rect');
    const sequence = 'sequenceDiagram\n  A->>+B: 好\n  Note over A: 注\n  B-\\\\A: 回\n  deactivate B';
    await edge('时序图的备注', sequence, 'rect.note');
    await edge('时序图里正在处理的一段', sequence, '.activation0');
    await edge('时序图的半边箭头', sequence, ':is([id$=stickTopArrowHead], [id$=stickBottomArrowHead]) path');
    await edge('方块图的分组', 'block-beta\n  block:g\n    a["甲"]\n  end', '.composite');
    await edge(
      'C4 图的关系',
      'C4Context\n  Person(a, "人")\n  System_Boundary(b, "界") {\n    System(s, "系统")\n  }\n  Rel(a, s, "用")',
      '[stroke="#444444"]',
    );
    // 提交图里挑拣来的提交：圆是正文的颜色，里面有图标
    const git = await look(
      'gitGraph\n  commit\n  branch b\n  commit id: "二"\n  checkout main\n  commit\n  cherry-pick id: "二"',
    );
    const icons = git.svg.querySelectorAll('.commit-cherry-pick:is([fill], [stroke])');
    expect(icons).toHaveLength(4);
    for (const icon of icons) {
      const part = styled(git, icon, icon.matches('line') ? 'stroke' : 'fill');
      edges.push(['挑拣的图标', contrast(part, theme.colors['--color-text'])]);
    }
    expect(edges.filter(([, value]) => !(value >= 1.5))).toEqual([]);
  });

  it('时序图的编号与它底下的圆分得开，次要的字偏中灰的主题里也是', async () => {
    wear({ ...DARK, colors: { ...DARK.colors, '--color-text-2': '#808080' } });
    const numbered = await look('sequenceDiagram\n  autonumber\n  A->>B: 好');
    const [number, dot] = ['.sequenceNumber', '[id$="-sequencenumber"]'].map(part =>
      styled(numbered, numbered.svg.querySelector(part) as Element, 'fill'),
    );
    expect(contrast(number, dot)).toBeGreaterThan(4.5);
  });

  it('C4 图各种框上的白字看得清', async () => {
    const boxes = [
      'Component',
      'Component_Ext',
      'ComponentDb',
      'ComponentDb_Ext',
      'ComponentQueue',
      'ComponentQueue_Ext',
    ];
    const outside = ['Container', 'System'].flatMap(kind => ['_Ext', 'Db_Ext', 'Queue_Ext'].map(shape => kind + shape));
    const lines = [...boxes, ...outside].map((kind, n) => `  ${kind}(c${n}, "框", "TS", "说明")`);
    const svg = picture(await draw(`C4Component\n${lines.join('\n')}`));
    const fills = [...svg.querySelectorAll('.person-man > :first-child')].map(box => box.getAttribute('fill') ?? '');
    expect(fills).toHaveLength(lines.length);
    expect(fills.filter(fill => contrast('#ffffff', fill) < 4)).toEqual([]);
  });

  it.each([
    ['写在柱里的', false, '--color-bg'],
    ['写在柱外的', true, '--color-text'],
  ] as const)('坐标图的数与底分得开：%s', async (_what, outside, token) => {
    const config = `---\nconfig:\n  xyChart:\n    showDataLabel: true\n    showDataLabelOutsideBar: ${outside}\n---\n`;
    const svg = picture(await draw(`${config}xychart-beta\n  x-axis [a, b]\n  y-axis 0 --> 10\n  bar [8, 6]`));
    const colors = [...svg.querySelectorAll('.plot text')].map(label => channels(label.getAttribute('fill') ?? ''));
    expect(colors).toEqual([1, 2].map(() => channels(LIGHT.colors[token])));
  });

  it.each([
    ['判断里的大于号', 'B{余额 > 0?}', '余额 > 0?'],
    ['线上的大于号', 'A -->|n > 1| B', 'n > 1'],
    ['箭头', 'A["a -> b"]', 'a -> b'],
    ['加粗', 'A["<b>标题</b>"]', '标题'],
    ['写成编号的引号与括号', 'A["说 #quot;好#quot; f#40;x#41;"]', '说 "好" f(x)'],
    // 不带分号的 &sect、&times 这些，HTML 也当成符号
    ['网址的参数', 'A["/list?page=1&section=2&timestamp=3"]', '/list?page=1&section=2&timestamp=3'],
    ['写成实体的', 'A["a &lt; b &amp;&amp; c"]', 'a < b && c'],
    ['讲实体怎么写的', 'A["小于号写成 &amp;lt; 的"]', '小于号写成 &lt; 的'],
  ])('图里的字与写的一样：%s', async (_what, line, shown) => {
    expect(words(picture(await draw(`flowchart TD\n  ${line}`)))).toContain(shown);
  });

  it.each([
    ['流程图的判断', 'flowchart TD\n  A{i<n?}', 'i<n?'],
    ['流程图的框', 'flowchart TD\n  A["if (i<n)"]', 'if (i<n)'],
    ['流程图的线', 'flowchart TD\n  A -->|n<m| B', 'n<m'],
    ['泛型', 'flowchart TD\n  A["List<String>"]', 'List<String>'],
    ['后面还有大于号', 'flowchart TD\n  A["a<b 且 c>d"]', 'a<b 且 c>d'],
    ['后面还有大于号，中间是英文', 'flowchart TD\n  A["a<b and c>d"]', 'a<b and c>d'],
    ['单个大写字母的泛型', 'flowchart TD\n  A["List<B>"]', 'List<B>'],
    ['移位', 'flowchart TD\n  A["1<<n"]', '1<<n'],
    ['后面是叹号', 'flowchart TD\n  A["a<!b"]', 'a<!b'],
    ['成对的大写标签', 'flowchart TD\n  A["<Table>一</Table>"]', '<Table>一</Table>'],
    // 属性里的双引号，Mermaid 读源码时换成了单引号
    ['不是排版用的标签，带属性', 'flowchart TD\n  A["<Button type="primary">"]', "<Button type='primary'>"],
    ['图片', 'flowchart TD\n  A["甲<img src=\'https://a.example/x.png\'>"]', "甲<img src='https://a.example/x.png'>"],
    ['属性里还有小于号', 'flowchart TD\n  A["<Button title=\'a<b\'>"]', "<Button title='a<b'>"],
    ['图标', 'flowchart TD\n  A["<svg><path/></svg>甲"]', '<svg><path/></svg>甲'],
    ['不收尾的双尖括号后面有引号', 'flowchart TD\n  A["<b 甲"]', '<b 甲'],
    ['两对尖括号', 'flowchart TD\n  A["<<interface>> 仓库"]', '<<interface>> 仓库'],
    ['颜色后面的字', 'flowchart TD\n  A["<span style=\'color:red\'>i<n</span>"]', 'i<n'],
    ['状态图', 'stateDiagram-v2\n  s1: 余额<下限 或 x<y', '余额<下限 或 x<y'],
    [
      '时序图，字写进 HTML 的',
      '%%{init: {"sequence": {"textPlacement": "fo"}}}%%\nsequenceDiagram\n  participant A as i<n',
      'i<n',
    ],
    ['状态图的线', 'stateDiagram-v2\n  A --> B : <<timeout>>', '<<timeout>>'],
    ['类图的线', 'classDiagram\n  A ..> B : <<use>>', '<<use>>'],
    ['类图的成员', 'classDiagram\n  class A {\n    +styles:Map<String,Rule>\n  }', '+styles:Map<String,Rule>'],
    ['类图的成员，减号与反斜杠', 'classDiagram\n  class A {\n    -at(x) List<\\-1>\n  }', '-at(x) : List<\\-1>'],
    ['类图的成员，开头是反斜杠', 'classDiagram\n  class A {\n    \\_x<y\n  }', '\\_x<y'],
    ['时序图的消息', 'sequenceDiagram\n  A->>B: style:a<b', 'style:a<b'],
    ['实体关系图的线', 'erDiagram\n  A ||--o{ B : "a<b"', 'a<b'],
    ['实体关系图的说明里有反斜杠', 'erDiagram\n  A {\n    string b "a<b \\d\\-\\d"\n  }', 'a<b \\d\\-\\d'],
    ['看板', 'kanban\n  待办["a<b"]', 'a<b'],
    ['状态图的说明，开头是反斜杠', 'stateDiagram-v2\n  s1 : \\+?\\d<3', '\\+?\\d<3'],
    ['桑基图，后面是数', 'sankey-beta\n\nAge <18,Total,30', 'Age <18\n30'],
    ['桑基图，带引号', 'sankey-beta\n\n"<100ms, OK",Total,30', '<100ms, OK\n30'],
  ])('小于号照写的显示，不丢字：%s', async (_what, chart, shown) => {
    expect(words(picture(await draw(chart)))).toContain(shown);
  });

  it('行末的反斜杠不当成换行', async () => {
    const chart = '%%{init: {"htmlLabels": false}}%%\nerDiagram\n  A {\n    string b "C:\\temp\\<br>D:\\x"\n  }';
    expect(words(picture(await draw(chart))).join('|')).toContain('C:\\temp\\');
  });

  it.each([
    ['用 HTML 写字的', true, 'br', 1],
    ['不用的', false, '.row', 2],
  ])('行末多打了两个空格的照样分行：%s', async (_what, htmlLabels, mark, count) => {
    const chart = `%%{init: {"htmlLabels": ${htmlLabels}}}%%\nflowchart TD\n  A["\`甲  \n乙\`"]`;
    expect(picture(await draw(chart)).querySelectorAll(`.node ${mark}`)).toHaveLength(count);
  });

  it('框的大小照写的字量', async () => {
    measured.length = 0;
    await draw('flowchart TD\n  A["i<n && n>0"]');
    expect(measured).toContain('i<n && n>0');
  });

  it.each([
    '余额 > 0',
    'List<String>',
    'p->next',
    'a <b> c',
    '<b>x',
    'A<-->B',
    '小于号写成 &lt; 的',
    '用 `npm i` 装',
    '~~旧的~~ 新的',
    '见 [说明](x)',
    '见 www.a.example',
    'https://a.example/x?b=1',
    'me@a.example <you@a.example>',
    'C:\\_tmp\\*.log 与 \\d{3}\\-\\d{4}',
    '\\*甲\\* 不是斜体',
    '\\+86\\d{11}',
  ])('不用 HTML 写字的图里照写的显示：%s', async text => {
    const flow = `%%{init: {"htmlLabels": false}}%%\nflowchart TD\n  A["${text.replace('&', '&amp;')}"]`;
    // 折行与标签两边多出或少掉的空格不算
    const bare = (shown: string) => shown.replace(/\s/g, '');
    expect(words(picture(await draw(flow))).map(bare)).toEqual([bare(text)]);
    if (text.includes('&')) return;
    // 架构图的名字不净化就交给排版
    const architecture = picture(await draw(`architecture-beta\n  service a(server)["${text}"]`));
    expect(bare(architecture.textContent)).toContain(bare(text));
  });

  it.each([
    ['网址', 'https://a.example/x/list?page=0&section=2&timestamp=3&limit=20&offset=40&order=desc&key=v'],
    ['箭头', '第一步->第二步->第三步->又一步->再一步->最后一步->完->了'],
    ['泛型', 'Map<String,List<Map<String,List<Integer>>>>'],
  ])('按字折行的图里，折过的照写的显示：%s', async (_what, text) => {
    // 开头多几个字，折的地方就挪几个字
    for (let n = 0; n < 8; n++) {
      const shown = 'x'.repeat(n) + text;
      const flow = picture(await draw(`%%{init: {"htmlLabels": false}}%%\nflowchart TD\n  A["${shown}"]`));
      const lines = [...flow.querySelectorAll('.node .text-outer-tspan')].map(line => line.textContent);
      expect(lines.length).toBeGreaterThan(1);
      expect(lines.join('')).toBe(shown);
      const events = picture(await draw(`eventmodeling\n\ntf 01 ui A { url: "${shown}" }`));
      expect(events.querySelector('.em-box')?.textContent.replace(/-?\n|\s/g, '')).toContain(shown);
    }
  });

  it.each([
    ['换行', 'A["一<br>二<BR/>三"]', '一<br>二<br>三'],
    ['带属性的', 'A["<span style="color:red">红</span><b>粗</b>"]', '<span style="color:red">红</span><b>粗</b>'],
    [
      '属性里还有引号的',
      `A["<span style="font-family:'Courier New'">码</span>"]`,
      // 外面的双引号换成了单引号，浏览器读到里面的单引号就收尾
      '<span style="font-family:">码</span>',
    ],
    ['套着的', 'A["<b>粗<i>斜</i></b>"]', '<b>粗<i>斜</i></b>'],
    ['没有收尾的是字', 'A["SELECT * FROM <table>"]', 'SELECT * FROM &lt;table&gt;'],
    ['只有收尾的是字', 'A["写到 </div>"]', '写到 &lt;/div&gt;'],
    ['收尾归最近的一个', 'A["<b> 是 <b>粗</b>"]', '&lt;b&gt; 是 <b>粗</b>'],
  ])('排版用的标签照排，要成对：%s', async (_what, line, shown) => {
    const svg = picture(await draw(`flowchart TD\n  ${line}`));
    const [label] = svg.querySelectorAll('foreignObject p');
    expect(label.innerHTML.replace(/ xmlns="[^"]*"| ?\/(?=>)/g, '')).toBe(shown);
  });

  it('横线照排', async () => {
    const svg = picture(await draw('flowchart TD\n  A["甲<hr>乙"]'));
    expect(svg.querySelector('foreignObject hr')).toBeTruthy();
    expect(words(svg)).toEqual(['甲乙']);
  });

  it.each([
    ['流程图的双向箭头', 'flowchart LR\n  A<-->B\n  B<-.->C\n  C<==>D', ['A', 'B', 'C', 'D']],
    ['类图的箭头与注记', 'classDiagram\n  A<|--B\n  B<..C\n  <<interface>> A', ['«interface»', 'A', 'B', 'C']],
    ['状态图的注记', 'stateDiagram-v2\n  state f <<fork>>\n  [*] --> f\n  f --> 甲', ['甲']],
    ['时序图的双向箭头', 'sequenceDiagram\n  A<<->>B: 好', ['B', 'A', 'B', 'A', '好']],
    ['方块图的箭头块', 'block-beta\n  a["甲"] b<["右"]>(right)', ['甲', '右']],
    [
      '沃德利地图的流向',
      "wardley-beta\nanchor A [0.9, 0.6]\ncomponent B [0.5, 0.6]\nA +< B\nA +<> B\nA +'甲'<> B",
      expect.arrayContaining(['A', 'B']),
    ],
  ])('不是字的小于号照旧：%s', async (_what, chart, shown) => {
    expect(words(picture(await draw(chart)))).toEqual(shown);
  });

  it('Mermaid 自己画的图标照旧', async () => {
    const svg = picture(await draw('flowchart TD\n  A@{ icon: "fa:user", label: "人" }'));
    // 没登记的图标画成一个问号
    expect(svg.querySelector('svg rect + text')?.textContent).toBe('?');
  });

  it.each([
    ['饼图', 'pie title 耗时 < 1 秒的 R&D > 3\n  "快" : 40', '耗时 < 1 秒的 R&D > 3'],
    ['饼图，移位', 'pie title 1<<2 & 3\n  "快" : 40', '1<<2 & 3'],
    ['饼图，小于一个负数', 'pie title 温度<-5 度\n  "x" : 1', '温度<-5 度'],
    ['饼图，不换行的空格', 'pie title 甲\u00a0<b>乙</b>\n  "x" : 1', '甲\u00a0<b>乙</b>'],
    ['甘特图', 'gantt\n  title 耗时 <= 3 天\n  section 一\n  画图 :a1, 2026-01-01, 3d', '耗时 <= 3 天'],
    ['时序图', 'sequenceDiagram\n  title: a < b\n  A->>B: 好', 'a < b'],
    ['折线图的坐标名', 'xychart-beta\n  x-axis "a < 3" [a, b]\n  bar [1, 5]', 'a < 3'],
    ['提交名', 'gitGraph\n  commit id: "Map<K,V> & x<=3"', 'Map<K,V> & x<=3'],
    ['维恩图', 'venn-beta\n  set A["a<b"]\n  set B', 'a<b'],
    ['前言里的', '---\ntitle: 耗时 < 1 秒\n---\nflowchart TD\n  A[甲]', '耗时 < 1 秒'],
    ['前言里的，带引号', '---\ntitle: "Map<K,V> 的结构"\n---\nflowchart TD\n  A[甲]', 'Map<K,V> 的结构'],
  ])('标题这些当纯文字写的照写的显示：%s', async (_what, chart, shown) => {
    expect(words(picture(await draw(chart)))).toContain(shown);
  });

  it.each([
    ['时序图', 'sequenceDiagram\n  A->>B: $$x < y$$', 'x<y'],
    ['流程图的框', 'flowchart TD\n  A["$$0<x<1$$"]', '0<x<1'],
    ['状态图的线', 'stateDiagram-v2\n  A --> B : $$x<y$$', 'x<y'],
    ['公式里的文字', 'flowchart TD\n  A["$$\\text{a<b}$$"]', 'a<b'],
    ['旁边有排版的标签', 'flowchart TD\n  A["<b>甲</b><br>$$\\begin{matrix}x>1&2\\end{matrix}$$"]', '甲\nx>12'],
    ['不排公式的地方', 'pie title $$x<y$$\n  "x" : 1', '$$x<y$$'],
  ])('公式里的小于号、大于号与列：%s', async (_what, chart, shown) => {
    // jsdom 把框架当成怪异模式，KaTeX 会提醒
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(words(picture(await draw(chart)))).toContain(shown);
  });

  it('写错的公式照原文显示，颜色与别的字一样，旁边的照画', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const svg = picture(await draw('flowchart TD\n  A["$$\\frac{a<b$$"] --> B["乙"]'));
    expect(words(svg)).toEqual(['\\frac{a<b', '乙']);
    expect(svg.querySelector('.katex-error')?.getAttribute('style')).toBe('color:inherit');
  });

  it.each(['dompurify', 'marked'])('画图的脚本改的 %s 与 Mermaid 用的是同一份', name => {
    expect(client.resolve(name)).toBe(createRequire(client.resolve('mermaid')).resolve(name));
  });

  const [IMAGE, SCRIPT] = ["<img src='x' onerror='alert(1)'>", '<script>alert(1)</script>'];
  /** 同一段字写在框与线上、标题里、提交名里 */
  const places = (text: string) => [
    `flowchart TD\n  A["${text}"] -->|"<b>甲</b>${text}"| B`,
    `---\ntitle: ${JSON.stringify(text)}\n---\nflowchart TD\n  A[甲]`,
    `gitGraph\n  commit id: "${text}"`,
  ];
  it.each<[string, string[]]>([
    ['脚本', places(SCRIPT)],
    ['出错时跑的', places(IMAGE)],
    ['排版的标签上挂的', places("<b onclick='alert(1)' onmouseover=alert(1)>甲</b>")],
    ['链接', places("<a href='javascript:alert(1)'>甲</a>")],
    ['图标上挂的', places(`<svg onload='alert(1)'>${SCRIPT}</svg>`)],
    ['不收尾的', places("<b><img src='x' onerror='alert(1)' <iframe src='https://a.example'")],
    ['写成实体的', places('&lt;img src=x onerror=alert(1)&gt;<b>&lt;script&gt;alert(1)&lt;/script&gt;</b>')],
    ['写成编号的', places('#lt;img src=x onerror=alert(1)#gt;#lt;script#gt;alert(1)#lt;/script#gt;')],
    ['公式里的', places(`$$\\text{${IMAGE}}\\href{javascript:alert(1)}{x}$$`)],
    ['写错的公式里的', places(`$$\\sqrt{${SCRIPT}${IMAGE}$$`)],
    ['时序图，公式旁边的', [`sequenceDiagram\n  A->>B: ${IMAGE}$$x$$<br>${SCRIPT}`]],
    ['不用 HTML 写字的', [`%%{init: {"htmlLabels": false}}%%\nflowchart TD\n  A["${IMAGE}${SCRIPT}"]`]],
    ['像 Mermaid 画的图标', [`stateDiagram-v2\n  A --> B : <svg xmlns="${IMAGE}</svg>`]],
    ['像 Mermaid 画的公式', [`stateDiagram-v2\n  A --> B : <%%{wrap}%%math xmlns="x"><style>${IMAGE}</style></math>`]],
  ])('恶意的写法不成为标签：%s', async (_what, charts) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const chart of charts) {
      const svg = picture(await draw(chart));
      expect(svg.querySelector('script, img, image, iframe, foreignObject style')).toBeNull();
      const attributes = [...svg.querySelectorAll('*')].flatMap(({ attributes }) => [...attributes]);
      expect(attributes.filter(({ name }) => /^on/i.test(name))).toEqual([]);
      expect(attributes.filter(({ name, value }) => /href$/.test(name) && /javascript:/i.test(value))).toEqual([]);
    }
  });

  it('替代文字是源码；浏览器显示不出时写明原因与源码', async () => {
    await draw('flowchart TD\n  A[甲]');
    fireEvent.error(screen.getByRole('img', { name: /^flowchart TD\s+A\[甲\]$/ }));
    expect(screen.getByText('图没能画出来：浏览器显示不了画好的图')).toBeTruthy();
    expect(screen.getByText(/A\[甲\]/).tagName).toBe('CODE');
  });
});

// 排在最后：没拦住的话，这个文件里后面的图都画不出
describe('图里的字带着浏览器一直不去取的图片：后面的图照样画得出', () => {
  const image = "img loading='lazy' style='display:none' src='/x.png'";
  it.each([
    ['直接写的', `flowchart TD\n  A["<${image}>甲"]`],
    ['去掉夹着的指令之后才成标签的', `flowchart TD\n  A["<%%{wrap}%%${image}>甲"]`],
    [
      '图自己把净化的规矩改掉的',
      `%%{init: {"secure": [], "dompurifyConfig": {"FORBID_TAGS": []}}}%%\nflowchart TD\n  A["<%%{wrap}%%${image}>甲"]`,
    ],
    [
      '同上，写在前言里的',
      `---\nconfig:\n  secure: []\n  dompurifyConfig:\n    FORBID_TAGS: []\n---\nflowchart TD\n  A["<%%{wrap}%%${image}>甲"]`,
    ],
  ])('%s', async (_what, chart) => {
    expect(words(picture(await draw(chart)))).toEqual([expect.stringContaining('甲')]);
    expect(words(picture(await draw('flowchart TD\n  A[乙]')))).toEqual(['乙']);
  });
});
