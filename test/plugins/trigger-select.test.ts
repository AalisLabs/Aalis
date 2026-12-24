import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { type Hooks, hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { trigger } from '../../packages/api-trigger/src/index.js';
import { createConfigStore } from '../../packages/core/src/config-store.js';
import { installHostConfig } from '../../packages/core/src/host-config.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import layaPlugin from '../../packages/plugin-trigger-laya/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { DefaultLogger, type LogEntry, LogHub } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { phaseData } from '../fixtures/inbound-phase.js';
import { registerNetwork } from '../fixtures/network.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 触发插件二选一：trigger-policy（规则）与 trigger-laya（模型）各自是完整的触发插件，
// trigger 服务的胜者（偏好 > 优先级 > 位次）即生效者，另一个对每条消息直接放行、什么都不做。
// 都启用、没有偏好时规则生效（Laya 的优先级 -10 低于规则的 0，两者都是插件里的常量）；配置文件的 servicePreferences 指向 Laya
// 时 Laya 生效；偏好切到规则即时生效；停用 Laya 后规则在下一条消息接手；两个都不在时 inbound:trigger
// 不做判定。规则插件的平台级闲置开口在宿主配置文档改了全局层时（插件不重载）随即按新值排。侧车是本地假服务，memory 与
// message-archive 是内存替身。
// ════════════════════════════════════════════════════════════

const RULE_LABEL = '规则（计数/评分）';
/** 文档教的写法：配置文件顶层 servicePreferences 里 trigger 写 Laya 的包名（YAML 里 @ 开头须加引号） */
const PREFER_LAYA = 'servicePreferences:\n  trigger: "@aalis/plugin-trigger-laya"\n';
const AT = '<at self id="10000">Aalis</at> ';

const groupMsg = (content: string): IncomingMessage => ({
  content,
  platform: 'onebot',
  sessionType: 'group',
  sessionId: 'onebot:10000:group:20001',
  selfId: '10000',
  groupId: '20001',
  userId: '30001',
  nickname: '甲',
});

interface Sidecar {
  url: string;
  requests: number;
  /** 应答前等它：卡住判定用 */
  hold?: Promise<void>;
  logit: number;
}

const servers: Server[] = [];
const booted: App[] = [];
let sidecar: Sidecar;

beforeEach(async () => {
  const state: Sidecar = { url: '', requests: 0, logit: -3 };
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      state.requests++;
      await state.hold;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ logit: state.logit, threshold: 0, version: 'v-test' }));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  sidecar = state;
});

afterEach(async () => {
  vi.useRealTimers();
  for (const app of booted.splice(0)) await app.stop();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>(r => s.close(() => r()));
  }
});

interface SetupOptions {
  policy?: Record<string, unknown> | false;
  laya?: Record<string, unknown> | false;
  /**
   * 宿主配置文档（YAML 原文）：与 runtime 启动同序，在登记任何插件之前经 installHostConfig 应用其中的服务偏好；两个插件的配置
   * 与 runtime 一样写进文档的 plugins（按会话字段的全局层取自文档）
   */
  hostConfig?: string;
  /** Laya 先于规则插件登记（部署里按发现次序就是这样）；缺省规则插件先登记 */
  layaFirst?: boolean;
}

