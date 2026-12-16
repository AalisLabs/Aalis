import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { type CheckResult, type CheckSpec, doctor } from '../../packages/api-doctor/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import {
  type ExecResult,
  type ProcessService,
  processService,
  type SpawnHandle,
  type SpawnOptions,
} from '../../packages/api-process/src/index.js';
import { trigger } from '../../packages/api-trigger/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import layaPlugin from '../../packages/plugin-trigger-laya/src/index.js';
import { type Sidecar, sidecarTarget, superviseSidecar } from '../../packages/plugin-trigger-laya/src/sidecar.js';
import {
  defineTexts,
  localize,
  resolveText,
  TextError,
  type TextRef,
  toSource,
} from '../../packages/schema-i18n/src/index.js';
import { DefaultLogger, type LogEntry, LogHub } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { phaseData } from '../fixtures/inbound-phase.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// plugin-trigger-laya 的托管侧车（sidecar.ts）：启动侧车进程的参数、就绪行、退出后退避重启、首次启动侧车进程前地址已被占用、
// 没有 process 服务、启动超时、停止即中止 spawn 的 signal 并等它退出。process 服务是假的（不启动真进程），时钟用假时钟；
// 插件何时启动侧车用内存里的网络替身验证，实际 HTTP 请求见 trigger-laya.test.ts「托管侧车」。
// ════════════════════════════════════════════════════════════

const DIR = '/opt/laya/listener-sidecar';

/** 一个假子进程：stdout / stderr 可写入，exit() 让 wait() 落定；kill 只记下信号，由用例决定何时退出 */
interface FakeChild {
  cmd: string;
  args: readonly string[];
  opts?: SpawnOptions;
  stdout: PassThrough;
  stderr: PassThrough;
  signals: NodeJS.Signals[];
  exit(code: number | null, signal?: NodeJS.Signals): void;
  fail(err: Error): void;
  ready(extra?: Record<string, unknown>): void;
}

function fakeProcess() {
  const children: FakeChild[] = [];
  const service: ProcessService = {
    spawn(cmd, args, opts) {
      const done = deferred<ExecResult>();
      const child: FakeChild = {
        cmd,
        args,
        opts,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        signals: [],
        exit: (code, signal = undefined) => done.resolve({ code, signal: signal ?? null, stdout: '', stderr: '' }),
        fail: err => done.reject(err),
        ready: extra =>
          child.stdout.write(
            `${JSON.stringify({ ready: true, version: 'v-sc', port: 17878, pid: 4242, startup_s: 10.8, ...extra })}\n`,
          ),
      };
      children.push(child);
      const handle: SpawnHandle = {
        pid: 4242,
        stdin: null,
        stdout: child.stdout,
        stderr: child.stderr,
        wait: () => done.promise,
        kill: signal => {
          child.signals.push(signal ?? 'SIGTERM');
          return true;
        },
        unref: () => {},
      };
      return handle;
    },
    execFile: () => Promise.reject(new Error('unused')),
    makeTempDir: () => Promise.reject(new Error('unused')),
    readExternalFile: () => Promise.reject(new Error('unused')),
  };
  return { service, children };
}

interface Harness {
  sc: Sidecar;
  children: FakeChild[];
  logs: Array<[level: string, msg: string]>;
  /** 退出原因的原文与是否新一轮故障 */
  exits: Array<[reason: string, newRound: boolean]>;
  /** 退出原因（文字对象） */
  reasons: TextRef[];
  /** signal 是最近一次探测收到的中止信号 */
  probe: { taken: boolean; calls: number; signal?: AbortSignal };
  /** 启动侧车进程时给出的 process 服务；置为 undefined 模拟缺席 */
  current: { process: ProcessService | undefined };
}

function start(opts: { taken?: boolean; process?: ProcessService | null } = {}): Harness {
  const fake = fakeProcess();
  const h = {
    children: fake.children,
    logs: [] as Array<[string, string]>,
    exits: [] as Array<[string, boolean]>,
    reasons: [] as TextRef[],
    probe: { taken: opts.taken ?? false, calls: 0 },
    current: { process: opts.process === null ? undefined : (opts.process ?? fake.service) },
  } as Harness;
  h.sc = superviseSidecar({
    process: {
      get present() {
        return h.current.process !== undefined;
      },
      get use() {
        return h.current.process!;
      },
    },
    dir: DIR,
    port: 17878,
    probe: async signal => {
      h.probe.calls++;
      h.probe.signal = signal;
      return h.probe.taken;
    },
    log: {
      info: m => h.logs.push(['info', m]),
      warn: m => h.logs.push(['warn', m]),
      debug: m => h.logs.push(['debug', m]),
    },
    onExit: (reason, newRound) => {
      h.exits.push([toSource(reason), newRound]);
      h.reasons.push(reason);
    },
  });
  return h;
}

