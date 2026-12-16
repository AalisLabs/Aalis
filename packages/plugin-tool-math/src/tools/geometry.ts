import type { BoundTools } from '@aalis/api-tools';
import { assertMatrix, finite, readOperation, resultJson, vector, vectorLength } from '../lib/numeric.js';
export function registerGeometryTools(tools: BoundTools): void {
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'math_geometry',
        description:
          '几何计算工具。支持: distance(两点距离)、midpoint(中点)、triangle_area(三角形面积)、circle(圆的面积/周长)、rectangle(矩形面积/周长)、sphere(球体积/表面积)、cylinder(圆柱体积/表面积)、cone(圆锥体积/表面积)、polygon_area(多边形面积-Shoelace公式)、angle_between_vectors(向量夹角)、line_intersection(两直线交点)、point_to_line_distance(点到直线距离)',
        parameters: {
          type: 'object',
          properties: {
            operation: { type: 'string', description: '操作类型' },
            // 点/向量
            point1: { type: 'array', items: { type: 'number' }, description: '点1坐标 [x,y] 或 [x,y,z]' },
            point2: { type: 'array', items: { type: 'number' }, description: '点2坐标' },
            point3: { type: 'array', items: { type: 'number' }, description: '点3坐标（三角形第3个顶点）' },
            points: { type: 'array', description: '多边形顶点列表 [[x,y], ...]' },
            // 形状参数
            radius: { type: 'number', description: '半径' },
            width: { type: 'number', description: '宽度' },
            height: { type: 'number', description: '高度' },
            slantHeight: { type: 'number', description: '圆锥斜高' },
            // 向量
            vector1: { type: 'array', items: { type: 'number' }, description: '向量1' },
            vector2: { type: 'array', items: { type: 'number' }, description: '向量2' },
            // 直线 (ax + by + c = 0)
            line1: { type: 'array', items: { type: 'number' }, description: '直线1系数 [a, b, c]' },
            line2: { type: 'array', items: { type: 'number' }, description: '直线2系数 [a, b, c]' },
            point: { type: 'array', items: { type: 'number' }, description: '点坐标 [x, y]' },
            line: { type: 'array', items: { type: 'number' }, description: '直线系数 [a, b, c]' },
            // 三边长
            a: { type: 'number', description: '边长a' },
            b: { type: 'number', description: '边长b' },
            c: { type: 'number', description: '边长c' },
          },
          required: ['operation'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: async args => {
      try {
        const op = readOperation(args);

        switch (op) {
          case 'distance':
          case 'midpoint': {
            const p1 = vector(args.point1);
            const p2 = vector(args.point2);
            if (![2, 3].includes(p1.length) || p1.length !== p2.length) throw new Error('需要两个同维的二维或三维点');
            return op === 'distance'
              ? resultJson({ distance: Math.hypot(...p1.map((v, i) => v - p2[i])) })
              : resultJson({ midpoint: p1.map((v, i) => v / 2 + p2[i] / 2) });
          }

          case 'triangle_area': {
            // 方式1: 三个顶点坐标
            if (args.point1 !== undefined || args.point2 !== undefined || args.point3 !== undefined) {
              const p1 = vector(args.point1),
                p2 = vector(args.point2),
                p3 = vector(args.point3);
              if (![2, 3].includes(p1.length) || p1.length !== p2.length || p1.length !== p3.length)
                throw new Error('需要三个同维的二维或三维点');
              let area: number;
              if (p1.length === 2) {
                // 2D Shoelace
                area = Math.abs((p1[0] * (p2[1] - p3[1]) + p2[0] * (p3[1] - p1[1]) + p3[0] * (p1[1] - p2[1])) / 2);
              } else {
                // 3D cross product
                const u = [p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]];
                const v = [p3[0] - p1[0], p3[1] - p1[1], p3[2] - p1[2]];
                const cross = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
                area = Math.sqrt(cross[0] ** 2 + cross[1] ** 2 + cross[2] ** 2) / 2;
              }
              if (area === 0) throw new Error('三点不能共线');
              return resultJson({ area });
            }
            // 方式2: 三边长 (海伦公式)
            const a = finite(args.a),
              b = finite(args.b),
              c = finite(args.c);
            if (a + b > c && a + c > b && b + c > a) {
              const s = (a + b + c) / 2;
              const area = Math.sqrt(s * (s - a) * (s - b) * (s - c));
              return resultJson({ area, semiPerimeter: s });
            }
            return JSON.stringify({ error: '需要 (point1, point2, point3) 或 (a, b, c) 三边长' });
          }

          case 'circle': {
            const r = finite(args.radius);
            if (r <= 0) return JSON.stringify({ error: '半径必须为正数' });
            return resultJson({
              radius: r,
              area: Math.PI * r * r,
              circumference: 2 * Math.PI * r,
              diameter: 2 * r,
            });
          }

          case 'rectangle': {
            const w = finite(args.width),
              h = finite(args.height);
            if (w <= 0 || h <= 0) return JSON.stringify({ error: '宽度和高度必须为正数' });
            return resultJson({
              area: w * h,
              perimeter: 2 * (w + h),
              diagonal: Math.sqrt(w * w + h * h),
            });
          }

          case 'sphere': {
            const r = finite(args.radius);
            if (r <= 0) return JSON.stringify({ error: '半径必须为正数' });
            return resultJson({
              volume: (4 / 3) * Math.PI * r ** 3,
              surfaceArea: 4 * Math.PI * r * r,
            });
          }

          case 'cylinder': {
            const r = finite(args.radius),
              h = finite(args.height);
            if (r <= 0 || h <= 0) return JSON.stringify({ error: '半径和高度必须为正数' });
            return resultJson({
              volume: Math.PI * r * r * h,
              lateralArea: 2 * Math.PI * r * h,
              totalSurfaceArea: 2 * Math.PI * r * (r + h),
            });
          }

          case 'cone': {
            const r = finite(args.radius),
              h = finite(args.height);
            if (r <= 0 || h <= 0) return JSON.stringify({ error: '半径和高度必须为正数' });
            const slant = Math.hypot(r, h);
            if (Math.abs(finite(args.slantHeight, slant) - slant) > slant * Number.EPSILON * 4)
              throw new Error('斜高与半径、高不满足勾股定理');
            return resultJson({
              volume: (1 / 3) * Math.PI * r * r * h,
              slantHeight: slant,
              lateralArea: Math.PI * r * slant,
              totalSurfaceArea: Math.PI * r * (r + slant),
            });
          }

          case 'polygon_area': {
            const pts = args.points as number[][];
            assertMatrix(pts);
            if (pts.length < 3 || pts[0].length !== 2) return JSON.stringify({ error: '至少需要 3 个顶点' });
            // 以首个顶点为原点，避免两个大坐标的乘积相减丢失面积。
            const [x, y] = pts[0];
            let area = 0;
            const n = pts.length;
            for (let i = 1; i < n - 1; i++) {
              const [ax, ay] = pts[i],
                [bx, by] = pts[i + 1];
              area += (ax - x) * (by - y) - (bx - x) * (ay - y);
            }
            area = Math.abs(area) / 2;
            // 周长
            let perimeter = 0;
            for (let i = 0; i < n; i++) {
              const j = (i + 1) % n;
              perimeter += Math.sqrt((pts[j][0] - pts[i][0]) ** 2 + (pts[j][1] - pts[i][1]) ** 2);
            }
            return resultJson({ area, perimeter, vertices: n });
          }

          case 'angle_between_vectors': {
            const v1 = vector(args.vector1);
            const v2 = vector(args.vector2);
            if (v1.length !== v2.length) {
              return JSON.stringify({ error: '需要维度相同的 vector1 和 vector2' });
            }
            const m1 = vectorLength(v1),
              m2 = vectorLength(v2);
            if (m1 === 0 || m2 === 0) return JSON.stringify({ error: '向量模不能为零' });
            const dot = v1.reduce((sum, x, i) => sum + (x / m1) * (v2[i] / m2), 0);
            const cosA = Math.max(-1, Math.min(1, dot));
            const radians = Math.acos(cosA);
            return resultJson({
              radians,
              degrees: (radians * 180) / Math.PI,
              cosine: cosA,
            });
          }

          case 'line_intersection': {
            const l1 = vector(args.line1);
            const l2 = vector(args.line2);
            if (l1.length !== 3 || l2.length !== 3) {
              return JSON.stringify({ error: '需要 line1=[a,b,c] 和 line2=[a,b,c]，表示 ax+by+c=0' });
            }
            const det = l1[0] * l2[1] - l2[0] * l1[1];
            if (finite(det) === 0) return JSON.stringify({ error: '两直线平行或重合' });
            const x = (l1[1] * l2[2] - l2[1] * l1[2]) / det;
            const y = (l2[0] * l1[2] - l1[0] * l2[2]) / det;
            return resultJson({ intersection: [x, y] });
          }

          case 'point_to_line_distance': {
            const pt = vector(args.point);
            const ln = vector(args.line);
            if (pt.length !== 2 || ln.length !== 3) {
              return JSON.stringify({ error: '需要 point=[x,y] 和 line=[a,b,c]' });
            }
            const dist = Math.abs(ln[0] * pt[0] + ln[1] * pt[1] + ln[2]) / finite(Math.hypot(ln[0], ln[1]));
            return resultJson({ distance: dist });
          }

          default:
            return JSON.stringify({ error: `未知操作: ${op}` });
        }
      } catch (err: unknown) {
        return JSON.stringify({ error: (err as Error).message });
      }
    },
  });
}
