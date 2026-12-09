import { describe, expect, it } from 'vitest';
import { listDestinations, selectDestination, type WorksSite } from '../../packages/api-publish/src/index.js';
import type { ProviderEntry } from '../../packages/core/src/index.js';

function entry(id: string, basis?: ProviderEntry<WorksSite>['basis']): ProviderEntry<WorksSite> {
  return {
    id,
    label: '作品站',
    selected: basis !== undefined,
    basis,
    priority: 0,
    use: { urlOf: async name => name, deploy: async name => name },
  };
}

describe('部署目的地', () => {
  it('唯一目的地沿用旧调用；同名站点按登记 ID 指定，明确偏好可以省略目标', () => {
    const a = entry('pages:one', 'rank'),
      b = entry('static:two');
    expect(selectDestination([a])).toBe(a);
    expect(listDestinations([a])[0].selected).toBe(true);
    expect(listDestinations([a, b]).some(item => item.selected)).toBe(false);
    expect(selectDestination([a, b], b.id)).toBe(b);
    expect(() => selectDestination([a, b])).toThrow(/指定/);
    expect(() => selectDestination([a], 'missing')).toThrow(/不可用/);
    const preferred = entry(b.id, 'global');
    expect(selectDestination([a, preferred])).toBe(preferred);
    expect(
      listDestinations([a, preferred])
        .filter(item => item.selected)
        .map(item => item.id),
    ).toEqual([b.id]);
    expect(listDestinations([a, b]).map(p => [p.id, p.label, p.managed])).toEqual([
      [a.id, '作品站', false],
      [b.id, '作品站', false],
    ]);
  });
  it('无可用目标或登记 ID 冲突时停止，避免写入意外站点', () => {
    expect(() => selectDestination([])).toThrow(/没有可用/);
    expect(() => selectDestination([entry('a'), entry('a')], 'a')).toThrow(/重复/);
  });
});
