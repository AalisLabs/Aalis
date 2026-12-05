// 关系图页的界面：说明、搜索框与图例、画出的关系图（SVG）与缩放按钮、选中节点的详情。给人看的字经 frame.t 取自插件的字典；
// 节点名、关系名与证据这类别人写的文字只按纯文字插入（textContent），不当 HTML。
// 交互：拖动平移（触屏上两指拖动同时缩放），滚轮以指针处为中心缩放，按钮以视野中心缩放；点节点（或聚焦后按回车、空格）选中：
// 它与邻居亮、其余变暗，旁边显示数据源 nodeDetail 给的属性与关系，点关系里的对端改选它并把它移到视野中心。搜索框打字时取消选中，
// 名字含搜索词（不分大小写）的节点亮、其余变暗，回车选中匹配里中心度最高的并移到视野中心。Esc、点背景或关闭按钮取消选中。
// 插件通知数据变了就重取全图，选中的节点还在就留着并重取详情

import { edgeWidth, layout, nodeRadius, pageRank } from './model.js';

const SVG = 'http://www.w3.org/2000/svg';
/** 节点与边的类别：[类别, 字典里的图例名, 取色 --color-chart-N] */
const NODE_KINDS = [
  ['person', 'persons', 1],
  ['event', 'events', 2],
  ['entity', 'entities', 3],
];
const EDGE_KINDS = [
  ['person-person', 'personPerson', 1],
  ['person-event', 'personEvent', 2],
  ['person-entity', 'personEntity', 3],
  ['event-event', 'eventEvent', 4],
  ['event-entity', 'eventEntity', 5],
  ['entity-entity', 'entityEntity', 6],
];
/** 名字的字号，与它和圆点之间的缝 */
const LABEL_SIZE = 12;
const LABEL_GAP = 2;
/** 视野至少是几个边长宽（高是宽的 3/5）：节点少的图不被放大到字号失真 */
const MIN_VIEW = 4;
const ZOOM_STEP = 1.5;
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 8;
/** 按下后累计移动超过这么多像素才算拖动，松手后的点击不算点选 */
const DRAG_SLOP = 4;
/** 线性图标（24 见方）的路径 */
const ICONS = {
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  reset: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  close: 'M6 6l12 12M18 6 6 18',
};

function svg(tag, attrs = {}) {
  const el = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, String(value));
  return el;
}

function html(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, String(value));
  el.append(...children);
  return el;
}

function iconButton(label, icon) {
  const glyph = svg('svg', {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 2,
    'stroke-linecap': 'round',
    'aria-hidden': 'true',
  });
  glyph.append(svg('path', { d: ICONS[icon] }));
  return html('button', { type: 'button', 'aria-label': label, title: label }, glyph);
}

const toneOf = (kinds, kind) => kinds.find(([known]) => known === kind)?.[2];

