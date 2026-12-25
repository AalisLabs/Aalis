import { afterEach, describe, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { media as mediaService } from '../../packages/api-media/src/index.js';
import type {} from '../../packages/api-memory/src/index.js'; // declaration merging：memory:clear 钩子类型
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import {
  AUDIO_VARIANT,
  clearDescriptionCache,
  DESCRIPTION_KINDS,
  descriptionGeneration,
  flushDescriptionCache,
  knownContent,
  lookupCachedDescription,
  rememberDescription,
  rememberDescriptionAlias,
  VIDEO_VARIANT,
} from '../../packages/plugin-media/src/cache.js';
import media from '../../packages/plugin-media/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { visionLLM } from '../fixtures/service-ref.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 描述缓存参与 memory:clear（/clear 与删除会话），按图片、语音、视频各回一行、各标 type。
//
// 带会话语境的描述（contextHistory 开启时，默认即开）键里带会话附件目录，也进快照 data:/media/descriptions.json；会话级清理按
// 会话附件目录 `attachments:/<会话目录>/` 前缀删。
// 此前 media 不参与 /clear：回执写「图片缓存已清空」，重启后这些描述照样灌回、同一张截图再发直接命中旧描述。
//
// 模块级缓存与「本次运行是否允许落盘」在同一文件内共享：禁写场景（读快照失败）必须排在
// 任何一次成功灌回之前，故放在第一个 describe。
// ════════════════════════════════════════════════════════════

const SNAPSHOT = 'data:/media/descriptions.json';
const SOURCE = 'media-description';
/** 识图模型的条目 id：描述缓存按它分键 */
const M = 'eyes/seer';
/** 快照里的键：模型条目 id 接内容 */
const keyOf = (content: string) => `${M}\n${content}`;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

interface StorageOpts {
  /** 模拟快照读不出（非「不存在」） */
  readError?: string;
  /** 让读盘停在半途（内容已读到、结果尚未交回），模拟清理时启动灌回还在途 */
  readGate?: Promise<void>;
  /** 让写盘停在半途，模拟清理时正有一次落盘在途 */
  writeGate?: Promise<void>;
}

/** data 根的内存 storage：读写删 */
function fakeStorage(seed: Record<string, string>, { readError, readGate, writeGate }: StorageOpts) {
  const files = new Map(Object.entries(seed));
  const service = {
    async readFile(uri: string) {
      if (readError) throw new Error(readError);
      const v = files.get(uri);
      await readGate; // 内容已读到、结果尚未交回
      if (v === undefined) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      return v;
    },
    async writeFile(uri: string, data: string | Buffer) {
      await writeGate;
      files.set(uri, typeof data === 'string' ? data : data.toString('utf8'));
    },
    async delete(uri: string) {
      if (!files.delete(uri)) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
    },
  };
  return { files, service };
}

async function boot(seed: Record<string, string>, opts: StorageOpts = {}) {
  const store = fakeStorage(seed, opts);
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, hooks, contributions, media: mediaService, services });
  host.provide.use(processService, {} as never);
  host.provide.use(sessionManager, sessionTableManager([]));
  host.provide.use(storage, store.service as never);
  await registerNetwork(app);
  await app.plugins.register(
    definePlugin({
      name: 'eyes',
      uses: { provide },
      apply({ provide }) {
        provide.use(llm, visionLLM(M, () => '', ['vision', 'audio']).instance, { entryId: M });
      },
    }),
  );
  await app.plugins.register(media, { visionModel: { provider: 'eyes', model: 'seer' } });
  if (app.plugins.getPlugin(media.name)?.state !== 'active') throw new Error('plugin-media 未激活');
  /** 描述缓存的结果行（文字按原文） */
  const clear = async (req: Omit<HookContextMap['memory:clear'], 'results'>) => {
    const data: HookContextMap['memory:clear'] = { ...req, results: [] };
    await host.hooks.use.run('memory:clear', data, async () => {});
    return data.results.filter(r => r.source === SOURCE).map(r => ({ ...r, message: toSource(r.message) }));
  };
  // 交出提供者实例本身：用例要替换它的方法，业务句柄上的写落不到提供者
  const types = () => host.contributions.use.collect('memory:clear-type').map(({ spec }) => spec.id);
  return { app, files: store.files, clear, types, media: host.services.use.get(mediaService)! };
}

