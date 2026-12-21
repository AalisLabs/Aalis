import { provide } from '@aalis/core';
import { describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type SessionManagerService, sessionManager } from '../../packages/api-session-manager/src/index.js';
import i18nPlugin from '../../packages/plugin-i18n/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { LogHub } from '../../packages/schema-log/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { deferred } from '../helpers/deferred.js';

// 自动标题只给带创建来源的根会话（WebUI 新建的、终端建的）生成，按会话字段判，不按入口平台：
// IM 房间、按 id 建档的会话与子会话不生成，owner 从 WebUI 往房间插话也不拿来给房间起名。第一轮开始时按这一轮的第一条输入
// 生成：指令在网关的指令相位就处理掉了、不开轮，不拿来起标题。

type Chat = (req: {
  messages: { role: string; content: string }[];
  think?: string;
  signal?: AbortSignal;
}) => Promise<{ content: string }>;

/** 替身模型的思考档位：后台调用档位故意不是最浅的一档 */
const THINKING = {
  levels: [
    { id: 'off', label: '关' },
    { id: 'low', label: '低' },
    { id: 'high', label: '高' },
  ],
  default: 'high',
  background: 'low',
};

/** language 给出时装上 i18n，全局层的语言（它的插件配置）设成它；hub 给出时日志按 warn 级写进它 */
async function setup(chat: Chat = async () => ({ content: '装修预算' }), language?: string[], hub?: LogHub) {
  const { app } = hostedApp(
    {
      ...(language ? { plugins: { [i18nPlugin.name]: { language } } } : {}),
      ...(hub ? { logLevel: 'warn' } : {}),
    },
    hub ? { logHub: hub } : {},
  );
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, sessionManager });
  const stored = fakeMemory();
  host.provide.use(memory, stored as never);
  const llmCalls = { chats: 0 };
  host.provide.use(llm, {
    id: 'mock',
    capabilities: ['chat', 'thinking'],
    thinking: THINKING,
    chat: (req: Parameters<Chat>[0]) => {
      llmCalls.chats++;
      return chat(req);
    },
  } as never);
  await app.plugins.register(sessionManagerPlugin, {});
  if (language) await app.plugins.register(i18nPlugin);
  // required 依赖缺席时插件停在 pending 且不报错——核激活状态，别让「根本没有运行」冒充绿
  const state = app.plugins.getPlugin(sessionManagerPlugin.name)?.state;
  if (state !== 'active') throw new Error(`session-manager 未激活（state=${state}）`);
  const sm = host.sessionManager.use;
  let turns = 0;
  /** 一条交给她的话：入站，再以它开一轮（指令在网关的指令相位就处理掉了，只有入站、不开轮） */
  const say = async (sessionId: string, content: string, platform = 'webui') => {
    const message = { content, sessionId, platform };
    await host.events.use.emit('inbound:message', message);
    await host.hooks.use.run('agent:turn:before', { turnId: `t${++turns}`, sessionId, inputs: [{ message }] });
  };
  return { app, host, sm, llmCalls, say, stored };
}

/** 标题生成是脱离事件链的异步任务，轮询等它落地（失败路径下会等满超时） */
async function waitTitle(sm: SessionManagerService, id: string): Promise<string | undefined> {
  for (let i = 0; i < 100; i++) {
    const t = sm.getSession(id)?.title;
    if (t) return t;
    await new Promise(r => setTimeout(r, 5));
  }
  return sm.getSession(id)?.title;
}

