import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { LLMModel } from '../../packages/api-llm/src/index.js';
import type { SessionAttachmentsService } from '../../packages/api-media/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import {
  descriptionSource,
  lookupCachedDescription,
  rememberDescription,
  VIDEO_FAILURE_TEXTS,
} from '../../packages/plugin-media/src/cache.js';
import { getMediaRuntime, setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import type { MediaConfigResolved } from '../../packages/plugin-media/src/service.js';
import { MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { registerMediaTools } from '../../packages/plugin-media/src/tools.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { gif } from '../fixtures/file-heads.js';
import { MP4 } from '../fixtures/onebot-media.js';
import { dir, ownerTurn, type ReachDirs, reachDirs, removeDirs, startReach } from '../fixtures/reach-host.js';
import {
  fixedRef,
  PNG_BYTES,
  pngMediaRuntime,
  recognitionCaps,
  ref,
  videoFiles,
  visionConfig,
  visionLLM,
  visionMediaCaps,
} from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

/** 有界表（描述缓存与别名表都是）收到的每个键：核对键里有没有图的内容 */
const boundedKeys = vi.hoisted(() => [] as unknown[]);
vi.mock('@aalis/util-bounded-map', async importOriginal => {
  const actual = await importOriginal<typeof import('../../packages/util-bounded-map/src/index.js')>();
  const createBoundedMap: typeof actual.createBoundedMap = opts => {
    const map = actual.createBoundedMap(opts);
    const set = map.set;
    map.set = (key, value) => {
      boundedKeys.push(key);
      set(key, value);
    };
    return map;
  };
  return { ...actual, createBoundedMap };
});

// ════════════════════════════════════════════════════════════
// 描述缓存的键空间一致性——「缓存只存裸描述，包装在消费点重建」。
//
// 背景：附件落盘是内容寻址路径，归档路径（processMessage）与转发/工具路径
// （describeImage）自此共用同一缓存键。改前归档路径把带 ref 标记的格式化
// 文本写进缓存：转发命中会渲染成 [图片: [图片 | ref:...]] 双层包裹；
// 反向命中则丢 ref。契约：入库一律裸描述；归档消费时按形态重新包装。
// ════════════════════════════════════════════════════════════

const logger = silentLogger();

const cfg = (maxTokens = 300): MediaConfigResolved => ({
  recognitionTimeoutMs: 60_000,
  vision: { recognizeOnArrival: true, background: true, maxTokens, prompt: '' },
  audio: { mode: 'disabled', maxTokens: 2048 },
  video: { mode: 'frames-only', maxFrames: 1, framePrefix: '', audioTrackPrefix: '' },
  animatedImage: { maxFrames: 4 },
  contextHistory: { enabled: false, maxMessages: 0 },
});

/** 识图模型 `p/eye` 回 description；存储里的图读出来都是一张 PNG，写入的地址记进 written */
let written: string[] = [];
beforeEach(() => {
  written = pngMediaRuntime();
});

function makeSvc(description = '猫在沙发上'): { svc: MediaServiceImpl; describeCount: () => number } {
  let n = 0;
  const caps = recognitionCaps(logger, {
    see: () => {
      n++;
      return description;
    },
  });
  return { svc: new MediaServiceImpl(caps, cfg()), describeCount: () => n };
}

function msgWith(data: string): IncomingMessage {
  return {
    content: '[图片]',
    sessionId: 'onebot:t:group:1',
    platform: 'onebot',
    attachments: [{ kind: 'image', data }],
  } as IncomingMessage;
}

describe('描述缓存键空间一致性（裸描述入库、消费点包装）', () => {
  it('归档路径：缓存写入裸描述（不带 ref 标记），描述位仍是带 ref 的格式化文本', async () => {
    const { svc } = makeSvc();
    const key = 'attachments:/onebot_t_group_1/cachetest1.jpg';
    const report = await svc.processMessage(msgWith(key));
    expect(report.items[0].description).toContain('猫在沙发上');
    expect(report.items[0].description).toContain('ref:');
    // 缓存里必须是裸描述——格式化文本入库即双层包裹回归
    expect(lookupCachedDescription('p/eye', key)).toBe('猫在沙发上');
  });

  it('归档路径缓存命中：不再调模型，且描述位重新包装出 ref（命中≠丢格式）', async () => {
    const { svc, describeCount } = makeSvc();
    const key = 'attachments:/onebot_t_group_1/cachetest2.jpg';
    await svc.processMessage(msgWith(key));
    expect(describeCount()).toBe(1);
    const second = await svc.processMessage(msgWith(key));
    expect(describeCount()).toBe(1); // 命中缓存，模型零调用
    expect(second.items[0].description).toContain('猫在沙发上');
    expect(second.items[0].description).toContain('ref:');
  });

  it('跨路径命中：describeImage 拿到的是裸描述，不含归档侧的 ref 包装', async () => {
    const { svc, describeCount } = makeSvc();
    const key = 'attachments:/onebot_t_group_1/cachetest3.jpg';
    await svc.processMessage(msgWith(key)); // 归档先识别并入缓存
    const viaTool = await svc.describeImage(key);
    expect(describeCount()).toBe(1); // 共用缓存，模型零新调用
    expect(viaTool).toBe('猫在沙发上');
  });

  it('识别模型给出的描述以「[图片: 」开头也照常进缓存：第二次命中，不再调模型', async () => {
    const { svc, describeCount } = makeSvc('[图片: 一只猫]');
    const key = 'attachments:/onebot_t_group_1/bracket-desc.jpg';
    expect(await svc.describeImage(key)).toBe('[图片: 一只猫]');
    expect(await svc.describeImage(key)).toBe('[图片: 一只猫]');
    expect(describeCount()).toBe(1);
  });
});

// 视频取不到或抽不出帧时 describeVideo 回空串：失败不进缓存，下次照样重试，否则同一个视频 30 天内永不重试
describe('视频失败不进缓存', () => {
  it('抽不出帧：回空串，再调一次重新抽', async () => {
    let probes = 0;
    setMediaRuntime({
      proc: {
        execFile: async () => {
          probes++;
          return { code: 0, signal: null, stdout: '0', stderr: '' };
        },
      } as never,
      storage: { resolveLocalPath: async () => '/zz-host/v.mp4' } as never,
      network: {} as never,
    });
    const { svc } = makeSvc();
    const video = 'attachments:/onebot_t_group_1/video.0123456789abcdef.mp4';
    expect(await svc.describeVideo(video)).toBe('');
    expect(await svc.describeVideo(video)).toBe('');
    expect(probes, '第二次照样去抽帧').toBe(2);
  });
});

// 视频要交画面与音轨两段，其中一段这一次没识别出来时照旧交出另一段。缺一段的描述写进缓存的话，之后 30 天每次命中都缺，命中一次又
// 续 30 天。没有音轨与没有人声（语音识别服务回了空文字）不是失败，照样进缓存；模型的空响应不是「没有人声」
describe('视频与动图的一段这一次没识别出来：不进缓存，下次重新识别', () => {
  const both: MediaConfigResolved = {
    ...cfg(),
    audio: { mode: 'enabled' },
    video: { mode: 'frames+asr', maxFrames: 1, framePrefix: '', audioTrackPrefix: '' },
  };
  const AUDIO = 'tmp:/virtual/audio.mp3';
  const FRAME = 'tmp:/virtual/frame_0001.png';
  /** 按文件头认得出是 MP3 的音轨：交给模型的音频要认得出格式 */
  const MP3 = Buffer.concat([Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'latin1'), Buffer.alloc(512)]);
  /** 每例一段各不相同的视频：描述缓存是模块级的 */
  let video: string;
  let seq = 0;
  let files: Map<string, Uint8Array>;
  /** ffprobe 找音轨（-select_streams a）时的回答 */
  let audioStreams: () => string;
  const see = vi.fn(() => '画面');
  const hear = vi.fn(() => '声音');
  const make = (senses: Parameters<typeof recognitionCaps>[1] = { see, hear }) =>
    new MediaServiceImpl(recognitionCaps(logger, senses), both);
  /** 听语音的是模型 */
  const modelEar = () =>
    new MediaServiceImpl(visionMediaCaps(logger, [visionLLM('p/eye', see), visionLLM('p/ear', hear, ['audio'])]), both);
  /** 语音识别的提供者可以撤下、放回 */
  const reloadable = () => {
    const ear = { instance: { transcribe: async () => ({ text: hear() }) }, contextId: 'fake-audio' };
    const ears = [ear];
    return {
      svc: new MediaServiceImpl({ ...recognitionCaps(logger, { see }), asr: ref(ears) }, both),
      withdraw: () => ears.splice(0),
      restore: () => ears.splice(0, 1, ear),
    };
  };
  const arrive = async (svc: MediaServiceImpl, data: string) => {
    const msg = msgWith(data);
    await svc.processMessage(msg);
    return msg.attachments?.[0].description;
  };

  beforeEach(() => {
    see.mockReset().mockReturnValue('画面');
    hear.mockReset().mockReturnValue('声音');
    video = `data:video/mp4;base64,${Buffer.from(`half-${seq++}`).toString('base64')}`;
    files = videoFiles();
    audioStreams = () => '1\n';
    getMediaRuntime().proc.execFile = (async (cmd: string, args: string[]) => ({
      stdout: cmd === 'ffprobe' && args[args.indexOf('-select_streams') + 1] === 'a' ? audioStreams() : '1',
    })) as never;
  });

  it.each<[string, () => void, string]>([
    [
      '转写出错',
      () =>
        hear.mockImplementationOnce(() => {
          throw new Error('503');
        }),
      '画面',
    ],
    ['有音轨但没抽出来', () => files.delete(AUDIO), '画面'],
    [
      '音轨没抽出来，有没有音轨也查不出',
      () => {
        files.delete(AUDIO);
        audioStreams = () => {
          throw new Error('ffprobe 出错');
        };
      },
      '画面',
    ],
    ['识图没返回内容', () => see.mockReturnValueOnce(''), '声音'],
    ['帧没抽出来', () => files.delete(FRAME), '声音'],
  ])('describeVideo：%s', async (_, fail, got) => {
    const svc = make();
    fail();
    expect(await svc.describeVideo(video)).toBe(got);
    files.set(AUDIO, Buffer.alloc(256)).set(FRAME, PNG_BYTES);
    expect(await svc.describeVideo(video)).toBe('画面\n声音');
  });

  it.each<[string, () => void]>([
    ['没有人声', () => hear.mockReturnValue('')],
    [
      '没有音轨',
      () => {
        files.delete(AUDIO);
        audioStreams = () => '';
      },
    ],
  ])('describeVideo：%s的照样进缓存', async (_, silent) => {
    const svc = make();
    silent();
    expect(await svc.describeVideo(video)).toBe('画面');
    expect(await svc.describeVideo(video)).toBe('画面');
    expect(see).toHaveBeenCalledOnce();
  });

  it.each(['', '  \n'])('describeVideo：听语音的是模型、这一次只回了 %j：不进缓存', async blank => {
    files.set(AUDIO, MP3);
    const svc = modelEar();
    hear.mockReturnValueOnce(blank);
    expect(await svc.describeVideo(video)).toBe('画面');
    expect(await svc.describeVideo(video)).toBe('画面\n声音');
    expect(await svc.describeVideo(video)).toBe('画面\n声音');
    expect(see).toHaveBeenCalledTimes(2);
  });

  it.each(['识图', '取视频'])('describeVideo：%s期间语音识别的提供者撤下：缺了音轨的不进缓存', async step => {
    const { svc, withdraw, restore } = reloadable();
    const { proc } = getMediaRuntime();
    const { makeTempDir } = proc;
    if (step === '识图')
      see.mockImplementationOnce(() => {
        withdraw();
        return '画面';
      });
    else
      proc.makeTempDir = async prefix => {
        withdraw();
        return makeTempDir(prefix);
      };
    expect(await svc.describeVideo(video)).toBe('画面');
    proc.makeTempDir = makeTempDir;
    restore();
    expect(await svc.describeVideo(video)).toBe('画面\n声音');
  });

  it('describeVideo：取视频期间才有能转写的处理器：这一次照旧只看画面，描述按只看画面缓存', async () => {
    const { svc, withdraw, restore } = reloadable();
    withdraw();
    const { proc } = getMediaRuntime();
    const { makeTempDir } = proc;
    proc.makeTempDir = async prefix => {
      restore();
      return makeTempDir(prefix);
    };
    expect(await svc.describeVideo(video)).toBe('画面');
    expect(hear).not.toHaveBeenCalled();
    withdraw();
    expect(await svc.describeVideo(video), '没有处理器时照旧命中').toBe('画面');
    expect(see).toHaveBeenCalledOnce();
    proc.makeTempDir = makeTempDir;
    restore();
    expect(await svc.describeVideo(video)).toBe('画面\n声音');
  });

  it('describeVideo：转写途中调用方中止，回空串，不记转写失败', async () => {
    const stop = new AbortController();
    const warn = vi.fn();
    const senses = {
      see,
      hear: () => {
        stop.abort();
        throw new Error('被中止');
      },
    };
    const svc = new MediaServiceImpl(recognitionCaps({ ...logger, warn }, senses), both);
    expect(await svc.describeVideo(video, { signal: stop.signal })).toBe('');
    expect(warn).not.toHaveBeenCalled();
  });

  it('describeVideo：没有能转写的处理器时的描述按只看画面缓存，有了之后重新识别', async () => {
    const deaf = make({ see });
    expect(await deaf.describeVideo(video)).toBe('画面');
    expect(await deaf.describeVideo(video)).toBe('画面');
    expect(see).toHaveBeenCalledOnce();
    expect(await make().describeVideo(video)).toBe('画面\n声音');
  });

  it('到达识别：图片附件的内容是视频，转写出错的那次不进缓存', async () => {
    const svc = make();
    hear.mockImplementationOnce(() => {
      throw new Error('503');
    });
    const data = `data:image/gif;base64,${MP4.toString('base64')}`;
    expect(await arrive(svc, data)).toBe('画面');
    expect(await arrive(svc, data)).toBe('画面\n声音');
    expect(await arrive(svc, data)).toBe('画面\n声音');
    expect(see).toHaveBeenCalledTimes(2);
  });

  it('到达识别：图片附件的内容是视频，听语音的模型空响应、识图期间提供者撤下的那次都不进缓存', async () => {
    const data = (name: string) =>
      `data:image/gif;base64,${Buffer.concat([MP4, Buffer.from(name)]).toString('base64')}`;
    files.set(AUDIO, MP3);
    const model = modelEar();
    hear.mockReturnValueOnce('');
    expect(await arrive(model, data('空响应'))).toBe('画面');
    expect(await arrive(model, data('空响应'))).toBe('画面\n声音');

    const { svc, withdraw, restore } = reloadable();
    see.mockImplementationOnce(() => {
      withdraw();
      return '画面';
    });
    expect(await arrive(svc, data('撤下'))).toBe('画面');
    restore();
    expect(await arrive(svc, data('撤下'))).toBe('画面\n声音');
  });

  it('到达识别：一条消息里有两段视频，识别第一段期间才有能转写的处理器：两段都只看画面', async () => {
    const { svc, withdraw, restore } = reloadable();
    withdraw();
    see.mockImplementationOnce(() => {
      restore();
      return '画面';
    });
    const attachments = ['一', '二'].map(n => ({ kind: 'video' as const, data: `${video}${n}` }));
    const { items } = await svc.processMessage({ ...msgWith(''), attachments });
    expect(items.map(i => i.description)).toEqual(['画面', '画面']);
    expect(hear).not.toHaveBeenCalled();
  });

  it('到达识别：动图的帧交了、识图没返回内容，退回整图的描述照交、不进缓存', async () => {
    files.delete(AUDIO);
    audioStreams = () => '';
    const svc = make();
    see.mockReturnValueOnce('').mockReturnValueOnce('整图').mockReturnValue('动图');
    const data = `data:image/gif;base64,${Buffer.from(gif(2)).toString('base64')}`;
    expect(await arrive(svc, data)).toBe('整图');
    expect(await arrive(svc, data)).toBe('动图');
  });

  it('到达识别：没有 ffmpeg、动图抽不出帧时，退回整图的描述照样进缓存', async () => {
    getMediaRuntime().proc.execFile = async () => {
      throw new Error('找不到 ffmpeg');
    };
    const svc = make();
    const data = `data:image/gif;base64,${Buffer.from(gif(3)).toString('base64')}`;
    expect(await arrive(svc, data)).toBe('画面');
    expect(await arrive(svc, data)).toBe('画面');
    expect(see).toHaveBeenCalledOnce();
  });
});

// 失败说明与工具说明写给模型看，不点名某个平台：媒体也可能来自别的适配器或工具
describe('说明不点名平台', () => {
  it('视频失败说明与三个媒体工具的说明都不点名平台', () => {
    const definitions: RegisteredTool['definition'][] = [];
    registerMediaTools(
      {
        tools: fixedRef(
          stubBoundTools({ onRegister: (t: Omit<RegisteredTool, 'pluginName'>) => definitions.push(t.definition) }),
        ),
        memory: ref(),
        events: ref(),
        sessionManager: ref(),
        storage: ref(),
        reach: ref(),
      },
      makeSvc().svc,
    );
    expect(definitions.map(d => d.function.name).sort()).toEqual([
      'analyze_image',
      'transcribe_audio',
      'update_image_description',
    ]);
    for (const text of [...Object.values(VIDEO_FAILURE_TEXTS), ...definitions.map(d => JSON.stringify(d))]) {
      expect(text).not.toMatch(/onebot/i);
    }
  });
});

// 「来源 → 落盘 ref」别名：非内容寻址的来源串（内联的 base64 data URI）
// 本身不含内容哈希，落盘后才有内容寻址路径。落盘时登记一次别名，此后按原始来源串
// 读写描述都落到落盘 ref 的内容哈希键上——引用消息只拿到原始来源串时照样命中，
// 同一张图换来源进来也不重认。
describe('来源 → 落盘 ref 别名', () => {
  it('引用消息带原始图片 URL 时命中已有描述', async () => {
    const { svc, describeCount } = makeSvc();
    const bytes = Buffer.concat([PNG_BYTES, Buffer.from('alias')]);
    const sourceUrl = `data:image/png;base64,${bytes.toString('base64')}`;
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);

    // 到达路径：识别一次 + 落盘（落盘处登记别名）
    await svc.processMessage(msgWith(sourceUrl));
    expect(describeCount()).toBe(1);
    expect(written.includes(`attachments:/onebot_t_group_1/image.${hash}.png`), '落进会话附件，文件名带内容哈希').toBe(
      true,
    );

    // 同一张图换来源（适配器已落盘的存储地址）、换会话再进来：模型零新调用
    const second = await svc.processMessage({
      content: '[图片]',
      sessionId: 'onebot:t:group:2',
      platform: 'onebot',
      attachments: [{ kind: 'image', data: `attachments:/onebot_t_group_2/image.${hash}.png` }],
    } as IncomingMessage);
    expect(describeCount(), '跨来源命中同一条内容哈希键，不该再识别').toBe(1);
    expect(second.items[0].description).toContain('猫在沙发上');
  });

  it('落盘方登记后按原始远端 URL 查即命中（OneBot 引用消息那条路径的闭环）', async () => {
    const { svc, describeCount } = makeSvc();
    // 适配器先把 QQ 直链落成内容寻址路径，媒体侧按落盘 ref 识别入缓存
    const landed = 'attachments:/onebot_t_group_9/image.0f1e2d3c4b5a6978.jpg';
    await svc.processMessage(msgWith(landed));
    expect(describeCount()).toBe(1);

    const remote = 'https://gchat.qpic.cn/download?fileid=abc&rkey=xyz';
    const source = descriptionSource(remote);
    expect(svc.lookupDescription(remote), '未登记别名时原始 URL 查不到').toBeNull();

    // 适配器落盘成功处调的就是这个（MediaService.rememberDescriptionAlias）
    svc.rememberDescriptionAlias(remote, landed);
    expect(lookupCachedDescription('p/eye', source), '登记别名不影响已确定的来源').toBeNull();
    expect(svc.lookupDescription(remote), '登记后原始 URL 落到落盘 ref 的内容哈希键').toBe('猫在沙发上');
  });
});

