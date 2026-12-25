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
import { AUDIO_VARIANT, VIDEO_ASR_VARIANT, VIDEO_VARIANT } from '../../packages/plugin-media/src/cache.js';
import media from '../../packages/plugin-media/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { describedBy, descriptionsOf, visionLLM } from '../fixtures/service-ref.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 描述缓存参与 memory:clear（/clear 与删除会话），按图片、语音、视频各回一行、各标 type。
//
// 带会话语境的描述（contextHistory 开启时，默认即开）键里带会话附件目录，也进快照 data:/media/descriptions.json；会话级清理按
// 会话附件目录 `attachments:/<会话目录>/` 前缀删，快照随之改写，重启后不会回来。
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

/** data 根的内存 storage；fail 给了时写盘按它抛错，gate 给了时写盘等它 */
function fakeStorage(seed: Record<string, string>, write: { fail?: string; gate?: Promise<void> }) {
  const files = new Map(Object.entries(seed));
  const service = {
    async readFile(uri: string) {
      const v = files.get(uri);
      if (v === undefined) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      return v;
    },
    async writeFile(uri: string, data: string) {
      await write.gate;
      if (write.fail) throw new Error(write.fail);
      files.set(uri, data);
    },
  };
  return { files, service };
}

async function boot(seed: Record<string, string> = {}) {
  const write: { fail?: string; gate?: Promise<void> } = {};
  const store = fakeStorage(seed, write);
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, hooks, contributions, services });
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
  const types = () => host.contributions.use.collect('memory:clear-type').map(({ spec }) => spec.id);
  const cache = descriptionsOf(host.services.use.get(mediaService));
  return { app, files: store.files, write, clear, types, cache, ...describedBy(cache) };
}

const snapshotKeys = (files: Map<string, string>) =>
  (JSON.parse(files.get(SNAPSHOT) as string) as Array<[string, string]>).map(([k]) => k);

/** 一行成功的结果 */
const done = (type: 'image' | 'audio' | 'video', message: string) => ({ source: SOURCE, type, success: true, message });

it('图片、语音、视频三种清理类型都登记，/clear -t 选得中', async () => {
  const { types } = await boot();
  expect(types().sort()).toEqual(['audio', 'image', 'video']);
});

