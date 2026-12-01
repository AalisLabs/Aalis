import { type App, lifecycle } from '@aalis/core';

/** 初始化停在 activating 满这么多秒就点出来 */
const SLOW_SECONDS = 30;

/**
 * 点出初始化迟迟不返回的插件。内核不计时：一个 `apply` 不返回，条目一直停在 `activating`，必需它还没发布的服务的插件
 * 一直等着，没有别的迹象。宿主看到一个条目在初始化就给它起一个定时器，它不再是 `activating` 时清掉；到点还在
 * 初始化的记一条 warn 点出它，这一次不再记。被定下要关的不算：它显示 `deactivating`，停机时还没关完的由停机等待的上限报。
 * 状态通知是合并过的：两次通知之间关完又起了一次的，宿主看不到中间，与前一次算同一次。
 * 须在登记任何插件之前调用：接上时已经在初始化的要到下一次状态通知才被看到。订阅随根激活撤回，定时器在根激活清理时清掉。
 */
export function reportSlowActivations(app: Pick<App, 'bind' | 'plugins' | 'logger'>): void {
  /** 宿主看到的正在初始化的实例 → 它的定时器。到点之后这一项留着，所以同一次初始化只计一次时 */
  const timers = new Map<string, NodeJS.Timeout>();
  const activating = (): Set<string> =>
    new Set(
      app.plugins
        .getStatus()
        .filter(entry => entry.state === 'activating')
        .map(entry => entry.instanceId),
    );
  app.plugins.watch(() => {
    const now = activating();
    for (const [id, timer] of timers) {
      if (now.has(id)) continue;
      clearTimeout(timer);
      timers.delete(id);
    }
    for (const id of now) {
      if (timers.has(id)) continue;
      // 到点再读一次状态：停机开始之后通知不再来，那时还在初始化的已经显示 deactivating
      const expired = (): void => {
        if (activating().has(id)) app.logger.warn(`插件 "${id}" 的初始化过了 ${SLOW_SECONDS} 秒还没返回，仍在等`);
      };
      timers.set(id, setTimeout(expired, SLOW_SECONDS * 1000));
    }
  });
  app.bind({ lifecycle }).lifecycle.use.onDispose(() => {
    for (const timer of timers.values()) clearTimeout(timer);
  });
}
