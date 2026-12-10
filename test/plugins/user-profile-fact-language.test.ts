import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { persona } from '../../packages/api-persona/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import i18nPlugin from '../../packages/plugin-i18n/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userProfile from '../../packages/plugin-user-profile/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { provideHostLanguage } from '../fixtures/host-language.js';
import { registerHubs } from '../fixtures/hubs.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 事实提取的提示词：每条事实的语言取自全局层的语言列表（经 api-i18n 的 outputLanguageFor，读者是 host），不写死中文；
// 长度上限按字符计。会话管理的替身里会话读者是 en（没设），读者错按会话时变成 English。提取模型用替身，记下收到的 system 消息
// ════════════════════════════════════════════════════════════

const SESSION = 'onebot:g1';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

describe('plugin-user-profile: 事实的语言', () => {
  it('全局层设 ja-JP：system 写「一句简洁的 日本語 (日本)（ja-JP）」，上限按字符', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, events, memory });
    const systems: string[] = [];
    const chat = vi.fn(async (req: { messages: { role: string; content: string }[] }) => {
      systems.push(req.messages.find(m => m.role === 'system')?.content ?? '');
      return { content: '{"add": [], "update": [], "remove": []}' };
    });
    host.provide.use(llm, { id: 'stub-model', capabilities: ['chat'], chat } as never);
    provideHostLanguage(app, ['ja-JP']);
    await app.plugins.register(i18nPlugin);
    await app.plugins.register(memoryInMemory);
    await app.plugins.register(userProfile, {
      extractEveryNMessages: 1,
      relationIncrementWitness: 0,
      maxFactCharsPerItem: 80,
    });
    expect(app.plugins.getPlugin(userProfile.name)?.state, 'user-profile 未激活').toBe('active');
    const said = {
      role: 'user',
      content: 'I like cats',
      timestamp: 1,
      metadata: { userId: 'u1', platform: 'onebot' },
    } as const;
    await host.memory.use.saveMessage(SESSION, said);

    await host.events.use.emit('inbound:message:archived', {
      sessionId: SESSION,
      incoming: { userId: 'u1', platform: 'onebot' },
      archivedMessage: said,
    } as never);
    await vi.waitFor(() => expect(chat).toHaveBeenCalled());

    expect(systems[0]).toContain('5. 每条 text 用一句简洁的 日本語 (日本)（ja-JP），不超过 80 个字符，');
    expect(systems[0]).not.toContain('简洁中文');
  });

  it('配置项 maxFactCharsPerItem 叫「单条事实字符数上限」，与提示词同样按字符', () => {
    const { maxFactCharsPerItem } = userProfile.configSchema as unknown as { maxFactCharsPerItem: { label: unknown } };
    expect(toSource(maxFactCharsPerItem.label)).toBe('单条事实字符数上限');
  });

  /** 装上档案插件，存一条目标用户的话与她的一条回复，触发一次提取，交回提取请求的 system 与 user */
  async function extractOnce(personaName?: () => string) {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, events, memory });
    const prompts: { system: string; user: string }[] = [];
    const chat = vi.fn(async (req: { messages: { role: string; content: string }[] }) => {
      const of = (role: string) => req.messages.find(m => m.role === role)?.content ?? '';
      prompts.push({ system: of('system'), user: of('user') });
      return { content: '{"add": [], "update": [], "remove": []}' };
    });
    host.provide.use(llm, { id: 'stub-model', capabilities: ['chat'], chat } as never);
    if (personaName) host.provide.use(persona, { getSystemPrompt: () => '', getPersonaName: personaName });
    await app.plugins.register(memoryInMemory);
    await app.plugins.register(userProfile, { extractEveryNMessages: 1, relationIncrementWitness: 0 });
    expect(app.plugins.getPlugin(userProfile.name)?.state, 'user-profile 未激活').toBe('active');
    const said = {
      role: 'user',
      content: '在吗',
      timestamp: 1,
      metadata: { userId: 'u1', platform: 'onebot' },
    } as const;
    await host.memory.use.saveMessage(SESSION, said);
    await host.memory.use.saveMessage(SESSION, { role: 'assistant', content: '在的', timestamp: 2 });
    await host.events.use.emit('inbound:message:archived', {
      sessionId: SESSION,
      incoming: { userId: 'u1', platform: 'onebot' },
      archivedMessage: said,
    } as never);
    await vi.waitFor(() => expect(chat).toHaveBeenCalled());
    return prompts[0];
  }

  it('提取提示里机器人的称呼取人设名：标签、规则与例句同一个名字，一次提取只取一次', async () => {
    const getPersonaName = vi.fn(() => '<人设名占位>');
    const { system, user } = await extractOnce(getPersonaName);
    expect(user).toContain('[<人设名占位>]: 在的');
    expect(system).toContain('`[<人设名占位>]`');
    expect(system).toContain('是 <人设名占位> 的开发维护者');
    expect(`${system}\n${user}`).not.toContain('Aalis');
    expect(getPersonaName.mock.calls).toEqual([[{ sessionId: SESSION, platform: 'onebot' }]]);
  });

  it('没有人设服务时机器人的称呼用中性的「机器人」', async () => {
    const { system, user } = await extractOnce();
    expect(user).toContain('[机器人]: 在的');
    expect(`${system}\n${user}`).not.toContain('Aalis');
  });
});

describe('plugin-user-profile: 提取的思考档位', () => {
  it('画像提取与输出不合格后的重试都带模型的后台调用档位（故意不是最浅的一档）', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, events, memory });
    const thinks: Array<string | undefined> = [];
    const chat = vi.fn(async (req: { think?: string }) => {
      thinks.push(req.think);
      return { content: thinks.length === 1 ? '不是 JSON' : '{"add": [], "update": [], "remove": []}' };
    });
    const thinking = {
      levels: [
        { id: 'off', label: '关' },
        { id: 'low', label: '低' },
        { id: 'high', label: '高' },
      ],
      default: 'high',
      background: 'low',
    };
    host.provide.use(llm, { id: 'stub-model', capabilities: ['chat', 'thinking'], thinking, chat } as never);
    await app.plugins.register(memoryInMemory);
    await app.plugins.register(userProfile, { extractEveryNMessages: 1, relationIncrementWitness: 0 });
    expect(app.plugins.getPlugin(userProfile.name)?.state, 'user-profile 未激活').toBe('active');
    const said = {
      role: 'user',
      content: 'I like cats',
      timestamp: 1,
      metadata: { userId: 'u1', platform: 'onebot' },
    } as const;
    await host.memory.use.saveMessage(SESSION, said);

    await host.events.use.emit('inbound:message:archived', {
      sessionId: SESSION,
      incoming: { userId: 'u1', platform: 'onebot' },
      archivedMessage: said,
    } as never);
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(2));

    expect(thinks).toEqual(['low', 'low']);
  });
});
