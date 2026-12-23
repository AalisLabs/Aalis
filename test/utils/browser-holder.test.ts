import { describe, expect, it, vi } from 'vitest';
import { type Browser, BrowserHolder } from '../../packages/util-chromium/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { settledFlag } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 浏览器持有者：单飞启动、判活、停用后拒起、换代与清理。
// - 单飞：并发的取用共用同一次启动；手上的这一代连着就交出它，不再启动。
// - 判活：浏览器自己断开（断开事件）时当场换代、记一条告警，在等的一方经 lost 得知（停用时关掉的，报的是停用）；手上的已断开而
//   断开事件没到的，取用时照换代收掉，再启动新的一代。
// - 停用信号断开之后取用报停用，手上连着的也不交出、不启动；启动途中停用的，启动失败时报停用（不报启动的原话），
//   启动完成的关掉、不交出。
// - 换代：换下当前这一代时清表（调用方的 onRetire）、照 closeChromium 关它；新的一代开始启动之前同样清表；换下的不是当前
//   这一代（已换下的旧一代、迟到的断开事件）什么都不做。
// - 清理：等在途的启动落定，关手上的这一代，等这里与换代发起的关闭都落定；不清表。
// 浏览器是替身：只有连接状态、断开事件与关闭。
// ════════════════════════════════════════════════════════════

function fakeBrowser() {
  const listeners: Array<() => void> = [];
  const browser = {
    connected: true,
    on(event: string, listener: () => void) {
      if (event === 'disconnected') listeners.push(listener);
    },
    close: vi.fn(async () => {}),
    /** 浏览器自己断开：连接标成已断开，发断开事件 */
    disconnect() {
      browser.connected = false;
      for (const listener of listeners) listener();
    },
  };
  return browser;
}
type FakeBrowser = ReturnType<typeof fakeBrowser>;

const asBrowser = (b: FakeBrowser) => b as unknown as Browser;

/** 持有者与它的替身：launch 每次启动一个新的替身浏览器，记进 browsers */
function setup() {
  const stop = new AbortController();
  const browsers: FakeBrowser[] = [];
  const launch = vi.fn(async () => {
    const b = fakeBrowser();
    browsers.push(b);
    return asBrowser(b);
  });
  const onRetire = vi.fn();
  const warn = vi.fn();
  const holder = new BrowserHolder({
    launch,
    signal: stop.signal,
    stoppedMessage: 'zz-已停用',
    lostMessage: 'zz-已断开',
    onRetire,
    logger: { warn },
  });
  return { holder, stop, launch, browsers, onRetire, warn };
}

