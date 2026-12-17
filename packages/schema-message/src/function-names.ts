// ============================================================
// function-names.ts — 发给模型服务的函数名
//
// 模型服务收的函数名有长度上限，超过的整份请求被拒，各家的上限不同。各家适配按自己的上限，发出工具声明与历史里助手的工具调用
// 时换成发出的写法，取回模型的调用时按这一次请求的工具声明换回原名。
// ============================================================

import { fingerprint } from '@aalis/schema-i18n';

/**
 * 函数名发出去的写法：不超过上限 limit（不小于 9）的原样，超过的取前 limit - 9 个字符接 `_` 与整个名字的
 * {@link fingerprint}（8 位小写十六进制），共 limit 个字符；确定的、只随名字与上限变
 */
export function wireFunctionName(name: string, limit: number): string {
  return name.length <= limit ? name : `${name.slice(0, limit - 9)}_${fingerprint(name)}`;
}

/**
 * 按这一次请求声明的函数名与上限 limit，交回把发出去的写法（{@link wireFunctionName}）换回原名的函数：声明里没有的名字（模型编
 * 的）原样交回。两个不同的名字发出去是同一个写法时换不回来，抛 clash 交回的错（交给它两个原名与发出的写法），请求不该发出；
 * 同一个名字声明两次不算
 */
export function originalFunctionNames(
  names: Iterable<string>,
  limit: number,
  clash: (names: { first: string; second: string; name: string }) => Error,
): (wire: string) => string {
  const table = new Map<string, string>();
  for (const name of names) {
    const wire = wireFunctionName(name, limit);
    const taken = table.get(wire);
    if (taken !== undefined && taken !== name) throw clash({ first: taken, second: name, name: wire });
    table.set(wire, name);
  }
  return wire => table.get(wire) ?? wire;
}
