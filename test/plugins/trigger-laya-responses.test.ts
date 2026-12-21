import { expect, it, onTestFinished } from 'vitest';
import { type CheckResult, type CheckSpec, doctor } from '../../packages/api-doctor/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import { configSchema, normalizeConfig } from '../../packages/plugin-trigger-laya/src/config.js';
import laya from '../../packages/plugin-trigger-laya/src/index.js';
import { createSelfCheck } from '../../packages/plugin-trigger-laya/src/self-check.js';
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

it('各自带冒号的会话和消息编号仍然能分别结清自检记录', () => {
  const lines: string[] = [];
  const check = createSelfCheck(line => lines.push(line), 2, 1);
  check.record({ platform: 'test', sessionId: 's:a', messageId: 'b', content: 'first' }, 'first');
  check.record({ platform: 'test', sessionId: 's', messageId: 'a:b', content: 'second' }, 'second');
  check.settle('s:a', 'b', 'first');
  check.settle('s', 'a:b', 'second');
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain('一致=2');
});

function groupPhase() {
  return phaseData({
    platform: 'test',
    sessionType: 'group',
    sessionId: 'group',
    userId: '1',
    selfId: '2',
    content: '早',
  });
}

it('评分请求按码点计名字长度，保留 32 个码点的别名，略过 33 个的', async () => {
  const { app, host } = await boot();
  let names: string[] = [];
  host.provide.use(network, {
    fetchFixed: async (_id: string, _url: string, init: RequestInit) => {
      names = JSON.parse(String(init.body)).selfNames;
      return Response.json({ logit: 0, threshold: 1 });
    },
  } as never);
  const name = '𠀀'.repeat(32);
  await app.plugins.register(laya, { externalSidecar: true, triggerNames: `${name},${name}甲` });
  await host.hooks.use.run('inbound:trigger', groupPhase());
  expect(names).toEqual([name]);
});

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
  for (let n = 0; n < 4; n++) await host.hooks.use.run('inbound:trigger', groupPhase());
  expect(calls).toBe(3);
});

it.each([
  [true, 'ok'],
  [false, 'error'],
  ['true', 'error'],
  [undefined, 'error'],
])('健康探测只接受布尔真，ok 为 %s 时诊断为 %s', async (ok, level) => {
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
  await app.plugins.register(laya, { externalSidecar: true });
  const result = (await check.run()) as CheckResult;
  expect({ count: calls, level: result.level }).toEqual({ count: 1, level });
});

it('托管地址显式指定 HTTP 的默认端口时保留 80', () => {
  const config = normalizeConfig(parseConfig(configSchema, { endpoint: 'http://127.0.0.1:80' }));
  expect(sidecarTarget('/demo', config.endpoint)).toMatchObject({ port: 80 });
});

// 计时器只认整数毫秒，最长 2147483647；取不了的由配置校验报出，按缺省的 1000 算
it.each([
  [0.1, 1000, 1],
  [1000.5, 1000, 1],
  [2147483647, 2147483647, 0],
  [2147483648, 1000, 1],
])('超时写成 %s 毫秒时按 %s 算，告警 %s 条', (timeoutMs, expected, count) => {
  const warnings: string[] = [];
  const parsed = parseConfig(configSchema, { timeoutMs }, { warn: message => warnings.push(message) });
  expect(normalizeConfig(parsed).timeoutMs).toBe(expected);
  expect(warnings).toEqual(Array(count).fill(expect.stringContaining('timeoutMs')));
});
