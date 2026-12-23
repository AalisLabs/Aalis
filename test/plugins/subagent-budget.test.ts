import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../packages/core/src/index.js';
import { type SubagentHubOptions, startSubagentHub } from '../fixtures/subagent.js';

// ════════════════════════════════════════════════════════════
// 预算：一个 1 层子代理连同它下面各级是一个单位，单位里各会话的 token（子代理插件按 llm:usage 累计的输入加输出）合计达到 maxTokens
// 时，停下单位里在跑的回合与排着的输入，在 1 层子代理的记录上标用完；之后发进这个单位的传话、在它下面派子代理回错误，结果通知
// 写用完预算；单位里带来源的输入（送达、各种通知、接着做被打断的一轮）不开轮，人直接说的话照常开轮。别的单位不受影响；0 为不限。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
const IN_TURN = { sessionId: ROOM, platform: 'onebot', userId: '30001', inbound: {}, turnId: 'tp' };

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(opts: SubagentHubOptions = {}) {
  const hub = await startSubagentHub({ rooms: { [ROOM]: '群' }, ...opts });
  apps.push(hub.app);
  const create = async () => (await hub.call('subagent_create', { task: '<任务>' }, IN_TURN)).id as string;
  return { hub, create };
}

describe('token 预算', () => {
  it('单位里合计达到上限：停下在跑的，标在 1 层子代理上，之后传话与派子代理回错误，通知写用完预算', async () => {
    const { hub, create } = await setup({ config: { maxTokens: 100 } });
    const unit = await create();
    const other = await create();
    const grandchild = await hub.sm.createChildSession(unit, { name: '<孙代理>' });

    await hub.usage(unit, 30, 20);
    expect(hub.aborted).toEqual([]);
    await hub.usage(grandchild.id, 40, 10);
    await vi.waitFor(() =>
      expect(hub.sm.getSession(unit)?.metadata?.subagent).toEqual({ type: 'general', exhausted: true }),
    );
    expect(hub.aborted).toEqual([{ sessionId: unit, options: { queued: true, reason: '子代理用完 token 预算' } }]);

    for (const to of [unit, grandchild.id]) {
      expect((await hub.call('session_send', { to, message: '<话>' }, IN_TURN)).error, to).toContain(
        '用完了 token 预算',
      );
    }
    const below = await hub.call('subagent_create', { task: '<任务>' }, { ...IN_TURN, sessionId: unit });
    expect(below.error).toBe('这个子代理用完了 token 预算，不能再派');
    expect(await hub.call('session_send', { to: other, message: '<话>' }, IN_TURN)).toEqual({ sent: true, to: other });

    await hub.deliveryTurn('aborted');
    await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
    expect(hub.notices[0].content.split('\n')[0]).toBe(`general-1(${unit})用完预算，已停下。`);
  });

  it('父会话自己的 token 不算进子代理的单位', async () => {
    const { hub, create } = await setup({ config: { maxTokens: 100 } });
    const unit = await create();
    await hub.usage(ROOM, 500, 500);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(hub.aborted).toEqual([]);
    expect(hub.sm.getSession(unit)?.metadata?.subagent).toEqual({ type: 'general' });
  });

  it('0 为不限', async () => {
    const { hub, create } = await setup({ config: { maxTokens: 0 } });
    const unit = await create();
    await hub.usage(unit, 1e9, 1e9);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(hub.aborted).toEqual([]);
    expect((await hub.call('session_send', { to: unit, message: '<话>' }, IN_TURN)).sent).toBe(true);
  });

  it('标记在记录上：插件重载之后仍不收消息', async () => {
    const { hub, create } = await setup({ config: { maxTokens: 10 } });
    const unit = await create();
    await hub.usage(unit, 10);
    await vi.waitFor(() => expect(hub.sm.getSession(unit)?.metadata?.subagent).toMatchObject({ exhausted: true }));
    await hub.app.plugins.reload('@aalis/plugin-subagent');
    expect((await hub.call('session_send', { to: unit, message: '<话>' }, IN_TURN)).error).toContain(
      '用完了 token 预算',
    );
  });
});

describe('用完之后谁能开轮', () => {
  /** 派一个子代理、跑完它的任务，再用完它的预算 */
  async function spent() {
    const { hub, create } = await setup({ config: { maxTokens: 10 } });
    const unit = await create();
    await hub.deliveryTurn();
    await hub.usage(unit, 10);
    await vi.waitFor(() => expect(hub.sm.getSession(unit)?.metadata?.subagent).toMatchObject({ exhausted: true }));
    return { hub, unit };
  }

  it('owner 在子代理会话里直接说的话照常开轮', async () => {
    const { hub, unit } = await spent();
    expect(await hub.turn(unit, 'replied', { message: { content: '<owner 直接说的话>', userId: 'owner' } })).toBe(true);
  });

  it('工具调用到上限后的「继续」（turn/continue，与打字同一条路、不带来源）照常开轮', async () => {
    const { hub, unit } = await spent();
    expect(await hub.turn(unit, 'replied', { message: { content: '<继续>', userId: 'owner' } })).toBe(true);
  });

  it('建子代理时的任务送达还没开轮就用完了：之后开不了轮', async () => {
    const { hub, create } = await setup({ config: { maxTokens: 10 } });
    const unit = await create();
    await hub.usage(unit, 10);
    await vi.waitFor(() => expect(hub.sm.getSession(unit)?.metadata?.subagent).toMatchObject({ exhausted: true }));
    expect(await hub.deliveryTurn()).toBe(false);
  });

  it('孙代理被预算停下，交给空闲的 1 层子代理的结果通知不开轮', async () => {
    const { hub, create } = await setup({ config: { maxTokens: 10 } });
    const unit = await create();
    let grandchild = '';
    await hub.deliveryTurn('replied', {
      during: async turnId => {
        const ctx = { sessionId: unit, platform: 'onebot', userId: '30001', inbound: {}, turnId };
        grandchild = (await hub.call('subagent_create', { task: '<孙任务>' }, ctx)).id;
      },
    });
    await hub.deliveryTurn('aborted', { during: () => hub.usage(grandchild, 10) });
    await vi.waitFor(() => expect(hub.notices.filter(notice => notice.sessionId === unit)).toHaveLength(1));
    const [notice] = hub.notices.filter(each => each.sessionId === unit);
    expect(notice.content.split('\n')[0]).toBe(`general-1(${grandchild})用完预算，已停下。`);
    expect(await hub.turn(unit, 'replied', { message: notice })).toBe(false);
  });
});

it('销毁子代理时释放预算耗尽集合里的会话 id', async () => {
  const { hub, create } = await setup({ config: { maxTokens: 1 } });
  const id = await create();
  await hub.deliveryTurn();
  // 只观察记账期间收下该 id 的集合，排除删除时会话管理自己登记的退役记录。
  const sets: Set<unknown>[] = [];
  const add = Set.prototype.add;
  const observe = vi.spyOn(Set.prototype, 'add').mockImplementation(function (this: Set<unknown>, value) {
    if (value === id) sets.push(this);
    return add.call(this, value);
  });
  try {
    await hub.usage(id, 1);
    await hub.tick();
  } finally {
    observe.mockRestore();
  }
  expect(hub.sm.getSession(id)?.metadata?.subagent).toMatchObject({ exhausted: true });
  expect(sets.some(set => set.has(id))).toBe(true);
  await hub.sm.deleteSession(id);
  expect(sets.some(set => set.has(id))).toBe(false);
});
