import { lifecycle, type PluginStatusEntry } from '@aalis/kernel';
import type { App } from './app.js';

/** 停在初始化或关闭里满这么多秒就点出来 */
const SLOW_SECONDS = 30;

/** 一个正在关的插件还没关完的原因：在等谁，还是它自己的那一段没返回 */
export function closingBlocker({ waitingFor }: Pick<PluginStatusEntry, 'waitingFor'>): string {
  return waitingFor?.length ? `在等 ${waitingFor.join('、')}` : '自己的初始化、撤回或清理没返回';
}

/**
 * 点出初始化或关闭迟迟不结束的插件。内核不计时：一个 `apply` 不返回，条目一直停在 `activating`，必需它还没发布的服务的
 * 插件一直等着；一个清理不返回，条目一直停在 `deactivating`，等它关完的管理动作一直不返回，都没有别的迹象。宿主看到一个
 * 条目进了这两种状态之一就给它起一个定时器，它离开这个状态时清掉；到点还停在同一个状态的记一条 warn 点出它，这一次不再记。
 * 停机期间不记：那时没关完的由停机等待的上限报。
 * 状态通知是合并过的：两次通知之间离开又回到同一个状态的，宿主看不到中间，与前一次算同一次。
 * 须在登记任何插件之前调用：接上时已经在这两种状态里的要到下一次状态通知才被看到。订阅随根激活撤回，定时器在根激活清理时清掉。
 */
export function reportSlowPlugins(app: Pick<App, 'bind' | 'plugins' | 'logger' | 'stopping'>): void {
  /** 宿主看到的停在这两种状态里的实例 → 那个状态与它的定时器。到点之后这一项留着，所以同一次只计一次时 */
  const timers = new Map<string, { state: PluginStatusEntry['state']; timer: ReturnType<typeof setTimeout> }>();
  const slow = (): Map<string, PluginStatusEntry> =>
    new Map(
      app.plugins
        .getStatus()
        .filter(entry => entry.state === 'activating' || entry.state === 'deactivating')
        .map(entry => [entry.instanceId, entry]),
    );
  app.plugins.watch(() => {
    const now = slow();
    for (const [id, { state, timer }] of timers) {
      if (now.get(id)?.state === state) continue;
      clearTimeout(timer);
      timers.delete(id);
    }
    for (const [id, { state }] of now) {
      if (timers.has(id)) continue;
      // 到点再读一次状态：状态通知只说随后到，这时它可能已经不在这个状态；停机开始之后通知不再来
      const expired = (): void => {
        const entry = slow().get(id);
        if (app.stopping || entry?.state !== state) return;
        app.logger.warn(
          state === 'activating'
            ? `插件 "${id}" 的初始化过了 ${SLOW_SECONDS} 秒还没返回，仍在等`
            : `插件 "${id}" 的关闭过了 ${SLOW_SECONDS} 秒还没做完：${closingBlocker(entry)}`,
        );
      };
      timers.set(id, { state, timer: setTimeout(expired, SLOW_SECONDS * 1000) });
    }
  });
  app.bind({ lifecycle }).lifecycle.use.onDispose(() => {
    for (const { timer } of timers.values()) clearTimeout(timer);
  });
}