function gate(): { wait: Promise<void>; release: () => void } {
  let release = () => {};
  const wait = new Promise<void>(resolve => {
    release = resolve;
  });
  return { wait, release };
}

const snapshotKeys = (files: Map<string, string>) =>
  (JSON.parse(files.get(SNAPSHOT) as string) as Array<[string, string]>).map(([k]) => k);

/** 一行成功的结果 */
const done = (type: 'image' | 'audio' | 'video', message: string) => ({ source: SOURCE, type, success: true, message });

describe('本次运行读快照失败（禁写）', () => {
  it('会话级清理删掉内存条目后如实报失败；全局清理（只清一类也一样）照样删掉快照文件，此后会话级清理不再报失败', async () => {
    const { files, clear } = await boot({ [SNAPSHOT]: '[]' }, { readError: 'EACCES: permission denied' });
    const aPath = 'attachments:/onebot_t_group_A/image.aaaa1111aaaa1111.jpg';
    rememberDescription(M, aPath, 'A 群语境', 'onebot:t:group:A');

    const session = await clear({ scope: 'session', sessionId: 'onebot:t:group:A' });
    expect(
      session.map(r => [r.type, r.success]),
      '磁盘上的旧快照没改写，不能报成功',
    ).toEqual([
      ['image', false],
      ['audio', false],
      ['video', false],
    ]);
    expect(session[0].message).toContain('快照未改写');
    expect(lookupCachedDescription(M, aPath, 'onebot:t:group:A')).toBeNull();

    // 读不出旧快照就无从只删视频描述：只清一类也整份删掉，否则重启后视频描述照样灌回
    const all = await clear({ scope: 'all', types: ['video'] });
    expect(all).toEqual([done('video', '所有视频描述缓存已清空（0 条）')]);
    expect(files.has(SNAPSHOT), '禁写时也要删掉旧快照，否则重启后描述照样灌回').toBe(false);

    // 快照已删：磁盘上没有会在重启时恢复的描述，会话级清理清完内存即成功（删除会话也不再逐次告警）
    rememberDescription(M, aPath, 'A 群语境（清空后再识别）', 'onebot:t:group:A');
    expect(await clear({ scope: 'session', sessionId: 'onebot:t:group:A' })).toEqual([
      done('image', '当前会话图片描述缓存已清空（1 条）'),
      done('audio', '当前会话语音转写缓存已清空（0 条）'),
      done('video', '当前会话视频描述缓存已清空（0 条）'),
    ]);
    expect(lookupCachedDescription(M, aPath, 'onebot:t:group:A')).toBeNull();
    expect(files.has(SNAPSHOT), '禁写运行照样不写快照').toBe(false);
  });
});

it('图片、语音、视频三种清理类型都登记，/clear -t 选得中', async () => {
  const { types } = await boot({});
  expect(types().sort()).toEqual(['audio', 'image', 'video']);
});

it('识别落定后撤掉登记，之后的清理不再往它上面记', async () => {
  const [done, running] = [descriptionGeneration(), descriptionGeneration()];
  done[Symbol.dispose]();
  await clearDescriptionCache('A', DESCRIPTION_KINDS, new AbortController().signal).catch(() => {});
  running[Symbol.dispose]();
  expect([done.cleared.length, running.cleared.length]).toEqual([0, 1]);
});

