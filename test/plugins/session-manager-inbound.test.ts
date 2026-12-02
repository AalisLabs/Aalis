import { afterEach, describe, expect, it, vi } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { SessionInfo } from '../../packages/api-session-manager/src/index.js';
import { type App, definePlugin } from '../../packages/core/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { fieldsPlugin, ONEBOT_TYPES, SCHEMA, startSettings } from '../fixtures/session-settings.js';

// ════════════════════════════════════════════════════════════
// 入站收录先于入站相位：会话管理的 recordInbound 可等待，网关在跑入站相位之前等它。房间由适配器找或建（openRoom）之后交出的
// 第一条消息进入指令相位时，会话的建档已经落定、带聊天窗口，各层按记下的类型取。房间从开始删除那一步起，带着它的 id 的入站
// 是删除之前的一代（找或建不再交出这个 id）：收录交回 false，网关放掉（建档还没落定时开始删除、在收录里等着的，删除期间与删完
// 之后才到的，带 source 的注入一样）；按固定 id 建档的本机会话删除期间到的照旧等删完、按新的一代派发，删完之后照常补建、派发。
// 建档落定的会话不等（照旧补名、更新窗口的显示名），带 source 的与子会话不补名；WebUI 与终端的会话不解析所属实例。
// ════════════════════════════════════════════════════════════

/** 群 20001 经账号 10000 的地址 */
const ADDRESS = { platform: 'onebot', selfId: '10000', type: 'group', targetId: '20001' };

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
};

const fromGroup = (sessionId: string): IncomingMessage => ({
  content: '<消息>',
  sessionId,
  platform: 'onebot',
  sessionType: 'group',
  groupId: '20001',
  userId: '30002',
  selfId: '10000',
});

/** 认领要等一阵的 onebot 适配器：release 之前认领不返回，hold 之后的认领又不返回；claims 记下被问了几次，认领一律不成 */
function slowAdapter() {
  let gate = deferred();
  const counter = { claims: 0 };
  const adapter = {
    platform: 'onebot',
    sessionTypes: ONEBOT_TYPES,
    canHandle: async () => {
      counter.claims++;
      await gate.promise;
      return false;
    },
  };
  return {
    adapter,
    counter,
    release: () => gate.resolve(),
    hold: () => {
      gate = deferred();
    },
  };
}

/** 在指令相位记下会话此刻的样子与读取器读到的工具分组 */
function phaseProbe(read: (sessionId: string) => unknown) {
  const seen: Array<{ session: SessionInfo | undefined; read: unknown }> = [];
  return {
    seen,
    plugin: (lookup: (id: string) => SessionInfo | undefined) =>
      definePlugin({
        name: 'zz-probe',
        uses: { hooks },
        apply({ hooks }) {
          hooks.use.middleware('inbound:command', async (data, next) => {
            seen.push({ session: structuredClone(lookup(data.message.sessionId)), read: read(data.message.sessionId) });
            await next();
          });
        },
      }),
  };
}

