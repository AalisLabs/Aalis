import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { type CheckResult, type DoctorService, doctor } from '../../packages/api-doctor/src/index.js';
import { type ChatModelRequest, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import doctorPlugin from '../../packages/plugin-doctor/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import {
  type MediaConfigResolved,
  MediaServiceImpl,
  type VisionSettings,
} from '../../packages/plugin-media/src/service.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import {
  modelRef,
  PNG_DATA_URL,
  pngMediaRuntime,
  visionConfig,
  visionLLM,
  visionMediaCaps,
} from '../fixtures/service-ref.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 看图方式四档（自动、主模型、识图模型、不识别）与前后台识图模型：
// - 能不能看图只看模型服务登记的看图能力；识图模型只用配置里选的那个，没选、不在、没登记看图都算用不了，不按优先级另挑，
//   识别失败也不换模型；
// - 这一轮看不了时 turnImages 交回写给主模型的一行原因（怎么改、去哪改），前台识别失败的描述位写明原因；
// - 前台（要她回的那一轮）用识图模型，后台（一到就开始的）用后台识图模型（留空跟随识图模型），描述缓存按模型分键；
// - 看图方式与两个识图模型按会话设。
// ════════════════════════════════════════════════════════════

const logger = silentLogger();

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 每个用例各自的图：入口已存成会话附件，data 是它的地址 */
const png = (seed: string) =>
  `attachments:/s1/image.${createHash('sha256').update(seed).digest('hex').slice(0, 16)}.png`;
const LANDED = /^\[图片 \| ref:attachments:\/s1\/image\.[0-9a-f]{16}\.png\]$/;
const described = (desc: string) =>
  new RegExp(`^\\[图片: ${desc} \\| ref:attachments:\\/s1\\/image\\.[0-9a-f]{16}\\.png\\]$`);

/** 一个识图模型替身：记下每次请求，回 reply */
function eyes(id: string, reply = '一只猫', capabilities = ['vision']) {
  const calls: ChatModelRequest[] = [];
  const entry = visionLLM(
    id,
    req => {
      calls.push(req);
      return reply;
    },
    capabilities,
  );
  return { entry, calls };
}

const message = (data: string, sessionId = 's1'): IncomingMessage => ({
  content: '',
  sessionId,
  platform: 'test',
  userId: 'u1',
  attachments: [{ kind: 'image', data }],
});

function service(
  models: ReturnType<typeof eyes>[],
  settings: Partial<VisionSettings> = {},
  vision: Partial<MediaConfigResolved['vision']> = {},
) {
  pngMediaRuntime();
  return new MediaServiceImpl(
    visionMediaCaps(
      logger,
      models.map(m => m.entry),
      settings,
    ),
    visionConfig(vision),
  );
}

const turn = (acceptsImages: boolean) => ({ turn: { id: 't1', acceptsImages } });