describe('会话级清理（/clear 与删除会话）', () => {
  it.each(['project#1', 'project%231'])('清理 %s 的语境描述和别名，清理前开始的识别不能写回', async sessionId => {
    const { clear, files } = await boot({});
    const ref = `attachments:/${sessionId}/pic.1111222233334444.png`;
    const url = 'https://example.invalid/pic.png';
    rememberDescriptionAlias(url, ref);
    using generation = descriptionGeneration();
    rememberDescription(M, ref, '本会话语境', sessionId);
    expect(lookupCachedDescription(M, url, sessionId)).toBe('本会话语境');
    await flushDescriptionCache();
    expect(await clear({ scope: 'session', sessionId, types: ['image'] })).toEqual([
      done('image', '当前会话图片描述缓存已清空（1 条）'),
    ]);
    expect(knownContent(url), '指向已删附件的别名一并删掉').toBeUndefined();
    expect(files.get(SNAPSHOT)).not.toContain('本会话语境');
    rememberDescription(M, ref, '迟到的描述', sessionId, undefined, generation);
    expect(lookupCachedDescription(M, ref, sessionId)).toBeNull();
  });

  it('只删带本会话语境的与指向本会话附件的别名并重写快照，图片、语音、视频各回一行；没带语境的与别的会话的保留', async () => {
    const { files, clear } = await boot({});
    const aPath = 'attachments:/onebot_t_group_A/image.1111aaaa2222bbbb.jpg';
    const aDetailed = 'attachments:/onebot_t_group_A/image.3333aaaa4444bbbb.jpg';
    const bPath = 'attachments:/onebot_t_group_B/image.5555aaaa6666bbbb.jpg';
    const voice = 'attachments:/onebot_t_group_A/audio.aaaa9999bbbb0000.wav';
    const remote = 'https://example.invalid/upload.png';
    const remoteRef = 'attachments:/onebot_t_group_A/image.9999aaaa0000bbbb.png';
    rememberDescription(M, aPath, 'A 群语境', 'onebot:t:group:A');
    rememberDescription(M, aDetailed, 'A 群语境（详）', 'onebot:t:group:A', 'detailed');
    rememberDescription(M, bPath, 'B 群语境', 'onebot:t:group:B');
    rememberDescription(M, 'attachments:/onebot_t_group_A/image.7777aaaa8888bbbb.jpg', '无语境共享');
    rememberDescription(M, voice, 'A 群的一句话', 'onebot:t:group:A', AUDIO_VARIANT);
    rememberDescriptionAlias(remote, remoteRef);
    rememberDescription(M, remote, 'A 群上传', 'onebot:t:group:A');

    expect(await clear({ scope: 'session', sessionId: 'onebot:t:group:A', types: ['vector'] })).toEqual([]);
    expect(lookupCachedDescription(M, aPath, 'onebot:t:group:A'), '类型不含这三类时不动').toBe('A 群语境');

    expect(await clear({ scope: 'session', sessionId: 'onebot:t:group:A' })).toEqual([
      done('image', '当前会话图片描述缓存已清空（3 条）'),
      done('audio', '当前会话语音转写缓存已清空（1 条）'),
      done('video', '当前会话视频描述缓存已清空（0 条）'),
    ]);
    expect(lookupCachedDescription(M, aPath, 'onebot:t:group:A')).toBeNull();
    expect(lookupCachedDescription(M, aDetailed, 'onebot:t:group:A', 'detailed')).toBeNull();
    expect(lookupCachedDescription(M, voice, 'onebot:t:group:A', AUDIO_VARIANT)).toBeNull();
    expect(lookupCachedDescription(M, bPath, 'onebot:t:group:B')).toBe('B 群语境');
    expect(lookupCachedDescription(M, 'attachments:/onebot_t_group_C/image.7777aaaa8888bbbb.jpg')).toBe('无语境共享');
    // 别名已删：同一落盘路径再写一条，按网址查不到
    rememberDescription(M, remoteRef, '再次识别', 'onebot:t:group:A');
    expect(lookupCachedDescription(M, remote, 'onebot:t:group:A')).toBeNull();

    const keys = snapshotKeys(files);
    expect(keys).toContain(keyOf('attachments:/onebot_t_group_B/5555aaaa6666bbbb'));
    expect(keys).toContain(keyOf('7777aaaa8888bbbb'));
    expect(keys.some(k => k.includes('/onebot_t_group_A/'))).toBe(false);
  });

  it('首次读盘没有快照，清理空会话回执 0 条，不新建快照', async () => {
    const { files, clear } = await boot({});
    expect(await clear({ scope: 'session', sessionId: 'onebot:t:group:none' })).toEqual([
      done('image', '当前会话图片描述缓存已清空（0 条）'),
      done('audio', '当前会话语音转写缓存已清空（0 条）'),
      done('video', '当前会话视频描述缓存已清空（0 条）'),
    ]);
    expect(files.has(SNAPSHOT), '没有快照和对应的内存条目，不创建空快照').toBe(false);
  });
});

