import { afterEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { memory as memoryService } from '../../packages/api-memory/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, logger, provide, services } from '../../packages/core/src/index.js';
import memoryHistory from '../../packages/plugin-memory-history/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import {
  type Message,
  outboundMediaMessage,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { seedRooms } from '../fixtures/rooms.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { recordToolCalls } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 跨会话读取只带对话，不带指令类消息（安全）。
//
// 宿主通知（如后台任务的结束通知）与代发任务的指令归档为 notice，kind 属于 DIRECTIVE_KINDS。
// 它们只对所在会话的那一轮有意义；memory-history 按 user、assistant、notice 取别的会话的近期消息，
// 不排除这些 kind 时，试点群的宿主通知正文会进同平台其他会话（包括 owner 私聊）的 turn-context，
// recent_messages 也能读出来。普通 notice（戳一戳、撤回等事件）照旧带上。带来源的内部注入（如定时任务的指令，存成带 source 的 user）
// 不是谁在会话里说话，调工具的记录、指令与插件发的附件同样不是对话，都不带、不占条数。两个会话的记录预置在会话表里（记齐了来源字段），同平台的群按取别的会话的规则取得到。
// ════════════════════════════════════════════════════════════

/** 当前会话：owner 的私聊（占位号） */
const OWNER_PRIVATE = 'onebot:10000:private:30001';
/** 试点群（占位号） */
const PILOT = 'onebot:10000:group:20001';

const HOST_NOTICE = '报告任务占位已完成，宿主通知正文占位';
const DELEGATION = '代发任务指令占位';
const PLAIN_NOTICE = '群友占位戳了戳你';

const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup({ config = {}, history }: { config?: Record<string, unknown>; history?: Message[] } = {}) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services });
  const assembly = app.bind({ contributions, logger });
  await app.plugins.register(memoryInMemory);
  const memory = host.services.use.get(memoryService);
  if (!memory) throw new Error('memory 服务未就绪');
  await seedRooms(memory, { [OWNER_PRIVATE]: '<owner>', [PILOT]: '<试点群>' });
  const baseTs = Date.now() - 10_000;
  const seeds: Message[] = history ?? [
    { role: 'user', content: '试点群原文', timestamp: baseTs + 1, metadata: { platform: 'onebot' } },
    {
      role: 'notice',
      kind: WellKnownKinds.HostNotice,
      content: HOST_NOTICE,
      timestamp: baseTs + 2,
      metadata: { platform: 'onebot', hostNoticeKind: 'zz-report' },
    },
    {
      role: 'notice',
      kind: WellKnownKinds.CrossSessionDelegation,
      content: DELEGATION,
      timestamp: baseTs + 3,
      metadata: { platform: 'onebot' },
    },
    { role: 'notice', kind: 'poke', content: PLAIN_NOTICE, timestamp: baseTs + 4, metadata: { platform: 'onebot' } },
    { role: 'assistant', content: '试点群回复原文', timestamp: baseTs + 5, metadata: { platform: 'onebot' } },
  ];
  for (const message of seeds) await memory.saveMessage(PILOT, message);

  const { handlers: toolHandlers, service } = recordToolCalls();
  host.provide.use(tools, service);
  await app.plugins.register(sessionManagerPlugin);
  // 读范围经会话设置按会话读：它不在时别的会话一律在范围外
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(memoryHistory, { maxAgeMinutes: 0, perSessionLimit: 0, ...config });
  for (const name of [sessionManagerPlugin.name, memoryHistory.name]) {
    if (app.plugins.getPlugin(name)?.state !== 'active') throw new Error(`${name} 未激活`);
  }
  const recentMessages = toolHandlers.get('recent_messages');
  if (!recentMessages) throw new Error('recent_messages 未注册');
  /** owner 私聊的一轮里被动注入的那一块 */
  const passive = async () => {
    const messages: Message[] = [{ role: 'user', content: 'now' }];
    await assemblePromptContributions(assembly, { messages, sessionId: OWNER_PRIVATE, platform: 'onebot' }, []);
    return String(messages.find(m => String(m.metadata?.injector ?? '').endsWith('/memory-history'))?.content);
  };
  const recent = () => recentMessages({}, { sessionId: OWNER_PRIVATE, platform: 'onebot' });
  return { passive, recent };
}

