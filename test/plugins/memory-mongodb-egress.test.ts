import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../packages/core/src/index.js';
import memoryMongo from '../../packages/plugin-memory-mongodb/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { type FakeEgress, fakeEgress } from '../helpers/fake-egress.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// memory-mongodb 连接前向网络服务要连数据库主机的走法：数据库驱动只认 SOCKS5 代理，出口是 HTTP 代理而数据库主机不在本机
// 回环上时不连、报错写明原因；数据库在本机回环上时直连，不论出口。驱动换成替身：构造照真实驱动解析连接串，connect 只记下
// 被调、以记号失败，不建任何连接（连接串里的主机不解析、端口不连）
// ════════════════════════════════════════════════════════════

const { connects } = vi.hoisted(() => ({ connects: [] as string[] }));
vi.mock('../../packages/plugin-memory-mongodb/node_modules/mongodb/lib/index.js', async importOriginal => {
  const actual = await importOriginal<{
    MongoClient: new (uri: string, options?: object) => { connect(): Promise<unknown> };
  }>();
  class FakeClient extends actual.MongoClient {
    readonly #uri: string;
    constructor(uri: string, options?: object) {
      super(uri, options);
      this.#uri = uri;
    }
    override async connect(): Promise<never> {
      connects.push(this.#uri);
      throw new Error('zz-fake-connect');
    }
  }
  return { ...actual, MongoClient: FakeClient };
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  connects.length = 0;
});

/** 出口是假出口（HTTP 代理）的 memory-mongodb，交回激活的失败与假出口 */
async function activate(uri: string): Promise<{ failure: unknown; proxy: FakeEgress }> {
  const proxy = await fakeEgress();
  cleanups.push(proxy.close);
  const app = new App({ logger: silentLogger() });
  cleanups.unshift(() => app.stop());
  await registerNetwork(app, {
    egresses: [{ name: 'fake', url: proxy.url }],
    instanceEgress: [{ instance: memoryMongo.name, egress: 'fake' }],
  });
  await app.plugins.register(memoryMongo, { uri });
  return { failure: app.plugins.getStatus().find(s => s.instanceId === memoryMongo.name)?.failure, proxy };
}

describe('memory-mongodb 按网络服务给的走法连数据库', () => {
  it('出口是 HTTP 代理、数据库不在本机时报错不连', async () => {
    for (const [uri, host] of [
      ['mongodb://db.example.test:9', 'db.example.test'],
      ['mongodb://localhost:9,db.example.test:9/?replicaSet=rs', 'db.example.test'],
      ['mongodb+srv://cluster.example.test', 'cluster.example.test'],
    ]) {
      const { failure, proxy } = await activate(uri);
      expect((failure as Error | undefined)?.message, uri).toContain(`数据库主机 ${host} 不在本机`);
      expect(connects, uri).toEqual([]);
      expect(proxy.hits).toEqual([]);
    }
  });

  it('数据库在本机时直连', async () => {
    const { failure, proxy } = await activate('mongodb://localhost:9');
    expect(connects).toEqual(['mongodb://localhost:9']);
    expect((failure as Error | undefined)?.message).toContain('zz-fake-connect');
    expect(proxy.hits).toEqual([]);
  });
});
