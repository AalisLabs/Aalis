/** 退出时还有没返回的文件读写与域名解析，再等这么久：做得完的在这段里做完 */
const UNRETURNED_WAIT_MS = 1000;

/**
 * 以 `code` 结束本进程。宿主启动之后的退出都走这里，不直接调 `process.exit`。
 *
 * `process.exit` 跑完退出钩子之后，要等线程池里的活全做完才结束进程。其中一个系统调用不返回（断开的网络盘、没有写端的
 * 命名管道）就一直等下去：JS 已经不再跑，终止信号没人处理，服务管理器看进程还在，也不会启动新的。所以退出时还有没返回的，
 * 再等 {@link UNRETURNED_WAIT_MS}，把整个进程换成一个以同样退出码结束的 shell，占着的线程随之去掉。不给自己发 SIGKILL：
 * 退出码会丢，服务管理器按它决定要不要重新启动。Windows 上换不了（`process.execve` 一调就抛错），照旧一直等。
 */
export function exitProcess(code: number): never {
  // 关文件的那一种（CloseReq）不算：做完了也还列着一拍，平常每次退出都有
  const unreturned = process.getActiveResourcesInfo().some(name => /^(FS|GetAddrInfo|GetNameInfo)Req/.test(name));
  if (process.platform !== 'win32' && unreturned) {
    // 此刻才登记，排在别的退出钩子之后：进程换掉之后的钩子不再跑
    process.on('exit', final => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, UNRETURNED_WAIT_MS);
      process.execve?.('/bin/sh', ['sh', '-c', `exit ${final}`], {});
    });
  }
  process.exit(code);
}
