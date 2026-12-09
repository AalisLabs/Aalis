import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CheckResult, type DoctorService, doctor } from '../../packages/api-doctor/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import doctorPlugin from '../../packages/plugin-doctor/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import { setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import {
  type MediaConfigResolved,
  type MediaServiceCaps,
  MediaServiceImpl,
} from '../../packages/plugin-media/src/service.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import { defineTexts, resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import {
  buildIncomingContent,
  type IncomingMessage,
  type Message,
  parseAttachmentRefs,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { emptyMediaCaps, visionLLM, visionMediaCaps } from '../fixtures/service-ref.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 识图模型用不了（没选、不在、没登记看图能力）时图照样落盘、写成不带描述的引用——此前到达即识别开着却没有处理器、或识别返回
// 空串时既不识别也不落引用，WebUI 传的 base64 原图从此丢失，只发图的消息成了空气泡。这一轮看不了的原因由 turnImages 交给 agent
// 写进交给模型的正文（见 media-vision-mode 与 agent-input-images），不进描述位。识别失败或返回空串的，引用照留、描述写失败。
// doctor 的「识图」项在识图模型用不了时报 warn。
// ════════════════════════════════════════════════════════════

const logger = { info: () => {}, debug: () => {}, warn: () => {} } as unknown as Logger;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** PNG 的文件头 */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** 每个用例各自的图（PNG 文件头加各自的内容）：描述缓存是模块级的，同一张图会命中前一个用例的描述 */
const png = (seed: string) =>
  `data:image/png;base64,${Buffer.concat([PNG_SIGNATURE, Buffer.from(`png-${seed}`)]).toString('base64')}`;
const LANDED = /^\[图片 \| ref:attachments:\/webui-default\/image\.[0-9a-f]{16}\.png\]$/;

function cfg(recognizeOnArrival: boolean): MediaConfigResolved {
  return {
    recognitionTimeoutMs: 60_000,
    vision: { recognizeOnArrival, background: true, maxTokens: 300 },
    audio: { mode: 'disabled' },
    video: { mode: 'disabled' },
    animatedImage: { maxFrames: 4 },
    contextHistory: { enabled: false, maxMessages: 0 },
  } as unknown as MediaConfigResolved;
}

/** 落盘写进内存；返回写过的地址 */
function landInMemory(): string[] {
  const written: string[] = [];
  setMediaRuntime({
    proc: {} as never,
    storage: { writeFile: async (uri: string) => void written.push(uri) } as never,
    network: {} as never,
  });
  return written;
}

/** 有识图模型的能力桩：模型按 reply 回话 */
function seeing(logger: Logger, reply: () => string): MediaServiceCaps {
  return visionMediaCaps(logger, [visionLLM('p/eye', reply)]);
}

const webui = (attachments: IncomingMessage['attachments'], content = ''): IncomingMessage => ({
  content,
  sessionId: 'webui-default',
  platform: 'webui',
  userId: 'console',
  attachments,
});

describe('识图模型用不了', () => {
  it('到达即识别开着：WebUI 的 base64 图逐张落盘写成不带描述的引用，描述位里不写看不了的原因', async () => {
    const written = landInMemory();
    const svc = new MediaServiceImpl(emptyMediaCaps(logger), cfg(true));
    const msg = webui([
      { kind: 'image', data: png('a1') },
      { kind: 'file', name: 'a.txt', data: 'data:text/plain;base64,AAAA' },
      { kind: 'image', data: png('a2') },
    ]);
    await svc.processMessage(msg);

    expect(written).toHaveLength(2);
    const [first, file, last] = msg._attachmentDescriptions ?? [];
    expect(first).toMatch(LANDED);
    expect(file).toBeUndefined();
    expect(last).toMatch(LANDED);

    const content = buildIncomingContent(msg);
    expect(content).not.toContain('看不了');
    const refs = parseAttachmentRefs(content);
    expect(refs.map(r => r.ref)).toEqual(written);
    expect(refs.every(r => r.desc === undefined)).toBe(true);
  });

  it('到达即识别关着：有识图模型也同样只留引用', async () => {
    landInMemory();
    const svc = new MediaServiceImpl(
      seeing(logger, () => '一只猫'),
      cfg(false),
    );
    const msg = webui([{ kind: 'image', data: png('b1') }]);
    await svc.processMessage(msg);
    expect(msg._attachmentDescriptions).toEqual([expect.stringMatching(LANDED)]);
  });

  it('OneBot 的图（正文已带引用、data 是落盘后的存储地址）：描述位不再重复写引用', async () => {
    landInMemory();
    const svc = new MediaServiceImpl(emptyMediaCaps(logger), cfg(true));
    const msg: IncomingMessage = {
      content: '[图片 | ref:attachments:/g/a.jpg][图片 | ref:attachments:/g/b.jpg]',
      sessionId: 'onebot:10000:group:20001',
      platform: 'onebot',
      userId: '30001',
      attachments: [
        { kind: 'image', data: 'attachments:/g/a.jpg' },
        { kind: 'image', data: 'attachments:/g/b.jpg' },
      ],
    };
    await svc.processMessage(msg);
    expect(msg._attachmentDescriptions).toEqual([undefined, undefined]);
  });

  it('存档：附件清单带上落盘后的地址，正文写图片引用', async () => {
    const written = landInMemory();
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    await app.plugins.register(memoryInMemory, {});
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    const host = app.bind({ provide, events, messageArchive });
    host.provide.use(media, new MediaServiceImpl(emptyMediaCaps(logger), cfg(true)));
    const archived: Message[] = [];
    host.events.use.on('inbound:message:archived', ({ archivedMessage }) => void archived.push(archivedMessage));

    // 存档不等识别：处理落定后补成的样子随入站已归档发出
    await host.messageArchive.use.archiveIncoming(webui([{ kind: 'image', data: png('c1') }], '看看这个'));
    await vi.waitFor(() => expect(archived).toHaveLength(1));
    const [message] = archived;
    expect(message.metadata?.[WellKnownMetadataKeys.Attachments]).toEqual([{ kind: 'image', ref: written[0] }]);
    // 没有会话管理：判不出房间类别，正文写这条消息自己的说话人
    expect(message.content?.split('\n')).toEqual(['[console]: 看看这个', expect.stringMatching(LANDED)]);
  });
});

describe('有识图模型', () => {
  it('识别成功：描述带引用', async () => {
    landInMemory();
    const svc = new MediaServiceImpl(
      seeing(logger, () => '一只猫'),
      cfg(true),
    );
    const msg = webui([{ kind: 'image', data: png('d1') }]);
    await svc.processMessage(msg);
    const [only] = msg._attachmentDescriptions ?? [];
    expect(only).toMatch(/^\[图片: 一只猫 \| ref:attachments:\/webui-default\/image\.[0-9a-f]{16}\.png\]$/);
  });

  it.each<[string, () => string]>([
    ['返回空串', () => ''],
    [
      '抛错',
      () => {
        throw new Error('模型超时');
      },
    ],
  ])('后台识别%s：引用照留，描述写「获取或识别失败，内容未知」，记为失败', async (label, reply) => {
    const written = landInMemory();
    const svc = new MediaServiceImpl(seeing(logger, reply), cfg(true));
    const msg = webui([{ kind: 'image', data: png(`e-${label}`) }]);
    const report = await svc.processMessage(msg);

    expect(written).toHaveLength(1);
    const [only] = msg._attachmentDescriptions ?? [];
    expect(parseAttachmentRefs(only ?? '')).toEqual([
      { kind: '图片', desc: '获取或识别失败，内容未知', ref: written[0] },
    ]);
    expect(report.successCount).toBe(0);
    expect(report.items[0].error).toBeTruthy();
  });
});

// 图片落盘失败（磁盘满、没有写权限）不能悄悄丢掉：记进这张图的条目并告警。无法识别时正文按「获取或识别失败」写，
// 还能识别时照常识别、描述只是不带引用
describe('图片落盘失败', () => {
  const FAILED = '图片落盘失败：ENOSPC: no space left on device';

  function failingStorage(): void {
    setMediaRuntime({
      proc: {} as never,
      storage: {
        writeFile: async () => {
          throw new Error('ENOSPC: no space left on device');
        },
      } as never,
      network: {} as never,
    });
  }

  function warnRecorder() {
    const warns: string[] = [];
    const recorded = {
      ...logger,
      warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
    } as unknown as Logger;
    return { warns, recorded };
  }

  it('识图模型用不了：描述写「获取或识别失败」，条目记下落盘失败并告警', async () => {
    failingStorage();
    const { warns, recorded } = warnRecorder();
    const svc = new MediaServiceImpl(emptyMediaCaps(recorded), cfg(true));
    const msg = webui([{ kind: 'image', data: png('f1') }]);
    const report = await svc.processMessage(msg);

    expect(msg._attachmentDescriptions).toEqual(['[图片：获取或识别失败，内容未知]']);
    expect(report.items[0].error).toBe(FAILED);
    expect(warns.some(w => w.includes(FAILED))).toBe(true);
  });

  it('有识图模型：照常识别，描述不带引用；条目记下落盘失败并告警', async () => {
    failingStorage();
    const { warns, recorded } = warnRecorder();
    const svc = new MediaServiceImpl(
      seeing(recorded, () => '一只猫'),
      cfg(true),
    );
    const msg = webui([{ kind: 'image', data: png('f2') }]);
    const report = await svc.processMessage(msg);

    expect(msg._attachmentDescriptions).toEqual(['[图片描述] 一只猫']);
    expect(report.items[0].error).toBe(FAILED);
    expect(warns.some(w => w.includes(FAILED))).toBe(true);
  });

  it('描述缓存命中：照用缓存的描述，不带引用；条目记下落盘失败并告警', async () => {
    landInMemory();
    const { warns, recorded } = warnRecorder();
    const svc = new MediaServiceImpl(
      seeing(recorded, () => '一只狗'),
      cfg(true),
    );
    await svc.processMessage(webui([{ kind: 'image', data: png('f3') }]));

    failingStorage();
    const msg = webui([{ kind: 'image', data: png('f3') }]);
    const report = await svc.processMessage(msg);

    expect(msg._attachmentDescriptions).toEqual(['[图片描述] 一只狗']);
    expect(report.items[0].error).toBe(FAILED);
    expect(warns.some(w => w.includes(FAILED))).toBe(true);
  });
});

// ===== doctor 的「识图」项 =====

function seer(): LLMModel {
  return {
    id: 'seer',
    providerId: 'eyes',
    contextLength: 8000,
    capabilities: ['chat', 'vision'],
    async chat() {
      return { content: '看到了' };
    },
  };
}

async function bootWithDoctor() {
  const files = new Map<string, Buffer>();
  const store = {
    async readFile(uri: string) {
      const data = files.get(uri);
      if (!data) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      return data;
    },
    async writeFile(uri: string, data: string | Buffer) {
      files.set(uri, Buffer.from(data));
    },
  } as unknown as StorageService;
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services });
  host.provide.use(processService, {} as never);
  host.provide.use(sessionManager, sessionTableManager([]));
  host.provide.use(storage, store);
  await app.plugins.register(doctorPlugin, {});
  await registerNetwork(app);
  await app.plugins.register(mediaPlugin, { visionModel: { provider: 'eyes', model: 'seer' } });
  if (app.plugins.getPlugin(mediaPlugin.name)?.state !== 'active') throw new Error('plugin-media 没有激活');
  const service = host.services.use.get(doctor) as DoctorService;
  const check = async (): Promise<CheckResult | undefined> =>
    (await service.runChecks()).checks.find(c => c.id === 'media.vision');
  return { app, check };
}