async function setup(opts: SetupOptions = {}) {
  const logHub = new LogHub();
  const logs: LogEntry[] = [];
  logHub.onEntry(e => logs.push(e));
  const app = new App({ logger: new DefaultLogger('app', 'debug', logHub) });
  booted.push(app);
  const plugins: Array<[typeof triggerPolicyPlugin | typeof layaPlugin, Record<string, unknown>]> = [];
  if (opts.policy !== false) plugins.push([triggerPolicyPlugin, opts.policy ?? {}]);
  if (opts.laya !== false) plugins.push([layaPlugin, { endpoint: sidecar.url, externalSidecar: true, ...opts.laya }]);
  if (opts.layaFirst) plugins.reverse();
  const sections = Object.fromEntries(plugins.map(([def, config]) => [def.name, config]));
  const store =
    opts.hostConfig === undefined ? undefined : createConfigStore({ ...parseYaml(opts.hostConfig), plugins: sections });
  if (store) installHostConfig(app, store);
  await registerHubs(app);
  const host = app.bind({ provide, hooks, services, events });
  // 规则插件的 required 依赖；闲置注入经它进入站（这里只记下）
  const injected: IncomingMessage[] = [];
  host.provide.use(gateway, {
    async ingressMessage(m: IncomingMessage) {
      injected.push(m);
    },
  } as never);
  // agent 在场，规则插件的闲置才开口
  host.provide.use(agent, {} as never);
  host.provide.use(memory, { getFullHistory: async () => [] } as never);
  // Laya 的 required 依赖：吞掉的消息归档（这里不记）
  host.provide.use(messageArchive, { archiveIncoming: async () => undefined } as never);
  await registerNetwork(app);
  for (const [def, config] of plugins) await app.plugins.register(def, config);
  const defs = plugins.map(([def]) => def);
  // 激活闸：依赖缺席时插件停在 pending 而不报错，不核状态会让整组用例伪装成绿
  for (const def of defs) {
    const state = app.plugins.getPlugin(def.name)?.state;
    if (state !== 'active') throw new Error(`${def.name} 未激活（state=${state}）`);
  }
  return {
    app,
    host,
    store,
    logs,
    injected,
    send: (message: IncomingMessage) => run(host.hooks.use, message),
    /** WebUI 服务偏好切换的等价操作 */
    prefer: (label: string) => {
      const view = host.services.use.all(trigger).find(v => toSource(v.label) === label);
      if (!view) throw new Error(`trigger 服务里没有「${label}」`);
      host.services.use.prefer(trigger, view.contextId);
    },
    ruleDecisions: () => logs.filter(e => e.message.startsWith('[trigger] 判定')).map(e => e.message),
  };
}

async function run(chain: Hooks, message: IncomingMessage) {
  let reached = false;
  await chain.run('inbound:trigger', phaseData(message), async () => {
    reached = true;
  });
  return { reached, message };
}

/** 规则对每条未点名的群消息都开口 */
const EVERY_MESSAGE = { intervalMode: 'fixed', fixedInterval: 1 };
const EVERY_TWO = { intervalMode: 'fixed', fixedInterval: 2 };

