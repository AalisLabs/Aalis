import type { MemoryService } from '../../packages/api-memory/src/index.js';

/**
 * 记忆服务的一层代理：overrides 里的键换掉（给 undefined 即去掉这个可选方法），其余照原样。inner 要是提供者本身，不是业务句柄：
 * 代理以更高的优先级登记之后，经句柄会打回代理自己
 */
export function wrapMemory(
  inner: MemoryService,
  overrides: Partial<Record<keyof MemoryService, unknown>>,
): MemoryService {
  return new Proxy(inner, {
    get(target, key) {
      if (key in overrides) return overrides[key as keyof MemoryService];
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
