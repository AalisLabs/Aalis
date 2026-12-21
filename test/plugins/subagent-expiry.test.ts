import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HookContextMap } from '../../packages/api-hooks/src/index.js';
import { type SessionManagerService, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type BackgroundTask, type BackgroundTaskStatus, backgroundTasks } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin, type PluginDefinition, provide, services } from '../../packages/core/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import { type SubagentHub, startSubagentHub } from '../fixtures/subagent.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 子会话的到期销毁：子会话的一轮结束（回复、出错、被停下都算）满 idleDeleteHours 就删掉，下一轮结束时重新计时，从没跑过一轮的
// 不计时。忙的（有回合在飞，或有发给它的送达还没落定）与有在跑的后台任务的不删：后台任务结束时重排。删除只在定时器里做，延时截到 24 小时、到点重判；插件重载之后按会话记录上的 lastTurn.endedAt 补删或重排。
// 送达落定时作废：之后那个异步上下文里起的一轮不认作它开的。时钟用假时钟。
// ════════════════════════════════════════════════════════════

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const apps: App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(idleDeleteHours: number, plugins: PluginDefinition[] = []) {
  const hub = await startSubagentHub({ config: { idleDeleteHours }, plugins });
  apps.push(hub.app);
  const parent = await hub.sm.createSession({ name: '<父会话>' });
  const child = await hub.sm.createChildSession(parent.id, { name: '<子代理>', inputContext: '<任务>' });
  const ctx = { sessionId: parent.id, platform: 'webui', userId: 'console', inbound: {}, turnId: 'tp' };
  const send = (args: Record<string, unknown> = {}) =>
    hub.call('session_send', { to: child.id, message: '<追问>', ...args }, ctx);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  return { hub, parent, child, send };
}

const exists = (hub: SubagentHub, id: string) => hub.sm.getSession(id) !== undefined;

/** 后台任务登记的替身：列出用例摆上的任务 */
const backgroundPlugin = (tasks: BackgroundTask[]) =>
  definePlugin({
    name: 'zz-background',
    uses: { provide },
    apply: ({ provide }) => {
      provide.use(backgroundTasks, {
        list: ({ sessionId } = {}) => tasks.filter(task => sessionId === undefined || task.sessionId === sessionId),
        output: () => undefined,
        stop: async () => undefined,
        moveToBackground: () => 0,
      });
    },
  });

