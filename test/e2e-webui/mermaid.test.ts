import puppeteer, { type Browser, type Page } from 'puppeteer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleFrame } from '../webui-client/mermaid-frame.js';

// ════════════════════════════════════════════════════════════
// 画图的脚本放进真的浏览器：看不清的字、看不见的线与点换一种颜色。字与线底下是什么颜色要真的排版才知道，jsdom 里验不了
// ════════════════════════════════════════════════════════════

const [PAPER, INK, NUMBER] = ['rgb(16, 16, 16)', 'rgb(238, 238, 238)', 'rgb(18, 52, 86)'];
/** 图底与正文色正中间的一种 */
const MIDDLE = 'rgb(127, 127, 127)';
/** 正文色的字，外面描一圈图底的颜色：写成 SVG 的 */
const RINGED = `${INK}，描 ${PAPER} 3px round`;
/** 同上，写成 HTML 的：八个方向各一份影子 */
const SHADOWED = `${INK}，描 ${[
  '1px 0px',
  '0.7px 0.7px',
  '0px 1px',
  '-0.7px 0.7px',
  '-1px 0px',
  '-0.7px -0.7px',
  '0px -1px',
  '0.7px -0.7px',
]
  .map(offset => `${PAPER} ${offset} 0px`)
  .join(', ')}`;
/** 浅底的一套，线色与正文色不同 */
const LIGHT = { paper: 'rgb(255, 255, 255)', ink: 'rgb(17, 17, 17)', line: 'rgb(68, 68, 68)' };
const CONFIG = {
  startOnLoad: false,
  theme: 'base',
  // 事件图框里的字没有另定颜色，跟着这一项
  themeCSS: `& { color: ${INK} }`,
  themeVariables: {
    darkMode: true,
    background: PAPER,
    primaryColor: '#222222',
    primaryTextColor: INK,
    secondaryColor: '#222222',
    tertiaryColor: '#181818',
    textColor: INK,
    lineColor: INK,
    noteBkgColor: '#222222',
    noteTextColor: INK,
    sequenceNumberColor: NUMBER,
    xyChart: {
      backgroundColor: PAPER,
      dataLabelColor: PAPER,
      xAxisLabelColor: INK,
      yAxisLabelColor: INK,
      plotColorPalette: '#5aa9ff',
    },
  },
};

let browser: Browser;
let page: Page;
/** 开一页，prepare 之后放进画图的脚本 */
async function open(prepare = () => {}): Promise<Page> {
  const opened = await browser.newPage();
  // 与画图的框架一样不是怪异模式：怪异模式里表格不跟着外面的字色
  await opened.setContent('<!doctype html>');
  await opened.evaluate(prepare);
  await opened.addScriptTag({ content: bundleFrame() });
  return opened;
}
beforeAll(async () => {
  browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--no-proxy-server'] });
  page = await open();
}, 60_000);
afterAll(async () => {
  const closing = browser?.close().catch(() => {});
  await Promise.race([closing, new Promise(resolve => setTimeout(resolve, 10_000).unref())]);
  browser?.process()?.kill('SIGKILL');
}, 30_000);

/**
 * 画一张图：各段字与分数线的颜色、描的一圈或写着的影子，时序图圈出的一段的底，parts 指的各处填什么颜色、有没有投影，它们的边、线头与线尾的
 * 箭头（边与填）是什么颜色
 */
const look = (
  chart: string,
  parts = 'none',
  { paper, ink, line } = { paper: PAPER, ink: INK, line: INK },
): Promise<{ colors: Record<string, string>; band?: string; fills: string[]; filters: string[]; strokes: string[] }> =>
  page.evaluate(
    async (source, config, paper, ink, parts) => {
      const { mermaid } = window as unknown as { mermaid: { render(...args: unknown[]): Promise<string> } };
      const picture = document.createElement('div');
      picture.innerHTML = await mermaid.render(source, config, paper, ink);
      document.body.append(picture);
      const colors = [...picture.querySelectorAll('svg :not(style, annotation)')]
        .map(element => {
          const written = [...element.childNodes].some(node => node instanceof Text && node.data.trim());
          const { color, fill, paintOrder, stroke, strokeWidth, strokeLinejoin, textShadow } =
            getComputedStyle(element);
          const [shown, ring] =
            element instanceof SVGElement
              ? [fill, paintOrder === 'stroke' && `${stroke} ${strokeWidth} ${strokeLinejoin}`]
              : [color, textShadow !== 'none' && textShadow];
          return [
            element.matches('mfrac') ? '分数线' : written && element.textContent?.trim(),
            ring ? `${shown}，描 ${ring}` : shown,
          ];
        })
        .filter(([name]) => name);
      const band = picture.querySelector('rect.rect');
      const fill = band ? getComputedStyle(band).fill : undefined;
      const fills = [...picture.querySelectorAll(parts)].map(part => getComputedStyle(part).fill);
      const filters = [...picture.querySelectorAll(parts)].map(part => getComputedStyle(part).filter);
      const strokes = [...picture.querySelectorAll(parts)].flatMap(line => {
        const { stroke, markerStart, markerEnd } = getComputedStyle(line);
        const arrows = [markerStart, markerEnd].flatMap(end => {
          const arrow = picture.querySelector(`[id="${/#([^"]+)/.exec(end)?.[1]}"] *`);
          return arrow ? [getComputedStyle(arrow).stroke, getComputedStyle(arrow).fill] : [];
        });
        return [stroke, ...arrows];
      });
      picture.remove();
      return { colors: Object.fromEntries(colors), band: fill, fills, filters, strokes };
    },
    chart,
    { ...CONFIG, themeVariables: { ...CONFIG.themeVariables, background: paper, textColor: ink, lineColor: line } },
    paper,
    ink,
    parts,
  );

/** 换一页做一件事，做完关掉。prepare 在取画图的脚本之前先跑 */
async function onPage(work: () => Promise<void>, prepare?: () => void): Promise<void> {
  const usual = page;
  page = await open(prepare);
  try {
    await work();
  } finally {
    await page.close();
    page = usual;
  }
}

/** 画一张图花多少毫秒 */
async function timed(chart: string): Promise<number> {
  const from = performance.now();
  await look(chart);
  return performance.now() - from;
}

const HAND = '%%{init: {"look": "handDrawn"}}%%\n';
/** 线与图底分不开 */
const DARK = '%%{init: {"themeVariables": {"lineColor": "#111111"}}}%%\n';
/** 一条线，下面隔着一段是一个没有底的框 */
const WIDE =
  'flowchart LR\n  A --- B\n  C[名字很长很长很长的一个框]\n  style C fill:none\n  linkStyle 0 stroke:#ffffff';
const barChart = (outside: boolean) =>
  `---\nconfig:\n  xyChart:\n    showDataLabel: true\n    showDataLabelOutsideBar: ${outside}\n---\nxychart-beta\n  x-axis [a, b]\n  y-axis 0 --> 10\n  bar [8.4, 6]`;

