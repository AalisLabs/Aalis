import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_PROTOCOL_VERSION } from '../../packages/api-session-protocol/src/index.js';
import { type Endpoint, runTerminal } from '../../packages/cli/src/client.js';
import { runClient } from '../../packages/cli/src/index.js';
import { type Language, SOURCE_LANGUAGE } from '../../packages/cli/src/language.js';
import { RequestFailed } from '../../packages/cli/src/session-view.js';
import { fingerprint } from '../../packages/schema-i18n/src/index.js';
import { said, scriptedInstance, settle, TERMINAL_ENV, terminalOn } from '../fixtures/terminal.js';
import { deferred } from '../helpers/deferred.js';
import { fakeTerminal } from '../helpers/tty.js';

// ════════════════════════════════════════════════════════════
// 终端客户端的连接与会话：第一次没连上、握手被拒时写明原因、退出码 1，不接管终端；第一句话建会话、订上再发出，/ 开头的照原样
// 发；连接断了按 1、2、5 秒……退避重连，每次重新找实例，接上之后重新握手、重新订阅（订不上时聊天区写一行）；Ctrl+C 只退出
// 客户端（退出码 0），连接途中按的不再接上；收到 SIGTERM 时复原终端，退出码 143；有按键才报在场，同一条连接一分钟内不重报，
// 重连之后最近十分钟按过键就重报；同一张审批再推来只出一张卡，断线时卡片撤走；界面的语言连上时取，设置变了重取。
// 找实例时运行文件没有、地址连不上，说明写明两种可能与先启动实例。
// 实例是照会话协议回应的替身，终端是假 TTY
// ════════════════════════════════════════════════════════════

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

type Options = Parameters<typeof terminalOn>[1];
/** 起客户端接到 instance 上；用完退出 */
async function open(instance: ReturnType<typeof scriptedInstance>, find?: () => Promise<Endpoint>, options?: Options) {
  const term = await terminalOn(find ?? (async () => instance.endpoint), options ?? { rows: 20 });
  cleanups.push(() => term.exit());
  return term;
}

async function connectionFailure(find: () => Promise<Endpoint>) {
  const tty = fakeTerminal(20, 100);
  const errors: string[] = [];
  const code = await runTerminal({
    ...tty,
    error: line => errors.push(line),
    displayName: 'Aalis',
    data: '/<数据目录>',
    env: {},
    find,
  });
  expect(code).toBe(1);
  expect(tty.writes).toEqual([]);
  expect(tty.input.listenerCount('end')).toBe(0);
  return errors;
}