const infos = (h: Harness) => h.logs.filter(([l]) => l === 'info').map(([, m]) => m);

/** 让 probe → spawn 这段异步走完 */
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('托管侧车：被选中后按需启动', () => {
  const rule = definePlugin({
    name: 'rule',
    uses: { provide },
    apply({ provide }) {
      provide.use(trigger, { label: '规则' }, { priority: 0 });
    },
  });

  async function setup({
    withMemory = true,
    history = async (): Promise<never[]> => [],
    score = async () => Response.json({ logit: 1, threshold: 0 }),
  } = {}) {
    const hub = new LogHub();
    const logs: LogEntry[] = [];
    hub.onEntry(entry => logs.push(entry));
    const app = new App({ logger: new DefaultLogger('app', 'debug', hub) });
    const { service, children } = fakeProcess();
    onTestFinished(() => {
      const stopping = app.stop();
      for (const child of children) child.exit(null, 'SIGTERM');
      return stopping;
    });
    await registerHubs(app);
    const host = app.bind({ provide, hooks, services });
    host.provide.use(processService, service);
    if (withMemory) host.provide.use(memory, { getFullHistory: history } as never);
    const archived: string[] = [];
    host.provide.use(messageArchive, {
      async archiveIncoming(message: IncomingMessage) {
        archived.push(message.content);
      },
    } as never);
    const requests: string[] = [];
    host.provide.use(network, {
      async fetchFixed(_caller: string, url: string, init?: RequestInit) {
        const path = new URL(url).pathname;
        requests.push(`${init?.method ?? 'GET'} ${path}`);
        if (path === '/health') return new Response(null, { status: 503 });
        return score();
      },
    } as never);
    let check: CheckSpec | undefined;
    host.provide.use(doctor, {
      registerCheck(spec: CheckSpec) {
        check = spec;
        return () => {};
      },
    } as never);
    await app.plugins.register(layaPlugin, { sidecarDir: DIR });
    await settle();
    expect(host.services.use.all(trigger)[0]?.contextId).toBe(layaPlugin.name);
    const send = async (extra: Partial<IncomingMessage> = {}) => {
      const message = {
        platform: 'test',
        sessionType: 'group',
        sessionId: 'group',
        userId: '1',
        selfId: '2',
        content: '早',
        ...extra,
      };
      const reached = await host.hooks.use.run('inbound:trigger', phaseData(message));
      await settle();
      return reached;
    };
    const diagnose = async () => (await check!.run()) as CheckResult;
    return { app, host, children, requests, archived, logs, send, diagnose };
  }

  it('查询历史期间退出，退避中按后备判定且不发评分请求', async () => {
    const history = deferred<never[]>();
    const started = deferred();
    const { children, requests, send } = await setup({
      history: () => {
        started.resolve();
        return history.promise;
      },
    });
    await send();
    children[0].ready();
    const pending = send();
    await started.promise;
    children[0].exit(1);
    await settle();
    history.resolve([]);
    expect(await pending).toBe(false);
    expect(requests).toEqual(['GET /health']);
  });

  async function openCircuitWithPendingRequest(options: Parameters<typeof setup>[0]) {
    const { children, send } = await setup(options);
    await send();
    children[0].ready();
    const pending = send({ sessionId: 'slow' });
    await settle();
    for (const sessionId of ['a', 'b', 'c', 'open']) await send({ sessionId });
    return { pending, send };
  }

  it.each([29_999, 30_000])('取完历史时熔断已过 %i 毫秒，按此刻是否到期决定是否评分', async elapsed => {
    const history = deferred<never[]>();
    const score = vi.fn(async () => new Response(null, { status: 503 }));
    const { pending } = await openCircuitWithPendingRequest({
      history: vi.fn(async () => []).mockReturnValueOnce(history.promise),
      score,
    });
    expect(score).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(elapsed);
    history.resolve([]);
    await pending;
    expect(score).toHaveBeenCalledTimes(elapsed < 30_000 ? 3 : 4);
  });

  it.each([422, 413, 200])('熔断前发出的请求迟到返回 %i 时只有成功判定能提前解除熔断', async status => {
    const slow = deferred<Response>();
    const score = vi.fn(async () => new Response(null, { status: 503 })).mockReturnValueOnce(slow.promise);
    const { pending, send } = await openCircuitWithPendingRequest({ score });
    expect(score).toHaveBeenCalledTimes(4);
    slow.resolve(Response.json(status === 200 ? { logit: 1, threshold: 0 } : { code: 'bad_text' }, { status }));
    await pending;
    await vi.advanceTimersByTimeAsync(29_999);
    await send();
    expect(score).toHaveBeenCalledTimes(status === 200 ? 5 : 4);
    await vi.advanceTimersByTimeAsync(1);
    await send();
    expect(score).toHaveBeenCalledTimes(status === 200 ? 6 : 5);
  });

  it.each(['响应', '异常', '成功'])('上一进程的迟到%s不改变当前进程的熔断计数', async kind => {
    const gate = deferred();
    let delayed = true;
    const score = vi.fn(async () => {
      if (delayed) {
        await gate.promise;
        if (kind === '异常') throw new Error('断开');
        if (kind === '成功') return Response.json({ logit: 1, threshold: 0 });
      }
      return new Response(null, { status: 503 });
    });
    const { children, send } = await setup({ score });
    await send();
    children[0].ready();
    const pending = [send(), send(), send()];
    await settle();
    expect(score).toHaveBeenCalledTimes(3);
    children[0].exit(1);
    await vi.advanceTimersByTimeAsync(1001);
    children[1].ready();
    delayed = false;
    await send();
    await send();
    gate.resolve();
    await Promise.all(pending);
    await send();
    await send();
    expect(score).toHaveBeenCalledTimes(6);
  });

  it.each([
    ['{"logit":"1","threshold":0}', '响应的 logit 不是有限数'],
    ['{"logit":1e999,"threshold":0}', '响应的 logit 不是有限数'],
    ['{"logit":1,"threshold":"0"}', '阈值不是有限数'],
  ])('侧车评分 %s 不能触发回复，连续三次按对应字段报告故障', async (body, reason) => {
    const { children, send, logs } = await setup({ score: async () => new Response(body) });
    await send();
    children[0].ready();
    for (let i = 0; i < 3; i++) expect(await send()).toBe(false);
    expect(logs.find(entry => entry.level === 'error')?.message).toContain(reason);
  });

  it('首批消息并发到达时只启动一次，只回点名，诊断不重复探活', async () => {
    const { children, requests, archived, logs, send, diagnose } = await setup();
    const mention = { content: '<at self id="2">助手</at> 在吗' };
    expect(await Promise.all([send(), send(mention)])).toEqual([false, true]);
    expect(archived).toEqual(['早']);
    expect(logs.find(e => e.message.startsWith('[laya] 判定 |'))?.message).toContain('后备判定=侧车启动中');
    expect(logs.filter(e => e.level === 'error')).toEqual([]);
    expect(children).toHaveLength(1);
    await diagnose();
    expect(requests).toEqual(['GET /health']);
  });

  it('高优先级插件随后登记并接管，没有消息就不启动侧车', async () => {
    const { app, host, children, requests } = await setup();
    await app.plugins.register(rule);
    await settle();
    expect(host.services.use.all(trigger)[0]?.contextId).toBe(rule.name);
    expect(children).toHaveLength(0);
    expect(requests).toEqual([]);
  });

  it('切走又立即切回，首条消息不问正在停的旧侧车，旧进程退出后才启动新的', async () => {
    const { app, host, children, requests, send } = await setup();
    host.services.use.prefer(trigger, layaPlugin.name);
    await app.plugins.register(rule);
    await send();
    children[0].ready();
    await settle();
    host.services.use.prefer(trigger, rule.name);
    host.services.use.prefer(trigger, layaPlugin.name);
    expect(await send()).toBe(false);
    expect(children[0].opts?.signal?.aborted).toBe(true);
    expect(children).toHaveLength(1);
    children[0].exit(null, 'SIGTERM');
    await settle();
    expect(children).toHaveLength(2);
    expect(requests).toEqual(['GET /health', 'GET /health']);
  });

  it('旧进程退出前再次切走，不把排队的启动请求带到下次生效', async () => {
    const { app, host, children, requests, send } = await setup();
    await send();
    await app.plugins.register(rule);
    host.services.use.prefer(trigger, layaPlugin.name);
    await send();
    host.services.use.prefer(trigger, rule.name);
    host.services.use.prefer(trigger, layaPlugin.name);
    children[0].exit(null, 'SIGTERM');
    await settle();
    expect(children).toHaveLength(1);
    expect(requests).toEqual(['GET /health']);
  });

  it.each([
    ['没有机器人账号', true, { selfId: undefined }],
    ['memory 缺席', false, {}],
  ] as const)('%s时直接按后备判定，不启动侧车', async (reason, withMemory, extra) => {
    const { children, requests, logs, send } = await setup({ withMemory });
    expect(await send(extra)).toBe(false);
    expect(logs.some(e => e.message.includes(`后备判定=${reason}`))).toBe(true);
    expect(children).toHaveLength(0);
    expect(requests).toEqual([]);
  });

  it('切走时停掉侧车，切回后熔断期内不启动，熔断到期后的首条才重新启动', async () => {
    const { app, host, children, requests, send } = await setup({
      score: async () => Response.json({ logit: 1, threshold: 0 }, { status: 500 }),
    });
    await send();
    children[0].ready();
    await settle();
    for (let i = 0; i < 3; i++) await send();
    await app.plugins.register(rule);
    await settle();
    expect(children[0].opts?.signal?.aborted).toBe(true);
    children[0].exit(null, 'SIGTERM');
    await settle();
    host.services.use.prefer(trigger, layaPlugin.name);
    await settle();
    expect(await send()).toBe(false);
    expect(requests).toEqual(['GET /health', ...Array(3).fill('POST /v1/score')]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(children).toHaveLength(1);
    expect(await send()).toBe(false);
    expect(children).toHaveLength(2);
    expect(requests.at(-1)).toBe('GET /health');
  });

  it('等待首次判定时诊断报 ok，说明启动时机，不探 /health', async () => {
    const { children, requests, diagnose } = await setup();
    const result = await diagnose();
    expect(result.level).toBe('ok');
    expect(toSource(result.message)).toBe('Laya 触发判定生效中：首次需要判定消息时才启动侧车');
    expect(localize(result.message, text => resolveText(text, ['en']))).toBe(
      'Laya trigger judging is in effect: the sidecar starts when the first message needs judging',
    );
    expect(requests).toEqual([]);
    expect(children).toHaveLength(0);
  });
});

describe('托管侧车：启动进程与就绪', () => {
  it('首次启动侧车进程前探地址的请求接停止：停掉侧车时交给探测的信号随之中止', async () => {
    const h = start();
    expect(h.probe.signal?.aborted).toBe(false);
    await h.sc.stop();
    expect(h.probe.signal?.aborted).toBe(true);
  });

  it('按侧车目录的布局启动侧车进程：venv 的 python 以 -I 运行、模型取 models/current、端口与父进程 pid 作参数，工作目录是侧车目录', async () => {
    const h = start();
    expect(h.children, '先探地址，探完才启动侧车进程').toHaveLength(0);
    await settle();
    expect(h.children).toHaveLength(1);
    const [c] = h.children;
    expect(c.cmd).toBe(`${DIR}/.venv-run/bin/python`);
    expect(c.args).toEqual([
      '-I',
      '-u',
      `${DIR}/laya_listener.py`,
      '--model-dir',
      `${DIR}/models/current`,
      '--port',
      '17878',
      '--parent-pid',
      String(process.pid),
    ]);
    expect(c.opts?.cwd).toBe(DIR);
    expect(c.opts?.maxBuffer, 'wait() 只用退出码，不替常驻进程暂存输出').toBe(1);
    expect(h.sc.state).toMatchObject({ kind: 'starting', restarts: 0 });
    expect(infos(h)).toEqual([`[laya] 正在启动侧车进程（${DIR}，端口 17878），就绪前按后备判定只回点名`]);
  });

  it('就绪行 → ready；就绪行之外的输出记 debug；就绪行跨块到达也认；多出的就绪行不重复记', async () => {
    const h = start();
    await settle();
    const [c] = h.children;
    c.stderr.write('{"event": "selftest_ok", "version": "v-sc"}\n');
    const line = Buffer.from(`${JSON.stringify({ ready: true, version: '甲', startup_s: 10.8 })}\n`);
    const split = line.indexOf('甲') + 1;
    c.stdout.write(line.subarray(0, split));
    await settle();
    expect(h.sc.state.kind).toBe('starting');
    c.stdout.write(line.subarray(split));
    await settle();
    expect(h.sc.state).toEqual({ kind: 'ready' });
    expect(h.logs).toContainEqual(['debug', '[laya] 侧车: {"event": "selftest_ok", "version": "v-sc"}']);
    c.ready();
    c.stdout.write('{"ready": true}\n');
    await settle();
    expect(infos(h).filter(m => m.startsWith('[laya] 侧车就绪'))).toEqual(['[laya] 侧车就绪（版本 甲，启动 10.8s）']);
  });

  const limit = 64 * 1024;
  const ready = '{"ready":true}';

  it('超长行的后缀和截断后碰巧完整的前缀都不算就绪，下一行仍可就绪', async () => {
    const h = start();
    await settle();
    const { stdout } = h.children[0];
    stdout.write(' '.repeat(limit));
    stdout.write('invalid');
    stdout.write(`${ready}\n`);
    expect(h.sc.state.kind).toBe('starting');
    stdout.write(`${ready.padEnd(limit)}x\n`);
    expect(h.sc.state.kind).toBe('starting');
    stdout.write(`\n${ready.padStart(limit)}\n`);
    expect(h.sc.state.kind).toBe('ready');
  });

  it('标准输出结束时没有换行的就绪标记不算完整的一行', async () => {
    const h = start();
    await settle();
    h.children[0].stdout.end(ready);
    await settle();
    expect(h.sc.state.kind).toBe('starting');
  });

  const line = 'x'.repeat(limit) + 'y'.repeat(limit);
  const [first, rest] = [line.slice(0, 70_000), line.slice(70_000)];
  it.each([
    ['空行后整行到达', [`\n${line}\n`]],
    ['换行单独到达', [first, rest, '\n']],
    ['换行随末块到达', [first, `${rest}\n`]],
    ['末尾没有换行', [line]],
  ] as const)('超长标准错误只保留开头 64K 字符，%s', async (_mode, chunks) => {
    const h = start();
    await settle();
    const { stderr } = h.children[0];
    for (const chunk of chunks) stderr.write(chunk);
    stderr.end();
    await settle();
    expect(h.logs.filter(([level]) => level === 'debug')).toEqual([['debug', `[laya] 侧车: ${line.slice(0, limit)}`]]);
  });

  it('首次启动侧车进程前地址上已有侧车在答 /health：不启动、不记「正在启动侧车进程」，记 warn，状态为 external', async () => {
    const h = start({ taken: true });
    await settle();
    expect(h.children).toHaveLength(0);
    expect(h.sc.state).toEqual({ kind: 'external' });
    expect(infos(h)).toEqual([]);
    expect(h.logs.filter(([l]) => l === 'warn').map(([, m]) => m)).toEqual([
      '[laya] 侧车端口 17878 上已有侧车在运行（系统服务或手动启动的），本插件不启动侧车进程，直接使用它；要改由本插件托管，' +
        '先停掉它（系统服务要卸载，直接结束进程会被系统重新启动），再重启 Aalis 或把 trigger 偏好切走再切回',
    ]);
    await h.sc.stop();
    expect(infos(h), '没启动过侧车进程，停止时不记「已停掉」').toEqual([]);
  });
});

describe('托管侧车：退出与重启', () => {
  it('意外退出：原因带退出码的含义与标准错误最后一行，1s、2s、4s…翻倍重启，封顶 60s；重启不再探地址', async () => {
    const h = start();
    await settle();
    h.children[0].stderr.write('{"event": "self_heal_exit", "failures": 3, "code": 4}\n');
    await settle();
    h.children[0].exit(4);
    await settle();
    expect(h.exits).toEqual([
      [
        '侧车退出（退出码 4，自愈退出：推理连续失败；标准错误最后一行：{"event": "self_heal_exit", "failures": 3, "code": 4}），' +
          '1s 后重启',
        true,
      ],
    ]);
    expect(h.sc.state).toMatchObject({ kind: 'waiting', restarts: 1 });

    await vi.advanceTimersByTimeAsync(999);
    expect(h.children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.children).toHaveLength(2);
    expect(h.probe.calls, '只在首次启动侧车进程前探地址').toBe(1);
    expect(h.sc.state).toMatchObject({ kind: 'starting', restarts: 1 });

    // 一直启动失败：间隔 2、4、8、16、32、60、60，都属同一轮故障
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      h.children.at(-1)?.exit(2);
      await settle();
      delays.push(Number(/(\d+)s 后重启$/.exec(h.exits.at(-1)?.[0] ?? '')?.[1]));
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(delays).toEqual([2, 4, 8, 16, 32, 60, 60]);
    expect(h.exits.slice(1).every(([, newRound]) => !newRound)).toBe(true);
    expect(h.exits.at(-1)?.[0]).toContain('退出码 2，启动失败：加载模型或金样自检没过，或参数、脚本有误');
    // 早先退出的进程不再挨启动超时的 SIGKILL（计时器随退出清掉）
    expect(h.children.slice(0, -1).map(c => c.signals)).toEqual(h.children.slice(0, -1).map(() => []));

    h.children.at(-1)?.ready();
    await settle();
    expect(infos(h)).toContain('[laya] 侧车就绪（版本 v-sc，启动 10.8s，连续退出 8 次后重启成功）');
  });

  it('就绪后稳定运行满 60s 再退出：算新一轮故障（newRound），间隔回到 1s；不满 60s 的接着翻倍', async () => {
    const h = start();
    await settle();
    h.children[0].exit(3);
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    h.children[1].ready();
    await settle();
    await vi.advanceTimersByTimeAsync(59_000);
    h.children[1].exit(4);
    await settle();
    expect(h.exits.at(-1), '只跑了 59s').toEqual([expect.stringMatching(/2s 后重启$/), false]);

    await vi.advanceTimersByTimeAsync(2_000);
    h.children[2].ready();
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    h.children[2].exit(4);
    await settle();
    expect(h.exits.at(-1), '稳定 60s').toEqual([expect.stringMatching(/1s 后重启$/), true]);
    expect(h.sc.state).toMatchObject({ kind: 'waiting', restarts: 1 });
  });

  it('被信号终止、启动侧车进程失败（wait 拒绝、spawn 抛错）都按意外退出重启', async () => {
    const h = start();
    await settle();
    h.children[0].exit(null, 'SIGSEGV');
    await settle();
    expect(h.exits.at(-1)?.[0]).toBe('侧车退出（被信号 SIGSEGV 终止），1s 后重启');
    expect(resolveText(h.reasons.at(-1) as TextRef, ['en']), '诊断里按读者语言').toBe(
      'the sidecar exited (terminated by signal SIGSEGV), restarting in 1s',
    );
    await vi.advanceTimersByTimeAsync(1_000);
    h.children[1].fail(new Error('spawn ENOENT'));
    await settle();
    expect(h.exits.at(-1)?.[0]).toBe('启动侧车进程失败（spawn ENOENT），2s 后重启');

    const throwing = start({
      process: {
        ...fakeProcess().service,
        spawn: () => {
          throw new TypeError('bad cwd');
        },
      },
    });
    await settle();
    expect(throwing.exits).toEqual([['启动侧车进程失败（bad cwd），1s 后重启', true]]);
    await throwing.sc.stop();
  });

  it('启动侧车进程失败的错误带文字对象（TextError，spawn 抛出与 wait 拒绝）：诊断里按读者语言', async () => {
    const denied = defineTexts({
      ns: '@zz/laya-spawn',
      language: 'zh-CN',
      source: { denied: '不允许拉起' } as const,
      locales: { en: { denied: 'not allowed' } },
    })('denied');
    const fake = fakeProcess();
    let throwing = true;
    const h = start({
      process: {
        ...fake.service,
        spawn: (cmd, args, opts) => {
          if (throwing) throw new TextError(denied);
          return fake.service.spawn(cmd, args, opts);
        },
      },
    });
    await settle();
    throwing = false;
    await vi.advanceTimersByTimeAsync(1_000);
    fake.children[0].fail(new TextError(denied));
    await settle();
    expect(h.reasons.map(reason => resolveText(reason, ['en']))).toEqual([
      'launching the sidecar failed (not allowed), restarting in 1s',
      'launching the sidecar failed (not allowed), restarting in 2s',
    ]);
    await h.sc.stop();
  });

  it('启动侧车进程时没有 process 服务：按启动失败处理、退避重试，服务回来后的下一次重试照常启动侧车进程', async () => {
    const h = start({ process: null });
    await settle();
    expect(h.exits).toEqual([['process 服务缺席，无法启动侧车进程，1s 后重启', true]]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.exits.at(-1)).toEqual(['process 服务缺席，无法启动侧车进程，2s 后重启', false]);
    const later = fakeProcess();
    h.current.process = later.service;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(later.children).toHaveLength(1);
    expect(h.sc.state).toMatchObject({ kind: 'starting', restarts: 2 });
    const stopping = h.sc.stop();
    later.children[0].exit(null, 'SIGTERM');
    await stopping;
  });

  it('120s 内没有就绪：SIGKILL，按启动超时重启', async () => {
    const h = start();
    await settle();
    await vi.advanceTimersByTimeAsync(119_999);
    expect(h.children[0].signals).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.children[0].signals).toEqual(['SIGKILL']);
    h.children[0].ready();
    expect(h.sc.state.kind).toBe('starting');
    h.children[0].exit(null, 'SIGKILL');
    await settle();
    expect(h.exits).toEqual([['侧车退出（启动超时：120s 内没有就绪），1s 后重启', true]]);
  });

  it('标准错误末行没有换行也作为退出原因', async () => {
    const h = start();
    await settle();
    h.children[0].stderr.end('loading\nmodel missing');
    await settle();
    h.children[0].exit(1);
    await settle();
    expect(h.exits[0][0]).toContain('model missing');
  });

  it('就绪后不再有启动超时', async () => {
    const h = start();
    await settle();
    h.children[0].ready();
    await settle();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.children[0].signals).toEqual([]);
    expect(h.sc.state.kind).toBe('ready');
  });
});

