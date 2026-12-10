/**
 * 配置值的危险键过滤与纯对象/数组拷贝。
 *
 * 外来 JSON / YAML 都会把 `__proto__` 解成自有键：留在配置里，之后谁把它逐键赋值到别的对象上（合并默认值、按 schema 改写）
 * 就换掉那个对象的原型，所以拷贝时滤掉。`constructor` / `prototype` 同属配置层无合法含义的键，一并跳过。
 *
 * 拷贝只服务「调用方与插件不得经共享的引用改到实例配置」：登记与重载时把入参拷进注册表，每次激活与 getPlugin 再各交一份拷贝。
 * 纯对象与普通数组逐层拷，同一条路径上再遇到自己即环，抛错；共享而无环的引用照常拷成两份。
 * Date / Map / 类实例（含数组子类）等原子值按引用透传，调用方不得依赖其不可变。
 *
 * 规则与 `@aalis/schema-config` 的 `cloneConfigObject` 对齐（core 不依赖任何包；该包不依赖 core 的运行时，
 * WebUI 前端也引它）。防漂移：`test/architecture/config-copy-parity.test.ts`。
 */

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainConfigObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 原型就是 Array.prototype 的数组；数组子类按类实例透传 */
function isPlainConfigArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype;
}

/** 自有可枚举键逐个拷进新的纯对象，危险键跳过 */
function cloneEntries(obj: object, path: Set<object>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(obj)
      .filter(([key]) => !UNSAFE_KEYS.has(key))
      .map(([key, item]) => [key, cloneConfigValue(item, path)]),
  );
}

/** path：当前这条路径上的纯对象与数组。抛错时整次拷贝作废，path 不必复原 */
function cloneConfigValue(value: unknown, path: Set<object>): unknown {
  const array = isPlainConfigArray(value);
  if (!array && !isPlainConfigObject(value)) return value;
  if (path.has(value)) throw new Error('配置里有环状引用');
  path.add(value);
  // 数组按下标逐项拷进新数组：map 会经数组自己带的 constructor（species）造出别的类的实例
  const out = array
    ? Array.from({ length: value.length }, (_, i) => cloneConfigValue(value[i], path))
    : cloneEntries(value, path);
  path.delete(value);
  return out;
}

/** 总是新建纯对象：入参是类实例时取它的自有可枚举键；null、undefined 抛错 */
export function cloneConfigObject(obj: Record<string, unknown>): Record<string, unknown> {
  return cloneEntries(obj, new Set([obj]));
}

/** 管理动作收下的配置：只收纯对象，null、数组、原始值与类实例抛错（不转换成别的形状、也不当空配置），再拷成自己的一份 */
export function ownConfigObject(value: unknown): Record<string, unknown> {
  if (!isPlainConfigObject(value)) throw new Error('配置须为纯对象，不能是 null、数组、原始值或类实例');
  return cloneConfigObject(value);
}
