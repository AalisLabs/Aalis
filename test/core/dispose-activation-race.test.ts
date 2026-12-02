import { describe, expect, it } from 'vitest';
import { validateDefinition } from '../../packages/core/src/composition/plugin-definition.js';
import { DefaultLogger, definePlugin, type Logger, lifecycle } from '../../packages/core/src/index.js';
import type { Activation } from '../../packages/core/src/orchestration/activation.js';
import { activatePlugin, type PluginRecord, stateOf } from '../../packages/core/src/orchestration/plugin-activation.js';
import { closeActivations, createActivationFixture, spawnActivation } from '../helpers/activation.js';
import { deferred } from '../helpers/deferred.js';

// ============================================================
// 关闭与还没完成的初始化：关完时，初始化里迟到登记的异步清理已经落定。
//
// 全仓最常见的资源写法是 apply 里先 await 拿资源、再挂 onDispose（连库之后建索引、开库、建表都是这个形状）。
// 被定下要关时 apply 可能还停在获取里：关闭等这次初始化落定，onDispose 才赶得上进清理链、被等到；不等的话它到达时
// 清理链已经取走，就地执行，异步返回值没人等，关完时资源还没关。
//
// 本文件直接在激活上测这一条（closeActivations 定下并等关完），另有一条经真实的 activatePlugin；管理动作在初始化途中
// 拿下插件的路径由 test/core/admin-during-activation.test.ts 测。
//
// 时序不靠计时：`acquire` 不放行，apply 就不落定，「定下要关时 apply 还没返回」是结构保证。
// ============================================================

/** 让手头排着的微任务都跑完：之后还没发生的，是在等别的事落定 */
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * 造出竞态窗口：apply 里 `await` 一段获取，获取完才挂异步清理。`acquire` 不放行，apply 就停在获取里；清理开始后停在
 * `release` 上，由用例放行。
 *
 * @param track 是否把 apply 登记给资源记录（与 activatePlugin 的做法相同）
 */
function startPlugin(ctx: Activation, track: boolean) {
  const acquire = deferred();
  const disposing = deferred();
  const release = deferred();
  const state = { started: false, released: false };
  const applying = (async () => {
    await acquire.promise; // 模拟 await client.connect()
    ctx.resources.onDispose(async () => {
      state.started = true;
      disposing.resolve();
      await release.promise; // 模拟异步关闭、落盘
      state.released = true;
    });
  })();
  if (track) ctx.resources.trackInitialization(applying);
  return { applying, state, acquire, disposing, release };
}

