// @vitest-environment jsdom
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// ════════════════════════════════════════════════════════════
// 关系图页的插件前端（packages/plugin-user-relation/webui/）：model.js 算中心度、布局与粗细，view.js 画图与交互。
// 节点大小按 PageRank，边的粗细按权重；搜索时名字含搜索词的节点亮、其余变暗，回车选中匹配里中心度最高的；选中（点、回车或
// 关系里的对端）时它与邻居亮、其余变暗，旁边显示数据源 nodeDetail 给的属性与关系；Esc、点背景、关闭按钮或再打字取消。框架连接用替身：
// t() 回键名（带参数时接上参数的 JSON），数据源按名字回准备好的数据。jsdom 没有排版，拖动与滚轮缩放由端到端用例看
// ════════════════════════════════════════════════════════════

const WEBUI = join(import.meta.dirname, '../../packages/plugin-user-relation/webui');

interface Node {
  id: string;
  label: string;
  kind: string;
}
interface Edge {
  source: string;
  target: string;
  label?: unknown;
  kind: string;
  weight: number;
}
interface Model {
  pageRank(nodes: Node[], edges: Edge[]): Map<string, number>;
  nodeRadius(score: number, count: number): number;
  edgeWidth(weight: number): number;
  layoutRounds(count: number): number;
  layout(nodes: Node[], edges: Edge[], spacing: number): Map<string, { x: number; y: number }>;
}
interface View {
  mount(frame: unknown, root: HTMLElement): Promise<void>;
}

const model = (await import(join(WEBUI, 'model.js'))) as Model;
const view = (await import(join(WEBUI, 'view.js'))) as View;

const node = (id: string, label = id, kind = 'person'): Node => ({ id, label, kind });
const edge = (source: string, target: string, weight = 1, kind = 'person-person'): Edge => ({
  source,
  target,
  kind,
  weight,
});

