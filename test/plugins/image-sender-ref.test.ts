import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { ACCESS_UNKNOWN, type SessionInfo, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import imageSenderPlugin from '../../packages/plugin-image-sender/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { type RequestDraft, recordToolCalls } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// send_attachment 的 ref 只收会话里的附件引用（与网址）。
//
// 工具结果与历史里的附件引用一律是存储地址（`attachments:/<会话目录>/…`），agent 照引用填 ref 即可，带不带 `ref:` 前缀都行；
// 写成相对路径（`attachments/…`，没有冒号）的回「要写会话里的附件引用，本机文件用 path」，不替它补成存储地址。发出的附件引用
// 记规整后的存储地址。
//
// 会话是群（会话表里预置收录过的房间）：别的会话的附件按会话管理的取用规则（这里是一律不放行的替身），不在会话附件目录下
// 的存储地址取不了，都先判后读。
// ════════════════════════════════════════════════════════════

const OWNER_QQ = '90001';
const OUT_OF_SCOPE =
  '这个引用不在这一轮能取的范围里：只认会话里的附件引用（工具结果或历史里的 ref），认不出是哪个会话的也不能取；本机文件用 path';

describe('send_attachment 的 ref', () => {
  let base: string;
  let app: App;
  let outbound: OutgoingMessage[];
  let sendAttachment: (args: Record<string, unknown>, request: RequestDraft) => Promise<string>;
  let confirmDelivery: boolean;

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'aalis-imgsend-'));
    // 会话附件的根映射到数据目录的 attachments/，data 是 storage-local 的内部根，映射到 state/
    mkdirSync(join(base, 'attachments', 'onebot_x_group_1'), { recursive: true });
    // 落一张真图（内容随意，只验证路径解析）
    writeFileSync(join(base, 'attachments', 'onebot_x_group_1', 'abcd1234.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0]));
    // 别的群的图与不是媒体的文件
    mkdirSync(join(base, 'attachments', 'onebot_x_group_2'), { recursive: true });
    writeFileSync(join(base, 'attachments', 'onebot_x_group_2', 'other.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0]));
    mkdirSync(join(base, 'state', 'secret'), { recursive: true });
    writeFileSync(join(base, 'state', 'secret', 'config.yaml'), 'token: PLACEHOLDER\n');
    app = new App({ logger: silentLogger() });
    provideEvents(app);
    const { handlers, service } = recordToolCalls();
    const host = app.bind({ provide, events });
    outbound = [];
    confirmDelivery = true;
    // 本文件只验证 ref 解析；模拟平台适配器确认，不声称走过真实 OneBot。
    host.events.use.on('outbound:message', msg => {
      outbound.push(msg);
      if (confirmDelivery) msg.delivery = Promise.resolve({ ok: true });
    });
    host.provide.use(tools, service);
    const rooms = new Map(
      ['onebot:x:group:1', 'onebot:x:group:2'].map(id => [id, storedRoom(id) as unknown as SessionInfo]),
    );
    host.provide.use(sessionManager, {
      getSession: (id: string) => rooms.get(id),
      listSessions: () => [...rooms.values()],
      canAccess: () => ({ ok: false, reason: ACCESS_UNKNOWN }),
    } as never);
    const isOwner = (p: string, u?: string) => p === 'onebot' && u === OWNER_QQ;
    host.provide.use(authority, { isOwner } as never);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocalPlugin, {});
    await app.plugins.register(imageSenderPlugin, {});
    sendAttachment = handlers.get('send_attachment')!;
    const state = app.plugins.getPlugin(imageSenderPlugin.name)?.state;
    if (state !== 'active') throw new Error(`plugin-image-sender 未激活（state=${state}）`);
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('相对路径（attachments/…，没有冒号）→ 回「要写会话里的附件引用，本机文件用 path」，不出站', async () => {
    const out = JSON.parse(
      await sendAttachment(
        { kind: 'image', ref: 'attachments/onebot_x_group_1/abcd1234.jpg' },
        { sessionId: 'onebot:x:group:1' },
      ),
    );
    expect(out.error).toBe('ref 要写会话里的附件引用（工具结果或历史里的 ref）；本机文件用 path');
    expect(outbound).toHaveLength(0);
  });

  it('发出的消息带这次工具调用的 callId：界面据此把它挂到对应的工具卡上', async () => {
    await sendAttachment(
      { kind: 'image', ref: 'attachments:/onebot_x_group_1/abcd1234.jpg' },
      { sessionId: 'onebot:x:group:1', callId: 'call-7' },
    );
    expect(outbound.map(m => m.callId)).toEqual(['call-7']);
  });

  it('存储地址（带 ref: 前缀也行）→ 成功发送，发出的附件引用记规整后的地址', async () => {
    const out = JSON.parse(
      await sendAttachment(
        { kind: 'image', ref: 'ref:attachments:/onebot_x_group_1/./abcd1234.jpg' },
        { sessionId: 'onebot:x:group:1' },
      ),
    );
    expect(out.ok).toBe(true);
    expect(outbound.map(m => m.attachments?.[0]?.ref)).toEqual(['attachments:/onebot_x_group_1/abcd1234.jpg']);
  });

  it('真不存在的图 → 如实报错', async () => {
    const out = JSON.parse(
      await sendAttachment(
        { kind: 'image', ref: 'attachments:/onebot_x_group_1/nonexistent.jpg' },
        { sessionId: 'onebot:x:group:1' },
      ),
    );
    expect(out.error).toMatch(/存储资源不存在/);
  });

  it('发别的群的附件，会话管理的取用规则判不出 → 照它拒，不出站', async () => {
    const out = JSON.parse(
      await sendAttachment(
        { kind: 'image', ref: 'attachments:/onebot_x_group_2/other.jpg' },
        {
          sessionId: 'onebot:x:group:1',
          platform: 'onebot',
          userId: OWNER_QQ,
          inbound: {},
        },
      ),
    );
    expect(out.error).toBe(toSource(ACCESS_UNKNOWN));
    expect(outbound).toHaveLength(0);
  });

  it('先判后读：本会话以外的地址，不存在的与不是媒体的回同一句', async () => {
    const send = async (uri: string) =>
      JSON.parse(await sendAttachment({ kind: 'image', ref: uri }, { sessionId: 'onebot:x:group:1' }));
    const missing = await send('data:/secret/nonexistent.png');
    const notMedia = await send('data:/secret/config.yaml');
    expect(missing.error).toBe(OUT_OF_SCOPE);
    expect(notMedia).toEqual(missing);
  });

  it('网关在场时附件经它的出站派发发出：outbound:dispatch 上的中间件没放行的，不出站、不报告已发送', async () => {
    const dispatched: OutgoingMessage[] = [];
    let pass = false;
    app.bind({ provide }).provide.use(gateway, {
      dispatchOutbound: async (message: OutgoingMessage) => {
        dispatched.push(message);
        if (pass) await app.bind({ events }).events.use.emit('outbound:message', message);
      },
    } as never);
    const send = async () =>
      JSON.parse(
        await sendAttachment(
          { kind: 'image', ref: 'attachments:/onebot_x_group_1/abcd1234.jpg' },
          { sessionId: 'onebot:x:group:1' },
        ),
      );
    const held = await send();
    expect(held.error).toMatch(/没有目标适配器确认/);
    expect(outbound).toHaveLength(0);
    pass = true;
    expect((await send()).ok).toBe(true);
    expect(dispatched.map(m => m.attachments?.[0]?.ref)).toEqual([
      'attachments:/onebot_x_group_1/abcd1234.jpg',
      'attachments:/onebot_x_group_1/abcd1234.jpg',
    ]);
    expect(outbound).toEqual([dispatched[1]]);
  });

  it('没有适配器确认时，即使路径正确也不报告已发送', async () => {
    confirmDelivery = false;
    const out = JSON.parse(
      await sendAttachment(
        { kind: 'image', ref: 'attachments:/onebot_x_group_1/abcd1234.jpg' },
        { sessionId: 'onebot:x:group:1' },
      ),
    );
    expect(out.ok).toBeUndefined();
    expect(out.error).toMatch(/没有目标适配器确认/);
  });
});
