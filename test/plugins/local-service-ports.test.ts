import { afterEach, describe, expect, it, vi } from 'vitest';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, type PluginDefinition, provide } from '../../packages/core/src/index.js';
import onebot from '../../packages/plugin-adapter-onebot/src/index.js';
import asrOpenai from '../../packages/plugin-asr-openai/src/index.js';
import embeddingOllama from '../../packages/plugin-embedding-ollama/src/index.js';
import embeddingOpenai from '../../packages/plugin-embedding-openai/src/index.js';
import llmDeepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import llmOllama from '../../packages/plugin-llm-ollama/src/index.js';
import llmOpenai from '../../packages/plugin-llm-openai/src/index.js';
import maimai from '../../packages/plugin-maimai/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import memoryMongo from '../../packages/plugin-memory-mongodb/src/index.js';
import okxTrading from '../../packages/plugin-okx-trading/src/index.js';
import laya from '../../packages/plugin-trigger-laya/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { provideEvents, registerHubs } from '../fixtures/hubs.js';
import { provideRooms } from '../fixtures/rooms.js';

// ════════════════════════════════════════════════════════════
// 连着本机服务的插件按配置里的服务地址登记端口给触及：地址是本机回环时登记它的端口（命令在沙箱里拒连），地址有多个的逐个登记，
// 不在本机的不登记；插件卸载后撤回。触及是只记登记的替身；网络服务是替身，取网址与建连接一律以记号失败；数据库驱动换成替身，
// 构造照真实驱动解析连接串，连接与建索引直接成功。用例不建任何连接
// ════════════════════════════════════════════════════════════

vi.mock('../../packages/plugin-memory-mongodb/node_modules/mongodb/lib/index.js', async importOriginal => {
  const actual = await importOriginal<{ MongoClient: new (uri: string, options?: object) => object }>();
  class FakeClient extends actual.MongoClient {
    async connect() {
      return this;
    }
    db() {
      return { collection: () => ({ createIndex: async () => 'zz-index' }) };
    }
    async close() {}
  }
  return { ...actual, MongoClient: FakeClient };
});

/** 不出网的网络服务：取网址与建连接池一律以记号失败，数据库主机一律直连 */
const offline = {
  fetchFixed: async () => {
    throw new Error('zz-no-network');
  },
  agentFor: () => {
    throw new Error('zz-no-network');
  },
  routeFor: () => ({ kind: 'direct' }),
};

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 起应用：触及记下登记着的端口（撤回时去掉），网络服务不出网；setup 补上被测插件要的别的服务 */
async function world(setup?: (app: App) => Promise<void>) {
  const app = new App({ logLevel: 'error' });
  apps.push(app);
  const guarded: number[] = [];
  const host = app.bind({ provide });
  host.provide.use(reach, {
    guardLocalPort(port: number) {
      guarded.push(port);
      return () => void guarded.splice(guarded.indexOf(port), 1);
    },
  } as never);
  host.provide.use(network, offline as never);
  await setup?.(app);
  return { app, guarded };
}

interface Case {
  readonly plugin: PluginDefinition;
  /** 被测插件要的别的服务 */
  readonly setup?: (app: App) => Promise<void>;
  /** 服务地址在本机回环上的配置，与该登记的端口 */
  readonly local: Record<string, unknown>;
  readonly ports: readonly number[];
  /** 服务地址不在本机的配置 */
  readonly remote: Record<string, unknown>;
}

const withEvents = async (app: App) => provideEvents(app);
const models = { discoverModels: false, customModels: 'm' };

