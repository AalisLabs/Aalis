import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import type { LifecycleCap } from '../../packages/core/src/index.js';
import drawPlugin from '../../packages/plugin-draw/src/index.js';
import { silentLogger } from '../fixtures/authority.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { toolContext } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// 绘图是否带 Chromium 沙箱由配置 sandbox 决定：
// - 不配（默认 false）：带 --no-sandbox --disable-setuid-sandbox 启动。
// - 配 true：不带这两项启动；启动失败就回工具错误，写明可以在配置里关掉沙箱，不加 --no-sandbox 再启动，
//   下次调用照样带沙箱启动（不记住失败）。还没启动 Chromium 就失败的（自带的没装、建不了用户数据目录、puppeteer 加载失败、
//   配置用不了）与沙箱无关，报错不提沙箱。
// puppeteer 换成替身（按 util-chromium 的依赖路径 mock）：每次启动都失败，只记下参数，不启动真浏览器。
// ════════════════════════════════════════════════════════════

const probe = vi.hoisted(() => ({
  launches: [] as string[][],
  loadFails: false,
  firefoxConfigured: false,
  bundledMissing: false,
}));
vi.mock('../../packages/util-chromium/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js', () => {
  const launch = async (options: { args: string[] }) => {
    probe.launches.push(options.args);
    throw new Error('No usable sandbox!（模拟）');
  };
  return {
    // loadFails 时取默认导出就抛：模拟 puppeteer 本身加载失败，Chromium 还未启动过
    get default() {
      if (probe.loadFails) throw new Error('zz-puppeteer 装坏了');
      // firefoxConfigured：puppeteer 配置的默认浏览器是 Firefox，并指定了它的可执行文件
      return probe.firefoxConfigured
        ? { launch, defaultBrowser: 'firefox', configuration: { executablePath: '/zz-firefox' } }
        : {
            launch,
            defaultBrowser: 'chrome',
            lastLaunchedBrowser: 'chrome',
            // 启动前要查自带的在不在：交回一个在的文件，bundledMissing 时交回不在的
            executablePath: () => (probe.bundledMissing ? '/nonexistent/zz-chrome' : process.execPath),
            configuration: {},
          };
    },
    launch,
  };
});

afterEach(() => {
  probe.launches.length = 0;
  probe.loadFails = false;
  probe.firefoxConfigured = false;
  probe.bundledMissing = false;
});

const SVG = '<svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';

async function drawImage(config: Record<string, unknown>): Promise<() => Promise<{ error?: string }>> {
  const registered: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  await drawPlugin.apply({
    tools: fixedRef(
      stubBoundTools({
        onRegister: t => {
          registered[t.definition.function.name] = t;
        },
      }),
    ),
    storage: ref(),
    processService: ref(),
    hooks: fixedRef({ middleware: () => () => {} } as never),
    contributions: fixedRef({ contribute: () => () => {} } as never),
    logger: fixedRef(silentLogger()),
    lifecycle: fixedRef({ signal: new AbortController().signal, onDispose: () => () => {} } as unknown as LifecycleCap),
    config: fixedRef(config),
  });
  return async () => {
    const out = await registered.draw_image.handler({ source: SVG }, toolContext({ sessionId: 's' }));
    return JSON.parse(typeof out === 'string' ? out : out.content);
  };
}

/** 每次启动的参数里有没有 --no-sandbox 与 --disable-setuid-sandbox */
const noSandboxFlags = () =>
  probe.launches.map(args => [args.includes('--no-sandbox'), args.includes('--disable-setuid-sandbox')]);

describe('绘图的 Chromium 沙箱', () => {
  it('不配：带 --no-sandbox --disable-setuid-sandbox 启动；启动失败时报错不提沙箱', async () => {
    const call = await drawImage({});
    const failed = await call();
    expect(failed.error).toContain('Chromium 启动失败（No usable sandbox!（模拟））');
    expect(failed.error).not.toContain('沙箱');
    expect(noSandboxFlags()).toEqual([[true, true]]);
  });

  it('配 true 启动失败：不带这两项启动，回错写明可在配置里关掉沙箱，不回落；下次调用照样带沙箱启动', async () => {
    const call = await drawImage({ sandbox: true });
    const failed = await call();
    expect(failed.error).toContain('Chromium 带沙箱启动失败（No usable sandbox!（模拟））');
    expect(failed.error).toContain('可在绘图的配置里关掉「Chromium 沙箱」（sandbox）');
    expect(noSandboxFlags()).toEqual([[false, false]]);

    await call();
    expect(noSandboxFlags()).toEqual([
      [false, false],
      [false, false],
    ]);
  });

  it('配 true、自带的 Chrome 没装：报启动之前出错、写明没装，不说成启动失败，不提沙箱', async () => {
    probe.bundledMissing = true;
    const call = await drawImage({ sandbox: true });
    const failed = await call();
    expect(failed.error).toContain('启动 Chromium 之前出错（自带的 chrome 没装（应在 /nonexistent/zz-chrome）');
    expect(failed.error).not.toContain('沙箱');
    expect(probe.launches).toEqual([]);
  });

  it('配 true、puppeteer 本身加载失败：报加载失败，不说成启动失败，不提沙箱', async () => {
    probe.loadFails = true;
    const call = await drawImage({ sandbox: true });
    const failed = await call();
    expect(failed.error).toContain('加载 puppeteer 失败');
    expect(failed.error).not.toContain('沙箱');
    expect(probe.launches).toEqual([]);
  });

  it('配 true、puppeteer 配置里的可执行文件是别的默认浏览器的：报配置用不了，不说成启动失败，不提沙箱', async () => {
    probe.firefoxConfigured = true;
    const call = await drawImage({ sandbox: true });
    const failed = await call();
    expect(failed.error).toContain(
      'puppeteer 的配置用不了（puppeteer 配置里的可执行文件（/zz-firefox）是默认浏览器 firefox 的',
    );
    expect(failed.error).not.toContain('沙箱');
    expect(probe.launches).toEqual([]);
  });
});
