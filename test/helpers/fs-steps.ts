/** 在被测代码的每一次 node:fs/promises 调用之前插进一步：用例 vi.mock 这个模块，交回 {@link stepped} 包过的 */
export const fsSteps = {
  /** 每次调用之前另做的一步，path 是那次调用的第一个参数 */
  before: undefined as ((path: unknown) => void) | undefined,
};

/** fs 的每个函数在调用之前先做 {@link fsSteps} 的 before */
export const stepped = <T extends object>(fs: T): T =>
  Object.fromEntries(
    Object.entries(fs).map(([name, value]) => [
      name,
      typeof value !== 'function'
        ? value
        : (...args: unknown[]) => {
            fsSteps.before?.(args[0]);
            return value(...args);
          },
    ]),
  ) as T;

/**
 * 反复做 act：每一遍先 lay 摆好，第 n 遍在 act 的第 n 次系统调用之前做一次 step（n 从 from 起），做完交 check 看（act 抛错的交
 * undefined），到 act 不满 n 次为止。给了 undo 的，下一次系统调用之前（没有下一次的，做完之后）还原。给了 inside 的，只数查它里面的，
 * 不跟随链接的写法（macOS 的前缀、Linux 上经打开的目录）也算
 */
export async function atEveryStep<T>({
  lay,
  step,
  undo,
  act,
  check,
  from = 1,
  inside = '',
}: {
  lay: () => void;
  step: () => void;
  undo?: () => void;
  act: () => Promise<T>;
  check: (when: string, got: T | undefined) => void;
  from?: number;
  inside?: string;
}): Promise<void> {
  for (let nth = from, stepping = true; stepping; nth++) {
    lay();
    let calls = 0;
    fsSteps.before = path => {
      const at = String(path).replace(/^\/\.nofollow/, '');
      if (!at.startsWith(inside) && !at.startsWith('/proc/self/fd/')) return;
      if (++calls === nth) step();
      if (calls === nth + 1) undo?.();
    };
    const got = await act().catch(() => undefined);
    fsSteps.before = undefined;
    stepping = calls >= nth;
    if (calls === nth) undo?.();
    check(`第 ${nth} 次调用之前换的`, got);
  }
}