describe('看不清的字换一种颜色', () => {
  it.each<[string, string, Record<string, string>]>([
    [
      '只写了浅的底',
      'flowchart TD\n  A[甲] --> B[乙] --> C[丙]\n  style A fill:#e1f5fe\n  style B fill:#1a237e',
      { 甲: PAPER, 乙: INK, 丙: INK },
    ],
    [
      '底是几句合起来定的',
      'flowchart TD\n  classDef default fill:#263238\n  A[甲] --> B[乙]:::hot\n  classDef hot fill:#ffeb3b',
      { 甲: INK, 乙: PAPER },
    ],
    [
      '字与底都写了',
      'flowchart TD\n  A[甲] --> B[乙]\n  style A fill:#4CAF50,color:#ffffff\n  style B fill:#ffeb3b,color:#ffffff',
      { 甲: 'rgb(255, 255, 255)', 乙: PAPER },
    ],
    [
      '字与底写在样式类里，字写成 SVG 的',
      '%%{init: {"htmlLabels": false}}%%\nflowchart TD\n  classDef hot fill:#ffeb3b,color:#ffffff\n  A[甲]:::hot --> B[乙]',
      { 甲: PAPER, 乙: INK },
    ],
    [
      '只写了字的颜色',
      'flowchart TD\n  A["<span style=\'color: navy\'>甲</span>"] --> B[乙]\n  style B color:#ffcc00',
      { 甲: INK, 乙: 'rgb(255, 204, 0)' },
    ],
    [
      '底在字所在的框外面一层：分组的名字换，分组里的框自己有底',
      'flowchart TD\n  subgraph S[组]\n    A[甲]\n  end\n  style S fill:#fff3cd',
      { 组: PAPER, 甲: INK },
    ],
    [
      '半透明的叠在图底上看',
      'flowchart TD\n  A[甲] --> B[乙] --> C[丙]\n  style A fill:#ffffff,fill-opacity:0.1\n  style B fill:#ffffff,opacity:0.1\n  style C fill:#ffffffe6',
      { 甲: INK, 乙: INK, 丙: PAPER },
    ],
    [
      '写了不透明度的框，字也跟着淡：照淡了之后的看',
      'flowchart TD\n  A[甲]:::done\n  classDef done fill:#4CAF50,opacity:0.9',
      { 甲: PAPER },
    ],
    [
      '半透明的框套在浅的分组里',
      'flowchart TD\n  subgraph S[组]\n    A[甲]\n  end\n  style S fill:#ffffff\n  style A fill:#ffffff1a',
      { 组: PAPER, 甲: PAPER },
    ],
    [
      '淡得换哪种颜色都看不清的：写的颜色淡了之后在图底上看不清，也换',
      'flowchart TD\n  A[甲]:::faint --> B[乙]:::old\n  classDef faint fill:#ffffff,opacity:0.3\n  classDef old fill:#fff3e0,color:#e65100,opacity:0.6',
      { 甲: SHADOWED, 乙: SHADOWED },
    ],
    [
      '同上，单独给里面几个字写的颜色',
      `flowchart TD\n  A["旧的接口<br><span style='color:#e65100'>已经停用</span>"]:::old\n  classDef old fill:#fff3e0,opacity:0.6`,
      { 已经停用: SHADOWED },
    ],
    [
      '淡得换哪种颜色都看不清的，写的颜色比正文色还清楚：不换',
      'flowchart TD\n  A[做完的]:::done\n  classDef done fill:#4CAF50,color:#ffffff,opacity:0.5',
      { 做完的: SHADOWED.replace(INK, 'rgb(255, 255, 255)') },
    ],
    [
      '图自己写了影子的，影子不是底',
      'flowchart TD\n  A[甲]:::hot --> B["<span style=\'text-shadow:1px 1px 2px #999\'>乙</span>"]\n  classDef hot fill:#ffeb3b,text-shadow:1px 1px 2px #888\n  style B fill:#e1f5fe',
      { 甲: `${PAPER}，描 rgb(136, 136, 136) 1px 1px 2px`, 乙: `${PAPER}，描 rgb(153, 153, 153) 1px 1px 2px` },
    ],
    [
      '写成透明的照旧',
      'flowchart TD\n  A[甲] --> B[乙]\n  style A color:transparent',
      { 甲: 'rgba(0, 0, 0, 0)', 乙: INK },
    ],
    ['框不盖着字的不算：两个框挨着', 'flowchart LR\n  A[甲] --> B[乙]\n  style A fill:#ffffff', { 甲: PAPER, 乙: INK }],
    [
      '手绘的样子，底是一道道斜线，之间露着图底',
      `${HAND}flowchart TD\n  subgraph S[组]\n    A[甲]\n  end\n  B[乙] --> C[丙]\n  style S fill:#fff3cd\n  style B fill:#a0a0a0`,
      { 组: SHADOWED.replace(INK, 'rgb(231, 231, 231)'), 甲: SHADOWED, 乙: SHADOWED, 丙: INK },
    ],
    [
      '手绘的圆，字不用 HTML 写的：描边的一层也填了色，盖着斜线',
      '%%{init: {"look": "handDrawn", "htmlLabels": false}}%%\nflowchart TD\n  A((智能客服)):::c\n  classDef c fill:#ffeb3b,stroke:#000000,stroke-width:4px',
      { 智能客服: PAPER },
    ],
    [
      '线上的字：底是写在 HTML 上的',
      '%%{init: {"themeVariables": {"edgeLabelBackground": "#ffffff"}}}%%\nflowchart TD\n  A[甲] -->|线| B[乙]',
      { 线: PAPER, 甲: INK, 乙: INK },
    ],
    [
      '整个标签是一个链接：当图片显示时，链接的字色跟着外面一层',
      "flowchart TD\n  A[\"<a href='https://a.example/x'>甲</a>\"]\n  B[\"<a href='https://a.example/x' style='color:#1a237e'>乙</a>\"]\n  C[\"<a href='https://a.example/x'>丙</a>\"]\n  style A fill:#e1f5fe\n  style B fill:#e1f5fe",
      { 甲: PAPER, 乙: 'rgb(26, 35, 126)', 丙: INK },
    ],
    ['实体关系图', 'erDiagram\n  甲 {\n    string 乙\n  }\n  style 甲 fill:#e1f5fe', { 甲: PAPER }],
    ['方块图', 'block-beta\n  a["甲"] b["乙"]\n  style a fill:#e1f5fe', { 甲: PAPER }],
    ['维恩图的圈是半透明的', 'venn-beta\n  set A["甲"]\n  set B["乙"]\n  style A fill:#000000', { 甲: INK }],
    [
      '饼图的扇区：深浅差得多的，外框叠着就算可能压着',
      '%%{init: {"themeVariables": {"pie1": "#ffffff", "pie2": "#222222", "pieSectionTextColor": "#eeeeee"}}}%%\npie\n  "甲" : 35\n  "乙" : 65',
      { '35%': RINGED, '65%': INK },
    ],
    ['坐标图里的数，写在柱外的', barChart(true), { '8.4': INK }],
    ['事件图的框是浅的', 'eventmodeling\n\ntf 01 ui CartUI\ntf 02 cmd AddItem', { CartUI: PAPER, AddItem: PAPER }],
    [
      '公式整个换',
      'flowchart TD\n  A["$$\\frac{a}{b}$$"]\n  style A fill:#e1f5fe',
      { a: PAPER, b: PAPER, 分数线: PAPER },
    ],
    [
      '公式里单独写了颜色的一截',
      'flowchart TD\n  A["$$\\textcolor{#111111}{\\frac{a}{b}}+\\textcolor{red}{c}+d$$"]',
      { a: INK, b: INK, 分数线: INK, c: 'rgb(255, 0, 0)', d: INK },
    ],
    ['公式里单独垫了底的一截，旁边的不跟着换', 'flowchart TD\n  A["$$a+\\colorbox{white}{b}$$"]', { a: INK, b: PAPER }],
    [
      '框里套着的字',
      'flowchart TD\n  A["<span style=\'font-size:20px\'>大</span>小"]\n  style A fill:#e1f5fe',
      { 大: PAPER },
    ],
    [
      '表格里一格的底',
      'flowchart TD\n  A["<table><tr><td bgcolor=\'yellow\'><b>甲</b></td><td>乙</td></tr></table>"]',
      { 甲: PAPER, 乙: INK },
    ],
    [
      '横过两个点，中间一条缝露着图底：没有哪一个把它整个装着',
      'quadrantChart\n  智能客服系统升级: [0.5, 0.5] radius: 2\n  甲: [0.45, 0.472] radius: 30, color: #ff9800\n  乙: [0.6, 0.472] radius: 12, color: #ff9800',
      { 智能客服系统升级: RINGED },
    ],
    [
      '几行字上下伸出圆形的框',
      'flowchart LR\n  A(("用户<br>登录<br>成功")) --> B(("甲<br>乙<br>丙<br>丁"))\n  style A fill:#fff9c4,color:#000\n  style B fill:#fff9c4',
      { 用户登录成功: SHADOWED, 甲乙丙丁: SHADOWED },
    ],
    [
      '同上，在方块图里',
      'block-beta\n  a(("用户<br>登录<br>成功<br>完毕"))\n  style a fill:#fff9c4',
      { 用户登录成功完毕: SHADOWED.replace(INK, 'rgb(231, 231, 231)') },
    ],
    [
      '描了一圈的，写的颜色在图底上看得清就留着',
      'flowchart LR\n  A(("用户<br>登录<br>成功"))\n  style A fill:#fff9c4,color:#ff9800',
      { 用户登录成功: SHADOWED.replace(INK, 'rgb(255, 152, 0)') },
    ],
    [
      '描了一圈的，里面单独写了颜色、在图底上看得清的照写的',
      'flowchart LR\n  A(("用户<br><b>登录</b><br><span style=\'color:lime\'>成功</span>"))\n  style A fill:#fff9c4,color:#ff9800',
      { 登录: SHADOWED.replace(INK, 'rgb(255, 152, 0)'), 成功: SHADOWED.replace(INK, 'rgb(0, 255, 0)') },
    ],
    [
      '垫着渐变的，底是什么说不准',
      'flowchart TD\n  A["<div style=\'background:linear-gradient(white,snow);color:black\'>甲</div>"] --> B["<div style=\'background:linear-gradient(white,snow);color:black\'>乙</div>"]\n  style B fill:#ffffff',
      { 甲: SHADOWED, 乙: SHADOWED },
    ],
    [
      '描了一圈的，字的颜色写成半透明的：叠在那一圈上看',
      'flowchart TD\n  A["<div style=\'background:linear-gradient(white,snow);color:rgba(238,238,238,0.35)\'>甲</div>"]',
      { 甲: SHADOWED.replace(INK, 'rgba(238, 238, 238, 0.35)') },
    ],
    [
      '两层半透明的底叠着',
      "flowchart TD\n  A[\"<div style='background:rgba(255,255,255,0.36)'><b style='background:rgba(255,255,255,0.36)'>甲</b></div>\"]",
      { 甲: PAPER },
    ],
    [
      '行内的一层垫着底，字在它里面的 inline-block 里：照样垫着',
      "flowchart TD\n  A[\"<b style='background:white'><span style='display:inline-block'>甲</span></b>\"] --> B[\"<b style='background:white'><span style='display:inline-block'><span style='display:block'>乙</span></span></b>\"]",
      { 甲: PAPER, 乙: PAPER },
    ],
    [
      '同上，里面是 inline-flex',
      "flowchart TD\n  A[\"<b style='background:white'><span style='display:inline-flex'>甲</span></b>\"]",
      { 甲: PAPER },
    ],
    [
      '同上，里面有四行：底只画在一行下面',
      "flowchart TD\n  A[\"<span style='background:white'><span style='display:inline-block'>甲甲<br>乙乙<br>丙丙<br>丁丁</span></span>\"]",
      { 甲甲乙乙丙丙丁丁: SHADOWED },
    ],
    [
      '同上，里面竖排着两块：底只画在头一块下面',
      "flowchart TD\n  A[\"<span style='background:white'><span style='display:inline-flex;flex-direction:column'><b>标题</b><b>说明</b></span></span>\"]",
      { 标题: PAPER, 说明: INK },
    ],
    [
      '同上，里面是表格的一格',
      "flowchart TD\n  A[\"<b style='background:white'><span style='display:table-cell'>甲</span></b>\"]",
      { 甲: PAPER },
    ],
    [
      '进度条：字比垫着底的一截长',
      'flowchart TD\n  A["<div style=\'width:30%;background:white\'>已完成30%</div>"]',
      { '已完成30%': SHADOWED },
    ],
    [
      '底是照字色写的，字换了颜色，底跟着变',
      "flowchart TD\n  A[\"<b style='color:rgb(60,60,60);background:currentColor'>甲<i style='color:rgb(230,230,230)'>乙</i></b>\"]",
      { 乙: PAPER },
    ],
    [
      '公式后半截伸到框外：整个描一圈，里面单独写了颜色的也是',
      'flowchart TD\n  A["<span style=\'position:relative;left:40px\'>$$\\textcolor{#1a237e}{c}+a+b$$</span>"]\n  style A fill:#ffffff',
      { c: SHADOWED, a: SHADOWED, b: SHADOWED },
    ],
    [
      '写成 HTML 的字，上半截在框外面',
      'flowchart TD\n  A["<span style=\'position:relative;top:-25px\'>智能客服系统</span>"]\n  style A fill:#ffffff',
      { 智能客服系统: SHADOWED },
    ],
    [
      '两个像素粗的线从字上穿过，与字一样亮',
      'sequenceDiagram\n  %%{init: {"themeVariables": {"actorLineColor": "#eeeeee"}}}%%\n  participant A\n  participant B\n  participant C\n  A->>C: 从中间那条线上穿过去的一句话',
      { 从中间那条线上穿过去的一句话: RINGED },
    ],
    [
      '粗线从字底下弯过去，字在它弯进去的一侧',
      `flowchart LR\n${[1, 2, 3].map(n => `  A --> B${n}[名字长一点的框${n}]:::n --> C`).join('\n')}\n  A --- C\n  classDef n fill:none\n  linkStyle 6 stroke:#ffffff,stroke-width:126px`,
      { 名字长一点的框3: SHADOWED },
    ],
    [
      '从字上穿过的线看不见，换了颜色：照换了之后的看',
      'sequenceDiagram\n  %%{init: {"themeVariables": {"actorLineColor": "#111111"}}}%%\n  participant A\n  participant B\n  participant C\n  A->>C: 从中间那条线上穿过去的一句话',
      { 从中间那条线上穿过去的一句话: RINGED },
    ],
    ['旁边一条粗线压过来，盖住后半截', `${WIDE},stroke-width:200px`, { 名字很长很长很长的一个框: SHADOWED }],
    [
      '写在字上的底：行内的，叠着的，跟着字淡的',
      "flowchart TD\n  A[\"<span style='background:#ffffff'>甲</span>\"]\n  B[\"<span style='background:#ffffff'><span style='background:#222222'>乙</span></span>\"]\n  C[\"<span style='opacity:0.7;background:#969696'>丙</span>\"]",
      { 甲: PAPER, 乙: INK, 丙: PAPER },
    ],
    ['整个压在象限图的点上的名字', 'quadrantChart\n  甲: [0.5, 0.5] radius: 30, color: #ffffff', { 甲: PAPER }],
    ['压着的点自己也换了颜色的', 'quadrantChart\n  甲: [0.5, 0.5] radius: 30, color: #1a1a1a', { 甲: PAPER }],
    [
      '一头压在旁边的点上、一头在外面：图底与正文色都有一头看不清',
      'quadrantChart\n  智能客服系统: [0.3, 0.6]\n  甲: [0.26, 0.575] radius: 8',
      { 智能客服系统: RINGED },
    ],
    [
      '上半截压在自己的点上、下半截在外面',
      'quadrantChart\n  主题: [0.7, 0.25] radius: 12, color: #ff9800',
      { 主题: RINGED },
    ],
    ['上半截只有中间压着自己的点', 'quadrantChart\n  智能客服系统: [0.3, 0.6] radius: 8', { 智能客服系统: RINGED }],
    [
      '中间压着旁边的小点',
      'quadrantChart\n  智能客服系统: [0.3, 0.6]\n  推荐引擎升级: [0.3, 0.575]',
      { 智能客服系统: RINGED },
    ],
    [
      '只有右上角压着旁边的点',
      'quadrantChart\n  智能客服: [0.5, 0.5]\n  甲: [0.529, 0.5] radius: 12, color: #ffffff',
      { 智能客服: RINGED },
    ],
    [
      '只有左上角压着旁边的点',
      'quadrantChart\n  智能客服: [0.5, 0.5]\n  甲: [0.471, 0.5] radius: 12, color: #ffffff',
      { 智能客服: RINGED },
    ],
    [
      '写成 HTML 的字，一头在框里、一头在外面',
      'flowchart TD\n  A["<span style=\'position:relative;left:60px\'>智能客服系统</span>"]\n  style A fill:#ffffff',
      { 智能客服系统: SHADOWED },
    ],
    [
      '同上，框是半透明的，伸在外面的是另一头',
      'flowchart TD\n  A["<span style=\'position:relative;left:-60px\'>智能客服系统</span>"]\n  style A fill:#ffffffe6',
      { 智能客服系统: SHADOWED },
    ],
    [
      '没有底、边很粗的框套在浅的分组里：盖不住分组的底',
      'flowchart TD\n  subgraph S[组]\n    A[甲]\n  end\n  style S fill:#ffffff\n  style A fill:none,stroke:#eeeeee,stroke-width:4px',
      { 甲: PAPER },
    ],
    [
      '描了一圈的里面单独写了颜色的字：压着的是那一圈',
      "flowchart TD\n  A[\"<span style='position:relative;left:60px'><b style='color:#1a237e'>智能</b>客服系统</span>\"]\n  style A fill:#ffffff",
      { 智能: SHADOWED },
    ],
  ])('%s', async (_what, source, expected) => {
    expect((await look(source)).colors).toMatchObject(expected);
  });
});

