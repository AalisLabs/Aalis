import type { App } from './app.js';
import { closingBlocker } from './slow-plugins.js';

/**
 * 停掉 App，至多等 seconds 秒，0 表示一直等；交回停完了没有。内核不计时：一个插件的清理不返回，`stop()` 就一直不落定。
 * 到时记一条，点出还在关的插件与各自在等谁，然后交回 false：调用方照常写完日志、退出进程。
 * seconds 不超过 2147483：用定时器计时，定时器最长 2^31−1 毫秒，更长的会被它当成 1 毫秒。
 */
export async function stopWithin(app: Pick<App, 'stop' | 'plugins' | 'logger'>, seconds: number): Promise<boolean> {
  const stopped = app.stop().then(() => true);
  if (seconds === 0) return stopped;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), seconds * 1000);
  });
  const done = await Promise.race([stopped, expired]);
  clearTimeout(timer);
  if (done) return true;
  const closing = app.plugins
    .getStatus()
    .filter(entry => entry.state === 'deactivating')
    .map(entry => `${entry.instanceId}（${closingBlocker(entry)}）`);
  app.logger.error(
    `停机等了 ${seconds} 秒还没做完，不再等。${
      closing.length > 0 ? `还在关的插件：${closing.join('、')}` : '插件都已关完，没返回的是宿主自己的清理'
    }`,
  );
  return false;
}
