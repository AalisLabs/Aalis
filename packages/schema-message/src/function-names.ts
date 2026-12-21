// ============================================================
// function-names.ts — 发给模型服务的函数名
//
// 模型服务收的函数名只含字母、数字、`_` 与 `-`，至少 1 个字符，另有长度上限，各家的上限不同；不合的整份请求被拒。各家适配按
// 自己的上限，发出工具声明与历史里助手的工具调用时换成发出的写法，取回模型的调用时按这一次请求发出的名字换回原名。
// ============================================================

import { fingerprint } from '@aalis/schema-i18n';

/**
 * 函数名发出去的写法：不超过上限 limit（不小于 9）、非空、只含字母、数字、`_` 与 `-` 的原样；别的把字母、数字、`_` 与 `-` 以外
 * 的每个 UTF-16 码元换成 `_`，取前 limit - 9 个字符，接 `_` 与整个原名的 {@link fingerprint}（8 位小写十六进制），至多 limit
 * 个字符。确定的、只随名字与上限变
 */
export function wireFunctionName(name: string, limit: number): string {
  return name.length <= limit && /^[A-Za-z0-9_-]+$/.test(name)
    ? name
    : `${name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, limit - 9)}_${fingerprint(name)}`;
}

/**
 * 按这一次请求发出的函数名（工具声明与历史里助手的工具调用）与上限 limit，交回把发出去的写法（{@link wireFunctionName}）换回
 * 原名的函数：这次没有发出的名字（模型编的）原样交回。两个不同的名字发出去是同一个写法时换不回来，抛 clash 交回的错（交给它两个
 * 原名与发出的写法），请求不该发出；同一个名字出现两次不算
 */
export function originalFunctionNames(
  request: {
    tools?: readonly { function: { name: string } }[];
    messages: readonly { toolCalls?: readonly { function: { name: string } }[] }[];
  },
  limit: number,
  clash: (names: { first: string; second: string; name: string }) => Error,
): (wire: string) => string {
  const table = new Map<string, string>();
  const add = (name: string) => {
    const wire = wireFunctionName(name, limit);
    const taken = table.get(wire);
    if (taken !== undefined && taken !== name) throw clash({ first: taken, second: name, name: wire });
    table.set(wire, name);
  };
  for (const tool of request.tools ?? []) add(tool.function.name);
  for (const message of request.messages) for (const call of message.toolCalls ?? []) add(call.function.name);
  return wire => table.get(wire) ?? wire;
}
