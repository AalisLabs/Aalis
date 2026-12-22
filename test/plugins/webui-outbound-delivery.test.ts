import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { messageArchive as archive } from '../../packages/api-message-archive/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { type SessionInfo, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import messageArchive from '../../packages/plugin-message-archive/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { defineTexts, localize, resolveText, TextError } from '../../packages/schema-i18n/src/index.js';
import type { Message, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { provideMemoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { storedRoom } from '../fixtures/rooms.js';
import { deferred } from '../helpers/deferred.js';
import { freePort } from '../helpers/net.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 发往 WebUI 自己会话的出站消息：会话历史就是 WebUI 的收件箱，回执表示这条消息已经由 message-archive 的 recordOutbound
// 记进会话历史，不看有没有页面在线（打开着的页面由会话服务推送）；送达本身就是写进历史，不再发 outbound:delivered。
// owner 从 WebUI 驱动的 IM 房间（根会话记下了出生平台）由那个平台的适配器认领，子会话由存档认领，按会话字段判，
// 不看会话 id 的写法。
// ════════════════════════════════════════════════════════════

const t = defineTexts({
  ns: '@zz/webui-outbound-delivery',
  language: 'zh-CN',
  source: { diskFull: '磁盘满了' } as const,
});

const blank = { children: [], status: 'waiting', config: {}, createdAt: 0, updatedAt: 0 };
/** 在 WebUI 里建的会话：多数用例往它发 */
const OFFLINE = {
  id: 'webui-offline',
  name: 'webui-offline',
  ...blank,
  createdFrom: 'webui',
} as unknown as SessionInfo;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

function deliveryApp() {
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  provideMemoryStorage(app);
  apps.push(app);
  return { app, host: app.bind({ provide, events }) };
}

interface StartOptions {
  /** 不装 message-archive */
  noArchive?: boolean;
  /** 记忆的写入：缺省记进 saved */
  save?: (sessionId: string, message: Message) => Promise<void>;
  /** 会话表：登记成一个只有 getSession 的会话管理。缺省只有 WebUI 自己建的那个会话 */
  sessions?: SessionInfo[];
  /** 不登记会话管理 */
  noSessionManager?: boolean;
  /** 识图：给了就登记一个媒体服务 */
  describe?: (url: string) => Promise<string>;
}

/** WebUI 与 message-archive，记忆是只记写入的替身（声明了改写：存档据此在后台识图，这里不改） */
async function startWebui(opts: StartOptions = {}) {
  const port = await freePort();
  const token = 'outbound-delivery-test-token-0000';
  const { app, host } = deliveryApp();
  const saved: Array<{ sessionId: string; message: Message }> = [];
  const store: Pick<MemoryService, 'saveMessage' | 'getFullHistory' | 'clearSession' | 'replaceMessageAt'> = {
    saveMessage:
      opts.save ??
      (async (sessionId, message) => {
        saved.push({ sessionId, message });
      }),
    getFullHistory: async sessionId => saved.filter(s => s.sessionId === sessionId).map(s => s.message),
    clearSession: async () => {},
    replaceMessageAt: async () => 0,
  };
  host.provide.use(memory, store as MemoryService);
  if (!opts.noSessionManager) {
    const table = new Map((opts.sessions ?? [OFFLINE]).map(s => [s.id, s]));
    host.provide.use(sessionManager, { getSession: (id: string) => table.get(id), isRetired: () => false } as never);
  }
  if (opts.describe) {
    const describe = opts.describe;
    host.provide.use(media, { describeImage: describe, describeVideo: describe } as never);
  }
  await registerNetwork(app);
  await Promise.all([
    app.plugins.register(webuiServer, {
      port,
      host: '127.0.0.1',
      autoOpen: false,
      tokenMode: 'fixed',
      fixedToken: token,
    }),
    ...(opts.noArchive ? [] : [app.plugins.register(messageArchive, { debugLogs: false })]),
  ]);
  const delivered: OutgoingMessage[] = [];
  app.bind({ events }).events.use.on('outbound:delivered', message => {
    delivered.push(message);
  });
  const send = async (message: OutgoingMessage) => {
    await app.bind({ events }).events.use.emit('outbound:message', message);
    return message.delivery;
  };
  return { saved, delivered, send };
}

describe('WebUI outbound delivery confirmation', () => {
  it('会话已经不存在时回报未送达，不交给存档写入', async () => {
    const { app, host } = deliveryApp();
    const saved: string[] = [];
    host.provide.use(network, {
      serve: async () => Object.assign(createServer(), { address: () => ({ port: 0 }) }),
    } as never);
    const sessions = new Map<string, Partial<SessionInfo>>([
      [OFFLINE.id, OFFLINE],
      ['child', { parentId: OFFLINE.id }],
      ['room', { originPlatform: 'im' }],
    ]);
    host.provide.use(sessionManager, { getSession: (id: string) => sessions.get(id) } as never);
    host.provide.use(archive, {
      recordOutbound: async (msg: OutgoingMessage) => {
        saved.push(msg.sessionId);
      },
    } as never);
    await app.plugins.register(webuiServer, { autoOpen: false });
    const send = async (sessionId: string) => {
      const message: OutgoingMessage = { sessionId, platform: 'webui', content: '消息', source: 'agent' };
      await host.events.use.emit('outbound:message', message);
      return message.delivery;
    };
    expect(await send('room')).toBeUndefined();
    expect(await send('child')).toBeUndefined();
    expect(await send(OFFLINE.id)).toEqual({ ok: true });
    sessions.delete(OFFLINE.id);
    expect(localize(await send(OFFLINE.id), text => resolveText(text, ['en']))).toEqual({
      ok: false,
      error: `Session ${OFFLINE.id} does not exist`,
    });
    expect(saved).toEqual([OFFLINE.id]);
  });

  it('fails when there is no archive to save into: the reason is a text object readers render in their language', async () => {
    const { send, delivered } = await startWebui({ noArchive: true });
    const message: OutgoingMessage = {
      sessionId: 'webui-offline',
      platform: 'webui',
      content: '',
      attachments: [{ kind: 'image', data: 'https://example.com/image.png' }],
      source: 'agent',
    };
    const delivery = await send(message);
    expect(message.delivery).toBeDefined();
    expect(localize(delivery, text => resolveText(text, ['en']))).toEqual({
      ok: false,
      error: 'No message archive service, so this message was not saved to the WebUI session history',
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(delivered).toEqual([]);
  });

  it('saves the message into the history before confirming, once each, and emits no outbound:delivered', async () => {
    const { send, saved, delivered } = await startWebui();
    const sessionId = 'webui-offline';
    expect(await send({ sessionId, platform: 'webui', content: '[系统通知] 备份已完成', source: 'system' })).toEqual({
      ok: true,
    });
    expect(
      await send({
        sessionId,
        platform: 'webui',
        content: '',
        source: 'agent',
        attachments: [
          { kind: 'image', data: 'data:/images/new.png' },
          { kind: 'file', data: 'workspace:/out/a-1.html', name: '主页.html' },
        ],
      }),
    ).toEqual({ ok: true });
    // 记法由 outbound-record 守着，这里只看每样一条、都记进了这个会话
    expect(saved.map(s => s.sessionId)).toEqual([sessionId, sessionId, sessionId]);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(delivered).toEqual([]);
  });

  it('her web image: the receipt settles once the record is written, without waiting for recognition', async () => {
    const description = deferred<string>();
    let recognizing = false;
    const { send, saved } = await startWebui({
      describe: () => {
        recognizing = true;
        return description.promise;
      },
    });
    const delivery = await send({
      sessionId: 'webui-offline',
      platform: 'webui',
      content: '',
      source: 'agent',
      attachments: [{ kind: 'image', data: 'https://example.invalid/cat.png' }],
    });
    expect(delivery).toEqual({ ok: true });
    expect(saved).toHaveLength(1);
    expect(recognizing).toBe(true);
    description.resolve('');
  });

  it('fails when saving into the history fails: the error is the reason, its text object kept', async () => {
    const diskFull = t('diskFull');
    const { send } = await startWebui({
      save: async () => {
        throw new TextError(diskFull);
      },
    });
    expect(
      await send({
        sessionId: 'webui-offline',
        platform: 'webui',
        content: '[系统通知] 备份已完成',
        source: 'system',
      }),
    ).toEqual({ ok: false, error: diskFull });
  });

  describe('IM rooms driven from WebUI belong to their own platform; child sessions belong to the archive', () => {
    const ROOM = 'onebot:123:private:456';
    /** WebUI 的会话：按字段认出，不看 id 的写法 */
    const MINE = 'zz:session-mine';
    const sessions = [
      storedRoom(ROOM),
      { id: 'session-room-task', name: 'task', ...blank, parentId: ROOM },
      { id: MINE, name: MINE, ...blank, createdFrom: 'webui' },
      { id: 'session-mine-task', name: 'task', ...blank, parentId: MINE },
    ] as unknown as SessionInfo[];
    const image = (sessionId: string, platform?: string): OutgoingMessage => ({
      sessionId,
      platform,
      content: '',
      attachments: [{ kind: 'image', data: 'https://example.com/image.png' }],
      source: 'agent',
    });

    it.each([undefined, 'webui'])('does not claim the room when entry platform is %s', async platform => {
      const { send } = await startWebui({ sessions });
      expect(await send(image(ROOM, platform))).toBeUndefined();
    });

    it('claims a WebUI session even when its id contains a colon', async () => {
      const { send } = await startWebui({ sessions });
      expect(await send(image(MINE, 'webui'))).toEqual({ ok: true });
    });

    it.each([
      'session-room-task',
      'session-mine-task',
    ])('leaves child session %s to the archive, which records it in the child session history', async sessionId => {
      const without = await startWebui({ sessions, noArchive: true });
      expect(await without.send(image(sessionId, 'webui'))).toBeUndefined();
      const { send, saved } = await startWebui({ sessions });
      expect(await send(image(sessionId, 'webui'))).toEqual({ ok: true });
      expect(saved.map(s => s.sessionId)).toEqual([sessionId]);
    });
  });

  it('claims nothing while the session manager is absent: whether the session is a room of another platform cannot be told', async () => {
    const { send, saved } = await startWebui({ noSessionManager: true });
    const message: OutgoingMessage = {
      sessionId: 'onebot:123:private:456',
      platform: 'webui',
      content: 'reply',
      source: 'agent',
    };
    expect(await send(message)).toBeUndefined();
    expect(saved).toEqual([]);
  });

  it('does not claim a message that names no platform: another transport may own that session', async () => {
    const { send } = await startWebui();
    expect(await send({ sessionId: 'session-x', content: 'reply', source: 'agent' })).toBeUndefined();
  });

  it('does not overwrite a receipt already owned by another transport', async () => {
    const { send } = await startWebui();
    const receipt = Promise.resolve({ ok: false as const, error: 'original failure' });
    const message: OutgoingMessage = {
      sessionId: 'webui-offline',
      platform: 'webui',
      content: 'reply',
      delivery: receipt,
    };
    await send(message);
    expect(message.delivery).toBe(receipt);
    expect(await message.delivery).toEqual({ ok: false, error: 'original failure' });
  });
});
