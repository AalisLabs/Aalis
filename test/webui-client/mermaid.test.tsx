// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Markdown } from '../../packages/plugin-webui-client/src/markdown/Markdown.js';
import { serveMermaid } from './mermaid-frame.js';

// ════════════════════════════════════════════════════════════
// Mermaid 图（真的 Mermaid，跑在画图的框架里）：图的源码不可信，自带的样式、链接与图片地址都不进页面，画的途中也不进；画好的
// 当一张图片显示，合 XML 的写法，带着图里的字、大小与页面的字体，替代文字是源码。
// jsdom 不排版，也没有 Mermaid 在框架里用的几样：补上量尺寸的几个方法与规整样式的样式表；要画布的图（思维导图、架构图）画不了
// ════════════════════════════════════════════════════════════

const MERMAID = readFileSync(
  `${import.meta.dirname}/../../packages/plugin-webui-client/node_modules/mermaid/dist/mermaid.min.js`,
  'utf-8',
);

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
  Object.assign(view, { TextEncoder, structuredClone, CSSStyleSheet: PlainStyleSheet });
  Object.assign(view.SVGElement.prototype, {
    getBBox: () => ({ x: 0, y: 0, width: 40, height: 20 }),
    getComputedTextLength: () => 40,
  });
  const script = view.document.createElement('script');
  script.textContent = MERMAID;
  view.document.body.append(script);
});

const FONT = '"占位黑体", sans-serif';
beforeAll(() => {
  document.body.style.fontFamily = FONT;
});
afterAll(() => {
  document.body.removeAttribute('style');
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
  const src = view.querySelector('.markdown-mermaid > img')?.getAttribute('src') ?? '';
  expect(src).toMatch(/^data:image\/svg\+xml,/);
  const xml = decodeURIComponent(src.slice(src.indexOf(',') + 1));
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
    onTestFinished(() => root.removeAttribute('style'));

    const slices = Array.from({ length: 8 }, (_, n) => `  "第 ${n} 块" : 10`).join('\n');
    const pie = picture(await draw(`pie\n${slices}`));
    const fills = [...pie.querySelectorAll('path.pieCircle')].map(slice => slice.getAttribute('fill'));
    expect(fills).toEqual([...charts, ...charts.slice(0, 2)]);
    const look = pie.querySelector('style')?.textContent;
    expect(look).toContain('.pieCircle{stroke:#00000a;stroke-width:2px;opacity:1;}');
    expect(look).toContain('.pieOuterCircle{stroke:#00000a;');
    expect(look).toMatch(/\.slice\{[^}]*fill:#00000a;/);

    const gantt = picture(await draw('gantt\n  section 一\n  画图 :done, a1, 2026-01-01, 3d'));
    expect(gantt.querySelector('style')?.textContent).toMatch(/\.done3\{[^}]*fill:#00000b;/);
  });

  it.each([
    ['判断里的大于号', 'B{余额 > 0?}', '余额 > 0?'],
    ['线上的大于号', 'A -->|n > 1| B', 'n > 1'],
    ['箭头', 'A["a -> b"]', 'a -> b'],
    ['加粗', 'A["<b>标题</b>"]', '标题'],
    ['写成编号的引号与括号', 'A["说 #quot;好#quot; f#40;x#41;"]', '说 "好" f(x)'],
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
    ['收尾的标签', 'flowchart TD\n  A["写到 </html>"]', '写到 </html>'],
    ['不是排版用的标签，属性带双引号', 'flowchart TD\n  A["<Button type="primary">"]', '<Button type="primary">'],
    ['状态图', 'stateDiagram-v2\n  s1: 余额<下限 或 x<y', '余额<下限 或 x<y'],
    ['类图的线', 'classDiagram\n  A --> B : i<n', 'i<n'],
    ['实体关系图的线', 'erDiagram\n  A ||--o{ B : "a<b"', 'a<b'],
    ['看板', 'kanban\n  待办["a<b"]', 'a<b'],
    ['图片', 'flowchart TD\n  A["甲<img src=\'https://a.example/x.png\'>"]', "甲<img src='https://a.example/x.png'>"],
  ])('小于号后面紧跟字母的照写的显示，不丢字：%s', async (_what, chart, shown) => {
    expect(words(picture(await draw(chart)))).toContain(shown);
  });

  it.each([
    ['换行', 'A["一<br>二<BR/>三"]', '一<br>二<br>三'],
    ['带属性的', 'A["<span style="color:red">红</span><b>粗</b>"]', '<span style="color:red">红</span><b>粗</b>'],
  ])('排版用的标签照排：%s', async (_what, line, shown) => {
    const svg = picture(await draw(`flowchart TD\n  ${line}`));
    const [label] = svg.querySelectorAll('foreignObject p');
    expect(label.innerHTML.replace(/ xmlns="[^"]*"| ?\/(?=>)/g, '')).toBe(shown);
  });

  it.each([
    ['流程图的双向箭头', 'flowchart LR\n  A<-->B\n  B<-.->C\n  C<==>D', ['A', 'B', 'C', 'D']],
    ['类图的箭头与注记', 'classDiagram\n  A<|--B\n  B<..C\n  <<interface>> A', ['«interface»', 'A', 'B', 'C']],
    ['状态图的注记', 'stateDiagram-v2\n  state f <<fork>>\n  [*] --> f\n  f --> 甲', ['甲']],
    ['时序图的双向箭头', 'sequenceDiagram\n  A<<->>B: 好', ['B', 'A', 'B', 'A', '好']],
    ['方块图的箭头块', 'block-beta\n  a["甲"] b<["右"]>(right)', ['甲', '右']],
  ])('不是字的小于号照旧：%s', async (_what, chart, shown) => {
    expect(words(picture(await draw(chart)))).toEqual(shown);
  });

  it.each([
    ['饼图', 'pie title 耗时 < 1 秒的 R&D > 3\n  "快" : 40', '耗时 < 1 秒的 R&D > 3'],
    ['饼图，移位', 'pie title 1<<2 & 3\n  "快" : 40', '1<<2 & 3'],
    ['甘特图', 'gantt\n  title 耗时 <= 3 天\n  section 一\n  画图 :a1, 2026-01-01, 3d', '耗时 <= 3 天'],
    ['时序图', 'sequenceDiagram\n  title: a < b\n  A->>B: 好', 'a < b'],
    ['折线图的坐标名', 'xychart-beta\n  x-axis "a < 3" [a, b]\n  bar [1, 5]', 'a < 3'],
    ['提交名', 'gitGraph\n  commit id: "a < b"', 'a < b'],
  ])('标题这些当纯文字写的，里面有小于号的照写的显示：%s', async (_what, chart, shown) => {
    expect(words(picture(await draw(chart)))).toContain(shown);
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
