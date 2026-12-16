import { events } from '@aalis/api-events';
import { media } from '@aalis/api-media';
import { memory } from '@aalis/api-memory';
import { messageArchive } from '@aalis/api-message-archive';
import { App, provide } from '@aalis/core';
import memoryPlugin from '@aalis/plugin-memory-inmemory';
import archive from '@aalis/plugin-message-archive';
import type { IncomingMessage, Message } from '@aalis/schema-message';
import { afterEach, expect, it, vi } from 'vitest';
import { getMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import { MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { registerMediaTools } from '../../packages/plugin-media/src/tools.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fixedRef, PNG_BYTES, pngMediaRuntime, recognitionCaps, ref } from '../fixtures/service-ref.js';
import { recordToolCalls } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

let app: App;
afterEach(() => app.stop());

async function setup(see: () => string | Promise<string>) {
  pngMediaRuntime();
  const service = new MediaServiceImpl(recognitionCaps(silentLogger(), { see }), {
    recognitionTimeoutMs: 2000,
    vision: { recognizeOnArrival: true, background: true },
    audio: { mode: 'enabled' },
    video: { mode: 'disabled', maxFrames: 1, framePrefix: '', audioTrackPrefix: '' },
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
  const update = (image_ref: string) =>
    registered.handlers.get('update_image_description')!(
      { image_ref, description: '人工确认' },
      { sessionId: 's', platform: 'onebot' },
    );
  return { host, service, history, update };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const base = { sessionId: 's', platform: 'onebot', content: '' };

it('禁用视频识别时，入站、主动描述和出站存档都不读取视频，出站只留引用', async () => {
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
  const third = 'attachments:/s/third.png';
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
    { kind: 'image', ref: third, description: '自动描述' },
  ]);
  expect(archived).toEqual([after]);
});

it.each(['更名', '去掉文件名'])('同一引用在转发里已有描述时，本条附件只补描述并保留%s的结果', async edit => {
  const gate = deferred<string>();
  const { host, history } = await setup(() => gate.promise);
  const ref = 'attachments:/s/shared.png';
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
  expect(after.metadata?.attachments).toEqual([{ kind: 'image', ref, ...name, description: '本条描述' }]);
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
