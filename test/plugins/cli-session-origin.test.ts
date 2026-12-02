import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { platform } from '../../packages/api-platform/src/index.js';
import { roomClass, type SessionInfo, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, definePlugin, type Logger, provide } from '../../packages/core/src/index.js';
import cliPlugin from '../../packages/plugin-cli/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { fakeTty } from '../helpers/tty.js';

// ════════════════════════════════════════════════════════════
// 终端的会话由 plugin-cli 在发出入站之前建档，创建来源写它登记的审批面名 cli：与 WebUI 新建的会话一样是
// owner 的会话，入站时会话表里已有记录、带着创建来源。按固定 id 建档的会话被删后下一条消息照样补建；配置的是网页新建的会话
// （id 由会话管理给）时，它删掉之后不再建档，这一行没有发出，聊天区写明原因；按 id 兜底建档
// 留下的空记录（没有创建来源与出生平台）补写创建来源，其余已有的记录不改。启动真 TUI（假 TTY），按键输入发消息。
// ════════════════════════════════════════════════════════════

const settle = () => new Promise<void>(r => setImmediate(() => setImmediate(r)));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/** 按会话 id 认领的平台适配器：认领 onebot: 开头的会话 id。插件 id 排在终端之后，按会话 id 解析归属时终端排在它前面 */
const onebotAdapter = definePlugin({
  name: 'zz-adapter-onebot',
  uses: { provide },
  apply: ({ provide }) => {
    provide.use(platform, {
      adapterName: 'OneBot',
      platform: 'onebot',
      sessionTypes: [
        { name: 'group', multiParty: true },
        { name: 'private', multiParty: false },
      ],
      getConnections: () => [],
      sendMessage: async () => {},
      canHandle: (sid: string) => sid.startsWith('onebot:'),
    });
  },
});

/** 每一帧从这里画起 */
const FRAME_SPLIT = '\x1b[?25l\x1b[H';
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g');

async function setup(stored: Record<string, Record<string, unknown>> = {}, sessionId?: string) {
  const writes: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    writes.push(String(chunk));
    return true;
  });
  /** 最后一帧，去掉控制序列 */
  const frame = () => {
    const all = writes.join('');
    return all.slice(Math.max(0, all.lastIndexOf(FRAME_SPLIT))).replace(ANSI_RE, '');
  };
  // 宽到聊天区的一行提示不折行
  cleanups.push(fakeTty(30, 160).restore);
  const warns: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
    error() {},
    child: () => logger,
  };
  const app = new App({ logLevel: 'error', logger });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  const host = app.bind({ provide, events, sessionManager });
  host.provide.use(memory, fakeMemory(stored) as never);
  await app.plugin(sessionManagerPlugin);
  await app.plugin(cliPlugin, { startupView: 'chat', ...(sessionId ? { sessionId } : {}) });
  await app.plugin(onebotAdapter);
  for (const name of [sessionManagerPlugin.name, cliPlugin.name]) {
    const state = app.plugins.getPlugin(name)?.state;
    if (state !== 'active') throw new Error(`${name} 未激活（state=${state}）`);
  }
  await settle();
  const sm = host.sessionManager.use;
  /** 每条入站发出时会话表里这个会话的样子，与入站的正文（按发出的先后） */
  const seen: Array<SessionInfo | undefined> = [];
  const sent: string[] = [];
  host.events.use.on('inbound:message', msg => {
    seen.push(structuredClone(sm.getSession(msg.sessionId)));
    sent.push(msg.content);
  });
  /** 打一行字再回车：按键同步派发，与粘贴进来的一样 */
  const enterLine = (text: string) => {
    for (const ch of text) process.stdin.emit('keypress', ch, { name: ch, sequence: ch });
    process.stdin.emit('keypress', '\r', { name: 'return' });
  };
  const say = async (text: string) => {
    enterLine(text);
    await settle();
  };
  return { sm, seen, sent, enterLine, say, warns, frame };
}