describe('识图模型只按配置与能力标记', () => {
  it('没选识图模型：不按优先级挑模型服务里能看图的模型，图只写引用；这一轮写明去哪选', async () => {
    const a = eyes('p/a');
    const svc = service([a], { visionModel: undefined });
    const msg = message(png('unset'));
    await svc.processMessage(msg);
    expect(a.calls).toHaveLength(0);
    expect(msg._attachmentDescriptions?.[0]).toMatch(LANDED);
    expect(svc.turnImages(msg, false)).toEqual({
      note: '[附了 1 张图，看不了：没选识图模型：到「多模态媒体识别」的配置或会话设置里选一个模型服务里登记了看图能力的模型]',
    });
    await expect(svc.describeImage(png('unset'))).rejects.toThrow('没选识图模型');
  });

  it('识图模型不在模型服务里：用不了，原因点名它', async () => {
    const a = eyes('p/a');
    const svc = service([a], { visionModel: modelRef('p/gone') });
    const msg = message(png('absent'));
    expect(svc.turnImages(msg, false).note).toContain('识图模型 p/gone 不在');
    await svc.processMessage(msg, turn(false));
    expect(a.calls).toHaveLength(0);
  });

  it('识图模型没登记看图能力：用不了，不调用它', async () => {
    const blind = eyes('p/blind', '不该被调用', ['chat']);
    const svc = service([blind]);
    const msg = message(png('blind'));
    expect(svc.turnImages(msg, false).note).toContain(
      '识图模型 p/blind 没有登记看图能力：它能看图的话，在提供它的插件的「单模型能力覆盖」里把它的能力写全、带上 vision；不能、或那里没有这一栏，就改选别的模型',
    );
    await svc.processMessage(msg, turn(false));
    expect(blind.calls).toHaveLength(0);
  });

  it('条目 id 重名：取排在前面的、登记了看图能力的那一个', async () => {
    const blind = eyes('p/same', '不该被调用', ['chat']);
    const seeing = eyes('p/same', '一只狗');
    const svc = service([blind, seeing]);
    expect(await svc.describeImage(png('same-id'))).toBe('一只狗');
    expect(blind.calls).toHaveLength(0);
  });

  it('前台识别运行失败：描述位写明原因、日志记一条 error，不换另一个能看图的模型', async () => {
    const failing = visionLLM('p/a', () => {
      throw new Error('模型超时');
    });
    const other = eyes('p/b');
    const errors: string[] = [];
    pngMediaRuntime();
    const svc = new MediaServiceImpl(
      visionMediaCaps({ ...logger, error: (line: string) => errors.push(line) } as unknown as Logger, [
        failing,
        other.entry,
      ]),
      visionConfig({ background: false }),
    );
    const msg = message(png('fail'));
    await svc.processMessage(msg, turn(false));
    expect(other.calls).toHaveLength(0);
    expect(msg._attachmentDescriptions?.[0]).toMatch(/^\[图片: 获取或识别失败（模型超时），内容未知 \| ref:/);
    await expect.poll(() => errors).toEqual([expect.stringContaining('模型超时')]);
  });

  it('后台识图模型用不了：图只写引用，后台的 describeImage 回空串；同一原因只告警一次', async () => {
    const warns: string[] = [];
    pngMediaRuntime();
    const svc = new MediaServiceImpl(
      visionMediaCaps({ ...logger, warn: (line: string) => warns.push(line) } as unknown as Logger, [], {
        visionModel: modelRef('p/gone'),
      }),
      visionConfig(),
    );
    const first = message(png('bg-gone-1'));
    await svc.processMessage(first);
    await svc.processMessage(message(png('bg-gone-2')));
    expect(await svc.describeImage(png('bg-gone-3'), { background: true })).toBe('');
    expect(first._attachmentDescriptions?.[0]).toMatch(LANDED);
    expect(warns).toEqual([expect.stringContaining('识图模型 p/gone 不在')]);
  });
});

it('两个识图模型的字段写明要看图能力：设置页据此标出没登记的', () => {
  const { visionModel, backgroundVisionModel } = mediaPlugin.configSchema as Record<
    string,
    { modelCapability?: string }
  >;
  expect([visionModel.modelCapability, backgroundVisionModel.modelCapability]).toEqual(['vision', 'vision']);
});

describe('看图方式四档', () => {
  it('自动：主模型能看图时交原图、不等描述；看不了时等识图模型的描述', async () => {
    const a = eyes('p/a');
    const svc = service([a], { visionMode: 'auto' });
    const msg = message(png('auto'));
    expect(svc.turnImages(msg, true)).toEqual({ originals: true });
    expect(svc.turnImages(msg, false)).toEqual({ wait: true });
    expect(svc.route('s1', 'test', true)).toBe('images');
    expect(svc.route('s1', 'test', false)).toBe('describe');
    await svc.processMessage(msg, turn(false));
    expect(msg._attachmentDescriptions?.[0]).toMatch(described('一只猫'));
    expect(svc.turnImages(msg, false)).toEqual({ wait: false });
  });

  it('主模型：能看图时交原图；这一轮的主模型看不了时写明原因，不找识图模型', async () => {
    const a = eyes('p/a');
    const svc = service([a], { visionMode: 'main' }, { background: false });
    const msg = message(png('main'));
    expect(svc.turnImages(msg, true)).toEqual({ originals: true });
    expect(svc.turnImages(msg, false).note).toContain(
      '看图方式是「主模型」，但这一轮的主模型没有登记看图能力：它能看图的话，在提供它的插件的「单模型能力覆盖」里把它的能力写全、带上 vision；不能、或那里没有这一栏，就把「看图方式」改成「自动」或「识图模型」',
    );
    await svc.processMessage(msg, turn(false));
    expect(a.calls).toHaveLength(0);
  });

  it('识图模型：主模型能看图也等识图模型的描述', async () => {
    const a = eyes('p/a');
    const svc = service([a], { visionMode: 'model' }, { background: false });
    const msg = message(png('model'));
    expect(svc.turnImages(msg, true)).toEqual({ wait: true });
    expect(svc.route('s1', 'test', true)).toBe('describe');
    await svc.processMessage(msg, turn(true));
    expect(a.calls).toHaveLength(1);
    expect(msg._attachmentDescriptions?.[0]).toMatch(described('一只猫'));
  });

  it('不识别：一到不识别、这一轮写明原因；前台的识别抛出原因，后台的回空串', async () => {
    const a = eyes('p/a');
    const svc = service([a], { visionMode: 'off' });
    const msg = message(png('off'));
    await svc.processMessage(msg);
    expect(a.calls).toHaveLength(0);
    expect(msg._attachmentDescriptions?.[0]).toMatch(LANDED);
    expect(svc.turnImages(msg, true).note).toContain('这个会话的看图方式设成了「不识别」');
    expect(svc.route('s1', 'test', true)).toEqual({ reason: expect.anything() });
    await expect(svc.describeImage(png('off'), { sessionId: 's1' })).rejects.toThrow('「不识别」');
    expect(await svc.describeImage(png('off'), { sessionId: 's1', background: true })).toBe('');
    expect(a.calls).toHaveLength(0);
  });
});

describe('前台与后台识图模型分开', () => {
  it('前后台分用两个模型，内联交来的图只落盘一次', async () => {
    const written = pngMediaRuntime();
    const svc = new MediaServiceImpl(
      visionMediaCaps(logger, [eyes('p/front', '前台').entry, eyes('p/back', '后台').entry], {
        visionModel: modelRef('p/front'),
        backgroundVisionModel: modelRef('p/back'),
      }),
      visionConfig(),
    );
    const msg = message(PNG_DATA_URL);
    await Promise.all([svc.processMessage(msg), svc.processMessage(msg, turn(false))]);
    expect(written).toEqual([msg.attachments?.[0].ref]);
  });

  it('前后台分用两个模型：前台识别完就不用再等，之后写回原消息与各份展开拷贝的都是前台的描述', async () => {
    const front = eyes('p/front', '前台的描述');
    const back = eyes('p/back', '后台的描述');
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const slowBack = visionLLM('p/back', async req => {
      back.calls.push(req);
      await held;
      return '后台的描述';
    });
    pngMediaRuntime();
    const svc = new MediaServiceImpl(
      visionMediaCaps(logger, [front.entry, slowBack], {
        visionModel: modelRef('p/front'),
        backgroundVisionModel: modelRef('p/back'),
      }),
      visionConfig(),
    );
    const msg = message(png('split'));
    const background = svc.processMessage(msg);
    const early = { ...msg };
    expect(svc.turnImages(early, false)).toEqual({ wait: true });
    await svc.processMessage(msg, turn(false));
    expect(front.calls).toHaveLength(1);
    expect(msg._attachmentDescriptions?.[0]).toMatch(described('前台的描述'));
    expect(early._attachmentDescriptions, '前台识别完之前展开的拷贝还没写回').toBeUndefined();
    expect(svc.turnImages(early, false)).toEqual({ wait: false });
    expect(early._attachmentDescriptions?.[0], '说不用等时已经写上').toMatch(described('前台的描述'));
    release();
    await background;
    const copy = { ...msg };
    await svc.processMessage(copy);
    for (const { attachments, _attachmentDescriptions } of [msg, early, copy]) {
      expect(attachments?.[0].description).toBe('前台的描述');
      expect(_attachmentDescriptions?.[0]).toMatch(described('前台的描述'));
    }
    expect(back.calls).toHaveLength(1);
    // 后台识图模型写的描述照样进缓存，按它查得到
    expect(svc.lookupDescription(png('split'), 's1')).toBe('后台的描述');
  });

  it('后台识图模型留空跟随识图模型：这一轮等后台那一次，不另识别', async () => {
    const a = eyes('p/a');
    const svc = service([a]);
    const msg = message(png('same'));
    const background = svc.processMessage(msg);
    await svc.processMessage(msg, turn(false));
    await background;
    expect(a.calls).toHaveLength(1);
    expect(msg._attachmentDescriptions?.[0]).toMatch(described('一只猫'));
  });

  it('关了后台识图：一到不识别、只写引用；这一轮要描述时照样识别', async () => {
    const a = eyes('p/a');
    const svc = service([a], {}, { background: false });
    const arrived = message(png('no-bg'));
    await svc.processMessage(arrived);
    expect(a.calls).toHaveLength(0);
    expect(arrived._attachmentDescriptions?.[0]).toMatch(LANDED);
    expect(await svc.describeImage(png('no-bg'), { background: true })).toBe('');
    const asked = message(png('no-bg'));
    await svc.processMessage(asked, turn(false));
    expect(a.calls).toHaveLength(1);
    expect(asked._attachmentDescriptions?.[0]).toMatch(described('一只猫'));
  });

  it('关了生成描述：前台后台都不识别，这一轮不等，看到的是引用', async () => {
    const a = eyes('p/a');
    const svc = service([a], { visionMode: 'model' }, { recognizeOnArrival: false });
    const msg = message(png('no-describe'));
    expect(svc.turnImages(msg, false)).toEqual({});
    await svc.processMessage(msg, turn(false));
    expect(a.calls).toHaveLength(0);
    expect(msg._attachmentDescriptions?.[0]).toMatch(LANDED);
  });

  it('识别出的描述写回附件的 description（缓存命中的同样写）：前台写的不被后台的盖掉；只写引用的与识别失败的不写', async () => {
    const front = eyes('p/front', '前台的描述');
    const back = eyes('p/back', '后台的描述');
    const svc = service([front, back], { visionModel: modelRef('p/front'), backgroundVisionModel: modelRef('p/back') });
    const asked = message(png('attached'));
    await svc.processMessage(asked, turn(false));
    await svc.processMessage(asked);
    expect(asked.attachments?.[0].description).toBe('前台的描述');
    const again = message(png('attached'));
    await svc.processMessage(again);
    expect(again.attachments?.[0].description).toBe('后台的描述');
    expect(back.calls).toHaveLength(1);

    const off = service([front], {}, { recognizeOnArrival: false });
    const pointer = message(png('attached-off'));
    await off.processMessage(pointer, turn(false));
    expect(pointer.attachments?.[0].description).toBeUndefined();

    const failing = visionLLM('p/a', () => {
      throw new Error('模型超时');
    });
    pngMediaRuntime();
    const broken = new MediaServiceImpl(visionMediaCaps(logger, [failing]), visionConfig());
    const failed = message(png('attached-fail'));
    await broken.processMessage(failed, turn(false));
    expect(failed.attachments?.[0].description).toBeUndefined();
  });

  it('描述缓存按模型分键：换了识图模型不拿别的模型写的描述', async () => {
    const a = eyes('p/a', 'A 的描述');
    const b = eyes('p/b', 'B 的描述');
    const first = service([a, b], { visionModel: modelRef('p/a') });
    expect(await first.describeImage(png('keyed'))).toBe('A 的描述');
    const second = service([a, b], { visionModel: modelRef('p/b') });
    expect(await second.describeImage(png('keyed'))).toBe('B 的描述');
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(1);
  });
});

// ===== 插件：配置与会话设置、出口、诊断 =====

function sees(id: string, description: string): LLMModel {
  return {
    id,
    providerId: 'eyes',
    contextLength: 8000,
    capabilities: ['chat', 'vision'],
    async chat() {
      return { content: description };
    },
  };
}

async function boot(config: Record<string, unknown>, sessions: Record<string, Record<string, unknown>> = {}) {
  pngMediaRuntime();
  const store = { writeFile: async () => {} } as unknown as StorageService;
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services, media });
  host.provide.use(processService, {} as never);
  host.provide.use(sessionManager, sessionTableManager([]));
  host.provide.use(storage, store);
  await app.plugins.register(sessionValuesPlugin(sessions));
  await app.plugins.register(doctorPlugin, {});
  await registerNetwork(app);
  await app.plugins.register(
    definePlugin({
      name: 'eyes',
      uses: { provide },
      apply({ provide }) {
        provide.use(llm, sees('seer', '一只猫'), { entryId: 'eyes/seer' });
      },
    }),
    {},
  );
  await app.plugins.register(mediaPlugin, config);
  if (app.plugins.getPlugin(mediaPlugin.name)?.state !== 'active') throw new Error('plugin-media 没有激活');
  const check = async (): Promise<CheckResult | undefined> =>
    ((await (host.services.use.get(doctor) as DoctorService).runChecks()).checks ?? []).find(
      c => c.id === 'media.vision',
    );
  return { svc: host.media.use, check };
}

