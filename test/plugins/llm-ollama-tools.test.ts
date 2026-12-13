import { afterEach, describe, expect, it } from 'vitest';
import { type ChatModelRequest, llm } from '../../packages/api-llm/src/index.js';
import type { ToolDefinition } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import ollamaPlugin from '../../packages/plugin-llm-ollama/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 端点报告了模型的能力、里面没有工具，并且解析出的能力里也没有 tool_calling 时，发给这个模型的请求不带工具定义（真的端点对带工具
// 的请求回 400），登记时记一条 info 写明模型名与怎么强制带上。端点没报告能力（老版本的端点不报）、报告了工具、单模型能力覆盖里写了
// tool_calling 的照旧带。桩 fetch 截下对话请求体，对话与流式两条路径各发一遍。
// ════════════════════════════════════════════════════════════

type Body = Record<string, unknown>;

const realFetch = globalThis.fetch;
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  globalThis.fetch = realFetch;
});

/** 模型 id → 端点 /api/show 报告的能力；null 是不报告能力的老版本端点 */
const MODELS: Record<string, string[] | null> = {
  'zz-plain:1': ['completion'],
  'zz-tools:1': ['completion', 'tools'],
  'zz-old:1': null,
  'zz-forced:1': ['completion'],
};

const TOOL: ToolDefinition = {
  type: 'function',
  function: { name: 'zz_lookup', description: '查一下', parameters: { type: 'object', properties: {} } },
};

async function start() {
  const sent: Body[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/api/tags') return Response.json({ models: Object.keys(MODELS).map(name => ({ name })) });
    const body = JSON.parse(String(init?.body)) as Body;
    if (pathname === '/api/show') {
      const capabilities = MODELS[String(body.model)];
      return Response.json(capabilities ? { capabilities } : {});
    }
    if (pathname !== '/api/chat') throw new Error(`意外的请求 ${pathname}`);
    sent.push(body);
    const done = { message: { role: 'assistant', content: '好的' }, done: true };
    return body.stream ? new Response(`${JSON.stringify(done)}\n`) : Response.json(done);
  }) as typeof fetch;
  const infos: string[] = [];
  const logHub = new LogHub();
  logHub.onEntry(entry => void (entry.level === 'info' && infos.push(entry.message)));
  const app = new App({ logger: new DefaultLogger('app', 'info', logHub) });
  provideEvents(app);
  await registerNetwork(app);
  apps.push(app);
  await app.plugins.register(ollamaPlugin, { modelCapabilities: 'zz-forced:1: chat,tool_calling' });
  await pluginsSettled(app);
  const entries = app.bind({ llm }).llm.list();
  /** 带一个工具（另带 extra），对话与流式各发一遍，交出两次的请求体里有没有 tools */
  const sendsTools = async (id: string, extra: Partial<ChatModelRequest> = {}) => {
    const model = entries.find(e => e.use.id === id)?.use;
    if (!model) throw new Error(`没有登记模型 ${id}`);
    const request: ChatModelRequest = { messages: [{ role: 'user', content: '在吗' }], tools: [TOOL], ...extra };
    const from = sent.length;
    await model.chat(request);
    for await (const _ of model.chatStream?.(request) ?? []) {
      // 消费完整条流
    }
    return sent.slice(from).map(body => 'tools' in body);
  };
  return { sendsTools, infos, sent };
}

describe('plugin-llm-ollama: 端点报告不会用工具的模型不发工具定义', () => {
  it('报告的能力里没有工具：不带 tools，登记时记一条 info 写明模型名与怎么强制带上', async () => {
    const { sendsTools, infos } = await start();
    expect(await sendsTools('zz-plain:1')).toEqual([false, false]);
    const notes = infos.filter(line => line.includes('tool_calling'));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('zz-plain:1');
    expect(notes[0]).toContain('单模型能力覆盖');
  });

  it('报告了工具、端点不报告能力、单模型能力覆盖里写了 tool_calling：照旧带 tools', async () => {
    const { sendsTools } = await start();
    expect(await sendsTools('zz-tools:1')).toEqual([true, true]);
    expect(await sendsTools('zz-old:1')).toEqual([true, true]);
    expect(await sendsTools('zz-forced:1')).toEqual([true, true]);
  });

  it('请求带 toolChoice none：接口没有这个选项，不写，工具定义照带', async () => {
    const { sendsTools, sent } = await start();
    const from = sent.length;
    expect(await sendsTools('zz-tools:1', { toolChoice: 'none' })).toEqual([true, true]);
    for (const body of sent.slice(from)) expect('tool_choice' in body).toBe(false);
  });
});