describe('触发插件二选一', () => {
  it('都启用、没有偏好：规则生效（Laya 的优先级 -10 低于规则的 0），Laya 不请求侧车', async () => {
    // Laya 的插件 id 排在规则插件前面：优先级相等时 Laya 会胜出，靠 -10 让给规则
    const h = await setup({ policy: EVERY_MESSAGE });
    expect(h.host.services.use.all(trigger).map(v => toSource(v.label))).toEqual([RULE_LABEL, 'Laya 模型']);
    const r = await h.send(groupMsg('随便聊聊'));
    expect(r.reached).toBe(true);
    expect(r.message.triggerType).toBe('interval');
    expect(sidecar.requests).toBe(0);
    expect(h.ruleDecisions()).toHaveLength(1);
  });

  it('都启用、配置文件的 servicePreferences 指向 Laya：Laya 生效，规则插件什么都不做（不判定、不计数）', async () => {
    const h = await setup({ policy: EVERY_TWO, hostConfig: PREFER_LAYA });
    expect(h.host.services.use.all(trigger).map(v => toSource(v.label))).toEqual(['Laya 模型', RULE_LABEL]);

    // 模型判不回：吞掉。规则若也在判，fixedInterval=2 的第 2 条会被它放行
    expect((await h.send(groupMsg('第 1 条'))).reached).toBe(false);
    expect((await h.send(groupMsg('第 2 条'))).reached).toBe(false);
    expect(sidecar.requests).toBe(2);
    expect(h.ruleDecisions()).toEqual([]);

    // 切到规则后从 0 计：Laya 生效期间经过的消息没有计入规则的计数
    h.prefer(RULE_LABEL);
    expect((await h.send(groupMsg('第 3 条'))).reached).toBe(false);
    expect((await h.send(groupMsg('第 4 条'))).reached).toBe(true);
  });

  it('Laya 由本插件启动侧车却没填 sidecarDir、先于规则插件登记：不生效时不记 error；生效后判定第一条消息时记一条判定不可用，之后不再记', async () => {
    // 登记 Laya 的那一刻 trigger 服务只有它一家、被选中；规则插件登记后（优先级更高）接管
    const h = await setup({ policy: EVERY_MESSAGE, laya: { externalSidecar: false }, layaFirst: true });
    const errors = () => h.logs.filter(e => e.level === 'error' && e.message.startsWith('[laya]')).map(e => e.message);
    // 断言「没记」之前让选中变化的回调都跑完
    await new Promise(r => setImmediate(r));
    expect(
      h.host.services.use.all(trigger).map(v => toSource(v.label)),
      '没有偏好时规则生效',
    ).toEqual([RULE_LABEL, 'Laya 模型']);
    expect(errors()).toEqual([]);
    expect((await h.send(groupMsg('x'))).message.triggerType).toBe('interval');
    expect(errors()).toEqual([]);
    h.prefer('Laya 模型');
    await new Promise(r => setImmediate(r));
    expect(errors(), '切过去还没判定消息').toEqual([]);
    expect((await h.send(groupMsg('第 1 条'))).reached).toBe(false);
    expect((await h.send(groupMsg('第 2 条'))).reached).toBe(false);
    expect(sidecar.requests).toBe(0);
    expect(errors()).toEqual([
      '[laya] 判定不可用（启动不了侧车：由本插件启动侧车时要填 sidecarDir（侧车目录的绝对路径）；侧车由外部启动的，打开 externalSidecar），' +
        '已转为只回点名（按 triggerOnAt / triggerOnPoke / 名字识别），其余消息吞掉并归档',
    ]);
  });

  it('偏好切到规则：即时生效，Laya 不再请求侧车；切回 Laya 同样即时', async () => {
    const h = await setup({ policy: EVERY_MESSAGE, hostConfig: PREFER_LAYA });
    h.prefer(RULE_LABEL);
    const r = await h.send(groupMsg('随便聊聊'));
    expect(r.reached).toBe(true);
    expect(r.message.triggerType).toBe('interval');
    expect(sidecar.requests).toBe(0);
    expect(h.ruleDecisions()).toHaveLength(1);

    h.prefer('Laya 模型');
    expect((await h.send(groupMsg('再聊聊'))).reached).toBe(false);
    expect(sidecar.requests).toBe(1);
    expect(h.ruleDecisions()).toHaveLength(1);
  });

  it('选谁只用服务偏好：Laya 的插件配置里留着旧的 priority（配到规则之上）也不改，没有偏好时仍由规则生效', async () => {
    const h = await setup({ policy: EVERY_MESSAGE, laya: { priority: 1 } });
    const r = await h.send(groupMsg('x'));
    expect(r.reached).toBe(true);
    expect(r.message.triggerType).toBe('interval');
    expect(sidecar.requests).toBe(0);
  });

  it('停用 Laya：规则在下一条消息接手；重新启用后 Laya 接回', async () => {
    const h = await setup({ policy: EVERY_MESSAGE, hostConfig: PREFER_LAYA });
    expect((await h.send(groupMsg('第 1 条'))).reached).toBe(false);
    expect(await h.app.plugins.disable(layaPlugin.name)).toBe(true);
    expect((await h.send(groupMsg('第 2 条'))).reached).toBe(true);
    expect(sidecar.requests).toBe(1);

    expect(await h.app.plugins.enable(layaPlugin.name)).toBe(true);
    expect((await h.send(groupMsg('第 3 条'))).reached).toBe(false);
    expect(sidecar.requests).toBe(2);
  });

  it('两个都不在：不做触发判定，消息照常往下走、不写 triggerType', async () => {
    const h = await setup({ policy: EVERY_TWO });
    await h.app.plugins.disable(layaPlugin.name);
    await h.app.plugins.disable(triggerPolicyPlugin.name);
    expect(h.host.services.use.all(trigger)).toEqual([]);
    const r = await h.send(groupMsg('随便聊聊'));
    expect(r.reached).toBe(true);
    expect(r.message.triggerType).toBeUndefined();
    expect(sidecar.requests).toBe(0);
  });

  it('判定途中切换偏好：在途消息仍由取下的 Laya 判完，规则不再判第二次', async () => {
    const gate = deferred();
    sidecar.hold = gate.promise;
    sidecar.logit = 3;
    // Laya 的插件 id 排在规则插件前面，它的中间件先跑：它放行时规则插件的中间件还没跑过，切换后若按当时的 current
    // 再判一次，规则会接着判
    const h = await setup({
      policy: { intervalMode: 'fixed', fixedInterval: 100 },
      hostConfig: PREFER_LAYA,
    });
    const pending = h.send(groupMsg('在途'));
    await vi.waitFor(() => expect(sidecar.requests).toBe(1));
    h.prefer(RULE_LABEL);
    gate.resolve();
    const r = await pending;
    expect(r.reached, 'Laya 判回').toBe(true);
    expect(r.message.triggerType).toBe('interval');
    expect(h.ruleDecisions(), '规则没有再判（否则计数 1/100 会把它吞掉）').toEqual([]);
  });

  it('@ 在 Laya 生效时不强制开口，切到规则后直接开口', async () => {
    const h = await setup({ policy: {}, hostConfig: PREFER_LAYA });
    expect((await h.send(groupMsg(`${AT}在吗`))).reached).toBe(false);
    h.prefer(RULE_LABEL);
    const r = await h.send(groupMsg(`${AT}在吗`));
    expect(r.reached).toBe(true);
    expect(r.message.triggerType).toBe('immediate');
  });
});