describe('关闭与还没完成的初始化之间的竞态', () => {
  it('登记了初始化的激活：关完时，初始化里迟到登记的异步清理已经落定', async () => {
    const { host } = createActivationFixture();
    const ctx = spawnActivation(host, 'p');
    const { applying, state, acquire, disposing, release } = startPlugin(ctx, true);

    // `acquire` 没放行，apply 必定停在获取里，此刻定下要关
    let closed = false;
    const closing = closeActivations(host, ctx).then(() => {
      closed = true;
    });
    await tick();
    expect(closed).toBe(false);
    acquire.resolve();
    await disposing.promise;
    await tick();
    expect(closed).toBe(false);
    release.resolve();
    await closing;

    // 这是本用例的全部意义：关完的那一刻资源必须已经关掉，而不是「最终会关」。停机之后进程立刻退出，没有「最终」。
    expect(state.released).toBe(true);
    await applying;
  });

  it('反向验证：不登记初始化时关闭不等它，上一条的承诺落空（证明实现坏掉时上一条会失败）', async () => {
    const { host } = createActivationFixture();
    const ctx = spawnActivation(host, 'p');
    const { applying, state, acquire, release } = startPlugin(ctx, false);

    // 没登记：关闭不等 apply，`acquire` 没放行也照样关完，承诺落空
    await closeActivations(host, ctx);
    expect(state.started).toBe(false);

    // 但资源不会漏：迟到的清理在登记时就地执行，只是没被等到
    acquire.resolve();
    await applying;
    expect(state.started).toBe(true);
    release.resolve();
  });

  it('apply 抛错也算落定，不把关闭卡住', async () => {
    const { host } = createActivationFixture();
    const ctx = spawnActivation(host, 'p');
    const acquire = deferred();
    let released = false;
    const applying = (async () => {
      await acquire.promise;
      ctx.resources.onDispose(async () => {
        released = true;
      });
      throw new Error('apply 失败');
    })();
    ctx.resources.trackInitialization(applying);
    applying.catch(() => {}); // 调用方自行处理失败（activatePlugin 的 catch）

    const closing = closeActivations(host, ctx);
    acquire.resolve();
    await closing;
    // 抛错前挂上的清理仍应被等到
    expect(released).toBe(true);
  });

  it('根等名下的插件激活关完：插件的初始化与迟到登记的异步清理都落定之后，根才关完', async () => {
    const { host } = createActivationFixture();
    const child = spawnActivation(host, 'child');
    const { applying, state, acquire, disposing, release } = startPlugin(child, true);

    const closing = closeActivations(host, host.root, child);
    let rootClosed = false;
    void host.root.closed.then(() => {
      rootClosed = true;
    });
    await tick();
    expect(rootClosed).toBe(false);
    acquire.resolve();
    await disposing.promise;
    await tick();
    expect(rootClosed).toBe(false);
    release.resolve();
    await host.root.closed;

    expect(state.released).toBe(true);
    await closing;
    await applying;
  });

  // ----- activatePlugin 的接线 -----
  //
  // 上面几条都手调 trackInitialization 模拟激活路径。这条经真实的 activatePlugin，让 plugin-activation.ts 里那行登记
  // 有用例覆盖：否则删掉它整个 test/core 仍然全部通过，它随时会被当成死代码清掉。
  //
  // 直接拿记录上的这次激活来关，不经 PluginManager：测的是更底层的直调路径，不借任何编排，直接关还在初始化的激活。
  it('经 activatePlugin 起的激活，apply 还没返回时被定下要关，关完时也等到了它的清理', async () => {
    const { host } = createActivationFixture();
    const acquire = deferred();
    const disposing = deferred();
    const release = deferred();
    let flushed = false;

    const definition = definePlugin({
      name: 'race-mod',
      uses: { lifecycle },
      async apply({ lifecycle }) {
        await acquire.promise;
        lifecycle.use.onDispose(async () => {
          disposing.resolve();
          await release.promise;
          flushed = true;
        });
      },
    });
    const entry: PluginRecord = {
      definition,
      spec: validateDefinition(definition),
      instanceId: 'race-mod',
      config: {},
      logger: host.root.logger.child('race-mod'),
      enabled: true,
    };

    const activating = activatePlugin(entry, {
      host,
      logger: new DefaultLogger('test'),
      fall() {},
      released() {},
    });

    // activatePlugin 在 apply 之前就把这次激活挂上记录，此刻 apply 正停在 `acquire` 上
    expect(stateOf(entry)).toBe('activating');
    const ctx = entry.activation;
    expect(ctx).toBeDefined();

    let closed = false;
    const closing = closeActivations(host, ctx!).then(() => {
      closed = true;
    });
    await tick();
    expect(closed).toBe(false);
    acquire.resolve();
    await disposing.promise;
    await tick();
    expect(closed).toBe(false);
    release.resolve();
    await closing;

    expect(flushed).toBe(true);
    await activating;
  });
});

// ════════════════════════════════════════════════════════════
// 清理项的诊断标注：清理抛错的告警点名是哪一项，否则不知道是哪个插件的哪个资源。
// ════════════════════════════════════════════════════════════
describe('清理抛错时点名', () => {
  /** 造一个日志可截获的激活：诊断输出走 logger，不走返回值 */
  function ctxWithLogSink() {
    const lines: string[] = [];
    const sink = (m: unknown, e?: unknown) => lines.push(`${String(m)} ${e instanceof Error ? e.message : ''}`);
    const logger: Logger = { warn: sink, debug: sink, info: sink, error: sink, child: () => logger };
    const { host, activation: ctx } = createActivationFixture({ id: 'p', logger });
    return { host, ctx, lines };
  }

  it('清理抛错记 warn 级——默认日志级别下必须可见（泄漏头号成因不许静音）', async () => {
    const lines: string[] = [];
    const tag = (lv: string) => (m: unknown, e?: unknown) =>
      lines.push(`${lv}|${String(m)} ${e instanceof Error ? e.message : ''}`);
    const logger: Logger = {
      warn: tag('warn'),
      debug: tag('debug'),
      info: tag('info'),
      error: tag('error'),
      child: () => logger,
    };
    const { host, activation: ctx } = createActivationFixture({ id: 'p', logger });
    ctx.resources.onDispose(() => {
      throw new Error('boom');
    }, 'mongo-client');
    await closeActivations(host, ctx);
    expect(lines.find(l => l.includes('boom'))).toMatch(/^warn\|/);
  });

  it('清理抛错时也点名，不是一句无主的「已忽略」', async () => {
    const { host, ctx, lines } = ctxWithLogSink();
    ctx.resources.onDispose(() => {
      throw new Error('boom');
    }, 'mongo-client');
    await closeActivations(host, ctx);
    expect(lines.join('\n')).toMatch(/\[mongo-client\].*boom|boom.*\[mongo-client\]/);
  });
});
