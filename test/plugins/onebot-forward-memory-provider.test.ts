import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type MemoryService, type MetadataOp, memory } from '../../packages/api-memory/src/index.js';
import { getPlatformAdapters, platform } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, definePlugin, lifecycle, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { startOneBotServer } from '../fixtures/onebot-ws.js';
import { provideRooms } from '../fixtures/rooms.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// onebot 适配器把收到的转发条目（展开结果与收到它的会话）存进记忆服务的元数据，重启之后工具按 id 取用靠它。记忆服务是适配器的
// 必需依赖：它不在时适配器不运行，它要离开时适配器先关完（收尾等在途的入站连同转发条目写完）它才开始关，所以适配器交出过的每一条转发
// 都存得下。记忆后端是替身：表放在插件之外，像库文件一样跨重启留着；提供它的插件激活时打开、关闭时关上，关上之后的调用报错。
// 重启是同一张表上新起一个 App，连上新的假实现端。
// ════════════════════════════════════════════════════════════

const SELF = '10000';
const MEMORY = 'zz-memory';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** 记忆后端：只有适配器用到的四个元数据方法。hold 之后的写入先停住，release 放行；held 是停住过的写入数 */
function database() {
  const tables = new Map<string, Map<string, { data: Record<string, unknown>; updatedAt: number }>>();
  const table = (namespace: string) => {
    const rows = tables.get(namespace) ?? new Map();
    tables.set(namespace, rows);
    return rows;
  };
  let open = false;
  const ensureOpen = () => {
    if (!open) throw new Error('记忆后端已关闭');
  };
  let gate: ReturnType<typeof deferred<void>> | undefined;
  let held = 0;
  const service = {
    async getMetadata(namespace: string, key: string) {
      ensureOpen();
      return structuredClone(table(namespace).get(key)?.data);
    },
    async saveMetadata(namespace: string, key: string, data: Record<string, unknown>) {
      if (gate) {
        held++;
        await gate.promise;
      }
      ensureOpen();
      table(namespace).set(key, { data: structuredClone(data), updatedAt: Date.now() });
    },
    async commitMetadata(ops: readonly MetadataOp[]) {
      ensureOpen();
      for (const op of ops)
        if (op.op === 'put') table(op.namespace).set(op.key, { data: structuredClone(op.data), updatedAt: Date.now() });
    },
    async listMetadata(namespace: string) {
      ensureOpen();
      return [...table(namespace)].map(([key, row]) => ({ key, ...structuredClone(row) }));
    },
  };
  const plugin = definePlugin({
    name: MEMORY,
    uses: { provide, lifecycle },
    apply(caps) {
      open = true;
      caps.provide.use(memory, service as unknown as MemoryService);
      caps.lifecycle.use.onDispose(() => {
        open = false;
      });
    },
  });
  return {
    plugin,
    hold() {
      gate = deferred<void>();
    },
    release() {
      gate?.resolve();
      gate = undefined;
    },
    held: () => held,
  };
}

/**
 * 起一个 App：记忆服务由 db 的插件提供，onebot 适配器连上新起的假 OneBot v11 实现端。postForward 由实现端推一条私聊消息，
 * 内嵌一段合并转发（展开不用拉取）；config 是适配器的其余配置；inbound 是适配器交出的入站；receipts 与 read 是适配器给取转发工具的两个扩展
 */
