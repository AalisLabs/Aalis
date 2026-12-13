import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { approvals } from '../../packages/api-approval/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import type { ChatResponse } from '../../packages/api-llm/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { todoList } from '../../packages/api-todo-list/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import type { Language } from '../../packages/cli/src/language.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { openTerminal, settle } from '../fixtures/terminal.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 终端聊天区按会话协议的条目画她的输出：一轮里的每段回复另起一块，工具调用一行（做了什么、状态或用时），模型一次回复里发出的
// 一批工具调用（两个起）收成一行，与 WebUI 同一句；有失败、等审批、还在跑的不收，还在跑的这一轮最后一段末尾那一批也不收；
// 思考不画。Ctrl+O 全部展开或收起（审批卡在时也能按），帮助页列出。打字说的话按条目画，插进在跑的一轮的排在这一批之后，不把
// 它切开。等你批准的写成黄色，失败的写成红色。
// 启动真的会话服务、会话管理、会话设置、存档、网关与 agent，终端客户端经内存里的连接接上（假 TTY，收集写出的帧），模型是能阻塞某
// 一次调用的替身，在终端里打字发出：第一句话建会话
// ════════════════════════════════════════════════════════════

// 颜色由终端能力定、在载入时取定，测试进程不是终端：载入之前钉成基本 16 色，帧里留着颜色码（只影响这个文件的进程）
vi.hoisted(() => {
  process.env.FORCE_COLOR = '1';
});
/** 基本 16 色里染成 code 这种前景色的文字 */
const painted = (code: number, text: string) => `\x1b[${code}m${text}\x1b[39m`;

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g');
const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

const PROBE = 'zz_probe';
/** 声明了命令展示的工具 */
const RUN = 'zz_run';
/** 执行前要 owner 批准的工具：没批准时结果带 error */
const ASK = 'zz_ask';
/** 三个测试工具的权限声明：人人可调、不要确认（ASK 的批准由它自己的处理函数要，不经执行守卫） */
const OPEN = { level: 0, confirm: false } as const;

type Call = NonNullable<ChatResponse['toolCalls']>[number];
type Gate = ReturnType<typeof deferred<void>>;
const call = (id: string, name: string, args: Record<string, unknown> = {}): Call => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});
const calls = (...list: Call[]): ChatResponse => ({ content: null, toolCalls: list });
const run = (id: string, command: string) => call(id, RUN, { command });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/**
 * decide 按这是 agent 第几次调用模型作答（带工具表的请求）；探针带 fail 时结果带 error，带 wait 时阻塞到放行。终端建的会话一建
 * 好就起好标题，不另请模型起标题：hold(n) 的 n 就是 agent 的第几次调用。待办服务是替身：holdSnapshot 之后会话服务取订阅快照时
 * 挂在取待办上，直到放行。language 给终端界面的语言（缺省原文）
 */
