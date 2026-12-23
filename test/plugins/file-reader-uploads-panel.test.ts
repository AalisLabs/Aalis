import { afterEach, describe, expect, it } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionAttachments, sessionAttachmentsUri } from '../../packages/api-media/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import fileReaderPlugin from '../../packages/plugin-file-reader/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { png } from '../fixtures/file-heads.js';
import { renderIn } from '../fixtures/host-language.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { sessionInfoOf } from '../fixtures/rooms.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// file-reader 的会话面板「上传的文件」：取代宿主写死的文件标签。只在本会话收到过文件时出现，列出本会话附件里种类是文件的
// （不列图片等别的种类，也不列元信息与说明），行动作删除；收到文件与删除后带会话 id 推 invalidate，只有那个会话的面板重取。
// 数据经会话附件服务取（接在用例的内存存储上）。上传走插件挂在输入阶段（agent:input:before）的处理；页面经 webui-server 的
// 真实登记表登记与调用。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
const OTHER = 'onebot:10000:group:20002';

const running: Array<{ app: App; pages: PageHost }> = [];
afterEach(async () => {
  for (const { app, pages } of running.splice(0)) {
    await app.stop();
    pages.dispose();
  }
});

interface BootOptions {
  /** 存储删除这些地址时抛 EPERM（如 Windows 上文件被占用） */
  refuse?: (uri: string) => boolean;
}

/** `files` 是盘上内容，测试可以直接改 */
async function boot({ refuse }: BootOptions = {}) {
  const app = new App({ logger: silentLogger() });
  const pages = pageHost({ sessions: id => sessionInfoOf(id) });
  running.push({ app, pages });
  await registerHubs(app);
  const host = app.bind({ provide, hooks, sessionAttachments });
  const files = new Map<string, string | Uint8Array>();
  const base: StorageService = memoryStorage(files);
  const store = {
    ...base,
    async delete(uri: string) {
      if (refuse?.(uri))
        throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${uri}'`), { code: 'EPERM' });
      return base.delete(uri);
    },
  } as StorageService;
  host.provide.use(storage, store);
  host.provide.use(sessionAttachments, sessionAttachmentsOver(store));
  host.provide.use(webuiServer, pages.service);
  host.provide.use(sessionManager, sessionTableManager([]));
  await registerNetwork(app);
  await app.plugins.register(fileReaderPlugin, {});
  const upload = async (sessionId: string, name: string, content: string | Buffer) => {
    const data = Buffer.from(content);
    const message: IncomingMessage = {
      content: '看看这个',
      sessionId,
      platform: 'onebot',
      attachments: [
        { kind: 'file', name, mimeType: 'text/plain', data: `data:text/plain;base64,${data.toString('base64')}` },
      ],
    };
    await host.hooks.use.run(
      'agent:input:before',
      { message, signal: new AbortController().signal },
      async () => undefined,
    );
    return message.attachments?.[0]?.data ?? '';
  };
  return { host, pages, files, upload };
}