describe('插件按会话读看图方式与识图模型', () => {
  it('全局层是插件配置里的值，会话层覆盖它', async () => {
    const { svc } = await boot(
      { visionMode: 'model', visionModel: { provider: 'eyes', model: 'seer' } },
      { s2: { visionMode: 'off' } },
    );
    expect(svc.turnImages(message(png('cfg-1')), true)).toEqual({ wait: true });
    expect(svc.turnImages(message(png('cfg-2'), 's2'), true).note).toContain('「不识别」');
  });

  it('诊断：识图模型没选时 warn 并写明原因，选了能看图的转 ok', async () => {
    const unset = await boot({});
    expect(toSource(await unset.check())).toMatchObject({
      level: 'warn',
      detail: expect.stringContaining('没选识图模型'),
    });
    const set = await boot({ visionModel: { provider: 'eyes', model: 'seer' } });
    expect(toSource(await set.check())).toMatchObject({
      level: 'ok',
      message: '识图可用，识图模型：eyes/seer (vision)',
    });
  });

  it('诊断：后台识图模型用不了时 warn，写明是后台的与原因', async () => {
    const { check } = await boot({
      visionModel: { provider: 'eyes', model: 'seer' },
      backgroundVisionModel: { provider: 'eyes', model: 'gone' },
    });
    expect(toSource(await check())).toMatchObject({
      level: 'warn',
      message: expect.stringContaining('后台识图模型用不了'),
      detail: expect.stringContaining('eyes/gone'),
    });
  });
});