describe('全局清理（/clear all）', () => {
  it('类型为空时清空三类的内存条目与别名并删掉快照；类型不含这三类时不动', async () => {
    const seeded = JSON.stringify([
      [keyOf('cccc0000dddd1111'), '上次进程的共享描述'],
      [keyOf('attachments:/onebot_t_group_A/eeee0000ffff1111'), '上次进程的 A 群语境'],
      [keyOf(`eeee1111ffff0000#${AUDIO_VARIANT}`), '上次进程的语音转写'],
      [keyOf(`dddd0000eeee1111#${VIDEO_VARIANT}`), '上次进程的视频描述'],
    ]);
    const { files, clear } = await boot({ [SNAPSHOT]: seeded });
    const remote = 'https://example.invalid/pic.jpg';
    const remoteRef = 'attachments:/onebot_t_group_A/image.1234123412341234.jpg';
    rememberDescriptionAlias(remote, remoteRef);
    rememberDescription(M, remote, '经别名的描述');
    await vi.waitFor(() =>
      expect(lookupCachedDescription(M, 'attachments:/x/image.cccc0000dddd1111.png')).not.toBeNull(),
    );

    expect(await clear({ scope: 'all', types: ['vector'] })).toEqual([]);
    expect(files.has(SNAPSHOT)).toBe(true);

    const results = await clear({ scope: 'all' });
    expect(results.map(r => [r.type, r.success])).toEqual([
      ['image', true],
      ['audio', true],
      ['video', true],
    ]);
    expect(results[0].message).toMatch(/^所有图片描述缓存已清空/); // 模块级缓存跨用例共享，条数不定
    expect(files.has(SNAPSHOT)).toBe(false);
    expect(lookupCachedDescription(M, 'attachments:/x/image.cccc0000dddd1111.png')).toBeNull();
    expect(
      lookupCachedDescription(M, 'attachments:/x/video.dddd0000eeee1111.mp4', undefined, VIDEO_VARIANT),
    ).toBeNull();
    expect(lookupCachedDescription(M, 'eeee1111ffff0000', undefined, AUDIO_VARIANT)).toBeNull();
    expect(
      lookupCachedDescription(M, 'attachments:/onebot_t_group_A/image.eeee0000ffff1111.jpg', 'onebot:t:group:A'),
    ).toBeNull();
    expect(lookupCachedDescription(M, remote)).toBeNull();
    // 别名已清：落盘路径的内容哈希键再有描述，按原始 URL 也查不到
    rememberDescription(M, remoteRef, '新描述');
    expect(lookupCachedDescription(M, remote)).toBeNull();

    // 快照本就不存在时照样成功
    expect((await clear({ scope: 'all' })).every(r => r.success)).toBe(true);
  });

  it('等在途的落盘写完再删：清理之前的内容不会在删除之后写回', async () => {
    const write = gate();
    const { files, clear } = await boot({}, { writeGate: write.wait });
    const image = 'attachments:/onebot_t_group_A/image.abab0000abab0000.jpg';
    rememberDescription(M, image, '清理之前的描述');
    const flushing = flushDescriptionCache(); // 写盘停在半途
    const clearing = clear({ scope: 'all' });
    write.release();
    await flushing;
    expect((await clearing).every(r => r.success)).toBe(true);
    expect(files.has(SNAPSHOT), '在途的写盘落在删除之后，旧描述又回到了磁盘').toBe(false);
  });

  it('等启动灌回完成再清：快照里的旧描述不会在清理之后灌回内存', async () => {
    const read = gate();
    const seed = { [SNAPSHOT]: JSON.stringify([[keyOf('cdcd0000cdcd0000'), '快照里的旧描述']]) };
    const { clear } = await boot(seed, { readGate: read.wait });
    const clearing = clear({ scope: 'all' }); // 灌回还停在读盘
    read.release();
    expect((await clearing).every(r => r.success)).toBe(true);
    expect(lookupCachedDescription(M, 'attachments:/x/image.cdcd0000cdcd0000.png')).toBeNull();
  });

  it('排到时本插件这次激活已开始关闭：不清，回执报中止原因，快照不动', async () => {
    const read = gate();
    const seed = { [SNAPSHOT]: '[]' }; // 空快照：灌回不往共享的缓存里留东西
    const { app, files, clear } = await boot(seed, { readGate: read.wait });
    // 只清视频：中间件不先清上传的图片，清理在关闭之前就排进队，排在停在读盘的灌回之后
    const clearing = clear({ scope: 'all', types: ['video'] });
    await app.plugins.disable(media.name);
    read.release();
    const failed = '视频描述缓存清空失败：激活 "@aalis/plugin-media" 正在关';
    expect(await clearing).toEqual([{ source: SOURCE, type: 'video', success: false, message: failed }]);
    expect(files.get(SNAPSHOT)).toBe(seed[SNAPSHOT]);
  });
});