describe('规则插件的闲置开口只在它生效时', () => {
  it('session 档：Laya 生效期间到点不注入、agent 回复也不记；切回规则后按原排程照常', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const h = await setup({
      policy: {
        idleTriggerScope: 'session',
        idleTriggerStyle: 'fixed',
        idleTriggerMinutes: 1,
        idleTriggerJitter: false,
      },
    });
    const message = groupMsg('随便聊聊');
    // T0：规则生效时来一条真人消息，建出会话状态，闲置定时器排在 T0+60s
    h.prefer(RULE_LABEL);
    await h.send(message);
    h.prefer('Laya 模型');

    // T0+30s：Laya 生效期间 agent 回复。记下的话会把闲置定时器重排到 T0+90s
    await vi.advanceTimersByTimeAsync(30_000);
    await h.host.events.use.emit('outbound:message', {
      content: '好的',
      sessionId: message.sessionId,
      platform: 'onebot',
      source: 'agent',
    });
    // T0+60s 到点：不生效，跳过并按原退避重排到 T0+120s
    await vi.advanceTimersByTimeAsync(40_000);
    expect(h.injected).toEqual([]);

    h.prefer(RULE_LABEL);
    await vi.advanceTimersByTimeAsync(30_000); // T0+100s
    expect(h.injected, '不生效时的 agent 回复没有重排闲置定时器').toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000); // T0+130s
    expect(h.injected.map(m => m.source)).toEqual(['idle-trigger']);
  });
});

describe('规则插件的平台级闲置开口跟着宿主配置文档', () => {
  it('全局层从关着改成 platform（只改文档、插件不重载）：随即按新值排，到点注入', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const policy = { idleTriggerStrategy: 'fixed', idleTriggerMinutes: 1, idleTriggerJitter: false };
    const h = await setup({ policy, laya: false, hostConfig: '' });
    await h.send(groupMsg('随便聊聊'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.injected, '缺省关着').toEqual([]);
    // 宿主改文档的做法：先写，再通知订阅方
    h.store?.setPluginConfig(triggerPolicyPlugin.name, { ...policy, idleTriggerScope: 'platform' });
    h.store?.changed();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.injected.map(m => m.source)).toEqual(['idle-trigger']);
  });
});