/** 提供识图模型的插件：label 是它在模型服务里的称呼 */
function eyesPlugin(label?: unknown) {
  return definePlugin({
    name: 'eyes',
    uses: { provide },
    apply({ provide }) {
      provide.use(llm, seer(), { entryId: 'eyes/seer', label });
    },
  });
}

describe('doctor 的「识图」项', () => {
  it('选的识图模型不在时 warn，写明后果与原因；模型服务里有了它之后转 ok', async () => {
    const { app, check } = await bootWithDoctor();
    expect(toSource(await check())).toEqual({
      id: 'media.vision',
      category: 'service',
      level: 'warn',
      message: '识图模型用不了：图片照样存下，要识图模型描述的那一轮看不到内容',
      detail: '识图模型 eyes/seer 不在：到「多模态媒体识别」的配置或会话设置里改选，或在模型服务里加回它',
    });

    await app.plugins.register(eyesPlugin(), {});
    expect(toSource(await check())).toMatchObject({
      id: 'media.vision',
      level: 'ok',
      message: '识图可用，识图模型：eyes/seer (vision)',
    });
  });

  it('识图模型的称呼是文字对象：诊断按读者语言写出它', async () => {
    const { app, check } = await bootWithDoctor();
    const t = defineTexts({
      ns: '@zz/media-vision',
      language: 'zh-CN',
      source: { eyes: '慧眼' } as const,
      locales: { en: { eyes: 'Keen eyes' } },
    });
    await app.plugins.register(eyesPlugin(t('eyes')), {});
    const result = await check();
    expect(resolveText(result?.message as never, ['en'])).toBe(
      'Image recognition is available; vision model: Keen eyes (vision)',
    );
    expect(toSource(result?.message)).toBe('识图可用，识图模型：慧眼 (vision)');
  });
});