// ════════════════════════════════════════════════════════════
// 按类型对称：describeVideo 的视频描述归 video，其余描述归 image。此前视频描述与图片描述同键、全算 image：
// `/clear -t video` 不碰描述缓存，`/clear -t image` 却连视频描述一起清。
// ════════════════════════════════════════════════════════════
describe('按类型对称（视频描述归 video）', () => {
  it('-t image 与 -t video 各清各的条目与别名；只清一类时重写快照，另一类留在快照里', async () => {
    const { files, clear, media: svc } = await boot({});
    let processed = 0;
    // 真抽帧要 ffmpeg；这里只关心描述进出缓存，处理本体换成计数桩
    Object.assign(svc, { processVideo: async () => ({ text: `视频描述 ${++processed}`, cacheable: true }) });
    const video = 'attachments:/onebot_t_group_A/video.5555bbbb6666cccc.mp4';
    const image = 'attachments:/onebot_t_group_A/image.7777dddd8888eeee.jpg';
    const remoteVideo = 'https://example.invalid/v.mp4';
    const remoteImage = 'https://example.invalid/p.jpg';
    const remoteVideoRef = 'attachments:/onebot_t_group_A/video.9999aaaa0000bbbb.mp4';
    const remoteImageRef = 'attachments:/onebot_t_group_A/image.1212343456567878.jpg';
    rememberDescriptionAlias(remoteVideo, remoteVideoRef);
    rememberDescriptionAlias(remoteImage, remoteImageRef);
    expect(await svc.describeVideo(video)).toBe('视频描述 1');
    rememberDescription(M, image, '图片描述');

    expect(await clear({ scope: 'all', types: ['image'] })).toEqual([done('image', '所有图片描述缓存已清空（1 条）')]);
    expect(lookupCachedDescription(M, image)).toBeNull();
    expect(await svc.describeVideo(video), '视频描述不该被 -t image 清掉').toBe('视频描述 1');
    expect(snapshotKeys(files), '只清图片时重写快照，视频描述留在里面').toEqual([
      `${M}%0Allm:${M}#audio\n5555bbbb6666cccc#videoasr`,
    ]);
    // 别名按落盘地址的扩展名分类，图片的已删，视频的保留
    rememberDescription(M, remoteImageRef, '图片描述（再识别）');
    expect(lookupCachedDescription(M, remoteImage)).toBeNull();
    rememberDescription(M, remoteVideoRef, '经别名的视频描述', undefined, VIDEO_VARIANT);
    expect(lookupCachedDescription(M, remoteVideo, undefined, VIDEO_VARIANT)).toBe('经别名的视频描述');

    // 会话级 -t video：视频描述按内容哈希跨会话共享、不删；指向本会话视频的别名删掉，别的会话的保留；
    // 带语境的图片描述不动
    const bRemoteVideo = 'https://example.invalid/b.mp4';
    const bVideoRef = 'attachments:/onebot_t_group_B/video.abab0000cdcd1111.mp4';
    rememberDescriptionAlias(bRemoteVideo, bVideoRef);
    rememberDescription(M, image, 'A 群语境', 'onebot:t:group:A');
    expect(await clear({ scope: 'session', sessionId: 'onebot:t:group:A', types: ['video'] })).toEqual([
      done('video', '当前会话视频描述缓存已清空（0 条）'),
    ]);
    expect(lookupCachedDescription(M, image, 'onebot:t:group:A')).toBe('A 群语境');
    expect(lookupCachedDescription(M, remoteVideo, undefined, VIDEO_VARIANT)).toBeNull();
    rememberDescription(M, bVideoRef, 'B 群视频', undefined, VIDEO_VARIANT);
    expect(lookupCachedDescription(M, bRemoteVideo, undefined, VIDEO_VARIANT)).toBe('B 群视频');

    expect(await clear({ scope: 'all', types: ['video'] })).toEqual([done('video', '所有视频描述缓存已清空（3 条）')]);
    const keys = snapshotKeys(files);
    expect(keys.some(k => k.endsWith(`#${VIDEO_VARIANT}`))).toBe(false);
    expect(keys).toContain(keyOf('1212343456567878'));
    expect(lookupCachedDescription(M, remoteImageRef)).toBe('图片描述（再识别）');
    expect(lookupCachedDescription(M, image, 'onebot:t:group:A')).toBe('A 群语境');
    expect(await svc.describeVideo(video), '视频描述已清，应重新识别').toBe('视频描述 2');
  });
});