async function setup(
  decide: (n: number) => ChatResponse,
  { rows = 40, columns = 100, language }: { rows?: number; columns?: number; language?: Language } = {},
) {
  const home = mkdtempSync(join(tmpdir(), 'aalis-cli-turn-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const app = new App({ logger: silent });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  const model: StepModel = new StepModel(
    (request): ChatResponse =>
      request.tools ? decide(model.requests.filter(each => each.tools).length) : { content: '<标题>' },
  );
  await app.plugins.register(stepModelPlugin(model));
  await app.plugins.register(memoryInMemoryPlugin);
  provideHostPaths(app, home);
  const host = app.bind({ provide, events, tools, sessionManager, approvals, messageArchive });
  host.provide.use(storage, memoryStorage(new Map(), home));
  let snapshotGate: { entered: Gate; release: Gate } | undefined;
  host.provide.use(todoList, {
    get: async () => {
      const gate = snapshotGate;
      if (gate) {
        gate.entered.resolve();
        await gate.release.promise;
      }
      return [];
    },
    clear: async () => {},
  });
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(gatewayPlugin);
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  const probeGate = deferred<void>();
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
    },
    handler: async args => {
      if (args.wait) await probeGate.promise;
      return args.fail ? JSON.stringify({ error: '<坏了>' }) : 'ok';
    },
    policy: OPEN,
  });
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: RUN, description: '执行', parameters: { type: 'object', properties: {} } },
    },
    handler: async () => 'ok',
    display: { kind: 'command', fields: { command: 'command' } },
    policy: OPEN,
  });
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: ASK, description: '要批准', parameters: { type: 'object', properties: {} } },
    },
    handler: async (_args, ctx) => {
      const outcome = await host.approvals.use.request({
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        callId: ctx.callId,
        people: [{ platform: 'webui', userId: 'console' }],
        tool: ASK,
        alias: ASK,
        args: {},
        rule: '<要批准>',
        canAnswer: () => true,
        approver: 'owner',
        reason: '<原因>',
      });
      return outcome.approved ? 'ok' : JSON.stringify({ error: outcome.message });
    },
    policy: OPEN,
  });
  await app.plugins.register(sessionManagerPlugin, {});
  await app.plugins.register(sessionSettingsPlugin, {});
  await app.plugins.register(sessionServerPlugin, {});
  await pluginsSettled(app);
  for (const definition of [agentPlugin, gatewayPlugin, sessionServerPlugin]) {
    const state = app.plugins.getPlugin(definition.name)?.state;
    if (state !== 'active') throw new Error(`${definition.name} 未激活（state=${state}）`);
  }
  /** 终端建的会话 */
  let created: string | undefined;
  host.events.use.on('session:created', info => {
    created = info.id;
    void host.sessionManager.use.updateSessionTitle(info.id, '<标题>');
  });
  const waiting: number[] = [];
  host.events.use.on('agent:queue', state => void waiting.push(state.waiting.length));
  /** 她这一轮交出的回复（outbound:message） */
  const replies: string[] = [];
  host.events.use.on('outbound:message', msg => {
    if (msg.source === 'agent') replies.push(msg.content);
  });
  const term = await openTerminal(app, { rows, columns, language: language && (() => language) });
  cleanups.push(async () => void (await term.exit()));
  const sessionId = () => {
    if (created === undefined) throw new Error('终端还没建会话');
    return created;
  };

  /** 会话的历史被改写（如连对话一起回滚）：会话服务推 session/resync，终端重新订阅 */
  const resync = () => host.events.use.emit('history:changed', { sessionId: sessionId() });
  /** 发一条不是她回复的出站（如宿主提示），记进存档之后成一条通知 */
  const notify = async (content: string) => {
    const msg = { sessionId: sessionId(), platform: 'webui', content, source: 'system' as const };
    await host.events.use.emit('outbound:message', msg);
    await host.messageArchive.use.recordOutbound(msg);
  };
  /** 之后的订阅快照阻塞在取待办上：entered 在阻塞时落定，release 之后才回 */
  const holdSnapshot = () => {
    const gate = { entered: deferred<void>(), release: deferred<void>() };
    snapshotGate = gate;
    return {
      entered: gate.entered.promise,
      release: () => {
        snapshotGate = undefined;
        gate.release.resolve();
      },
    };
  };
  return {
    ...term,
    model,
    resync,
    notify,
    holdSnapshot,
    replies,
    releaseProbe: () => probeGate.resolve(),
    untilJoined: () => vi.waitFor(() => expect(waiting.at(-1)).toBe(1)),
  };
}

/** 含 text 的行 */
const linesWith = (lines: string[], text: string | RegExp) =>
  lines.filter(line => (typeof text === 'string' ? line.includes(text) : text.test(line)));
/** 原样的行里去掉控制序列之后含 text 的那一行 */
const rawLineWith = (raw: string[], text: string) => raw.find(line => line.replace(ANSI_RE, '').includes(text)) ?? '';

