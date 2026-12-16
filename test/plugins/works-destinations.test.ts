import { describe, expect, it } from 'vitest';
import {
  destinationLabel,
  listDestinations,
  selectDestination,
  sitePathProblem,
  type WorksSite,
} from '../../packages/api-publish/src/index.js';
import type { ProviderEntry } from '../../packages/core/src/index.js';

function entry(id: string, selected = false): ProviderEntry<WorksSite> {
  return {
    id,
    label: '作品站',
    selected,
    priority: 0,
    use: { urlOf: async name => name, management: { identity: `site/${id}` } as never },
  };
}

describe('部署目的地', () => {
  it('唯一目的地沿用旧调用；同名站点按登记 ID 指定，明确偏好可以省略目标', () => {
    const a = entry('pages:one', true),
      b = entry('static:two');
    expect(selectDestination([a], [])).toBe(a);
    expect(listDestinations([a], [])[0].selected).toBe(true);
    expect(selectDestination([a, b], [], b.id)).toBe(b);
    expect(() => selectDestination([a, b], [])).toThrow(/指定/);
    // 偏好指向的那一家不在场、选中的是按排序落到的：不算明确选定
    expect(() => selectDestination([a, b], ['static:gone', undefined])).toThrow(/指定/);
    // 两格偏好指向的都在场：取选中的那一家
    expect(selectDestination([a, b], [a.id, b.id])).toBe(a);
    expect(() => selectDestination([a], [], 'missing')).toThrow(/不可用/);
    const preferred = entry(b.id, true);
    expect(selectDestination([a, preferred], [undefined, b.id])).toBe(preferred);
    expect(
      listDestinations([a, preferred], [undefined, b.id])
        .filter(item => item.selected)
        .map(item => item.id),
    ).toEqual([b.id]);
    expect(listDestinations([a, b], [])).toEqual([
      { id: a.id, label: '作品站', selected: false, identity: `site/${a.id}` },
      { id: b.id, label: '作品站', selected: false, identity: `site/${b.id}` },
    ]);
  });
  it('无可用目标或登记 ID 冲突时停止，避免写入意外站点', () => {
    expect(() => selectDestination([], [])).toThrow(/没有可用/);
    expect(() => selectDestination([entry('a'), entry('a')], [], 'a')).toThrow(/重复/);
  });

  it('路径的共用规则不认哪家目的地：根上的 _worker.js 照收；给了目的地时再按它另外不收的判', () => {
    expect(sitePathProblem('_worker.js')).toBeUndefined();
    const site = { pathProblem: (path: string) => (path === 'reserved.js' ? '<目的地不收>' : undefined) };
    expect(sitePathProblem('reserved.js', site)).toBe('<目的地不收>');
    expect(sitePathProblem('a/reserved.js', site)).toBeUndefined();
    expect(sitePathProblem('my page.html', site)).toBe('路径里只能有字母、数字、点、下划线与连字符');
    expect(sitePathProblem('reserved.js', {})).toBeUndefined();
  });

  it('目的地的名称取登记时的 label，没有或是空串时用登记 ID', () => {
    expect(destinationLabel(entry('a'))).toBe('作品站');
    expect(destinationLabel({ ...entry('a'), label: '' })).toBe('a');
    expect(destinationLabel({ ...entry('a'), label: undefined })).toBe('a');
  });
});