describe('中心度、粗细与布局', () => {
  it('PageRank：边当无向、按权重分流，阻尼 0.85；星形的中心与叶子合乎解析解，总和为 1', () => {
    const rank = model.pageRank(
      [node('h'), node('a'), node('b'), node('c')],
      [edge('h', 'a'), edge('h', 'b'), edge('h', 'c')],
    );
    // h = 0.15/4 + 0.85·3l，l = 0.15/4 + 0.85·h/3
    expect(rank.get('h')).toBeCloseTo(0.4797, 3);
    expect(rank.get('a')).toBeCloseTo(0.1734, 3);
    expect([...rank.values()].reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 6);
  });

  it('PageRank：权重大的边分到的多；没有边与权重为 0 的边都当没有，均分', () => {
    const weighted = model.pageRank([node('h'), node('a'), node('b')], [edge('h', 'a', 1), edge('h', 'b', 0.2)]);
    expect(weighted.get('a')).toBeGreaterThan(weighted.get('b') as number);
    const flat = model.pageRank([node('a'), node('b'), node('c')], [edge('a', 'b', 0)]);
    expect([...flat.values()]).toEqual([1 / 3, 1 / 3, 1 / 3]);
    expect(model.pageRank([], [])).toEqual(new Map());
  });

  it('节点半径：面积与分数成正比，平均的半径 8，限在 5 到 20；边的粗细按权重从 1 到 4', () => {
    expect(model.nodeRadius(1 / 4, 4)).toBe(8);
    expect(model.nodeRadius(1, 4)).toBe(16);
    expect(model.nodeRadius(0.001, 4)).toBe(5);
    expect(model.nodeRadius(1, 100)).toBe(20);
    expect([0, 0.5, 1].map(model.edgeWidth)).toEqual([1, 2.5, 4]);
  });

  it('布局：同样的输入排出同样的结果；相连的两点距离接近理想边长，各点不重叠', () => {
    const nodes = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => node(id));
    const edges = [edge('a', 'b'), edge('b', 'c'), edge('c', 'd'), edge('a', 'c')];
    const first = model.layout(nodes, edges, 100);
    expect(model.layout(nodes, edges, 100)).toEqual(first);
    const distance = (p: string, q: string) => {
      const [u, v] = [first.get(p), first.get(q)] as Array<{ x: number; y: number }>;
      return Math.hypot(u.x - v.x, u.y - v.y);
    };
    for (const { source, target } of edges) {
      expect(distance(source, target)).toBeGreaterThan(50);
      expect(distance(source, target)).toBeLessThan(150);
    }
    for (const [i, p] of nodes.entries())
      for (const q of nodes.slice(i + 1)) expect(distance(p.id, q.id)).toBeGreaterThan(40);
    // 不相连的点被推开，比相连的远
    expect(distance('a', 'e')).toBeGreaterThan(distance('a', 'b'));
    expect(model.layout([], [], 100)).toEqual(new Map());
  });

  it('布局的力：相连的两点停在斥力与引力、向心力平衡处，不相连的两点停在斥力截断的 2k 处', () => {
    const apart = (layout: Map<string, { x: number; y: number }>) => {
      const [u, v] = [...layout.values()];
      return Math.hypot(u.x - v.x, u.y - v.y);
    };
    // 两点关于原点对称，距离 d = x·k：斥力 k²/d 等于引力 d²/k 加向心力 0.05·d/2，即 x³ + 0.025x² = 1，x ≈ 0.9918
    expect(apart(model.layout([node('a'), node('b')], [edge('a', 'b')], 100))).toBeCloseTo(99.18, 0);
    // 斥力只算 2k 以内：向心力把两点拉回到 2k 附近停下
    const loose = apart(model.layout([node('a'), node('b')], [], 100));
    expect(loose).toBeGreaterThan(190);
    expect(loose).toBeLessThan(210);
  });

  it('布局的轮数随节点数减少：1000 个以内 300 轮，6000 个起 50 轮', () => {
    expect([0, 1, 1000, 1700, 3000, 6000, 10_000].map(model.layoutRounds)).toEqual([300, 300, 300, 177, 100, 50, 50]);
  });

  it('点多的图照减少后的轮数排：6000 个点排 50 轮，隔着整张图相连的两点走不到一起', () => {
    // 温度从 k 线性降到 0，50 轮里每个点最多走 25.5k。第 i 个点起初在半径 k/2·√(i+0.5) 处，黄金角转 17 个点差不多是半圈：
    // 最外面的点与它往前第 17 个隔着原点相对，相距约 77.4k，各走 25.5k 还隔着 26k；排满 300 轮时早已靠拢
    const k = 100;
    const nodes = Array.from({ length: 6000 }, (_, i) => node(String(i)));
    const ends = ['5999', '5982'];
    const placed = model.layout(nodes, [edge(ends[0], ends[1])], k);
    const [u, v] = ends.map(id => placed.get(id)) as Array<{ x: number; y: number }>;
    expect(Math.hypot(u.x - v.x, u.y - v.y)).toBeGreaterThan(26 * k);
  });
});

// ── 画图与交互 ──

const GRAPH = {
  spacing: 100,
  nodes: [node('h', 'Hub'), node('a', 'Ann'), node('b', 'Ben'), node('c', '聚会', 'event'), node('x', '<img src=x>')],
  edges: [
    edge('h', 'a', 1),
    edge('h', 'b', 1),
    { ...edge('h', 'c', 0.2, 'person-event'), label: { i18n: 'ns', key: 'relationInitiator', source: '发起者' } },
  ],
};

const detailOf = (id: string) => ({
  info: [
    { label: { i18n: 'ns', key: 'infoKind', source: '种类' }, value: { i18n: 'ns', key: 'person', source: '人物' } },
    { label: { i18n: 'ns', key: 'columnUserId', source: '用户 ID' }, value: `u-${id}`, kind: 'code' },
    { label: { i18n: 'ns', key: 'columnLastSeen', source: '最近活跃' }, value: 1_700_000_000_000, kind: 'time' },
    { label: { i18n: 'ns', key: 'infoMentions', source: '被提及次数' }, value: 3 },
    { label: { i18n: 'ns', key: 'columnSummary', source: '摘要' }, value: '第一行\n第二行', kind: 'long-text' },
  ],
  relations:
    id === 'b'
      ? [
          // 对端不在图里（引用了缺失节点的边），没有证据
          {
            other: 'ghost',
            otherLabel: 'ghost',
            relation: 'rival',
            weight: 0.5,
            lastReinforcedAt: 0,
            evidence: '',
          },
        ]
      : id === 'a'
        ? [
            {
              other: 'h',
              otherLabel: 'Hub',
              relation: { i18n: 'ns', key: 'relationFriend', source: '朋友' },
              weight: 1,
              lastReinforcedAt: 1_700_000_000_000,
              evidence: '一起吃饭',
            },
          ]
        : [],
});

