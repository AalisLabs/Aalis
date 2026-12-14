import { expect, it, onTestFinished } from 'vitest';
import { type CheckResult, type CheckSpec, doctor } from '../../packages/api-doctor/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import { configSchema, normalizeConfig } from '../../packages/plugin-trigger-laya/src/config.js';
import laya from '../../packages/plugin-trigger-laya/src/index.js';
import { sidecarTarget } from '../../packages/plugin-trigger-laya/src/sidecar.js';
import { parseConfig } from '../../packages/schema-config/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { phaseData } from '../fixtures/inbound-phase.js';
import { silentLogger } from '../helpers/silent-logger.js';

async function boot() {
  const app = new App({ logger: silentLogger() });
  onTestFinished(() => app.stop());
  await registerHubs(app);
  const host = app.bind({ provide, hooks });
  host.provide.use(memory, { getFullHistory: async () => [] } as never);
  host.provide.use(messageArchive, { archiveIncoming: async () => {} } as never);
  return { app, host };
}

it('三次收到不带分数的 JSON null 后第四条应走熔断', async () => {
  const { app, host } = await boot();
  let calls = 0;
  host.provide.use(network, {
    fetchFixed: async () => {
      calls++;
      return Response.json(null);
    },
  } as never);
  await app.plugins.register(laya, { externalSidecar: true });
  for (let n = 0; n < 4; n++) {
    const message = {
      platform: 'test',
      sessionType: 'group',
      sessionId: 'group',
      userId: '1',
      selfId: '2',
      content: '早',
    };
    await host.hooks.use.run('inbound:trigger', phaseData(message));
  }
  expect(calls).toBe(3);
});

it.each([
  [true, 'ok'],
  [false, 'error'],
  ['true', 'error'],
  [undefined, 'error'],
])('小数毫秒超时下健康探测只接受布尔真，ok 为 %s 时诊断为 %s', async (ok, level) => {
  const { app, host } = await boot();
  let check!: CheckSpec;
  host.provide.use(doctor, {
    registerCheck(spec: CheckSpec) {
      check = spec;
      return () => {};
    },
  } as never);
  let calls = 0;
  host.provide.use(network, {
    fetchFixed: async () => {
      calls++;
      return Response.json({ ok, version: 'v1' });
    },
  } as never);
  await app.plugins.register(laya, { externalSidecar: true, timeoutMs: 1000.5 });
  const result = (await check.run()) as CheckResult;
  expect({ count: calls, level: result.level }).toEqual({ count: 1, level });
});

it('托管地址显式指定 HTTP 的默认端口时保留 80', () => {
  const config = normalizeConfig(parseConfig(configSchema, { endpoint: 'http://127.0.0.1:80' }));
  expect(sidecarTarget('/demo', config.endpoint)).toMatchObject({ port: 80 });
});

it.each([
  [0, 1000],
  [0.1, 1],
  [2147483647, 2147483647],
  [2147483648, 1000],
])('超时 %s 毫秒使用可排程的整数 %s', (timeoutMs, expected) => {
  expect(normalizeConfig(parseConfig(configSchema, { timeoutMs })).timeoutMs).toBe(expected);
});
