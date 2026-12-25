import { afterEach, expect, it, vi } from 'vitest';
import type { ReachService } from '../../packages/api-reach/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import { passingReach } from '../fixtures/reach.js';
import { type SubagentHubOptions, startSubagentHub } from '../fixtures/subagent.js';
import { editConfig } from '../helpers/edit-config.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 子代理的几项上限（层数、并发、传话链、等待时长、运行历史的条数）改了当场生效，不重载插件：在跑的子代理与工作流照常，等着的
// 接着等，之后的调用按新的。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
const OWNER = { platform: 'onebot', userId: '99999' };
const CTX = { sessionId: ROOM, ...OWNER, people: [OWNER], inbound: {}, turnId: 'tp' };

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 起子代理插件，配置段已补齐默认值；edit 改几项配置，断言没有重载 */
async function setup(opts: SubagentHubOptions = {}) {
  const hub = await startSubagentHub({ rooms: { [ROOM]: '群' }, reach: passingReach as ReachService, ...opts });
  apps.push(hub.app);
  await editConfig(hub.app, subagent.name, {});
  const call = (name: string, args: Record<string, unknown>, ctx: Record<string, unknown> = {}) =>
    hub.call(name, args, { ...CTX, ...ctx });
  const create = async (sessionId = ROOM) => call('subagent_create', { task: '<任务>' }, { sessionId });
  const edit = async (patch: Record<string, unknown>) =>
    expect(await editConfig(hub.app, subagent.name, patch), '重载了').toBe(false);
  return { hub, call, create, edit };
}

/** 工作流 zz-flow：手动触发，节点照写 */
const flow = (...nodes: string[]) => ['id: zz-flow', 'trigger:', '  type: manual', 'nodes:', ...nodes].join('\n');
const agentNode = (id: string) => [`  - id: ${id}`, '    type: agent', '    instruction: <指令>'].join('\n');
const WAIT = ['  - id: w', '    type: wait', '    seconds: 0'].join('\n');

it('层数、并发与传话链的上限：下一次派发与传话按新的，在跑的子代理照常交回', async () => {
  const { hub, call, create, edit } = await setup();
  const { id } = await create();
  await edit({ maxConcurrent: 1 });
  expect((await create()).error).toBe('同时在跑的子代理已有 1 个，等前面的交回再派');
  await edit({ maxConcurrent: 0, maxDepth: 1 });
  expect((await create(id)).error).toBe('子代理最多 1 层，这里不能再派：请直接完成当前任务');
  await edit({ maxHops: 1 });
  const passed = { inbound: { fromTurn: OWNER } };
  expect((await call('subagent_create', { task: '<任务>' }, passed)).error).toBe('传话链已有 1 层，停下等人来');
  expect((await call('session_send', { to: id, message: '<话>' }, passed)).error).toBe('传话链已有 1 层，停下等人来');

  await hub.deliveryTurn('replied', { reply: '<结果>' });
  await vi.waitFor(() => expect(hub.notices).toHaveLength(1));
  expect(hub.notices[0].content).toContain('<结果>');
});

it('等待的上限：等着的接着等，之后的调用按新的；工具说明不写数值', async () => {
  const { hub, call, create, edit } = await setup();
  const { id } = await create();
  const wait = (args = {}) => call('subagent_wait', { ids: [id], ...args });
  const waiting = wait();
  await edit({ maxWaitMs: 20 });
  expect(await within(wait({ timeout_seconds: 60 }), 2000)).toMatchObject({ timedOut: true });
  expect(await within(call('session_send', { to: id, message: '<话>', wait: true }), 2000)).toMatchObject({
    timedOut: true,
  });
  // 0 取默认的五分钟
  await edit({ maxWaitMs: 0 });
  const longest = wait();
  await hub.deliveryTurn('replied', { reply: '<一>' });
  await hub.deliveryTurn('replied', { reply: '<二>' });
  expect(await waiting).toMatchObject({ timedOut: false, subagents: [{ id, status: 'completed' }] });
  expect(await longest).toMatchObject({ timedOut: false });

  const { properties } = hub.registered.get('subagent_wait')?.definition.function.parameters as {
    properties: Record<string, { description: string }>;
  };
  expect(properties.timeout_seconds.description).toBe('最多等多少秒，不填取插件配置的上限，填了取二者较小者；0 即不等');
});

it('并发上限改了时排着等名额的工作流节点：调大当场接上来，调小接着等、不算失败', async () => {
  const { hub, call, edit } = await setup({ config: { maxConcurrent: 2 } });
  await call('workflow_define', { yaml: flow(...['a', 'b', 'c', 'd'].map(agentNode)) });
  const running = call('workflow_run', { id: 'zz-flow' });
  await vi.waitFor(() => expect(hub.delivered).toHaveLength(2));
  await edit({ maxConcurrent: 3 });
  await vi.waitFor(() => expect(hub.delivered).toHaveLength(3));

  await edit({ maxConcurrent: 1 });
  await hub.deliveryTurn('replied');
  await hub.deliveryTurn('replied');
  expect(hub.delivered, '还有一个在跑，占着唯一的名额').toHaveLength(3);
  await hub.deliveryTurn('replied');
  await hub.deliveryTurn('replied');
  expect(await running).toMatchObject({ status: 'success' });
});

it('运行历史的条数：在跑的运行不受打扰，下一次写历史时按新的裁', async () => {
  const { hub, call, edit } = await setup();
  await call('workflow_define', { yaml: flow(WAIT) });
  for (let i = 0; i < 12; i++) await call('workflow_run', { id: 'zz-flow' });
  await call('workflow_define', { yaml: flow(agentNode('a')).replace('zz-flow', 'zz-agent') });
  const running = call('workflow_run', { id: 'zz-agent' });
  await vi.waitFor(() => expect(hub.delivered).toHaveLength(1));
  const history = async () => (await call('workflow_get_runs', { limit: 50 })).runs;
  expect(await history()).toHaveLength(13);

  // 最小 10：写得更小的按 10 算
  await edit({ maxRuns: 3 });
  await hub.deliveryTurn('replied');
  expect(await running).toMatchObject({ status: 'success' });
  expect(await history()).toHaveLength(10);
  // 0 取默认的 200
  await edit({ maxRuns: 0 });
  await call('workflow_run', { id: 'zz-flow' });
  expect(await history()).toHaveLength(11);
});
