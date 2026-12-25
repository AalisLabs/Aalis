import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import flowControlPlugin from '../../packages/plugin-flow-control/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import { buildInputMiddleware } from '../../packages/plugin-media/src/input-middleware.js';
import { type MediaConfigResolved, MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import layaPlugin from '../../packages/plugin-trigger-laya/src/index.js';
import policyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { pngMediaRuntime, recognitionCaps } from '../fixtures/service-ref.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 附件识别整条链：图一到就开始识别，同一条消息只识别一次
//
// 群里的话过了指令相位交给 agent 的 arrive，存档一到就记下它时就开始识别附件，装的是哪种触发插件都一样。用模型判定的
// 触发插件（Laya）判带图的一句之前等这句的识别落定，看了内容再判，没有上限；按规则判定的（trigger-policy）不看内容，
// 判定前不等。判定与归档对同一个消息对象调 processMessage，media 挂在输入阶段的中间件也取这条的处理，按对象记忆命中这次
// 识别（在途则等它），整条链只识别一次。被判定或流控吞掉的，结论一出钩子就返回，同一个会话后到的话随即往下走；这一句的那一条在识别落定后
// 由存档补上描述、发一次入站已归档。
//
// 真实插件：gateway + flow-control + 触发插件 + message-archive（内存 memory 与 storage）；侧车是本地假服务。
// media 是真实的 MediaServiceImpl，识别模型换成可卡住的替身；agent 替身照真实 agent 在群里的做法，arrive 经存档一到就记，
// handleMessage 先跑 media 输入阶段的中间件、再归档。每个用例用不同的图片 URL，避开描述缓存。
// ════════════════════════════════════════════════════════════

const AT = '<at self id="10000">Aalis</at> ';
const SESSION = 'onebot:10000:group:20001';

const groupMsg = (content: string, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
  content,
  platform: 'onebot',
  sessionType: 'group',
  sessionId: SESSION,
  selfId: '10000',
  groupId: '20001',
  userId: '30001',
  nickname: '甲',
  ...extra,
});

const imageMsg = (name: string): IncomingMessage =>
  groupMsg('看图', {
    attachments: [{ kind: 'image', data: `data:/images/onebot_10000_group_20001/onebot/${name}.jpg` }],
  });

const silent = { info: () => {}, debug: () => {}, warn: () => {} } as unknown as Logger;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** 让出若干轮事件循环：判定之后的归档、识别启动都在微任务与 I/O 回调里 */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>(r => setImmediate(r));
}

/** 轮询到条件成立或超时，返回条件的最终值 */
async function eventually(cond: () => boolean, ms = 1000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(5);
  return cond();
}

const booted: App[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const app of booted.splice(0)) await app.stop();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>(r => s.close(() => r()));
  }
});

/** 假侧车：每次打分记下当前消息（cur），按 speak 回 logit ±3（阈值 0） */
async function startSidecar(speak: boolean) {
  const state = { url: '', curs: [] as string[] };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'POST')
        state.curs.push((JSON.parse(Buffer.concat(chunks).toString('utf8')) as { cur: string }).cur);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ logit: speak ? 3 : -3, threshold: 0, version: 'v-test' }));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return state;
}

/**
 * trigger 选装哪种触发插件（缺省 Laya）：Laya 按 speak 判；trigger-policy 按固定间隔计数（缺省每 100 条，interval 可改），点名的回、
 * 别的到数才回。测试宿主在判定相位登记的中间件排在触发插件之前（宿主的位次在插件之前）
 */
