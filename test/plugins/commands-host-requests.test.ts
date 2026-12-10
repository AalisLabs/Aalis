import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import type {} from '../../packages/api-gateway/src/index.js';
import { hostRestart } from '../../packages/api-host-restart/src/index.js';
import { hostShutdown } from '../../packages/api-host-shutdown/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import {
  DELIVERY_WAIT_MS,
  type IncomingMessage,
  type OutboundDeliveryResult,
} from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { deferred } from '../helpers/deferred.js';

// /shutdown 与 /restart 经宿主的 host-shutdown、host-restart 服务关机与重启。停机一开始插件就陆续关闭，回话要先发出去再请宿主
// 动手。宿主不提供这个服务时（如嵌入式宿主），指令回报失败，不抛到入站链之外。

const OWNER = { platform: 'webui', userId: 'console', sessionId: 'webui:s1', sessionType: 'private' };
/** owner 在另一个平台登记的账号 */
const OWNER_QQ = { platform: 'onebot', userId: '99999' };

const apps: App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(doc: Record<string, unknown> = {}) {
  const { app } = hostedApp(doc);
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(gatewayPlugin);
  await app.plugins.register(commandsPlugin);
  const host = app.bind({ events, provide });
  host.provide.use(storage, memoryStorage().service as never);
  await app.plugins.register(authorityPlugin);
  const replies: string[] = [];
  host.events.use.on('outbound:message', msg => {
    replies.push(msg.content);
  });
  /** 以 owner 的身份发一句；extra 给注入的来源、声明与身份 */
  const send = (content: string, extra: Partial<IncomingMessage> = {}) =>
    host.events.use.emit('inbound:message', { ...OWNER, content, ...extra } as IncomingMessage);
  return { host, replies, send };
}

type Host = Awaited<ReturnType<typeof setup>>['host'];
/** 每条指令：请求的宿主服务、先说的那一句；provide 登记一个记下每次请求的宿主服务，calls 是每次请求的参数 */
const COMMANDS = [
  {
    command: '/shutdown',
    service: 'host-shutdown',
    says: '正在关闭应用…',
    provide: (host: Host, onCall: (args: unknown[]) => void) =>
      host.provide.use(hostShutdown, { shutdown: (...args: unknown[]) => onCall(args) }, { exclusive: true }),
  },
  {
    command: '/restart',
    service: 'host-restart',
    says: '正在重启应用…',
    provide: (host: Host, onCall: (args: unknown[]) => void) =>
      host.provide.use(hostRestart, { restart: (...args: unknown[]) => void onCall(args) }, { exclusive: true }),
  },
];

describe.each(COMMANDS)('$command', ({ command, service, says, provide: provideHost }) => {
  it('宿主提供服务：先把这一句发出去，再请宿主一次（重启不带回滚凭据），不另回一句', async () => {
    const { host, replies, send } = await setup();
    /** 每次请求那一刻已经发出的回话与请求的参数 */
    const requested: Array<{ said: string[]; args: unknown[] }> = [];
    provideHost(host, args => void requested.push({ said: [...replies], args }));
    await send(command);
    await vi.waitFor(() => expect(requested).toHaveLength(1));
    expect(requested[0]).toEqual({ said: [says], args: [] });
    expect(replies).toEqual([says]);
  });

  it.each<[string, OutboundDeliveryResult]>([
    ['送达', { ok: true }],
    ['发送失败', { ok: false, error: '发送失败' }],
  ])('适配器交回投递回执的，等回执结算（%s）之后才请宿主', async (_, result) => {
    const { host, replies, send } = await setup();
    const receipt = deferred<OutboundDeliveryResult>();
    // 认领这一句的适配器同步交出回执，实际发送在后台
    host.events.use.on('outbound:message', msg => {
      msg.delivery = receipt.promise;
    });
    let requested = 0;
    provideHost(host, () => void requested++);
    await send(command);
    await vi.waitFor(() => expect(replies).toEqual([says]));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(requested, '回执没结算之前不请宿主').toBe(0);
    receipt.resolve(result);
    await vi.waitFor(() => expect(requested).toBe(1));
  });

  it('回执一直不结算：最多等投递回执的上限，到时照常请宿主', async () => {
    const { host, replies, send } = await setup();
    host.events.use.on('outbound:message', msg => {
      msg.delivery = new Promise<OutboundDeliveryResult>(() => {});
    });
    let requested = 0;
    provideHost(host, () => void requested++);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    void send(command);
    await vi.advanceTimersByTimeAsync(DELIVERY_WAIT_MS - 1);
    expect(replies).toEqual([says]);
    expect(requested, '上限之前不请宿主').toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(requested).toBe(1);
  });

  it('以 owner 的身份注入的（定时任务）：也先说这一句，再请宿主', async () => {
    const { host, replies, send } = await setup();
    const requested: string[][] = [];
    provideHost(host, () => void requested.push([...replies]));
    await send(command, {
      source: 'scheduler',
      ownerApproved: true,
      people: [{ platform: OWNER.platform, userId: OWNER.userId }],
    });
    await vi.waitFor(() => expect(requested).toHaveLength(1));
    expect(requested[0]).toEqual([says]);
  });

  it('注入的、这一轮的人是 owner 在别的平台的账号：先说的这一句发回指令所在的会话，按会话的平台出站', async () => {
    const { host, send } = await setup({ owners: [OWNER_QQ] });
    const outbound: Array<{ sessionId?: string; platform?: string; content: string }> = [];
    host.events.use.on('outbound:message', ({ sessionId, platform, content }) => {
      outbound.push({ sessionId, platform, content });
    });
    const requested: number[] = [];
    provideHost(host, () => void requested.push(1));
    await send(command, { source: 'scheduler', ownerApproved: true, people: [OWNER_QQ] });
    await vi.waitFor(() => expect(requested).toHaveLength(1));
    expect(outbound).toEqual([{ sessionId: OWNER.sessionId, platform: OWNER.platform, content: says }]);
  });

  it('宿主不提供这个服务：回报失败，写明服务不可用，不先说这一句', async () => {
    const { replies, send } = await setup();
    await send(command);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0]).toContain('指令执行失败');
    expect(replies[0]).toContain(`服务 "${service}" 不可用`);
  });
});
