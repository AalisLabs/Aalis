import { expect, it, onTestFinished, vi } from 'vitest';
import { flowControl } from '../../packages/api-flow-control/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { type PluginDefinition, provide } from '../../packages/core/src/index.js';
import laya from '../../packages/plugin-trigger-laya/src/index.js';
import { type LogEntry, LogHub } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { phaseData } from '../fixtures/inbound-phase.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { deferred } from '../helpers/deferred.js';
import { editConfig } from '../helpers/edit-config.js';

// ════════════════════════════════════════════════════════════
// Laya 触发判定里改了当场生效的配置：点名的认法、禁言关键词与时长、窗口行数、单次请求的超时。改了不重载插件（托管的侧车不停），
// 下一条消息按新值；前五项还能按会话设。侧车是 network 替身的 fetchFixed。
// ════════════════════════════════════════════════════════════

const ROWS = Array.from({ length: 6 }, (_, i) => ({ role: 'user', content: `第 ${i} 句`, name: '3' }));
const reply = async () => Response.json({ logit: 1, threshold: 0 });

async function boot(sessions?: PluginDefinition) {
  const logHub = new LogHub();
  const logs: LogEntry[] = [];
  logHub.onEntry(entry => logs.push(entry));
  const { app, store } = hostedApp(
    { logLevel: 'debug', plugins: { [laya.name]: { externalSidecar: true } } },
    { logHub },
  );
  onTestFinished(() => app.stop());
  await registerHubs(app);
  const host = app.bind({ provide, hooks });
  host.provide.use(memory, { getFullHistory: async (_sid: string, limit: number) => ROWS.slice(-limit) } as never);
  const setMuted = vi.fn();
  host.provide.use(flowControl, { isMuted: () => false, noteCall: () => false, setMuted } as never);
  const fetchFixed = vi.fn(async (_id: string, _url: string, _init: RequestInit): Promise<Response> => reply());
  host.provide.use(network, { fetchFixed } as never);
  if (sessions) await app.plugins.register(sessions, {});
  await registerFromDoc(app, store, laya);
  await editConfig(app, laya.name, {});
  return {
    logs,
    setMuted,
    fetchFixed,
    /** 改几项配置，断言没有重载 */
    edit: async (patch: Record<string, unknown>) =>
      expect(await editConfig(app, laya.name, patch), '重载了').toBe(false),
    /** 群里来一句：开了口的交回触发类别，另交回发给侧车的请求体（没有问的是 undefined） */
    say: async (content: string, extra: Partial<IncomingMessage> = {}) => {
      fetchFixed.mockClear();
      const message: IncomingMessage = {
        platform: 'test',
        sessionType: 'group',
        sessionId: 'test:2:group:a',
        userId: '3',
        selfId: '2',
        content,
        ...extra,
      };
      await host.hooks.use.run('inbound:trigger', phaseData(message));
      const body = fetchFixed.mock.calls[0]?.[2].body;
      return { type: message.triggerType, asked: body === undefined ? undefined : JSON.parse(String(body)) };
    },
  };
}

it('点名的认法、禁言关键词与时长、窗口行数：改了不重载，下一条消息按新值', async () => {
  const { say, edit, setMuted } = await boot();
  const at = '<at self id="2">她</at> 在吗';
  const poke = { noticeType: 'poke' };
  expect((await say('阿狸在吗')).type).toBe('interval');
  expect((await say(at)).type).toBe('immediate');
  expect((await say('[戳一戳]', poke)).type).toBe('immediate');
  expect((await say('早')).asked.rows).toHaveLength(6);

  await edit({ triggerNames: '阿狸' });
  expect(await say('阿狸在吗')).toMatchObject({ type: 'immediate', asked: { selfNames: ['阿狸'] } });
  await edit({ triggerOnAt: false });
  expect((await say(at)).type).toBe('interval');
  await edit({ triggerOnPoke: false });
  expect((await say('[戳一戳]', poke)).type).toBe('interval');
  await edit({ historyRows: 2 });
  expect((await say('早')).asked.rows.map((row: { content: string }) => row.content)).toEqual(['第 4 句', '第 5 句']);

  await edit({ muteKeywords: '闭嘴、安静', muteTimeSeconds: 120 });
  expect(await say('安静')).toEqual({ type: undefined, asked: undefined });
  expect(setMuted.mock.calls).toEqual([['test:2:group:a', 120, 'test']]);
});

it('超时改了不重载：正在等的那次照发请求时的算，下一次按新的', async () => {
  const { say, edit, logs, fetchFixed } = await boot();
  const sent = deferred<void>();
  fetchFixed.mockImplementation((_id, _url, init) => {
    sent.resolve();
    return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
  });
  await edit({ timeoutMs: 300 });
  const waiting = say('早');
  await sent.promise;
  await edit({ timeoutMs: 20 });
  await waiting;
  await say('早');
  expect(logs.flatMap(({ message }) => message.match(/侧车请求失败: (.*)/)?.[1] ?? [])).toEqual([
    '超时（300ms）',
    '超时（20ms）',
  ]);
});

it('点名的认法、禁言关键词与时长按会话设：只管那个群，别的群照插件配置', async () => {
  const { say, edit, setMuted } = await boot(
    sessionValuesPlugin({
      'test:2:group:b': {
        triggerOnAt: false,
        triggerOnPoke: false,
        triggerNames: '小艾',
        muteKeywords: '安静',
        muteTimeSeconds: 5,
      },
    }),
  );
  await edit({ triggerNames: '阿狸', muteKeywords: '闭嘴', muteTimeSeconds: 120 });
  const types = async (sessionId: string) => [
    (await say('<at self id="2">她</at> 在吗', { sessionId })).type,
    (await say('[戳一戳]', { sessionId, noticeType: 'poke' })).type,
    (await say('阿狸在吗', { sessionId })).type,
    (await say('小艾在吗', { sessionId })).type,
    (await say('闭嘴', { sessionId })).type,
    (await say('安静', { sessionId })).type,
  ];
  const a = 'test:2:group:a';
  const b = 'test:2:group:b';
  expect(await types(a)).toEqual(['immediate', 'immediate', 'immediate', 'interval', undefined, 'interval']);
  expect(await types(b)).toEqual(['interval', 'interval', 'interval', 'immediate', 'interval', undefined]);
  expect(setMuted.mock.calls).toEqual([
    [a, 120, 'test'],
    [b, 5, 'test'],
  ]);
});