describe('会话级清理（/clear 与删除会话）', () => {
  it.each(['project#1', 'project%231'])('清理 %s 的语境描述，快照里也没有了', async sessionId => {
    const { clear, files, remember, lookup } = await boot();
    const ref = `attachments:/${sessionId}/pic.1111222233334444.png`;
    remember(M, ref, '本会话语境', sessionId);
    expect(await clear({ scope: 'session', sessionId, types: ['image'] })).toEqual([
      done('image', '当前会话图片描述缓存已清空（1 条）'),
    ]);
    expect(lookup(M, ref, sessionId)).toBeNull();
    expect(files.get(SNAPSHOT)).toBe('[]');
  });

  it('只删带本会话语境的并重写快照，图片、语音、视频各回一行；没带语境的与别的会话的保留', async () => {
    const { files, clear, remember, lookup } = await boot();
    const aPath = 'attachments:/onebot_t_group_A/image.1111aaaa2222bbbb.jpg';
    const bPath = 'attachments:/onebot_t_group_B/image.5555aaaa6666bbbb.jpg';
    const voice = 'attachments:/onebot_t_group_A/audio.aaaa9999bbbb0000.wav';
    remember(M, aPath, 'A 群语境', 'onebot:t:group:A');
    remember(M, aPath, 'A 群语境（详）', 'onebot:t:group:A', 'detailed');
    remember(M, bPath, 'B 群语境', 'onebot:t:group:B');
    remember(M, 'attachments:/onebot_t_group_A/image.7777aaaa8888bbbb.jpg', '无语境共享');
    remember(M, voice, 'A 群的一句话', 'onebot:t:group:A', AUDIO_VARIANT);

    expect(await clear({ scope: 'session', sessionId: 'onebot:t:group:A', types: ['vector'] })).toEqual([]);
    expect(lookup(M, aPath, 'onebot:t:group:A'), '类型不含这三类时不动').toBe('A 群语境');

    expect(await clear({ scope: 'session', sessionId: 'onebot:t:group:A' })).toEqual([
      done('image', '当前会话图片描述缓存已清空（2 条）'),
      done('audio', '当前会话语音转写缓存已清空（1 条）'),
      done('video', '当前会话视频描述缓存已清空（0 条）'),
    ]);
    expect(snapshotKeys(files)).toEqual([
      keyOf('attachments:/onebot_t_group_B/5555aaaa6666bbbb'),
      keyOf('7777aaaa8888bbbb'),
    ]);
  });

  it('快照写不进：如实报失败，不说已清空', async () => {
    const { write, clear, remember } = await boot();
    remember(M, 'attachments:/s/a.1111aaaa2222bbbb.jpg', '本会话语境', 's');
    write.fail = 'EACCES: permission denied';
    expect(await clear({ scope: 'session', sessionId: 's', types: ['image'] })).toEqual([
      { source: SOURCE, type: 'image', success: false, message: '图片描述缓存清空失败：EACCES: permission denied' },
    ]);
  });

  it('内存里的描述过期之后清会话也改写快照，重启后不会回来', async () => {
    const { files, clear } = await boot({
      [SNAPSHOT]: JSON.stringify([[keyOf('attachments:/s/0a0a0a0a0a0a0a0a'), '会话描述']]),
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 31 * 86400000);
      await clear({ scope: 'session', sessionId: 's' });
      expect(files.get(SNAPSHOT)).toBe('[]');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('全局清理（/clear all）', () => {
  it('三类都清空，快照里也没有了；类型不含这三类时不动', async () => {
    const seeded = JSON.stringify([
      [keyOf('cccc0000dddd1111'), '上次进程的共享描述'],
      [keyOf('attachments:/onebot_t_group_A/eeee0000ffff1111'), '上次进程的 A 群语境'],
      [keyOf(`eeee1111ffff0000#${AUDIO_VARIANT}`), '上次进程的语音转写'],
      [keyOf(`dddd0000eeee1111#${VIDEO_VARIANT}`), '上次进程的视频描述'],
    ]);
    const { files, clear } = await boot({ [SNAPSHOT]: seeded });
    expect(await clear({ scope: 'all', types: ['vector'] })).toEqual([]);
    expect(files.get(SNAPSHOT)).toBe(seeded);

    expect(await clear({ scope: 'all' })).toEqual([
      done('image', '所有图片描述缓存已清空（2 条）'),
      done('audio', '所有语音转写缓存已清空（1 条）'),
      done('video', '所有视频描述缓存已清空（1 条）'),
    ]);
    expect(files.get(SNAPSHOT)).toBe('[]');
  });

  it('正有一次存盘写到一半：清理等它写完再写，清掉的不会回到快照里', async () => {
    const { files, write, cache, clear, remember } = await boot();
    const gate = deferred();
    write.gate = gate.promise;
    remember(M, 'attachments:/onebot_t_group_A/image.abab0000abab0000.jpg', '清理之前的描述');
    const saving = cache.close();
    const clearing = clear({ scope: 'all' });
    gate.resolve();
    await saving;
    expect((await clearing).every(r => r.success)).toBe(true);
    expect(files.get(SNAPSHOT)).toBe('[]');
  });

  it('-t image 与 -t video 各清各的，另一类留在快照里', async () => {
    const { files, clear, remember } = await boot();
    const image = 'attachments:/onebot_t_group_A/image.7777dddd8888eeee.jpg';
    const video = 'attachments:/onebot_t_group_A/video.5555bbbb6666cccc.mp4';
    remember(M, image, '图片描述');
    remember(M, video, '只看画面', undefined, VIDEO_VARIANT);
    remember(M, video, '画面与声音', undefined, VIDEO_ASR_VARIANT);
    expect(await clear({ scope: 'all', types: ['image'] })).toEqual([done('image', '所有图片描述缓存已清空（1 条）')]);
    expect(snapshotKeys(files)).toEqual([
      keyOf(`5555bbbb6666cccc#${VIDEO_VARIANT}`),
      keyOf(`5555bbbb6666cccc#${VIDEO_ASR_VARIANT}`),
    ]);
    remember(M, image, '图片描述');
    expect(await clear({ scope: 'all', types: ['video'] })).toEqual([done('video', '所有视频描述缓存已清空（2 条）')]);
    expect(snapshotKeys(files)).toEqual([keyOf('7777dddd8888eeee')]);
  });
});
