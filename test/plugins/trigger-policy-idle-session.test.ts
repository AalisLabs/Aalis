import { afterEach, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { type App, definePlugin, provide } from '../../packages/core/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { phaseData } from '../fixtures/inbound-phase.js';
import { ONEBOT_TYPES, startSettings } from '../fixtures/session-settings.js';

// 按会话的闲置触发（session 档）：设置改了随即按新值重排，时刻从群里最近一次说话（或她开口）算起

const ROOM = 'onebot:10000:group:20001';
const MINUTE = 60_000;
const PLUGIN = triggerPolicyPlugin.name;
let app: App | undefined;
afterEach(async () => {
  await app?.stop();
  app = undefined;
  vi.useRealTimers();
});

/**
 * 插件配置为 config 的触发插件与真的会话设置（withSettings 为 false 时不装），群里刚有人说过一句，她每次开口要说 takes 分钟，
 * fails 为 true 时每次都没说成；times 是之后闲置触发的时刻（分钟），prompts 是它们的提示词
 */
async function setup(config: Record<string, unknown>, { takes = 0, fails = false, withSettings = true } = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const times: number[] = [];
  const prompts: string[] = [];
  let from = 0;
  const gatewayStub = definePlugin({
    name: 'test-gateway',
    uses: { provide },
    apply: ({ provide }) => {
      provide.use(gateway, {
        async ingressMessage(message: IncomingMessage) {
          times.push((Date.now() - from) / MINUTE);
          prompts.push(message.content);
          if (takes) await new Promise(resolve => setTimeout(resolve, takes * MINUTE));
          if (fails) throw new Error('没说成');
        },
      } as never);
    },
  });
  const defaults = { idleTriggerScope: 'session', idleTriggerStyle: 'fixed', idleTriggerJitter: false };
  const settings = await startSettings({
    doc: { plugins: { [PLUGIN]: { ...defaults, ...config } } } as never,
    rooms: { [ROOM]: '群' },
    adapters: [{ platform: 'onebot', sessionTypes: ONEBOT_TYPES }],
    plugins: [gatewayStub],
    fields: [triggerPolicyPlugin],
    settings: withSettings,
  });
  app = settings.app;
  const { provide: root } = app.bind({ provide });
  /** 让 agent 上线，返回它的下线 */
  const agentUp = () => root.use(agent, {} as never);
  const agentDown = agentUp();
  from = Date.now();
  const said = {
    content: '随便聊聊',
    platform: 'onebot',
    sessionType: 'group',
    sessionId: ROOM,
    selfId: '10000',
    groupId: '20001',
    userId: '30001',
    nickname: '甲',
  } as const;
  await app.bind({ hooks }).hooks.use.run('inbound:trigger', phaseData(said), async () => {});
  const at = (target: object) => (key: string, value: unknown) =>
    settings.admin.update(target as never, { plugin: PLUGIN, key, value } as never);
  const { doc, app: host } = settings;
  return {
    times,
    prompts,
    agentUp,
    agentDown,
    doc,
    host,
    setHere: at({ sessionId: ROOM }),
    setGlobal: at({ layer: { scope: 'global' } }),
  };
}
const pass = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * MINUTE);

it('她开口之后从说完算起，再过这么久又开口；说着的时候改了别的设置，不当即再开一次', async () => {
  const idle = await setup({ idleTriggerMinutes: 30 }, { takes: 5 });
  await pass(32);
  await idle.setHere('idleTriggerPrompt', '新的提示');
  await pass(34);
  expect(idle.times).toEqual([30, 65]);
});

it('她这一次开口说得比间隔还久，中途改了设置：说完之前不再开一次', async () => {
  const idle = await setup({ idleTriggerMinutes: 5 }, { takes: 8 });
  await pass(6);
  await idle.setHere('idleTriggerPrompt', '新的提示');
  await pass(13);
  expect(idle.times).toEqual([5, 18]);
});

it('这一次没说成：照样排下一次', async () => {
  const idle = await setup({ idleTriggerMinutes: 30 }, { fails: true });
  await pass(61);
  expect(idle.times).toEqual([30, 60]);
});