describe('看得清的照原样', () => {
  it.each<[string, string, Record<string, string>]>([
    ['没写颜色的', 'flowchart TD\n  A[the style guide] -->|线| B[乙]', { 线: INK, 乙: INK }],
    ['写了深的底', 'flowchart TD\n  A[甲]\n  style A fill:#1a237e,stroke:#f00', { 甲: INK }],
    [
      '时序图的一组只写了名字',
      'sequenceDiagram\n  box 用户端\n    participant A as 甲\n  end\n  A->>A: 好',
      { 甲: INK, 好: INK },
    ],
    [
      '手绘的样子，边写得很粗：边不是底',
      `${HAND}flowchart TD\n  A[甲] --> B[乙]\n  classDef b fill:#1a237e,stroke:#fff,stroke-width:4px\n  class A,B b`,
      { 甲: INK, 乙: INK },
    ],
    [
      '手绘的样子里只有边、没有底的',
      `${HAND}flowchart TD\n  A@{ shape: brace, label: "甲" }\n  style A stroke:#fff`,
      { 甲: INK },
    ],
    ['时序图的编号在线端的圆里', 'sequenceDiagram\n  autonumber\n  A->>B: 好', { 1: NUMBER, 好: INK }],
    ['时序图的话压着正在处理的那根竖条', 'sequenceDiagram\n  A->>+B: 好\n  B->>B: 自己\n  deactivate B', { 自己: INK }],
    [
      '线上的字：底写在行内的一层，里面是块，浏览器不垫在它下面',
      '%%{init: {"themeVariables": {"edgeLabelBackground": "#ffffff"}}}%%\nerDiagram\n  A ||--o{ B : "有"',
      { 有: INK },
    ],
    [
      '状态图里装着别的状态的：标题一条与下半截的底不一样',
      'stateDiagram-v2\n  classDef k fill:#ffffff\n  state S {\n    甲\n  }\n  class S k',
      { S: INK, 甲: INK },
    ],
    ['坐标图里的数，写在柱里的', barChart(false), { '8.4': PAPER }],
    [
      '一个像素粗的线从字上穿过：盖不住多少笔画',
      '%%{init: {"themeVariables": {"quadrantInternalBorderStrokeFill": "#eeeeee"}}}%%\nquadrantChart\n  智能客服: [0.5, 0.8] radius: 2',
      { 智能客服: INK },
    ],
    ['旁边的粗线淡得看不见', `${WIDE},stroke-width:200px,opacity:0.1`, { 名字很长很长很长的一个框: INK }],
    [
      '边很粗的小圆，里面只有一个窄的字',
      'flowchart LR\n  A((1))\n  style A fill:#1a237e,stroke:#eeeeee,stroke-width:4px',
      { 1: INK },
    ],
    [
      '没有底的框，边很粗：字在里面，边碰不着它',
      'flowchart LR\n  A[甲]\n  style A fill:none,stroke:#eeeeee,stroke-width:4px',
      { 甲: INK },
    ],
    [
      '压扁成一条线的框：照样画得出',
      'flowchart TD\n  A([甲]) --> B[乙]\n  style A fill:#ffffff,scale:0 1',
      { 乙: INK },
    ],
    [
      '左右两边的点碰不着的',
      'quadrantChart\n  甲: [0.5, 0.3] radius: 2\n  乙: [0.4, 0.28] radius: 8, color: #ffffff\n  丙: [0.6, 0.28] radius: 8, color: #ffffff',
      { 甲: INK },
    ],
    ['半透明的框分两层画，描边的一层不又叠一遍', 'flowchart TD\n  A([甲])\n  style A fill:#ffffff80', { 甲: INK }],
    [
      '旁边的点碰不着，碰着的只是它的边',
      'quadrantChart\n  智能客服: [0.5, 0.4] radius: 2\n  甲: [0.56, 0.38] color: #ffffff, radius: 2, stroke-color: #101010, stroke-width: 30px',
      { 智能客服: INK },
    ],
    [
      '手绘的维恩图：圈把字整个围在里面',
      `${HAND}venn-beta\n  set A["甲"]\n  set B["乙"]\n  union A,B["丙"]`,
      { 甲: INK, 乙: INK, 丙: INK },
    ],
    ['一层套一层的半透明的底', 'treemap-beta\n"一层"\n    "甲": 10\n    "乙": 20', { 一层: INK, 甲: INK }],
    [
      '两层很淡的底叠着',
      "flowchart TD\n  A[\"<div style='background:rgba(255,255,255,0.1)'><b style='background:rgba(255,255,255,0.1)'>甲</b></div>\"]",
      { 甲: INK },
    ],
    [
      '一段字与它自己的底一起淡',
      'flowchart TD\n  A["<b style=\'color:rgb(40,40,40);opacity:0.32;background:white\'>甲</b>"]',
      { 甲: 'rgb(40, 40, 40)' },
    ],
    [
      '行内的一层淡了、垫着底，里面是块：底不垫在它下面',
      "flowchart TD\n  A[\"<b style='background:white;opacity:0.9'><span style='display:block'>甲</span></b>\"]",
      { 甲: INK },
    ],
  ])('%s', async (_what, source, expected) => {
    expect((await look(source)).colors).toMatchObject(expected);
  });

  const WHITE = 'rgb(255, 255, 255)';
  it.each<[string, string, number]>([
    ['一段字', "<b style='color:white;background:#d32f2f'>停用</b>", 0.85],
    ['淡两回的一段字', "<span style='color:white;background:#d32f2f'>停用</span>", 0.9],
    ['单独淡的一段字', "<b style='color:white;opacity:0.7;background:#555555'>停用</b>", 1],
    ['表格的一格', "<table><tr><td bgcolor='#d32f2f'><font color='white'>停用</font></td></tr></table>", 0.85],
  ])('浅色主题里淡了的框，字与它自己的底一起淡：%s', async (_what, label, opacity) => {
    const source = `flowchart LR\n  A["${label}"]:::k\n  classDef k fill:#ffffff,opacity:${opacity}`;
    expect((await look(source, 'none', LIGHT)).colors).toEqual({ 停用: WHITE });
  });

  it('淡得哪种颜色都看不大清的，换了、描一圈都更不清楚', async () => {
    const label = "<b style='color:white;background:#111111'>停用</b>";
    const source = `flowchart LR\n  A["${label}"]:::k\n  classDef k fill:#ffffff,opacity:0.6`;
    expect((await look(source, 'none', { ...LIGHT, paper: 'rgb(240, 240, 240)' })).colors).toEqual({ 停用: WHITE });
  });
});