describe('自动标题按创建来源', () => {
  it('首条输入只有空白时取历史，她的结构化回复取可见正文；历史也为空就不请求模型', async () => {
    const prompts: string[] = [];
    const { app, sm, say, stored, llmCalls } = await setup(async req => {
      prompts.push(req.messages.at(-1)?.content ?? '');
      return { content: '装修预算' };
    });
    const first = await sm.createSession({}, { createdFrom: 'webui' });
    await say(first.id, ' ');
    expect(llmCalls.chats).toBe(0);
    stored.getHistory = async () => [
      { role: 'user', content: '<历史>', timestamp: 1 },
      {
        role: 'assistant',
        content: '{"reply":"<她说的话>"}',
        timestamp: 2,
        metadata: { visibleContent: '<她说的话>' },
      },
    ];
    const second = await sm.createSession({}, { createdFrom: 'webui' });
    await say(second.id, '');
    await app.stop();
    expect(llmCalls.chats).toBe(1);
    expect(prompts[0]).toMatch(/user: <历史>\nassistant: <她说的话>$/);
    expect(stored.meta.get(first.id)?.title).toBeUndefined();
    expect(stored.meta.get(second.id)?.title).toBe('装修预算');
  });

  it('在 WebUI 或别的审批面新建的会话：首条消息后有标题', async () => {
    const { app, sm, say } = await setup();
    const webui = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    const other = await sm.createSession({ name: '<新会话>' }, { createdFrom: '<别的审批面>' });

    await say(webui.id, '帮我算下装修预算');
    await say(other.id, '帮我算下装修预算');
    const titles = [await waitTitle(sm, webui.id), await waitTitle(sm, other.id)];
    await app.stop();

    expect(titles).toEqual(['装修预算', '装修预算']);
  });

  it('IM 房间、按 id 建档的会话与子会话不生成标题，owner 从 WebUI 往房间插话也一样', async () => {
    const { app, sm, llmCalls, say } = await setup();
    const group = 'onebot:10000:group:20001';
    const owner = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    await sm.updateSessionTitle(owner.id, '<已有标题>');
    const child = await sm.createChildSession(owner.id, { name: '<子任务>' });
    await sm.ensureSession('<按 id 建档>', {});
    const emit = (sessionId: string, platform: string) => say(sessionId, '帮我算下装修预算', platform);

    await emit(group, 'onebot');
    await emit(group, 'webui');
    await emit(child.id, 'webui');
    await emit('<按 id 建档>', 'webui');
    await new Promise(r => setTimeout(r, 30));
    const titles = [group, child.id, '<按 id 建档>'].map(id => sm.getSession(id)?.title);
    await app.stop();

    expect(titles).toEqual([undefined, undefined, undefined]);
    expect(llmCalls.chats, '不该为起标题消耗一次 LLM 调用').toBe(0);
  });

  it('新会话的第一条是指令（不开轮）：不拿它起标题、不调模型，等第一条交给她的话', async () => {
    const prompts: string[] = [];
    const { app, host, sm, llmCalls, say } = await setup(async req => {
      prompts.push(req.messages.at(-1)?.content ?? '');
      return { content: '装修预算' };
    });
    const session = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    await host.events.use.emit('inbound:message', {
      content: '/mode readonly',
      sessionId: session.id,
      platform: 'webui',
    });
    await new Promise(r => setTimeout(r, 30));
    const afterCommand = { title: sm.getSession(session.id)?.title, chats: llmCalls.chats };
    await say(session.id, '帮我算下装修预算');
    const title = await waitTitle(sm, session.id);
    await app.stop();

    expect(afterCommand).toEqual({ title: undefined, chats: 0 });
    expect(title).toBe('装修预算');
    expect(prompts).toEqual([expect.stringContaining('帮我算下装修预算')]);
  });

  it('开轮时没有输入：照常放行这一轮，不起标题、不调模型，等有输入的一轮', async () => {
    const { app, host, sm, llmCalls, say } = await setup();
    const session = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    let ran = false;
    await host.hooks.use.run('agent:turn:before', { turnId: 't0', sessionId: session.id, inputs: [] }, async () => {
      ran = true;
    });
    const afterEmpty = { ran, title: sm.getSession(session.id)?.title, chats: llmCalls.chats };
    await say(session.id, '帮我算下装修预算');
    const title = await waitTitle(sm, session.id);
    await app.stop();

    expect(afterEmpty).toEqual({ ran: true, title: undefined, chats: 0 });
    expect(title).toBe('装修预算');
  });

  it('第一轮带几条输入：按其中的第一条起标题', async () => {
    const prompts: string[] = [];
    const { app, host, sm } = await setup(async req => {
      prompts.push(req.messages.at(-1)?.content ?? '');
      return { content: '装修预算' };
    });
    const session = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    const inputs = ['帮我算下装修预算', '顺便看看厨房'].map(content => ({
      message: { content, sessionId: session.id, platform: 'webui' },
    }));
    await host.hooks.use.run('agent:turn:before', { turnId: 't1', sessionId: session.id, inputs });
    await waitTitle(sm, session.id);
    await app.stop();

    expect(prompts).toEqual([expect.stringContaining('帮我算下装修预算')]);
    expect(prompts[0]).not.toContain('顺便看看厨房');
  });

  it('已有标题的会话不重复生成', async () => {
    const { app, sm, llmCalls, say } = await setup();
    const { id } = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    await sm.updateSessionTitle(id, '旧标题');

    await say(id, '换个话题');
    await new Promise(r => setTimeout(r, 30));
    const title = sm.getSession(id)?.title;
    await app.stop();

    expect(title).toBe('旧标题');
    // 标题没变还可能是「生成了但写不回」；真正的契约是**根本没调 LLM**（有成本），破闸即红
    expect(llmCalls.chats, '已有标题不该再发一次 LLM chat').toBe(0);
  });
});