describe('终端的会话在入站之前建档', () => {
  it('第一条消息发出时会话已建好，创建来源为 cli，没有来源字段', async () => {
    const { sm, seen, say } = await setup();
    expect(sm.getSession('cli-default')).toBeUndefined();

    await say('你好');

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ id: 'cli-default', createdFrom: 'cli' });
    expect(seen[0]?.originPlatform).toBeUndefined();
    expect(seen[0]?.originChat).toBeUndefined();
  });

  it('会话缺档时一次粘贴两行：建档期间后一行不越过前一行，入站按输入的先后发出', async () => {
    const { sent, enterLine } = await setup();

    enterLine('<第一行>');
    enterLine('<第二行>');
    await settle();

    expect(sent).toEqual(['<第一行>', '<第二行>']);
  });

  it('会话被删后，下一条消息照样补建', async () => {
    const { sm, seen, say } = await setup();
    await say('第一条');
    await sm.deleteSession('cli-default');

    await say('第二条');

    expect(seen[1]).toMatchObject({ id: 'cli-default', createdFrom: 'cli' });
  });

  it('会话被删后子任务兜底重建的空记录：终端说话时补写创建来源，是 owner 的会话，不记出生平台与聊天窗口', async () => {
    const { sm, seen, say } = await setup();
    // 会话被删后定时任务在它里面派子任务：父会话按 id 兜底建档，没有创建来源与出生平台
    await sm.createChildSession('cli-default', { name: '<子任务>' });

    await say('你好');

    expect(seen[0]).toMatchObject({ id: 'cli-default', createdFrom: 'cli' });
    const info = sm.getSession('cli-default');
    expect(info?.originPlatform).toBeUndefined();
    expect(info?.originChat).toBeUndefined();
    expect(
      roomClass(
        info,
        id => sm.getSession(id),
        () => false,
      ),
    ).toBe('owner-only');
  });

  it.each<[string, Record<string, unknown>]>([
    ['已有创建来源', { createdFrom: 'webui' }],
    ['有出生平台', { originPlatform: 'cli', originChat: { type: 'private', multiParty: false, targetId: 'console' } }],
  ])('%s的记录不改：名字、更新时间与创建来源照旧', async (_, fields) => {
    const { sm, seen, say } = await setup({
      'cli-default': {
        id: 'cli-default',
        name: '<旧名>',
        children: [],
        status: 'completed',
        config: {},
        createdAt: 1,
        updatedAt: 1,
        ...fields,
      },
    });

    await say('你好');

    expect(seen[0]).toMatchObject({ name: '<旧名>', updatedAt: 1 });
    expect(sm.getSession('cli-default')?.createdFrom).toBe(fields.createdFrom);
  });

  it('配置的会话 id 由别的平台适配器认领：不建档、不写创建来源，告警一次', async () => {
    const group = 'onebot:10000:group:20001';
    const { sm, say, warns } = await setup({}, group);

    await say('一');
    expect(sm.getSession(group)).toBeUndefined();
    await say('二');

    expect(sm.getSession(group)).toBeUndefined();
    const foreign = warns.filter(w => w.includes(`终端配置的会话 ${group}`));
    expect(foreign).toHaveLength(1);
    expect(foreign[0]).toContain('onebot');
  });

  it('配置的是网页新建的会话、它已删掉：这一行没有发出，聊天区写明会话已删除、去改 sessionId，不把它建回会话表', async () => {
    const id = 'session-0000aaaa';
    const web = { id, children: [], status: 'waiting', createdAt: 1, updatedAt: 1, createdFrom: 'webui' };
    const { sm, sent, say, frame } = await setup({ [id]: { ...web, idGenerated: true } }, id);
    await say('<第一条>');
    await sm.deleteSession(id);

    await say('<第二条>');

    expect(sent).toEqual(['<第一条>']);
    expect(sm.getSession(id)).toBeUndefined();
    expect(sm.listSessions()).toEqual([]);
    expect(frame()).toContain(`这一行没有发出：配置的会话 ${id} 已删除，不会再回来，改配置里的 sessionId`);
  });
});