/** 子会话里转到后台、在跑的一个任务 */
const runningTask = (sessionId: string): BackgroundTask => ({
  id: 'bg_1',
  sessionId,
  kind: 'tool-call',
  label: '<命令>',
  call: { tool: '<命令>', args: {}, turnId: '<回合>', callId: '<调用>' },
  status: 'running',
  startedAt: Date.now(),
});
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('到期销毁', () => {
  it('一轮结束后满 idleDeleteHours 才销毁', async () => {
    const { hub, child } = await setup(1);
    await hub.turn(child.id, 'replied');
    await advance(59 * MINUTE);
    expect(exists(hub, child.id)).toBe(true);
    await advance(2 * MINUTE);
    expect(exists(hub, child.id)).toBe(false);
  });

  it.each<HookContextMap['agent:turn:after']['outcome']>([
    'error',
    'aborted',
  ])('结局为 %s 的一轮同样起算', async outcome => {
    const { hub, child } = await setup(1);
    await hub.turn(child.id, outcome);
    await advance(61 * MINUTE);
    expect(exists(hub, child.id)).toBe(false);
  });

  it('子会话重排到期时只保留一个定时器，删除会话时撤掉它', async () => {
    const { hub, child } = await setup(1);
    await advance(1000);
    const timers = vi.getTimerCount();
    for (let i = 0; i < 2; i++) {
      await hub.turn(child.id);
      await advance(1000);
      expect(vi.getTimerCount()).toBe(timers + 1);
    }
    await hub.sm.deleteSession(child.id);
    await advance(1000);
    expect(vi.getTimerCount()).toBe(timers);
  });

  it('传话让它在下一轮结束时重新计时', async () => {
    const { hub, child, send } = await setup(1);
    await hub.turn(child.id, 'replied');
    await advance(50 * MINUTE);
    await send();
    await hub.deliveryTurn('replied');
    await advance(30 * MINUTE);
    expect(exists(hub, child.id)).toBe(true);
    await advance(31 * MINUTE);
    expect(exists(hub, child.id)).toBe(false);
  });

  it('0：交回结果即销毁，删除在定时器里做，回合收尾时子会话还在', async () => {
    const { hub, child } = await setup(0);
    await hub.turn(child.id, 'replied');
    expect(exists(hub, child.id)).toBe(true);
    await advance(0);
    expect(exists(hub, child.id)).toBe(false);
  });

  it('传话排在在跑的一轮之后：那一轮结束、传话还没落定时不删；传话那一轮结束后照常销毁', async () => {
    const { hub, child, send } = await setup(0);
    await hub.turn(child.id, 'replied', { during: () => send() });
    await advance(HOUR);
    expect(exists(hub, child.id)).toBe(true);
    await hub.deliveryTurn('replied');
    await advance(0);
    expect(exists(hub, child.id)).toBe(false);
  });

  it('传话在网关相位被挡下（没开轮就落定）：到期照常销毁', async () => {
    const { hub, child, send } = await setup(0);
    await hub.turn(child.id, 'replied');
    await send();
    await advance(HOUR);
    expect(exists(hub, child.id), '传话还没落定').toBe(true);
    await hub.dropDelivery();
    await advance(0);
    expect(exists(hub, child.id)).toBe(false);
  });

  it('归档的子会话跑一轮时不在中途被删：到点时一轮在飞，收尾后重新计时', async () => {
    const { hub, child } = await setup(1);
    await hub.turn(child.id, 'replied');
    await hub.sm.updateSession(child.id, { status: 'archived' });
    await advance(30 * MINUTE);
    const gate = deferred();
    const running = hub.turn(child.id, 'replied', { during: () => gate.promise });
    await advance(31 * MINUTE);
    expect(exists(hub, child.id)).toBe(true);
    await advance(9 * MINUTE);
    gate.resolve();
    await running;
    await advance(59 * MINUTE);
    expect(exists(hub, child.id)).toBe(true);
    await advance(2 * MINUTE);
    expect(exists(hub, child.id)).toBe(false);
  });

  it('有在跑的后台任务时不删；结束通知那一轮收尾后重新计时', async () => {
    const tasks: BackgroundTask[] = [];
    const { hub, child } = await setup(1, [backgroundPlugin(tasks)]);
    await hub.turn(child.id, 'replied', {
      reply: '<已在后台跑>',
      during: async () => void tasks.push(runningTask(child.id)),
    });
    await advance(2 * HOUR);
    expect(exists(hub, child.id)).toBe(true);
    tasks[0] = { ...tasks[0], status: 'completed' };
    await hub.turn(child.id, 'replied', { message: { source: 'bg:bg_1' } });
    await advance(59 * MINUTE);
    expect(exists(hub, child.id)).toBe(true);
    await advance(2 * MINUTE);
    expect(exists(hub, child.id)).toBe(false);
  });

  it.each<BackgroundTaskStatus>([
    'stopped',
    'interrupted',
  ])('后台任务结束为 %s（不发结束通知）：结束时按最近一轮重判到期', async status => {
    const tasks: BackgroundTask[] = [];
    const { hub, child } = await setup(1, [backgroundPlugin(tasks)]);
    await hub.turn(child.id, 'replied', { during: async () => void tasks.push(runningTask(child.id)) });
    await advance(2 * HOUR);
    expect(exists(hub, child.id)).toBe(true);
    tasks[0] = { ...tasks[0], status };
    await hub.host.events.use.emit('background:changed', { task: tasks[0] });
    await advance(0);
    expect(exists(hub, child.id)).toBe(false);
  });

  it('从没跑过一轮的子会话不计时', async () => {
    const { hub, child } = await setup(0);
    await hub.app.plugins.reload(subagent.name);
    await advance(48 * HOUR);
    expect(exists(hub, child.id)).toBe(true);
  });

  it('时长很大时不立即销毁：定时器到 24 小时重判、再排', async () => {
    const { hub, child } = await setup(100_000);
    await hub.turn(child.id, 'replied');
    // 先让会话管理落盘之类的短定时器执行完毕，下一个定时器就是到期判定
    await advance(1000);
    for (const wait of [24 * HOUR - 1000, 24 * HOUR]) {
      const before = Date.now();
      await vi.advanceTimersToNextTimerAsync();
      expect(Date.now() - before).toBe(wait);
      expect(exists(hub, child.id)).toBe(true);
    }
  });

  it('插件重载之后按会话记录上的 lastTurn.endedAt 重排：各按自己的起点到期', async () => {
    const { hub, parent, child } = await setup(1);
    const later = await hub.sm.createChildSession(parent.id, { name: '<后一个>' });
    await hub.turn(child.id, 'replied');
    await advance(50 * MINUTE);
    await hub.turn(later.id, 'replied');
    await hub.app.plugins.reload(subagent.name);
    await advance(11 * MINUTE);
    expect([exists(hub, child.id), exists(hub, later.id)]).toEqual([false, true]);
    await advance(50 * MINUTE);
    expect(exists(hub, later.id)).toBe(false);
  });

  it('插件停着的时段里到期的：重新启用时补删', async () => {
    const { hub, child } = await setup(1);
    await hub.turn(child.id, 'replied');
    await hub.app.plugins.disable(subagent.name);
    await advance(2 * HOUR);
    expect(exists(hub, child.id)).toBe(true);
    await hub.app.plugins.enable(subagent.name);
    await advance(0);
    expect(exists(hub, child.id)).toBe(false);
  });
});

