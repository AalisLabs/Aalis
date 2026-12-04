import { afterEach, describe, expect, it, vi } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type ChatModelRequest, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userRelationPlugin from '../../packages/plugin-user-relation/src/index.js';
import type { IncomingMessage, Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';

// ════════════════════════════════════════════════════════════
// 关系图不从受众只有 owner 的会话里提取：WebUI 与终端建的会话、对端是 owner 的平台私聊里的话不计数、不提取。按会话管理
// 记下的房间类别判（子会话取根会话的），对端是不是 owner 问 authority。
// ════════════════════════════════════════════════════════════

const OWNER = '<owner 的账号>';
const GROUP = 'onebot:10000:group:20001';
const OWNER_PRIVATE = `onebot:10000:private:${OWNER}`;
const WEBUI = 'session-abcd1234';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/**
 * 装上关系图插件（每满 2 条提取一次），authority 认 OWNER 是 owner；会话管理的会话表里是群、owner 的私聊与 WebUI 建的会话，
 * withSessionManager 为假时不装会话管理
 */
async function boot({ withSessionManager = true } = {}) {
  const app = new App({ logLevel: 'error' });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, memory });
  const calls: ChatModelRequest[] = [];
  const model = {
    id: 'model',
    contextLength: 8000,
    capabilities: ['chat'],
    async chat(request: ChatModelRequest) {
      calls.push(request);
      return { content: '{}' };
    },
  } as unknown as LLMModel;
  host.provide.use(llm, model, { entryId: 'zz/model' });
  if (withSessionManager)
    host.provide.use(
      sessionManager,
      sessionTableManager([
        storedRoom(GROUP),
        storedRoom(OWNER_PRIVATE),
        { id: WEBUI, children: [], status: 'waiting', config: {}, createdAt: 0, updatedAt: 0, createdFrom: 'webui' },
      ]),
    );
  const isOwner = (platform: string, userId: string) => platform === 'onebot' && userId === OWNER;
  host.provide.use(authority, { isOwner } as never);
  await app.plugin(memoryInMemory);
  // 会话设置是 user-relation 的必需依赖：替身不给任何会话层，按会话读到的就是插件配置里的值
  await app.plugin(sessionValuesPlugin({}));
  await app.plugin(userRelationPlugin, {
    triggerEveryNMessages: 2,
    agentInjection: false,
    toolsEnabled: false,
    commandsEnabled: false,
  });
  if (app.plugins.getPlugin(userRelationPlugin.name)?.state !== 'active')
    throw new Error('plugin-user-relation 未激活');

  /** 这个会话里说两句（落库再发入站已归档），等提取落定 */
  const talk = async (sessionId: string, platform: string, userId: string) => {
    for (const i of [1, 2]) {
      const said: Message & { timestamp: number } = {
        role: 'user',
        content: `<第${i}句>`,
        timestamp: i,
        metadata: { messageId: `m${i}`, userId, platform },
      };
      await host.memory.use.saveMessage(sessionId, said);
      const incoming: IncomingMessage = { content: String(said.content), sessionId, platform, userId };
      await host.events.use.emit('inbound:message:archived', { sessionId, incoming, archivedMessage: said });
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  };
  return { calls, talk };
}

describe('plugin-user-relation：只有 owner 的会话不提取', () => {
  it('WebUI 建的会话（只有创建来源、没有出生平台）里满 N 条：不提取', async () => {
    const { calls, talk } = await boot();
    await talk(WEBUI, 'webui', 'console');
    expect(calls).toHaveLength(0);
  });

  it('对端是 owner 的平台私聊里满 N 条：不提取', async () => {
    const { calls, talk } = await boot();
    await talk(OWNER_PRIVATE, 'onebot', OWNER);
    expect(calls).toHaveLength(0);
  });

  it('群里满 N 条照常提取（对照）', async () => {
    const { calls, talk } = await boot();
    await talk(GROUP, 'onebot', '30001');
    await vi.waitFor(() => expect(calls).toHaveLength(1));
  });

  it('会话管理不在：判不出房间类别，照常提取', async () => {
    const { calls, talk } = await boot({ withSessionManager: false });
    await talk(OWNER_PRIVATE, 'onebot', OWNER);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
  });
});
