import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type SessionInfo, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import imageSenderPlugin from '../../packages/plugin-image-sender/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import { defineTexts } from '../../packages/schema-i18n/src/index.js';
import {
  type Message,
  type OutboundDeliveryResult,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { bytes, FAKE_SQLITE, FAKE_TOKEN, FAKE_YAML, png } from '../fixtures/file-heads.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// send_attachment 的 ref 发会话附件前按文件头核对格式。
//
// 会话附件目录里不全是媒体：收到的文件（群友发进来的配置、令牌、记忆库）也在里面。只看地址就发的话，onebot 把文件按 base64
// 内联当图片发送、不看内容。现在读文件头，按 kind 的白名单认格式，不符拒发。文件头的用例以 owner 在自己的会话里调用、发自己会话
// 附件目录里的文件；历史里的引用按真实落库的形状、只在调用所在会话的历史里按全等找。不在会话附件目录下的存储地址谁都取不了。
// 全部用本地假文件（内容为占位符），不碰真实配置、不连 NapCat、不发网络请求。
// ════════════════════════════════════════════════════════════

/** 最小合法的 PNG。各格式的签名与判定见 test/utils/util-file-signature.test.ts */
const PNG = png();

type ToolHandler = (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string>;

/** owner 在 WebUI 的会话（受众只有 owner）与一个群（预置收录过的房间） */
const OWNER_SESSION = 'webui-owner-1';
const ROOM = 'onebot:x:group:1';
const OWNER_CALL = toolContext({ sessionId: OWNER_SESSION, platform: 'webui', userId: 'console' });
const ROOM_CALL = toolContext({ sessionId: ROOM, platform: 'onebot', userId: '90002' });
/** owner 会话的附件目录：收进来的文件也在这里 */
const RECEIVED = `attachments:/${OWNER_SESSION}`;
/** owner 会话附件目录里的一张大图 */
const BIG = `attachments:/${OWNER_SESSION}/big.png`;

/**
 * 启动一个 App：宿主侧 tools 替身收集 handler，memory 替身按会话交出给定历史，会话表里有 OWNER_SESSION 与 ROOM，
 * owner 是 webui:console
 */
function startApp(histories: Record<string, Message[]>) {
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  const handlers: Record<string, ToolHandler> = {};
  const host = app.bind({ provide, events });
  host.provide.use(tools, {
    register: (t: { definition: { function: { name: string } }; handler: ToolHandler }) => {
      handlers[t.definition.function.name] = t.handler;
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  host.provide.use(memory, { getFullHistory: async (sessionId: string) => histories[sessionId] ?? [] } as never);
  const ownerSession: SessionInfo = {
    id: OWNER_SESSION,
    children: [],
    status: 'waiting',
    createdAt: 0,
    updatedAt: 0,
    kind: 'room',
    createdFrom: 'webui',
  };
  const sessions = new Map([
    [OWNER_SESSION, ownerSession],
    [ROOM, storedRoom(ROOM) as unknown as SessionInfo],
  ]);
  host.provide.use(sessionManager, {
    getSession: (id: string) => sessions.get(id),
    listSessions: () => [...sessions.values()],
  } as never);
  const isOwner = (p: string, u?: string) => p === 'webui' && u === 'console';
  host.provide.use(authority, { isOwner } as never);
  return { app, host, handlers };
}

describe('send_attachment 发送存储库内的文件前核对文件头', () => {
  let base: string;
  let app: App;
  let handlers: Record<string, ToolHandler>;
  let outbound: Array<{ attachments?: Array<{ kind: string; data: string }> }>;
  /** 平台的投递结果：pending 是一直不给结果，null 是没有适配器认领 */
  let deliveryResult: OutboundDeliveryResult | 'pending' | null;

  /** 默认以 owner 在自己的会话里调用 */
  const send = async (args: Record<string, unknown>, call = OWNER_CALL) =>
    JSON.parse(await handlers.send_attachment(args, call));

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'aalis-imgsend-sig-'));
    // data 根映射到数据目录的 state/，会话附件的根映射到 attachments/
    const dataDir = join(base, 'state');
    const attachmentsDir = join(base, 'attachments');
    mkdirSync(join(attachmentsDir, 's'), { recursive: true });
    writeFileSync(join(attachmentsDir, 's', 'cat.png'), PNG);
    writeFileSync(join(attachmentsDir, 's', 'other.png'), PNG);
    writeFileSync(join(attachmentsDir, 's', 'song.mp3'), bytes('ID3', [4, 0, 0, 0, 0, 0, 0]));
    // 收进 owner 会话的文件：不是媒体
    const received = join(attachmentsDir, OWNER_SESSION);
    mkdirSync(received, { recursive: true });
    writeFileSync(join(received, 'config.yaml'), FAKE_YAML);
    writeFileSync(join(received, 'token.txt'), FAKE_TOKEN);
    writeFileSync(join(received, 'memory.db'), FAKE_SQLITE);
    // owner 会话附件目录里的一个目录：读不出文件头
    mkdirSync(join(attachmentsDir, OWNER_SESSION, 'dir.png'), { recursive: true });
    // 不在会话附件目录里的图片，历史里记作发出的附件
    mkdirSync(join(dataDir, 'shots'), { recursive: true });
    writeFileSync(join(dataDir, 'shots', 'latest.png'), PNG);

    // 真实落库的形状：入站附件的地址在 metadata 的附件清单里，她发出的附件在 SentRef 里；正文只是给模型看的占位符
    const history: Message[] = [
      {
        role: 'user',
        content: '[图片 | ref:attachments:/s/cat.png]',
        timestamp: 1,
        metadata: { [WellKnownMetadataKeys.Attachments]: [{ kind: 'image', ref: 'attachments:/s/cat.png' }] },
      },
      {
        role: 'assistant',
        content: '[音频 | ref:attachments:/s/song.mp3]',
        timestamp: 3,
        metadata: { [WellKnownMetadataKeys.SentRef]: 'attachments:/s/song.mp3' },
      },
      {
        role: 'assistant',
        content: '[图片 | ref:data:/shots/latest.png]',
        timestamp: 4,
        metadata: { [WellKnownMetadataKeys.SentRef]: 'data:/shots/latest.png' },
      },
    ];
    const started = startApp({ [OWNER_SESSION]: history, [ROOM]: history });
    app = started.app;
    handlers = started.handlers;
    outbound = [];
    deliveryResult = { ok: true };
    // 本组只验证文件头与来源选择，平台发送由显式模拟确认。
    started.host.events.use.on('outbound:message', m => {
      outbound.push(m as (typeof outbound)[number]);
      if (deliveryResult === 'pending') m.delivery = new Promise(() => {});
      else if (deliveryResult) m.delivery = Promise.resolve(deliveryResult);
    });
    provideHostPaths(app, base);
    await app.plugins.register(storageLocalPlugin, {});
    await app.plugins.register(imageSenderPlugin, {});
    const state = app.plugins.getPlugin(imageSenderPlugin.name)?.state;
    if (state !== 'active') throw new Error(`plugin-image-sender 未激活（state=${state}）`);
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it.each([
    [`${RECEIVED}/config.yaml`, 'image', '图片'],
    [`${RECEIVED}/token.txt`, 'audio', '音频'],
    [`${RECEIVED}/memory.db`, 'video', '视频'],
  ])('ref 指向会话附件目录里的非媒体文件（%s，按 %s）→ 拒发，不出站', async (uri, kind, label) => {
    const out = await send({ kind, ref: uri });
    expect(out.ok).toBeUndefined();
    expect(out.error).toMatch(new RegExp(`^文件不是受支持的${label}格式（.+），不能按 ${kind} 发送$`));
    expect(outbound).toHaveLength(0);
  });

  it('ref 是媒体但 kind 不符 → 拒发，说出检测到的格式与该用的 kind', async () => {
    const out = await send({ kind: 'image', ref: 'attachments:/s/song.mp3' });
    expect(out.error).toBe('文件是 MP3 音频，不能按 image 发送；请改用 kind=audio 重新发送');
    expect(outbound).toHaveLength(0);
  });

  it('ref 读不出时照实报原因：不是「不存在」的错不报成不存在', async () => {
    const out = await send({ kind: 'image', ref: `attachments:/${OWNER_SESSION}/dir.png` });
    expect(out.error).toBeTruthy();
    expect(out.error).not.toMatch(/存储资源不存在/);
    expect(outbound).toHaveLength(0);
  });

  // 本机路径、file:// 与只写文件名的不是附件引用：回给模型的是改用 path 的说明
  it.each([
    '/data/images/s/cat.png',
    'C:\\pics\\cat.png',
    'C:/pics/cat.png',
    '~/pics/cat.png',
    'file:///data/secret/config.yaml',
    'cat.png',
  ])('ref 写成 %s → 拒发，说明本机文件用 path', async uri => {
    const out = await send({ kind: 'image', ref: uri });
    expect(out.error).toBe('ref 要写会话里的附件引用（工具结果或历史里的 ref）；本机文件用 path');
    expect(outbound).toHaveLength(0);
  });

  it('ref 指向合法 PNG → 照常发出', async () => {
    const out = await send({ kind: 'image', ref: 'attachments:/s/cat.png' });
    expect(out).toEqual({ ok: true, sent: { kind: 'image', via: 'ref', ref: 'attachments:/s/cat.png' } });
    expect(outbound).toHaveLength(1);
    expect(outbound[0].attachments?.[0].data, '交出 storage URI，送达形态由平台适配器定').toBe(
      'attachments:/s/cat.png',
    );
  });

  it('kind 为 file：缺少附件服务时不能把目录内的文件当成附件发送', async () => {
    const uri = `${RECEIVED}/config.yaml`;
    expect(await send({ kind: 'file', ref: uri })).toHaveProperty('error');
    expect((await send({ kind: 'file', ref: `${RECEIVED}/missing.txt` })).error).toBe(
      `存储资源不存在: ${RECEIVED}/missing.txt`,
    );
    expect(outbound).toHaveLength(0);
  });

  it.each([
    ['owner 在自己的会话里', OWNER_CALL],
    ['群友在群里', ROOM_CALL],
  ])('ref 按历史里真实落库的形状找到并发出（%s）：入站附件清单与发出的附件都算', async (_label, call) => {
    const image = await send({ kind: 'image', ref: 'ref:attachments:/s/cat.png' }, call);
    expect(image).toEqual({ ok: true, sent: { kind: 'image', via: 'ref', ref: 'attachments:/s/cat.png' } });
    const audio = await send({ kind: 'audio', ref: 'attachments:/s/song.mp3' }, call);
    expect(audio.ok).toBe(true);
    expect(outbound.map(m => m.attachments?.[0].data)).toEqual(['attachments:/s/cat.png', 'attachments:/s/song.mp3']);
  });

  it.each([
    ['owner 在自己的会话里', OWNER_CALL],
    ['群友在群里', ROOM_CALL],
  ])('ref 指向存在、但认不出是哪个会话、也不在本会话历史里的文件 → 拒（%s）', async (_label, call) => {
    const out = await send({ kind: 'image', ref: 'attachments:/s/other.png' }, call);
    expect(out.error).toMatch(/^这个引用不在这一轮能取的范围里/);
    const elsewhere = await send({ kind: 'image', ref: 'attachments:/s/cat.png' }, { ...call, sessionId: 'zz' });
    expect(elsewhere.error).toMatch(/^这个引用不在这一轮能取的范围里/);
    expect(outbound).toHaveLength(0);
  });

  it('历史里记过的、不在会话附件目录下的存储地址：谁都取不了', async () => {
    for (const call of [OWNER_CALL, ROOM_CALL]) {
      const out = await send({ kind: 'image', ref: 'data:/shots/latest.png' }, call);
      expect(out.error).toMatch(/^这个引用不在这一轮能取的范围里/);
    }
    expect(outbound).toHaveLength(0);
  });

  it.each([
    { url: 'https://' },
    { url: 'http://example.invalid:abc/' },
    { url: 'ftp://example.invalid/' },
    { ref: 'ref:https://' },
  ])('网址无效时不发附件 %o', async source => {
    expect(await send({ kind: 'image', ...source })).toHaveProperty('error');
    expect(outbound).toEqual([]);
  });

  it('ref 直接写网址 → 照网址发出', async () => {
    const out = await send({ kind: 'image', ref: 'ref:https://example.invalid/pics/cat.png' });
    expect(out.ok).toBe(true);
    expect(out.sent.via).toBe('ref');
    expect(outbound).toHaveLength(1);
    expect(outbound[0].attachments?.[0].data).toBe('https://example.invalid/pics/cat.png');
  });

  it('url 来源不读文件、照旧直发', async () => {
    const out = await send({ kind: 'image', url: 'https://example.invalid/cat.png' });
    expect(out.ok).toBe(true);
    expect(outbound[0].attachments?.[0].data).toBe('https://example.invalid/cat.png');
  });

  it('平台明确拒绝时，合法 PNG 也不能报告成功；原因是文字对象时交给模型的是原文', async () => {
    const t = defineTexts({
      ns: '@zz/image-sender-media-check',
      language: 'zh-CN',
      source: { refused: '模拟平台拒绝' },
    });
    deliveryResult = { ok: false, error: t('refused') };
    const out = await send({ kind: 'image', ref: 'attachments:/s/cat.png' });
    expect(out.ok).toBeUndefined();
    expect(out.error).toBe('模拟平台拒绝');
    expect(outbound).toHaveLength(1);
  });

  it('平台一直不给结果、调用方没有回合信号：等到上限返回未确认，不报告成功', async () => {
    deliveryResult = 'pending';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      let settled = false;
      const pending = send({ kind: 'image', ref: 'attachments:/s/cat.png' }).then(out => {
        settled = true;
        return out;
      });
      while (outbound.length === 0) await new Promise(r => setImmediate(r));
      await vi.advanceTimersByTimeAsync(80_000);
      expect(settled, '上限之前照常等待').toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      const out = await pending;
      expect(out.ok).toBeUndefined();
      expect(out.error).toContain('未确认');
    } finally {
      vi.useRealTimers();
    }
  });

  it('平台报结果未知（可能已经送达）：不报告成功，也不劝重发——不靠适配器的措辞', async () => {
    deliveryResult = { ok: false, error: 'upload timeout', unconfirmed: true };
    const out = await send({ kind: 'image', ref: 'attachments:/s/cat.png' });
    expect(out.ok).toBeUndefined();
    expect(out.error).toContain('可能已经送达');
    expect(out.error).toContain('请勿重发');
    expect(outbound).toHaveLength(1);
  });
});

describe('send_attachment 只读文件头，不整份载入', () => {
  let app: App;

  afterEach(async () => {
    await app.stop();
  });

  it('按字节区间读前 4 KiB，不调 readFile', async () => {
    const started = startApp({});
    app = started.app;
    const reads: Array<[string, number, number]> = [];
    const big = new Uint8Array(8 * 1024 * 1024);
    big.set(PNG);
    const fake: Partial<StorageService> = {
      readFileRange: async (uri, start, end) => {
        reads.push([uri, start, end]);
        return Buffer.from(big.subarray(start, end));
      },
      readFile: async () => {
        throw new Error('不应整份读取');
      },
    };
    started.host.provide.use(storage, fake as StorageService);
    // 大文件测试只量区间读取；平台 ACK 在此显式模拟。
    started.host.events.use.on('outbound:message', msg => {
      msg.delivery = Promise.resolve({ ok: true });
    });
    await app.plugins.register(imageSenderPlugin, {});

    const out = JSON.parse(await started.handlers.send_attachment({ kind: 'image', ref: BIG }, OWNER_CALL));
    expect(out.ok).toBe(true);
    expect(reads).toEqual([[BIG, 0, 4096]]);
  });
});
