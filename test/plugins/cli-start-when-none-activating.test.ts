import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { App, definePlugin, type Logger, lifecycle } from '../../packages/core/src/index.js';
import cliPlugin from '../../packages/plugin-cli/src/index.js';
import { provideHostLogs } from '../fixtures/host-logs.js';
import { provideEvents } from '../fixtures/hubs.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { fakeTty } from '../helpers/tty.js';

// ════════════════════════════════════════════════════════════
// 接管终端的时机：没有正在初始化的插件之后。接管之后直接写终端的输出落在界面那一屏上，进程退出时随界面一起收起，
// 还在初始化的插件出的致命报错因此留不住；输入的消息也要交给后面的整条处理链。
// 启动真 TUI（假 TTY，收集 stdout 的写入）
// ════════════════════════════════════════════════════════════

const ALT_SCREEN = '\x1b[?1049h';
const settle = () => new Promise<void>(r => setImmediate(() => setImmediate(r)));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/** 终端界面与一个 apply 卡在 release 之前的插件一起登记；problems 是记下的 warn 与 error */
async function world() {
  cleanups.push(fakeTty(20, 100).restore);
  const writes: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    writes.push(String(chunk));
    return true;
  });
  const problems: string[] = [];
  const record = (...args: unknown[]) => void problems.push(args.map(String).join(' '));
  const logger: Logger = { debug() {}, info() {}, warn: record, error: record, child: () => logger };
  const app = new App({ logger });
  provideEvents(app);
  cleanups.push(() => app.stop());
  provideHostLogs(app);
  const claimed = vi.fn();
  app.bind({ events }).events.use.on('terminal:claimed', claimed);
  const gate = deferred();
  const slow = definePlugin({
    name: 'zz-slow',
    async apply() {
      await gate.promise;
    },
  });
  const loaded = Promise.all([app.plugin(cliPlugin, {}), app.plugin(slow)]);
  await vi.waitFor(() => expect(app.plugins.getPlugin(slow.name)?.state).toBe('activating'));
  expect(app.plugins.getPlugin(cliPlugin.name)?.state).toBe('active');
  return {
    app,
    loaded,
    release: () => gate.resolve(),
    problems,
    claimed,
    takeovers: () => writes.join('').split(ALT_SCREEN).length - 1,
  };
}

describe('plugin-cli 接管终端的时机', () => {
  it('别的插件还在初始化时不接管终端，没有正在初始化的插件之后才接管', async () => {
    const w = await world();
    await settle();
    expect(w.takeovers()).toBe(0);
    expect(w.claimed).not.toHaveBeenCalled();

    w.release();
    await w.loaded;
    await vi.waitFor(() => expect(w.takeovers()).toBe(1));
    await vi.waitFor(() => expect(w.claimed).toHaveBeenCalledTimes(1));

    // 之后再有插件起来也不再接管一遍
    await w.app.plugin(definePlugin({ name: 'zz-later', apply() {} }));
    await pluginsSettled(w.app);
    await settle();
    expect(w.takeovers()).toBe(1);
    expect(w.claimed).toHaveBeenCalledTimes(1);
  });

  it('还有插件在初始化时登记了一个禁用的插件（管理面会为它通知一次）：不接管，没有正在初始化的插件之后才接管', async () => {
    const w = await world();
    await w.app.plugin(definePlugin({ name: 'zz-off', apply() {} }), {}, undefined, { disabled: true });
    await settle();
    expect(w.takeovers()).toBe(0);

    w.release();
    await w.loaded;
    await vi.waitFor(() => expect(w.takeovers()).toBe(1));
  });

  it('有插件停用之后清理不返回、一直显示正在关：照常接管，不被它挡住', async () => {
    const w = await world();
    const closing = deferred();
    cleanups.push(() => closing.resolve());
    const stuck = definePlugin({
      name: 'zz-stuck',
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => closing.promise);
      },
    });
    await w.app.plugin(stuck);
    void w.app.plugins.disable(stuck.name);
    w.release();
    await w.loaded;
    await vi.waitFor(() => expect(w.takeovers()).toBe(1));
    expect(w.app.plugins.getPlugin(stuck.name)?.state).toBe('deactivating');
  });

  it('等别的插件初始化期间终端界面被停用：之后不接管', async () => {
    const w = await world();
    const disabled = w.app.plugins.disable(cliPlugin.name);
    w.release();
    await w.loaded;
    expect(await disabled).toBe(true);
    await pluginsSettled(w.app);
    await settle();
    expect(w.takeovers()).toBe(0);
    expect(w.claimed).not.toHaveBeenCalled();
  });

  it('还有插件在初始化时就停机：不接管', async () => {
    const w = await world();
    const stopping = w.app.stop();
    // 还在激活的那个插件晚一点才落定：停机等它的这段时间里终端界面不得开工
    await new Promise<void>(resolve => setTimeout(resolve, 20));
    w.release();
    await stopping;
    await settle();
    expect(w.takeovers()).toBe(0);
    expect(w.claimed).not.toHaveBeenCalled();
  });

  it('接管终端时抛错：记下原因，插件仍在线，不外泄成未处理拒绝', async () => {
    const w = await world();
    // 假 TTY 之后装上：切原始模式时终端已经不在
    (process.stdin as unknown as { setRawMode: () => never }).setRawMode = () => {
      throw new Error('setRawMode EIO');
    };
    w.release();
    await w.loaded;
    await vi.waitFor(() => expect(w.problems.filter(line => line.includes('setRawMode EIO'))).toHaveLength(1));
    expect(w.app.plugins.getPlugin(cliPlugin.name)?.state).toBe('active');
  });
});