describe('送达的作废', () => {
  it('送达开的那一轮里起的异步工作，在送达落定之后开的一轮不算它开的：等的一方拿到的是送达那一轮的回复，后一轮的结果交给父会话', async () => {
    const { hub, parent, child, send } = await setup(24);
    vi.useRealTimers();
    const later = deferred();
    let notice: Promise<boolean> | undefined;
    const waiting = send({ wait: true });
    await hub.deliveryTurn('replied', {
      reply: '<传话那一轮的回复>',
      // 那一轮里排下的工作（如转后台的工具）继承它的异步上下文，送达落定之后才开一轮（结束通知）
      during: async () => {
        notice = later.promise.then(() =>
          hub.turn(child.id, 'replied', { reply: '<后一轮的回复>', message: { source: 'bg:1' } }),
        );
      },
    });
    expect(await waiting).toEqual({ to: child.id, outcome: 'replied', reply: '<传话那一轮的回复>' });
    later.resolve();
    await notice;
    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    expect(hub.notices[0]).toMatchObject({ sessionId: parent.id, source: 'subagent:result' });
    expect(hub.notices[0].content).toContain('<后一轮的回复>');
  });

  it('网关单独重载时子代理插件不重启：在飞的回合与没落定的送达只记在这一次激活里', async () => {
    const { hub } = await setup(24);
    vi.useRealTimers();
    const tool = hub.registered.get('session_send');
    expect(await hub.app.plugins.reload('zz-gateway')).toBe(true);
    await pluginsSettled(hub.app);
    expect(hub.app.plugins.getPlugin(subagent.name)?.state).toBe('active');
    expect(hub.registered.get('session_send'), '工具重新登记过：子代理插件随网关重启了').toBe(tool);
  });
});

describe('停用时的到期销毁', () => {
  it('到期销毁删子会话途中停用：停用等它做完才落定', async () => {
    const { hub, child } = await setup(0);
    vi.useRealTimers();
    const order: string[] = [];
    const gate = deferred();
    let reached = false;
    const provider = hub.app.bind({ services }).services.use.get(sessionManager) as SessionManagerService;
    const remove = provider.deleteSession.bind(provider);
    const spy = vi.spyOn(provider, 'deleteSession').mockImplementation(async (...args) => {
      order.push('写入开始');
      reached = true;
      await gate.promise;
      const result = await remove(...args);
      order.push('写完');
      return result;
    });
    await hub.turn(child.id, 'replied');
    await vi.waitFor(() => expect(reached).toBe(true));
    const disabled = accepted(hub.app.plugins.disable(subagent.name)).then(() => void order.push('停用落定'));
    await new Promise(resolve => setTimeout(resolve, 20));
    gate.resolve();
    await disabled;
    spy.mockRestore();
    expect(order).toEqual(['写入开始', '写完', '停用落定']);
  });

  it('停用开始之后才到点的不删：判忙的回合钩子已撤回，看不见之后跑起的一轮', async () => {
    const { hub, child } = await setup(1);
    await hub.turn(child.id, 'replied');
    await advance(59 * MINUTE);
    const disabled = hub.app.plugins.disable(subagent.name);
    // 开始关（登记的工具随之撤回）之后、定时器撤掉之前到点
    while (hub.registered.has('session_list')) await Promise.resolve();
    vi.advanceTimersByTime(2 * MINUTE);
    await disabled;
    expect(exists(hub, child.id)).toBe(true);
  });
});