describe('网关等收录', () => {
  it('新群第一条消息（适配器找或建之后交出）进入指令相位时建档已落定、带聊天窗口；平台档开 system、平台类型档 onebot · group 不开时第一轮拿不到 system', async () => {
    const tools = fieldsPlugin('zz-tools', SCHEMA);
    const slow = slowAdapter();
    // 网关不等收录的话，指令相位会先于建档落定（所属实例的解析卡在认领上）
    const started = await startSettings({
      doc: {
        sessionConfig: {
          platforms: { onebot: { 'zz-tools': { groups: ['system'] } } },
          platformTypes: { onebot: { group: { 'zz-tools': { groups: [] } } } },
        },
      },
      first: [gatewayPlugin],
      fields: [tools.definition],
      adapters: [slow.adapter],
    });
    apps.push(started.app);
    const probe = phaseProbe(id => tools.reader().get(id, { platform: 'onebot' }).groups);
    await started.app.plugin(probe.plugin(id => started.sm.getSession(id)));

    const done = new Promise<void>(resolve => started.host.events.use.on('gateway:phase:done', () => resolve()));
    const room = started.sm.openRoom(ADDRESS).id;
    const emitting = started.inbound(fromGroup(room));
    await new Promise(resolve => setImmediate(resolve));
    expect(probe.seen, '建档还没落定：还没进指令相位').toEqual([]);
    slow.release();
    await emitting;
    await done;
    expect(probe.seen).toHaveLength(1);
    expect(probe.seen[0].session?.originChat).toEqual({
      type: 'group',
      multiParty: true,
      selfId: '10000',
      targetId: '20001',
    });
    expect(probe.seen[0].read).toEqual([]);
  });

  it('建档还没落定时开始删除这个会话：带着这个房间 id、在收录里等着的这一条是删除之前的一代，放掉，不回兜底的那句', async () => {
    const slow = slowAdapter();
    const { app, host, sm, inbound } = await startSettings({ first: [gatewayPlugin], adapters: [slow.adapter] });
    apps.push(app);
    const room = sm.openRoom(ADDRESS).id;
    const sent: string[] = [];
    host.events.use.on('outbound:message', message => void sent.push(message.sessionId));
    const phases: string[] = [];
    host.events.use.on('gateway:phase:done', ({ phase }) => void phases.push(phase));
    const emitting = inbound(fromGroup(room));
    await new Promise(resolve => setImmediate(resolve));
    const deleting = sm.deleteSession(room);
    slow.release();
    await Promise.all([emitting, deleting]);
    await new Promise(resolve => setImmediate(resolve));
    expect(sent, '没进相位、没交给 agent，也不回兜底的那句').toEqual([]);
    expect(phases).toEqual([]);
    expect(sm.findRoom(ADDRESS), '删除之后这个地址没有房间').toBeUndefined();
  });

  it('房间删除期间才到的带 source 的注入（如定时任务）：带着删掉的 id，放掉，不回兜底的那句', async () => {
    const { app, host, sm, inbound } = await startSettings({
      first: [gatewayPlugin],
      adapters: [{ platform: 'onebot', sessionTypes: ONEBOT_TYPES }],
    });
    apps.push(app);
    const room = sm.openRoom(ADDRESS).id;
    await sm.roomSettled(room);
    const sent: string[] = [];
    host.events.use.on('outbound:message', message => void sent.push(message.sessionId));
    const phases: string[] = [];
    host.events.use.on('gateway:phase:done', ({ phase }) => void phases.push(phase));
    // 删除停在发 session:deleted 这一步：这时从表里摘掉了、还没删完
    const entered = deferred();
    const gate = deferred();
    host.events.use.on('session:deleted', async () => {
      entered.resolve();
      await gate.promise;
    });
    const deleting = sm.deleteSession(room);
    await entered.promise;
    const emitting = inbound({ ...fromGroup(room), source: 'scheduler' });
    await new Promise(resolve => setImmediate(resolve));
    gate.resolve();
    await Promise.all([deleting, emitting]);
    await new Promise(resolve => setImmediate(resolve));
    expect(sent).toEqual([]);
    expect(phases).toEqual([]);
  });

  it.each([
    ['平台消息', undefined],
    ['带 source 的注入（如定时任务）', 'scheduler'],
  ] as const)('房间删完之后才到、带着删掉的 id 的%s：放掉，不进相位、不回兜底的那句', async (_label, source) => {
    const { app, host, sm, inbound } = await startSettings({
      first: [gatewayPlugin],
      adapters: [{ platform: 'onebot', sessionTypes: ONEBOT_TYPES }],
    });
    apps.push(app);
    const room = sm.openRoom(ADDRESS).id;
    await sm.roomSettled(room);
    await sm.deleteSession(room);
    const sent: string[] = [];
    host.events.use.on('outbound:message', message => void sent.push(message.sessionId));
    const phases: string[] = [];
    host.events.use.on('gateway:phase:done', ({ phase }) => void phases.push(phase));
    await inbound({ ...fromGroup(room), ...(source ? { source } : {}) });
    await new Promise(resolve => setImmediate(resolve));
    expect(sent).toEqual([]);
    expect(phases).toEqual([]);
  });

  it('按固定 id 建档的本机会话删完之后照常按 id 补建，之后到的一条照常派发', async () => {
    const { app, host, sm, inbound } = await startSettings({ first: [gatewayPlugin] });
    apps.push(app);
    const LOCAL = 'zz-local';
    await sm.ensureSession(LOCAL, {}, { createdFrom: 'cli' });
    await sm.deleteSession(LOCAL);
    const sent: string[] = [];
    host.events.use.on('outbound:message', message => void sent.push(message.sessionId));
    await sm.ensureSession(LOCAL, {}, { createdFrom: 'cli' });
    await inbound({ sessionId: LOCAL, platform: 'cli', userId: 'console' });
    await vi.waitFor(() => expect(sent, '没有 agent 时回兜底的那句').toEqual([LOCAL]));
  });

  it('按固定 id 建档的本机会话删除期间到的一条（发出之前照常按 id 补建）：等删完，按新的一代照常派发', async () => {
    const { app, host, sm, inbound } = await startSettings({ first: [gatewayPlugin] });
    apps.push(app);
    const LOCAL = 'zz-local';
    await sm.ensureSession(LOCAL, {}, { createdFrom: 'cli' });
    const sent: string[] = [];
    host.events.use.on('outbound:message', message => void sent.push(message.sessionId));
    const dispatched = new Promise<void>(resolve =>
      host.events.use.on('gateway:phase:done', ({ phase }) => {
        if (phase === 'inbound:dispatch') resolve();
      }),
    );
    // 删除停在发 session:deleted 这一步：这时从表里摘掉了、还没删完
    const entered = deferred();
    const gate = deferred();
    host.events.use.on('session:deleted', async () => {
      entered.resolve();
      await gate.promise;
    });
    const deleting = sm.deleteSession(LOCAL);
    await entered.promise;
    // 像终端那样：会话不在表里就先按 id 补建，再发出这一条
    await sm.ensureSession(LOCAL, {}, { createdFrom: 'cli' });
    const emitting = inbound({ sessionId: LOCAL, platform: 'cli', userId: 'console' });
    await new Promise(resolve => setImmediate(resolve));
    expect(sent, '删完之前不派发').toEqual([]);
    gate.resolve();
    await Promise.all([deleting, emitting, dispatched]);
    expect(sent, '没有 agent 时回兜底的那句').toEqual([LOCAL]);
    expect(sm.getSession(LOCAL)).toMatchObject({ createdFrom: 'cli' });
  });
});