describe('标题生成的思考档位', () => {
  it('起标题的请求带模型的后台调用档位', async () => {
    const thinks: Array<string | undefined> = [];
    const { app, sm, say } = await setup(async req => {
      thinks.push(req.think);
      return { content: '装修预算' };
    });
    const session = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    await say(session.id, '帮我算下装修预算');
    await waitTitle(sm, session.id);
    await app.stop();

    expect(thinks).toEqual(['low']);
  });
});

describe('标题的语言与截断', () => {
  async function titleOf(chat: Chat, content: string) {
    const { app, sm, say } = await setup(chat);
    const session = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    await say(session.id, content);
    const title = await waitTitle(sm, session.id);
    await app.stop();
    return title;
  }

  it('标题的语言取自全局层的语言列表：提示词里写 English（en），不写死中文、不让模型跟对话的语言', async () => {
    const systems: string[] = [];
    const { app, sm, say } = await setup(
      async req => {
        systems.push(req.messages.find(m => m.role === 'system')?.content ?? '');
        return { content: 'Kitchen budget' };
      },
      ['en', 'zh-CN'],
    );
    const session = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    await say(session.id, '帮我算下厨房装修预算');
    const title = await waitTitle(sm, session.id);
    await app.stop();

    expect(title).toBe('Kitchen budget');
    expect(systems[0]).toContain('生成一个简短的标题，用 English（en）。');
    expect(systems[0]).not.toContain('中文标题');
    expect(systems[0]).not.toContain('对话片段所用的语言');
  });

  it('模型给的标题与兜底标题截断时不切坏 emoji', async () => {
    const fromModel = await titleOf(async () => ({ content: `${'y'.repeat(49)}😀` }), '随便聊聊');
    const fallback = await titleOf(async () => ({ content: '' }), `${'x'.repeat(19)}😀尾巴`);

    expect(fromModel).toBe('y'.repeat(49));
    expect(fallback).toBe('x'.repeat(19));
  });
});

