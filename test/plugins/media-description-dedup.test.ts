import { beforeAll, describe, expect, it } from 'vitest';
import {
  descriptionKey,
  descriptionSource,
  flushDescriptionCache,
  loadDescriptionCache,
  lookupCachedDescription,
  rememberDescription,
} from '../../packages/plugin-media/src/cache.js';
import { setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import type { MediaConfigResolved } from '../../packages/plugin-media/src/service.js';
import { MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { PNG_BYTES, pngMediaRuntime, recognitionCaps } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 图片描述去重：内容寻址键 + 落盘续命
//
// 会话附件的地址带会话目录（`attachments:/<会话目录>/<原文件名>.<sha256前16>.<ext>`），同一张表情包
// 在两个群会落成两个地址 → 改前各识别一次。改后**无上下文**的描述取文件名里的内容
// 哈希做键（api-media 的 contentHashOf），跨会话共用一条；**带会话上下文**的描述仍用存储地址
// 做键，只在本会话内复用（否则 A 群的语境会随描述串到 B 群）。再加快照落盘，进程重启也不必重认。
// 识别一次静态图十几秒、动图近一分钟，这是纯赚的算力。
// ════════════════════════════════════════════════════════════

const logger = silentLogger();

/** 识图模型的条目 id：描述缓存按它分键 */
const M = 'p/eye';

/** 内存 storage：只实现 cache.ts 用到的两个方法，够用即可。 */
const files = new Map<string, string>();
const fakeStorage = {
  readFile: async (uri: string) => {
    const v = files.get(uri);
    if (v === undefined) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
    return v;
  },
  writeFile: async (uri: string, data: string | Buffer) => {
    files.set(uri, typeof data === 'string' ? data : data.toString('utf8'));
  },
};
const SNAPSHOT_URI = 'data:/media/descriptions.json';

/** 识图模型 `p/eye` 回「一只橘猫」；存储里的图读出来都是一张 PNG */
function makeSvc(over: Record<string, unknown> = {}): { svc: MediaServiceImpl; describeCount: () => number } {
  let n = 0;
  const cfg = {
    recognitionTimeoutMs: 60_000,
    vision: { recognizeOnArrival: true, background: true, maxTokens: 300, prompt: '' },
    audio: { mode: 'disabled' },
    video: { mode: 'disabled' },
    animatedImage: { maxFrames: 4 },
    contextHistory: { enabled: false, maxMessages: 0 },
    ...over,
  } as unknown as MediaConfigResolved;
  pngMediaRuntime();
  const caps = recognitionCaps(logger, {
    see: () => {
      n++;
      return '一只橘猫';
    },
  });
  return { svc: new MediaServiceImpl(caps, cfg), describeCount: () => n };
}

function msgIn(session: string, data: string): IncomingMessage {
  return {
    content: '[图片]',
    sessionId: session,
    platform: 'onebot',
    attachments: [{ kind: 'image', data }],
  } as IncomingMessage;
}

describe('descriptionKey：只认会话附件文件名里的内容哈希，不做宽泛猜测', () => {
  it('会话附件 → 取文件名里的内容哈希', () => {
    expect(descriptionKey('attachments:/onebot_g_1/image.0123456789abcdef.gif')).toBe('0123456789abcdef');
  });

  it('同一内容在不同会话目录下同键——表情包跨群只识别一次', () => {
    const a = descriptionKey('attachments:/onebot_g_111/image.89abcdef01234567.jpg');
    const b = descriptionKey('attachments:/onebot_g_222/a.89abcdef01234567.jpg');
    expect(a).toBe(b);
  });

  it('别的存储根里同样写法的文件名不认：原样做键', () => {
    expect(descriptionKey('attachments:/s/clip.aaaabbbbccccdddd.mp4')).toBe('aaaabbbbccccdddd');
    expect(descriptionKey('workspace:/pics/x.aaaabbbbccccdddd.png')).toBe('workspace:/pics/x.aaaabbbbccccdddd.png');
  });

  it('非存储地址原样做键：远端 URL 结尾像哈希也不误判', () => {
    const url = 'https://example.invalid/pic/0123456789abcdef.jpg';
    expect(descriptionKey(url)).toBe(url);
    const dataUri = 'data:image/png;base64,AAAA';
    expect(descriptionKey(dataUri)).toBe(dataUri);
  });

  it('文件名不是附件的写法（没有内容哈希那一段）原样做键', () => {
    for (const p of ['attachments:/onebot_g_1/cachetest1.jpg', 'attachments:/s/draw-0123456789abcdef.png'])
      expect(descriptionKey(p)).toBe(p);
  });
});

describe('带会话上下文的描述不跨会话共享（防语境串台）', () => {
  it('contextHistory 开启时：同一张图在另一个群重新识别，不复用前一个群的描述', async () => {
    // 描述里可能掺进 A 群的近期对话（vision prompt 带 context），
    // 复用到 B 群等于把 A 群语境搬过去。这类描述退回会话内私有键。
    const { svc, describeCount } = makeSvc({ contextHistory: { enabled: true, maxMessages: 4 } });
    const p = (session: string) => `attachments:/${session}/image.aaaa1111bbbb2222.jpg`;
    await svc.processMessage(msgIn('onebot:t:group:A', p('onebot_t_group_A')));
    await svc.processMessage(msgIn('onebot:t:group:B', p('onebot_t_group_B')));
    expect(describeCount(), '带上下文的描述不该跨群复用').toBe(2);
    // 同一个群里仍然复用，去重收益不丢
    await svc.processMessage(msgIn('onebot:t:group:A', p('onebot_t_group_A')));
    expect(describeCount()).toBe(2);
  });

  it('同一张内联图（data URI）先后到 A 群、B 群：B 群重新识别，不经落盘别名拿到 A 群的描述', async () => {
    // A 群落盘时登记了「这串 data URI → A 群附件地址」的别名；B 群按 data URI 查，别名会把它带到 A 群那条带语境的描述上
    const { svc, describeCount } = makeSvc({ contextHistory: { enabled: true, maxMessages: 4 } });
    const inline = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
    await svc.processMessage(msgIn('onebot:t:group:A', inline));
    await svc.processMessage(msgIn('onebot:t:group:B', inline));
    expect(describeCount(), '带语境的描述不该经别名跨群命中').toBe(2);
    await svc.processMessage(msgIn('onebot:t:group:B', inline));
    expect(describeCount(), '同一个群里照样复用').toBe(2);
  });

  it('会话目录名是另一个会话目录名的前缀时同样不串', async () => {
    const { svc, describeCount } = makeSvc({ contextHistory: { enabled: true, maxMessages: 4 } });
    const inline = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
    await svc.processMessage(msgIn('onebot:t:group:12', inline));
    await svc.processMessage(msgIn('onebot:t:group:1', inline));
    expect(describeCount()).toBe(2);
  });

  it('带语境的描述只记在本会话附件目录下的地址上：别的存储地址不记、不查', async () => {
    const { svc, describeCount } = makeSvc({ contextHistory: { enabled: true, maxMessages: 4 } });
    const shared = 'workspace:/pics/cat.png';
    await svc.processMessage(msgIn('onebot:t:group:A', shared));
    await svc.processMessage(msgIn('onebot:t:group:B', shared));
    expect(describeCount(), '不在会话附件目录下的地址不是哪个会话独有的').toBe(2);
  });
});

describe('跨会话去重（真实 processMessage 全流）', () => {
  it('同一张图先后出现在两个群：模型只被调用一次', async () => {
    const { svc, describeCount } = makeSvc();
    const hashPath = (session: string) => `attachments:/${session}/image.1111222233334444.jpg`;
    const first = await svc.processMessage(msgIn('onebot:t:group:A', hashPath('onebot_t_group_A')));
    expect(describeCount()).toBe(1);
    expect(first.items[0].description).toContain('一只橘猫');

    const second = await svc.processMessage(msgIn('onebot:t:group:B', hashPath('onebot_t_group_B')));
    expect(describeCount(), '第二个群命中缓存，不该再调模型').toBe(1);
    // 命中分支按归档形态重新包装，与首次识别的描述位同构（命中≠丢格式），引用各是各的落盘地址
    expect(first.items[0].description).toBe(`[图片: 一只橘猫 | ref:${hashPath('onebot_t_group_A')}]`);
    expect(second.items[0].description).toBe(`[图片: 一只橘猫 | ref:${hashPath('onebot_t_group_B')}]`);
  });
});

describe('落盘续命', () => {
  beforeAll(() => {
    setMediaRuntime({ proc: {} as never, storage: fakeStorage as never, network: {} as never });
  });

  it('快照可灌回：本进程从未识别过的内容也能命中', async () => {
    // 不带模型的键查不到，不灌回
    files.set(
      SNAPSHOT_URI,
      JSON.stringify([
        [`${M}\nffff0000ffff0000`, '上一次进程识别出的描述'],
        ['eeee0000eeee0000', '不知道哪个模型识别的描述'],
      ]),
    );
    const n = await loadDescriptionCache(logger as never);
    expect(n).toBe(1);
    expect(lookupCachedDescription(M, 'attachments:/any_session/image.ffff0000ffff0000.png')).toBe(
      '上一次进程识别出的描述',
    );
  });

  it('flush 写出的是内容哈希键，重启后另一个会话也能命中', async () => {
    rememberDescription(M, descriptionSource('attachments:/onebot_t_group_X/image.5555666677778888.gif'), '会跳舞的猫');
    await flushDescriptionCache();
    const dumped = JSON.parse(files.get(SNAPSHOT_URI) as string) as Array<[string, string]>;
    expect(dumped.some(([k, v]) => k === `${M}\n5555666677778888` && v === '会跳舞的猫')).toBe(true);
  });

  it('带会话上下文的描述（存储地址键）、不是会话附件的存储地址与详略档键也进快照；base64 / 远端 URL 键不进', async () => {
    // contextHistory 默认开启，到达识别走的是会话私有键（存储地址原串）；快照若只收内容哈希键，
    // 这类描述重启即丢，缓存形同虚设。
    const privatePath = 'attachments:/onebot_t_group_Y/image.1234abcd1234abcd.jpg';
    const stored = 'workspace:/pics/cat.png';
    rememberDescription(M, descriptionSource(privatePath), '群里的截图', 'onebot:t:group:Y');
    rememberDescription(M, descriptionSource(stored), '工作区里的猫');
    rememberDescription(M, descriptionSource('data:image/png;base64,QUFBQQ=='), '上传的图');
    rememberDescription(M, descriptionSource('https://example.invalid/pic/abcdef0123456789.jpg'), '远端图');
    // 详略档后缀（`#detailed`）接在键尾，判定前须剥掉，否则两种键形态都认不出
    rememberDescription(M, descriptionSource(privatePath), '群里的截图（详）', 'onebot:t:group:Y', 'detailed');
    const shared = descriptionSource('attachments:/onebot_t_group_Y/image.c0ffee00c0ffee00.jpg');
    rememberDescription(M, shared, '共享的图（详）', undefined, 'detailed');
    await flushDescriptionCache();
    const dumped = JSON.parse(files.get(SNAPSHOT_URI) as string) as Array<[string, string]>;
    expect(dumped.some(([k, v]) => k === `${M}\n${privatePath}` && v === '群里的截图')).toBe(true);
    expect(dumped.some(([k, v]) => k === `${M}\n${stored}` && v === '工作区里的猫')).toBe(true);
    expect(dumped.some(([k, v]) => k === `${M}\n${privatePath}#detailed` && v === '群里的截图（详）')).toBe(true);
    expect(dumped.some(([k, v]) => k === `${M}\nc0ffee00c0ffee00#detailed` && v === '共享的图（详）')).toBe(true);
    expect(dumped.some(([k]) => k.includes('data:image/'))).toBe(false);
    expect(dumped.some(([k]) => k.includes('https://'))).toBe(false);
  });

  it('空串不入快照（识别失败的说明由调用方挡在外面，见 media-description-cache）', async () => {
    rememberDescription(M, descriptionSource('attachments:/onebot_t_group_X/image.6666777788889999.gif'), '');
    await flushDescriptionCache();
    const dumped = JSON.parse(files.get(SNAPSHOT_URI) as string) as Array<[string, string]>;
    expect(dumped.some(([k]) => k.endsWith('6666777788889999'))).toBe(false);
  });

  it('快照损坏/缺失只降级为不复用，不抛错', async () => {
    files.set(SNAPSHOT_URI, '{ 这不是 JSON');
    await expect(loadDescriptionCache(logger as never)).resolves.toBe(0);
    files.delete(SNAPSHOT_URI);
    await expect(loadDescriptionCache(logger as never)).resolves.toBe(0);
  });
});
