import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import type {} from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { hostConfig } from '../../packages/api-host-config/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, definePlugin, provide } from '../../packages/core/src/index.js';
import { OneBotV11 } from '../../packages/plugin-adapter-onebot/src/v11.js';
import { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';

// ════════════════════════════════════════════════════════════
// 指令的确认是意图确认：人亲手输入的指令声明了要确认，就在同一会话里向发出者本人问一句，
// 只认这个人在这个会话里的下一条消息（带 source 的注入不认），超时取消；不走 owner 审批。
// 创建者是 owner 的定时任务触发的指令不问（skipConfirm），skipConfirm 只对这一轮的人是 owner 的生效，别人的无从确认即拒；
// owner 在覆盖里关掉确认不分人，谁亲手输入都不问。
// 群里 @ 她回的 y（QQ 客户端在开头插一个对她的 @，正文经 OneBot 适配器的解析函数造出）照样是确认，跟在后面的一样，夹在中间的与 @ 别人的不是。
// 真实的网关、指令与权限插件；结果与提示经出站消息看，放行到后续相位的消息在 dispatch 相位记下。
// ════════════════════════════════════════════════════════════

const MEMBER = { platform: 'onebot', userId: '30001' };
const OTHER = { platform: 'onebot', userId: '30002' };
const OWNER = { platform: 'webui', userId: 'console' };
const DM = `onebot:10000:private:${MEMBER.userId}`;
const GROUP = 'onebot:10000:group:20001';
const TIMEOUT_MS = 30_000;

const apps: App[] = [];
type Setup = Awaited<ReturnType<typeof setup>>;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

async function setup({ appConfig = {}, prefix = '/' }: { appConfig?: object; prefix?: string } = {}) {
  const { app } = hostedApp(appConfig);
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(gatewayPlugin);
  await app.plugins.register(commandsPlugin, { commandPrefix: prefix });
  app.bind({ provide }).provide.use(storage, memoryStorage().service as never);
  await app.plugins.register(authorityPlugin);
  for (const p of [gatewayPlugin, commandsPlugin, authorityPlugin]) {
    const state = app.plugins.getPlugin(p.name)?.state;
    if (state !== 'active') throw new Error(`${p.name} 未激活（state=${state}）`);
  }
  const host = app.bind({ events, hooks, commands, authority, hostConfig });
  let runs = 0;
  host.commands.use.command('probe', '探针', { policy: { level: 0, confirm: true } }).action(async () => {
    runs++;
    return 'ran';
  });
  /** 处理函数自己当面问发出者，记下并回问的结果；问不到的写明 */
  const answers: string[] = [];
  host.commands.use.command('ask', '探针', { policy: { level: 0, confirm: false } }).action(async ({ session }) => {
    const answer = session.confirm ? `答 ${await session.confirm('<问题>？')}` : '问不到';
    answers.push(answer);
    return answer;
  });
  const sent: OutgoingMessage[] = [];
  host.events.use.on('outbound:message', msg => {
    sent.push(msg);
  });
  /** 过了指令相位、往下走的消息（这里拦住，不交给 agent） */
  const passed: IncomingMessage[] = [];
  host.hooks.use.middleware('inbound:dispatch', async data => {
    passed.push(data.message);
  });
  const say = (msg: Partial<IncomingMessage> & { content: string }) =>
    host.events.use.emit('inbound:message', {
      sessionId: DM,
      ...MEMBER,
      sessionType: 'private',
      ...msg,
    } as IncomingMessage);
  const to = (sessionId: string) => sent.filter(m => m.sessionId === sessionId).map(m => m.content);
  const manager = () => host.authority.use as AuthorityManager;
  return { app, config: host.hostConfig.use, manager, host, say, sent, to, passed, runs: () => runs, answers };
}

/** 插件 name 登记指令 command（0 级、要确认，回 ran）；交出它的处理函数跑过几次，重载前后的登记共用一个计数 */
async function pluginCommand(s: Setup, name: string, command: string): Promise<() => number> {
  let runs = 0;
  await s.app.plugins.register(
    definePlugin({
      name,
      uses: { commands },
      apply({ commands }) {
        commands.use.command(command, '探针', { policy: { level: 0, confirm: true } }).action(async () => {
          runs++;
          return 'ran';
        });
      },
    }),
  );
  return () => runs;
}

const withdrawals: Array<[string, (app: App, name: string) => unknown]> = [
  ['停用', (app, name) => app.plugins.disable(name)],
  ['重载', (app, name) => app.plugins.reload(name)],
];

describe('人亲手输入的指令：向发出者本人确认意图', () => {
  it('本人在同一会话回 y：执行；提示发进这个会话，回复被吞掉不往下走', async () => {
    const s = await setup();
    await s.say({ content: '/probe' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    expect(s.to(DM)[0]).toContain('/probe');
    expect(s.runs(), '确认之前不得执行').toBe(0);
    await s.say({ content: ' Y ' });
    await vi.waitFor(() => expect(s.to(DM)).toEqual([expect.any(String), 'ran']));
    expect(s.runs()).toBe(1);
    expect(s.passed, '确认回复不得进入后续相位').toEqual([]);
  });

  it.each([
    'yes',
    '同意',
    '同意。',
    'Approve',
    '这一轮都同意',
    'approve turn',
  ])('本人回「%s」：同 y，执行（与审批卡同一套应答词）', async word => {
    const s = await setup();
    await s.say({ content: '/probe' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    await s.say({ content: word });
    await vi.waitFor(() => expect(s.to(DM)).toEqual([expect.any(String), 'ran']));
    expect(s.runs()).toBe(1);
    expect(s.passed).toEqual([]);
  });

  it.each(['同意吗', '不同意', 'y 吧'])('本人回「%s」：带了别的字，按取消算', async word => {
    const s = await setup();
    await s.say({ content: '/probe' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    await s.say({ content: word });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(2));
    expect(s.runs()).toBe(0);
  });

  it.each([
    ['/', '/probe'],
    ['!', '!probe'],
    ['', 'probe'],
  ])('前缀是「%s」：没确认与无从确认的拒绝语写敲得出的指令', async (prefix, typed) => {
    const s = await setup({ prefix });
    await s.say({ content: typed });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    await s.say({ content: '算了' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(2));
    expect(s.to(DM)[1]).toBe(`操作已取消：${typed} 没有得到发出者确认`);
    await s.say({ content: typed, userId: undefined });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(3));
    expect(s.to(DM)[2]).toBe(`操作已取消：${typed} 需要发出者本人确认，这条指令不是人亲手输入的，无从确认`);
  });

  it('子指令的拒绝语各级用空格隔开', async () => {
    const s = await setup();
    await s.say({ content: '/clear all', ...OWNER, sessionId: 'webui:s1' });
    await vi.waitFor(() => expect(s.to('webui:s1')).toHaveLength(1));
    await s.say({ content: '算了', ...OWNER, sessionId: 'webui:s1' });
    await vi.waitFor(() => expect(s.to('webui:s1')).toHaveLength(2));
    expect(s.to('webui:s1')[1]).toBe('操作已取消：/clear all 没有得到发出者确认');
  });

  it('本人回别的话：取消，不执行；这条回复同样被吞掉', async () => {
    const s = await setup();
    await s.say({ content: '/probe' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    await s.say({ content: '算了' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(2));
    expect(s.to(DM)[1]).toContain('没有得到发出者确认');
    expect(s.runs()).toBe(0);
    expect(s.passed).toEqual([]);
  });

  const notCounted: Array<[string, Partial<IncomingMessage>, boolean]> = [
    ['同一会话里别人回 y', { sessionId: GROUP, ...OTHER, sessionType: 'group' }, true],
    ['本人在另一个会话回 y', { sessionId: `onebot:10000:private:${OTHER.userId}` }, false],
    ['带 source 的注入（同一个人）回 y', { source: 'workflow:wf:n1' }, true],
  ];
  it.each(
    notCounted,
  )('%s：不算应答，照常往下走（同一会话里的排在等确认的这条指令之后）；本人之后仍能确认', async (_label, reply, sameSession) => {
    const s = await setup();
    const origin = reply.sessionId === GROUP ? { sessionId: GROUP, sessionType: 'group' as const } : {};
    await s.say({ content: '/probe', ...origin });
    const where = origin.sessionId ?? DM;
    await vi.waitFor(() => expect(s.to(where)).toHaveLength(1));
    await s.say({ content: 'y', ...reply });
    if (sameSession) {
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(s.passed, '这条指令处理完之前不往下交').toEqual([]);
    } else await vi.waitFor(() => expect(s.passed.map(m => m.content)).toEqual(['y']));
    expect(s.runs()).toBe(0);
    await s.say({ content: 'y', ...origin });
    await vi.waitFor(() => expect(s.runs()).toBe(1));
    await vi.waitFor(() => expect(s.passed.map(m => m.content)).toEqual(['y']));
  });

  it('超时不回：取消，不执行', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const s = await setup();
    await s.say({ content: '/probe' });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.to(DM)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(s.to(DM), '时限之内还在等').toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.to(DM)[1]).toContain('没有得到发出者确认');
    await s.say({ content: 'y' });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.runs(), '超时后的 y 不得补执行').toBe(0);
    expect(
      s.passed.map(m => m.content),
      '超时后的 y 是普通消息',
    ).toEqual(['y']);
  });

  it('指令插件重载：等待中的确认当即按取消结算，不留到时限；之后回的 y 是普通消息', async () => {
    const s = await setup();
    await s.say({ content: '/probe' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    await s.app.plugins.reload(commandsPlugin.name);
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(2));
    expect(s.to(DM)[1]).toContain('没有得到发出者确认');
    await s.say({ content: 'y' });
    await vi.waitFor(() => expect(s.passed.map(m => m.content)).toEqual(['y']));
    expect(s.runs()).toBe(0);
  });

  it.each([
    ['停用', (app: App) => app.plugins.disable(authorityPlugin.name)],
    ['重载', (app: App) => app.plugins.reload(authorityPlugin.name)],
  ])('等确认时权限插件%s：在等的确认作废、按没确认拒绝；之后回的 y 是普通消息，不执行', async (_label, act) => {
    const s = await setup();
    await s.say({ content: '/probe' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    await act(s.app);
    await s.say({ content: 'y' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(2));
    expect(s.to(DM)[1]).toContain('没有得到发出者确认');
    await vi.waitFor(() => expect(s.passed.map(m => m.content)).toEqual(['y']));
    expect(s.runs()).toBe(0);
  });

  it.each(
    withdrawals,
  )('等确认时登记这条指令的插件%s（指令撤回登记）：这一问当即作废、按没确认拒绝；之后回的 y 是普通消息，撤回的与重载后同名的新登记都不执行', async (_label, act) => {
    const s = await setup();
    const runs = await pluginCommand(s, 'zz-owner', 'xone');
    await s.say({ content: '/xone' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    await act(s.app, 'zz-owner');
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(2));
    expect(s.to(DM)[1]).toContain('没有得到发出者确认');
    await s.say({ content: 'y' });
    await vi.waitFor(() => expect(s.passed.map(m => m.content)).toEqual(['y']));
    expect(runs()).toBe(0);
  });

  it.each(
    withdrawals,
  )('守卫放行之后、调处理函数之前登记这条指令的插件%s：不调处理函数，回已中止', async (_label, act) => {
    const s = await setup();
    const runs = await pluginCommand(s, 'zz-owner', 'xone');
    s.host.commands.use.setExecutionGuard(async () => {
      await act(s.app, 'zz-owner');
      return { ok: true };
    });
    await s.say({ content: '/xone' });
    await vi.waitFor(() => expect(s.to(DM)).toEqual(['指令 /xone 已中止']));
    expect(runs()).toBe(0);
  });

  it.each([
    ['别的插件登记的别的指令', 'xtwo'],
    ['同名指令压在下面的那一层', 'xone'],
  ])('等确认时停用的插件登记的是%s：这一问照常等，回 y 执行', async (_label, other) => {
    const s = await setup();
    const runs = await pluginCommand(s, 'zz-a', 'xone');
    await pluginCommand(s, 'zz-b', other);
    await s.say({ content: '/xone' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    await s.app.plugins.disable('zz-b');
    await s.say({ content: 'y' });
    await vi.waitFor(() => expect(s.to(DM)).toEqual([expect.any(String), 'ran']));
    expect(runs()).toBe(1);
  });

  it.each([
    [
      '全局禁用了这条指令',
      '已被系统禁用：command:probe',
      (s: Setup) => s.config.set('deniedCapabilities', ['command:probe']),
    ],
    [
      '只禁用了这一条（带 hash 的写法）',
      '已被系统禁用：command:probe_',
      (s: Setup) =>
        s.config.set(
          'deniedCapabilities',
          s.host.commands.use.aliasesOf('probe').map(alias => `command:${alias}`),
        ),
    ],
    [
      '把发出者封禁',
      '权限不足：「command:probe」需等级 0（当前 -1）',
      (s: Setup) => s.manager().setUserLevel(MEMBER, -1),
    ],
    [
      '把这条指令的门槛调到发出者够不着',
      '权限不足：「command:probe」需等级 1（当前 0）',
      (s: Setup) => s.config.set('authorityOverrides', { 'command:probe': { level: 1 } }),
    ],
  ])('等确认时 owner %s：这一问当即作废，回此刻重判的拒绝语；之后回的 y 是普通消息，不执行', async (label, reason, act) => {
    const s = await setup();
    await s.say({ content: '/probe' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    act(s);
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(2));
    expect(s.to(DM)[1]).toContain(reason);
    await s.say({ content: 'y' });
    await s.say({ content: '<别人的话>', userId: 'other' });
    // 被封禁的人说的话不往下走
    const passed = label === '把发出者封禁' ? ['<别人的话>'] : ['y', '<别人的话>'];
    await vi.waitFor(() => expect(s.passed.map(m => m.content)).toEqual(passed));
    expect(s.runs()).toBe(0);
  });

  it('等确认时名单与门槛变了、这条指令仍够门槛：接着等，回 y 执行；这一问结算之后不再盯着，之后的改动不再重判', async () => {
    const access = vi.spyOn(AuthorityManager.prototype, 'access');
    const s = await setup();
    await s.say({ content: '/probe' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    const asked = access.mock.calls.length;
    s.manager().setUserLevel(MEMBER, 1);
    s.config.set('authorityOverrides', { 'command:probe': { level: 1 } });
    s.config.set('deniedCapabilities', ['command:other']);
    await s.say({ content: 'y' });
    await vi.waitFor(() => expect(s.to(DM)).toEqual([expect.any(String), 'ran']));
    expect(s.runs()).toBe(1);
    const settled = access.mock.calls.length;
    expect(settled, '等的时候按此刻重判').toBeGreaterThan(asked);
    s.manager().setUserLevel(MEMBER, -1);
    s.config.set('deniedCapabilities', ['command:probe']);
    await s.host.events.use.emit('session-settings:changed');
    // watch 在改动之后的下一个微任务里调：等过这一拍再数
    await Promise.resolve();
    expect(access.mock.calls.length, '结算之后不再重判').toBe(settled);
  });

  it('守卫交来的信号已经断开：不问，当即按没确认交回', async () => {
    const s = await setup();
    s.host.commands.use.setExecutionGuard(async ({ confirmIntent }) =>
      (await confirmIntent?.(AbortSignal.abort())) ? { ok: true } : { ok: false, reason: '<没确认>' },
    );
    await s.say({ content: '/probe' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    expect(s.to(DM)).toEqual(['<没确认>']);
    expect(s.runs()).toBe(0);
  });

  it('这一问结算之后不再挂在守卫交来的信号上：守卫的信号随它的激活长存，挂着的会越积越多', async () => {
    const s = await setup();
    const held = new AbortController();
    s.host.commands.use.setExecutionGuard(async ({ confirmIntent }) =>
      (await confirmIntent?.(held.signal)) ? { ok: true } : { ok: false, reason: '<没确认>' },
    );
    await s.say({ content: '/probe' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    expect(getEventListeners(held.signal, 'abort')).toHaveLength(1);
    await s.say({ content: 'y' });
    await vi.waitFor(() => expect(s.to(DM)).toEqual([expect.any(String), 'ran']));
    expect(getEventListeners(held.signal, 'abort')).toHaveLength(0);
  });

  it('停机（网关等指令插件关完才开始关）：等待中的确认按取消结算，取消的回复照样过网关的出站链发出', async () => {
    const s = await setup();
    const dispatched: string[] = [];
    s.host.hooks.use.middleware('outbound:dispatch', async (data, next) => {
      dispatched.push(data.message.content);
      await next();
    });
    await s.say({ content: '/probe' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    apps.splice(apps.indexOf(s.app), 1);
    await s.app.stop();
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(2));
    expect(s.to(DM)[1]).toContain('没有得到发出者确认');
    expect(dispatched.at(-1)).toBe(s.to(DM)[1]);
    expect(s.runs()).toBe(0);
  });

  it('停机：处理函数自己问的确认按取消结算后，它过一会儿才交回的回复照样过网关的出站链发出，停机等它发完', async () => {
    const s = await setup();
    s.host.commands.use
      .command('later', '探针', { policy: { level: 0, confirm: false } })
      .action(async ({ session }) => {
        const answer = await session.confirm?.('<问题>？');
        await new Promise(r => setTimeout(r, 30));
        return `答 ${answer}`;
      });
    const dispatched: string[] = [];
    s.host.hooks.use.middleware('outbound:dispatch', async (data, next) => {
      dispatched.push(data.message.content);
      await next();
    });
    await s.say({ content: '/later' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    apps.splice(apps.indexOf(s.app), 1);
    await s.app.stop();
    expect(s.to(DM)[1]).toBe('答 false');
    expect(dispatched.at(-1)).toBe('答 false');
  });

  it('停机：登记这条指令的插件先关、在等的确认随之作废，拒绝语在出站链上走得慢也照样发出，停机等它发完', async () => {
    const s = await setup();
    const runs = await pluginCommand(s, 'zz-owner', 'xone');
    s.host.hooks.use.middleware('outbound:dispatch', async (_data, next) => {
      await new Promise(r => setTimeout(r, 30));
      await next();
    });
    await s.say({ content: '/xone' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    apps.splice(apps.indexOf(s.app), 1);
    await s.app.stop();
    expect(s.to(DM)[1]).toContain('没有得到发出者确认');
    expect(runs()).toBe(0);
  });

  it('确认过的调用不在关闭时等：确认之后处理函数重载指令插件、等它关完，照常走完', async () => {
    const s = await setup();
    let finished = false;
    s.host.commands.use.command('renew', '探针', { policy: { level: 0, confirm: true } }).action(async () => {
      await s.app.plugins.reload(commandsPlugin.name);
      finished = true;
      return 'ok';
    });
    await s.say({ content: '/renew' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    await s.say({ content: 'y' });
    await vi.waitFor(() => expect(finished).toBe(true));
  });

  it('不知道发出者是谁（适配器没给 userId）：问不到本人，直接拒，不发提示', async () => {
    const s = await setup();
    await s.say({ content: '/probe', userId: undefined });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    expect(s.to(DM)[0]).toContain('需要发出者本人确认');
    expect(s.runs()).toBe(0);
  });

  const OFF = { authorityOverrides: { 'command:probe': { confirm: false } } };

  it('覆盖关掉确认：owner 亲手输入的不问，直接执行', async () => {
    const s = await setup({ appConfig: { ...OFF, owners: [MEMBER] } });
    await s.say({ content: '/probe' });
    await vi.waitFor(() => expect(s.to(DM)).toEqual(['ran']));
  });

  it('覆盖关掉确认不分人：别人亲手输入的也不问，直接执行', async () => {
    const s = await setup({ appConfig: OFF });
    await s.say({ content: '/probe' });
    await vi.waitFor(() => expect(s.to(DM)).toEqual(['ran']));
  });
});

describe('处理函数当面问发出者（session.confirm）', () => {
  it('问的那句之后接上怎么回；本人回 y 为确认、回别的为取消，回复都被吞掉', async () => {
    const s = await setup();
    await s.say({ content: '/ask' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    expect(s.to(DM)[0]).toBe('<问题>？回复 y 确认，回复其他内容取消；30 秒内不回复也取消。');
    await s.say({ content: 'y' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(2));
    await s.say({ content: '/ask' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(3));
    await s.say({ content: '算了' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(4));
    expect(s.answers).toEqual(['答 true', '答 false']);
    expect(s.passed).toEqual([]);
  });

  it('问不到发出者的没有它：适配器没给发出者、带声明的注入', async () => {
    const s = await setup();
    await s.say({ content: '/ask', userId: undefined });
    await s.say({ content: '/ask', source: 'scheduler', ownerApproved: true, people: [MEMBER] });
    await vi.waitFor(() => expect(s.answers).toEqual(['问不到', '问不到']));
  });

  /** 登记不排队的 twice：两次调用都进了处理函数之后才各自问，交回各自问到的结果（按问到的先后记下） */
  function twice(s: Setup): string[] {
    const answers: string[] = [];
    let entered = 0;
    let open = () => {};
    const bothIn = new Promise<void>(resolve => {
      open = resolve;
    });
    s.host.commands.use
      .command('twice', '探针', { policy: { level: 0, confirm: false }, immediate: true })
      .action(async ({ session }) => {
        if (++entered === 2) open();
        await bothIn;
        const answer = `答 ${await session.confirm?.('<问题>？')}`;
        answers.push(answer);
        return answer;
      });
    return answers;
  }

  it('同一个人接连两条指令都在问：后问的先把前一条按取消结算（与时限到了一样），本人的回复只算后问的那一条', async () => {
    const s = await setup();
    const answers = twice(s);
    await s.say({ content: '/twice' });
    await s.say({ content: '/twice' });
    await vi.waitFor(() => expect(answers).toEqual(['答 false']));
    await s.say({ content: 'y' });
    await vi.waitFor(() => expect(answers).toEqual(['答 false', '答 true']));
    expect(s.to(DM).filter(content => content === '答 false' || content === '答 true')).toEqual([
      '答 false',
      '答 true',
    ]);
    expect(s.passed).toEqual([]);
  });

  it('同一个人的两条都问过之后指令插件重载：等待中的都当即按取消结算，不留到时限', async () => {
    const s = await setup();
    const answers = twice(s);
    await s.say({ content: '/twice' });
    await s.say({ content: '/twice' });
    await vi.waitFor(() => expect(s.to(DM).filter(content => content.startsWith('<问题>？'))).toHaveLength(2));
    await s.app.plugins.reload(commandsPlugin.name);
    await vi.waitFor(() => expect(answers).toEqual(['答 false', '答 false']));
  });

  /** 插件 name 登记不要确认的 command：处理函数（给了 before 的先等它）问发出者，交回问到的结果；交出它确认之后做过几次 */
  async function pluginAsk(
    s: Setup,
    name: string,
    command: string,
    before?: () => Promise<void>,
  ): Promise<() => number> {
    let confirmed = 0;
    await s.app.plugins.register(
      definePlugin({
        name,
        uses: { commands },
        apply({ commands }) {
          commands.use
            .command(command, '探针', { policy: { level: 0, confirm: false } })
            .action(async ({ session }) => {
              await before?.();
              const answer = await session.confirm?.('<问题>？');
              if (answer) confirmed++;
              return `答 ${answer}`;
            });
        },
      }),
    );
    return () => confirmed;
  }

  it.each(
    withdrawals,
  )('处理函数在问时登记这条指令的插件%s（指令撤回登记）：这一问当即作废、按取消交给它；之后回的 y 是普通消息，确认之后的事不做', async (_label, act) => {
    const s = await setup();
    const confirmed = await pluginAsk(s, 'zz-owner', 'xask');
    await s.say({ content: '/xask' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    await act(s.app, 'zz-owner');
    await vi.waitFor(() => expect(s.to(DM)).toEqual([expect.any(String), '答 false']));
    await s.say({ content: 'y' });
    await vi.waitFor(() => expect(s.passed.map(m => m.content)).toEqual(['y']));
    expect(confirmed()).toBe(0);
  });

  it('登记这条指令的插件停用之后处理函数才问：不问，当即按取消交给它', async () => {
    const s = await setup();
    let entered = () => {};
    const inHandler = new Promise<void>(resolve => {
      entered = resolve;
    });
    let open = () => {};
    const gate = new Promise<void>(resolve => {
      open = resolve;
    });
    const confirmed = await pluginAsk(s, 'zz-owner', 'xask', () => {
      entered();
      return gate;
    });
    await s.say({ content: '/xask' });
    await inHandler;
    await s.app.plugins.disable('zz-owner');
    open();
    await vi.waitFor(() => expect(s.to(DM)).toEqual(['答 false']));
    expect(confirmed()).toBe(0);
  });

  it.each([
    ['别的插件登记的别的指令', 'xtwo'],
    ['同名指令压在下面的那一层', 'xask'],
  ])('处理函数在问时停用的插件登记的是%s：这一问照常等，回 y 为确认', async (_label, other) => {
    const s = await setup();
    const confirmed = await pluginAsk(s, 'zz-a', 'xask');
    await pluginAsk(s, 'zz-b', other);
    await s.say({ content: '/xask' });
    await vi.waitFor(() => expect(s.to(DM)).toHaveLength(1));
    await s.app.plugins.disable('zz-b');
    await s.say({ content: 'y' });
    await vi.waitFor(() => expect(s.to(DM)).toEqual([expect.any(String), '答 true']));
    expect(confirmed()).toBe(1);
    expect(s.passed).toEqual([]);
  });
});

describe('群里开头与末尾对她的 @：回复与指令一样不算正文', () => {
  type Segment = { type: string; data: Record<string, string> };
  const SELF = '10000';
  /** 这些消息段经 OneBot 适配器解析出的群消息正文 */
  const parsed = (...message: Segment[]) =>
    new OneBotV11().parseMessageEvent(
      { time: 0, post_type: 'message', message_type: 'group', self_id: Number(SELF), message },
      SELF,
    )?.text ?? '';
  const at = (qq: string): Segment => ({ type: 'at', data: { qq } });
  const text = (body: string): Segment => ({ type: 'text', data: { text: body } });
  const IN_GROUP = { sessionId: GROUP, sessionType: 'group' as const };

  /** owner 在群里发 command（缺省是 @ 她发 /clear），等到问确认的那句，再回 reply；交出回复之后的那句 */
  async function clearThenReply(reply: string, command = parsed(at(SELF), text(' /clear'))) {
    const s = await setup({ appConfig: { owners: [MEMBER] } });
    await s.say({ content: command, ...IN_GROUP });
    await vi.waitFor(() => expect(s.to(GROUP)).toHaveLength(1));
    expect(s.to(GROUP)[0]).toContain('/clear');
    await s.say({ content: reply, ...IN_GROUP });
    await vi.waitFor(() => expect(s.to(GROUP)).toHaveLength(2));
    expect(s.passed, '回复被吞掉，不往下走').toEqual([]);
    return s.to(GROUP)[1];
  }

  it('@ 她回 y：确认，清掉这个群的消息历史', async () => {
    expect(await clearThenReply(parsed(at(SELF), text(' y')))).toContain('当前会话消息历史已清空');
  });

  it('回 y 再 @ 她：同样确认', async () => {
    expect(await clearThenReply(parsed(text('y '), at(SELF)))).toContain('当前会话消息历史已清空');
  });

  it.each([
    [
      '开头连着两个 @ 她发指令，回 y 再连着两个 @ 她',
      [at(SELF), at(SELF), text(' /clear')],
      [text('y '), at(SELF), at(SELF)],
    ],
    [
      '发指令再隔着空白连着两个 @ 她，开头隔着空白连着两个 @ 她回 y',
      [text('/clear '), at(SELF), text(' '), at(SELF)],
      [at(SELF), text(' '), at(SELF), text(' y')],
    ],
    ['开头的 @ 前面还有空白', [text(' '), at(SELF), at(SELF), text(' /clear')], [text('\n '), at(SELF), text(' y ')]],
  ])('%s：两端连着的都去掉，照样是指令与确认', async (_kind, command, reply) => {
    expect(await clearThenReply(parsed(...reply), parsed(...command))).toContain('当前会话消息历史已清空');
  });

  it.each([
    ['对她的 @ 夹在中间', [text('y '), at(SELF), text(' 吧')]],
    ['只有一个对她的 @', [at(SELF)]],
    ['后面 @ 的是别人', [text('y '), at(OTHER.userId)]],
    ['对她的 @ 之后还 @ 了别人', [text('y '), at(SELF), at(OTHER.userId)]],
  ])('%s：照样是正文，不算确认，取消', async (_kind, message) => {
    expect(await clearThenReply(parsed(...message))).toContain('没有得到发出者确认');
  });
});

describe('没人可问的受信来源：skipConfirm 只免创建者是 owner 的', () => {
  const scheduled = {
    content: '/probe',
    sessionId: 'internal',
    platform: 'internal',
    source: 'scheduler',
    ownerApproved: true,
    userId: undefined,
    sessionType: undefined,
    people: [{ platform: 'webui', userId: 'console' }],
  };

  it('owner 建的定时任务触发的指令：不问直接执行', async () => {
    const s = await setup();
    await s.say(scheduled);
    await vi.waitFor(() => expect(s.runs()).toBe(1));
    expect(s.sent, '不发确认提示').toEqual([]);
  });

  it('创建者不是 owner 的定时任务触发的指令：无从确认，拒绝', async () => {
    const s = await setup();
    const done = vi.fn();
    s.host.events.use.on('gateway:phase:done', ({ phase }) => {
      if (phase === 'inbound:command') done();
    });
    await s.say({ ...scheduled, people: [MEMBER] });
    await vi.waitFor(() => expect(done).toHaveBeenCalled());
    expect(s.runs()).toBe(0);
    expect(s.sent).toEqual([]);
  });

  it('带声明又带 userId、创建者不是 owner 的注入：也不问会话里的人，拒绝', async () => {
    const s = await setup();
    const done = vi.fn();
    s.host.events.use.on('gateway:phase:done', ({ phase }) => {
      if (phase === 'inbound:command') done();
    });
    await s.say({ ...scheduled, people: [MEMBER], userId: MEMBER.userId });
    await vi.waitFor(() => expect(done, '在问会话里的人：注入的文字不能由他当面确认通过').toHaveBeenCalled());
    expect(s.runs()).toBe(0);
    expect(s.sent).toEqual([]);
  });
});