describe('标题生成随停用中止', () => {
  it('模型调用途中停用：交给它的中止信号随之断开，不告警、不拿用户消息兜底写标题', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const hub = new LogHub();
    const warns: string[] = [];
    hub.onEntry(entry => {
      if (entry.level === 'warn') warns.push(entry.message);
    });
    const { app, host, sm, say } = await setup(
      req =>
        new Promise((_, reject) => {
          signals.push(req.signal);
          req.signal?.addEventListener('abort', () => reject(req.signal?.reason), { once: true });
        }),
      undefined,
      hub,
    );
    const titled: string[] = [];
    host.events.use.on('session:updated', session => {
      if (session.title) titled.push(session.title);
    });
    const session = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    await say(session.id, '帮我算下装修预算');
    await expect.poll(() => signals.length).toBe(1);
    await app.plugins.disable(sessionManagerPlugin.name);
    expect(signals[0]?.aborted).toBe(true);
    await new Promise(r => setTimeout(r, 30));
    await app.stop();
    expect(titled).toEqual([]);
    expect(warns.filter(message => message.includes('标题'))).toEqual([]);
  });
});

describe('同一会话同时只生成一份标题', () => {
  it('第一份还在等模型时又开了一轮：不另生成，模型只调一次', async () => {
    const reply = deferred<{ content: string }>();
    const { app, sm, llmCalls, say } = await setup(() => reply.promise);
    const session = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    await say(session.id, '帮我算下装修预算');
    await say(session.id, '再算一下厨房');
    reply.resolve({ content: '装修预算' });
    const title = await waitTitle(sm, session.id);
    await app.stop();

    expect(title).toBe('装修预算');
    expect(llmCalls.chats).toBe(1);
  });
});

describe('标题生成期间标题被别处定下', () => {
  /** 第一轮发出、模型被叫到之后改名，再让模型交回 settle 给的结果；交回改名之后发出的 session:updated 与落盘的标题 */
  async function renameWhileTitling(settle: (reply: ReturnType<typeof deferred<{ content: string }>>) => void) {
    const reply = deferred<{ content: string }>();
    const { app, host, sm, llmCalls, say, stored } = await setup(() => reply.promise);
    const session = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    await say(session.id, '帮我算下装修预算');
    await expect.poll(() => llmCalls.chats).toBe(1);
    await sm.updateSessionTitle(session.id, '<owner 起的标题>');
    const updated: Array<string | undefined> = [];
    host.events.use.on('session:updated', info => void updated.push(info.title));
    settle(reply);
    // 停机时清理先等在途的标题生成落定，再整批落盘
    await app.stop();
    return { title: stored.meta.get(session.id)?.title, updated };
  }

  it('模型交回之前 owner 改了名：留下 owner 起的，生成的丢掉、不发 session:updated', async () => {
    expect(await renameWhileTitling(reply => reply.resolve({ content: '装修预算' }))).toEqual({
      title: '<owner 起的标题>',
      updated: [],
    });
  });

  it('模型出错、本该拿用户消息兜底时 owner 已改了名：同样不盖', async () => {
    expect(await renameWhileTitling(reply => reply.reject(new Error('模型不可用')))).toEqual({
      title: '<owner 起的标题>',
      updated: [],
    });
  });

  it('模型出错、期间没人改名：照旧拿用户消息兜底写上', async () => {
    const { app, sm, say } = await setup(async () => {
      throw new Error('模型不可用');
    });
    const session = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    await say(session.id, '帮我算下装修预算');
    const title = await waitTitle(sm, session.id);
    await app.stop();

    expect(title).toBe('帮我算下装修预算');
  });
});

describe('标题生成期间会话被删', () => {
  it('模型返回时会话已不在表里：不给它写标题，也不为它发 session:updated', async () => {
    const reply = deferred<{ content: string }>();
    const { app, host, sm, llmCalls, say } = await setup(() => reply.promise);
    const session = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
    await say(session.id, '帮我算下装修预算');
    await expect.poll(() => llmCalls.chats).toBe(1);
    await sm.deleteSession(session.id);
    const updated: string[] = [];
    host.events.use.on('session:updated', info => void updated.push(info.id));
    reply.resolve({ content: '装修预算' });
    // 停机时清理先等在途的标题生成落定
    await app.stop();
    expect(updated).toEqual([]);
  });
});