describe('recordInbound', () => {
  async function setup(adapter: Record<string, unknown> = { platform: 'onebot', sessionTypes: ONEBOT_TYPES }) {
    const started = await startSettings({ adapters: [adapter] });
    apps.push(started.app);
    return started;
  }

  it('已有房间收到带 source 的入站（如定时任务）：不补名、不改窗口的显示名', async () => {
    const { sm } = await setup();
    const room = sm.openRoom(ADDRESS).id;
    await sm.roomSettled(room);
    expect(await sm.recordInbound({ ...fromGroup(room), groupName: '<群名>', source: 'scheduler' })).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(sm.getSession(room)?.name).toBeUndefined();
    expect(sm.getPlace('onebot:group:20001')?.name).toBe('onebot:group:20001');
  });

  it('子会话的入站不解析所属实例', async () => {
    const slow = slowAdapter();
    const { sm } = await setup(slow.adapter);
    const parent = await sm.createSession({}, { createdFrom: 'webui' });
    const child = await sm.createChildSession(parent.id, { name: '<子任务>' });
    await sm.recordInbound({ ...fromGroup(child.id), platform: 'webui' });
    expect(slow.counter.claims).toBe(0);
  });

  it('建档落定的会话不等认领者：照旧补上没取的名字', async () => {
    const slow = slowAdapter();
    const { sm } = await setup(slow.adapter);
    const room = sm.openRoom(ADDRESS).id;
    const recording = sm.recordInbound(fromGroup(room));
    slow.release();
    await recording;
    // 之后的认领一直不返回：建档落定的会话不该等它
    slow.hold();
    await sm.recordInbound({ ...fromGroup(room), groupName: '<群名>' });
    await expect.poll(() => sm.getSession(room)?.name).toBe('<群名>');
  });

  it('WebUI 与终端的会话收到入站：不解析所属实例', async () => {
    const slow = slowAdapter();
    const { sm } = await setup(slow.adapter);
    const webui = await sm.createSession({}, { createdFrom: 'webui' });
    const cli = await sm.ensureSession('cli-default', {}, { createdFrom: 'cli' });
    await sm.recordInbound({ content: '<消息>', sessionId: webui.id, platform: 'webui', userId: 'console' });
    await sm.recordInbound({ content: '<消息>', sessionId: cli.id, platform: 'cli', userId: 'console' });
    expect(slow.counter.claims).toBe(0);
  });
});