describe('单飞与判活', () => {
  it('并发的取用共用同一次启动', async () => {
    const { holder, launch } = setup();
    const [a, b] = await Promise.all([holder.get(), holder.get()]);
    expect(a).toBe(b);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('手上的这一代连着：交出它，不再启动', async () => {
    const { holder, launch } = setup();
    const first = await holder.get();
    expect(await holder.get()).toBe(first);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('浏览器自己断开：当场换代（清表、关它、记一条告警），下次取用启动新的一代', async () => {
    const { holder, launch, browsers, onRetire, warn } = setup();
    await holder.get();
    onRetire.mockClear();
    browsers[0].disconnect();

    expect(onRetire).toHaveBeenCalledTimes(1);
    expect(browsers[0].close).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('浏览器断开，关闭这一代浏览器，下次调用时重新启动');
    expect(holder.current).toBeNull();
    expect(await holder.get()).toBe(asBrowser(browsers[1]));
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('lost 是手上这一代的断开：它断开时断开，之后换成新一代的，换下的旧一代迟到的断开不碰它', async () => {
    const { holder, browsers } = setup();
    holder.retire(await holder.get());
    await holder.get();
    const { lost } = holder;
    browsers[0].disconnect();
    expect(lost.aborted).toBe(false);
    browsers[1].disconnect();
    expect(lost.reason).toEqual(new Error('zz-已断开'));
    await holder.get();
    expect(holder.lost.aborted).toBe(false);
  });

  it('停用时关掉的：在等的一方报停用，不报断开', async () => {
    const { holder, stop, browsers } = setup();
    await holder.get();
    stop.abort();
    await holder.dispose();
    browsers[0].disconnect();
    expect(holder.lost.reason).toEqual(new Error('zz-已停用'));
  });

  it('手上的已断开、断开事件没到：取用时照换代收掉（清表、关它），再启动新的一代', async () => {
    const { holder, launch, browsers, onRetire } = setup();
    await holder.get();
    onRetire.mockClear();
    browsers[0].connected = false;

    expect(await holder.get()).toBe(asBrowser(browsers[1]));
    expect(browsers[0].close).toHaveBeenCalledTimes(1);
    expect(onRetire).toHaveBeenCalled();
    expect(launch).toHaveBeenCalledTimes(2);
  });
});

describe('停用后拒起', () => {
  it('停用信号断开之后取用报停用：手上连着的也不交出，不启动', async () => {
    const { holder, stop, launch } = setup();
    await holder.get();
    stop.abort();

    await expect(holder.get()).rejects.toThrow(/^zz-已停用$/);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('启动途中停用、启动随之失败：报停用，不报启动的原话', async () => {
    const { holder, stop, launch } = setup();
    const launching = deferred<Browser>();
    launch.mockReturnValueOnce(launching.promise);
    const got = holder.get();
    stop.abort();
    launching.reject(new Error('zz-被强杀'));

    await expect(got).rejects.toThrow(/^zz-已停用$/);
  });

  it('启动完成时已停用：这一代关掉、不交出，报停用', async () => {
    const { holder, stop, launch } = setup();
    const late = fakeBrowser();
    const launching = deferred<Browser>();
    launch.mockReturnValueOnce(launching.promise);
    const got = holder.get();
    stop.abort();
    launching.resolve(asBrowser(late));

    await expect(got).rejects.toThrow(/^zz-已停用$/);
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(holder.current).toBeNull();
  });

  it('启动失败（没停用）：原样交出启动的报错，下次取用重新启动', async () => {
    const { holder, launch, browsers } = setup();
    const failure = new Error('zz-启动失败');
    launch.mockRejectedValueOnce(failure);

    await expect(holder.get()).rejects.toBe(failure);
    expect(await holder.get()).toBe(asBrowser(browsers[0]));
    expect(launch).toHaveBeenCalledTimes(2);
  });
});

describe('换代', () => {
  it('换下当前这一代：回 true，清表、关它；下次取用启动新的一代', async () => {
    const { holder, launch, browsers, onRetire } = setup();
    const first = await holder.get();
    onRetire.mockClear();

    expect(holder.retire(first)).toBe(true);
    expect(onRetire).toHaveBeenCalledTimes(1);
    expect(browsers[0].close).toHaveBeenCalledTimes(1);
    expect(await holder.get()).toBe(asBrowser(browsers[1]));
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('换下的不是当前这一代（已换下的旧一代、它迟到的断开事件）：回 false，不清表、不关', async () => {
    const { holder, browsers, onRetire, warn } = setup();
    const old = await holder.get();
    holder.retire(old);
    const current = await holder.get();
    onRetire.mockClear();

    expect(holder.retire(old)).toBe(false);
    browsers[0].disconnect();
    expect(onRetire).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(browsers[0].close).toHaveBeenCalledTimes(1);
    expect(browsers[1].close).not.toHaveBeenCalled();
    expect(holder.current).toBe(current);
  });

  it('新的一代开始启动之前清表：换下之后迟到、仍挂在旧一代上的一并清掉', async () => {
    const { holder, launch, onRetire } = setup();
    launch.mockImplementationOnce(async () => {
      expect(onRetire).toHaveBeenCalledTimes(1);
      return asBrowser(fakeBrowser());
    });

    await holder.get();
    expect(launch).toHaveBeenCalledTimes(1);
  });
});

describe('清理', () => {
  it('等在途的启动落定', async () => {
    const { holder, stop, launch } = setup();
    const launching = deferred<Browser>();
    launch.mockReturnValueOnce(launching.promise);
    const got = holder.get().catch(() => {});
    stop.abort();
    const disposed = settledFlag(holder.dispose());

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(disposed()).toBe(false);
    launching.reject(new Error('zz-被强杀'));
    await vi.waitFor(() => expect(disposed()).toBe(true));
    await got;
  });

  it('关手上的这一代，等这里与换代发起的关闭都落定；不清表', async () => {
    const { holder, stop, browsers, onRetire } = setup();
    const retired = await holder.get();
    const retiredClose = deferred();
    browsers[0].close.mockReturnValueOnce(retiredClose.promise);
    holder.retire(retired);
    await holder.get();
    const currentClose = deferred();
    browsers[1].close.mockReturnValueOnce(currentClose.promise);
    onRetire.mockClear();
    stop.abort();
    const disposed = settledFlag(holder.dispose());

    await vi.waitFor(() => expect(browsers[1].close).toHaveBeenCalledTimes(1));
    retiredClose.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(disposed()).toBe(false);
    currentClose.resolve();
    await vi.waitFor(() => expect(disposed()).toBe(true));
    expect(holder.current).toBeNull();
    expect(onRetire).not.toHaveBeenCalled();
  });
});
