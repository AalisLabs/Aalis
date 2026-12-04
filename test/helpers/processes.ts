/**
 * 对 target（进程号；负数为进程组号）发 0 号信号，只探测不打：在交回 true，不在（ESRCH）交回 false。探进程组得 EPERM 也算
 * 不在：macOS 上组里只剩已退出、还没被父进程收走的进程时报的是它。用例只探测自己起的进程，别的错误（如探进程号得
 * EPERM：这个号已归别的用户的进程）答不了自己起的那个还在不在，照原样抛出
 */
export function alive(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === 'ESRCH' || (code === 'EPERM' && target < 0)) return false;
    throw err;
  }
}
