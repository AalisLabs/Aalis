import { afterEach, describe, expect, it, vi } from 'vitest';
import { doctor } from '../../packages/api-doctor/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { definePlugin, defineService, type Logger, provide } from '../../packages/core/src/index.js';
import cliPlugin from '../../packages/plugin-cli/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import doctorPlugin from '../../packages/plugin-doctor/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { fakeTty } from '../helpers/tty.js';

// ════════════════════════════════════════════════════════════
// 有插件无法启动时聊天页在欢迎行下面指路：数目与 /doctor 的「失败」「未就绪」两项之和一致（缺服务按 api-doctor 的共享判据，只在
// 等别的插件启动的不算），有 doctor 指令时指向它，没有时指向日志页。这一行画的时候按此刻的插件状态现算，插件状态变了就重画。
// 启动真 TUI（假 TTY，收集 stdout 帧），插件状态与指令都是真的
// ════════════════════════════════════════════════════════════

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const FRAME_SPLIT = '\x1b[?25l\x1b[H';
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g');
const settle = () => new Promise<void>(r => setImmediate(() => setImmediate(r)));

const broken = definePlugin({
  name: 'zz-broken',
  apply() {
    throw new Error('缺少配置项 apiKey');
  },
});
/** 没人提供的服务 */
const missing = defineService<object>('zz-missing');
/** required 一个没人提供的服务：停在 pending */
const waiting = (name: string) => definePlugin({ name, uses: { missing }, apply() {} });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/**
 * withDoctor：装上指令服务与诊断插件（有 /doctor）；否则只装指令服务。extra 在它们之前登记。
 * cli：'last'（缺省）时终端界面最后登记；'first' 时在 extra 之后、指令服务之前登记；false 时不装，留给用例在启动之后自己装
 */
async function boot(
  extra: ReturnType<typeof definePlugin>[],
  { withDoctor, cli = 'last' }: { withDoctor: boolean; cli?: 'first' | 'last' | false },
) {
  const writes: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    writes.push(String(chunk));
    return true;
  });
  cleanups.push(fakeTty(30, 120).restore);
  const { app } = hostedApp({}, { logger: silent });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  const host = app.bind({ provide, doctor });
  // plugin-commands 把 gateway 声明为 required；这里只要指令表，给一份只满足「在场」的桩
  host.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} });
  for (const definition of extra) await app.plugin(definition, {});
  if (cli === 'first') await app.plugin(cliPlugin, { startupView: 'chat' });
  await app.plugin(commandsPlugin, {});
  if (withDoctor) await app.plugin(doctorPlugin, {});
  if (cli === 'last') await app.plugin(cliPlugin, { startupView: 'chat' });
  await pluginsSettled(app);
  if (cli && app.plugins.getPlugin(cliPlugin.name)?.state !== 'active') throw new Error('plugin-cli 未激活');
  await settle();
  const frame = () => {
    const all = writes.join('');
    return all.slice(all.lastIndexOf(FRAME_SPLIT)).replace(ANSI_RE, '');
  };
  return { app, host, frame };
}

/** /doctor 的「失败」「未就绪」两项逐行列出的实例数之和 */
async function unreadyInDoctor(host: Awaited<ReturnType<typeof boot>>['host']): Promise<number> {
  const report = await host.doctor.use.runChecks();
  const listed = (id: string) =>
    toSource(report.checks.find(check => check.id === id)?.detail)?.split('\n').length ?? 0;
  return listed('plugins.errored') + listed('plugins.pending');
}

describe('终端欢迎行下面的指路', () => {
  it('有失败与未就绪的插件：写出两者之和，与 /doctor 的「失败」「未就绪」两项之和一致，指向 /doctor', async () => {
    const { host, frame } = await boot([broken, waiting('zz-waiting-a'), waiting('zz-waiting-b')], {
      withDoctor: true,
    });
    await vi.waitFor(() => expect(frame()).toContain('有 3 个插件无法启动，输入 /doctor 查看原因与修法'));
    expect(frame()).toContain('欢迎使用 Aalis。按 Ctrl+G 查看快捷键。');
    expect(await unreadyInDoctor(host)).toBe(3);
  });

  it('插件都已启动：只有欢迎行', async () => {
    const { frame } = await boot([], { withDoctor: true });
    expect(frame()).toContain('欢迎使用 Aalis。');
    expect(frame()).not.toContain('无法启动');
  });

  it('界面已经接管之后才有插件激活失败：补一行指路', async () => {
    const gate = deferred();
    const late = definePlugin({
      name: 'zz-late',
      async apply() {
        await gate.promise;
        throw new Error('连不上上游');
      },
    });
    // 启动之后热装：终端界面与另一个插件一起登记，后一个还卡在 apply 里时界面已经接管
    const { app, frame } = await boot([], { withDoctor: true, cli: false });
    const activating = Promise.all([app.plugin(cliPlugin, { startupView: 'chat' }), app.plugin(late, {})]);
    await vi.waitFor(() => expect(frame()).toContain('欢迎使用 Aalis。'));
    expect(frame()).not.toContain('无法启动');
    gate.resolve();
    await activating;
    await vi.waitFor(() => expect(frame()).toContain('有 1 个插件无法启动，输入 /doctor 查看原因与修法'));
  });

  it('终端界面在指令服务与诊断插件之前登记（接管时还没有 /doctor）：都起来之后指向 /doctor', async () => {
    const { frame } = await boot([broken], { withDoctor: true, cli: 'first' });
    await vi.waitFor(() => expect(frame()).toContain('有 1 个插件无法启动，输入 /doctor 查看原因与修法'));
    expect(frame()).not.toContain('Ctrl+L 看日志');
  });

  it('插件状态通知来了多次：指路只有一行，数目跟着变', async () => {
    const { app, frame } = await boot([], { withDoctor: true });
    await app.plugin(broken, {});
    await vi.waitFor(() => expect(frame()).toContain('有 1 个插件无法启动'));
    await app.plugin(waiting('zz-waiting-a'), {});
    await vi.waitFor(() => expect(frame()).toContain('有 2 个插件无法启动'));
    expect(frame().match(/无法启动/g)).toHaveLength(1);
  });

  it('无法启动的插件后来起来了：指路随之消失', async () => {
    const { host, frame } = await boot([waiting('zz-waiting-a')], { withDoctor: true });
    await vi.waitFor(() => expect(frame()).toContain('有 1 个插件无法启动'));
    host.provide.use(missing, {});
    await vi.waitFor(() => expect(frame()).not.toContain('无法启动'));
    expect(frame()).toContain('欢迎使用 Aalis。');
  });

  it('没有 doctor 指令：改为指向日志页', async () => {
    const { frame } = await boot([broken], { withDoctor: false });
    await vi.waitFor(() => expect(frame()).toContain('有 1 个插件无法启动，按 Ctrl+L 看日志'));
    expect(frame()).not.toContain('/doctor');
  });
});
