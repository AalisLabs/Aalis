import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userRelationPlugin from '../../packages/plugin-user-relation/src/index.js';
import { validateConfig } from '../../packages/schema-config/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 关系图的提取模型（extractionModel）与整理模型（consolidationModel）：与其余模型字段一样，provider 与 model 要都是非空字符串，
// 只填一项的配置校验不过，配置文件里这样写的告警后按没填处理：提取取 llm 服务按本插件偏好、全局偏好与优先级挑的那一个，
// 不按半个引用去挑那个提供者的第一个模型。
// ════════════════════════════════════════════════════════════

const SESSION = 'onebot:10000:group:20001';
const EMPTY = JSON.stringify({ persons: [], events: [], entities: [] });

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 两家提供者：p-low/a（优先级低）与 p-high/b（优先级高，没指定时挑它）。跑一轮提取，返回被调的模型 */
async function extractWith(extractionModel: Record<string, unknown>): Promise<string[]> {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, memory });
  const called: string[] = [];
  const model = (id: string) =>
    ({
      id,
      contextLength: 8000,
      capabilities: ['chat'],
      chat: async () => {
        called.push(id);
        return { content: EMPTY };
      },
    }) as never;
  host.provide.use(llm, model('a'), { entryId: 'p-low/a', priority: 0 });
  host.provide.use(llm, model('b'), { entryId: 'p-high/b', priority: 10 });
  await app.plugins.register(memoryInMemory);
  await app.plugins.register(userRelationPlugin, {
    extractionEnabled: true,
    triggerEveryNMessages: 2,
    agentInjection: false,
    toolsEnabled: false,
    commandsEnabled: false,
    extractionModel,
  });
  expect(app.plugins.getPlugin(userRelationPlugin.name)?.state).toBe('active');
  for (const timestamp of [1, 2]) {
    const archivedMessage = { role: 'user' as const, content: '<原文>', timestamp };
    await host.memory.use.saveMessage(SESSION, {
      ...archivedMessage,
      metadata: { messageId: String(timestamp), userId: 'u1', platform: 'onebot' },
    });
    await host.events.use.emit('inbound:message:archived', {
      sessionId: SESSION,
      incoming: { content: '<原文>', sessionId: SESSION, platform: 'onebot', userId: 'u1' },
      archivedMessage,
    });
    if (timestamp === 1) {
      await new Promise(resolve => setImmediate(resolve));
      expect(called).toHaveLength(0);
    }
  }
  await vi.waitFor(() => expect(called).toHaveLength(1));
  return called;
}

describe('plugin-user-relation：提取模型', () => {
  it('收满配置的两条消息才提取，模型两项都填时按它取', async () => {
    expect(await extractWith({ provider: 'p-low', model: 'a' })).toEqual(['a']);
  });

  it('只填 provider 或只填 model 时按没填处理：取服务挑的那一个', async () => {
    expect(await extractWith({ provider: 'p-low' })).toEqual(['b']);
    expect(await extractWith({ model: 'a' })).toEqual(['b']);
  });
});

describe('plugin-user-relation：模型字段的校验', () => {
  it.each(['extractionModel', 'consolidationModel'])('%s 只填服务或只填模型时校验不过，两项都填时通过', field => {
    const issues = (value: unknown) => validateConfig(userRelationPlugin.configSchema, { [field]: value });
    expect(issues({ provider: 'p', model: 'm' })).toEqual([]);
    for (const half of [{ provider: 'p' }, { model: 'm' }, { provider: 'p', model: '' }]) {
      expect(issues(half)).toMatchObject([{ path: field, kind: 'invalid' }]);
    }
  });
});