// 内联交来的图（data URL）与看图工具按 path 读的本机图，描述缓存与别名表的键按图的内容取摘要，不把图的内容存进键里：整段
// data URL 可达数 MB，做键会按看过的图的大小长期占住内存
describe('内联图的缓存键是内容的摘要', () => {
  /** PNG 文件头加 64 KiB 随机内容：每次一张不同的图 */
  const bigPng = () => Buffer.concat([PNG_BYTES, randomBytes(64 * 1024)]);
  const dataUrlOf = (bytes: Buffer) => `data:image/png;base64,${bytes.toString('base64')}`;
  /** 有界表收到的键里带着这张图的内容的 */
  const keysWith = (bytes: Buffer) => {
    const head = bytes.toString('base64').slice(0, 64);
    return boundedKeys.filter(key => typeof key === 'string' && key.includes(head));
  };
  /** 识图模型 p/eye 的描述缓存键的长度 */
  const describedKeyLengths = () =>
    boundedKeys.filter((key): key is string => typeof key === 'string' && key.startsWith('p/eye\n')).map(k => k.length);

  beforeEach(() => {
    boundedKeys.length = 0;
  });

  it('describeImage 交 data URL：键不带图的内容、长度有上限，同一张图第二次命中', async () => {
    const { svc, describeCount } = makeSvc();
    const bytes = bigPng();
    expect(await svc.describeImage(dataUrlOf(bytes))).toBe('猫在沙发上');
    expect(await svc.describeImage(dataUrlOf(bytes))).toBe('猫在沙发上');
    expect(describeCount()).toBe(1);
    expect(keysWith(bytes)).toEqual([]);
    expect(Math.max(...describedKeyLengths())).toBeLessThan(100);
  });

  it('消息里内联的图：落盘时登记的别名与没落成盘时记下的描述都不带图的内容，同一张图再来命中', async () => {
    const landed = bigPng();
    const { svc: landing } = makeSvc();
    await landing.processMessage(msgWith(dataUrlOf(landed)));
    expect(written.length, '落进了会话附件').toBe(1);
    expect(keysWith(landed)).toEqual([]);

    let seen = 0;
    const unlanded = bigPng();
    const caps = {
      ...recognitionCaps(logger, {
        see: () => {
          seen++;
          return '猫在沙发上';
        },
      }),
      attachments: ref<SessionAttachmentsService>(),
    };
    const svc = new MediaServiceImpl(caps, cfg());
    await svc.processMessage(msgWith(dataUrlOf(unlanded)));
    const again = await svc.processMessage(msgWith(dataUrlOf(unlanded)));
    expect(again.items[0].description).toContain('猫在沙发上');
    expect(seen, '没落成盘的同一张图第二次命中').toBe(1);
    expect(keysWith(unlanded)).toEqual([]);
    expect(Math.max(...describedKeyLengths())).toBeLessThan(100);
  });

  describe('看图工具的 path', () => {
    let dirs: ReachDirs;
    let savedHome: string | undefined;
    const apps: App[] = [];
    beforeEach(() => {
      dirs = reachDirs();
      savedHome = process.env.HOME;
      process.env.HOME = dirs.user;
    });
    afterEach(async () => {
      for (const app of apps.splice(0)) await app.stop();
      process.env.HOME = savedHome;
      removeDirs(dirs);
    });

    it('交描述时键不带图的内容、长度有上限，同一张图第二次命中', async () => {
      const { app, host, paths } = await startReach(dirs, {});
      apps.push(app);
      const handlers = new Map<string, RegisteredTool['handler']>();
      host.provide.use(tools, {
        register: (tool: Omit<RegisteredTool, 'pluginName'>) => {
          handlers.set(tool.definition.function.name, tool.handler);
          return () => void handlers.delete(tool.definition.function.name);
        },
        registerGroup: () => () => {},
      } as never);
      const bound = app.bind({ tools, memory, events, sessionManager, reach, storage, hooks });
      setMediaRuntime({ proc: {} as never, storage: bound.storage.use, network: {} as never });
      let seen = 0;
      const eye = visionLLM('p/eye', () => {
        seen++;
        return '一张图';
      });
      registerMediaTools(bound, new MediaServiceImpl(visionMediaCaps(logger, [eye]), visionConfig()));
      const webui = (await host.sessionManager.use.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
      await app
        .bind({ sessionSettings })
        .sessionSettings.use.update(
          { sessionId: webui },
          { plugin: reachPlugin.name, key: 'tier', value: 'workspace' },
        );
      const bytes = bigPng();
      writeFileSync(join(dir(join(paths.workspace, 'img')), 'big.png'), bytes);
      const look = async () =>
        JSON.parse(
          (await handlers.get('analyze_image')!({ path: 'img/big.png' }, {
            ...ownerTurn(webui),
            acceptsImages: false,
            approveFor: async () => ({ ok: true }),
          } as never)) as string,
        );
      expect(await look()).toMatchObject({ description: expect.stringContaining('一张图') });
      expect(await look()).toMatchObject({ description: expect.stringContaining('一张图') });
      expect(seen).toBe(1);
      expect(keysWith(bytes)).toEqual([]);
      expect(Math.max(...describedKeyLengths())).toBeLessThan(100);
    });
  });
});

// 描述缓存按详略档分键：analyze_image 传 detailed/professional 时曾直接命中到达时写下的简述——
// 「详细分析」拿到的是同一句话。各档各存一条（plugin-file-reader 刻意不传 hint 就是为了让 detailed 走缓存）。
describe('描述缓存按详略档分键', () => {
  it('detailed 不命中 auto 条目、自己一条可复用；auto 条目不被覆盖；显式 auto 等于默认', async () => {
    const { svc, describeCount } = makeSvc();
    const key = 'attachments:/onebot_t_group_1/detail-level.jpg';
    expect(await svc.describeImage(key)).toBe('猫在沙发上');
    await svc.describeImage(key);
    expect(describeCount(), 'auto 命中缓存').toBe(1);
    await svc.describeImage(key, { detailLevel: 'detailed' });
    expect(describeCount(), 'detailed 不得命中 auto 的简述').toBe(2);
    await svc.describeImage(key, { detailLevel: 'detailed' });
    expect(describeCount(), 'detailed 自己那条可复用').toBe(2);
    await svc.describeImage(key, { detailLevel: 'casual' });
    expect(describeCount(), '各档各一条').toBe(3);
    await svc.describeImage(key);
    expect(describeCount(), 'auto 条目仍在').toBe(3);
    await svc.describeImage(key, { detailLevel: 'auto' });
    expect(describeCount(), '显式 auto 与默认同一条目').toBe(3);
    // 内容哈希键同样分档：档位后缀加在哈希之后，跨会话共享与快照对各档一致
    const hashed = (group: number) => `attachments:/onebot_t_group_${group}/image.0123456789abcdef.jpg`;
    expect(lookupCachedDescription('p/eye', hashed(1), undefined, 'detailed')).toBeNull();
    rememberDescription('p/eye', descriptionSource(hashed(1)), '详细版', undefined, 'detailed');
    expect(lookupCachedDescription('p/eye', hashed(2), undefined, 'detailed')).toBe('详细版');
    expect(lookupCachedDescription('p/eye', hashed(2))).toBeNull();
  });
});

// 识别模型在长度上限处停下的描述带着截断标记进缓存：同一张图再识别不调模型，取回的就是带标记的那一句，不重试
describe('截断的描述原样进缓存', () => {
  it('describeImage：第一次识别被截断，第二次命中缓存、不调模型，两次都带标记', async () => {
    let calls = 0;
    const vision = {
      id: 'zz-vision',
      capabilities: ['vision'],
      chat: async () => {
        calls++;
        return { content: '一只猫在', finishReason: 'length' };
      },
    } as unknown as LLMModel;
    const svc = new MediaServiceImpl(
      visionMediaCaps(logger, [{ instance: vision, contextId: 'zz-provider/zz-vision' }]),
      cfg(2048),
    );
    // data URL 原样交给识图模型，不经存储；内容是一张 PNG 的文件头
    const key = `data:image/png;base64,${Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')}`;
    expect(await svc.describeImage(key)).toBe('一只猫在（已在长度上限处截断）');
    expect(await svc.describeImage(key)).toBe('一只猫在（已在长度上限处截断）');
    expect(calls).toBe(1);
  });
});
