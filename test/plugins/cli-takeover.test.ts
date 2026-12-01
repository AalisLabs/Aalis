import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { getPlatformAdapters, platform } from '../../packages/api-platform/src/index.js';
import { App, definePlugin, type Logger } from '../../packages/core/src/index.js';
import cliPlugin, { cli } from '../../packages/plugin-cli/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { provideHostLogs } from '../fixtures/host-logs.js';
import { provideEvents } from '../fixtures/hubs.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { fakeTty } from '../helpers/tty.js';

// ════════════════════════════════════════════════════════════
// 接管终端的时机：终端界面自己起来就接管，不等别的插件：一个插件启动一直不结束时终端照样能用。
// 启动真 TUI（假 TTY，收集 stdout 的写入）
// ════════════════════════════════════════════════════════════

const ALT_SCREEN = '\x1b[?1049h';
const ALT_SCREEN_EXIT = '\x1b[?1049l';
const settle = () => new Promise<void>(r => setImmediate(() => setImmediate(r)));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/**
 * 终端界面与一个 apply 卡在 release 之前的插件一起登记；problems 是记下的 warn 与 error，infos 是记下的 info；beforeCli 在
 * 终端界面登记之前跑
 */
async function world({ beforeCli }: { beforeCli?: () => void } = {}) {
  cleanups.push(fakeTty(20, 100).restore);
  const writes: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    writes.push(String(chunk));
    return true;
  });
  const problems: string[] = [];
  const infos: string[] = [];
  const record = (...args: unknown[]) => void problems.push(args.map(String).join(' '));
  const logger: Logger = {
    debug() {},
    info: (...args: unknown[]) => void infos.push(args.map(String).join(' ')),
    warn: record,
    error: record,
    child: () => logger,
  };
  const app = new App({ logger });
  provideEvents(app);
  provideGateway(app);
  cleanups.push(() => app.stop());
  provideHostLogs(app);
  const claimed = vi.fn();
  const released = vi.fn();
  const host = app.bind({ events, cli, platform });
  host.events.use.on('terminal:claimed', claimed);
  host.events.use.on('terminal:released', released);
  const gate = deferred();
  const slow = definePlugin({
    name: 'zz-slow',
    async apply() {
      await gate.promise;
    },
  });
  beforeCli?.();
  const loaded = Promise.all([app.plugin(cliPlugin, {}), app.plugin(slow)]);
  await vi.waitFor(() => expect(app.plugins.getPlugin(slow.name)?.state).toBe('activating'));
  expect(app.plugins.getPlugin(cliPlugin.name)?.state).toBe('active');
  const count = (sequence: string) => writes.join('').split(sequence).length - 1;
  return {
    app,
    host,
    loaded,
    release: () => gate.resolve(),
    problems,
    infos,
    claimed,
    released,
    writes,
    takeovers: () => count(ALT_SCREEN),
    /** 进了备用屏、还没退出的次数 */
    inAltScreen: () => count(ALT_SCREEN) - count(ALT_SCREEN_EXIT),
  };
}

describe('plugin-cli 接管终端的时机', () => {
  it('别的插件还在初始化（一直不结束）时照样接管终端，之后再有插件起来也不再接管一遍', async () => {
    const w = await world();
    await vi.waitFor(() => expect(w.takeovers()).toBe(1));
    await vi.waitFor(() => expect(w.claimed).toHaveBeenCalledTimes(1));
    expect(w.app.plugins.getPlugin('zz-slow')?.state).toBe('activating');

    w.release();
    await w.loaded;
    await w.app.plugin(definePlugin({ name: 'zz-later', apply() {} }));
    await pluginsSettled(w.app);
    await settle();
    expect(w.takeovers()).toBe(1);
    expect(w.claimed).toHaveBeenCalledTimes(1);
  });

  it('接管终端时抛错：记下原因，插件仍在线；不留接管过的痕迹，之后与没有终端可接管时一样', async () => {
    const w = await world({
      // 假 TTY 之后、终端界面登记之前装上：切原始模式时终端已经不在
      beforeCli: () => {
        (process.stdin as unknown as { setRawMode: () => never }).setRawMode = () => {
          throw new Error('setRawMode EIO');
        };
      },
    });
    await vi.waitFor(() => expect(w.problems.filter(line => line.includes('setRawMode EIO'))).toHaveLength(1));
    expect(w.app.plugins.getPlugin(cliPlugin.name)?.state).toBe('active');
    w.release();
    await w.loaded;
    await settle();
    // 不在跑、平台没有连接；宣告过的接管已归还，备用屏已退出
    expect(w.host.cli.use.isRunning()).toBe(false);
    expect(
      getPlatformAdapters(w.host.platform)
        .find(a => a.platform === 'cli')
        ?.getConnections?.(),
    ).toEqual([]);
    expect(w.released).toHaveBeenCalledTimes(w.claimed.mock.calls.length);
    expect(w.inAltScreen()).toBe(0);
    // 发往终端会话的消息退化为一行日志，不画界面
    const drawn = w.writes.length;
    await w.host.events.use.emit('outbound:message', {
      sessionId: 'cli-default',
      platform: 'cli',
      content: '<接管失败之后的消息>',
      source: 'system',
    });
    await settle();
    expect(w.infos).toContain('[cli] <接管失败之后的消息>');
    expect(w.writes.slice(drawn).join('')).not.toContain('<接管失败之后的消息>');
  });
});