describe('连上与退出', () => {
  it('接管终端时只画一帧并开始监听输入结束，输入结束后断开连接并复原终端', async () => {
    const instance = scriptedInstance();
    const tty = fakeTerminal(24, 80);
    const finished = runTerminal({
      ...tty,
      error() {},
      displayName: 'Aalis',
      data: '/<数据目录>',
      env: {},
      find: async () => instance.endpoint,
    });
    expect(tty.input.listenerCount('end')).toBe(0);
    await settle();
    expect(instance.live()).toBe(1);
    expect(tty.writes.filter(chunk => chunk.includes('已连接'))).toHaveLength(1);
    tty.input.end();
    await settle();
    expect(instance.live()).toBe(0);
    expect(await finished).toBe(0);
    expect(tty.writes.at(-1)).toContain('\x1b[?1049l');
  });

  it('首次连接等满 30 秒仍无初始化回应就关闭并报连接失败', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const gate = deferred();
    const instance = scriptedInstance({ initialize: () => gate.promise });
    const failure = connectionFailure(async () => instance.endpoint);
    await vi.advanceTimersByTimeAsync(29999);
    expect(instance.live()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(instance.live()).toBe(0);
    expect(await failure).toEqual([expect.stringContaining('initialize within 30 seconds')]);
    expect(vi.getTimerCount()).toBe(0);
    gate.resolve();
  });

  it('握手时对端断开，客户端不再关闭同一条连接', async () => {
    const gate = deferred();
    const instance = scriptedInstance({ initialize: () => gate.promise });
    const connect = instance.endpoint.connect;
    const close = vi.fn();
    instance.endpoint.connect = async handlers => ({ ...(await connect(handlers)), close });
    const failure = connectionFailure(async () => instance.endpoint);
    await settle();
    expect(instance.called('initialize')).toHaveLength(1);
    instance.drop();
    await failure;
    expect(close).not.toHaveBeenCalled();
    gate.resolve();
  });

  it('标题栏和回复标签里的应用显示名只占一行', async () => {
    const instance = scriptedInstance();
    const term = await open(instance, undefined, { displayName: '甲\n乙' });
    await term.say('内容');
    instance.push('item/started', { sessionId: 's1', epoch: 'e1', seq: 1, item: said('item', '回复') });
    await settle();
    expect(term.lines()[0]).toContain('甲\\x0A乙');
    expect(term.frame()).toContain('✦ 甲\\x0A乙');
    expect(term.lines()).toHaveLength(term.tty.output.rows);
  });
  it.each([
    ['zh-CN', '已连接', '连接断开，正在重连'],
    ['en', 'connected', 'disconnected, reconnecting'],
  ])('40 列下长显示名给回复正文和连接状态留出位置，放宽后显示全名（%s）', async (language, online, offline) => {
    const displayName = '工作助手'.repeat(5);
    const instance = scriptedInstance(
      { 'session/subscribe': () => ({ epoch: 'e1', seq: 0, items: [said('i', 'reply')] }) },
      () => ({ ...SOURCE_LANGUAGE, chain: [language] }),
    );
    const term = await open(instance, undefined, { rows: 20, columns: 40, displayName });
    await term.say('开始');
    expect(instance.called('turn/send')).toHaveLength(1);
    expect(term.lines()[0]).toMatch(/工作.*…/);
    expect(term.lines()[0]).toContain(online);
    expect(term.lines().find(line => line.includes('reply'))).toMatch(/✦ 工作.*… *│ reply/);
    instance.drop();
    await settle();
    expect(term.lines()[0]).toContain(offline);
    term.tty.output.columns = 120;
    term.tty.output.emit('resize');
    await settle();
    expect(term.lines()[0]).toContain(displayName);
    expect(term.frame()).toContain(`✦ ${displayName} │ reply`);
  });

  it('第一次没连上：写明原因，退出码 1，不接管终端', async () => {
    const errors = await connectionFailure(async () => {
      throw new Error('<没在运行>');
    });
    expect(errors).toEqual(['<没在运行>']);
  });

  it('握手被拒：写明原因，退出码 1，连接关掉，不接管终端', async () => {
    const instance = scriptedInstance({
      initialize: () => {
        throw new RequestFailed('<协议版本不合>', 'unsupported');
      },
    });
    const errors = await connectionFailure(async () => instance.endpoint);
    expect(errors).toEqual(['<协议版本不合>']);
    expect(instance.live()).toBe(0);
  });

  it('握完手：跟上后台任务；第一帧标题栏写已连接，帮助页写地址、数据目录与协议版本', async () => {
    const instance = scriptedInstance();
    const term = await open(instance);
    await term.shown('已连接');
    expect(instance.methods()).toEqual(['initialize', 'background/watch', 'background/list']);
    await term.ctrl('g');
    await term.key('end');
    expect(term.frame()).toMatch(/地址\s+http:\/\/127\.0\.0\.1:3000\//);
    expect(term.frame()).toMatch(/数据目录\s+\/<数据目录>/);
    expect(term.frame()).toMatch(/协议版本\s+\d+\.\d+\.\d+/);
  });

  it('Ctrl+C 只退出客户端：退出码 0，连接关掉，复原终端', async () => {
    const instance = scriptedInstance();
    const term = await open(instance);
    expect(instance.live()).toBe(1);
    expect(await term.exit()).toBe(0);
    expect(instance.live()).toBe(0);
    expect(term.tty.writes.at(-1)).toContain('\x1b[?1049l');
  });

  it('接管终端之后收到 SIGTERM：复原终端，以退出码 143 退出', async () => {
    const signals = new Set(process.listeners('SIGTERM'));
    const exits = new Set(process.listeners('exit'));
    const term = await open(scriptedInstance());
    // process.exit 照它的做法先发 'exit'（只发给终端登记的），不真退出
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      for (const fn of process.listeners('exit')) if (!exits.has(fn)) fn(code);
    }) as never);
    const added = process.listeners('SIGTERM').filter(fn => !signals.has(fn));
    expect(added).toHaveLength(1);
    added[0]?.('SIGTERM');
    expect(exit).toHaveBeenCalledWith(143);
    expect(term.tty.writes.at(-1)).toContain('\x1b[?1049l');
  });

  it('退出之后不再接 SIGTERM', async () => {
    const signals = process.listeners('SIGTERM');
    const term = await open(scriptedInstance());
    expect(process.listeners('SIGTERM')).toHaveLength(signals.length + 1);
    await term.exit();
    expect(process.listeners('SIGTERM')).toEqual(signals);
  });
});