/** 框架连接的替身：data 按数据源回 graph 与 detailOf，可以换成别的实现；invalidate 模拟插件通知数据变了 */
function fakeFrame(graph: unknown = GRAPH) {
  const listeners = new Set<(source?: string) => void>();
  const data = vi.fn(async (source: string, input?: { id: string }) =>
    source === 'graph' ? graph : detailOf(input?.id ?? ''),
  );
  const frame = {
    language: 'zh-CN',
    timeZone: 'UTC',
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key} ${JSON.stringify(params)}` : key),
    data,
    onInvalidate(listener: (source?: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const invalidate = () => {
    for (const listener of listeners) listener();
  };
  return { frame, data, invalidate };
}

const roots: HTMLElement[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) root.remove();
});

async function mounted(graph?: unknown) {
  const fake = fakeFrame(graph);
  const root = document.createElement('main');
  document.body.append(root);
  roots.push(root);
  await view.mount(fake.frame, root);
  return { ...fake, root };
}

const nodeEl = (root: HTMLElement, name: string) => {
  const found = [...root.querySelectorAll<SVGGElement>('.graph-node')].find(el => el.textContent === name);
  if (!found) throw new Error(`没有节点 ${name}`);
  return found;
};
const names = (root: HTMLElement, selector: string) => [...root.querySelectorAll(selector)].map(el => el.textContent);
const lit = (root: HTMLElement) => names(root, '.graph-node:not([data-dim])');
/** 亮着的边在数据里的位次 */
const litEdges = (root: HTMLElement) =>
  [...root.querySelectorAll('.graph-edge')].flatMap((el, i) => (el.hasAttribute('data-dim') ? [] : [i]));
const pressed = (root: HTMLElement) => names(root, '.graph-node[aria-pressed="true"]');
const detail = (root: HTMLElement) => root.querySelector('.graph-detail') as HTMLElement;
const click = (el: Element) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
/** 按一个键，回有没有被页面拦下默认动作（拦下时为 false） */
const key = (el: Element, name: string, init: KeyboardEventInit = {}) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }));
/** 图层的平移与缩放 */
const viewOf = (root: HTMLElement) => {
  const [x, y, k] = (
    root
      .querySelector('.graph-layer')
      ?.getAttribute('transform')
      ?.match(/-?[\d.]+/g) ?? []
  ).map(Number);
  return { x, y, k };
};
/** 节点画在视野坐标里的位置：图层的平移加上缩放后的节点位置 */
const placeOf = (root: HTMLElement, name: string) => {
  const [nx, ny] = (
    nodeEl(root, name)
      .getAttribute('transform')
      ?.match(/-?[\d.]+/g) ?? []
  ).map(Number);
  const { x, y, k } = viewOf(root);
  return { x: x + k * nx, y: y + k * ny };
};
const viewBoxOf = (root: HTMLElement) =>
  (root.querySelector('svg')?.getAttribute('viewBox')?.split(' ') ?? []).map(Number);
const search = (root: HTMLElement, text: string) => {
  const input = root.querySelector('input[type="search"]') as HTMLInputElement;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return input;
};
const ALL = ['Hub', 'Ann', 'Ben', '聚会', '<img src=x>'];

describe('关系图页的前端', () => {
  it('每个节点一个按钮，名字按纯文字插入；半径按 PageRank，边的粗细按权重；图例只列图里有的类别', async () => {
    const { root } = await mounted();
    expect(names(root, '.graph-node')).toEqual(ALL);
    expect(root.querySelector('img')).toBeNull();
    expect(nodeEl(root, 'Hub').getAttribute('role')).toBe('button');
    expect([nodeEl(root, 'Hub'), nodeEl(root, '聚会')].map(el => el.getAttribute('data-tone'))).toEqual(['1', '2']);
    const radius = (name: string) => Number(nodeEl(root, name).querySelector('circle')?.getAttribute('r'));
    expect(radius('Hub')).toBeGreaterThan(radius('Ann'));
    expect(radius('Ann')).toBe(radius('Ben'));
    expect(radius('Ann')).toBeGreaterThan(radius('聚会'));
    const widths = [...root.querySelectorAll('.graph-edge')].map(el => Number(el.getAttribute('stroke-width')));
    expect(widths.slice(0, 2)).toEqual([4, 4]);
    expect(widths[2]).toBeCloseTo(1.6, 6);
    expect(names(root, '.graph-edge title')).toEqual(['relationInitiator']);
    expect([...root.querySelectorAll('.graph-edge')].map(el => el.getAttribute('data-tone'))).toEqual(['1', '1', '2']);
    expect(names(root, '.graph-legend li')).toEqual(['persons', 'events', 'personPerson', 'personEvent']);
    // 图例里边的类别画成线
    expect([...root.querySelectorAll('.graph-swatch')].map(el => el.hasAttribute('data-edge'))).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(lit(root)).toEqual(ALL);
    expect(detail(root).hidden).toBe(true);
    // 视野不小于 4 个边长宽、2.4 个边长高，节点都在里面且离边至少半个边长
    const [left, top, width, height] = viewBoxOf(root);
    expect(width).toBeGreaterThanOrEqual(400);
    expect(height).toBeGreaterThanOrEqual(240);
    for (const name of ALL) {
      const { x, y } = placeOf(root, name);
      expect(x - left).toBeGreaterThanOrEqual(50);
      expect(left + width - x).toBeGreaterThanOrEqual(50);
      expect(y - top).toBeGreaterThanOrEqual(50);
      expect(top + height - y).toBeGreaterThanOrEqual(50);
    }
  });

  it('搜索：名字含搜索词（不分大小写）的节点亮、其余变暗；没有匹配时说明；回车选中匹配里中心度最高的', async () => {
    const { root, data } = await mounted();
    const input = search(root, '');
    key(input, 'Enter');
    expect(pressed(root)).toEqual([]);
    search(root, 'b');
    expect(lit(root)).toEqual(['Hub', 'Ben']);
    expect(litEdges(root)).toEqual([1]);
    expect(root.querySelector('.graph-status')?.textContent).toBe('');
    search(root, 'zz');
    expect(lit(root)).toEqual([]);
    expect(root.querySelector('.graph-status')?.textContent).toBe('searchNoMatch');
    search(root, ' B ');
    // 输入法还在组字时的回车不算
    key(input, 'Enter', { isComposing: true });
    expect(pressed(root)).toEqual([]);
    key(input, 'Enter');
    expect(pressed(root)).toEqual(['Hub']);
    expect(data).toHaveBeenLastCalledWith('nodeDetail', { id: 'h' });
    // 选中的移到视野中心
    const [left, top, width, height] = viewBoxOf(root);
    const center = placeOf(root, 'Hub');
    expect(center.x).toBeCloseTo(left + width / 2, 6);
    expect(center.y).toBeCloseTo(top + height / 2, 6);
    // 选中之后亮的是它与邻居，不再按搜索词；再打字就回到搜索
    expect(lit(root)).toEqual(['Hub', 'Ann', 'Ben', '聚会']);
    search(root, '');
    expect([pressed(root), lit(root), detail(root).hidden]).toEqual([[], ALL, true]);
  });

  it('选中节点：它与邻居亮、其余变暗，旁边显示属性与关系；点关系里的对端改选它；Esc、点背景或关闭按钮取消', async () => {
    const { root, data } = await mounted();
    click(nodeEl(root, 'Ann'));
    expect(pressed(root)).toEqual(['Ann']);
    expect(lit(root)).toEqual(['Hub', 'Ann']);
    expect(litEdges(root)).toEqual([0]);
    expect(data).toHaveBeenLastCalledWith('nodeDetail', { id: 'a' });
    await vi.waitFor(() => expect(names(root, '.graph-relations li')).toHaveLength(1));
    expect(detail(root).hidden).toBe(false);
    expect(detail(root).getAttribute('aria-label')).toBe('Ann');
    expect(root.querySelector('.graph-main')?.hasAttribute('data-detail')).toBe(true);
    expect(root.querySelector('.graph-detail h2')?.textContent).toBe('Ann');
    expect(names(root, '.graph-info dt')).toEqual([
      'infoKind',
      'columnUserId',
      'columnLastSeen',
      'infoMentions',
      'columnSummary',
    ]);
    expect(names(root, '.graph-info dd')).toEqual([
      'person',
      'u-a',
      'timeValue {"at":1700000000000}',
      '3',
      '第一行\n第二行',
    ]);
    expect(root.querySelector('.graph-info code')?.textContent).toBe('u-a');
    // 长文本保留换行
    expect(names(root, '.graph-info dd.graph-long')).toEqual(['第一行\n第二行']);
    expect(names(root, '.graph-relations li > *')).toEqual([
      'HubrelationFriend',
      'relationMeta {"weight":1,"at":1700000000000}',
      '一起吃饭',
    ]);

    click(root.querySelector('.graph-relations button') as Element);
    expect(pressed(root)).toEqual(['Hub']);
    // 新选的详情回来之前，不留着上一个的内容；改选的对端移到视野中心
    expect(root.querySelector('.graph-relations')).toBeNull();
    const [left, top, width, height] = viewBoxOf(root);
    expect(placeOf(root, 'Hub').x).toBeCloseTo(left + width / 2, 6);
    expect(placeOf(root, 'Hub').y).toBeCloseTo(top + height / 2, 6);
    await vi.waitFor(() => expect(root.querySelector('.graph-detail h2')?.textContent).toBe('Hub'));
    expect(root.querySelector('.graph-detail')?.textContent).toContain('relationsEmpty');

    key(root.ownerDocument.body, 'Escape');
    expect(pressed(root)).toEqual([]);
    expect(lit(root)).toEqual(ALL);
    expect(detail(root).hidden).toBe(true);
    expect(root.querySelector('.graph-main')?.hasAttribute('data-detail')).toBe(false);

    key(nodeEl(root, 'Ben'), 'Enter');
    expect(pressed(root)).toEqual(['Ben']);
    // 对端不在图里的关系只写名字；没有证据的不写证据那一行
    await vi.waitFor(() =>
      expect(names(root, '.graph-relations li > *')).toEqual(['ghostrival', 'relationMeta {"weight":0.5,"at":0}']),
    );
    expect(root.querySelector('.graph-relations button')).toBeNull();
    click(root.querySelector('svg') as Element);
    expect(pressed(root)).toEqual([]);
    // 空格同样选中，且不让页面滚动
    expect(key(nodeEl(root, 'Ann'), ' ')).toBe(false);
    expect(pressed(root)).toEqual(['Ann']);
    expect(key(nodeEl(root, 'Ann'), 'a')).toBe(true);

    click(nodeEl(root, 'Ben'));
    click(root.querySelector('.graph-detail header button') as Element);
    expect([pressed(root), detail(root).hidden]).toEqual([[], true]);
  });

  it('快速换选时，先发出的详情后回来不盖掉新选的', async () => {
    const { root, data } = await mounted();
    let release: () => void = () => {};
    const late = new Promise<void>(resolve => {
      release = resolve;
    });
    data.mockImplementationOnce(async () => {
      await late;
      return detailOf('a');
    });
    click(nodeEl(root, 'Ann'));
    click(nodeEl(root, 'Ben'));
    await vi.waitFor(() => expect(root.querySelector('.graph-detail h2')?.textContent).toBe('Ben'));
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(root.querySelector('.graph-detail h2')?.textContent).toBe('Ben');
    // 关系里的对端是 Ben 的，不是 Ann 的
    expect(names(root, '.graph-relation > :first-child')).toEqual(['ghost']);
  });

  it('插件通知数据变了就重取：选中的节点还在就留着并重取详情，不在了就取消', async () => {
    const { root, data, invalidate } = await mounted();
    click(nodeEl(root, 'Ann'));
    click(root.querySelector('button[aria-label="zoomIn"]') as Element);
    data.mockClear();
    invalidate();
    await vi.waitFor(() => expect(data).toHaveBeenCalledWith('nodeDetail', { id: 'a' }));
    expect(data).toHaveBeenCalledWith('graph');
    expect(pressed(root)).toEqual(['Ann']);
    // 重新排过的图从原样的视野看起
    expect(viewOf(root)).toEqual({ x: 0, y: 0, k: 1 });

    data.mockImplementation(async source =>
      source === 'graph' ? { ...GRAPH, nodes: GRAPH.nodes.filter(n => n.id !== 'a'), edges: [] } : detailOf('a'),
    );
    invalidate();
    await vi.waitFor(() => expect(names(root, '.graph-node')).toHaveLength(4));
    expect([pressed(root), detail(root).hidden]).toEqual([[], true]);
  });

  it('视野不小于 4 个边长宽、2.4 个边长高：只有一个节点时就是这么大，节点在正中', async () => {
    const { root } = await mounted({ spacing: 100, nodes: [node('h', 'Hub')], edges: [] });
    const [left, top, width, height] = viewBoxOf(root);
    expect([width, height]).toEqual([400, 240]);
    expect(placeOf(root, 'Hub').x).toBeCloseTo(left + 200, 6);
    expect(placeOf(root, 'Hub').y).toBeCloseTo(top + 120, 6);
  });

  it('空图显示一句说明；取数失败显示原因', async () => {
    const empty = await mounted({ spacing: 100, nodes: [], edges: [] });
    expect(empty.root.querySelector('.graph-status')?.textContent).toBe('graphEmpty');
    expect((empty.root.querySelector('.graph-body') as HTMLElement).hidden).toBe(true);
    // 没有节点就没有视野可算，不写 viewBox
    expect(empty.root.querySelector('svg')?.hasAttribute('viewBox')).toBe(false);

    const fake = fakeFrame();
    fake.data.mockRejectedValueOnce(new Error('取不到'));
    const root = document.createElement('main');
    document.body.append(root);
    roots.push(root);
    await view.mount(fake.frame, root);
    expect(root.querySelector('.graph-status')?.textContent).toBe('取不到');
    expect((root.querySelector('.graph-body') as HTMLElement).hidden).toBe(true);
    // 没取到图时按 Esc 什么也不做，不抛错
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.error);
    window.addEventListener('error', onError);
    key(document.body, 'Escape');
    window.removeEventListener('error', onError);
    expect(errors).toEqual([]);
  });

  it('详情取不到时在详情里写明原因', async () => {
    const { root, data } = await mounted();
    data.mockRejectedValueOnce(new Error('详情取不到'));
    click(nodeEl(root, 'Ann'));
    await vi.waitFor(() => expect(root.querySelector('.graph-detail [role="alert"]')?.textContent).toBe('详情取不到'));
    expect(root.querySelector('.graph-detail h2')?.textContent).toBe('Ann');
  });

  it('缩放按钮以视野中心放大缩小，复位回到原样', async () => {
    const { root } = await mounted();
    const layer = root.querySelector('.graph-layer') as SVGGElement;
    const scale = () => Number(/scale\(([\d.]+)\)/.exec(layer.getAttribute('transform') ?? '')?.[1]);
    const button = (name: string) => root.querySelector(`button[aria-label="${name}"]`) as HTMLButtonElement;
    expect(scale()).toBe(1);
    click(button('zoomIn'));
    expect(scale()).toBe(1.5);
    // 连按两次：视野中心那一点一直不动
    click(button('zoomIn'));
    const [left, top, width, height] = viewBoxOf(root);
    const { x, y, k } = viewOf(root);
    expect(k).toBeCloseTo(2.25, 6);
    expect(x + k * (left + width / 2)).toBeCloseTo(left + width / 2, 6);
    expect(y + k * (top + height / 2)).toBeCloseTo(top + height / 2, 6);
    click(button('zoomOut'));
    click(button('zoomOut'));
    click(button('zoomOut'));
    expect(scale()).toBeCloseTo(1 / 1.5, 6);
    click(button('zoomReset'));
    expect(layer.getAttribute('transform')).toBe('translate(0 0) scale(1)');
    // 缩放倍数限在 0.25 到 8
    for (let i = 0; i < 10; i++) click(button('zoomIn'));
    expect(scale()).toBe(8);
    for (let i = 0; i < 20; i++) click(button('zoomOut'));
    expect(scale()).toBe(0.25);
  });

  it('拖动平移（移动超过 4 像素才算），两指按中点平移、按距离缩放，拖完松手的点击不算点选；滚轮以指针处为中心缩放', async () => {
    const { root } = await mounted();
    const canvas = root.querySelector('svg') as SVGSVGElement;
    const captured: number[] = [];
    // jsdom 没有排版：屏幕坐标即视野坐标
    Object.assign(canvas, {
      getScreenCTM: () => ({ a: 1, d: 1, e: 0, f: 0 }),
      setPointerCapture: (id: number) => captured.push(id),
    });
    const pointer = (type: string, id: number, x: number, y: number, target: Element = canvas) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
      Object.defineProperties(event, {
        pointerId: { value: id },
        isPrimary: { value: type === 'pointerdown' && id === 1 },
      });
      target.dispatchEvent(event);
    };
    const reset = () => click(root.querySelector('button[aria-label="zoomReset"]') as Element);

    pointer('pointerdown', 1, 10, 10);
    pointer('pointermove', 1, 12, 11);
    expect(viewOf(root)).toEqual({ x: 0, y: 0, k: 1 });
    pointer('pointermove', 1, 40, 30);
    expect(viewOf(root)).toEqual({ x: 28, y: 19, k: 1 });
    expect(captured).toEqual([1]);
    pointer('pointerup', 1, 40, 30);
    click(nodeEl(root, 'Ann'));
    expect(pressed(root)).toEqual([]);
    // 下一次按下重新累计移动：小于 4 像素不平移
    pointer('pointerdown', 1, 0, 0);
    pointer('pointermove', 1, 2, 1);
    expect(viewOf(root)).toEqual({ x: 28, y: 19, k: 1 });
    pointer('pointerup', 1, 2, 1);
    // 松开之后的移动不再平移；下一次按下从头算，没拖动的点击照常选中
    pointer('pointermove', 1, 90, 90);
    expect(viewOf(root)).toEqual({ x: 28, y: 19, k: 1 });
    pointer('pointerdown', 1, 0, 0, nodeEl(root, 'Ann'));
    pointer('pointerup', 1, 0, 0, nodeEl(root, 'Ann'));
    click(nodeEl(root, 'Ann'));
    expect(pressed(root)).toEqual(['Ann']);

    // 两指：中点 (50, 0) 移到 (100, 0)、距离 100 变 200，先平移 50 再以新中点放大 2 倍
    reset();
    pointer('pointerdown', 1, 0, 0);
    pointer('pointerdown', 2, 100, 0);
    pointer('pointermove', 2, 200, 0);
    expect(viewOf(root)).toEqual({ x: 0, y: 0, k: 2 });
    // 取消了的指针再移动不算
    pointer('pointercancel', 2, 200, 0);
    pointer('pointermove', 2, 300, 0);
    expect(viewOf(root)).toEqual({ x: 0, y: 0, k: 2 });
    pointer('pointerup', 1, 0, 0);

    // 上次没收到松开的指针不留到这次：新的第一个指针按下时从头算，只平移不缩放
    reset();
    pointer('pointerdown', 1, 0, 0);
    pointer('pointerdown', 3, 100, 0);
    pointer('pointerdown', 1, 100, 100);
    pointer('pointermove', 1, 150, 100);
    expect(viewOf(root)).toEqual({ x: 50, y: 0, k: 1 });
    pointer('pointerup', 1, 150, 100);

    // 滚轮：像素模式每 500 像素一倍，行模式每 20 行一倍，页模式每页一倍；以指针处为中心
    const wheel = (deltaY: number, deltaMode: number) => {
      reset();
      return canvas.dispatchEvent(
        new WheelEvent('wheel', { deltaY, deltaMode, clientX: 50, clientY: 20, bubbles: true, cancelable: true }),
      );
    };
    for (const [deltaY, deltaMode] of [
      [-500, 0],
      [-20, 1],
      [-1, 2],
    ]) {
      expect(wheel(deltaY, deltaMode)).toBe(false);
      expect(viewOf(root)).toEqual({ x: -50, y: -20, k: 2 });
    }
  });
});