async function setup(opts: {
  speak?: boolean;
  flow?: Record<string, unknown>;
  trigger?: 'laya' | 'policy';
  interval?: number;
  /** media 的「生成图片描述」：缺省开 */
  recognizeOnArrival?: boolean;
}) {
  const app = new App({ logger: silentLogger() });
  booted.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, gateway, messageArchive, memory });
  host.provide.use(storage, memoryStorage(new Map()));

  // 识别模型替身：放行闸门前不返回，记调用次数
  const vision = { calls: 0, gate: deferred() };
  const cfg = {
    recognitionTimeoutMs: 60_000,
    vision: {
      recognizeOnArrival: opts.recognizeOnArrival ?? true,
      background: true,
      maxTokens: 300,
      prompt: '',
    },
    audio: { mode: 'disabled' },
    video: { mode: 'disabled' },
    animatedImage: { maxFrames: 4 },
    contextHistory: { enabled: false, maxMessages: 0 },
  } as unknown as MediaConfigResolved;
  pngMediaRuntime();
  const caps = recognitionCaps(silent, {
    see: async () => {
      vision.calls++;
      await vision.gate.promise;
      return '一只橘猫';
    },
  });
  const svc = new MediaServiceImpl(caps, cfg);
  host.provide.use(media, svc);

  const preprocess = buildInputMiddleware(svc);
  const entered: IncomingMessage[] = [];
  host.provide.use(agent, {
    abort: () => false,
    arrive: (msg: IncomingMessage) => host.messageArchive.use.recordArrival(msg),
    async handleMessage(msg: IncomingMessage) {
      entered.push(msg);
      await preprocess({ message: msg, signal: new AbortController().signal }, async () => {
        await host.messageArchive.use.archiveIncoming(msg);
      });
    },
  } as never);

  const archived: string[] = [];
  host.events.use.on('inbound:message:archived', ({ archivedMessage }) => {
    archived.push(archivedMessage.content ?? '');
  });

  const sidecar = await startSidecar(opts.speak ?? true);

  const trigger = opts.trigger === 'policy' ? policyPlugin : layaPlugin;
  const plugins = [memoryInMemory, messageArchivePlugin, gatewayPlugin, flowControlPlugin, trigger];
  await app.plugins.register(memoryInMemory, {});
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(gatewayPlugin, {});
  await app.plugins.register(flowControlPlugin, opts.flow ?? {});
  await registerNetwork(app);
  if (opts.trigger === 'policy')
    await app.plugins.register(policyPlugin, { intervalMode: 'fixed', fixedInterval: opts.interval ?? 100 });
  else await app.plugins.register(layaPlugin, { endpoint: sidecar.url, externalSidecar: true });
  // 激活闸：required 依赖缺席时插件停在 pending 而不报错，不核状态会让整组用例伪装成绿
  for (const p of plugins) {
    const state = app.plugins.getPlugin(p.name)?.state;
    if (state !== 'active') throw new Error(`${p.name} 未激活（state=${state}）`);
  }

  /** 判定相位里、轮到触发插件之前卡住这一条：reached 在它卡住时落定，release 放它往下走 */
  const holdBeforeTrigger = (message: IncomingMessage) => {
    const reached = deferred();
    const gate = deferred();
    host.hooks.use.middleware('inbound:trigger', async (data, next) => {
      if (data.message === message) {
        reached.resolve();
        await gate.promise;
      }
      await next();
    });
    return { reached: reached.promise, release: () => gate.resolve() };
  };

  return {
    vision,
    entered,
    archived,
    curs: sidecar.curs,
    holdBeforeTrigger,
    history: () => host.memory.use.getFullHistory(SESSION, Infinity),
    send: (msg: IncomingMessage) => host.gateway.use.ingressMessage(msg),
    reply: () =>
      host.gateway.use.dispatchOutbound({ content: '好的', sessionId: SESSION, platform: 'onebot', source: 'agent' }),
  };
}

describe('图一到就开始识别', () => {
  it.each([
    'laya',
    'policy',
  ] as const)('判定相位还没轮到触发插件（%s）时，这条的图已在识别；整条链只识别一次', async trigger => {
    const h = await setup({ trigger, speak: false });
    const msg = imageMsg(`chain-arrival-${trigger}`);
    const held = h.holdBeforeTrigger(msg);

    const pending = h.send(msg);
    await held.reached;
    expect(await eventually(() => h.vision.calls === 1), '记进聊天记录时就开始识别').toBe(true);

    held.release();
    h.vision.gate.resolve();
    await pending;
    await flush();
    expect(h.vision.calls).toBe(1);
    expect(h.archived).toHaveLength(1);
    expect(h.archived[0]).toContain('一只橘猫');
  });
});

describe('用模型判定的触发插件等识别落定再判', () => {
  it('识别没完不判、不交给 agent；识别完再判，侧车看到描述；交给 agent 之后输入阶段与归档不再识别', async () => {
    const h = await setup({ speak: true });
    const msg = imageMsg('chain-release');

    const pending = h.send(msg);
    expect(await eventually(() => h.vision.calls === 1)).toBe(true);
    await sleep(50);
    expect(h.curs, '识别没完不问侧车').toEqual([]);
    expect(h.entered).toHaveLength(0);

    h.vision.gate.resolve();
    await pending;
    await flush();
    expect(h.curs).toHaveLength(1);
    expect(h.curs[0]).toContain('一只橘猫');
    expect(msg.triggerType).toBe('interval');
    expect(h.entered).toEqual([msg]);
    expect(h.vision.calls, '判定、输入阶段的中间件、归档共用一次识别').toBe(1);
    expect(h.archived).toHaveLength(1);
    expect(h.archived[0]).toContain('一只橘猫');
  });

  it('判不回、吞掉：归档带描述，只识别一次', async () => {
    const h = await setup({ speak: false });
    const msg = imageMsg('chain-trigger-swallow');

    const pending = h.send(msg);
    h.vision.gate.resolve();
    await pending;
    await flush();
    expect(h.curs[0]).toContain('一只橘猫');
    expect(h.vision.calls).toBe(1);
    expect(h.entered).toHaveLength(0);
    expect(h.archived).toHaveLength(1);
    expect(h.archived[0]).toContain('一只橘猫');
  });

  it('flow 相位吞掉（回复后冷却）：归档带描述，只识别一次', async () => {
    const h = await setup({ speak: true, flow: { cooldownSeconds: 60 } });
    // 先有一条消息经过 flow 相位建出会话状态，agent 回复后进入冷却
    await h.send(groupMsg(`${AT}在吗`));
    expect(h.entered).toHaveLength(1);
    await h.reply();

    const msg = imageMsg('chain-flow-swallow');
    const pending = h.send(msg);
    h.vision.gate.resolve();
    await pending;
    await flush();
    expect(h.vision.calls).toBe(1);
    expect(h.entered, '冷却中的 interval 被 flow 相位吞掉').toHaveLength(1);
    expect(h.archived).toHaveLength(2);
    expect(h.archived[1]).toContain('一只橘猫');
  });
});

