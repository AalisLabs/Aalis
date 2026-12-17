import type { Logger } from '@aalis/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import fileReaderPlugin from '../../packages/plugin-file-reader/src/index.js';
import { type MediaConfigResolved, MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { fixedRef, PNG_BYTES, pngMediaRuntime, recognitionCaps } from '../fixtures/service-ref.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// processMessage 对同一条消息（同一个对象与它的展开拷贝）只处理一次
//
// 触发判定（判定模型要看附件描述）可能先于输入阶段（agent:input:before）启动识别，输入阶段再调时
// 必须拿到同一次处理，否则同一条消息识别两遍——语音与视频没有描述缓存，延迟与算力翻倍。
// 判据按消息对象，而不是「已有 _attachmentDescriptions 就跳过」：输入阶段的中间件按登记方的
// 位次排，file-reader 先跑、先写好文件描述，按「有描述」跳过会漏掉图片识别；
// 同理写回时不能整表覆盖，否则冲掉 file-reader 写好的文件描述。
//
// 触发判定启动的识别，宿主放行时不等它执行完毕，识别可能与输入阶段的处理并发：两边的写回都按
// 写回那一刻的消息只补不换，file-reader 换好的附件地址与另一方的描述都保留。
//
// 识别途中输入阶段的中间件可能增、删或换了附件的顺序：写回按附件种类与来源对上，描述写到它自己身上；
// 删掉的不写，新加的不写。
// ════════════════════════════════════════════════════════════

const warns: string[] = [];
const logger = {
  info: () => {},
  debug: () => {},
  warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
} as unknown as Logger;

/**
 * visionGate：识别模型在它落定前不返回，用来把识别卡在途中。looks 给了时第 n 次识图回 looks[n-1]（一条消息的图一张接一张识别），
 * 没给时都回「一只橘猫」。processed 记下发出的 media:processed
 */
function makeSvc(visionGate?: Promise<void>, looks?: readonly string[]) {
  const calls = { vision: 0, audio: 0 };
  const processed: Array<{ sessionId: string; report: unknown }> = [];
  const cfg = {
    recognitionTimeoutMs: 60_000,
    vision: {
      recognizeOnArrival: true,
      background: true,
      maxTokens: 300,
      prompt: '',
    },
    audio: { mode: 'enabled' },
    video: { mode: 'disabled' },
    animatedImage: { maxFrames: 4 },
    contextHistory: { enabled: false, maxMessages: 0 },
  } as unknown as MediaConfigResolved;
  const events = {
    emit: async (name: string, data: { sessionId: string; report: unknown }) => {
      if (name === 'media:processed') processed.push(data);
    },
  };
  pngMediaRuntime();
  const recognition = recognitionCaps(logger, {
    see: async () => {
      const n = calls.vision++;
      await visionGate;
      return looks?.[n] ?? '一只橘猫';
    },
    hear: () => {
      calls.audio++;
      return '你好';
    },
  });
  const svc = new MediaServiceImpl({ ...recognition, events: fixedRef(events as never) }, cfg);
  return { svc, calls, processed };
}

const message = (attachments: IncomingMessage['attachments'], descs?: IncomingMessage['_attachmentDescriptions']) =>
  ({
    content: '',
    sessionId: 'onebot:10000:group:20001',
    platform: 'onebot',
    attachments,
    _attachmentDescriptions: descs,
  }) as IncomingMessage;

describe('processMessage 对同一条消息只处理一次', () => {
  it('同一消息并发与先后调用共享一次处理：图片与语音各只识别一次，返回同一份报告', async () => {
    const { svc, calls } = makeSvc();
    const msg = message([
      { kind: 'image', data: 'data:/images/onebot_10000_group_20001/onebot/once-1.jpg' },
      { kind: 'audio', data: 'https://example.invalid/voice/once-1.amr' },
    ]);

    const [first, concurrent] = await Promise.all([svc.processMessage(msg), svc.processMessage(msg)]);
    const later = await svc.processMessage(msg);
    expect(calls).toEqual({ vision: 1, audio: 1 });
    expect(concurrent).toBe(first);
    expect(later).toBe(first);
    expect(msg._attachmentDescriptions?.[0]).toContain('一只橘猫');
    expect(msg._attachmentDescriptions?.[1]).toBe('[音频] 你好');
  });

  it('处理完发一次 media:processed（谁先调、交没交给 agent 都一样），同一个对象再调不再发', async () => {
    const gate = deferred();
    const { svc, processed } = makeSvc(gate.promise);
    const msg = message([{ kind: 'image', data: 'data:/images/onebot_10000_group_20001/onebot/once-3.jpg' }]);

    const pending = svc.processMessage(msg);
    expect(processed, '处理完才发').toEqual([]);
    gate.resolve();
    const report = await pending;
    await svc.processMessage(msg);
    expect(processed).toEqual([{ sessionId: msg.sessionId, report }]);
  });

  it('处理被拒（附件的 data 不是字符串）：记一条告警，带到达序号与会话；同一个对象再调拿到同一次拒绝，不再记', async () => {
    const { svc } = makeSvc();
    warns.length = 0;
    const msg = { ...message([{ kind: 'image', data: 42 as never }]), arrival: 9 };
    for (let i = 0; i < 3; i++) await expect(svc.processMessage(msg)).rejects.toThrow(TypeError);
    expect(warns).toEqual([expect.stringMatching(/^附件识别出错 #9（session=.+）: TypeError/)]);
  });

  it('展开拷贝（识别途中与落定之后做的）与原对象共用一次处理：拷贝再调不再识别，交回同一份报告，识别结果写到拷贝上；media:processed 只发一次', async () => {
    const gate = deferred();
    const { svc, calls, processed } = makeSvc(gate.promise);
    const msg = message([{ kind: 'image', data: 'data:/images/onebot_10000_group_20001/onebot/copy-1.jpg' }]);

    const first = svc.processMessage(msg);
    const during = { ...msg, content: '<改写过>' };
    const second = svc.processMessage(during);
    gate.resolve();
    const report = await first;
    expect(await second).toBe(report);
    expect(during._attachmentDescriptions?.[0]).toContain('一只橘猫');
    expect(msg._attachmentDescriptions?.[0]).toContain('一只橘猫');

    const after = { ...msg };
    expect(await svc.processMessage(after)).toBe(report);
    expect(calls.vision).toBe(1);
    expect(processed).toHaveLength(1);
  });

  it('展开拷贝拿到原对象那一次的拒绝，不再记告警', async () => {
    const { svc } = makeSvc();
    warns.length = 0;
    const msg = message([{ kind: 'image', data: 42 as never }]);
    await expect(svc.processMessage(msg)).rejects.toThrow(TypeError);
    await expect(svc.processMessage({ ...msg })).rejects.toThrow(TypeError);
    expect(warns).toHaveLength(1);
  });

  it('file-reader 先写好文件描述：图片照常识别，文件描述不被冲掉', async () => {
    const { svc, calls } = makeSvc();
    const fileDesc = '[文件: a.txt (ID: f1)]';
    const msg = message(
      [
        { kind: 'file', name: 'a.txt', data: 'attachments:/onebot_10000_group_20001/a.0123456789abcdef.txt' },
        { kind: 'image', data: 'data:/images/onebot_10000_group_20001/onebot/once-2.jpg' },
      ],
      [fileDesc, undefined],
    );

    await svc.processMessage(msg);
    expect(calls.vision).toBe(1);
    expect(msg._attachmentDescriptions?.[0]).toBe(fileDesc);
    expect(msg._attachmentDescriptions?.[1]).toContain('一只橘猫');
  });
});

const booted: App[] = [];

afterEach(async () => {
  for (const app of booted.splice(0)) await app.stop();
});

/** 真实 file-reader 挂在输入阶段的处理，存储换成内存桩（会话附件接在它上面）；writeGate 设上后存盘在它落定前不返回 */
async function bootFileReader() {
  const app = new App({ logger: silentLogger() });
  booted.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, hooks });
  host.provide.use(sessionManager, sessionTableManager([]));
  const files = new Map<string, Buffer>();
  const writes: { gate?: Promise<void> } = {};
  const store = {
    async list(uri: string) {
      throw new Error(`目录不存在: ${uri}`);
    },
    async readFile(uri: string, encoding?: BufferEncoding) {
      const buf = files.get(uri);
      if (!buf) throw new Error(`文件不存在: ${uri}`);
      return encoding ? buf.toString(encoding) : buf;
    },
    async writeFile(uri: string, data: string | Buffer) {
      await writes.gate;
      files.set(uri, typeof data === 'string' ? Buffer.from(data, 'utf-8') : Buffer.from(data));
    },
  } as unknown as StorageService;
  host.provide.use(storage, store);
  host.provide.use(sessionAttachments, sessionAttachmentsOver(store));
  await registerNetwork(app);
  await app.plugins.register(fileReaderPlugin, {});
  const run = (message: IncomingMessage) =>
    host.hooks.use.run('agent:input:before', { message, signal: new AbortController().signal }, async () => {});
  return { run, writes };
}

const textFile = () => ({
  kind: 'file' as const,
  name: 'a.txt',
  mimeType: 'text/plain',
  data: `data:text/plain;base64,${Buffer.from('文件正文').toString('base64')}`,
});

describe('识别与 file-reader 预处理并发：写回只补不换', () => {
  it('file-reader 先完成：识别迟到的写回不把附件地址改回原始数据', async () => {
    const vision = deferred();
    const { svc } = makeSvc(vision.promise);
    const fileReader = await bootFileReader();
    const msg = message([
      textFile(),
      { kind: 'image', data: 'data:/images/onebot_10000_group_20001/onebot/race-1.jpg' },
    ]);

    const recognition = svc.processMessage(msg); // 识别卡在途中
    await fileReader.run(msg);
    expect(msg.attachments?.[0].data).toMatch(/^attachments:\//);

    vision.resolve();
    await recognition;
    expect(msg.attachments?.[0].data, '附件地址应保留').toMatch(/^attachments:\//);
    expect(msg.attachments?.[1].mimeType, '图片照常补上 mimeType').toBe('image/jpeg');
    expect(msg._attachmentDescriptions?.[0]).toContain('[文件: a.txt');
    expect(msg._attachmentDescriptions?.[1]).toContain('一只橘猫');
  });

  it('识别先完成（file-reader 存盘途中）：file-reader 结尾的写回不冲掉图片描述', async () => {
    const vision = deferred();
    const { svc } = makeSvc(vision.promise);
    const fileReader = await bootFileReader();
    const msg = message([
      textFile(),
      { kind: 'image', data: 'data:/images/onebot_10000_group_20001/onebot/race-2.jpg' },
    ]);

    const recognition = svc.processMessage(msg);
    const writeGate = deferred();
    fileReader.writes.gate = writeGate.promise;
    const reading = fileReader.run(msg); // 开头读过描述，卡在存盘
    vision.resolve();
    await recognition;
    expect(msg._attachmentDescriptions?.[1]).toContain('一只橘猫');

    writeGate.resolve();
    await reading;
    expect(msg.attachments?.[0].data).toMatch(/^attachments:\//);
    expect(msg._attachmentDescriptions?.[0]).toContain('[文件: a.txt');
    expect(msg._attachmentDescriptions?.[1], '图片描述应保留').toContain('一只橘猫');
  });

  it('识别在 file-reader 存盘途中补上文件的 mimeType：换地址时保留它', async () => {
    const { svc } = makeSvc();
    const fileReader = await bootFileReader();
    const { mimeType: _, ...noMime } = textFile(); // 缺 mimeType：识别按 data URL 头补成 text/plain
    const msg = message([noMime]);

    const writeGate = deferred();
    fileReader.writes.gate = writeGate.promise;
    const reading = fileReader.run(msg); // 开头取过附件，卡在存盘
    await svc.processMessage(msg);
    expect(msg.attachments?.[0].mimeType).toBe('text/plain');

    writeGate.resolve();
    await reading;
    expect(msg.attachments?.[0].data).toMatch(/^attachments:\//);
    expect(msg.attachments?.[0].mimeType, '识别补上的 mimeType 应保留').toBe('text/plain');
  });
});

describe('识别途中附件列表变了：写回按附件种类与来源对上', () => {
  const stored = (name: string) => ({
    kind: 'image' as const,
    data: `data:/images/onebot_10000_group_20001/onebot/${name}.jpg`,
  });

  it('提交后立即换图，识别结果只写给仍保留原图的展开拷贝', async () => {
    const { svc } = makeSvc();
    const msg = message([stored('original')]);
    const first = svc.processMessage(msg);
    const copy = { ...msg };
    const second = svc.processMessage(copy);
    msg.attachments = [stored('replacement')];
    await Promise.all([first, second]);
    expect(msg.attachments).toEqual([stored('replacement')]);
    expect(copy.attachments?.[0].description).toBe('一只橘猫');
  });

  it('换了顺序：描述、描述位、落盘的地址与 mimeType 跟着附件走', async () => {
    const vision = deferred();
    const { svc, calls } = makeSvc(vision.promise, ['图一', '图二']);
    // 内联交来的图：识别时落盘，写回时补上 ref
    const inline = {
      kind: 'image' as const,
      data: `data:image/png;base64,${Buffer.concat([PNG_BYTES, Buffer.from('<换序>')]).toString('base64')}`,
    };
    const voice = { kind: 'audio' as const, data: 'https://example.invalid/voice/reorder.amr' };
    const later = stored('reorder');
    const msg = message([inline, voice, later]);

    const recognition = svc.processMessage(msg);
    await vi.waitFor(() => expect(calls.vision).toBe(1));
    msg.attachments = [later, inline, voice];
    vision.resolve();
    await recognition;

    const [first, second, third] = msg.attachments;
    expect(first).toEqual({ ...later, mimeType: 'image/jpeg', description: '图二' });
    expect(second).toEqual({
      ...inline,
      mimeType: 'image/png',
      ref: expect.stringMatching(/^attachments:\//),
      description: '图一',
    });
    expect(third).toEqual({ ...voice, mimeType: 'audio/amr' });
    expect(msg._attachmentDescriptions).toEqual([
      expect.stringContaining('图二'),
      expect.stringContaining(`图一 | ref:${second.ref}`),
      '[音频] 你好',
    ]);
  });

  it('删了一个：它的描述不落到别的附件上，描述位与附件一样长', async () => {
    const vision = deferred();
    const { svc, calls } = makeSvc(vision.promise, ['图一', '图二']);
    const [gone, kept] = [stored('remove-1'), stored('remove-2')];
    const msg = message([gone, kept]);

    const recognition = svc.processMessage(msg);
    await vi.waitFor(() => expect(calls.vision).toBe(1));
    msg.attachments = [kept];
    vision.resolve();
    await recognition;

    expect(msg.attachments).toEqual([{ ...kept, mimeType: 'image/jpeg', description: '图二' }]);
    expect(msg._attachmentDescriptions).toEqual([expect.stringContaining('图二')]);
  });

  it('新加的一个：不是这次识别的，什么都不补', async () => {
    const vision = deferred();
    const { svc, calls } = makeSvc(vision.promise, ['图一']);
    const [own, added] = [stored('add-1'), stored('add-2')];
    const msg = message([own]);

    const recognition = svc.processMessage(msg);
    await vi.waitFor(() => expect(calls.vision).toBe(1));
    msg.attachments = [added, own];
    vision.resolve();
    await recognition;

    expect(msg.attachments).toEqual([added, { ...own, mimeType: 'image/jpeg', description: '图一' }]);
    expect(msg._attachmentDescriptions).toEqual([undefined, expect.stringContaining('图一')]);
  });

  it('识别途中移除图片，同一来源的文件保留自己的描述', async () => {
    const vision = deferred();
    const { svc, calls } = makeSvc(vision.promise);
    const image = stored('shared');
    const file = { kind: 'file' as const, data: image.data, name: 'shared.jpg' };
    const msg = message([image, file]);
    const work = svc.processMessage(msg);
    await vi.waitFor(() => expect(calls.vision).toBe(1));
    msg.attachments = [file];
    msg._attachmentDescriptions = ['文件说明'];
    vision.resolve();
    await work;
    expect(msg._attachmentDescriptions).toEqual(['文件说明']);
    expect(msg.attachments?.[0].description).toBeUndefined();
  });

  it('种类与来源都相同的附件出现两次：按先后一一对上，各写各的结果', async () => {
    // 第一次识别没返回内容（失败不进描述缓存），第二张照常识别
    const { svc } = makeSvc(undefined, ['', '图二']);
    const twice = stored('twice');
    const msg = message([twice, { ...twice }]);

    await svc.processMessage(msg);

    expect(msg.attachments).toEqual([
      { ...twice, mimeType: 'image/jpeg' },
      { ...twice, mimeType: 'image/jpeg', description: '图二' },
    ]);
    expect(msg._attachmentDescriptions).toEqual([
      expect.stringContaining('获取或识别失败'),
      expect.stringContaining('图二'),
    ]);
  });
});
