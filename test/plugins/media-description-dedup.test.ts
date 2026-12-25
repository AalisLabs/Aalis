import { beforeAll, describe, expect, it, vi } from 'vitest';
import { DescriptionCache } from '../../packages/plugin-media/src/cache.js';
import { setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import type { MediaConfigResolved } from '../../packages/plugin-media/src/service.js';
import { MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { describedBy, PNG_BYTES, pngMediaRuntime, recognitionCaps } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 图片描述去重：内容寻址键 + 落盘续命
//
// 会话附件的地址带会话目录（`attachments:/<会话目录>/<原文件名>.<sha256前16>.<ext>`），同一张表情包
// 在两个群会落成两个地址。**无上下文**的描述取文件名里的内容哈希做键（api-media 的 contentHashOf），跨会话共用一条；
// **带会话上下文**的描述另带会话附件目录，只在本会话内复用（否则 A 群的语境会随描述串到 B 群）。再加快照落盘，进程重启也不必重认。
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

  it('同一张内联图（data URI）先后到 A 群、B 群：B 群重新识别，拿不到 A 群的描述', async () => {
    const { svc, describeCount } = makeSvc({ contextHistory: { enabled: true, maxMessages: 4 } });
    const inline = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
    await svc.processMessage(msgIn('onebot:t:group:A', inline));
    await svc.processMessage(msgIn('onebot:t:group:B', inline));
    expect(describeCount(), '带语境的描述不该跨群命中').toBe(2);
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

  it('不在会话附件目录下的图同样只在本会话复用', async () => {
    const { svc, describeCount } = makeSvc({ contextHistory: { enabled: true, maxMessages: 4 } });
    const shared = 'workspace:/pics/cat.png';
    await svc.processMessage(msgIn('onebot:t:group:A', shared));
    await svc.processMessage(msgIn('onebot:t:group:B', shared));
    expect(describeCount()).toBe(2);
    await svc.processMessage(msgIn('onebot:t:group:A', shared));
    expect(describeCount()).toBe(2);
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

  it('会话附件目录里文件名不是附件写法的（没有「.内容哈希.」那一段）读内容认，不当成哈希', async () => {
    const { svc, describeCount } = makeSvc();
    const drawn = (session: string) => `attachments:/${session}/draw-9999aaaabbbbcccc.png`;
    await svc.processMessage(msgIn('onebot:t:group:A', drawn('onebot_t_group_A')));
    await svc.processMessage(msgIn('onebot:t:group:B', drawn('onebot_t_group_B')));
    expect(describeCount()).toBe(2);
  });
});

describe('落盘续命', () => {
  beforeAll(() => {
    setMediaRuntime({ proc: {} as never, storage: fakeStorage as never, network: {} as never });
  });

  /** 重启一次：另起一份缓存，读回快照 */
  const restart = async () => {
    const cache = new DescriptionCache(logger);
    await cache.restore();
    return { cache, ...describedBy(cache) };
  };

  it('快照可读回：本进程从未识别过的内容也能命中', async () => {
    // 不带模型的键查不到，不读回
    files.set(
      SNAPSHOT_URI,
      JSON.stringify([
        [`${M}\nffff0000ffff0000`, '上一次进程识别出的描述'],
        ['eeee0000eeee0000', '不知道哪个模型识别的描述'],
      ]),
    );
    const { cache, lookup } = await restart();
    expect(lookup(M, 'attachments:/any_session/image.ffff0000ffff0000.png')).toBe('上一次进程识别出的描述');
    await cache.close();
    expect(files.get(SNAPSHOT_URI)).not.toContain('不知道哪个模型');
  });

  it('关掉时写出的是内容哈希键，重启后另一个会话也能命中', async () => {
    const { cache, remember } = await restart();
    remember(M, 'attachments:/onebot_t_group_X/image.5555666677778888.gif', '会跳舞的猫');
    await cache.close();
    const dumped = JSON.parse(files.get(SNAPSHOT_URI) as string) as Array<[string, string]>;
    expect(dumped.some(([k, v]) => k === `${M}\n5555666677778888` && v === '会跳舞的猫')).toBe(true);
    const next = await restart();
    expect(next.lookup(M, 'attachments:/onebot_t_group_Z/image.5555666677778888.gif')).toBe('会跳舞的猫');
  });

  it('带会话上下文的描述、内联的图与详略档都进快照', async () => {
    // contextHistory 默认开启，到达识别走的是会话私有键；快照若只收跨会话共享的键，这类描述重启即丢，缓存形同虚设。
    const privatePath = 'attachments:/onebot_t_group_Y/image.1234abcd1234abcd.jpg';
    const privateKey = `${M}\nattachments:/onebot_t_group_Y/1234abcd1234abcd`;
    const { cache, remember } = await restart();
    remember(M, privatePath, '群里的截图', 'onebot:t:group:Y');
    remember(M, 'data:image/png;base64,QUFBQQ==', '上传的图');
    remember(M, privatePath, '群里的截图（详）', 'onebot:t:group:Y', 'detailed');
    const shared = 'attachments:/onebot_t_group_Y/image.c0ffee00c0ffee00.jpg';
    remember(M, shared, '共享的图（详）', undefined, 'detailed');
    await cache.close();
    const dumped = JSON.parse(files.get(SNAPSHOT_URI) as string) as Array<[string, string]>;
    expect(dumped).toEqual(
      expect.arrayContaining([
        [privateKey, '群里的截图'],
        [`${privateKey}#detailed`, '群里的截图（详）'],
        [`${M}\nc0ffee00c0ffee00#detailed`, '共享的图（详）'],
        [`${M}\n63c1dd951ffedf6f`, '上传的图'],
      ]),
    );
  });

  it('空串不入快照（识别失败的说明由调用方挡在外面，见 media-description-cache）', async () => {
    const { cache, remember } = await restart();
    remember(M, 'attachments:/onebot_t_group_X/image.6666777788889999.gif', '');
    await cache.close();
    const dumped = JSON.parse(files.get(SNAPSHOT_URI) as string) as Array<[string, string]>;
    expect(dumped.some(([k]) => k.endsWith('6666777788889999'))).toBe(false);
  });

  it('快照读不懂：告警，从空的开始，之后照样存得下；没有快照的不告警', async () => {
    files.delete(SNAPSHOT_URI);
    const warn = vi.fn();
    await new DescriptionCache({ ...logger, warn }).restore();
    expect(warn).not.toHaveBeenCalled();

    files.set(SNAPSHOT_URI, '{ 这不是 JSON');
    const cache = new DescriptionCache({ ...logger, warn });
    await cache.restore();
    expect(warn).toHaveBeenCalledOnce();
    describedBy(cache).remember(M, 'attachments:/s/a.0123456789abcdef.png', '新描述');
    await cache.close();
    expect(files.get(SNAPSHOT_URI)).toBe(JSON.stringify([[`${M}\n0123456789abcdef`, '新描述']]));
  });

  describe('快照这会儿读不出（权限、磁盘）', () => {
    const kept = [`${M}\nabababababababab`, '盘上的描述'];
    const inSession = [`${M}\nattachments:/room/cdcdcdcdcdcdcdcd`, '那个群里的描述'];
    const fresh = 'attachments:/s/a.0123456789abcdef.png';
    /** 读不出时启用；broken 改成 false 就读得出了 */
    const unreadable = async () => {
      files.set(SNAPSHOT_URI, JSON.stringify([kept, inSession]));
      const disk = { broken: true };
      const readFile = async (uri: string) => {
        if (disk.broken) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return fakeStorage.readFile(uri);
      };
      setMediaRuntime({ proc: {} as never, storage: { ...fakeStorage, readFile } as never, network: {} as never });
      const { cache, remember, lookup } = await restart();
      return { disk, cache, remember, lookup };
    };
    const saved = () => JSON.parse(files.get(SNAPSHOT_URI) as string);

    it('不拿这次运行的盖掉盘上的；读得出了再合着存', async () => {
      const { disk, cache, remember, lookup } = await unreadable();
      remember(M, fresh, '新描述');
      await cache.close();
      expect(saved()).toEqual([kept, inSession]);
      disk.broken = false;
      await cache.close();
      expect(saved()).toHaveLength(3);
      expect(lookup(M, 'attachments:/s/b.abababababababab.png')).toBe('盘上的描述');
    });

    it('清一个会话：内存里的清掉，盘上的清不了，照实报错', async () => {
      const { cache, remember, lookup } = await unreadable();
      remember(M, 'attachments:/room/a.0123456789abcdef.png', '新描述', 'room');
      await expect(cache.clear('room', ['image'])).rejects.toThrow('EIO');
      expect(lookup(M, 'attachments:/room/a.0123456789abcdef.png', 'room')).toBeNull();
      expect(saved()).toEqual([kept, inSession]);
    });

    it('清全部会话：盘上的整份清掉', async () => {
      const { cache } = await unreadable();
      expect(await cache.clear(undefined, ['image'])).toEqual({ image: 0, audio: 0, video: 0 });
      expect(saved()).toEqual([]);
    });
  });
});
