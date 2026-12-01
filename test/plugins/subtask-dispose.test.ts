import { afterEach, describe, expect, it, vi } from 'vitest';
import { type SessionManagerService, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type App, services } from '../../packages/core/src/index.js';
import subtask from '../../packages/plugin-subtask/src/index.js';
import { startSubtaskHub } from '../fixtures/subtask.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 子任务停用时，开始关之后不再做到期销毁：判子会话忙不忙靠本插件的回合钩子，开始关时已撤，这之后跑起的一轮它看不见。还没到点
// 的定时器清掉；已经在往下走、还没过忙不忙判断的就此停下，写回报期间开始关的回报留着、子会话不删，重新启用之后到期时照常销毁；
// 已过判断、正在删子会话的做完，停用等它做完才落定。卡住的写入各有一道闸，用例放行；order 记下写入开始、写完与停用落定的先后。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
/** 用例里卡着写入的闸：断言没过时也先放开，停机才等得到到期销毁落定 */
const gates: Array<() => void> = [];
afterEach(async () => {
  for (const release of gates.splice(0)) release();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

async function world() {
  const hub = await startSubtaskHub({ config: { idleDeleteHours: 0 } });
  apps.push(hub.app);
  const parent = await hub.sm.createSession({ name: '<父会话>' });
  const child = await hub.sm.createChildSession(parent.id, { name: '<子任务>', inputContext: '<任务>' });
  const provider = hub.app.bind({ services }).services.use.get(sessionManager) as SessionManagerService;
  return { hub, parent, child, provider };
}

describe('子任务停用时的到期销毁', () => {
  it('到期销毁删子会话途中停用：停用等它做完才落定，之后不再有写入', async () => {
    const { hub, child, provider } = await world();
    const order: string[] = [];
    const gate = deferred<void>();
    gates.push(() => gate.resolve());
    let reached = false;
    const remove = provider.deleteSession.bind(provider);
    vi.spyOn(provider, 'deleteSession').mockImplementation(async (...args) => {
      order.push('写入开始');
      reached = true;
      await gate.promise;
      const result = await remove(...args);
      order.push('写完');
      return result;
    });
    await hub.turn(child.id, 'replied');
    await vi.waitFor(() => expect(reached).toBe(true));
    const disabled = hub.app.plugins.disable(subtask.name).then(() => {
      order.push('停用落定');
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    gate.resolve();
    await disabled;
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(order).toEqual(['写入开始', '写完', '停用落定']);
  });

  it('写回报途中开始关，回合钩子已撤，这时到了点的子会话跑起一轮：不删子会话，回报留着、不告警；重新启用之后照常到期销毁', async () => {
    const { hub, parent, child, provider } = await world();
    const reports = () =>
      (
        (hub.sm.getSession(parent.id)?.metadata?.subtask as { reports?: Array<{ id: string }> } | undefined)?.reports ??
        []
      ).map(report => report.id);
    // 到期销毁头一次写父会话记录（写回报）卡在闸上
    const gate = deferred<void>();
    gates.push(() => gate.resolve());
    let reached = false;
    const update = provider.updateSession.bind(provider);
    vi.spyOn(provider, 'updateSession').mockImplementation(async (...args) => {
      if (!reached && args[0] === parent.id) {
        reached = true;
        await gate.promise;
      }
      return update(...args);
    });
    await hub.turn(child.id, 'replied');
    await vi.waitFor(() => expect(reached).toBe(true));

    const disabled = hub.app.plugins.disable(subtask.name);
    // 工具登记撤回即已开始关：回合钩子与它在同一刻撤回
    await vi.waitFor(() => expect(hub.registered.has('create_subtask')).toBe(false));
    const busy = deferred<void>();
    gates.push(() => busy.resolve());
    const running = hub.turn(child.id, 'replied', { during: () => busy.promise });
    gate.resolve();
    await disabled;

    expect(hub.warns.filter(line => line.includes('子任务到期销毁失败'))).toEqual([]);
    expect(reports()).toEqual([child.id]);
    expect(hub.sm.getSession(child.id)).toBeDefined();
    busy.resolve();
    expect(await running).toBe(true);
    expect(hub.sm.getSession(child.id)).toBeDefined();

    // 重新起来以后按会话记录上的结束时间再到期：同一个子会话的回报换成这一份，子会话删掉
    await hub.app.plugins.enable(subtask.name);
    await vi.waitFor(() => expect(hub.sm.getSession(child.id)).toBeUndefined());
    expect(reports()).toEqual([child.id]);
  });
});
