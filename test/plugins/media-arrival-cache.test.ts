import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranscribeInput as AsrInput } from '../../packages/api-asr/src/index.js';
import { type MediaService, sessionAttachmentsUri } from '../../packages/api-media/src/index.js';
import type { MemoryService } from '../../packages/api-memory/src/index.js';
import type { LifecycleCap } from '../../packages/core/src/index.js';
import {
  clearDescriptionCache,
  DESCRIPTION_KINDS,
  flushDescriptionCache,
  loadDescriptionCache,
} from '../../packages/plugin-media/src/cache.js';
import { getMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import { type MediaConfigResolved, MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import type { IncomingMessage, SessionStepMessage } from '../../packages/schema-message/src/index.js';
import { MP4, WAV } from '../fixtures/onebot-media.js';
import {
  fixedRef,
  frameProcess,
  PNG_BYTES,
  ref,
  videoFiles,
  visionLLM,
  visionMediaCaps,
} from '../fixtures/service-ref.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 收到的图片、视频与语音共用一份描述缓存，按内容认：同一段内容从哪个网址、以哪种写法来都是同一条。带了会话语境识别的只在
// 本会话复用。缓存是模块级共享的，各用例的内容各不相同。
// ════════════════════════════════════════════════════════════

type Kind = 'image' | 'video' | 'audio';
const KINDS: Kind[] = ['image', 'video', 'audio'];
const SNAPSHOT = 'data:/media/descriptions.json';
const LANDED_EXT = { image: 'png', video: 'mp4', audio: 'wav' } as const;
const MIME = { image: 'image/png', video: 'video/mp4', audio: 'audio/wav' } as const;
const always = new AbortController().signal;

const fresh = (kind: Kind) => Buffer.concat([{ image: PNG_BYTES, video: MP4, audio: WAV }[kind], randomBytes(16)]);
const hashOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex').slice(0, 16);
const inline = (kind: Kind, bytes: Buffer) => `data:${MIME[kind]};base64,${bytes.toString('base64')}`;
const landedAt = (kind: Kind, bytes: Uint8Array, session = 'elsewhere') =>
  `${sessionAttachmentsUri(session)}/x.${hashOf(bytes)}.${LANDED_EXT[kind]}`;

const base: MediaConfigResolved = {
  recognitionTimeoutMs: 60_000,
  vision: { recognizeOnArrival: true, background: true },
  audio: { mode: 'enabled' },
  video: { mode: 'frames+asr', maxFrames: 1, framePrefix: '[画面] ', audioTrackPrefix: '[音轨] ' },
  animatedImage: { maxFrames: 1 },
  contextHistory: { enabled: false, maxMessages: 4 },
};
const withContext: MediaConfigResolved = { ...base, contextHistory: { enabled: true, maxMessages: 4 } };

let files: Map<string, Uint8Array | string>;
let web: Map<string, Buffer<ArrayBuffer>>;
let fetched: string[];
let probed: string[];
beforeEach(() => {
  files = videoFiles();
  // 抽出的音轨按文件头认得出是 MP3，能听语音的模型不必转码
  files.set('tmp:/virtual/audio.mp3', Buffer.concat([Buffer.from('ID3\x03'), Buffer.alloc(300)]));
  web = new Map();
  fetched = [];
  probed = [];
  const runtime = getMediaRuntime();
  runtime.proc = frameProcess(probed);
  runtime.storage.resolveLocalPath = async (uri: string) => `/local/${uri}`;
  runtime.network = {
    fetchUntrusted: async (url: string) => {
      fetched.push(url);
      const body = web.get(url);
      return body ? new Response(body) : new Response(null, { status: 404 });
    },
  } as never;
});

interface Setup {
  config?: MediaConfigResolved;
  /** 识图模型的条目 id；null 没有识图模型 */
  eye?: string | null;
  see?: () => string | Promise<string>;
  /** 听语音的：语音识别服务（model 是它转写用的模型），或能听语音的模型 */
  ear?: { asr: string; model?: string } | { llm: string };
  hear?: (input?: AsrInput) => string | Promise<string>;
}

/** 真的媒体服务，识图模型与听语音的是替身；calls 是它们被调的次数 */
function service({
  config = base,
  eye = 'p/eye',
  see = () => '一只猫',
  ear = { asr: 'ear' },
  hear = () => '你好',
}: Setup = {}) {
  const calls = { see: 0, hear: 0 };
  const steps: SessionStepMessage[] = [];
  const logs: string[] = [];
  const listen = (input?: AsrInput) => {
    calls.hear++;
    return hear(input);
  };
  const models = eye
    ? [
        visionLLM(eye, () => {
          calls.see++;
          return see();
        }),
      ]
    : [];
  const logger = { ...silentLogger(), debug: (line: string) => void logs.push(line) };
  const caps = visionMediaCaps(logger, models);
  const lifecycle = new AbortController();
  caps.lifecycle = fixedRef({ signal: lifecycle.signal } as LifecycleCap);
  caps.events = fixedRef({
    emit: async (name: string, data: SessionStepMessage) => {
      if (name === 'session:step') steps.push(data);
    },
  } as never);
  if ('asr' in ear) {
    caps.asr = ref([
      {
        contextId: ear.asr,
        instance: { model: ear.model ?? 'm', transcribe: async (input: AsrInput) => ({ text: await listen(input) }) },
      },
    ]);
  } else caps.llm = ref([...models, visionLLM(ear.llm, () => listen(), ['audio'])]);
  return {
    svc: new MediaServiceImpl(caps, config),
    calls,
    steps,
    /** 写明用了缓存的那几行（debug） */
    reusedLines: () => logs.filter(line => line.includes('命中缓存')),
    caps,
    stop: () => lifecycle.abort(new Error('停用')),
  };
}

const message = (kind: Kind, data: string, sessionId = 'room-a'): IncomingMessage => ({
  sessionId,
  platform: 'onebot',
  content: '看这个',
  attachments: [{ kind, data }],
});

/** 收到一条带这个附件的消息，交回写进描述位的话（去掉各自的引用，好比较） */
async function receive(svc: MediaService, kind: Kind, data: string, sessionId?: string) {
  const msg = message(kind, data, sessionId);
  await svc.processMessage(msg);
  return msg._attachmentDescriptions?.[0]?.replace(/ \| ref:[^\]]+/, '');
}

const once = { image: { see: 1, hear: 0 }, video: { see: 1, hear: 1 }, audio: { see: 0, hear: 1 } } as const;

describe('按内容认', () => {
  it.each(KINDS)('同一段内容换了网址、换成内联数据或存储地址再来（%s）：不再识别，文字与第一次相同', async kind => {
    const { svc, calls } = service();
    const bytes = fresh(kind);
    const [first, second] = ['a', 'b'].map(host => `https://${host}.example.invalid/${hashOf(bytes)}`);
    web.set(first, bytes).set(second, bytes);
    const text = await receive(svc, kind, first);
    expect(text).toContain(kind === 'audio' ? '你好' : '一只猫');
    expect(calls).toEqual(once[kind]);
    const frames = probed.length;

    files.set('workspace:/raw.bin', bytes);
    for (const data of [first, second, inline(kind, bytes), landedAt(kind, bytes), 'workspace:/raw.bin']) {
      expect(await receive(svc, kind, data), data.slice(0, 40)).toContain(text!.replace(/^\[\S+ |\]$/g, ''));
    }
    expect(calls, '一次都没有再调模型').toEqual(once[kind]);
    expect(probed.length, '没有再抽帧').toBe(frames);
    expect(fetched, '取过的网址不再取，没见过的取回来算').toEqual([first, second]);
  });

  it.each(KINDS)('落过盘的网址按盘上那份认，不下载（%s）；盘上那份不在了就取网址，按取到的内容记', async kind => {
    const { svc, calls } = service();
    const [bytes, other] = [fresh(kind), fresh(kind)];
    const url = `https://example.invalid/${hashOf(bytes)}`;
    const landed = landedAt(kind, bytes);
    files.set(landed, bytes);
    svc.rememberDescriptionAlias(url, landed);
    await receive(svc, kind, url);
    await receive(svc, kind, url);
    expect(fetched).toEqual([]);
    expect(calls).toEqual(once[kind]);

    const gone = `https://example.invalid/${hashOf(other)}`;
    svc.rememberDescriptionAlias(gone, `attachments:/gone/x.0123456789abcdef.${LANDED_EXT[kind]}`);
    web.set(gone, other);
    await receive(svc, kind, gone);
    expect(fetched).toEqual([gone]);
    await receive(svc, kind, inline(kind, other));
    expect(calls).toEqual({ see: 2 * once[kind].see, hear: 2 * once[kind].hear });
  });

  it.each(KINDS)('按需识别与到达识别共用（%s）', async kind => {
    const { svc, calls } = service();
    const data = inline(kind, fresh(kind));
    await receive(svc, kind, data);
    const text = {
      image: () => svc.describeImage(data),
      video: () => svc.describeVideo(data),
      audio: () => svc.transcribe({ kind, data }),
    }[kind];
    expect(await text()).toBe({ image: '一只猫', video: '[画面] 一只猫\n[音轨] 你好', audio: '你好' }[kind]);
    expect(calls).toEqual(once[kind]);
  });

  it('只有网址登记得了别名：自己定得出内容的，别名指到哪都按它自己的内容认', async () => {
    const { svc } = service();
    const [data, other] = [inline('image', fresh('image')), landedAt('image', fresh('image'))];
    await receive(svc, 'image', data);
    svc.rememberDescriptionAlias(data, other);
    expect(svc.lookupDescription(data)).toBe('一只猫');
  });

  it('指定了语种的转写不用、也不改存下的', async () => {
    const heard: Array<string | undefined> = [];
    const { svc } = service({
      hear: input => {
        heard.push(input?.language);
        return `按 ${input?.language ?? '默认'} 听`;
      },
    });
    const data = inline('audio', fresh('audio'));
    expect(await svc.transcribe({ kind: 'audio', data }, { language: 'ja' })).toBe('按 ja 听');
    expect(await svc.transcribe({ kind: 'audio', data })).toBe('按 默认 听');
    expect(await svc.transcribe({ kind: 'audio', data }, { language: 'ja' })).toBe('按 ja 听');
    expect(await svc.transcribe({ kind: 'audio', data })).toBe('按 默认 听');
    expect(heard).toEqual(['ja', undefined, 'ja']);
  });
});

describe('存储地址里的视频算摘要', () => {
  it('按流读，不整份读进内存', async () => {
    const { svc, calls } = service({ config: { ...base, video: { ...base.video, mode: 'frames-only' } } });
    const { storage } = getMediaRuntime();
    const [read, streamed] = [vi.spyOn(storage, 'readFile'), vi.spyOn(storage, 'createReadStream')];
    const uri = 'workspace:/big.mp4';
    const bytes = fresh('video');
    // 替身的读流从 readFile 取字节：换成自己的，好分清是谁读的
    streamed.mockImplementation(
      async () => ({ stream: Readable.from([bytes.subarray(0, 9), bytes.subarray(9)]) }) as never,
    );
    await receive(svc, 'video', uri);
    await receive(svc, 'video', inline('video', bytes));
    expect(calls.see, '分段读出的与整份的是同一个内容').toBe(1);
    expect(probed).toEqual([`/local/${uri}`]);
    expect(read.mock.calls.map(([at]) => at)).not.toContain(uri);
  });

  it.each(['停用', '到时限'])('读到一半%s：读流关掉，不识别', async how => {
    const { svc, calls, stop } = service({ config: { ...base, recognitionTimeoutMs: how === '停用' ? 60_000 : 30 } });
    const stream = new Readable({ read() {} });
    stream.push('开头');
    getMediaRuntime().storage.createReadStream = async () => ({ stream }) as never;
    const receiving = receive(svc, 'video', 'workspace:/slow.mp4');
    if (how === '停用') {
      await vi.waitFor(() => expect(stream.readableFlowing).not.toBeNull());
      stop();
    }
    await receiving;
    await vi.waitFor(() => expect(stream.destroyed).toBe(true));
    expect(calls).toEqual({ see: 0, hear: 0 });
  });
});

describe('识别它的换了就重认', () => {
  it.each(['image', 'video'] as const)('换了识图模型（%s）', async kind => {
    const data = inline(kind, fresh(kind));
    const [one, two] = [service({ eye: 'p/one', see: () => '甲看' }), service({ eye: 'p/two', see: () => '乙看' })];
    expect(await receive(one.svc, kind, data)).toContain('甲看');
    expect(await receive(two.svc, kind, data)).toContain('乙看');
    expect(await receive(one.svc, kind, data), '换回来的还认得').toContain('甲看');
    expect([one.calls.see, two.calls.see]).toEqual([1, 1]);
  });

  it.each(['video', 'audio'] as const)('换了转写的处理器（%s）', async kind => {
    const data = inline(kind, fresh(kind));
    const one = service({ ear: { asr: 'one' }, hear: () => '甲听' });
    const two = service({ ear: { asr: 'two' }, hear: () => '乙听' });
    expect(await receive(one.svc, kind, data)).toContain('甲听');
    expect(await receive(two.svc, kind, data)).toContain('乙听');
    expect(await receive(one.svc, kind, data), '换回来的还认得').toContain('甲听');
    expect([one.calls.hear, two.calls.hear]).toEqual([1, 1]);
  });

  it.each(['video', 'audio'] as const)('语音识别服务还是那一个，换了它的模型（%s）', async kind => {
    const data = inline(kind, fresh(kind));
    const small = service({ ear: { asr: 'ear', model: 'small' }, hear: () => '听错了' });
    const large = service({ ear: { asr: 'ear', model: 'large' }, hear: () => '听对了' });
    expect(await receive(small.svc, kind, data)).toContain('听错了');
    expect(await receive(large.svc, kind, data)).toContain('听对了');
    expect(await receive(small.svc, kind, data), '换回来的还认得').toContain('听错了');
    expect([small.calls.hear, large.calls.hear]).toEqual([1, 1]);
  });

  it('不再转写音轨之后不拿带转写的那份', async () => {
    const data = inline('video', fresh('video'));
    expect(await receive(service().svc, 'video', data)).toBe('[画面] 一只猫\n[音轨] 你好');
    const silent = service({ config: { ...base, video: { ...base.video, mode: 'frames-only' } } });
    expect(await receive(silent.svc, 'video', data)).toBe('[画面] 一只猫');
  });
});

describe('没识别全的不进缓存', () => {
  const fail = () => Promise.reject(new Error('模型出错'));
  it.each<[what: string, kind: Kind, setup: Setup]>([
    ['视频的画面成了、转写出错', 'video', { hear: fail }],
    ['视频的转写成了、画面没返回内容', 'video', { see: () => '' }],
    ['视频不识别画面、也没有人声', 'video', { eye: null, hear: () => '' }],
    ['语音没有人声', 'audio', { hear: () => '' }],
    ['语音转写出错', 'audio', { hear: fail }],
    ['图片识别出错', 'image', { see: fail }],
  ])('%s：下一次照样识别', async (_, kind, setup) => {
    const data = inline(kind, fresh(kind));
    await receive(service(setup).svc, kind, data);
    const { svc, calls } = service(setup.eye === null ? { eye: null } : {});
    await receive(svc, kind, data);
    expect(calls).toEqual(setup.eye === null ? { see: 0, hear: 1 } : once[kind]);
  });
});

describe('识别时带了会话语境的只在本会话复用', () => {
  /** 用了语境的：识图模型，与能听语音的模型 */
  it.each<[Kind, Setup]>([
    ['image', {}],
    ['video', {}],
    ['video', { eye: null, ear: { llm: 'q/ear' } }],
    ['audio', { ear: { llm: 'q/ear' } }],
  ])('%s（%o）：本会话再来不识别，别的会话重新识别', async (kind, setup) => {
    const { svc, calls } = service({ ...setup, config: withContext });
    const data = inline(kind, fresh(kind));
    const model = () => calls.see + calls.hear;
    await receive(svc, kind, data, 'room-a');
    const first = model();
    await receive(svc, kind, data, 'room-a');
    expect(model()).toBe(first);
    await receive(svc, kind, data, 'room-b');
    expect(model()).toBe(first * 2);
    // 没带语境的按需识别也不拿带了语境的
    if (kind === 'image') {
      expect(svc.lookupDescription(data)).toBeNull();
      expect(svc.lookupDescription(data, 'room-a')).toBeNull();
    }
  });

  it.each(['video', 'audio'] as const)('只转写的语音识别服务不收语境，它的结果跨会话复用（%s）', async kind => {
    const inputs: AsrInput[] = [];
    const { svc, calls } = service({
      config: withContext,
      eye: null,
      hear: input => {
        inputs.push(input!);
        return '你好';
      },
    });
    const data = inline(kind, fresh(kind));
    await receive(svc, kind, data, 'room-a');
    await receive(svc, kind, data, 'room-b');
    expect(calls.hear).toBe(1);
    expect(inputs[0], '用不上的语境不交出去').not.toHaveProperty('context');
  });
});

describe('落盘与清理', () => {
  it('快照里是定长的键，重启后还在：带语境的照样只在本会话', async () => {
    await loadDescriptionCache(silentLogger());
    await clearDescriptionCache(undefined, DESCRIPTION_KINDS, always);
    const { svc } = service();
    const inContext = service({ config: withContext, ear: { llm: 'q/ear' } });
    const contents = Object.fromEntries(KINDS.map(kind => [kind, fresh(kind)])) as Record<Kind, Buffer>;
    for (const kind of KINDS) {
      await receive(svc, kind, inline(kind, contents[kind]));
      await receive(inContext.svc, kind, inline(kind, contents[kind]), 'room:a');
    }
    await flushDescriptionCache();
    const saved = files.get(SNAPSHOT) as string;
    const h = Object.fromEntries(KINDS.map(kind => [kind, hashOf(contents[kind])]));
    expect((JSON.parse(saved) as string[][]).map(([key]) => key).sort()).toEqual(
      [
        `p/eye\n${h.image}`,
        `p/eye%0Aasr:ear#m\n${h.video}#videoasr`,
        `asr:ear#m\n${h.audio}#audio`,
        `p/eye\nattachments:/room_a/${h.image}`,
        `p/eye%0Allm:q/ear#audio\nattachments:/room_a/${h.video}#videoasr`,
        `llm:q/ear#audio\nattachments:/room_a/${h.audio}#audio`,
      ].sort(),
    );

    await clearDescriptionCache(undefined, DESCRIPTION_KINDS, always);
    files.set(SNAPSHOT, saved);
    await loadDescriptionCache(silentLogger());
    const again = service();
    const againInContext = service({ config: withContext, ear: { llm: 'q/ear' } });
    for (const kind of KINDS) {
      await receive(again.svc, kind, inline(kind, contents[kind]));
      await receive(againInContext.svc, kind, inline(kind, contents[kind]), 'room:a');
    }
    expect([again.calls, againInContext.calls]).toEqual([
      { see: 0, hear: 0 },
      { see: 0, hear: 0 },
    ]);
  });

  it('清会话删掉带它语境的，按种类各报条数；别的会话的与没带语境的留着，全局清理才清掉', async () => {
    await clearDescriptionCache(undefined, DESCRIPTION_KINDS, always);
    const shared = service();
    const inContext = service({ config: withContext, ear: { llm: 'q/ear' } });
    const data = Object.fromEntries(KINDS.map(kind => [kind, inline(kind, fresh(kind))])) as Record<Kind, string>;
    const all = async () => {
      for (const kind of KINDS) {
        await receive(shared.svc, kind, data[kind]);
        for (const room of ['room-a', 'room-b']) await receive(inContext.svc, kind, data[kind], room);
      }
      return shared.calls.see + shared.calls.hear + inContext.calls.see + inContext.calls.hear;
    };
    const first = await all();
    expect(await clearDescriptionCache('room-a', ['audio'], always)).toEqual({ image: 0, audio: 1, video: 0 });
    expect(await all(), '只有本会话的语音重认').toBe(first + 1);
    expect(await clearDescriptionCache('room-a', DESCRIPTION_KINDS, always)).toEqual({
      image: 1,
      audio: 1,
      video: 1,
    });
    const afterSession = await all();
    expect(afterSession, '图一次、语音一次、视频两样').toBe(first + 1 + 4);
    expect(await clearDescriptionCache(undefined, DESCRIPTION_KINDS, always)).toEqual({
      image: 3,
      audio: 3,
      video: 3,
    });
    expect(await all()).toBe(afterSession + first);
  });

  it.each<[Kind, scope: string]>(
    KINDS.flatMap(kind => ['room-a', 'all'].map(scope => [kind, scope] as [Kind, string])),
  )('正在识别时清掉（%s，%s）：识别完不写回，只清别的种类的照样写', async (kind, scope) => {
    for (const other of [false, true]) {
      const gate = deferred();
      const started = deferred();
      const slow = async () => {
        started.resolve();
        await gate.promise;
        return '清理之前开始的';
      };
      const { svc } = service({ config: withContext, ear: { llm: 'q/ear' }, see: slow, hear: slow });
      const data = inline(kind, fresh(kind));
      const receiving = receive(svc, kind, data);
      await started.promise;
      const kinds = DESCRIPTION_KINDS.filter(k => (k === kind) !== other);
      await clearDescriptionCache(scope === 'all' ? undefined : scope, kinds, always);
      gate.resolve();
      await receiving;
      const next = service({ config: withContext, ear: { llm: 'q/ear' } });
      await receive(next.svc, kind, data);
      expect(next.calls, other ? '没清到的写回了' : '清掉的没写回').toEqual(other ? { see: 0, hear: 0 } : once[kind]);
    }
  });

  it.each(KINDS)('清会话时还在取近期聊天的（%s）：用清掉的聊天识别出的不写回', async kind => {
    const gate = deferred();
    const { svc, caps } = service({ config: withContext, ear: { llm: 'q/ear' } });
    caps.memory = fixedRef({
      getFullHistory: async () => {
        await gate.promise;
        return [];
      },
    } as unknown as MemoryService);
    const data = inline(kind, fresh(kind));
    const receiving = receive(svc, kind, data);
    await clearDescriptionCache('room-a', DESCRIPTION_KINDS, always);
    gate.resolve();
    await receiving;
    const next = service({ config: withContext, ear: { llm: 'q/ear' } });
    await receive(next.svc, kind, data);
    expect(next.calls).toEqual(once[kind]);
  });

  it.each(KINDS)('识别期间停用（%s）：结果不写进缓存', async kind => {
    const { svc, stop } = service({
      see: () => {
        stop();
        return '晚到的';
      },
      hear: () => {
        stop();
        return '晚到的';
      },
    });
    const data = inline(kind, fresh(kind));
    await receive(svc, kind, data);
    const next = service();
    await receive(next.svc, kind, data);
    expect(next.calls).toEqual(once[kind]);
  });
});

describe('时限与进度', () => {
  it.each([
    'video',
    'audio',
  ] as const)('前一个附件用光时限，后面存下过的照样用上，没存下的不再去取（%s）', async kind => {
    const data = inline(kind, fresh(kind));
    await receive(service().svc, kind, data);
    const { svc, calls } = service({
      config: { ...base, recognitionTimeoutMs: 30 },
      hear: () => new Promise(() => {}),
    });
    const msg: IncomingMessage = {
      ...message('audio', inline('audio', fresh('audio'))),
      attachments: [
        { kind: 'audio', data: inline('audio', fresh('audio')) },
        { kind, data },
        { kind, data: 'https://example.invalid/late' },
      ],
    };
    const report = await svc.processMessage(msg);
    expect(report.items.map(item => item.error)).toEqual(['识别超时（0.03 秒）', undefined, '识别超时（0.03 秒）']);
    expect(fetched).toEqual([]);
    expect(msg._attachmentDescriptions?.[1]).toContain('你好');
    expect(calls).toEqual({ see: 0, hear: 1 });
  });

  it.each(KINDS)('存下过的不报一步，取回来才认出的也不报；没取到的报出错（%s）', async kind => {
    const bytes = fresh(kind);
    const { svc, steps } = service();
    const turn = async (data: string) => {
      steps.length = 0;
      await svc.processMessage(message(kind, data), { turn: { id: 't', acceptsImages: false } });
      return steps.map(({ status }) => status);
    };
    expect(await turn(inline(kind, bytes))).toEqual(['start', 'done']);
    expect(await turn(inline(kind, bytes))).toEqual([]);
    const url = `https://example.invalid/${hashOf(bytes)}`;
    web.set(url, bytes);
    expect(await turn(url)).toEqual([]);
    expect(await turn('https://example.invalid/missing')).toEqual(['start', 'error']);
  });
});

describe('用了缓存看得见', () => {
  const NAME = { image: '识图', video: '视频识别', audio: '语音转写' } as const;
  const TEXT = { image: '一只猫', video: '[画面] 一只猫\n[音轨] 你好', audio: '你好' } as const;

  it.each(
    KINDS,
  )('到达的：新识别的不记，附件上只有描述；用了缓存的记一行（到达序号与会话），附件上标明（%s）', async kind => {
    const { svc, reusedLines } = service();
    const bytes = fresh(kind);
    const url = `https://example.invalid/${hashOf(bytes)}`;
    web.set(url, bytes);
    const arrive = async (data: string, arrival: number) => {
      const msg = { ...message(kind, data), arrival };
      await svc.processMessage(msg);
      return msg.attachments![0];
    };
    const { description, descriptionReused } = await arrive(inline(kind, bytes), 1627);
    expect({ description, descriptionReused }).toEqual({ description: TEXT[kind], descriptionReused: undefined });
    expect(reusedLines()).toEqual([]);

    for (const [i, data] of [inline(kind, bytes), url].entries()) {
      expect(await arrive(data, 1628 + i)).toMatchObject({ description: TEXT[kind], descriptionReused: true });
    }
    expect(reusedLines()).toEqual([
      `${NAME[kind]}命中缓存 #1628 | session=room-a`,
      `${NAME[kind]}命中缓存 #1629 | session=room-a`,
    ]);
  });

  it.each(KINDS)('按需识别的同样记，没有会话的不写会话（%s）', async kind => {
    const { svc, reusedLines } = service();
    const data = inline(kind, fresh(kind));
    const recognize = {
      image: (sessionId?: string) => svc.describeImage(data, { sessionId }),
      video: (sessionId?: string) => svc.describeVideo(data, { sessionId }),
      audio: (sessionId?: string) => svc.transcribe({ kind, data }, { sessionId }),
    }[kind];
    await recognize('room-b');
    expect(reusedLines()).toEqual([]);
    await recognize('room-b');
    await recognize();
    expect(reusedLines()).toEqual([`${NAME[kind]}命中缓存 | session=room-b`, `${NAME[kind]}命中缓存`]);
  });

  it('只查缓存的：查到了记，没查到不记', async () => {
    const { svc, reusedLines, caps } = service();
    caps.visionSettings = () => ({
      visionMode: 'model',
      visionModel: { provider: 'p', model: 'eye' },
      backgroundVisionModel: { provider: 'p', model: 'other' },
    });
    const data = inline('image', fresh('image'));
    expect(svc.lookupDescription(data, 'room-a')).toBeNull();
    await svc.describeImage(data);
    expect(reusedLines()).toEqual([]);
    expect(svc.lookupDescription(data, 'room-a')).toBe('一只猫');
    expect(reusedLines()).toEqual(['识图命中缓存 | session=room-a']);
  });

  it.each(
    KINDS,
  )('附件上记这一次识别的起止：等模型的时间算在内，识别失败的也记，用了缓存的记的是这一次的（%s）', async kind => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const T0 = Date.now();
      const slow = async () => {
        vi.setSystemTime(Date.now() + 7_000);
        return '一只猫';
      };
      const { svc } = service({ see: slow, hear: slow });
      const data = inline(kind, fresh(kind));
      const arrive = async (media: MediaServiceImpl) => {
        const msg = message(kind, data);
        await media.processMessage(msg);
        return msg.attachments![0];
      };
      const first = await arrive(svc);
      expect(first.recognition?.startedAt).toBe(T0);
      // 视频的画面与音轨各等一次
      expect([T0 + 7_000, T0 + 14_000]).toContain(first.recognition?.endedAt);

      const later = T0 + 60_000;
      vi.setSystemTime(later);
      expect(await arrive(svc)).toMatchObject({
        descriptionReused: true,
        recognition: { startedAt: later, endedAt: later },
      });

      const fails = async () => {
        vi.setSystemTime(Date.now() + 9_000);
        throw new Error('连不上');
      };
      const broken = service({ see: fails, hear: fails });
      const failed = message(kind, inline(kind, fresh(kind)));
      await broken.svc.processMessage(failed);
      const [{ description, recognition }] = failed.attachments!;
      expect(description).toBeUndefined();
      expect(recognition?.startedAt).toBe(later);
      expect([later + 9_000, later + 18_000]).toContain(recognition?.endedAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it('没有识别的附件不记起止：没有能用的识图模型时图只留引用（没落成盘的也是），关了语音识别的，普通文件', async () => {
    const config: MediaConfigResolved = { ...base, audio: { mode: 'passthrough' } };
    const { svc, caps } = service({ config, eye: null });
    caps.attachments = fixedRef({
      write: async () => {
        throw new Error('ENOSPC');
      },
    } as never);
    const msg: IncomingMessage = {
      ...message('image', 'attachments:/s/a.png'),
      attachments: [
        { kind: 'image', data: 'attachments:/s/a.png' },
        { kind: 'audio', data: inline('audio', fresh('audio')) },
        { kind: 'file', data: 'attachments:/s/a.txt' },
        { kind: 'image', data: inline('image', fresh('image')) },
      ],
    };
    await svc.processMessage(msg);
    expect(msg.attachments!.map(attachment => 'recognition' in attachment)).toEqual([false, false, false, false]);
  });

  it('没有能转写的模型与语音识别服务时，语音不记起止', async () => {
    const { svc, caps } = service({ eye: null });
    caps.asr = ref([]);
    const msg = message('audio', inline('audio', fresh('audio')));
    await svc.processMessage(msg);
    expect(msg._attachmentDescriptions).toEqual(['[音频] 识别失败（没有能转写音频的模型或语音识别服务）']);
    expect(msg.attachments![0].recognition).toBeUndefined();
  });

  it('后台用了缓存、她要回的那一轮另用识图模型新识别的：附件上换成新的，不再标用了存下的', async () => {
    const { svc, caps } = service();
    const data = inline('image', fresh('image'));
    caps.llm = ref([visionLLM('p/back', () => '旧的描述'), visionLLM('p/front', () => '新的描述')]);
    caps.visionSettings = () => ({
      visionMode: 'model',
      visionModel: { provider: 'p', model: 'front' },
      backgroundVisionModel: { provider: 'p', model: 'back' },
    });
    await svc.processMessage(message('image', data));
    const msg = message('image', data);
    await svc.processMessage(msg);
    expect(msg.attachments![0]).toMatchObject({ description: '旧的描述', descriptionReused: true });
    await svc.processMessage(msg, { turn: { id: 't', acceptsImages: false } });
    expect(msg.attachments![0].description).toBe('新的描述');
    expect(msg.attachments![0].descriptionReused).toBeUndefined();
  });
});
