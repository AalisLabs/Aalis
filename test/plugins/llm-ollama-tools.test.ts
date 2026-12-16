import { describe, expect, it } from 'vitest';
import type { ToolDefinition } from '../../packages/api-tools/src/index.js';
import ollamaPlugin from '../../packages/plugin-llm-ollama/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { providerFixture } from '../fixtures/llm-provider.js';

// ════════════════════════════════════════════════════════════
// 模型会不会用工具按端点报告的能力定，对话代理据此给不给工具：报告里没有工具的，能力里没有 tool_calling，登记时记一条 info 写明
// 模型名与怎么强制给；报告了工具的、端点没报告能力（老版本的端点不报）的、单模型能力覆盖里写了 tool_calling 的都有。请求里的工具
// 定义照发，toolChoice 这个接口没有、不写：桩 fetch 截下对话请求体，对话与流式两条路径各发一遍。
// ════════════════════════════════════════════════════════════

type Body = Record<string, unknown>;

const { start: startProvider, sendBoth } = providerFixture();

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
  const { model } = await startProvider(
    ollamaPlugin,
    { modelCapabilities: 'zz-forced:1: chat,tool_calling' },
    new DefaultLogger('app', 'info', logHub),
  );
  const canCallTools = (id: string) => model(id).capabilities.includes('tool_calling');
  return { canCallTools, model, infos, sent };
}

describe('plugin-llm-ollama: 模型会不会用工具', () => {
  it('报告的能力里没有工具：能力没有 tool_calling，登记时记一条 info 写明模型名与怎么强制给', async () => {
    const { canCallTools, infos } = await start();
    expect(canCallTools('zz-plain:1')).toBe(false);
    const notes = infos.filter(line => line.includes('tool_calling'));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('zz-plain:1');
    expect(notes[0]).toContain('单模型能力覆盖');
  });

  it('报告了工具、端点不报告能力、单模型能力覆盖里写了 tool_calling：能力有 tool_calling', async () => {
    const { canCallTools } = await start();
    for (const id of ['zz-tools:1', 'zz-old:1', 'zz-forced:1']) expect(canCallTools(id), id).toBe(true);
  });

  it('请求带 toolChoice none：接口没有这个选项，不写，工具定义照带', async () => {
    const { model, sent } = await start();
    await sendBoth(model('zz-tools:1'), { tools: [TOOL], toolChoice: 'none' });
    expect(sent.map(body => 'tools' in body)).toEqual([true, true]);
    for (const body of sent) expect('tool_choice' in body).toBe(false);
  });
});