describe('看不见的线与它的箭头换一种颜色', () => {
  const EDGE = '.flowchart-link';
  const [RED, FAINT, WHITE] = ['rgb(255, 0, 0)', 'rgb(68, 68, 68)', 'rgb(255, 255, 255)'];
  const C4 = 'C4Context\n  Person(a, "用户")\n  System(s, "系统")\n';
  /** 写了底的分组，里面三步 */
  const STEPS = '  subgraph S[组]\n    A --> B --> C\n  end\n  style S fill:#fff\n';
  it.each<[string, string, string, string[]]>([
    ['一头有箭头的', 'flowchart TD\n  A --> B\n  linkStyle 0 stroke:#111', EDGE, [INK, INK, INK]],
    ['两头都有的', 'flowchart TD\n  A <--> B\n  linkStyle 0 stroke:#111', EDGE, [INK, INK, INK, INK, INK]],
    ['直着横过去的', 'flowchart LR\n  A --- B\n  linkStyle 0 stroke:#111', EDGE, [INK]],
    [
      '颜色写在样式类里的',
      'flowchart TD\n  A e1@--> B\n  classDef dim stroke:#111\n  class e1 dim',
      EDGE,
      [INK, INK, INK],
    ],
    ['C4 图的关系', `${C4}  Rel(a, s, "用")\n  UpdateRelStyle(a, s, "red", "#111")`, 'line', [INK, INK, INK]],
    [
      'C4 图的第二条关系，是弯的',
      `${C4}  Rel(s, a, "回")\n  Rel(a, s, "用")\n  UpdateRelStyle(a, s, "red", "#111")`,
      'path[marker-end]',
      [INK, INK, INK],
    ],
    [
      'C4 图往回指的，箭头只在线头',
      `${C4}  Rel(s, a, "回")\n  Rel_Back(a, s, "用")\n  UpdateRelStyle(a, s, "red", "#111")`,
      'path[marker-start]',
      [INK, INK, INK],
    ],
    [
      '方块图里没有箭头的，落在写了底的分组里',
      'block-beta\n  columns 1\n  block:g\n    columns 3\n    c space d\n  end\n  c --- d\n  style g fill:#fff',
      EDGE,
      [PAPER],
    ],
    [
      '时序图里自己给自己、没有箭头的',
      'sequenceDiagram\n  %%{init: {"themeVariables": {"signalColor": "#111111"}}}%%\n  A->A: 好',
      'path.messageLine0',
      [INK],
    ],
    [
      '战略图里 Mermaid 写死成黑的虚线',
      'wardley-beta\ntitle 茶\nanchor A [0.9, 0.6]\ncomponent B [0.4, 0.3]\nA -> B',
      'line[stroke-dasharray]',
      [INK, INK, INK],
    ],
    [
      '没写颜色，落在写了底的分组里',
      'flowchart TD\n  subgraph S[组]\n    A --- B\n  end\n  style S fill:#fff',
      EDGE,
      [PAPER],
    ],
    [
      '没写颜色，压在浅一点的底上看得见、很淡的：换掉不丢意思',
      'flowchart TD\n  subgraph S[组]\n    A --- B\n  end\n  style S fill:#aaa',
      EDGE,
      [PAPER],
    ],
    [
      '分组里外两条线共用一种箭头，只换分组里的',
      'flowchart TD\n  C --> D\n  subgraph S[组]\n    A --> B\n  end\n  style S fill:#fff',
      EDGE,
      [INK, INK, INK, PAPER, PAPER, PAPER],
    ],
    ...['TB', 'BT', 'LR', 'RL', 'TB 手绘', 'BT 手绘', 'LR 手绘', 'RL 手绘'].map(
      (how): [string, string, string, string[]] => [
        `一头在写了底的分组里、一头在外面：图底与正文色都有一头看不见，${how}`,
        `${how.endsWith('手绘') ? HAND : ''}flowchart ${how.slice(0, 2)}\n  C --> A\n  subgraph S[组]\n    A\n  end\n  style S fill:#fff`,
        EDGE,
        [MIDDLE, MIDDLE, MIDDLE],
      ],
    ),
    [
      '手绘的样子，底写淡了的斜线不跟着淡',
      `${HAND}flowchart TD\n  subgraph S[组]\n    A --- B\n  end\n  classDef pale fill:#fff,fill-opacity:0.1\n  class S pale`,
      EDGE,
      [PAPER],
    ],
    [
      '绕过分组里别的框连进来的，只有开头一截在外面',
      `flowchart TD\n  U --> C\n  U --> A\n${STEPS}`,
      EDGE,
      [MIDDLE, MIDDLE, MIDDLE, MIDDLE, MIDDLE, MIDDLE, PAPER, PAPER, PAPER, PAPER, PAPER, PAPER],
    ],
    [
      '手绘的样子，来回描两遍的线，只有末尾一截在外面',
      `%%{init: {"look": "handDrawn", "handDrawnSeed": 1}}%%\nflowchart TD\n  U --> A\n${STEPS}  C --> U`,
      '.flowchart-link[data-id=L_C_U_0]',
      [MIDDLE, MIDDLE, MIDDLE],
    ],
    [
      '两条线各换各的：外面的，与连进写了底的分组的',
      `${DARK}flowchart TD\n  C --> D\n  C --> A\n  subgraph S[组]\n    A\n  end\n  style S fill:#fff`,
      EDGE,
      [INK, INK, INK, MIDDLE, MIDDLE, MIDDLE],
    ],
    ['类图里没有箭头的', `${DARK}classDiagram\n  A -- B`, 'path.relation', [INK]],
    [
      '类图的线，箭头空心的照旧空心',
      'classDiagram\n  namespace N {\n    class A\n    class B\n  }\n  A <|-- B\n  %%{init: {"themeVariables": {"lineColor": "#111111"}}}%%',
      'path.relation',
      [INK, INK, 'rgba(0, 0, 0, 0)'],
    ],
    [
      '维恩图的圈，边与底写的是一种颜色',
      'venn-beta\n  set A["甲"]\n  set B["乙"]\n  style A fill:#111\n  style B fill:#f00',
      '.venn-circle path',
      [INK, RED],
    ],
    [
      '手绘样子的维恩图：圈里一道道淡的是底',
      `${HAND}venn-beta\n  set A["甲"]\n  style A fill:#111`,
      '.venn-circle path',
      ['rgba(17, 17, 17, 0.3)', INK],
    ],
  ])('%s', async (_what, source, lines, expected) => {
    expect((await look(source, lines)).strokes).toEqual(expected);
  });

  it.each<[string, string, string, string[]]>([
    ['看得见的', 'flowchart TD\n  A --> B\n  linkStyle 0 stroke:#f00', EDGE, [RED, RED, RED]],
    [
      '看板里标优先级的，颜色就是它的意思',
      '%%{init: {"themeVariables": {"background": "#0000cc"}}}%%\nkanban\n  todo[待办]\n    t1[写稿]@{ priority: "Low" }',
      '.node line',
      ['rgb(0, 0, 255)'],
    ],
    [
      '有一截看不见，换哪个都更看不见的',
      'flowchart TD\n  subgraph S[组]\n    A\n  end\n  subgraph T[组]\n    B\n  end\n  A --> B\n  style S fill:#808080\n  style T fill:#d8d8d8\n  linkStyle 0 stroke:#fff',
      EDGE,
      [WHITE, WHITE, WHITE],
    ],
    [
      'C4 图的框填了与线一样的颜色：箭头在框外面',
      `${C4}  BiRel(a, s, "用")\n  UpdateRelStyle(a, s, "red", "#eee")\n  UpdateElementStyle(a, $bgColor="#eee")\n  UpdateElementStyle(s, $bgColor="#eee")`,
      'line',
      [INK, 'none', INK, 'none', INK],
    ],
    ['实体关系图里填了底的圆圈', 'erDiagram\n  A |o--o{ B : 有', '.relationshipLine', [INK, INK, WHITE, INK, WHITE]],
    ['写了颜色，淡一点、看得见的', 'flowchart LR\n  A --- B\n  linkStyle 0 stroke:#444', EDGE, [FAINT]],
    ['写成透明的', 'flowchart LR\n  A --- B\n  linkStyle 0 stroke:transparent', EDGE, ['rgba(0, 0, 0, 0)']],
    [
      '浅的分组里套着一层深的、有一点透的',
      'flowchart TD\n  subgraph T[外]\n    subgraph S[里]\n      A --- B\n    end\n  end\n  style T fill:#fff\n  style S fill:#000000e6',
      EDGE,
      [INK],
    ],
    [
      '斜着连出圆形的框：圆外面、外框里面的一截压着图底',
      'block-beta\n  columns 3\n  a(("名字很长很长的一个框")) space b\n  space:3\n  c space d\n  a --- d\n  style a fill:#ffffff',
      EDGE,
      [INK],
    ],
    [
      '在没有底、边很粗的分组里：边不是底',
      'flowchart TD\n  subgraph S[组]\n    A --- B\n  end\n  style S fill:none,stroke:#eeeeee,stroke-width:4px',
      EDGE,
      [INK],
    ],
    [
      '底下是写了底的分组，看得见的',
      'flowchart TD\n  subgraph S[组]\n    A --- B\n  end\n  style S fill:#fff\n  linkStyle 0 stroke:#111',
      EDGE,
      ['rgb(17, 17, 17)'],
    ],
    [
      '手绘的样子，填在框里的一道道不是线',
      '%%{init: {"look": "handDrawn"}}%%\nflowchart TD\n  A[甲]\n  style A fill:#111',
      '.rough-node path:first-of-type',
      ['rgb(17, 17, 17)'],
    ],
  ])('照写的：%s', async (_what, source, lines, expected) => {
    expect((await look(source, lines)).strokes).toEqual(expected);
  });

  it.each([
    [
      '雷达图的轴',
      'radar-beta\n  axis a["快"], b["省"], c["稳"], d["美"], e["全"]\n  curve x["甲"]{4, 2, 3, 5, 3}',
      '.radarAxisLine',
      5,
    ],
    [
      '战略图的连线',
      'wardley-beta\ntitle 茶\ncomponent A [0.79, 0.61]\ncomponent B [0.38, 0.82]\ncomponent C [0.43, 0.35]\nA -> B\nA -> C',
      '.wardley-link',
      2,
    ],
  ])('没写颜色、看得清的照界面的线色：%s', async (_what, source, lines, count) => {
    expect((await look(source, lines, LIGHT)).strokes).toEqual(Array(count).fill(LIGHT.line));
  });

  it('看不见的一截占全长的 8%，在哪一处都看得出', async () => {
    const steps = Array<string>(17).fill('  A->>B: 好');
    for (const n of steps.keys()) {
      const band = steps.with(n, `  rect ${FAINT}\n  ${steps[n]}\n  end`).join('\n');
      const lifelines = `sequenceDiagram\n  %%{init: {"themeVariables": {"actorLineColor": "${FAINT}"}}}%%\n${band}`;
      expect((await look(lifelines, '.actor-line')).strokes, `第 ${n + 1} 句`).toEqual([INK, INK]);
    }
  });
});

