import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_PROTOCOL_VERSION } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { readRunFile } from '../../packages/cli/src/instance.js';
import { fetchLanguage } from '../../packages/cli/src/language.js';
import { connectSession, type SessionLink } from '../../packages/cli/src/transport.js';
import { type Logger, provide } from '../../packages/core/src/index.js';
import i18nPlugin from '../../packages/plugin-i18n/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideGateway } from '../fixtures/gateway.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';

// ════════════════════════════════════════════════════════════
// 终端客户端连真的实例：起真的 WebUI 服务（本机回环、端口 0、临时数据目录、不自动打开浏览器）、会话管理与会话服务，客户端
// 读它写下的运行文件，带着里面的 Cookie 串连上 /session、握手收到第一帧（身份是 WebUI 控制台、审批面是 webui），取得界面的
// 语言（全局层的语言链）；Cookie 改错了连不上，也取不到语言。
// ════════════════════════════════════════════════════════════

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const WEBUI = { host: '127.0.0.1', port: 0, autoOpen: false };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 起实例，等运行文件写出，交回运行文件里的连接信息 */
async function startInstance() {
  const home = mkdtempSync(join(tmpdir(), 'aalis-cli-real-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const { app } = hostedApp({ plugins: { [i18nPlugin.name]: { language: ['en'] } } }, { logger: silent });
  cleanups.push(() => app.stop());
  const paths = provideHostPaths(app, home);
  await registerHubs(app);
  provideGateway(app);
  await app.plugin(memoryInMemoryPlugin);
  app.bind({ provide }).provide.use(storage, memoryStorage(new Map(), home));
  for (const definition of [i18nPlugin, sessionManagerPlugin, sessionServerPlugin]) await app.plugin(definition, {});
  await registerNetwork(app);
  await app.plugin(webuiServer, WEBUI);
  const runFile = join(paths.run, 'webui.json');
  return vi.waitFor(
    async () => {
      const info = await readRunFile(runFile);
      if (!info) throw new Error('运行文件还没写出');
      return info;
    },
    { timeout: 5000, interval: 20 },
  );
}

describe('连真的实例', () => {
  it('读运行文件连上 /session、握手收到第一帧；取得全局层的语言；Cookie 改错了连不上、取不到语言', async () => {
    const info = await startInstance();
    expect(info.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(info.url).not.toBe('http://127.0.0.1:0/');

    const frames: string[] = [];
    let closes = 0;
    const link: SessionLink = await connectSession(info, {
      onFrame: frame => frames.push(frame),
      onClose: () => {
        closes++;
      },
    });
    cleanups.push(() => link.close());
    link.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: SESSION_PROTOCOL_VERSION,
          client: { name: '@aalis/cli', version: SESSION_PROTOCOL_VERSION },
        },
      }),
    );
    await vi.waitFor(() => expect(frames).toHaveLength(1), { timeout: 5000, interval: 20 });
    expect(JSON.parse(frames[0])).toMatchObject({
      id: 1,
      result: { identity: { platform: 'webui', userId: 'console' }, surface: 'webui' },
    });

    expect(await fetchLanguage(info)).toMatchObject({ chain: ['en'], timeZone: expect.any(String) });

    const wrong = { ...info, cookie: `${info.cookie}x` };
    await expect(connectSession(wrong, { onFrame() {}, onClose() {} })).rejects.toThrow(
      `Cannot connect to ${new URL('session', info.url).href.replace('http:', 'ws:')}`,
    );
    expect(await fetchLanguage(wrong)).toBeUndefined();
    expect(closes).toBe(0);
  });
});
