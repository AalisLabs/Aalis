// ════════════════════════════════════════════════════════════
// 按路径段排的表：找一处的、它上级的与它下面的，只看这几级，不把全部比一遍。一轮里动几千样东西时，记一次与回一样都要找几遍。
// 两个路径是不是同一处只比写法，折不折叠由放进来的一方定。
// ════════════════════════════════════════════════════════════

import { sep } from 'node:path';

const names = (path: string): string[] => path.split(sep).filter(Boolean);

export class PathTree<T> {
  private readonly here = new Set<T>();
  private readonly inner = new Map<string, PathTree<T>>();

  add(path: string, value: T): void {
    let node: PathTree<T> = this;
    for (const name of names(path)) {
      let next = node.inner.get(name);
      if (!next) {
        next = new PathTree();
        node.inner.set(name, next);
      }
      node = next;
    }
    node.here.add(value);
  }

  delete(path: string, value: T): void {
    this.node(path)?.here.delete(value);
  }

  /** 从顶上到 path 的各级，走到没有的那一级为止 */
  private steps(path: string): PathTree<T>[] {
    const steps: PathTree<T>[] = [this];
    for (const name of names(path)) {
      const next = steps.at(-1)!.inner.get(name);
      if (!next) break;
      steps.push(next);
    }
    return steps;
  }

  private node(path: string): PathTree<T> | undefined {
    return this.steps(path)[names(path).length];
  }

  /** 放在 path 的 */
  at(path: string): T[] {
    return [...(this.node(path)?.here ?? [])];
  }

  /** 放在 path 的上级的，由外到里 */
  over(path: string): T[] {
    return this.steps(path)
      .slice(0, names(path).length)
      .flatMap(({ here }) => [...here]);
  }

  /** 放在 path 与它下面的，由外到里 */
  under(path: string): T[] {
    const node = this.node(path);
    const nodes = node ? [node] : [];
    const found: T[] = [];
    // 边走边往后接
    for (const { here, inner } of nodes) {
      for (const value of here) found.push(value);
      for (const next of inner.values()) nodes.push(next);
    }
    return found;
  }
}
