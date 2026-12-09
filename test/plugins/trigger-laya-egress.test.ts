import { afterEach, expect, it } from 'vitest';
import { type CheckSpec, doctor } from '../../packages/api-doctor/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import layaPlugin from '../../packages/plugin-trigger-laya/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { phaseData } from '../fixtures/inbound-phase.js';
import { registerNetwork } from '../fixtures/network.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// trigger-laya 连判定侧车（配置里的 endpoint）走本实例的出口：一条群消息的判定请求与诊断项对 /health 的探测。侧车地址写
// 文档用地址 192.0.2.1，由假出口应答；诊断、存档与记忆是替身。连接动作前拒绝本机回环以外的目标：实现退回直连时，用例也不出本机
// ════════════════════════════════════════════════════════════

loopbackOnly();

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

it('trigger-laya 的连接经它的出口', async () => {
  const proxy = await fakeEgress();
  cleanups.push(proxy.close);
  const app = new App({ logger: silentLogger() });
  cleanups.unshift(() => app.stop());
  await registerHubs(app);
  const host = app.bind({ provide, hooks });
  const checks: CheckSpec[] = [];
  host.provide.use(doctor, {
    registerCheck(spec: CheckSpec) {
      checks.push(spec);
      return () => {};
    },
  } as never);
  host.provide.use(messageArchive, { archiveIncoming: async () => {} } as never);
  host.provide.use(memory, { getFullHistory: async () => [] } as never);
  await registerNetwork(app, {
    egresses: [{ name: 'fake', url: proxy.url }],
    instanceEgress: [{ instance: layaPlugin.name, egress: 'fake' }],
  });
  await app.plugins.register(layaPlugin, { endpoint: 'http://192.0.2.1', externalSidecar: true });
  const check = checks.find(c => c.id === 'trigger.laya');
  if (!check) throw new Error('Laya 没有登记诊断项');

  const message = {
    content: '在吗',
    platform: 'onebot',
    sessionType: 'group',
    sessionId: 'onebot:1:group:2',
    selfId: '1',
    userId: '3',
  };
  await host.hooks.use.run('inbound:trigger', phaseData(message), async () => {});
  await check.run();
  expect(proxy.hits.map(hit => hit.target)).toEqual(['192.0.2.1:80', '192.0.2.1:80']);
});
