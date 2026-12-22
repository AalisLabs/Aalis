// 关系图的计算：节点的中心度（PageRank）、力导向布局与画出来的大小。纯函数，不碰页面。
// 节点是 { id }，边是 { source, target, weight }，两端都是节点 id，权重 0 到 1（数据源 graph 给的就是这样）

/** PageRank 的阻尼系数：分数的这一份沿边传，其余均分给所有节点 */
const DAMPING = 0.85;
/** 各节点分数变化的绝对值之和小于它就停 */
const TOLERANCE = 1e-6;
const MAX_ROUNDS = 100;

/**
 * PageRank：边当无向，一个节点把自己的分按相连各边的权重比例分给对端；权重为 0 的边当没有，没有边的节点把分均分给所有节点。
 * 从均分开始迭代，到变化小于 TOLERANCE 或满 MAX_ROUNDS 轮。回 id → 分，总和为 1
 */
export function pageRank(nodes, edges) {
  const n = nodes.length;
  const index = new Map(nodes.map((node, i) => [node.id, i]));
  const links = edges
    .filter(edge => edge.weight > 0)
    .map(edge => [index.get(edge.source), index.get(edge.target), edge.weight]);
  const strength = new Float64Array(n);
  for (const [a, b, weight] of links) {
    strength[a] += weight;
    strength[b] += weight;
  }
  let rank = new Float64Array(n).fill(1 / n);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let dangling = 0;
    for (let i = 0; i < n; i++) if (strength[i] === 0) dangling += rank[i];
    const next = new Float64Array(n).fill((1 - DAMPING + DAMPING * dangling) / n);
    for (const [a, b, weight] of links) {
      next[b] += (DAMPING * rank[a] * weight) / strength[a];
      next[a] += (DAMPING * rank[b] * weight) / strength[b];
    }
    let change = 0;
    for (let i = 0; i < n; i++) change += Math.abs(next[i] - rank[i]);
    rank = next;
    if (change < TOLERANCE) break;
  }
  return new Map(nodes.map((node, i) => [node.id, rank[i]]));
}

/** 节点半径：面积与分数成正比，分数恰为平均（1/count）的半径 8，限在 5 到 20 */
export const nodeRadius = (score, count) => Math.min(20, Math.max(5, 8 * Math.sqrt(score * count)));

/** 边的粗细：权重 0 到 1 对应 1 到 4 */
export const edgeWidth = weight => 1 + 3 * weight;

/** 布局的轮数：随节点数减少，1000 个以内 300 轮，6000 个起 50 轮，大图也在两秒内排完 */
export const layoutRounds = count => Math.max(50, Math.min(300, Math.ceil(300_000 / count)));
/** 向原点的引力系数 */
const GRAVITY = 0.05;
/** 起点的螺旋每个点转过的角：黄金角 */
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/**
 * 力导向布局（Fruchterman–Reingold，斥力按网格截断）：k 为理想边长（插件配置的疏密）。斥力 k²/d 只算距离 2k 以内的点对
 * （按边长 2k 的网格找邻近的点），边的引力 d²/k，向原点的引力 GRAVITY·d；每轮每个点按合力的方向最多移动「温度」那么远，
 * 温度从 k 线性降到 0，共 layoutRounds(节点数) 轮。起点按黄金角螺旋排开（第 i 个点在半径 k/2·√(i+0.5) 处），同样的输入排出同样的结果。
 * 回 id → { x, y }
 */
export function layout(nodes, edges, k) {
  const n = nodes.length;
  const index = new Map(nodes.map((node, i) => [node.id, i]));
  const links = edges.map(edge => [index.get(edge.source), index.get(edge.target)]);
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const r = (k / 2) * Math.sqrt(i + 0.5);
    x[i] = r * Math.cos(i * GOLDEN_ANGLE);
    y[i] = r * Math.sin(i * GOLDEN_ANGLE);
  }
  const reach = 2 * k;
  const cellOf = (gx, gy) => `${gx},${gy}`;
  const rounds = layoutRounds(n);
  for (let round = 0; round < rounds; round++) {
    const dx = new Float64Array(n);
    const dy = new Float64Array(n);
    const cells = new Map();
    for (let i = 0; i < n; i++) {
      const cell = cellOf(Math.floor(x[i] / reach), Math.floor(y[i] / reach));
      const members = cells.get(cell);
      if (members) members.push(i);
      else cells.set(cell, [i]);
    }
    for (let i = 0; i < n; i++) {
      const gx = Math.floor(x[i] / reach);
      const gy = Math.floor(y[i] / reach);
      for (let cx = gx - 1; cx <= gx + 1; cx++) {
        for (let cy = gy - 1; cy <= gy + 1; cy++) {
          for (const j of cells.get(cellOf(cx, cy)) ?? []) {
            if (j <= i) continue;
            const ux = x[i] - x[j];
            const uy = y[i] - y[j];
            const d = Math.hypot(ux, uy);
            if (d >= reach) continue;
            const push = (k * k) / d / d;
            dx[i] += ux * push;
            dy[i] += uy * push;
            dx[j] -= ux * push;
            dy[j] -= uy * push;
          }
        }
      }
    }
    for (const [a, b] of links) {
      const ux = x[a] - x[b];
      const uy = y[a] - y[b];
      const pull = Math.hypot(ux, uy) / k;
      dx[a] -= ux * pull;
      dy[a] -= uy * pull;
      dx[b] += ux * pull;
      dy[b] += uy * pull;
    }
    const temperature = k * (1 - round / rounds);
    for (let i = 0; i < n; i++) {
      const fx = dx[i] - GRAVITY * x[i];
      const fy = dy[i] - GRAVITY * y[i];
      const force = Math.hypot(fx, fy);
      const step = Math.min(force, temperature) / force;
      x[i] += fx * step;
      y[i] += fy * step;
    }
  }
  return new Map(nodes.map((node, i) => [node.id, { x: x[i], y: y[i] }]));
}