it.each<[string, string, string[]]>([
  ['看不见的', '甲: [0.3, 0.6] color: #1a1a1a', [INK]],
  ['看得见的照写的', '甲: [0.3, 0.6] color: #ff0000', ['rgb(255, 0, 0)']],
  ['写在同一处的两个，互相不算底', '甲: [0.3, 0.6]\n  乙: [0.3, 0.6]', [INK, INK]],
  [
    '底是它所在的那一格的',
    '甲: [0.7, 0.7] color: #eeeeee\n  %%{init: {"themeVariables": {"quadrant1Fill": "#eeeeee"}}}%%',
    [PAPER],
  ],
])('象限图的点：%s', async (_what, points, expected) => {
  expect((await look(`quadrantChart\n  ${points}`, '.data-point circle')).fills).toEqual(expected);
});

describe('填着界面线色、里面没有字的小形状照线一样换', () => {
  /** 状态图起点的圆、分叉的横条 */
  const PARTS = '.state-start, [id*=state-bar] path:first-child';
  const STATES = 'state bar <<fork>>\n  [*] --> bar\n  bar --> A\n  bar --> B';
  const PALE = `stateDiagram-v2\n  classDef k fill:#a9a9a9\n  state S {\n  ${STATES}\n  }\n  class S k`;

  it.each([
    ['在写了底的状态里，看得见、看不清', PALE, PAPER],
    ['看得清的照原样', `stateDiagram-v2\n  ${STATES}`, INK],
  ])('%s', async (_what, source, expected) => {
    expect((await look(source, PARTS)).fills).toEqual([expected, expected]);
  });

  it('手绘的样子，填的是一道道斜线', async () => {
    const chart = `${HAND}flowchart TD\n  subgraph S[组]\n    bar@{shape: fork} --> A[甲]\n  end\n  style S fill:#a9a9a9`;
    expect((await look(chart, '[id*=flowchart-bar] path:first-child')).strokes).toEqual([PAPER]);
  });

  it('里面有字的框不是', async () => {
    const c4 =
      'C4Context\n  System_Boundary(b, "界") {\n    System(s, "甲")\n  }\n  UpdateElementStyle(b, $bgColor="#888888")\n  UpdateElementStyle(s, $bgColor="#777777")';
    const line = 'rgb(119, 119, 119)';
    expect((await look(c4, '.person-man rect', { paper: PAPER, ink: INK, line })).fills).toEqual([line]);
    // 手绘的两层圈，里面一层压在外面一层上，填的是同一种颜色
    const rings = `${HAND}flowchart TD\n  A(((甲)))\n  style A fill:#eeeeee`;
    expect((await look(rings, '.rough-node path:first-child')).strokes).toEqual([INK, INK]);
  });

  it('单独写了颜色的不是', async () => {
    const chart =
      'flowchart TD\n  subgraph S[组]\n    a@{shape: bolt} --> B[乙]\n  end\n  style S fill:#a9a9a9\n  style a fill:#b0b0b0';
    expect((await look(chart, '[id*=flowchart-a] path:first-child')).fills).toEqual(['rgb(176, 176, 176)']);
  });
});

