import { describe, expect, it } from 'vitest';
import { deepMergeDefaults, removeExtraFields } from '../../packages/schema-config/src/index.js';

// ════════════════════════════════════════════════════════════
// removeExtraFields 按 schema 的键裁未知字段，deepMergeDefaults 把默认值深合并进配置。@aalis/core 的配置同步与
// host-config 的 applyPluginConfig 补默认值、裁剪都用这两个。
// ════════════════════════════════════════════════════════════

describe('removeExtraFields', () => {
  it('顶层未知键裁掉并记入 removed；schema 内的键原样保留', () => {
    const removed: string[] = [];
    const out = removeExtraFields({ known: 1, junk: 'x' }, { known: { type: 'number', label: 'K' } }, removed);
    expect(out).toEqual({ known: 1 });
    expect(removed).toEqual(['junk']);
  });

  it('嵌套 SchemaGroup：子键裁掉且 removed 带点号前缀', () => {
    const removed: string[] = [];
    const schema = {
      g: { label: 'G', fields: { in: { type: 'number', label: 'I' } } },
    };
    const out = removeExtraFields({ g: { in: 2, deepJunk: 'y' }, keep: 1 }, schema, removed);
    expect(out).toEqual({ g: { in: 2 } });
    expect(removed.sort()).toEqual(['g.deepJunk', 'keep']);
  });

  it('SchemaGroup 字段的值不是纯对象（字符串、数字、null、数组）：原样保留，不往里裁', () => {
    const removed: string[] = [];
    const schema = { g: { label: 'G', fields: { in: { type: 'number', label: 'I' } } } };
    for (const value of ['ab', 5, null, [{ junk: 1 }]]) {
      expect(removeExtraFields({ g: value }, schema, removed)).toEqual({ g: value });
    }
    expect(removed).toEqual([]);
  });

  it('map 字段的值整体保留，不按键裁剪', () => {
    const removed: string[] = [];
    const out = removeExtraFields({ env: { TOKEN: 'x', OTHER: 'y' } }, { env: { type: 'map', label: 'E' } }, removed);
    expect(out).toEqual({ env: { TOKEN: 'x', OTHER: 'y' } });
    expect(removed).toEqual([]);
  });

  it('type 为 array 的值整段保留，不拆元素', () => {
    const removed: string[] = [];
    const schema = { hosts: { type: 'array', label: 'H', items: { k: { type: 'string', label: 'K' } } } };
    const hosts = [{ k: 'a', extra: 1 }];
    const out = removeExtraFields({ hosts }, schema, removed);
    expect(out.hosts).toBe(hosts);
    expect(removed).toEqual([]);
  });

  it('只认 schema 的自有键：与原型同名的配置键（toString、valueOf）照样裁掉', () => {
    const removed: string[] = [];
    const out = removeExtraFields(
      { known: 1, toString: 'x', valueOf: 2 },
      { known: { type: 'number', label: 'K' } },
      removed,
    );
    expect(out).toEqual({ known: 1 });
    expect(removed).toEqual(['toString', 'valueOf']);
  });
});

describe('deepMergeDefaults', () => {
  it('只填缺失的自有键：默认值里与原型同名的键（valueOf）照样补上，已有值（含 null）不覆盖', () => {
    const out = deepMergeDefaults({ valueOf: 1, a: 2, g: { x: 1, y: 2 } }, { a: null, g: { x: 9 } });
    expect(Object.hasOwn(out, 'valueOf')).toBe(true);
    expect(out).toEqual({ valueOf: 1, a: null, g: { x: 9, y: 2 } });
  });

  it('两边都是纯对象才往里并：现有的值或默认值有一边不是纯对象时，现有的值原样留着', () => {
    expect(deepMergeDefaults({ g: { x: 1 } }, { g: 'text' })).toEqual({ g: 'text' });
    expect(deepMergeDefaults({ g: { x: 1 } }, { g: [1] })).toEqual({ g: [1] });
    expect(deepMergeDefaults({ tags: ['a'], name: 'ab' }, { tags: { x: 1 }, name: { y: 2 } })).toEqual({
      tags: { x: 1 },
      name: { y: 2 },
    });
  });
});
