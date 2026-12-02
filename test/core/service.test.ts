import { describe, expect, it } from 'vitest';
import { ServiceContainer } from '../../packages/core/src/primitives/services.js';

const OWNER = Symbol('owner');

describe('ServiceContainer', () => {
  it('注册并查询单个服务', () => {
    const c = new ServiceContainer();
    c.register('__t:llm', { name: 'openai' }, 'plugin-llm-openai', OWNER, {});
    const svc = c.get<{ name: string }>('__t:llm');
    expect(svc?.name).toBe('openai');
  });

  it('getAll 返回所有提供者', () => {
    const c = new ServiceContainer();
    c.register('__t:llm', { name: 'openai' }, 'plugin-llm-openai', OWNER, {});
    c.register('__t:llm', { name: 'deepseek' }, 'plugin-llm-deepseek', OWNER, {});
    const all = c.getAll('__t:llm');
    expect(all).toHaveLength(2);
  });

  it('unregisterByOwner 按清理归属整体清理', () => {
    const c = new ServiceContainer();
    const x = Symbol('plug-x');
    const y = Symbol('plug-y');
    c.register('a', { v: 1 }, 'plug-x', x, {});
    c.register('b', { v: 2 }, 'plug-x', x, {});
    c.register('c', { v: 3 }, 'plug-y', y, {});
    c.unregisterByOwner(x);
    expect(c.get('a')).toBeUndefined();
    expect(c.get('b')).toBeUndefined();
    expect(c.get('c')).toEqual({ v: 3 });
  });

  it('offered 交出归属此刻有条目的服务名：一个服务下它的条目全撤回了就不再交出；按归属摘除返回的服务名按它登记的先后', () => {
    const c = new ServiceContainer();
    const x = Symbol('plug-x');
    const y = Symbol('plug-y');
    c.register('b', { v: 0 }, 'plug-y', y, {});
    const off = c.register('a', { v: 1 }, 'plug-x', x, {});
    c.register('c', { v: 2 }, 'plug-x', x, {});
    c.register('b', { v: 3 }, 'plug-x', x, {});
    off();
    expect([...c.offered(x)]).toEqual(['c', 'b']);
    expect(c.unregisterByOwner(x)).toEqual(['c', 'b']);
    expect([...c.offered(x)]).toEqual([]);
    expect(c.getServiceNames()).toEqual(['b']);
    expect(c.get('b')).toEqual({ v: 0 });
  });

  it('同一个归属在一个服务下登记两条、撤回其中一条：名字还在，按归属摘除时另一条也摘掉', () => {
    const c = new ServiceContainer();
    const x = Symbol('plug-x');
    const off = c.register('a', { v: 1 }, 'plug-x/one', x, {});
    c.register('a', { v: 2 }, 'plug-x/two', x, {});
    off();
    expect([...c.offered(x)]).toEqual(['a']);
    expect(c.unregisterByOwner(x)).toEqual(['a']);
    expect(c.getServiceNames()).toEqual([]);
  });

  it('unregisterByOwner 按归属清，不看逻辑身份：同归属的所有条目都清掉', () => {
    const c = new ServiceContainer();
    const x = Symbol('plug-x');
    const y = Symbol('plug-y');
    c.register('__t:llm', { v: 1 }, 'plug-x/m1', x, {});
    c.register('__t:llm', { v: 2 }, 'plug-x/m2', x, {});
    c.register('__t:llm', { v: 3 }, 'plug-y', y, {});
    c.register('__t:llm', { v: 4 }, 'elsewhere/m3', x, {}); // 不带 plug-x 前缀但同 owner：也要被清
    c.unregisterByOwner(x);
    expect(c.getAll('__t:llm')).toHaveLength(1);
    expect(c.get<{ v: number }>('__t:llm')?.v).toBe(3);
  });

  it('同 contextId 不同 owner：清一个不动另一个（同名 Context 互不误清）', () => {
    const c = new ServiceContainer();
    const a = Symbol('dup');
    const b = Symbol('dup');
    c.register('svc', { g: 1 }, 'dup', a, {});
    c.register('svc', { g: 2 }, 'dup', b, {});
    c.unregisterByOwner(a);
    expect(c.getAll('svc')).toHaveLength(1);
    expect(c.get<{ g: number }>('svc')?.g).toBe(2);
  });

  it('无 owner 的条目不被 unregisterByOwner 触及（绕过门面者用返回值自管）', () => {
    const c = new ServiceContainer();
    const off = c.register('svc', { g: 0 }, 'dup', OWNER, {});
    c.unregisterByOwner(Symbol('dup'));
    expect(c.getAll('svc')).toHaveLength(1);
    off();
    expect(c.getAll('svc')).toHaveLength(0);
    off();
    c.register('svc', { g: 1 }, 'later', OWNER, {});
    off();
    expect(c.getAll('svc'), '条目已不在时再退订无动作，不误删同名的新条目').toHaveLength(1);
  });

  it('没有任何提供者时 prefer 照收，提供者登记后偏好生效', () => {
    const c = new ServiceContainer();
    c.prefer('__t:late', 'late');
    c.register('__t:late', { v: 'early' }, 'early', OWNER, { priority: 10 });
    c.register('__t:late', { v: 'late' }, 'late', OWNER, {});
    expect(c.get('__t:late')).toEqual({ v: 'late' });
  });

  it('多提供者按 priority 解析（偏好之外）', () => {
    const c = new ServiceContainer();
    c.register('__t:llm', { name: 'low' }, 'p1', OWNER, {});
    c.register('__t:llm', { name: 'high' }, 'p2', OWNER, { priority: 50 });
    expect(c.get<{ name: string }>('__t:llm')?.name).toBe('high');
  });
});

describe('ServiceContainer unregisterByOwner', () => {
  it('同一 owner 在同一服务名下相邻的多条登记全部清掉', () => {
    const c = new ServiceContainer();
    const a = Symbol('a');
    c.register('__t:llm', { v: 1 }, 'plugin-a', a, {});
    c.register('__t:llm', { v: 2 }, 'plugin-a/sub', a, {});
    c.register('__t:llm', { v: 3 }, 'plugin-b', Symbol('b'), {});
    expect(c.unregisterByOwner(a)).toEqual(['__t:llm']);
    expect(c.getAll('__t:llm').map(e => e.instance)).toEqual([{ v: 3 }]);
  });
});

describe('ServiceContainer 的枚举方法', () => {
  it('getAll 返回投影快照：改动返回值（数组与元素）都不影响容器', () => {
    const c = new ServiceContainer();
    c.register('__t:llm', { v: 1 }, 'plugin-a', OWNER, { priority: 5 });
    const views = c.getAll('__t:llm');
    views[0]!.priority = 999;
    views[0]!.contextId = 'hijacked';
    views.length = 0;
    expect(c.getAll('__t:llm')).toEqual([{ instance: { v: 1 }, contextId: 'plugin-a', priority: 5, label: undefined }]);
    expect(c.get('__t:llm')).toEqual({ v: 1 });
  });
});
