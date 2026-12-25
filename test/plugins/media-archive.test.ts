import { toolFailed } from '@aalis/api-tools';
import { App, provide } from '@aalis/core';
import type { Message } from '@aalis/schema-message';
import { afterEach, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { getMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import { MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { registerMediaTools } from '../../packages/plugin-media/src/tools.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import archive from '../../packages/plugin-message-archive/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fixedRef, PNG_BYTES, pngMediaRuntime, recognitionCaps, ref } from '../fixtures/service-ref.js';
import { recordToolCalls } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

let app: App;
afterEach(() => app.stop());

async function setup(see: () => string | Promise<string>, video: 'frames-only' | 'disabled' = 'disabled') {
  pngMediaRuntime();
  const service = new MediaServiceImpl(recognitionCaps(silentLogger(), { see, hear: () => '今天晴天' }), {
    recognitionTimeoutMs: 2000,
    vision: { recognizeOnArrival: true, background: true },
    audio: { mode: 'enabled' },
    video: { mode: video, maxFrames: 1, framePrefix: '', audioTrackPrefix: '' },
    animatedImage: { maxFrames: 1 },
    contextHistory: { enabled: false, maxMessages: 4 },
  });
  app = new App({ logger: silentLogger() });
  await registerHubs(app);
  await app.plugins.register(memoryPlugin);
  const host = app.bind({ provide, events, memory, messageArchive });
  const registered = recordToolCalls();
  const tools = fixedRef(registered.service);
  host.provide.use(media, service);
  registerMediaTools({ ...host, tools, sessionManager: ref(), storage: ref(), reach: ref() }, service);
  await app.plugins.register(archive);
  const history = () => host.memory.use.getFullHistory('s');
  const update = (ref: string) =>
    registered.handlers.get('update_image_description')!(
      { ref, description: '人工确认' },
      { sessionId: 's', platform: 'onebot' },
    );
  return { host, service, history, update };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const base = { sessionId: 's', platform: 'onebot', content: '' };

it('停用视频识别时，入站、主动描述和出站存档都不读取视频，出站只留引用', async () => {
  const see = vi.fn(() => '看见画面');
  const { service, host, history } = await setup(see);
  const fetchUntrusted = vi.fn(async () => new Response(new Uint8Array(512)));
  getMediaRuntime().network = { fetchUntrusted } as never;
  const data = 'https://example.invalid/video.mp4';
  const msg = { ...base, attachments: [{ kind: 'video' as const, data }] };
  await service.processMessage(msg);
  expect(await service.describeVideo(data)).toBe('');
  await host.messageArchive.use.recordOutbound({ ...msg, source: 'agent' });
  await tick();
  expect((await history()).map(row => row.content)).toEqual([`[视频 | ref:${data}]`]);
  expect(fetchUntrusted).not.toHaveBeenCalled();
  expect(see).not.toHaveBeenCalled();
});

it.each([
  '入站',
  '补记',
  '出站',
])('%s的图识别落定之前她写回了描述：照她写的留，不再换成识别的，通知与历史一致', async path => {
  const gate = deferred<string>();
  const { host, history, update } = await setup(() => gate.promise);
  getMediaRuntime().network = { fetchUntrusted: async () => new Response(PNG_BYTES) } as never;
  const refs = path === '出站' ? ['https://example.invalid/cat.png'] : ['attachments:/s/a.png', 'attachments:/s/b.png'];
  const attachments = refs.map(data => ({ kind: 'image' as const, data }));
  const archived: Message[] = [];
  const rewritten: Message[] = [];
  host.events.use.on('inbound:message:archived', ({ archivedMessage }) => void archived.push(archivedMessage));
  const archive = host.messageArchive.use;
  if (path === '入站') await archive.archiveIncoming({ ...base, attachments });
  else if (path === '补记') await archive.backfillIncoming!('s', [{ message: { ...base, attachments }, at: 100 }]);
  else await archive.recordOutbound({ ...base, source: 'agent', attachments });
  expect(await update(refs[0])).toBe('已更新 1 处图片描述');
  host.events.use.on('memory:messages-rewritten', ({ messages }) => void rewritten.push(...messages));
  gate.resolve('自动描述');
  await tick();
  const [after] = await history();
  expect(after.content?.split('\n')).toEqual(
    [`[图片: 人工确认 | ref:${refs[0]}]`, `[图片 | ref:${refs[1]}]`].slice(0, refs.length),
  );
  expect(rewritten).toEqual([]);
  expect(archived).toEqual(path === '入站' ? [after] : []);
});

it('语音、视频没识别成时，历史里已经写下的引用留着，原因写在它后面', async () => {
  const { host, history } = await setup(() => '', 'frames-only');
  getMediaRuntime().network = {
    fetchUntrusted: async () => new Response('', { status: 404 }),
  } as never;
  const refs = ['音频', '视频'].map(kind => `[${kind} | ref:https://example.invalid/${kind}]`);
  await host.messageArchive.use.archiveIncoming({
    ...base,
    attachments: [
      { kind: 'audio', data: 'https://example.invalid/音频' },
      { kind: 'video', data: 'https://example.invalid/视频' },
    ],
  });
  expect((await history())[0].content).toBe(refs.join('\n'));
  await vi.waitFor(async () => expect((await history())[0].content).toContain('失败'));
  expect((await history())[0].content).toBe(
    [
      `${refs[0]} [音频：获取或识别失败（音频没取到（example.invalid）：上游返回 404），内容未知]`,
      `${refs[1]} [视频：获取或识别失败（视频没取到（example.invalid）：上游返回 404），内容未知]`,
    ].join('\n'),
  );
});

it('图片说明只在最近 200 条之外时，回执提示图片可能在更早的历史里', async () => {
  const { host, update } = await setup(() => '');
  const ref = 'attachments:/s/early.png';
  const first = `[图片: 初稿 | ref:${ref}]`;
  const store = host.memory.use;
  await store.saveMessage('s', { role: 'user', content: first, timestamp: 1 });
  for (let i = 2; i <= 201; i++) await store.saveMessage('s', { role: 'user', content: '发言', timestamp: i });
  expect(await update(ref)).toContain('图在更早的历史里');
  expect((await store.getFullHistory('s', 201))[0].content).toBe(first);
});

it('改图片描述：历史里没有这张图算失败；描述本来就一样不算失败，写明没有改动', async () => {
  const { host, history, update } = await setup(() => '自动描述');
  const seen = 'attachments:/s/seen.png';
  await host.memory.use.saveMessage('s', { role: 'user', content: `[图片: 人工确认 | ref:${seen}]`, timestamp: 1 });
  const missing = String(await update('attachments:/s/missing.png'));
  expect(toolFailed(missing), missing).toBe(true);
  expect(JSON.parse(missing).error).toContain('未找到匹配的图片引用');
  expect(await update(seen)).toBe('这张图的描述本来就是这样，没有改动');
  expect((await history()).map(row => row.content)).toEqual([`[图片: 人工确认 | ref:${seen}]`]);
});