describe('plugin-memory-history：跨会话读取排除指令类 kind（安全）', () => {
  it('被动注入：试点群的宿主通知与代发任务指令不进 owner 私聊的 turn-context，普通消息与普通通知照旧', async () => {
    const { passive } = await setup();
    const block = await passive();
    expect(block).toContain('试点群原文');
    expect(block).toContain('试点群回复原文');
    expect(block).toContain(PLAIN_NOTICE);
    expect(block).not.toContain(HOST_NOTICE);
    expect(block).not.toContain(DELEGATION);
  });

  it('宿主通知最近最多时不占取回的条数：更早的对话照样取到', async () => {
    const baseTs = Date.now() - 10_000;
    // limit 为 1 时一次取回 10 条
    const notices = Array.from({ length: 12 }, (_, i) => ({
      role: 'notice' as const,
      kind: WellKnownKinds.HostNotice,
      content: HOST_NOTICE,
      timestamp: baseTs + 1 + i,
    }));
    const { passive } = await setup({
      config: { limit: 1 },
      history: [{ role: 'user', content: '试点群原文', timestamp: baseTs }, ...notices],
    });
    expect(await passive()).toContain('试点群原文');
  });

  it('recent_messages：同样读不到别的会话的宿主通知与代发任务指令', async () => {
    const { recent } = await setup();
    const out = await recent();
    expect(out).toContain('试点群原文');
    expect(out).toContain(PLAIN_NOTICE);
    expect(out).not.toContain(HOST_NOTICE);
    expect(out).not.toContain(DELEGATION);
  });
});

describe('plugin-memory-history：跨会话读取只带对话', () => {
  const baseTs = Date.now() - 10_000;
  const said = (content: string, at: number): Message => ({ role: 'user', content, timestamp: baseTs + at });
  /** 到点的定时任务在历史里的样子：user，元数据带来源 */
  const job = (at: number): Message => ({
    ...said(`<到点任务${at}>`, at),
    metadata: { [WellKnownMetadataKeys.Source]: 'scheduler' },
  });

  /** 发出的附件在历史里的样子：她发的是 assistant，指令发的是 notice，都带来源 */
  const sent = (source: 'agent' | 'command', desc: string, at: number): Message => ({
    ...outboundMediaMessage('file', 'data:/files/zz', { desc, source }),
    timestamp: baseTs + at,
    metadata: { [WellKnownMetadataKeys.Source]: source },
  });

  it.each([
    'passive',
    'recent',
  ] as const)('%s：定时任务的指令、边说边调工具的记录与指令发的附件不带，人说的话、她的回复、她发的附件与撤回通知照带', async read => {
    const run = await setup({
      history: [
        said('<人说的话>', 1),
        job(2),
        {
          role: 'assistant',
          content: '<调工具时说的话>',
          timestamp: baseTs + 3,
          toolCalls: [{ id: 'c1', type: 'function', function: { name: 'zz_probe', arguments: '{}' } }],
        },
        sent('command', '<指令发的>', 4),
        sent('agent', '<她发的>', 5),
        { role: 'assistant', content: '<她的回复>', timestamp: baseTs + 6 },
        { role: 'notice', kind: 'group_recall', content: '<撤回通知>', timestamp: baseTs + 7 },
      ],
    });
    const out = await run[read]();
    for (const kept of ['<人说的话>', '<她发的>', '<她的回复>', '<撤回通知>']) expect(out).toContain(kept);
    for (const dropped of ['<到点任务2>', '<调工具时说的话>', '<指令发的>']) expect(out).not.toContain(dropped);
  });

  it.each([{ limit: 2 }, { perSessionLimit: 2 }])('不是对话的不占名额（%o）', async config => {
    const { passive } = await setup({
      config,
      history: [said('<早>', 1), said('<晚>', 2), job(3), job(4), job(5)],
    });
    const block = await passive();
    expect(block).toContain('<早>');
    expect(block).toContain('<晚>');
  });
});
