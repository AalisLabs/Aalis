import { provide } from '@aalis/core';
import { describe, expect, it } from 'vitest';
import { type CommandPolicy, commands as commandsService } from '../../packages/api-commands/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import type { CommandRegistry, ExecutionInput } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';

// ════════════════════════════════════════════════════════════
// authority 执行守卫 —— 端到端（装上去之后真的拦不拦）
//
// `authorize()` 有密集单测，单测证明的是「裁决函数算得对」，不是「裁决函数真的被挂上去了」：
// 守卫闭包整个放行、本机控制台的 owner 快速通道被删，单测都看不出来。
//
// 所以这里不测 authorize 的数学，只测接线事实：
//   1. 门槛 2 的指令对匿名用户真的执行不到
//   2. owner 真的能执行
//   3. 门槛 0 的指令不受影响（守卫没有误伤）
//   4. skipConfirm 只在这一轮的人是 owner 时免确认
// ════════════════════════════════════════════════════════════

async function makeApp(doc: Record<string, unknown> = {}) {
  const { app } = hostedApp(doc);
  await registerHubs(app);
  // 宿主侧按根激活取绑定接口：探针指令的登记与真实插件走同一条门面
  const host = app.bind({ provide, commands: commandsService });
  // plugin-commands 把 gateway 声明为 required（指令结果经它出站）。本测直接调 run，
  // 不走出站管道，给一份只满足「在场」的桩即可让它过激活闸。
  host.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} });
  host.provide.use(storage, memoryStorage().service as never);
  await app.plugins.register(commandsPlugin, {});
  await app.plugins.register(authorityPlugin, {});
  // 守卫是 authority 激活时挂上去的：它若停在 pending，下面几条会一起退化成「无守卫」下的恒真
  for (const p of [commandsPlugin, authorityPlugin]) {
    const state = app.plugins.getPlugin(p.name)?.state;
    if (state !== 'active') throw new Error(`${p.name} 未激活（state=${state}）`);
  }
  return { app, commands: host.commands };
}

const ANON = { platform: 'onebot', userId: 'anon' };
const OWNER = { platform: 'webui', userId: 'console' };

const input = (over: Partial<ExecutionInput> = {}): ExecutionInput => ({
  args: [],
  raw: '/probe',
  sessionId: 's1',
  platform: 'onebot',
  userId: 'anon',
  people: [ANON],
  sessionType: 'private',
  ...over,
});

describe('authority 执行守卫真的挂在 commands 上', () => {
  /** 登记一条探针指令，回「跑没跑」 */
  function probe(commands: Awaited<ReturnType<typeof makeApp>>['commands'], policy: CommandPolicy) {
    const state = { ran: false };
    commands.use.command('probe', '探针', { policy }).action(async () => {
      state.ran = true;
      return 'ran';
    });
    return state;
  }

  it('门槛 2 的指令：匿名用户执行不到（守卫 fail-open 时此断言会失败）', async () => {
    const { app, commands } = await makeApp();
    const state = probe(commands, { level: 2, confirm: false });
    const out = toSource(await (commands.use as CommandRegistry).run('probe', input()));
    await app.stop();

    expect(state.ran, '门槛 2 的指令被匿名用户执行了 —— 守卫没生效').toBe(false);
    expect(out, '应返回拒绝文案而非 undefined').toBeTruthy();
  });

  it('门槛 2 的指令：owner（webui:console）可以执行', async () => {
    const { app, commands } = await makeApp();
    const state = probe(commands, { level: 2, confirm: false });
    await (commands.use as CommandRegistry).run(
      'probe',
      input({ platform: 'webui', userId: 'console', people: [OWNER] }),
    );
    await app.stop();

    expect(state.ran, 'owner 被守卫误拦 —— 权限系统把自己锁死了').toBe(true);
  });

  it('门槛 0 的指令：匿名用户照常执行（守卫不得误伤）', async () => {
    const { app, commands } = await makeApp();
    const state = probe(commands, { level: 0, confirm: false });
    const out = toSource(await (commands.use as CommandRegistry).run('probe', input()));
    await app.stop();

    expect(state.ran, '门槛 0 的指令被误拦').toBe(true);
    expect(out).toBe('ran');
  });

  it('要确认的指令：skipConfirm 只在这一轮的人都是 owner 的账号时免确认，别人或夹着别人的照样要问（注入的指令问不到即拒）', async () => {
    const { app, commands } = await makeApp();
    const state = probe(commands, { level: 0, confirm: true });
    await (commands.use as CommandRegistry).run('probe', input({ skipConfirm: true }));
    expect(state.ran, '非 owner 借 skipConfirm 绕过了确认').toBe(false);
    await (commands.use as CommandRegistry).run('probe', input({ skipConfirm: true, people: [OWNER, ANON] }));
    expect(state.ran, '名单里夹着别人时借 skipConfirm 绕过了确认').toBe(false);
    await (commands.use as CommandRegistry).run('probe', input({ skipConfirm: true, people: [OWNER] }));
    await app.stop();
    expect(state.ran).toBe(true);
  });

  it('配置里的 owners 写成单个对象：守卫照常判、不抛错，写坏的不算 owner', async () => {
    const { app, commands } = await makeApp({ owners: { platform: 'onebot', userId: 'boss' } });
    const open = probe(commands, { level: 0, confirm: false });
    expect(toSource(await (commands.use as CommandRegistry).run('probe', input()))).toBe('ran');
    expect(open.ran).toBe(true);
    const owner = { ran: false };
    commands.use.command('own', '探针', { policy: { level: 'owner', confirm: false } }).action(async () => {
      owner.ran = true;
      return 'ran';
    });
    const boss = { platform: 'onebot', userId: 'boss' };
    const refused = await (commands.use as CommandRegistry).run(
      'own',
      input({ raw: '/own', userId: 'boss', people: [boss] }),
    );
    expect(toSource(refused)).toContain('只限 owner');
    expect(owner.ran).toBe(false);
    await (commands.use as CommandRegistry).run(
      'own',
      input({ raw: '/own', platform: 'webui', userId: 'console', people: [OWNER] }),
    );
    await app.stop();
    expect(owner.ran).toBe(true);
  });
});