describe('按规则判定的触发插件判定前不等识别', () => {
  it('点名带图：识别没完就判、交给 agent；归档等完这次识别，不另识别', async () => {
    const h = await setup({ trigger: 'policy' });
    const msg = groupMsg(`${AT}看图`, {
      attachments: [{ kind: 'image', data: 'data:/images/onebot_10000_group_20001/onebot/chain-policy.jpg' }],
    });

    const pending = h.send(msg);
    expect(await eventually(() => h.entered.length === 1), '识别未完成时就该交给 agent').toBe(true);
    expect(msg.triggerType).toBe('immediate');
    expect(msg._attachmentDescriptions?.[0]).toBeUndefined();

    h.vision.gate.resolve();
    await pending;
    await flush();
    expect(h.vision.calls).toBe(1);
    expect(h.archived).toHaveLength(1);
    expect(h.archived[0]).toContain('一只橘猫');
  });
});

describe('吞掉时不等识别', () => {
  it('判不回、吞掉（按规则判定）：结论一出就往下走，后到的点名随即交给 agent；识别落定后那一条补上描述，入站已归档发一次', async () => {
    const h = await setup({ trigger: 'policy' });
    const msg = imageMsg('chain-policy-swallow');

    await h.send(msg);
    expect(await eventually(() => h.vision.calls === 1), '识别在途').toBe(true);
    const [arrived] = await h.history();
    expect(arrived.content).not.toContain('一只橘猫');

    const later = groupMsg(`${AT}在吗`);
    await h.send(later);
    expect(h.entered, '后到的不等前一句的识别').toEqual([later]);

    h.vision.gate.resolve();
    expect(await eventually(() => h.archived.length === 2)).toBe(true);
    await flush();
    expect(h.archived).toHaveLength(2);
    expect(h.archived.find(c => c.includes('看图'))).toContain('一只橘猫');
    const [image] = await h.history();
    expect(image.timestamp).toBe(arrived.timestamp);
    expect(image.content).toContain('一只橘猫');
    expect(h.vision.calls).toBe(1);
  });

  it('flow 相位吞掉（按规则判定放行、回复后冷却）：结论一出就往下走；识别落定后那一条补上描述，入站已归档发一次', async () => {
    const h = await setup({ trigger: 'policy', interval: 1, flow: { cooldownSeconds: 60 } });
    await h.send(groupMsg(`${AT}在吗`));
    expect(h.entered).toHaveLength(1);
    await h.reply();

    const msg = imageMsg('chain-flow-swallow-policy');
    await h.send(msg);
    expect(msg.triggerType).toBe('interval');
    expect(h.entered, '冷却中的 interval 被 flow 相位吞掉').toHaveLength(1);
    expect(await eventually(() => h.vision.calls === 1), '识别在途').toBe(true);
    await flush();
    expect(h.archived, '识别没落定不发').toHaveLength(1);

    h.vision.gate.resolve();
    expect(await eventually(() => h.archived.length === 2)).toBe(true);
    expect(h.archived[1]).toContain('一只橘猫');
    expect(h.vision.calls).toBe(1);
  });
});

describe('关了生成图片描述', () => {
  it.each([
    ['laya', true],
    ['laya', false],
    ['policy', false],
  ] as const)('%s 判%s：整条链不调识别模型，聊天记录与入站已归档里没有描述', async (trigger, speak) => {
    const h = await setup({ trigger, speak, recognizeOnArrival: false });
    const msg = groupMsg(`${trigger === 'policy' ? '' : AT}看图`, {
      attachments: [{ kind: 'image', data: `data:/images/onebot_10000_group_20001/onebot/chain-off-${trigger}.jpg` }],
    });

    await h.send(msg);
    expect(await eventually(() => h.archived.length === 1)).toBe(true);
    await flush();
    expect(h.vision.calls).toBe(0);
    expect(h.archived[0]).not.toContain('一只橘猫');
    const [recorded] = await h.history();
    expect(recorded.content).not.toContain('一只橘猫');
  });
});