describe('会话', () => {
  it('第一句话建会话、订上再发出；之后的话发到同一个会话；/ 开头的照原样发', async () => {
    const instance = scriptedInstance();
    const term = await open(instance);
    await term.say('<你好>');
    await vi.waitFor(() => expect(instance.called('turn/send')).toHaveLength(1));
    expect(instance.methods().slice(3)).toEqual(['session/create', 'session/subscribe', 'turn/send']);
    expect(instance.called('session/subscribe')[0].params).toEqual({ sessionId: 's1', env: TERMINAL_ENV });
    expect(instance.called('turn/send')[0].params).toEqual({ sessionId: 's1', content: '<你好>' });

    await term.say('/help');
    await vi.waitFor(() => expect(instance.called('turn/send')).toHaveLength(2));
    expect(instance.called('turn/send')[1].params).toEqual({ sessionId: 's1', content: '/help' });
    expect(instance.called('session/create')).toHaveLength(1);
  });

  it('发不出去：聊天区写一行没发出与原因；没连上时原因写没有连上', async () => {
    const instance = scriptedInstance({
      'turn/send': () => {
        throw new RequestFailed('<会话已删除>', 'not-found');
      },
    });
    const term = await open(instance);
    await term.say('<你好>');
    await term.shown('这一行没有发出：<会话已删除>');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    instance.drop();
    await settle();
    await term.say('<再说一句>');
    expect(term.frame()).toContain('这一行没有发出：没有连上 Aalis');
  });
});

