/**
 * 对 target（进程号；负数为进程组号）发 0 号信号，只探测不打：在交回 true，不在（ESRCH）交回 false。用例只探测自己起的
 * 进程，别的错误（如 EPERM：这个号已归别的用户的进程）答不了自己起的那个还在不在，照原样抛出
 */
export function alive(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}
