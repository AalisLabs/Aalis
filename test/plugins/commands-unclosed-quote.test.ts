import { afterEach, describe, expect, it, vi } from 'vitest';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 聊天里敲的一行指令有没闭合的引号，经真实的网关、指令与权限插件：命中了指令的回一句报错，不问确认、不执行、不往下走；
// 没命中任何指令的照旧当普通消息往下走。双引号在两种系统的分词规则下都开段。
// ════════════════════════════════════════════════════════════

const MEMBER = { platform: 'onebot', userId: '30001' };
const DM = `onebot:10000:private:${MEMBER.userId}`;
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** platform：指令插件激活时主机的系统（分词照它的规则），不给即这台机器的 */
async function setup(platform: NodeJS.Platform = process.platform) {
  const { app } = hostedApp({});
  apps.push(app);
  await registerHubs(app);
  // 权限插件必需存储
  app.bind({ provide }).provide.use(storage, memoryStorage().service as never);
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(gatewayPlugin);
  const actual = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...actual, value: platform });
  try {
    await app.plugins.register(commandsPlugin);
    await pluginsSettled(app);
  } finally {
    Object.defineProperty(process, 'platform', actual ?? {});
  }
  await app.plugins.register(authorityPlugin);
  await pluginsSettled(app);
  const host = app.bind({ events, hooks, commands });
  const ran: string[] = [];
  // 要确认的指令：走到执行守卫就会先问一句
  host.commands.use
    .command('probe [words:text]', '探针', { policy: { level: 0, confirm: true } })
    .action(async (_argv, words) => {
      ran.push(String(words));
      return 'ok';
    });
  // 不要确认的指令：命中了就执行
  host.commands.use
    .command('plain [words:text]', '直接执行的探针', { policy: { level: 0, confirm: false } })
    .action(async (_argv, words) => {
      ran.push(String(words));
      return 'ok';
    });
  const sent: string[] = [];
  host.events.use.on('outbound:message', message => {
    sent.push(message.content);
  });
  const passed: string[] = [];
  host.hooks.use.middleware('inbound:dispatch', async data => {
    passed.push(data.message.content ?? '');
  });
  const say = (message: Record<string, unknown>) =>
    host.events.use.emit('inbound:message', { sessionId: DM, ...MEMBER, sessionType: 'private', ...message } as never);
  /** 等别的回话、往下走的时间：之后再断言「没有」 */
  const settle = () => new Promise(resolve => setTimeout(resolve, 200));
  return { say, sent, passed, ran, settle };
}

describe('一行指令里没闭合的引号', () => {
  it('命中了要确认的指令：只回一句报错，不问确认、不执行、不往下走', async () => {
    const s = await setup();
    await s.say({ content: '/probe "a b' });
    await vi.waitFor(() => expect(s.sent).toHaveLength(1));
    await s.settle();
    expect(s.sent).toEqual([
      '双引号没有闭合，这一行没有执行。紧挨在引号前面的反斜杠会让它不算收尾：那里的反斜杠写两个。',
    ]);
    expect(s.ran).toEqual([]);
    expect(s.passed).toEqual([]);
  });

  it('主机是 Windows 时照它的规则读：单引号是普通字符、反斜杠原样，带撇号与盘符路径的一行照常执行', async () => {
    const s = await setup('win32');
    await s.say({ content: String.raw`/plain it's C:\proj\x` });
    await vi.waitFor(() => expect(s.sent).toEqual(['ok']));
    expect(s.ran).toEqual([String.raw`it's C:\proj\x`]);
  });

  it('主机是 macOS、Linux 时单独的一个撇号：回的那一句说它是撇号时怎么写', async () => {
    const s = await setup('linux');
    await s.say({ content: "/probe don't" });
    await vi.waitFor(() => expect(s.sent).toHaveLength(1));
    expect(s.sent).toEqual(['单引号没有闭合，这一行没有执行。它是撇号的话，把那一段用双引号括起来。']);
    expect(s.ran).toEqual([]);
  });

  it('闭合的照常走到确认', async () => {
    const s = await setup();
    await s.say({ content: '/probe "a b"' });
    await vi.waitFor(() => expect(s.sent).toHaveLength(1));
    expect(s.sent[0]).toContain('确认执行');
  });

  it('没命中任何指令：照旧当普通消息往下走，指令系统不回话', async () => {
    const s = await setup();
    await s.say({ content: '/nosuch "a b' });
    await vi.waitFor(() => expect(s.passed).toEqual(['/nosuch "a b']));
    await s.settle();
    expect(s.sent).toEqual([]);
  });

  it('不是人亲手发的、声明了 owner 批准的注入：引号闭合的照常执行，没闭合的同样不执行、不往下走，也不回话', async () => {
    const s = await setup();
    const injected = { source: 'cron', ownerApproved: true, people: [MEMBER] };
    await s.say({ content: '/plain "a b"', ...injected });
    await vi.waitFor(() => expect(s.ran).toEqual(['a b']));
    await s.say({ content: '/plain "a b', ...injected });
    await s.settle();
    expect(s.ran).toEqual(['a b']);
    expect(s.passed).toEqual([]);
    expect(s.sent).toEqual([]);
  });
});