const CASES: Case[] = [
  {
    plugin: memoryMongo,
    local: { uri: 'mongodb://127.0.0.1:59017,localhost:59018/?replicaSet=rs' },
    ports: [59017, 59018],
    remote: { uri: 'mongodb://db.example.test:59017' },
  },
  {
    plugin: llmOllama,
    setup: withEvents,
    local: { baseUrl: 'http://127.0.0.1:59434', ...models },
    ports: [59434],
    remote: { baseUrl: 'http://ollama.example.test:59434', ...models },
  },
  {
    plugin: embeddingOllama,
    local: { baseUrl: 'http://localhost:59435', retries: 0 },
    ports: [59435],
    remote: { baseUrl: 'http://ollama.example.test:59435', retries: 0 },
  },
  {
    plugin: llmOpenai,
    setup: withEvents,
    local: { baseUrl: 'http://127.0.0.1:59436/v1', ...models },
    ports: [59436],
    remote: { baseUrl: 'https://llm.example.test/v1', ...models },
  },
  {
    plugin: llmDeepseek,
    setup: withEvents,
    local: { apiKey: 'k', baseUrl: 'http://localhost:59437/v1', ...models },
    ports: [59437],
    remote: { apiKey: 'k', baseUrl: 'https://llm.example.test/v1', ...models },
  },
  {
    plugin: embeddingOpenai,
    local: { apiKey: 'k', baseUrl: 'http://127.0.0.1:59438/v1' },
    ports: [59438],
    remote: { apiKey: 'k', baseUrl: 'https://llm.example.test/v1' },
  },
  {
    plugin: asrOpenai,
    local: { apiKey: 'k', baseUrl: 'http://localhost:59439/v1' },
    ports: [59439],
    remote: { apiKey: 'k', baseUrl: 'https://asr.example.test/v1' },
  },
  {
    plugin: onebot,
    setup: async app => {
      await registerHubs(app);
      provideGateway(app);
      provideRooms(app);
      const host = app.bind({ provide });
      host.provide.use(storage, {} as never);
      host.provide.use(processService, {} as never);
      await app.plugin(memoryInMemory);
    },
    local: { connections: [{ url: 'ws://127.0.0.1:59440' }, { url: 'ws://localhost:59441' }] },
    ports: [59440, 59441],
    remote: { connections: [{ url: 'wss://onebot.example.test' }] },
  },
  {
    plugin: laya,
    setup: async app => {
      await registerHubs(app);
      app.bind({ provide }).provide.use(messageArchive, { archiveIncoming: async () => {} } as never);
    },
    local: { endpoint: 'http://127.0.0.1:59442' },
    ports: [59442],
    remote: { endpoint: 'http://laya.example.test:59442' },
  },
  {
    plugin: maimai,
    local: { developerToken: 't', baseUrl: 'http://localhost:59443', enableTools: false, enableCommands: false },
    ports: [59443],
    // 缺省的查分器地址是公网的
    remote: { developerToken: 't', enableTools: false, enableCommands: false },
  },
  {
    plugin: okxTrading,
    setup: async app => {
      app.bind({ provide }).provide.use(tools, { register: () => () => {}, registerGroup: () => () => {} } as never);
    },
    local: { apiKey: 'k', secretKey: 's', passphrase: 'p', baseUrl: 'http://127.0.0.1:59444' },
    ports: [59444],
    // 缺省的接口地址是公网的
    remote: { apiKey: 'k', secretKey: 's', passphrase: 'p' },
  },
];

for (const { plugin, setup, local, ports, remote } of CASES) {
  describe(plugin.name, () => {
    it('服务地址是本机回环时登记它的端口，卸载后撤回', async () => {
      const { app, guarded } = await world(setup);
      await app.plugin(plugin, local);
      expect(app.plugins.getPlugin(plugin.name)?.state).toBe('active');
      expect([...guarded].sort((a, b) => a - b)).toEqual(ports);
      await app.plugins.unload(plugin.name);
      expect(guarded).toEqual([]);
    });

    it('服务地址不在本机时不登记', async () => {
      const { app, guarded } = await world(setup);
      await app.plugin(plugin, remote);
      expect(app.plugins.getPlugin(plugin.name)?.state).toBe('active');
      expect(guarded).toEqual([]);
    });
  });
}
