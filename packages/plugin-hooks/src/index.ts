// ============================================================
// @aalis/plugin-hooks — hooks 服务的默认提供者
//
// 归属与撤回由绑定门面的归属表负责：激活关闭时归属表与服务登记同一拍撤回，本表只按条目身份删除。
// ============================================================

import { type HookRegistry, hooks, type MiddlewareFn, type MiddlewareNext, type RunOptions } from '@aalis/api-hooks';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { definePlugin, logger, provide } from '@aalis/core';
import { t } from './texts.js';

interface Entry {
  readonly fn: MiddlewareFn<unknown>;
  /** 逻辑身份，供卡链诊断点名 */
  readonly contextId: string;
  /** 登记序 */
  readonly order: number;
  /** 登记方的位次：链先按它的码元序排，同一位次按登记序 */
  readonly seat: string;
}

export class Registry implements HookRegistry {
  readonly #chains = new Map<string, Entry[]>();

  /**
   * @param onStall 广播型相位的卡链上报；缺省不报
   * @param onRepeat 同一个 handler 再调 next() 的上报；缺省不报
   */
  constructor(
    private readonly onStall?: (hook: string, contextId: string, skipped: number) => void,
    private readonly onRepeat?: (hook: string, contextId: string) => void,
  ) {}

  register(hook: string, fn: MiddlewareFn<unknown>, contextId: string, order: number, seat: string): () => void {
    let list = this.#chains.get(hook);
    if (!list) {
      list = [];
      this.#chains.set(hook, list);
    }
    const entry: Entry = { fn, contextId, order, seat };
    // 按（位次，登记序）插入：插件重启后新号落回它自己的位次里；换提供者时归属表整批重挂，靠它还原原来的次序
    let at = list.length;
    while (at > 0 && (list[at - 1].seat > seat || (list[at - 1].seat === seat && list[at - 1].order > order))) at--;
    list.splice(at, 0, entry);
    return () => {
      // 查当前数组而非闭包捕获的 list：链清空时表项被删，再登记会新建数组
      const current = this.#chains.get(hook);
      const index = current?.indexOf(entry) ?? -1;
      if (!current || index < 0) return;
      current.splice(index, 1);
      if (current.length === 0) this.#chains.delete(hook);
    };
  }

  async run(hook: string, data: unknown, defaultAction?: () => Promise<void>, opts?: RunOptions): Promise<boolean> {
    // 快照：handler 执行中登记 / 退订不扰动本次遍历的游标
    const snapshot = [...(this.#chains.get(hook) ?? [])];
    let index = 0;
    let reachedEnd = false;
    const next: MiddlewareNext = async () => {
      while (index < snapshot.length) {
        const entry = snapshot[index++];
        // 运行途中已撤回的 handler 跳过
        if (!this.#chains.get(hook)?.includes(entry)) continue;
        // 每个 handler 拿到自己的 next，只能调一次：再调的话游标已经往后走了，会越过上一次停在那里的 handler
        // （截停的、抛错的、还没返回的）接着往下，走到底时默认动作再执行一遍。包装不是 async：第一次调用交回的就是
        // 链自己的 Promise，不多绕微任务。再调时交回被拒的 Promise，并先挂上空处理：等它的照样收到这个错，
        // 没等的不成为未处理的拒绝（宿主把未处理的拒绝当致命错误，一个插件的这种写法不该带走整个进程），
        // 它也就收不到这个错：另报一次，点名是哪个 handler
        let called = false;
        await entry.fn(data, () => {
          if (called) {
            try {
              this.onRepeat?.(hook, entry.contextId);
            } catch {
              // 上报失败不影响主流程
            }
            const refused = Promise.reject(new Error(`钩子 ${hook}: handler(来自 ${entry.contextId}) 重复调用 next()`));
            refused.catch(() => {});
            return refused;
          }
          called = true;
          return next();
        });
        // 它没调 next()，其后的 handler 被静默跳过——广播型相位点名肇事者
        if (opts?.warnOnStall && !called && index < snapshot.length) {
          try {
            this.onStall?.(hook, entry.contextId, snapshot.length - index);
          } catch {
            // 上报失败不影响主流程
          }
        }
        return;
      }
      reachedEnd = true;
      if (defaultAction) await defaultAction();
    };
    await next();
    return reachedEnd;
  }
}

export default definePlugin({
  name: '@aalis/plugin-hooks',
  displayName: t('displayName'),
  subsystem: 'core',
  uses: { provide, logger },
  apply({ provide, logger }) {
    provide.use(
      hooks,
      new Registry(
        (hook, contextId, skipped) =>
          logger.use.warn(`钩子 ${hook}: handler(来自 ${contextId}) 未调用 next()，其后 ${skipped} 个 handler 被跳过`),
        (hook, contextId) =>
          logger.use.warn(`钩子 ${hook}: handler(来自 ${contextId}) 重复调用 next()，多出的调用被拒绝`),
      ),
    );
  },
});