it.each([
  'session',
  'platform',
])('到点时 agent 不在（%s 档）：跳过这一次，不攒着，照常重排，它回来之后再到点才开口', async scope => {
  const idle = await setup({ idleTriggerMinutes: 30, idleTriggerScope: scope });
  await pass(10);
  idle.agentDown();
  await pass(60);
  idle.agentUp();
  await pass(19);
  expect(idle.times).toEqual([]);
  await pass(1);
  expect(idle.times).toEqual([90]);
});

it('没装会话设置：插件配置里改短，随即按新值算', async () => {
  const idle = await setup({ idleTriggerMinutes: 1440 }, { withSettings: false });
  await pass(5);
  idle.doc.setPluginConfig(PLUGIN, { ...idle.doc.getPluginConfig(PLUGIN), idleTriggerMinutes: 10 });
  await pass(6);
  expect(idle.times).toEqual([10]);
});

it('只在这个群里开的，会话设置随会话管理重载：时刻不变', async () => {
  const idle = await setup({ idleTriggerScope: 'off', idleTriggerMinutes: 180 });
  await idle.setHere('idleTriggerScope', 'session');
  await pass(170);
  const applied = await idle.doc.applyPluginConfig(sessionManagerPlugin.name, { attachments: { retentionDays: 30 } });
  expect(applied).toMatchObject({ status: 'applied', reloaded: true });
  await pass(11);
  expect(idle.times).toEqual([180]);
});

it('这个群设得比全局长，会话设置停了一阵又回来：其间不按全局的开口，回来之后时刻不变', async () => {
  const idle = await setup({ idleTriggerMinutes: 60 });
  await idle.setHere('idleTriggerMinutes', 240);
  await pass(180);
  await idle.host.plugins.disable(sessionSettingsPlugin.name);
  await pass(5);
  await idle.host.plugins.enable(sessionSettingsPlugin.name);
  await pass(56);
  expect(idle.times).toEqual([240]);
  await idle.setHere('idleTriggerMinutes', 10);
  await pass(10);
  expect(idle.times, '回来之后改的照样随即生效').toEqual([240, 250]);
});

it.each(['setHere', 'setGlobal'] as const)('分钟数改短（%s）：从最近一次说话起按新值算', async set => {
  const idle = await setup({ idleTriggerMinutes: 1440 });
  await pass(5);
  await idle[set]('idleTriggerMinutes', 10);
  await pass(6);
  expect(idle.times).toEqual([10]);
});

it('改短之后已经过了的，当即开口，只开一次', async () => {
  const idle = await setup({ idleTriggerMinutes: 1440 });
  await pass(30);
  await idle.setHere('idleTriggerMinutes', 10);
  await idle.setHere('idleTriggerPrompt', '新的提示');
  await pass(9);
  expect(idle.times).toEqual([30]);
});

it('分钟数改长：不照原来的时刻开口', async () => {
  const idle = await setup({ idleTriggerMinutes: 30 });
  await pass(5);
  await idle.setHere('idleTriggerMinutes', 60);
  await pass(56);
  expect(idle.times).toEqual([60]);
});

it('关掉：不再开口；再打开，从打开的时候算', async () => {
  const idle = await setup({ idleTriggerMinutes: 30 });
  await pass(5);
  await idle.setHere('idleTriggerScope', 'off');
  await pass(95);
  expect(idle.times).toEqual([]);
  await idle.setHere('idleTriggerScope', 'session');
  await pass(31);
  expect(idle.times).toEqual([130]);
});

it('改了别的设置：时刻不变，抖动也不重掷，开口用新的提示词', async () => {
  const random = vi.spyOn(Math, 'random').mockReturnValue(1);
  const idle = await setup({ idleTriggerMinutes: 30, idleTriggerJitter: true });
  await pass(5);
  random.mockReturnValue(0);
  await idle.setHere('idleTriggerPrompt', '新的提示');
  await pass(29);
  random.mockRestore();
  expect(idle).toMatchObject({ times: [33], prompts: ['新的提示'] });
});

it('platform 档：全局层改短，同样随即按新值算', async () => {
  const idle = await setup({ idleTriggerScope: 'platform', idleTriggerMinutes: 1440 });
  await pass(5);
  await idle.setGlobal('idleTriggerMinutes', 10);
  await pass(6);
  expect(idle.times).toEqual([10]);
});