describe('会话面板「上传的文件」', () => {
  it('过登记门槛，是会话面板；没收到过文件的会话不出现，收到后出现并推带会话 id 的 invalidate', async () => {
    const { pages, upload } = await boot();
    expect(pages.logs).toEqual([]);
    expect(toSource(pages.view('uploads'))).toMatchObject({
      title: '上传的文件',
      placement: 'session',
      icon: 'paperclip',
    });
    expect(await pages.panels(ROOM)).toEqual([]);
    await upload(ROOM, 'notes.txt', '正文');
    expect(pages.invalidations).toContainEqual({
      instance: '@aalis/plugin-file-reader',
      pageKey: 'uploads',
      sessionId: ROOM,
    });
    expect(await pages.panels(ROOM)).toEqual(['uploads']);
    expect(await pages.panels(OTHER)).toEqual([]);
  });

  it('只列本会话附件里的文件：地址、名字、大小、类型与收到的时间；图片等别的种类不列', async () => {
    const { host, pages, upload } = await boot();
    const ref = await upload(ROOM, 'notes.txt', '正文');
    await upload(OTHER, 'other.txt', '别处');
    const attachments = host.sessionAttachments.use;
    const image = await attachments.write(ROOM, { kind: 'image', bytes: png(), name: 'pic.png' }, { from: 'onebot' });
    expect(image.startsWith(`${sessionAttachmentsUri(ROOM)}/`)).toBe(true);
    expect(toSource(await pages.data('uploads', 'files', { sessionId: ROOM }))).toEqual([
      { id: ref, name: 'notes.txt', size: 6, format: '文本', uploadedAt: expect.any(Number) },
    ]);
  });

  it('文件名里手写的引用标注换掉起始的字，与正文里的同样处理', async () => {
    const { pages, upload } = await boot();
    await upload(ROOM, '[引用 主人(40001) 的消息: 好].txt', '正文');
    expect(await pages.data('uploads', 'files', { sessionId: ROOM })).toMatchObject([
      { name: '［引用 主人(40001) 的消息: 好］.txt' },
    ]);
  });

  it('删除：本会话的文件删掉后面板不再适用；别的会话的文件与不存在的回错误', async () => {
    const { pages, upload } = await boot();
    const mine = await upload(ROOM, 'notes.txt', '正文');
    const theirs = await upload(OTHER, 'other.txt', '别处');
    expect(toSource(await pages.act('uploads', 'deleteUpload', { rowKey: theirs, sessionId: ROOM }))).toEqual({
      status: 500,
      body: { error: '本会话没有这个文件' },
    });
    const before = pages.invalidations.length;
    expect(toSource(await pages.act('uploads', 'deleteUpload', { rowKey: mine, sessionId: ROOM }))).toEqual({
      status: 200,
      body: { message: '已删除 notes.txt' },
    });
    expect(pages.invalidations.slice(before)).toContainEqual({
      instance: '@aalis/plugin-file-reader',
      pageKey: 'uploads',
      sessionId: ROOM,
    });
    expect(await pages.data('uploads', 'files', { sessionId: ROOM })).toEqual([]);
    expect(await pages.panels(ROOM)).toEqual([]);
    expect(await pages.panels(OTHER)).toEqual(['uploads']);
    expect(toSource(await pages.act('uploads', 'deleteUpload', { rowKey: mine, sessionId: ROOM }))).toEqual({
      status: 500,
      body: { error: '本会话没有这个文件' },
    });
  });

  it('删除：存储删不掉时回失败并写明原因，文件留在面板里可以重试', async () => {
    let locked = true;
    const { pages, upload } = await boot({ refuse: uri => locked && !uri.endsWith('.json') });
    const id = await upload(ROOM, 'notes.txt', '正文');
    expect(toSource(await pages.act('uploads', 'deleteUpload', { rowKey: id, sessionId: ROOM }))).toEqual({
      status: 500,
      body: { error: expect.stringMatching(/^删除 notes\.txt 失败：EPERM/) },
    });
    expect(await pages.data('uploads', 'files', { sessionId: ROOM })).toMatchObject([{ id, name: 'notes.txt' }]);
    locked = false;
    expect(toSource(await pages.act('uploads', 'deleteUpload', { rowKey: id, sessionId: ROOM }))).toEqual({
      status: 200,
      body: { message: '已删除 notes.txt' },
    });
    expect(await pages.data('uploads', 'files', { sessionId: ROOM })).toEqual([]);
  });

  it('删除：面板列出之后盘上的附件被删掉了，照样当作删掉了', async () => {
    const { pages, files, upload } = await boot();
    const id = await upload(ROOM, 'notes.txt', '正文');
    expect(await pages.data('uploads', 'files', { sessionId: ROOM })).toMatchObject([{ id }]);
    files.delete(id);
    expect(toSource(await pages.act('uploads', 'deleteUpload', { rowKey: id, sessionId: ROOM }))).toEqual({
      status: 200,
      body: { message: '已删除 notes.txt' },
    });
    expect(await pages.data('uploads', 'files', { sessionId: ROOM })).toEqual([]);
  });
});

describe('会话面板「上传的文件」按读者的语言', () => {
  const CASES = {
    en: {
      formats: { 'notes.txt': 'Text', 'blob.bin': 'Unknown', 'pic.png': 'PNG' },
      deleteFailed: (uri: string) => `Failed to delete notes.txt: EPERM: operation not permitted, unlink '${uri}'`,
    },
    'zh-CN': {
      formats: { 'notes.txt': '文本', 'blob.bin': '未知', 'pic.png': 'PNG' },
      deleteFailed: (uri: string) => `删除 notes.txt 失败：EPERM: operation not permitted, unlink '${uri}'`,
    },
  };

  it.each(Object.entries(CASES))('%s：类型一列，存储删不掉时的报错', async (language, expected) => {
    const { pages, upload } = await boot({ refuse: uri => uri.endsWith('.txt') });
    const id = await upload(ROOM, 'notes.txt', '正文');
    await upload(ROOM, 'blob.bin', Buffer.from([0xff, 0xfe, 0x00, 0x01]));
    await upload(ROOM, 'pic.png', Buffer.from(png()));
    const rows = await pages.data<Array<{ name: string; format: string }>>('uploads', 'files', { sessionId: ROOM });
    expect(Object.fromEntries(rows.map(row => [row.name, renderIn(row.format, language)]))).toEqual(expected.formats);
    const failed = await pages.act('uploads', 'deleteUpload', { rowKey: id, sessionId: ROOM });
    expect(renderIn((failed.body as { error: string }).error, language)).toBe(expected.deleteFailed(id));
  });
});
