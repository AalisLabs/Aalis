import { expect, it } from 'vitest';
import { isInside } from '../../packages/plugin-checkpoint/src/path-state.js';
import { PathTree } from '../../packages/plugin-checkpoint/src/path-tree.js';
import { stream } from '../helpers/interleave.js';

it('按路径找到的，与把放着的逐个比出来的一样，由外到里', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const random = stream(seed);
    const paths = [
      '/',
      ...Array.from(
        { length: 12 },
        () => `/${Array.from({ length: random.pick([1, 2, 3, 4]) }, () => random.pick(['a', 'b'])).join('/')}`,
      ),
    ];
    const tree = new PathTree<number>();
    const kept: Array<[string, number]> = [];
    for (let value = 0; value < 20; value++) {
      const path = random.pick(paths);
      tree.add(path, value);
      kept.push([path, value]);
      if (random.pick([true, false])) {
        const [gone] = kept.splice(kept.indexOf(random.pick(kept)), 1);
        tree.delete(...gone!);
      }
    }
    const depth = (value: number) =>
      kept
        .find(each => each[1] === value)![0]
        .split('/')
        .filter(Boolean).length;
    for (const path of paths) {
      const where = (holds: (at: string) => boolean) => kept.filter(([at]) => holds(at)).map(([, value]) => value);
      expect(tree.at(path).sort(), `${seed} ${path}`).toEqual(where(at => at === path).sort());
      expect([...tree.over(path)].sort(), `${seed} ${path}`).toEqual(
        where(at => at !== path && isInside(at, path)).sort(),
      );
      expect([...tree.under(path)].sort(), `${seed} ${path}`).toEqual(where(at => isInside(path, at)).sort());
      for (const found of [tree.over(path), tree.under(path)]) {
        const depths = found.map(depth);
        expect(depths, `${seed} ${path}`).toEqual([...depths].sort((a, b) => a - b));
      }
    }
  }
});