describe('托管侧车：停止', () => {
  it('停止就是中止 spawn 的 signal：等到退出才返回并记「已停掉」；自己不发信号，之后不重启、不回调', async () => {
    const h = start();
    await settle();
    h.children[0].ready();
    await settle();
    const signal = h.children[0].opts?.signal;
    expect(signal?.aborted).toBe(false);
    let stopped = false;
    const stopping = h.sc.stop().then(() => {
      stopped = true;
    });
    expect(signal?.aborted).toBe(true);
    expect(h.sc.state).toEqual({ kind: 'stopped' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(stopped, '侧车还没退出').toBe(false);
    h.children[0].exit(null, 'SIGTERM');
    await stopping;
    expect(infos(h).at(-1)).toBe('[laya] 已停掉侧车');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.children[0].signals, '先 SIGTERM、宽限后 SIGKILL 归 process 服务的中止').toEqual([]);
    expect(h.children).toHaveLength(1);
    expect(h.exits).toEqual([]);
    await h.sc.stop(); // 可重复调用
    expect(infos(h).filter(m => m === '[laya] 已停掉侧车')).toHaveLength(1);
  });

  it('等重启期间停止：取消重启；探地址期间停止：不启动侧车进程；两者都没有子进程，不记「已停掉」', async () => {
    const waiting = start();
    await settle();
    waiting.children[0].exit(4);
    await settle();
    await waiting.sc.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(waiting.children).toHaveLength(1);
    expect(infos(waiting)).not.toContain('[laya] 已停掉侧车');

    const probing = start();
    await probing.sc.stop();
    await settle();
    expect(probing.children).toHaveLength(0);
    expect(probing.sc.state).toEqual({ kind: 'stopped' });
    expect(infos(probing)).toEqual([]);
  });
});

describe('托管的目标', () => {
  it('侧车目录须为绝对路径；地址须为 http://127.0.0.1:<端口>（不带路径），端口取自地址', () => {
    expect(sidecarTarget(DIR, 'http://127.0.0.1:17878')).toEqual({ dir: DIR, port: 17878 });
    expect(sidecarTarget(DIR, 'http://127.0.0.1:17878/')).toEqual({ dir: DIR, port: 17878 });
    expect(toSource(sidecarTarget('models/listener-sidecar', 'http://127.0.0.1:17878'))).toEqual({
      problem: 'sidecarDir 须为绝对路径（当前：models/listener-sidecar）',
    });
    for (const endpoint of [
      'http://localhost:17878',
      'http://127.0.0.1',
      'http://127.0.0.1:0',
      'http://127.0.0.1:17878/prefix',
      'https://127.0.0.1:17878',
      'not a url',
    ]) {
      expect(toSource(sidecarTarget(DIR, endpoint)), endpoint).toEqual({
        problem: `托管侧车时侧车地址须为 http://127.0.0.1:<端口>（不带路径），侧车只监听本机、端口取自这里（当前：${endpoint}）`,
      });
    }
  });
});
