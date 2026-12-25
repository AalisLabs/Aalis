import { toolFailed } from '@aalis/api-tools';
import { App, provide } from '@aalis/core';
import type { IncomingMessage, Message } from '@aalis/schema-message';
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
/** 识别过的附件上记的起止 */
const recognition = { startedAt: expect.any(Number), endedAt: expect.any(Number) };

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

it.each(['入站', '补记'])('%s补描述保留转发和附件的人工改写，通知与历史一致', async path => {
  const gate = deferred<string>();
  const { host, history, update } = await setup(() => gate.promise);
  const first = 'attachments:/s/first.png';
  const second = 'attachments:/s/second.png';
  const third = `attachments:/s/third-${path}.png`;
  const msg: IncomingMessage = {
    ...base,
    content: '<forward id="f">[合并转发消息]</forward>',
    forwards: [{ id: 'f', content: `<forward id="f">[图片 | ref:${first}]</forward>` }],
    attachments: [second, third].map(data => ({ kind: 'image', data })),
  };
  const archived: Message[] = [];
  if (path === '入站') {
    host.events.use.on('inbound:message:archived', ({ archivedMessage }) => void archived.push(archivedMessage));
    await host.messageArchive.use.archiveIncoming(msg);
  } else {
    await host.messageArchive.use.backfillIncoming!('s', [{ message: msg, at: 100 }]);
  }
  expect(await update(first)).toBe('已更新 1 处图片描述');
  expect(await update(second)).toBe('已更新 1 处图片描述');
  const [before] = await history();
  expect(before.content?.match(/人工确认/g)).toHaveLength(2);
  await host.memory.use.replaceMessageAt('s', before.timestamp!, `补注\n${before.content}`, {
    ...before.metadata,
    tag: '保留',
  });
  if (path === '补记')
    host.events.use.on('memory:messages-rewritten', ({ messages }) => void archived.push(...messages));
  gate.resolve('自动描述');
  await tick();
  const [after] = await history();
  expect(after.content).toBe(
    `补注\n<forward id="f">[图片: 人工确认 | ref:${first}]</forward>\n[图片: 人工确认 | ref:${second}]\n[图片: 自动描述 | ref:${third}]`,
  );
  expect(after.metadata?.tag).toBe('保留');
  expect(after.metadata?.attachments).toEqual([
    { kind: 'image', ref: second },
    { kind: 'image', ref: third, description: '自动描述', recognition },
  ]);
  expect(archived).toEqual([after]);
});

it.each(['更名', '去掉文件名'])('同一引用在转发里已有描述时，本条附件只补描述并保留%s的结果', async edit => {
  const gate = deferred<string>();
  const { host, history } = await setup(() => gate.promise);
  const ref = `attachments:/s/shared-${edit}.png`;
  const forwarded = `<forward id="f">[图片: 转发里的说明 | ref:${ref}]</forward>`;
  await host.messageArchive.use.archiveIncoming({
    ...base,
    content: '<forward id="f">[合并转发消息]</forward>',
    forwards: [{ id: 'f', content: forwarded }],
    attachments: [{ kind: 'image', data: ref, name: 'a.png' }],
  });
  const [row] = await history();
  const name = edit === '更名' ? { name: 'b.png' } : {};
  await host.memory.use.replaceMessageAt('s', row.timestamp!, row.content!, {
    ...row.metadata,
    attachments: [{ kind: 'image', ref, ...name, description: '' }],
  });
  gate.resolve('本条描述');
  await tick();
  const [after] = await history();
  expect(after.content).toBe(`${forwarded}\n[图片: 本条描述 | ref:${ref}]`);
  expect(after.metadata?.attachments).toEqual([{ kind: 'image', ref, ...name, description: '本条描述', recognition }]);
});

it.each(['已填描述', '只加补注'])('出站补描述时历史%s，只通知实际写回的内容', async edit => {
  const gate = deferred<string>();
  const { host, history, update } = await setup(() => gate.promise);
  getMediaRuntime().network = { fetchUntrusted: async () => new Response(PNG_BYTES) } as never;
  const data = 'https://example.invalid/cat.png';
  await host.messageArchive.use.recordOutbound({ ...base, source: 'agent', attachments: [{ kind: 'image', data }] });
  const manual = edit === '已填描述';
  if (manual) expect(await update(data)).toBe('已更新 1 处图片描述');
  else await host.memory.use.updateMessageContent('s', '[图片 |', '补注 [图片 |');
  const rewritten: Message[] = [];
  host.events.use.on('memory:messages-rewritten', ({ messages }) => void rewritten.push(...messages));
  gate.resolve('自动描述');
  await tick();
  const [after] = await history();
  expect(after.content).toBe(manual ? `[图片: 人工确认 | ref:${data}]` : `补注 [图片: 自动描述 | ref:${data}]`);
  expect(rewritten).toEqual(manual ? [] : [after]);
});