it('浅色主题：伸出深的框的字用正文色，描一圈图底的颜色；淡的线从字上穿过的照原样', async () => {
  const round = 'flowchart LR\n  A(("用户<br>登录<br>成功"))\n  style A fill:#1a237e,color:#fff';
  expect((await look(round, 'none', LIGHT)).colors).toEqual({
    用户登录成功: SHADOWED.replace(INK, LIGHT.ink).replaceAll(PAPER, LIGHT.paper),
  });
  const crossed =
    'sequenceDiagram\n  %%{init: {"themeVariables": {"actorLineColor": "#cccccc"}}}%%\n  participant A\n  participant B\n  participant C\n  A->>C: 从中间那条线上穿过去的一句话';
  expect((await look(crossed, 'none', LIGHT)).colors).toMatchObject({ 从中间那条线上穿过去的一句话: LIGHT.ink });
});

it('一截压在深的框上，上面盖着一层淡的底：叠了之后哪一截更亮会倒过来', async () => {
  const chart =
    'flowchart TD\n  A["<span style=\'position:relative;left:60px;background:rgba(255,255,255,0.5)\'>智能客服系统</span>"]\n  style A fill:#0000ff';
  const theme = { paper: 'rgb(75, 75, 75)', ink: 'rgb(255, 255, 255)', line: 'rgb(255, 255, 255)' };
  expect((await look(chart, 'none', theme)).colors).toEqual({ 智能客服系统: theme.paper });
});

