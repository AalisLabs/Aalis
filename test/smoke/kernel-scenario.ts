import type * as KernelPackage from '@aalis/kernel';

// ════════════════════════════════════════════════════════════
// 内核多运行时冒烟的场景（由 kernel-multi-runtime.test.ts 转译后分别交给 Node、Chromium 主线程与 Worker）
//
// 只用参数交来的内核包根导出；本模块没有运行期 import（上面的类型导入转译时擦除），也不碰 process、
// Buffer、console 等宿主专有件，日志由场景里注入的 logger 收集。
// 异步只走微任务，结果因此不随机器负载变化。
// ════════════════════════════════════════════════════════════

type State = KernelPackage.PluginState;

export interface SmokeResult {
  /** 依赖方先登记时停在 pending；提供者登记后按依赖先后激活 */
  cascade: { consumerAlone?: State; loaded: string[]; states: Record<string, State> };
  /** 重载提供者：依赖方随之关掉再起，拿到新一代提供者 */
  reload: { loaded: string[]; consumerSaw: number[]; consumerDisposed: number[] };
  /** 提供者每次拆卸时完成的异步清理 */
  flushed: string[];
  /** 依赖方两次激活的 lifecycle.signal：stop 前后是否已 abort，abort 的 reason 名 */
  signal: { beforeStop: boolean[]; afterStop: boolean[]; reasons: string[] };
  /** stop 之后各插件的状态 */
  stopped: Record<string, State>;
  /** warn 与 error 日志 */
  warnings: string[];
}

export async function smoke(kernelPackage: typeof KernelPackage): Promise<SmokeResult> {
  const { Kernel, definePlugin, defineService, lifecycle, provide } = kernelPackage;

  const warnings: string[] = [];
  /** 只收 warn 与 error 的 logger：一行是级别、scope 与各参数 */
  const scoped = (scope: string): KernelPackage.Logger => ({
    debug() {},
    info() {},
    warn: (...args) => void warnings.push(['warn', scope, ...args].join(' ')),
    error: (...args) => void warnings.push(['error', scope, ...args].join(' ')),
    child: name => scoped(`${scope}:${name}`),
  });
  const app = new Kernel({ logger: scoped('app') });

  /** apply 走完的先后（各插件在 apply 末尾记一笔） */
  const loaded: string[] = [];
  const states = () => Object.fromEntries(app.plugins.getStatus().map(entry => [entry.instanceId, entry.state]));
  /** 等到没有插件在初始化：每次得知状态可能变了就重读一遍 */
  const settled = (): Promise<void> =>
    new Promise(resolve => {
      const check = (): void => {
        if (app.plugins.getStatus().some(entry => entry.state === 'activating')) return;
        unwatch();
        resolve();
      };
      const unwatch = app.plugins.watch(check);
      check();
    });

  const store = defineService<{ generation: number }>('smoke-store');
  const flushed: string[] = [];
  let generations = 0;
  const provider = definePlugin({
    name: 'provider',
    uses: { provide, lifecycle },
    async apply({ provide, lifecycle }) {
      const generation = ++generations;
      await Promise.resolve();
      provide.use(store, { generation });
      lifecycle.use.onDispose(async () => {
        await Promise.resolve();
        flushed.push(`provider#${generation}`);
      });
      loaded.push('provider');
    },
  });

  const consumerSaw: number[] = [];
  const consumerDisposed: number[] = [];
  const signals: AbortSignal[] = [];
  const consumer = definePlugin({
    name: 'consumer',
    uses: { store, lifecycle },
    apply({ store, lifecycle }) {
      const { generation } = store.use;
      consumerSaw.push(generation);
      signals.push(lifecycle.use.signal);
      lifecycle.use.onDispose(() => void consumerDisposed.push(generation));
      loaded.push('consumer');
    },
  });

  // 依赖方先到：required 服务缺席，停在 pending；提供者登记后级联激活
  await app.plugins.register(consumer);
  const consumerAlone = app.plugins.getPlugin('consumer')?.state;
  await app.plugins.register(provider);
  await settled();
  const cascade = { consumerAlone, loaded: loaded.splice(0), states: states() };

  // 重载提供者：依赖方先关完再起；提供者的异步清理落定后才启动新实例
  loaded.length = 0;
  await app.plugins.reload('provider');
  await settled();
  const reload = { loaded: loaded.splice(0), consumerSaw: [...consumerSaw], consumerDisposed: [...consumerDisposed] };

  // stop：仍在的激活 abort 各自的 signal，全部插件关停
  const beforeStop = signals.map(signal => signal.aborted);
  await app.stop();
  return {
    cascade,
    reload,
    flushed,
    signal: {
      beforeStop,
      afterStop: signals.map(signal => signal.aborted),
      reasons: signals.map(signal => (signal.reason as Error | undefined)?.name ?? String(signal.reason)),
    },
    stopped: states(),
    warnings,
  };
}
