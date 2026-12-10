import { afterEach, expect, it } from 'vitest';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import embeddingOllama from '../../packages/plugin-embedding-ollama/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// plugin-embedding-ollama 的出站都经网络服务、按本实例的出口走：启动时的连通性检查、向量化与列模型都连配置里的服务地址。
// 服务地址写文档用地址 192.0.2.1，由假出口应答；用例只许连本机回环，没经出口的连接当场失败，不会连出去
// ════════════════════════════════════════════════════════════

loopbackOnly();

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 假出口的应答：既是一次向量化的结果，也是模型列表 */
const REPLY = JSON.stringify({ embeddings: [[0.1, 0.2]], models: [{ name: 'm' }] });

it('plugin-embedding-ollama 的连接经它的出口', async () => {
  const egress = await fakeEgress({ body: REPLY });
  cleanups.push(egress.close);
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerNetwork(app, {
    egresses: [{ name: 'out', url: egress.url }],
    instanceEgress: [{ instance: embeddingOllama.name, egress: 'out' }],
  });
  await app.plugins.register(embeddingOllama, { baseUrl: 'http://192.0.2.1', timeoutMs: 5000, retries: 0 });
  const service = app.bind({ services }).services.use.get(embedding);
  if (!service) throw new Error('没有登记出向量化服务');

  expect(await service.embed('你好')).toEqual([0.1, 0.2]);
  expect(await (service as unknown as { listModels(): Promise<string[]> }).listModels()).toEqual(['m']);

  expect(egress.hits.map(hit => hit.target)).toEqual([
    '192.0.2.1:80', // 启动时的连通性检查
    '192.0.2.1:80', // 向量化
    '192.0.2.1:80', // 列模型
  ]);
});