it('饼图：扇区装得下的百分数照写的，窄得装不下的描一圈', async () => {
  const blocks = { pie1: '#5aa9ff', pie2: '#3cc8b4', pie3: '#e8b44c', pie4: '#a89bff', pieOpacity: '1' };
  const themeVariables = { ...blocks, pieSectionTextColor: PAPER, pieStrokeColor: PAPER };
  const pie = async (...shares: number[]) => {
    const parts = shares.map(n => `  "第${n}" : ${n}`).join('\n');
    return (await look(`%%{init: ${JSON.stringify({ themeVariables })}}%%\npie\n${parts}`)).colors;
  };
  expect(await pie(45, 30, 24, 1)).toMatchObject({ '45%': PAPER, '30%': PAPER, '24%': PAPER, '1%': RINGED });
  // 四角都在旁边的一块里，正中间不在
  expect(await pie(99, 1)).toMatchObject({ '99%': PAPER, '1%': RINGED });
});

it('窗口窄、图缩小了画的：字与线的粗细照缩小之后的算', () =>
  onPage(async () => {
    await page.setViewport({ width: 390, height: 844 });
    const steps = Array.from({ length: 24 }, (_, n) => `  n${n}((第${n}步)) --> n${n + 1}((第${n + 1}步))`);
    const round = `flowchart LR\n${steps.join('\n')}\n  n2(("用户<br>登录<br>成功"))\n  style n2 fill:#fff9c4`;
    expect((await look(round)).colors).toMatchObject({ 用户登录成功: SHADOWED, 第3步: INK });
    const apart = `${WIDE},stroke-width:60px\n  B --- ${steps.map((_, n) => `m${n}`).join(' --- ')}`;
    expect((await look(apart)).colors).toMatchObject({ 名字很长很长很长的一个框: INK });
  }));