it('内存描述过期后清会话也要改写快照，重新读盘不能恢复', async () => {
  const key = 'attachments:/s/a.0a0a0a0a0a0a0a0a.png';
  const { files, clear, app } = await boot({
    [SNAPSHOT]: JSON.stringify([[keyOf('attachments:/s/0a0a0a0a0a0a0a0a'), '会话描述']]),
  });
  expect(lookupCachedDescription(M, key, 's')).toBe('会话描述');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + 31 * 86400000);
    expect(lookupCachedDescription(M, key, 's')).toBeNull();
    await clear({ scope: 'session', sessionId: 's' });
    const saved = files.get(SNAPSHOT)!;
    expect(saved).not.toContain('会话描述');
    await app.stop();
    await boot({ [SNAPSHOT]: saved });
    expect(lookupCachedDescription(M, key, 's')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])('全局清理后再启用时快照损坏，清会话要报告失败（关闭时重建快照 %s）', async rebuild => {
  const { files, clear, app } = await boot({}, rebuild ? {} : { readError: 'EACCES' });
  await clear({ scope: 'all' });
  if (rebuild) rememberDescription(M, '0b0b0b0b0b0b0b0b', '新描述', 's');
  await app.stop();
  if (rebuild) expect(files.get(SNAPSHOT)).toContain('新描述');
  const next = await boot({ [SNAPSHOT]: '{' });
  const result = await next.clear({ scope: 'session', sessionId: 's' });
  expect(result.map(r => r.success)).toEqual([false, false, false]);
});

it('全局清理后在同一次启用期间写出快照，内存过期也能按会话清掉', async () => {
  const { files, clear } = await boot({});
  await clear({ scope: 'all' });
  rememberDescription(M, '0c0c0c0c0c0c0c0c', '重建描述', 's');
  await flushDescriptionCache();
  expect(files.get(SNAPSHOT)).toContain('重建描述');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + 31 * 86400000);
    await clear({ scope: 'session', sessionId: 's' });
    expect(files.get(SNAPSHOT)).not.toContain('重建描述');
  } finally {
    vi.useRealTimers();
  }
});
