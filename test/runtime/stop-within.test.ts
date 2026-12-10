import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, definePlugin, defineService, type Logger, lifecycle, provide } from '../../packages/core/src/index.js';
import { stopWithin } from '../../packages/runtime/src/stop.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 宿主给停机设的等待上限。内核不计时：一个插件的清理不返回，stop() 就一直不落定。
// 这里钉住：到时记一条，点出还在关的插件与各自在等谁，然后交回 false（调用方照常写完日志、退出进程）；
// 按时关完的交回 true，不记、不留定时器；上限为 0 表示一直等。
// ════════════════════════════════════════════════════════════

function world() {
  const errors: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error: (message: string) => void errors.push(message),
    child: () => logger,
  };
  return { app: new App({ logger }), errors };
}

const store = defineService<{ save(): void }>('__t:stop-within-store');

afterEach(() => void vi.useRealTimers());

describe('stopWithin', () => {
  it('到时还没关完：记一条，点出还在关的插件与各自在等谁，然后交回 false', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { app, errors } = world();
    const cleanup = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'store',
        uses: { provide },
        apply: ({ provide }) => void provide.use(store, { save() {} }),
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'stuck',
        uses: { store, lifecycle },
        apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => cleanup.promise),
      }),
    );
    await app.plugins.register(definePlugin({ name: 'quick', apply() {} }));

    let stopped: boolean | undefined;
    const stopping = stopWithin(app, 30).then(done => {
      stopped = done;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect([stopped, errors]).toEqual([undefined, []]);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(stopped).toBe(false);
    expect(errors).toEqual([
      '停机等了 30 秒还没做完，不再等。还在关的插件：store（在等 stuck）、stuck（自己的初始化、撤回或清理没返回）',
    ]);

    cleanup.resolve();
    await app.stop();
  });

  it('到时插件都已关完、宿主自己的清理没返回：照样记一条、交回 false', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { app, errors } = world();
    const cleanup = deferred();
    app.bind({ lifecycle }).lifecycle.use.onDispose(() => cleanup.promise);
    await app.plugins.register(definePlugin({ name: 'quick', apply() {} }));

    const stopping = stopWithin(app, 5);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await stopping).toBe(false);
    expect(errors).toEqual(['停机等了 5 秒还没做完，不再等。插件都已关完，没返回的是宿主自己的清理']);

    cleanup.resolve();
    await app.stop();
  });

  it('按时关完：交回 true，不记，返回时已经停完，不留定时器', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { app, errors } = world();
    let cleaned = false;
    await app.plugins.register(
      definePlugin({
        name: 'tidy',
        uses: { lifecycle },
        apply: ({ lifecycle }) =>
          void lifecycle.use.onDispose(async () => {
            await Promise.resolve();
            cleaned = true;
          }),
      }),
    );

    expect(await stopWithin(app, 30)).toBe(true);
    expect([cleaned, errors, vi.getTimerCount()]).toEqual([true, [], 0]);
  });

  it('上限为 0：一直等到停完、交回 true，不设定时器', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { app, errors } = world();
    const cleanup = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'stuck',
        uses: { lifecycle },
        apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => cleanup.promise),
      }),
    );

    let stopped: boolean | undefined;
    const stopping = stopWithin(app, 0).then(done => {
      stopped = done;
    });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(stopped).toBeUndefined();
    cleanup.resolve();
    await stopping;
    expect(stopped).toBe(true);
    expect(errors).toEqual([]);
  });
});
