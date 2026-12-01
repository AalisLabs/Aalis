import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { App, definePlugin, type Logger, lifecycle, provide } from '@aalis/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import onebot from '../../packages/plugin-adapter-onebot/src/index.js';
import contributionsPlugin from '../../packages/plugin-contributions/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { provideEvents } from '../fixtures/hubs.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 连接时机：没有正在初始化的插件之后才连。入站消息要交给网关后面的整条处理链（触发判定、流控等），它们可能比
// 适配器晚初始化完；先连上的话，这段时间到的群消息会不经判定直接交给 agent。
// 连的是进程内在 127.0.0.1 启动的 ws 服务端，不连任何外部服务。
// ════════════════════════════════════════════════════════════

/** 用到的 ws 服务端面（ws 是 onebot 包的依赖，test/ 解析不到它的类型） */
interface WsServer {
  once(event: 'listening', listener: () => void): void;
  on(event: 'connection', listener: () => void): void;
  address(): AddressInfo;
  close(callback: () => void): void;
}
const { WebSocketServer } = createRequire(
  new URL('../../packages/plugin-adapter-onebot/package.json', import.meta.url),
)('ws') as { WebSocketServer: new (options: { port: number; host: string }) => WsServer };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * 适配器与一个 apply 卡在 release 之前的插件一起登记；connected() 是实现端收到的连接数，problems 是记下的 warn 与 error。
 * accessToken 是这条连接的凭据，不给时不带
 */
async function world(accessToken?: string) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>(resolve => wss.once('listening', () => resolve()));
  cleanups.push(() => new Promise<void>(resolve => wss.close(() => resolve())));
  let connections = 0;
  wss.on('connection', () => void connections++);

  const problems: string[] = [];
  const record = (...args: unknown[]) => void problems.push(args.map(String).join(' '));
  const logger: Logger = { debug() {}, info() {}, warn: record, error: record, child: () => logger };
  const app = new App({ logger });
  provideEvents(app);
  provideGateway(app);
  cleanups.push(() => app.stop());
  const root = app.bind({ provide });
  root.provide.use(storage, {} as never);
  root.provide.use(processService, {} as never);
  await app.plugin(memoryInMemoryPlugin);
  let release = () => {};
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const slow = definePlugin({
    name: 'zz-slow',
    async apply() {
      await gate;
    },
  });
  const loaded = Promise.all([
    app.plugin(contributionsPlugin),
    app.plugin(onebot, { connections: [{ url: `ws://127.0.0.1:${wss.address().port}`, accessToken }] }),
    app.plugin(slow),
  ]);
  await vi.waitFor(() => expect(app.plugins.getPlugin(slow.name)?.state).toBe('activating'));
  expect(app.plugins.getPlugin(onebot.name)?.state).toBe('active');
  return { app, loaded, release, problems, connected: () => connections };
}

describe('onebot 连接时机', () => {
  it('别的插件还在初始化时不连接，没有正在初始化的插件之后才连', async () => {
    const w = await world();
    await sleep(100);
    expect(w.connected()).toBe(0);

    w.release();
    await w.loaded;
    await vi.waitFor(() => expect(w.connected()).toBe(1));

    // 之后再有插件起来也不再连一遍
    await w.app.plugin(definePlugin({ name: 'zz-later', apply() {} }));
    await pluginsSettled(w.app);
    await sleep(100);
    expect(w.connected()).toBe(1);
  });

  it('还有插件在初始化时登记了一个禁用的插件（管理面会为它通知一次）：不连接，没有正在初始化的插件之后才连', async () => {
    const w = await world();
    await w.app.plugin(definePlugin({ name: 'zz-off', apply() {} }), {}, undefined, { disabled: true });
    await sleep(100);
    expect(w.connected()).toBe(0);

    w.release();
    await w.loaded;
    await vi.waitFor(() => expect(w.connected()).toBe(1));
  });

  it('有插件停用之后清理不返回、一直显示正在关：照常连接，不被它挡住', async () => {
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
    await vi.waitFor(() => expect(w.connected()).toBe(1));
    expect(w.app.plugins.getPlugin(stuck.name)?.state).toBe('deactivating');
  });

  it('等别的插件初始化期间适配器被停用：之后不再连接', async () => {
    const w = await world();
    const disabled = w.app.plugins.disable(onebot.name);
    w.release();
    await w.loaded;
    expect(await disabled).toBe(true);
    await pluginsSettled(w.app);
    await sleep(100);
    expect(w.connected()).toBe(0);
  });

  it('还有插件在初始化时就停机：不连接', async () => {
    const w = await world();
    const stopping = w.app.stop();
    // 还在激活的那个插件晚一点才落定：停机等它的这段时间里适配器不得开工
    await sleep(20);
    w.release();
    await stopping;
    await sleep(100);
    expect(w.connected()).toBe(0);
  });

  it('凭据里有请求头放不下的字符、建立连接时当场抛错：记下原因，适配器仍在线，不外泄成未处理拒绝', async () => {
    const w = await world('令牌');
    w.release();
    await w.loaded;
    await vi.waitFor(() =>
      expect(w.problems.filter(line => line.includes('Invalid character in header content'))).toHaveLength(1),
    );
    expect(w.app.plugins.getPlugin(onebot.name)?.state).toBe('active');
  });
});