async function boot(db: ReturnType<typeof database>, config: Record<string, unknown> = {}) {
  const server = await startOneBotServer(cleanups);
  let loggedIn = false;
  server.on('connection', ws => {
    ws.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; echo?: string };
      if (req.action === 'get_login_info') loggedIn = true;
      if (req.echo) ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: SELF }, echo: req.echo }));
    });
  });

  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  provideRooms(app);
  const host = app.bind({ provide, events, platform });
  host.provide.use(storage, { writeFile: async () => {} } as never);
  host.provide.use(processService, {} as never);
  const inbound: IncomingMessage[] = [];
  host.events.use.on('inbound:message', (msg: IncomingMessage) => {
    inbound.push(msg);
  });
  await app.plugins.register(db.plugin, {});
  await registerNetwork(app);
  await app.plugins.register(onebotPlugin, {
    connections: [{ url: `ws://127.0.0.1:${server.address().port}`, protocol: 'v11', selfId: SELF }],
    ...config,
  });
  if (app.plugins.getPlugin(onebotPlugin.name)?.state !== 'active') throw new Error('onebot 适配器未激活');
  await expect.poll(() => loggedIn).toBe(true);

  const adapter = () =>
    getPlatformAdapters(host.platform)[0] as unknown as {
      forwardReceipts(id: string, sessionId: string): Promise<Array<{ sessionId: string; messageId?: string }>>;
      readForward(selfId: string, sessionId: string, id: string): Promise<{ fullText: string }>;
    };
  let messageId = 0;
  return {
    app,
    inbound,
    postForward(id: string) {
      const node = {
        type: 'node',
        data: { nickname: '乙', user_id: '30002', content: [{ type: 'text', data: { text: `<${id} 的原文>` } }] },
      };
      const event = {
        time: 0,
        post_type: 'message',
        message_type: 'private',
        self_id: Number(SELF),
        user_id: 30001,
        message_id: ++messageId,
        message: [{ type: 'forward', data: { id, content: [node] } }],
        sender: { nickname: '甲' },
      };
      for (const c of server.clients) c.send(JSON.stringify(event));
    },
    receipts: (sessionId: string, id: string) => adapter().forwardReceipts(id, sessionId),
    read: (sessionId: string, id: string) => adapter().readForward(SELF, sessionId, id),
  };
}

/** 入站带的各段转发，连同收到它的会话与带着它的那条消息的 id */
const forwardsOf = (inbound: IncomingMessage[]) =>
  inbound.flatMap(msg =>
    (msg.forwards ?? []).map(forward => ({ id: forward.id, sessionId: msg.sessionId, messageId: msg.messageId })),
  );

/** 重启之后按 id 取：适配器交出过的每一段转发都取得到展开结果、收到它的会话与带着它的那条消息的 id */
async function expectRetrievable(restarted: Awaited<ReturnType<typeof boot>>, forwards: ReturnType<typeof forwardsOf>) {
  for (const { id, sessionId, messageId } of forwards) {
    expect((await restarted.read(sessionId, id)).fullText).toContain(`<${id} 的原文>`);
    expect(await restarted.receipts(sessionId, id)).toMatchObject([{ sessionId, messageId }]);
  }
}

describe('onebot 收到的转发存进记忆服务，重启之后按 id 取得到', () => {
  it('记忆服务停用期间实现端推来转发、之后记忆服务回来：适配器交出过的每一段转发，重启之后按 id 都取得到', async () => {
    const db = database();
    const first = await boot(db);
    first.postForward('zz-before');
    await expect.poll(() => forwardsOf(first.inbound).map(f => f.id)).toEqual(['zz-before']);

    await first.app.plugins.disable(MEMORY);
    first.postForward('zz-during');
    // 等适配器收下这一条，或者它已经不在运行
    await expect
      .poll(
        () =>
          forwardsOf(first.inbound).some(f => f.id === 'zz-during') ||
          first.app.plugins.getPlugin(onebotPlugin.name)?.state !== 'active',
      )
      .toBe(true);
    await first.app.plugins.enable(MEMORY);
    await first.app.stop();

    const forwards = forwardsOf(first.inbound);
    expect(forwards.map(f => f.id)).toContain('zz-before');
    await expectRetrievable(await boot(db), forwards);
  });

  it('关掉展开的只有收件记录：重启之后取得到收到它的会话与带着它的那条消息的 id', async () => {
    const db = database();
    const off = { forward: { enabled: false } };
    const first = await boot(db, off);
    first.postForward('zz-off');
    await expect.poll(() => forwardsOf(first.inbound).map(f => f.id)).toEqual(['zz-off']);
    await first.app.stop();
    const [{ sessionId, messageId }] = forwardsOf(first.inbound);
    expect(await (await boot(db, off)).receipts(sessionId, 'zz-off')).toMatchObject([{ sessionId, messageId }]);
  });

  it('记忆服务停用时适配器还有转发条目在写：写完之后记忆服务才关，重启之后认得出收到它的会话', async () => {
    const db = database();
    const first = await boot(db);
    db.hold();
    first.postForward('zz-writing');
    await expect.poll(() => db.held()).toBeGreaterThan(0);

    const disabled = first.app.plugins.disable(MEMORY);
    await new Promise(resolve => setTimeout(resolve, 20));
    db.release();
    await disabled;
    await first.app.stop();

    const [{ sessionId, messageId }] = forwardsOf(first.inbound);
    expect(await (await boot(db)).receipts(sessionId, 'zz-writing')).toMatchObject([{ sessionId, messageId }]);
  });
});