it('边写成极细的虚线：不把画图拖慢', async () => {
  const boxes = Array.from({ length: 20 }, (_, n) => `    n${n}[字${n}]:::k`).join('\n');
  const chart = `flowchart TD\n  subgraph S[组]\n${boxes}\n  end\n  classDef k fill:transparent\n  style S fill:#ffffff,stroke:#000,stroke-width:4px`;
  const usual = await timed(chart);
  expect(await timed(`${chart},stroke-dasharray:0.005 0.005`)).toBeLessThan(usual + 1500);
});

it('几千个点叠在一处：只碰着一角的不去问围没围着', () =>
  onPage(
    async () => {
      const count = 1000;
      await look(`quadrantChart\n${'a:[0.5,0.5]\n'.repeat(count)}`);
      // 每个点自己要问的几次，不是每段字乘每个点
      expect(await page.evaluate(() => (window as unknown as { asked: number }).asked)).toBeLessThan(count * 10);
    },
    () => {
      const { isPointInFill } = SVGGeometryElement.prototype;
      Object.assign(window, { asked: 0 });
      SVGGeometryElement.prototype.isPointInFill = function (point) {
        (window as unknown as { asked: number }).asked++;
        return isPointInFill.call(this, point);
      };
    },
  ));

it('手绘的样子：分组填的斜线有几千段，不逐处问它围没围着', () =>
  onPage(
    async () => {
      const chart = `${HAND}flowchart TD\n  subgraph S[组]\n    A[甲] --> B[乙]\n  end\n  style S fill:#fff3cd`;
      expect((await look(chart)).colors).toMatchObject({ 甲: SHADOWED });
      expect(await page.evaluate(() => 'asked' in window)).toBe(false);
    },
    () => {
      const { isPointInFill } = SVGGeometryElement.prototype;
      SVGGeometryElement.prototype.isPointInFill = function (point) {
        if (this.matches('.cluster path:first-child')) Object.assign(window, { asked: true });
        return isPointInFill.call(this, point);
      };
    },
  ));

it('半透明的底去掉投影，不透明的留着', async () => {
  const box = 'sequenceDiagram\n  box rgba(255, 255, 255, 0.3) 组\n  participant A\n  end\n  A->>A: 好';
  expect((await look(box, 'rect.rect')).filters).toEqual(['none']);
  const neo =
    '%%{init: {"look": "neo"}}%%\nflowchart LR\n  A[甲] --> B[乙]:::k --> C([丙]) --> D([丁]):::k\n  classDef k fill:#ffffff80';
  // 丙、丁由几条 path 画成，投影写在外面一层上
  const kept = expect.stringContaining('drop-shadow');
  expect((await look(neo, '.node > rect, .node > .outer-path')).filters).toEqual([kept, 'none', kept, 'none']);
});

it('Safari 16.4 至 16.6 没有 URL.canParse：带网址的图照样画得出', () =>
  onPage(
    async () => {
      const { colors } = await look('flowchart TD\n  A[甲]\n  click A href "https://a.example/login"');
      expect(colors).toEqual({ 甲: INK });
    },
    () => Reflect.deleteProperty(URL, 'canParse'),
  ));

it('求不出逆的矩阵，Firefox 的 getScreenCTM 回 null：压扁成一条线的框照样画得出', () =>
  onPage(
    async () => {
      const { colors } = await look('flowchart TD\n  A[甲] --> B[乙]\n  style A fill:#ffffff,scale:0 1');
      expect(colors).toMatchObject({ 乙: INK });
    },
    () => {
      const { getScreenCTM } = SVGGraphicsElement.prototype;
      SVGGraphicsElement.prototype.getScreenCTM = function () {
        const matrix = getScreenCTM.call(this);
        return matrix && matrix.a * matrix.d !== matrix.b * matrix.c ? matrix : null;
      };
    },
  ));

it('Chrome 与 Edge 129 至 135 的 isPointInFill 只收 SVGPoint：照样画得出', async () => {
  const native = await page.evaluateHandle(() => SVGGeometryElement.prototype.isPointInFill);
  await page.evaluate(isPointInFill => {
    SVGGeometryElement.prototype.isPointInFill = function (point) {
      if (`${point}` !== '[object SVGPoint]') throw new TypeError("parameter 1 is not of type 'SVGPoint'");
      return isPointInFill.call(this, point);
    };
  }, native);
  try {
    const { colors } = await look('flowchart TD\n  A[甲] --> B[乙]\n  style A fill:#e1f5fe');
    expect(colors).toMatchObject({ 甲: PAPER, 乙: INK });
  } finally {
    await page.evaluate(isPointInFill => {
      SVGGeometryElement.prototype.isPointInFill = isPointInFill;
    }, native);
  }
});

it.each([
  ['浅的', 'rgb(240, 248, 255)', true],
  ['浅的，写名字', 'AliceBlue', true],
  ['浅的，带不透明度', 'rgba(255, 255, 255, 0.9)', true],
  ['浅的，写色相', 'hsla(208, 100%, 97%, 1)', true],
  ['浅的，新的写法', 'oklch(0.95 0.05 100)', true],
  ['深的', 'rgb(20, 30, 60)', false],
  ['很透明的', 'rgba(255, 255, 255, 0.1)', false],
])('时序图圈出的一段，底与字分不开时往图底调：%s', async (_what, color, isChanged) => {
  const written = await look(`sequenceDiagram\n  rect ${color}\n    A->>B: 好\n  end`);
  expect(written.colors).toMatchObject({ 好: INK });
  if (isChanged) expect(Number(/^rgb\((\d+)/.exec(written.band ?? '')?.[1])).toBeLessThan(80);
  else expect(written.band?.replaceAll(' ', '')).toBe(color.replaceAll(' ', ''));
});
