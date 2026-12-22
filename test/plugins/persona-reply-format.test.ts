import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatModelRequest, ChatResponse } from '../../packages/api-llm/src/index.js';
import { type PersonaService, persona } from '../../packages/api-persona/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import personaPlugin from '../../packages/plugin-persona/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { silentLogger } from '../helpers/silent-logger.js';

const CARD = [
  'name: 卡',
  'description: d',
  'prompt: 按 JSON 输出。',
  'outputFormat:',
  '  mood:',
  '    description: 心情',
  '  message:',
  '    description: 回复正文',
  '    reply: true',
  '',
].join('\n');
const ENVELOPE = '{"mood":"平静","message":"你好呀"}';

const systemOf = (request: ChatModelRequest) => String(request.messages[0].content);

// ════════════════════════════════════════════════════════════
// 回复怎样收随系统提示一起定下：组系统提示时人设服务交出解开回复的函数，agent 拿到每一版都交给它解。真的 agent、人设插件与会话
// 管理一起跑：系统提示没写格式的一轮不解析，写了格式的照它解，其间人设插件重载着、停用了都一样。
// ════════════════════════════════════════════════════════════

describe('一轮的回复按这一轮交给模型的系统提示收', () => {
  let base: string;
  let app: App;

  const boot = async (
    decide: (request: ChatModelRequest) => ChatResponse,
    extra?: (app: App) => unknown,
    personaConfig: Record<string, unknown> = {},
  ) => {
    writeFileSync(join(base, 'self', 'persona', 'default.yaml'), CARD);
    app = new App({ logger: silentLogger() });
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocalPlugin, {});
    const model = new StepModel(decide);
    await app.plugins.register(stepModelPlugin(model));
    await app.plugins.register(memoryInMemoryPlugin);
    await app.plugins.register(sessionManagerPlugin);
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await app.plugins.register(personaPlugin, personaConfig);
    await extra?.(app);
    await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
    for (const id of [storageLocalPlugin.name, personaPlugin.name, agentPlugin.name])
      expect(app.plugins.getPlugin(id)?.state).toBe('active');
    const host = app.bind({ events, agent: agentService, hooks, sessionManager });
    const sent: string[] = [];
    host.events.use.on('outbound:message', (msg: OutgoingMessage) => void sent.push(msg.content));
    const rejected: string[] = [];
    host.events.use.on('outbound:stream', chunk => {
      if (chunk.rejected !== undefined) rejected.push(toSource(chunk.rejected));
    });
    const say = () =>
      host.agent.use.handleMessage({ content: '你好', sessionId: 'test:s', platform: 'test', userId: 'u1' });
    return { host, model, sent, rejected, say };
  };

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-persona-format-'));
    mkdirSync(join(base, 'self', 'persona'), { recursive: true });
  });
  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('系统提示由排在前面的另一家人设服务给、没写格式：纯文本回复照发，本插件的卡有格式也不解析', async () => {
    const other: PersonaService = { getSystemPrompt: () => '你是别家的人设。', getPersonaName: () => '别家' };
    const { model, sent, say } = await boot(
      () => ({ content: '你好呀' }),
      app =>
        app.plugins.register(
          definePlugin({
            name: '@acme/plugin-other-persona',
            uses: { provide },
            apply: caps => void caps.provide.use(persona, other, { priority: 50 }),
          }),
        ),
    );
    await say();
    expect(systemOf(model.requests[0])).toContain('你是别家的人设。');
    expect(model.requests).toHaveLength(1);
    expect(sent).toEqual(['你好呀']);
  });

  it('系统提示与格式都由另一家人设服务给：照它的函数解，本插件不碰', async () => {
    const other: PersonaService = {
      getSystemPrompt: () => '回复前面写上【说】。',
      getPersonaName: () => '别家',
      getReplyReader: () => raw => {
        const said = raw.replace('【说】', '');
        return { content: said, visibleContent: said, archiveContent: raw };
      },
    };
    const { model, sent, say } = await boot(
      () => ({ content: '【说】你好呀' }),
      app =>
        app.plugins.register(
          definePlugin({
            name: '@acme/plugin-other-persona',
            uses: { provide },
            apply: caps => void caps.provide.use(persona, other, { priority: 50 }),
          }),
        ),
    );
    await say();
    expect(model.requests).toHaveLength(1);
    expect(sent).toEqual(['你好呀']);
  });

  it('解开了是空的一句：这一轮静默，不重写', async () => {
    const { model, sent, rejected, say } = await boot(() => ({ content: '{"mood":"平静","message":""}' }));
    await say();
    expect([model.requests.length, rejected, sent]).toEqual([1, [], []]);
  });

  it('解不开的照它给的反馈重写', async () => {
    let first = true;
    const { model, sent, rejected, say } = await boot(() => {
      const content = first ? '忘了写成 JSON' : ENVELOPE;
      first = false;
      return { content };
    });
    await say();
    expect(rejected).toHaveLength(1);
    expect(JSON.stringify(model.requests[1].messages)).toContain('没有按照规定的 JSON 输出格式返回');
    expect(sent).toEqual(['你好呀']);
  });

  it('钩子的中间件在解开之前改过的正文，照改过的解', async () => {
    const { host, sent, say } = await boot(() => ({ content: `说明：${ENVELOPE}` }));
    host.hooks.use.middleware('agent:reply:before', async (data, next) => {
      data.content = data.content.replace('说明：', '').replace('你好呀', '早');
      await next();
    });
    await say();
    expect(sent).toEqual(['早']);
  });

  it('解开时按这一轮的会话记下状态，下一轮的提示里带上', async () => {
    const { model, say } = await boot(() => ({ content: ENVELOPE }), undefined, { statePersistence: true });
    await say();
    await say();
    const [first, second] = model.requests.map(({ messages }) => JSON.stringify(messages));
    expect(first).not.toContain('mood: 平静');
    expect(second).toContain('mood: 平静');
  });

  it('组系统提示时人设插件正在重载，回复到时回来了：系统提示里没有格式，纯文本回复照发', async () => {
    const { model, sent, say } = await boot(() => ({ content: '你好呀' }));
    const gate = model.hold(1);
    const reloaded = app.plugins.reload(personaPlugin.name);
    const turn = say();
    await gate.entered;
    await reloaded;
    gate.release();
    await turn;
    expect(systemOf(model.requests[0])).not.toContain('"message"');
    expect(model.requests).toHaveLength(1);
    expect(sent).toEqual(['你好呀']);
  });

  it.each([
    ['重载过', async () => void (await app.plugins.reload(personaPlugin.name))],
    ['正在重载', async () => void app.plugins.reload(personaPlugin.name)],
    ['停用了', async () => void (await app.plugins.disable(personaPlugin.name))],
  ])('生成途中人设插件%s：回复仍按系统提示里写的格式解开，不重写', async (_label, change) => {
    const { model, sent, rejected, say } = await boot(() => ({ content: ENVELOPE }));
    const gate = model.hold(1);
    const turn = say();
    await gate.entered;
    await change();
    gate.release();
    await turn;
    expect(systemOf(model.requests[0])).toContain('"message"');
    expect([model.requests.length, rejected, sent]).toEqual([1, [], ['你好呀']]);
  });

  it('别的会话写进来的一轮：系统提示写了格式，照样解开', async () => {
    const { host, model, sent } = await boot(() => ({ content: ENVELOPE }));
    await host.agent.use.handleMessage({
      content: '帮我转告一声',
      sessionId: 'test:s',
      platform: 'test',
      source: 'subagent',
      triggerType: 'proactive',
    });
    expect(systemOf(model.requests[0])).toContain('"message"');
    expect([model.requests.length, sent]).toEqual([1, ['你好呀']]);
  });

  it('她在一轮里派出子会话时人设插件停用着、子会话回复时又启用了：子会话的纯文本回复照交，不按父会话的格式要求重写', async () => {
    const isChild = (request: ChatModelRequest) =>
      request.messages.some(message => String(message.content).includes('去查一下'));
    const { host, model, sent, say } = await boot(request => ({ content: isChild(request) ? '查好了' : ENVELOPE }));
    const gate = model.hold(1);
    let sentOut = false;
    // 父会话头一次调模型之前派出去，相当于在她的工具里派
    host.hooks.use.middleware('agent:llm:before', async (data, next) => {
      if (data.sessionId === 'test:s' && !sentOut) {
        sentOut = true;
        const child = await host.sessionManager.use.createChildSession('test:s');
        await app.plugins.disable(personaPlugin.name);
        const work = host.agent.use.handleMessage({
          content: '去查一下',
          sessionId: child.id,
          platform: 'test',
          source: 'subagent',
          triggerType: 'proactive',
        });
        await gate.entered;
        await app.plugins.enable(personaPlugin.name);
        gate.release();
        await work;
      }
      await next();
    });
    await say();
    expect(model.requests.filter(isChild)).toHaveLength(1);
    expect(sent).toContain('查好了');
  });
});