it.each(['定稿前', '定稿后'])('%s改写一张图，存档保留人工说明、另一张图的引用和同条语音', async when => {
  const gate = deferred<string>();
  const { host, history, update } = await setup(() => gate.promise);
  const first = `attachments:/s/edit-${when}.png`;
  const second = `attachments:/s/other-${when}.png`;
  const audio = `attachments:/s/voice-${when}.wav`;
  const msg: IncomingMessage = {
    ...base,
    content: `[图片 | ref:${first}] [图片 | ref:${second}]`,
    attachments: [
      { kind: 'image', data: first },
      { kind: 'image', data: second },
      { kind: 'audio', data: audio },
    ],
  };
  const archive = host.messageArchive.use;
  const archived: Message[] = [];
  host.events.use.on('inbound:message:archived', ({ archivedMessage }) => void archived.push(archivedMessage));
  if (when === '定稿前') await archive.recordArrival(msg);
  else await archive.archiveIncoming(msg);
  expect(await update(first)).toBe('已更新 1 处图片描述');
  const voice = `[音频 | ref:${audio}]`;
  const manual = `[图片: 人工确认 | ref:${first}] [图片 | ref:${second}]\n${voice}`;
  expect((await history())[0].content).toBe(manual);
  if (when === '定稿前') {
    const result = await archive.archiveIncoming({ ...msg, triggerType: 'direct' });
    expect(result?.content).toBe(manual);
    expect(result?.metadata?.arrived).toBeUndefined();
    expect(result?.metadata?.triggerType).toBe('direct');
  }
  gate.resolve('自动$&');
  await tick();
  const [after] = await history();
  expect(after.content).toBe(
    `[图片: 人工确认 | ref:${first}] [图片: 自动$& | ref:${second}]\n${voice} [音频] 今天晴天`,
  );
  expect(after.metadata?.attachments).toEqual([
    { kind: 'image', ref: first },
    { kind: 'image', ref: second, description: '自动$&', recognition },
    { kind: 'audio', ref: audio, description: '今天晴天', recognition },
  ]);
  expect(archived).toEqual([after]);
});

it('人工说明旁边的图片识别失败时保留该图引用', async () => {
  const gate = deferred<string>();
  const { host, history, update } = await setup(() => gate.promise);
  const first = 'attachments:/s/marked.png';
  const second = 'attachments:/s/unreadable.png';
  await host.messageArchive.use.archiveIncoming({
    ...base,
    content: `[图片 | ref:${first}] [图片 | ref:${second}]`,
    attachments: [first, second].map(data => ({ kind: 'image', data })),
  });
  await update(first);
  gate.resolve('');
  await tick();
  const [row] = await history();
  expect(row.content).toContain('人工确认');
  expect(row.content).toContain(`ref:${second}]`);
  expect(row.content).toContain('失败');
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

it('定稿前已识别且清单被改写，存档保留人工描述并补上其余附件', async () => {
  const { host, history, service } = await setup(() => '自动描述');
  const data = 'attachments:/s/manual.png';
  const other = 'attachments:/s/inline.png';
  const pointer = `[图片 | ref:${other}]`;
  const msg: IncomingMessage = {
    ...base,
    content: `原话 ${pointer}`,
    attachments: [
      { kind: 'image', data },
      { kind: 'audio', data: 'attachments:/s/a.wav' },
      { kind: 'image', data: other },
    ],
  };
  await host.messageArchive.use.recordArrival(msg);
  await service.processMessage(msg);
  const [row] = await history();
  const attachments = [
    { kind: 'image', ref: data, description: '人工填写' },
    { kind: 'audio', ref: 'attachments:/s/a.wav' },
    { kind: 'image', ref: other },
  ];
  await host.memory.use.replaceMessageAt('s', row.timestamp!, row.content!, { ...row.metadata, attachments });
  const result = await host.messageArchive.use.archiveIncoming(msg);
  expect(result?.metadata?.attachments).toEqual(attachments);
  await tick();
  const [after] = await history();
  expect(after.metadata?.attachments).toEqual([
    attachments[0],
    { ...attachments[1], description: '今天晴天', recognition },
    { ...attachments[2], description: '自动描述', recognition },
  ]);
  expect(after.content).toBe(
    row
      .content!.replace(pointer, `[图片: 自动描述 | ref:${other}]`)
      .replace('[音频 | ref:attachments:/s/a.wav]', '$& [音频] 今天晴天'),
  );
});

it('定稿前已移除的清单和图片占位不随识别结果恢复', async () => {
  const { host, history } = await setup(() => '自动描述');
  const msg: IncomingMessage = { ...base, attachments: [{ kind: 'image', data: 'attachments:/s/removed.png' }] };
  await host.messageArchive.use.recordArrival(msg);
  await host.memory.use.replaceMessageAt('s', msg.recordedAt!, '只留原话', {});
  const result = await host.messageArchive.use.archiveIncoming(msg);
  expect(result?.content).toBe('只留原话');
  expect(result?.metadata).not.toHaveProperty('attachments');
  await tick();
  const [row] = await history();
  expect(row.content).toBe('只留原话');
  expect(row.metadata?.attachments).toBeUndefined();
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
