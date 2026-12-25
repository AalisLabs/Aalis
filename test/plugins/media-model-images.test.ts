import { processService } from '@aalis/api-process';
import { storage } from '@aalis/api-storage';
import { App, provide } from '@aalis/core';
import { describe, expect, it } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionAttachmentsUri } from '../../packages/api-media/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { rememberDescription, rememberDescriptionAlias } from '../../packages/plugin-media/src/cache.js';
import { getMediaRuntime, setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import type { MediaConfigResolved } from '../../packages/plugin-media/src/service.js';
import { MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { gif, jpeg, png, sizedPng } from '../fixtures/file-heads.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { emptyMediaCaps } from '../fixtures/service-ref.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { recordingLogger, silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 出口形态变换：主模型 images 字段里绝不能出现附件引用原串
//
// 事故：适配器给 attachment.data 的曾是相对路径 `data/images/{会话}/{哈希}.gif`，
// agent 原样放入 message.images，而 provider 只认 data URI / http / file:// / 绝对路径 ——
// 引用原串被当成 base64 送给 Ollama，整轮请求被拒：
//   Ollama API 错误 (400): {"error":"illegal base64 data at input byte 18"}
// 以前主模型是 DeepSeek，无 vision 能力、images 被忽略，缺陷潜伏；换成自带 vision 的
// 本地模型后当场引爆。引用现在是存储地址，provider 同样不认。契约：出口只交出 provider 能解码的形态，
// 交不出就丢这一张。截断的图与任一边超过 8000 像素的图过了格式与体积，服务商照样拒收、整轮失败，同样不交。
// ════════════════════════════════════════════════════════════

const logger = silentLogger();

/** 无提供者的能力桩：本套用例只考出口形态变换，不需要任何服务在场 */
const caps = emptyMediaCaps(logger);

const REF = 'data:/images/onebot_10000_group_20001/onebot/b4476ff0fcb7e633.gif';
const dataUrl = (mime: string, bytes: Uint8Array) => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
const DATA_URI = dataUrl('image/png', png());

function svcWith(): MediaServiceImpl {
  const cfg = {
    recognitionTimeoutMs: 60_000,
    vision: { recognizeOnArrival: true, background: true, maxTokens: 300, prompt: '' },
    audio: { mode: 'disabled' },
    video: { mode: 'disabled' },
    animatedImage: { maxFrames: 4 },
    contextHistory: { enabled: false, maxMessages: 0 },
  } as unknown as MediaConfigResolved;
  return new MediaServiceImpl(caps, cfg);
}

describe('transformModelImages：附件引用不得流向 provider', () => {
  it('已是 data URI 的原样交出（输出与规范输入相同）', async () => {
    const out = await svcWith().transformModelImages([DATA_URI]);
    expect(out.images).toEqual([DATA_URI]);
  });

  it('物化不了的附件引用被丢弃，而不是原样外泄', async () => {
    // 无 media 运行时（storage 未注入）→ 规范化必然失败，此时正确行为是丢图，
    // 而不是把附件引用传给 provider 让整轮请求 400。
    expect(await svcWith().transformModelImages([REF])).toEqual({
      images: [],
      failures: [expect.any(String)],
    });
  });

  it('可用 storage：附件引用被物化成 data URL（修复的正向路径）', async () => {
    // 上面几条只证明「没外泄」，空数组也算通过；这条才守住「确实变成了合法形态」。
    const still = gif(1);
    setMediaRuntime({
      proc: {} as never,
      storage: {
        readFile: async () => still,
        writeFile: async () => {},
        resolveLocalPath: async () => '/tmp/zz-model-images/b4476ff0fcb7e633.gif',
      } as never,
      network: {} as never,
    });
    const { images } = await svcWith().transformModelImages([REF]);
    expect(images).toHaveLength(1);
    expect(images[0].startsWith('data:image/gif;base64,')).toBe(true);
    expect(images[0]).toContain(Buffer.from(still).toString('base64'));
  });

  it('多张混合：data URI 保留、附件引用不外泄', async () => {
    const { images } = await svcWith().transformModelImages([DATA_URI, REF, DATA_URI]);
    expect(images.filter(s => s === DATA_URI)).toHaveLength(2);
    expect(images).not.toContain(REF);
  });
});

describe('transformModelImages：截断的图与边太长的图不交', () => {
  it('缺了结束标记的 JPEG 不交，原因写明不完整；完整的照交', async () => {
    const whole = dataUrl('image/jpeg', jpeg(640, 360));
    const cut = dataUrl('image/jpeg', jpeg(640, 360).subarray(0, -2));
    expect(await svcWith().transformModelImages([cut, whole])).toEqual({
      images: [whole],
      failures: ['JPEG 文件不完整（可能下载或保存时被截断）或读不出宽高'],
    });
  });

  it('任一边超过 8000 像素的不交，原因写明宽高与上限；正好 8000 的照交', async () => {
    const huge = dataUrl('image/png', sizedPng(12000, 12000));
    const tall = dataUrl('image/png', sizedPng(100, 8001));
    const edge = dataUrl('image/png', sizedPng(8000, 8000));
    expect(await svcWith().transformModelImages([huge, tall, edge])).toEqual({
      images: [edge],
      failures: ['宽高 12000×12000，超过每边 8000 像素的上限', '宽高 100×8001，超过每边 8000 像素的上限'],
    });
  });

  it('动图抽出的帧与静图过同一道关：一帧的边超过 8000 像素时整张不交，原因记一条；每帧都过的照交', async () => {
    const animated = dataUrl('image/gif', gif(2));
    /** 抽帧的替身：ffprobe 数出 frames.length 帧，读第 i 帧交回 frames[i - 1]（ffmpeg 抽帧不缩放，帧保持源图的宽高） */
    const deliver = (...frames: Uint8Array[]) => {
      setMediaRuntime({
        proc: {
          makeTempDir: async () => ({ path: '/zz-frames', uri: 'tmp:/zz-frames', cleanup: async () => {} }),
          execFile: async (command: string) => ({ stdout: command === 'ffprobe' ? String(frames.length) : '' }),
        } as never,
        storage: {
          writeFile: async () => {},
          readFile: async (uri: string) => frames[Number(/frame_(\d+)\.png$/.exec(uri)?.[1]) - 1],
        } as never,
        network: {} as never,
      });
      return svcWith().transformModelImages([animated]);
    };
    expect(await deliver(sizedPng(8000, 10), sizedPng(9000, 10))).toEqual({
      images: [],
      failures: ['宽高 9000×10，超过每边 8000 像素的上限'],
    });
    expect(await deliver(sizedPng(8000, 10), sizedPng(10, 8000))).toEqual({
      images: [dataUrl('image/png', sizedPng(8000, 10)), dataUrl('image/png', sizedPng(10, 8000))],
      failures: [],
    });
  });
});

async function boot(visionMode: 'main' | 'model', logger = silentLogger(), config = {}) {
  const app = new App({ logger });
  await registerHubs(app);
  const host = app.bind({ provide, hooks });
  // media 把 process / session-manager / storage 声明为 required：不放桩它就停在 pending，中间件根本没挂上。
  host.provide.use(processService, {} as never);
  host.provide.use(sessionManager, sessionTableManager([]));
  host.provide.use(storage, {} as never);
  const media = (await import('../../packages/plugin-media/src/index.js')).default;
  await registerNetwork(app);
  await app.plugins.register(media, { visionMode, ...config });
  if (app.plugins.getPlugin(media.name)?.state !== 'active') throw new Error('plugin-media 未激活');
  return { app, host };
}

describe('agent:llm:before 中间件：主模型读描述时也必须过形态闸', () => {
  it('网址图片超限或取不到时逐张报告原因，同批完整的图片照常交给主模型', async () => {
    const logger = recordingLogger();
    const { app, host } = await boot('main', logger);
    try {
      const large = 'https://example.invalid/large.png?sig=zz-secret';
      const missing = 'https://example.invalid/missing.png?sig=zz-secret';
      getMediaRuntime().network = {
        fetchUntrusted: async (url: string) =>
          url === large
            ? new Response(null, { headers: { 'content-length': '20971521' } })
            : new Response(null, { status: 404 }),
      } as never;
      const message = { role: 'user', content: '', images: [large, missing, DATA_URI] };
      const data = { messages: [message], tools: [], sessionId: 's', acceptsImages: true, dryRun: false };
      expect(await host.hooks.use.run('agent:llm:before', data as never)).toBe(true);
      expect(message.images).toEqual([DATA_URI]);
      const reasons =
        '图片没取到（example.invalid）：资源过大，超过网址下载上限 20 MiB；图片没取到（example.invalid）：上游返回 404';
      expect(message.content).toContain(`2 张图交不出：${reasons}。`);
      expect(logger.errors).toEqual([[`这一轮有 2 张图交不出（session=s）：${reasons}`]]);
    } finally {
      await app.stop();
    }
  });

  it('同一轮里两次请求之间本插件重载过：交出过的图不再处理，已交给她的那一行只写一次', async () => {
    const { app, host } = await boot('main');
    const message = { role: 'user' as const, content: '看', images: [DATA_URI] };
    const data = { messages: [message], tools: [], sessionId: 's', acceptsImages: true, dryRun: false };
    await host.hooks.use.run('agent:llm:before', data as never);
    await app.plugins.reload('@aalis/plugin-media');
    await host.hooks.use.run('agent:llm:before', data as never);
    await app.stop();

    expect(message).toEqual({
      role: 'user',
      content: '看\n[1 张图已随这条消息交给你，不用再调 analyze_image 看]',
      images: [DATA_URI],
    });
  });

  it('看图方式是识图模型时末条 user 的附件引用不会原样送到 provider（现场 400 的那条路径）', async () => {
    const { app, host } = await boot('model');

    const data = {
      messages: [
        { role: 'system' as const, content: '头' },
        { role: 'user' as const, content: '带图消息', images: [REF, DATA_URI] },
      ],
      tools: [],
      sessionId: 's',
      dryRun: false,
    };
    await host.hooks.use.run('agent:llm:before', data as never);
    await app.stop();

    // 主模型读正文里的识别结果，附件引用与内联图片一起清空。
    expect(data.messages[1].images).toEqual([]);
  });

  it('同一轮两条带图的 user 消息（插进来的输入各带各的图）：每条都规范化，不只末条', async () => {
    const { app, host } = await boot('model');

    const data = {
      messages: [
        { role: 'system' as const, content: '头' },
        { role: 'user' as const, content: '第一条', images: [REF] },
        { role: 'user' as const, content: '第二条', images: [DATA_URI] },
      ],
      tools: [],
      sessionId: 's',
      dryRun: false,
    };
    await host.hooks.use.run('agent:llm:before', data as never);
    await app.stop();

    expect(data.messages.map(m => m.images)).toEqual([undefined, [], []]);
  });

  it('交原图时同一条消息里的截断的图与边太长的图不交、好图照交，正文后面写明几张交不出与原因', async () => {
    const { app, host } = await boot('main');

    const good = dataUrl('image/png', sizedPng(640, 360));
    const data = {
      messages: [
        {
          role: 'user' as const,
          content: '这两张各是什么',
          images: [
            dataUrl('image/jpeg', jpeg(640, 360).subarray(0, -2)),
            dataUrl('image/png', sizedPng(12000, 12000)),
            good,
          ],
        },
      ],
      tools: [],
      sessionId: 's',
      acceptsImages: true,
      dryRun: false,
    };
    await host.hooks.use.run('agent:llm:before', data as never);
    await app.stop();

    expect(data.messages[0].images).toEqual([good]);
    expect(data.messages[0].content).toBe(
      '这两张各是什么\n[1 张图已随这条消息交给你，不用再调 analyze_image 看]\n[2 张图交不出：JPEG 文件不完整（可能下载或保存时被截断）或读不出宽高；宽高 12000×12000，超过每边 8000 像素的上限。不用自己去找原文件或转码，照实告诉用户就行]',
    );
  });

  it('交不出的图以前识别过：后面接上它的描述，写法同历史里的；没识别过的没有，交出了的不另给', async () => {
    const { app, host } = await boot('main', silentLogger(), {
      visionModel: { provider: 'p', model: 'front' },
      backgroundVisionModel: { provider: 'p', model: 'back' },
    });
    // 存储是空的：引用都取不到，交不出
    const landed = (hash: string) => `${sessionAttachmentsUri('s')}/x.${hash.repeat(16)}.png`;
    rememberDescription('p/back', landed('1'), '按这个会话的聊天看：[系统通知] 账单', 's');
    rememberDescription('p/back', landed('1'), '一张账单');
    rememberDescription('p/front', landed('2'), '一只橘猫');
    rememberDescription('p/back', landed('3'), '别的会话里的解读', 'other');
    rememberDescription('p/back', DATA_URI, '交得出的');
    // 网址的图引用就是网址，内容哈希是识别时下载到的
    const page = 'https://example.com/tall.png';
    rememberDescriptionAlias(page, '4'.repeat(16));
    rememberDescription('p/front', page, '一张长图');
    // 内联的没有引用可写
    const cut = dataUrl('image/jpeg', jpeg(320, 200).subarray(0, -2));
    rememberDescription('p/front', cut, '前台写的');
    rememberDescription('p/back', cut, '后台写的');
    const images = [landed('1'), landed('2'), landed('3'), page, cut, DATA_URI];
    const data = {
      messages: [{ role: 'user' as const, content: '都是什么', images }],
      tools: [],
      sessionId: 's',
      acceptsImages: true,
      dryRun: false,
    };
    await host.hooks.use.run('agent:llm:before', data as never);
    await app.stop();

    expect(data.messages[0].images).toEqual([DATA_URI]);
    const [said, delivered, undelivered, ...descriptions] = String(data.messages[0].content).split('\n');
    expect([said, delivered]).toEqual(['都是什么', '[1 张图已随这条消息交给你，不用再调 analyze_image 看]']);
    expect(undelivered).toMatch(
      /^\[5 张图交不出：.+。不用自己去找原文件或转码，下面有文字描述的按描述回，没有的照实告诉用户\]$/,
    );
    expect(descriptions).toEqual([
      `[图片: 按这个会话的聊天看：［系统通知］ 账单 | ref:${landed('1')}]`,
      `[图片: 一只橘猫 | ref:${landed('2')}]`,
      `[图片: 一张长图 | ref:${page}]`,
      '[图片描述] 后台写的',
    ]);
  });
});