describe('断线重连', () => {
  it('没有当前会话时重连，首句等握手成功才建会话、订阅并发送', async () => {
    const gate = deferred();
    const first = scriptedInstance();
    const second = scriptedInstance({ initialize: () => gate.promise });
    const term = await open(first, async () => (first.connects() ? second.endpoint : first.endpoint));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    first.drop();
    await vi.advanceTimersByTimeAsync(1000);
    await term.say('你好');
    expect(second.requests.map(r => r.method)).toEqual(['initialize']);
    gate.resolve();
    await settle();
    expect(second.methods().filter(method => /^(session|turn)\//.test(method))).toEqual([
      'session/create',
      'session/subscribe',
      'turn/send',
    ]);
    expect(second.called('turn/send').map(r => r.params)).toEqual([{ sessionId: 's1', content: '你好' }]);
  });

  it('重连初始化超时关闭连接，按下一档退避重试，收到回应就撤掉时限', async () => {
    const gate = deferred();
    const listed = deferred<{ tasks: [] }>();
    const instance = scriptedInstance({
      initialize: () => (instance.connects() === 2 ? gate.promise : {}),
      'background/list': () => (instance.connects() === 3 ? listed.promise : { tasks: [] }),
    });
    const term = await open(instance);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    instance.drop();
    await vi.advanceTimersByTimeAsync(1000);
    await term.say('首句');
    await vi.advanceTimersByTimeAsync(30000);
    await settle();
    expect(term.frame()).toContain('这一行没有发出');
    expect(instance.called('session/create')).toHaveLength(0);
    expect(instance.live()).toBe(0);
    await vi.advanceTimersByTimeAsync(1999);
    expect(instance.connects()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(instance.connects()).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30001);
    await settle();
    expect(term.lines()[0]).toContain('正在重连');
    expect(instance.live()).toBe(1);
    listed.resolve({ tasks: [] });
    gate.resolve();
    await settle();
    expect(term.frame()).toContain('已连接');
  });

  it('退出时撤掉等待初始化回应的计时器', async () => {
    const gate = deferred();
    const instance = scriptedInstance({ initialize: () => (instance.connects() === 2 ? gate.promise : {}) });
    const term = await open(instance);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    instance.drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(instance.live()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    expect(await term.exit()).toBe(0);
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    expect(instance.live()).toBe(0);
    gate.resolve();
  });

  it.each(['null', '{', 'false', '42', '"字"', '[]'])('接到坏帧 %s 关闭该连接，重连后忽略它的迟到帧', async frame => {
    const language = vi.fn(() => SOURCE_LANGUAGE);
    const instance = scriptedInstance({}, language);
    const connect = instance.endpoint.connect;
    let first: ((text: string) => void) | undefined;
    instance.endpoint.connect = handlers => {
      first ??= handlers.onFrame;
      // 关闭通知可能晚于下一次连接，不能等它才撤销这条连接。
      return connect({ ...handlers, onClose() {} });
    };
    const term = await open(instance);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    if (!first) throw new Error('第一条连接没有收帧回调');
    first(frame);
    expect(instance.live()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(instance.connects()).toBe(2);
    first('null');
    first(JSON.stringify({ method: 'session/config/changed', params: {} }));
    await term.say('继续');
    expect(language).toHaveBeenCalledTimes(2);
    expect(instance.called('turn/send')).toHaveLength(1);
    expect(instance.live()).toBe(1);
  });
  it('连接断了：标题栏写正在重连，按 1、2、5 秒退避，每次重新找实例；接上之后重新握手、重新订阅当前会话', async () => {
    const instance = scriptedInstance();
    let finds = 0;
    let reachable = true;
    const term = await open(instance, async () => {
      finds++;
      if (!reachable) throw new Error('<没在运行>');
      return instance.endpoint;
    });
    await term.say('<你好>');
    await vi.waitFor(() => expect(instance.called('turn/send')).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    reachable = false;
    instance.drop();
    await settle();
    expect(term.frame()).toContain('连接断开，正在重连');
    await vi.advanceTimersByTimeAsync(999);
    expect(finds).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(finds).toBe(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(finds).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(finds).toBe(3);
    reachable = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(finds).toBe(4);
    await settle();
    expect(term.frame()).toContain('已连接');
    expect(instance.methods().slice(6)).toEqual([
      'initialize',
      'background/watch',
      'background/list',
      'session/subscribe',
    ]);
    expect(instance.called('session/subscribe')[1].params).toEqual({ sessionId: 's1', env: TERMINAL_ENV });

    // 接上之后退避从头算：再断一次，1 秒后就重连
    instance.drop();
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(finds).toBe(5);
  });

  it('重连时握手被拒：复原终端之后写明原因，退出码 1', async () => {
    let refuse = false;
    const instance = scriptedInstance({
      initialize: () => {
        if (refuse) throw new RequestFailed('<协议版本不合>', 'unsupported');
        return { protocolVersion: SESSION_PROTOCOL_VERSION };
      },
    });
    const tty = fakeTerminal(20, 100);
    const exited = runTerminal({
      input: tty.input,
      output: tty.output,
      error: line => tty.writes.push(`<错误>${line}`),
      displayName: 'Aalis',
      data: '/<数据目录>',
      env: {},
      find: async () => instance.endpoint,
    });
    await vi.waitFor(() => expect(tty.writes.join('')).toContain('已连接'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    refuse = true;
    instance.drop();
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await exited).toBe(1);
    expect(tty.writes.at(-1)).toBe('<错误><协议版本不合>');
    expect(tty.writes.at(-2)).toContain('\x1b[?1049l');
    expect(instance.live()).toBe(0);
  });

  it('重连之后当前会话订不上（如已删除）：聊天区写一行没能订上与原因，连接照常', async () => {
    let gone = false;
    const instance = scriptedInstance({
      'session/subscribe': () => {
        if (gone) throw new RequestFailed('<会话已删除>', 'not-found');
        return { epoch: 'e1', seq: 0, items: [], approvals: [] };
      },
    });
    const term = await open(instance);
    await term.say('<你好>');
    await vi.waitFor(() => expect(instance.called('turn/send')).toHaveLength(1));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    gone = true;
    instance.drop();
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(term.frame()).toContain('没能订上会话 s1：<会话已删除>');
    expect(term.frame()).toContain('已连接');
  });

  it('重连查找实例时按 Ctrl+C 退出，查找结束后不再发起连接', async () => {
    const instance = scriptedInstance();
    let finding: ReturnType<typeof deferred<Endpoint>> | undefined;
    const term = await open(instance, async () => {
      if (!finding) return instance.endpoint;
      return finding.promise;
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    finding = deferred<Endpoint>();
    instance.drop();
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await term.exit()).toBe(0);
    finding.resolve(instance.endpoint);
    await settle();
    expect(instance.connects()).toBe(1);
    expect(instance.live()).toBe(0);
  });

  it('等着重连时按 Ctrl+C：立即退出，退出码 0，不再重连', async () => {
    const instance = scriptedInstance();
    const term = await open(instance);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    instance.drop();
    await settle();
    expect(await term.exit()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(instance.connects()).toBe(1);
  });
});

describe('在场', () => {
  it('第一次按键报在场，一分钟内的按键不再报，满一分钟再报；重连之后最近十分钟按过键就重报，更早的不报', async () => {
    const instance = scriptedInstance();
    const term = await open(instance);
    const reports = () => instance.called('presence/update').length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    expect(reports(), '没按过键不报').toBe(0);
    await term.type('a');
    expect(reports()).toBe(1);
    expect(instance.called('presence/update')[0].params).toEqual({ active: true });
    vi.setSystemTime(Date.now() + 59_999);
    await term.type('b');
    expect(reports()).toBe(1);
    vi.setSystemTime(Date.now() + 1);
    await term.type('c');
    expect(reports()).toBe(2);

    // 按键之后十分钟内重连：接上就重报
    vi.setSystemTime(Date.now() + 9 * 60_000);
    instance.drop();
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(instance.connects()).toBe(2);
    expect(reports()).toBe(3);

    // 最近一次按键已过十分钟：重连之后不报，下一次按键才报
    vi.setSystemTime(Date.now() + 10 * 60_000);
    instance.drop();
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(instance.connects()).toBe(3);
    expect(reports()).toBe(3);
    await term.type('d');
    expect(reports()).toBe(4);
  });
});

describe('审批', () => {
  it('同一张审批再推来（报过不在场之后再报在场时会补推）只出一张卡；断线时卡片撤走', async () => {
    const instance = scriptedInstance();
    const term = await open(instance);
    const approval = {
      id: 'a1',
      sessionId: 's1',
      origin: { actor: { platform: 'webui', userId: 'console' } },
      tool: 'exec',
      facts: { command: 'ls', params: {} },
      approver: 'owner',
      reason: '<原因>',
      options: ['approve', 'deny'],
      contentHash: 'h1',
      expiresAt: 0,
      state: 'pending',
    };
    instance.push('approval/requested', { approval });
    instance.push('approval/requested', { approval });
    await term.shown('需要批准');
    expect(term.frame()).not.toContain('还有');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    instance.drop();
    await settle();
    expect(term.frame()).not.toContain('需要批准');
  });
});

describe('界面的语言', () => {
  /** 法语的语言包给欢迎行补的译文 */
  const french: Language = {
    chain: ['fr'],
    packs: new Map([
      [
        '@aalis/cli',
        new Map([
          [
            'welcome',
            [{ language: 'fr', text: '<bienvenue {app}>', from: fingerprint('欢迎使用 {app}。按 {key} 查看快捷键。') }],
          ],
        ]),
      ],
    ]),
  };

  it('连上时取界面的语言（字典里的译文与语言包补的，附件的类别同样）；会话设置或宿主配置变了重取并重绘；取不到时照现在的语言', async () => {
    let language: Language | undefined = { chain: ['en'], packs: new Map() };
    const drawn = {
      kind: 'agent-message',
      itemId: 't1/1',
      turnId: 't1',
      at: 0,
      text: '<画好了>',
      attachments: [{ kind: 'image', name: '猫.png' }],
    };
    const instance = scriptedInstance(
      { 'session/subscribe': () => ({ epoch: 'e1', seq: 0, items: [drawn], approvals: [] }) },
      () => language,
    );
    const term = await open(instance);
    await term.shown('Welcome to Aalis');
    await term.say('<建会话>');
    await term.shown('[Image] 猫.png');

    language = SOURCE_LANGUAGE;
    instance.push('session/config/changed', {});
    await term.shown('欢迎使用 Aalis');
    expect(term.frame()).toContain('[图片] 猫.png');

    language = french;
    instance.push('session/config/changed', {});
    await term.shown('<bienvenue Aalis>');

    language = undefined;
    instance.push('session/config/changed', {});
    await settle();
    expect(term.frame()).toContain('<bienvenue Aalis>');
  });
});

describe('找实例', () => {
  /** 让这个进程的标准输入与输出算终端；没连上时客户端不接管终端 */
  const asTerminal = () => {
    const before = { in: process.stdin.isTTY, out: process.stdout.isTTY };
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    cleanups.push(() => {
      Object.defineProperty(process.stdin, 'isTTY', { value: before.in, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: before.out, configurable: true });
    });
  };
  const dataDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-cli-client-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  it('数据目录里没有运行文件：写明实例没在这个数据目录上运行、先启动它，退出码 1', async () => {
    asTerminal();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const data = dataDir();
    expect(await runClient({ appDir: data, argv: ['--data', data] })).toBe(1);
    const runFile = join(data, 'run', 'webui.json');
    expect(error.mock.calls).toEqual([
      [
        `[aalis] Aalis is not running on ${data}: there is no ${runFile}. Start Aalis first; the terminal connects through its WebUI server.`,
      ],
    ]);
  });

  it('相对的 --data 按当前目录解析；当前目录已被删除时写明数据目录要写绝对路径，退出码 2', async () => {
    asTerminal();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const start = process.cwd();
    const parent = dataDir();
    const gone = dataDir();
    cleanups.push(() => process.chdir(start));
    process.chdir(parent);
    expect(await runClient({ appDir: parent, argv: ['--data', 'rel'] })).toBe(1);
    const data = join(realpathSync(parent), 'rel');
    // 进程缓存当前目录，换目录时才重取：进了目录再删，模拟在已删除的目录里启动
    process.chdir(gone);
    rmSync(gone, { recursive: true });
    expect(await runClient({ argv: ['--data', 'rel'] })).toBe(2);
    expect(error.mock.calls).toEqual([
      [
        `[aalis] Aalis is not running on ${data}: there is no ${join(data, 'run', 'webui.json')}. Start Aalis first; the terminal connects through its WebUI server.`,
      ],
      ['[aalis] The current directory no longer exists; write the data directory as an absolute path: rel'],
    ]);
  });

  it('运行文件里的地址连不上：写明地址与两种可能（实例没在运行、运行文件是之前留下的），先启动它，退出码 1', async () => {
    asTerminal();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const data = dataDir();
    // 一个刚关掉的回环端口：没人监听
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    await new Promise(resolve => server.close(resolve));
    const runFile = join(data, 'run', 'webui.json');
    mkdirSync(join(data, 'run'));
    writeFileSync(
      runFile,
      JSON.stringify({ url: `http://127.0.0.1:${port}/`, cookie: 'aalis_webui_token=placeholder' }),
    );
    expect(await runClient({ appDir: data, argv: ['--data', data] })).toBe(1);
    expect(error.mock.calls).toEqual([
      [
        `[aalis] Cannot connect to ws://127.0.0.1:${port}/session: Aalis is not running, or ${runFile} was left by an earlier run. Start Aalis first.`,
      ],
    ]);
  });
});