/** 把关系图页画进 root，取到第一份数据并画完后返回 */
export async function mount(frame, root) {
  /** 数据里的字：文字对象按插件的字典，其余按原样 */
  const say = value => (typeof value === 'object' && value !== null ? frame.t(value.key, value.params) : String(value));

  const search = html('input', {
    type: 'search',
    'aria-label': frame.t('searchLabel'),
    placeholder: frame.t('searchLabel'),
  });
  const legend = html('ul', { class: 'graph-legend', 'aria-label': frame.t('legend') });
  const status = html('p', { class: 'graph-status', role: 'status' });
  const layer = svg('g', { class: 'graph-layer' });
  const canvas = svg('svg', { 'aria-label': frame.t('displayName') });
  canvas.append(layer);
  const zoomIn = iconButton(frame.t('zoomIn'), 'plus');
  const zoomOut = iconButton(frame.t('zoomOut'), 'minus');
  const zoomReset = iconButton(frame.t('zoomReset'), 'reset');
  const title = html('h2');
  const close = iconButton(frame.t('closeDetail'), 'close');
  const content = html('div', { class: 'graph-detail-content' });
  const detail = html('section', { class: 'graph-detail' }, html('header', {}, title, close), content);
  detail.hidden = true;
  const main = html(
    'div',
    { class: 'graph-main' },
    html('div', { class: 'graph-stage' }, canvas, html('div', { class: 'graph-zoom' }, zoomIn, zoomOut, zoomReset)),
    detail,
  );
  const body = html(
    'div',
    { class: 'graph-body' },
    html('p', { class: 'graph-hint' }, frame.t('graphDescription')),
    html('div', { class: 'graph-bar' }, search, legend),
    main,
  );
  root.append(status, body);

  /** 数据源 graph 给的全图；排好的位置、中心度、邻居与画出的元素随它重算 */
  let graph;
  let positions;
  let ranks;
  let neighbors;
  let nodeEls = new Map();
  let edgeEls = [];
  /** 视野（viewBox）与图层的平移、缩放 */
  let box;
  let view = { x: 0, y: 0, k: 1 };
  let query = '';
  let selected;

  const matches = node => node.label.toLowerCase().includes(query);
  const apply = () => layer.setAttribute('transform', `translate(${view.x} ${view.y}) scale(${view.k})`);

  /** 以视野坐标里的一点为中心缩放 factor 倍，缩放倍数限在 ZOOM_MIN 到 ZOOM_MAX */
  function zoomAt(px, py, factor) {
    const k = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, view.k * factor));
    view = { x: px - ((px - view.x) * k) / view.k, y: py - ((py - view.y) * k) / view.k, k };
    apply();
  }

  function draw() {
    const { nodes, edges, spacing } = graph;
    body.hidden = nodes.length === 0;
    ranks = pageRank(nodes, edges);
    positions = layout(nodes, edges, spacing);
    neighbors = new Map(nodes.map(node => [node.id, new Set()]));
    for (const edge of edges) {
      neighbors.get(edge.source).add(edge.target);
      neighbors.get(edge.target).add(edge.source);
    }
    // 图例只列图里有的类别；边的类别画成线，与同色的节点类别分得开
    const present = (kinds, items) => kinds.filter(([kind]) => items.some(item => item.kind === kind));
    const entry = (label, tone, edge) =>
      html(
        'li',
        {},
        html('span', {
          class: 'graph-swatch',
          'data-tone': tone,
          ...(edge && { 'data-edge': '' }),
          'aria-hidden': 'true',
        }),
        frame.t(label),
      );
    legend.replaceChildren(
      ...present(NODE_KINDS, nodes).map(([, label, tone]) => entry(label, tone, false)),
      ...present(EDGE_KINDS, edges).map(([, label, tone]) => entry(label, tone, true)),
    );

    edgeEls = edges.map(edge => {
      const from = positions.get(edge.source);
      const to = positions.get(edge.target);
      const tone = toneOf(EDGE_KINDS, edge.kind);
      const el = svg('line', {
        class: 'graph-edge',
        x1: from.x,
        y1: from.y,
        x2: to.x,
        y2: to.y,
        'stroke-width': edgeWidth(edge.weight),
        ...(tone && { 'data-tone': tone }),
      });
      if (edge.label !== undefined) {
        const tip = svg('title');
        tip.textContent = say(edge.label);
        el.append(tip);
      }
      return { el, source: edge.source, target: edge.target };
    });
    nodeEls = new Map(
      nodes.map(node => {
        const { x, y } = positions.get(node.id);
        const r = nodeRadius(ranks.get(node.id), nodes.length);
        const tone = toneOf(NODE_KINDS, node.kind);
        const el = svg('g', {
          class: 'graph-node',
          'data-id': node.id,
          role: 'button',
          tabindex: 0,
          transform: `translate(${x} ${y})`,
          ...(tone && { 'data-tone': tone }),
        });
        const label = svg('text', { y: r + LABEL_SIZE + LABEL_GAP, 'font-size': LABEL_SIZE, 'text-anchor': 'middle' });
        label.textContent = node.label;
        // 圆点与名字之间的缝也算这个节点：从圆点中心到名字基线补一块透明的点按区域
        el.append(
          svg('rect', { x: -r, width: 2 * r, height: r + LABEL_SIZE + LABEL_GAP, fill: 'transparent' }),
          svg('circle', { r }),
          label,
        );
        return [node.id, el];
      }),
    );
    layer.replaceChildren(...edgeEls.map(edge => edge.el), ...nodeEls.values());
    if (nodes.length === 0) return;

    // 视野：节点所在的范围外加一个边长，宽高不小于 MIN_VIEW 个边长
    const xs = nodes.map(node => positions.get(node.id).x);
    const ys = nodes.map(node => positions.get(node.id).y);
    const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const width = Math.max(right - left + spacing, MIN_VIEW * spacing);
    const height = Math.max(bottom - top + spacing, (MIN_VIEW * spacing * 3) / 5);
    box = { x: (left + right - width) / 2, y: (top + bottom - height) / 2, width, height };
    canvas.setAttribute('viewBox', `${box.x} ${box.y} ${box.width} ${box.height}`);
    view = { x: 0, y: 0, k: 1 };
    apply();
  }

  /** 按选中与搜索词标出亮的节点与边（两端都亮的边才亮），写状态行 */
  function paint() {
    const lit =
      selected !== undefined
        ? new Set([selected, ...neighbors.get(selected)])
        : query
          ? new Set(graph.nodes.filter(matches).map(node => node.id))
          : undefined;
    for (const [id, el] of nodeEls) {
      el.toggleAttribute('data-dim', lit !== undefined && !lit.has(id));
      el.setAttribute('aria-pressed', String(id === selected));
    }
    for (const { el, source, target } of edgeEls) {
      el.toggleAttribute('data-dim', lit !== undefined && !(lit.has(source) && lit.has(target)));
    }
    // 选中时亮的至少有选中的那个，没有匹配只出在搜索时
    status.textContent =
      graph.nodes.length === 0 ? frame.t('graphEmpty') : lit?.size === 0 ? frame.t('searchNoMatch') : '';
  }

  const cell = ({ value, kind }) => {
    if (kind === 'time') return frame.t('timeValue', { at: value });
    return kind === 'code' ? html('code', {}, say(value)) : say(value);
  };

  function relationItem(relation) {
    // 对端不在图里（引用了缺失节点的边）时只写名字
    let other = html('span', {}, relation.otherLabel);
    if (nodeEls.has(relation.other)) {
      other = html('button', { type: 'button' }, relation.otherLabel);
      other.addEventListener('click', () => select(relation.other, true));
    }
    return html(
      'li',
      {},
      html('div', { class: 'graph-relation' }, other, html('span', {}, say(relation.relation))),
      html(
        'div',
        { class: 'graph-muted' },
        frame.t('relationMeta', { weight: relation.weight, at: relation.lastReinforcedAt }),
      ),
      ...(relation.evidence === '' ? [] : [html('div', { class: 'graph-evidence' }, say(relation.evidence))]),
    );
  }

  /** 取选中节点的详情；回来时已改选别的就不用 */
  async function showDetail(id) {
    const label = graph.nodes.find(node => node.id === id).label;
    title.textContent = label;
    detail.setAttribute('aria-label', label);
    detail.hidden = false;
    main.setAttribute('data-detail', '');
    content.replaceChildren();
    let data;
    try {
      data = await frame.data('nodeDetail', { id });
    } catch (error) {
      if (selected === id) content.replaceChildren(html('p', { role: 'alert' }, error.message));
      return;
    }
    if (selected !== id) return;
    content.replaceChildren(
      html(
        'dl',
        { class: 'graph-info' },
        ...data.info.flatMap(item => [
          html('dt', {}, say(item.label)),
          html('dd', item.kind === 'long-text' ? { class: 'graph-long' } : {}, cell(item)),
        ]),
      ),
      html('h3', {}, frame.t('relations')),
      data.relations.length === 0
        ? html('p', { class: 'graph-muted' }, frame.t('relationsEmpty'))
        : html('ul', { class: 'graph-relations' }, ...data.relations.map(relationItem)),
    );
  }

  /** 选中一个节点；center 时把它移到视野中心 */
  function select(id, center = false) {
    selected = id;
    paint();
    if (center) {
      const { x, y } = positions.get(id);
      view = { x: box.x + box.width / 2 - x * view.k, y: box.y + box.height / 2 - y * view.k, k: view.k };
      apply();
    }
    void showDetail(id);
  }

  function clear() {
    selected = undefined;
    detail.hidden = true;
    main.removeAttribute('data-detail');
    paint();
  }

  async function load() {
    try {
      graph = await frame.data('graph');
    } catch (error) {
      body.hidden = true;
      status.textContent = error.message;
      return;
    }
    draw();
    if (selected !== undefined && nodeEls.has(selected)) select(selected);
    else clear();
  }

  search.addEventListener('input', () => {
    query = search.value.trim().toLowerCase();
    clear();
  });
  search.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || !query) return;
    const best = graph.nodes
      .filter(matches)
      .reduce((top, node) => (top === undefined || ranks.get(node.id) > ranks.get(top.id) ? node : top), undefined);
    if (best) select(best.id, true);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && selected !== undefined) clear();
  });
  close.addEventListener('click', clear);
  zoomIn.addEventListener('click', () => zoomAt(box.x + box.width / 2, box.y + box.height / 2, ZOOM_STEP));
  zoomOut.addEventListener('click', () => zoomAt(box.x + box.width / 2, box.y + box.height / 2, 1 / ZOOM_STEP));
  zoomReset.addEventListener('click', () => {
    view = { x: 0, y: 0, k: 1 };
    apply();
  });

  layer.addEventListener('keydown', event => {
    const hit = event.target.closest('.graph-node');
    if (!hit || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    select(hit.getAttribute('data-id'));
  });

  // 拖动与双指：按下的指针记在 pointers 里（视野坐标与屏幕坐标），移动时按各指针的中点平移、按两指的距离缩放
  const pointers = new Map();
  let travel = 0;
  let dragged = false;
  const pointOf = event => {
    const m = canvas.getScreenCTM();
    return { x: (event.clientX - m.e) / m.a, y: (event.clientY - m.f) / m.d, sx: event.clientX, sy: event.clientY };
  };
  const gesture = () => {
    const points = [...pointers.values()];
    const [a, b] = points;
    return {
      x: points.reduce((sum, p) => sum + p.x, 0) / points.length,
      y: points.reduce((sum, p) => sum + p.y, 0) / points.length,
      spread: b ? Math.hypot(a.x - b.x, a.y - b.y) : 0,
    };
  };
  canvas.addEventListener('pointerdown', event => {
    // 第一个指针按下时从头算：上次在框架外松开的指针收不到 pointerup，不留到这次
    if (event.isPrimary) {
      pointers.clear();
      travel = 0;
      dragged = false;
    }
    pointers.set(event.pointerId, pointOf(event));
  });
  window.addEventListener('pointermove', event => {
    const last = pointers.get(event.pointerId);
    if (!last) return;
    const before = gesture();
    const now = pointOf(event);
    travel += Math.hypot(now.sx - last.sx, now.sy - last.sy);
    pointers.set(event.pointerId, now);
    if (travel <= DRAG_SLOP) return;
    if (!dragged) {
      dragged = true;
      // 拖出框架也收得到移动与松开；点选不捕获，点击仍落在按下的节点上
      canvas.setPointerCapture(event.pointerId);
    }
    const after = gesture();
    view = { x: view.x + after.x - before.x, y: view.y + after.y - before.y, k: view.k };
    if (before.spread > 0) zoomAt(after.x, after.y, after.spread / before.spread);
    else apply();
  });
  const release = event => pointers.delete(event.pointerId);
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);
  canvas.addEventListener(
    'wheel',
    event => {
      event.preventDefault();
      const { x, y } = pointOf(event);
      // 像素模式每滚 500 像素缩放一倍，行模式每 20 行、页模式每页一倍
      zoomAt(x, y, 2 ** (-event.deltaY * (event.deltaMode === 1 ? 0.05 : event.deltaMode ? 1 : 0.002)));
    },
    { passive: false },
  );
  canvas.addEventListener('click', event => {
    if (dragged) return;
    const hit = event.target.closest('.graph-node');
    if (hit) select(hit.getAttribute('data-id'));
    else clear();
  });

  frame.onInvalidate(() => void load());
  await load();
}