describe('一轮的几段回复与工具调用', () => {
  it('工具调用前后的两段各自另起一块，带显示名的标签；中间一行写调用了什么与用时；说的话画成带提示符与说话人的一块', async () => {
    const s = await setup(n =>
      n === 1
        ? { content: '我先看一下目录，请稍等……', toolCalls: [call('c1', PROBE)] }
        : { content: '这一轮我收到了 2 条输入' },
    );
    await s.say('<看看目录>');
    await s.shown('这一轮我收到了 2 条输入');
    await settle();
    const lines = s.lines();
    const first = lines.findIndex(line => line.includes('我先看一下目录，请稍等……'));
    const second = lines.findIndex(line => line.includes('这一轮我收到了 2 条输入'));
    expect(first, s.frame()).toBeGreaterThanOrEqual(0);
    expect(lines[first]).not.toContain('这一轮我收到了 2 条输入');
    expect(lines[first]).toContain('✦ Aalis');
    expect(lines[second]).toContain('✦ Aalis');
    const between = lines.slice(first + 1, second);
    expect(between).toHaveLength(1);
    expect(between[0]).toMatch(/调用 zz_probe，\d+\.\d 秒/);
    expect(linesWith(lines, /❯ console\s+│ <看看目录>/), s.frame()).toHaveLength(1);
    expect(lines.findIndex(line => line.includes('<看看目录>'))).toBeLessThan(first);
  });

  it('模型一次回复里发出的一批收成一行，按展示种类计数；下一次回复发出的另成一批，只有一个的不收；Ctrl+O 全部展开，再按一次收起', async () => {
    const s = await setup(
      n =>
        [
          calls(run('c1', 'ls'), run('c2', 'pwd'), call('c3', PROBE)),
          { content: '<三个做完了>' },
          calls(run('c4', 'date'), run('c5', 'id')),
          calls(call('c6', PROBE)),
          { content: '<两批做完了>' },
        ][n - 1],
    );
    await s.say('<三个>');
    await s.shown('<三个做完了>');
    await s.say('<两批>');
    await s.shown('<两批做完了>');
    await settle();
    expect(linesWith(s.lines(), '调用了 3 个工具：执行命令 2、其他 1'), s.frame()).toHaveLength(1);
    expect(linesWith(s.lines(), '执行了 2 条命令')).toHaveLength(1);
    expect(linesWith(s.lines(), '执行 ls')).toEqual([]);
    expect(linesWith(s.lines(), '执行 date')).toEqual([]);
    expect(linesWith(s.lines(), /调用 zz_probe/)).toHaveLength(1);

    await s.ctrl('o');
    expect(linesWith(s.lines(), '调用了 3 个工具')).toEqual([]);
    expect(linesWith(s.lines(), '执行了 2 条命令')).toEqual([]);
    expect(linesWith(s.lines(), /执行 ls，\d+\.\d 秒/)).toHaveLength(1);
    expect(linesWith(s.lines(), /执行 pwd，\d+\.\d 秒/)).toHaveLength(1);
    expect(linesWith(s.lines(), /执行 date，\d+\.\d 秒/)).toHaveLength(1);
    expect(linesWith(s.lines(), /调用 zz_probe/)).toHaveLength(2);

    await s.ctrl('o');
    expect(linesWith(s.lines(), '调用了 3 个工具：执行命令 2、其他 1')).toHaveLength(1);
    expect(linesWith(s.lines(), '执行了 2 条命令')).toHaveLength(1);
    expect(linesWith(s.lines(), '执行 ls')).toEqual([]);
  });

  it('其中有失败的不收：三行都在，失败的那一行写失败', async () => {
    const s = await setup(n =>
      n === 1 ? calls(run('c1', 'ls'), run('c2', 'pwd'), call('c3', PROBE, { fail: true })) : { content: '<做完了>' },
    );
    await s.say('<跑三个>');
    await s.shown('<做完了>');
    await settle();
    expect(linesWith(s.lines(), '调用了 3 个工具')).toEqual([]);
    expect(linesWith(s.lines(), '执行 ls')).toHaveLength(1);
    expect(linesWith(s.lines(), '执行 pwd')).toHaveLength(1);
    expect(linesWith(s.lines(), '调用 zz_probe，失败')).toHaveLength(1);
    expect(rawLineWith(s.rawLines(), '调用 zz_probe，失败')).toContain(painted(31, '失败'));
  });

  it('有一个调用等你批准：那一行写等你批准、黄色；审批卡在时 Ctrl+O 照样全部展开与收起；拒绝之后写没批准', async () => {
    const s = await setup(
      n =>
        [
          calls(run('c1', 'ls'), run('c2', 'pwd'), call('c3', PROBE)),
          { content: '<三个做完了>' },
          calls(call('q1', ASK)),
          { content: '<问完了>' },
        ][n - 1],
    );
    await s.say('<三个>');
    await s.shown('<三个做完了>');
    await s.say('<问一个>');
    await s.shown('调用 zz_ask，等你批准');
    await s.shown('需要批准');
    expect(rawLineWith(s.rawLines(), '调用 zz_ask')).toContain(painted(33, '等你批准'));
    expect(linesWith(s.lines(), '调用了 3 个工具：执行命令 2、其他 1')).toHaveLength(1);

    await s.ctrl('o');
    expect(linesWith(s.lines(), '调用了 3 个工具'), s.frame()).toEqual([]);
    expect(linesWith(s.lines(), '执行 ls')).toHaveLength(1);
    await s.ctrl('o');
    expect(linesWith(s.lines(), '调用了 3 个工具：执行命令 2、其他 1')).toHaveLength(1);

    await s.ctrl('n');
    await s.shown('<问完了>');
    await settle();
    expect(linesWith(s.lines(), '调用 zz_ask，没批准'), s.frame()).toHaveLength(1);
  });

  it('这一轮还在跑、这一批在最后一段末尾：三行都在；回复之后收成一行', async () => {
    const s = await setup(n =>
      n === 1 ? calls(run('c1', 'ls'), run('c2', 'pwd'), call('c3', PROBE)) : { content: '<做完了>' },
    );
    const held = s.model.hold(2);
    await s.say('<跑三个>');
    await held.entered;
    await settle();
    expect(linesWith(s.lines(), '执行 ls'), s.frame()).toHaveLength(1);
    expect(linesWith(s.lines(), '执行 pwd')).toHaveLength(1);
    expect(linesWith(s.lines(), /调用 zz_probe/)).toHaveLength(1);
    expect(linesWith(s.lines(), '调用了 3 个工具')).toEqual([]);

    held.release();
    await s.shown('<做完了>');
    await settle();
    expect(linesWith(s.lines(), '调用了 3 个工具：执行命令 2、其他 1')).toHaveLength(1);
    expect(linesWith(s.lines(), '执行 ls')).toEqual([]);
  });

  it('两批调用之间夹着思考：前一批收成一行，带着思考的那次回复发出的一个调用单独一行；思考的文字展开也不画', async () => {
    const s = await setup(
      n =>
        [
          calls(run('c1', 'ls'), run('c2', 'pwd')),
          { content: null, reasoningContent: '<想一想>', toolCalls: [call('c3', PROBE)] },
          { content: '<做完了>' },
        ][n - 1],
    );
    await s.say('<跑三个>');
    await s.shown('<做完了>');
    await settle();
    expect(linesWith(s.lines(), '执行了 2 条命令'), s.frame()).toHaveLength(1);
    expect(linesWith(s.lines(), /调用 zz_probe，\d+\.\d 秒/)).toHaveLength(1);
    expect(s.frame()).not.toContain('<想一想>');
    await s.ctrl('o');
    expect(linesWith(s.lines(), '执行 ls')).toHaveLength(1);
    expect(s.frame()).not.toContain('<想一想>');
  });

  it('一轮在跑时打字插进这一轮：模型那次回复发出的两个调用仍收成一行，插进的那句排在这一批之后，不把它切开', async () => {
    const s = await setup(
      n => [calls(run('c1', 'ls')), calls(run('c2', 'pwd'), call('c3', PROBE)), { content: '<做完了>' }][n - 1],
    );
    const held = s.model.hold(2);
    await s.say('<跑三个>');
    await held.entered;
    await s.say('<插一句>');
    await s.untilJoined();
    held.release();
    await s.shown('<做完了>');
    await settle();
    const lines = s.lines();
    const single = lines.findIndex(line => line.includes('执行 ls'));
    const group = lines.findIndex(line => line.includes('调用了 2 个工具：执行命令 1、其他 1'));
    const echo = lines.findIndex(line => line.includes('<插一句>'));
    const reply = lines.findIndex(line => line.includes('<做完了>'));
    expect(single, s.frame()).toBeGreaterThanOrEqual(0);
    expect(group).toBeGreaterThan(single);
    expect(echo).toBeGreaterThan(group);
    expect(reply).toBeGreaterThan(echo);
    expect(linesWith(lines, '执行 pwd')).toEqual([]);
  });

  it('聊天区超过 300 项时最早的被裁掉，在跑的这一轮的条目照常更新', async () => {
    const s = await setup(
      n => [{ content: '<建好了>' }, calls(call('c1', PROBE, { wait: true })), { content: '<收尾>' }][n - 1],
      {
        rows: 400,
      },
    );
    await s.say('<建会话>');
    await s.shown('<建好了>');
    for (let i = 0; i < 305; i++) await s.notify(`<第 ${i} 条>`);
    await s.shown('<第 304 条>');
    // 欢迎行画的时候现算、排在最前，不是聊天区的一项，不裁
    expect(s.frame()).toContain('欢迎使用');
    expect(s.frame()).not.toContain('<建好了>');
    expect(s.frame()).not.toContain('<第 2 条>');
    expect(s.frame()).toContain('<第 5 条>');

    await s.say('<开一轮>');
    await s.shown('调用 zz_probe，运行中');
    s.releaseProbe();
    await s.shown('<收尾>');
    await settle();
    expect(linesWith(s.lines(), /调用 zz_probe/)).toHaveLength(1);
    expect(linesWith(s.lines(), /调用 zz_probe，\d+\.\d 秒/)).toHaveLength(1);
    expect(s.frame()).not.toContain('<第 5 条>');
    expect(s.frame()).toContain('<第 304 条>');
  });

  it('英文界面：工具调用一行里做了什么与状态之间按英文分隔', async () => {
    const s = await setup(n => (n === 1 ? calls(call('c1', PROBE)) : { content: '<收尾>' }), {
      language: { chain: ['en'], packs: new Map() },
    });
    await s.say('<开一轮>');
    await s.shown('<收尾>');
    await settle();
    expect(linesWith(s.lines(), /Call zz_probe, \d+\.\d s/), s.frame()).toHaveLength(1);
  });

  it('她的正文流式写出：生成到一半时帧里已有前半段，放行之后整段只有一份', async () => {
    const s = await setup(() => ({ content: '' }));
    const gate = deferred<void>();
    vi.spyOn(s.model, 'chatStream').mockImplementationOnce(async function* () {
      yield { contentDelta: '<前' };
      yield { contentDelta: '半段>' };
      await gate.promise;
      yield { contentDelta: '<后半段>' };
      yield { done: true };
    });
    await s.say('<说吧>');
    await s.shown('<前半段>');
    expect(s.frame()).not.toContain('<后半段>');
    gate.resolve();
    await s.shown('<前半段><后半段>');
    await settle();
    expect(linesWith(s.lines(), '<前半段>'), s.frame()).toHaveLength(1);
  });

  it('一轮自己的条目超过 300 项：最早的被裁掉，还在跑时只有末尾那一批不收；回合收尾之后它也收起', async () => {
    const ROUNDS = 101;
    const s = await setup(n =>
      n <= ROUNDS ? calls(call(`a${n}`, PROBE), call(`b${n}`, PROBE), call(`c${n}`, PROBE)) : { content: '<完>' },
    );
    const held = s.model.hold(ROUNDS + 1);
    await s.say('<开一轮>');
    await held.entered;
    await settle();
    expect(linesWith(s.lines(), /调用 zz_probe，\d+\.\d 秒/), s.frame()).toHaveLength(3);
    expect(linesWith(s.lines(), '调用了 3 个工具').length).toBeGreaterThan(1);
    held.release();
    await s.shown('<完>');
    await settle();
    expect(linesWith(s.lines(), /调用 zz_probe/), s.frame()).toEqual([]);
    expect(linesWith(s.lines(), '调用了 3 个工具').length).toBeGreaterThan(1);
  });

  it('重新订阅、快照还没回时这一轮收尾：快照之后补发的推送照样接上，工具行写出用时，她的回复只有一份', async () => {
    const s = await setup(n => (n === 1 ? calls(call('c1', PROBE, { wait: true })) : { content: '<收尾>' }));
    await s.say('<开一轮>');
    await s.shown('调用 zz_probe，运行中');
    const snapshot = s.holdSnapshot();
    await s.resync();
    await snapshot.entered;
    s.releaseProbe();
    await vi.waitFor(() => expect(s.replies).toEqual(['<收尾>']));
    await settle();
    snapshot.release();
    await s.shown('<收尾>');
    await settle();
    expect(s.frame()).toMatch(/调用 zz_probe，\d+\.\d 秒/);
    expect(s.frame()).not.toContain('运行中');
    expect(linesWith(s.lines(), '<收尾>'), s.frame()).toHaveLength(1);
  });

  it('重新订阅时快照整份换掉聊天区里的条目：之前那一轮的回复与工具行各只有一份', async () => {
    const s = await setup(n => [calls(call('c1', PROBE)), { content: '<第一轮>' }, { content: '<第二轮>' }][n - 1]);
    await s.say('<跑一个>');
    await s.shown('<第一轮>');
    await s.resync();
    // 发出之前等重新订阅落定：之后到的第二轮说明快照已经到了
    await s.say('<再来>');
    await s.shown('<第二轮>');
    await settle();
    expect(linesWith(s.lines(), '<第一轮>'), s.frame()).toHaveLength(1);
    expect(linesWith(s.lines(), /调用 zz_probe/)).toHaveLength(1);
  });

  it('未读计数：不在聊天页时她每段有字的回复计一次，工具调用、增量与更新不计', async () => {
    const s = await setup(n =>
      n === 1 ? { content: '<一段>', toolCalls: [call('c1', PROBE)] } : { content: '<二段>' },
    );
    const held = s.model.hold(1);
    await s.say('<开一轮>');
    await held.entered;
    await s.ctrl('g');
    held.release();
    await vi.waitFor(() => expect(s.frame()).toContain('CHAT(2)'));
    await settle();
    expect(s.frame()).toContain('CHAT(2)');
  });

  it('帮助页列出 Ctrl+O', async () => {
    const s = await setup(() => ({ content: '' }));
    await s.ctrl('g');
    expect(s.frame()).toMatch(/Ctrl\+O\s+连续的工具调用：全部展开 \/ 全部收起/);
  });
});
