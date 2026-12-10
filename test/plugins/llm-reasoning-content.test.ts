import { afterEach, describe, expect, it } from 'vitest';
import { type ChatModelRequest, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { App, type PluginDefinition } from '../../packages/core/src/index.js';
import deepseekPlugin from '../../packages/plugin-llm-deepseek/src/index.js';
import ollamaPlugin from '../../packages/plugin-llm-ollama/src/index.js';
import openaiPlugin from '../../packages/plugin-llm-openai/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 三家模型插件交出的思考内容：服务商单独给的思考字段（reasoning_content、reasoning，Ollama 的 thinking）照原样算思考；
// 正文开头的一段 <think>…</think> 也算思考，正文已经开始之后字面写出的 <think> 照原样是正文（比如讲提示词写法时的
// 回答）。这条规则不看这次发没发思考字段，非流式与流式一样，流在没有收尾帧时结束也交出留着的半截。fetch 用替身。
// ════════════════════════════════════════════════════════════

const realFetch = globalThis.fetch;
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  globalThis.fetch = realFetch;
});

/** 非流式与流式各发一遍，交出两次得到的正文与思考（没有时记空串） */
async function both(model: LLMModel, request: Partial<ChatModelRequest> = {}) {
  const full: ChatModelRequest = { messages: [{ role: 'user', content: '在吗' }], ...request };
  const result = await model.chat(full);
  let content = '';
  let reasoning = '';
  for await (const chunk of model.chatStream?.(full) ?? []) {
    content += chunk.contentDelta ?? '';
    reasoning += chunk.reasoningDelta ?? '';
  }
  return [
    { path: 'chat', content: result.content ?? '', reasoning: result.reasoningContent ?? '' },
    { path: 'chatStream', content, reasoning },
  ];
}

const twice = (content: string, reasoning: string) => [
  { path: 'chat', content, reasoning },
  { path: 'chatStream', content, reasoning },
];

async function start(plugin: PluginDefinition, config: Record<string, unknown>): Promise<(id: string) => LLMModel> {
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  await registerNetwork(app);
  apps.push(app);
  await app.plugins.register(plugin, config);
  await pluginsSettled(app);
  const entries = app.bind({ llm }).llm.list();
  return id => {
    const entry = entries.find(e => e.use.id === id);
    if (!entry) throw new Error(`没有登记模型 ${id}`);
    return entry.use;
  };
}

/** OpenAI 风格接口的一次应答：非流式的 message，流式各帧的 delta，流末尾带不带 [DONE]（缺省带） */
interface CompatReply {
  message: Record<string, unknown>;
  deltas: Array<Record<string, unknown>>;
  done?: boolean;
}

/** 桩 fetch（DeepSeek 与 OpenAI 兼容）：模型发现只有 zz-model，对话按 reply 回 */
function stubCompat(reply: CompatReply): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith('/models')) return Response.json({ data: [{ id: 'zz-model' }] });
    const body = JSON.parse(String(init?.body)) as { stream?: boolean };
    if (!body.stream) {
      return Response.json({ choices: [{ message: { role: 'assistant', ...reply.message }, finish_reason: 'stop' }] });
    }
    const frames = reply.deltas.map(delta => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
    if (reply.done !== false) frames.push('data: [DONE]\n\n');
    return new Response(frames.join(''), { headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
}

const COMPAT: Array<[string, PluginDefinition]> = [
  ['DeepSeek', deepseekPlugin],
  ['OpenAI', openaiPlugin],
];

describe('OpenAI 兼容', () => {
  it('非流式与流式都交出中转站给的思考：reasoning_content 与 reasoning 两种字段', async () => {
    for (const field of ['reasoning_content', 'reasoning']) {
      stubCompat({ message: { content: '答', [field]: '想' }, deltas: [{ [field]: '想' }, { content: '答' }] });
      const model = await start(openaiPlugin, { apiKey: 'test-key', baseUrl: 'https://gw.invalid/v1' });
      expect(await both(model('zz-model')), field).toEqual(twice('答', '想'));
    }
  });
});

describe('DeepSeek', () => {
  it('reasoning 字段与正文开头的标签也算思考（字段的在前），拆出的正文照样剥掉漏出的 DSML', async () => {
    const dsml = '<｜DSML｜tool_calls>x</｜DSML｜tool_calls>';
    stubCompat({
      message: { content: `<think>标签</think>答${dsml}`, reasoning: '字段' },
      deltas: [{ reasoning: '字段' }, { content: '<think>标签</thi' }, { content: `nk>答${dsml}` }],
    });
    const model = await start(deepseekPlugin, { apiKey: 'test-key', baseUrl: 'https://gw.invalid' });
    expect(await both(model('zz-model'))).toEqual(twice('答', '字段标签'));
  });
});

describe('DeepSeek 与 OpenAI 兼容：正文里的 <think>', () => {
  for (const [name, plugin] of COMPAT) {
    it(`${name}：开头的一段算思考，正文中间字面写出的照原样`, async () => {
      stubCompat({
        message: { content: '<think>想</think>写法：<think>放推理</think>' },
        deltas: [{ content: '<think>想</think>写法：<thi' }, { content: 'nk>放推理</think>' }],
      });
      const model = await start(plugin, { apiKey: 'test-key', baseUrl: 'https://gw.invalid' });
      expect(await both(model('zz-model'))).toEqual(twice('写法：<think>放推理</think>', '想'));
    });

    it(`${name}：流在没有 [DONE] 时结束，也交出留着的半截（开头的半截标签按正文，思考里的按思考）`, async () => {
      for (const [content, expected] of [
        ['<thi', twice('<thi', '')],
        ['<think>想到一半</th', twice('', '想到一半</th')],
      ] as const) {
        stubCompat({ message: { content }, deltas: [{ content }], done: false });
        const model = await start(plugin, { apiKey: 'test-key', baseUrl: 'https://gw.invalid' });
        expect(await both(model('zz-model')), content).toEqual(expected);
      }
    });
  }
});

/** Ollama 一个模型的应答：原生接口非流式的正文与思考，流式各帧，流末尾带不带 done 帧（缺省带）；兼容接口的 message */
interface OllamaReply {
  content: string;
  thinking?: string;
  frames: Array<{ content: string; thinking?: string }>;
  done?: boolean;
  compat?: Record<string, unknown>;
}

/** 桩 fetch（Ollama）：models 是模型 id → Ollama 报告的能力与它的应答。模型发现、能力探测、原生对话与兼容接口都按它回 */
function stubOllama(models: Record<string, { capabilities: string[]; reply: OllamaReply }>): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/api/tags') return Response.json({ models: Object.keys(models).map(name => ({ name })) });
    const body = JSON.parse(String(init?.body)) as { model: string; stream?: boolean };
    const { capabilities, reply } = models[body.model];
    if (pathname === '/api/show') return Response.json({ capabilities });
    if (pathname === '/v1/chat/completions') {
      return Response.json({ choices: [{ message: reply.compat, finish_reason: 'stop' }] });
    }
    if (!body.stream) {
      return Response.json({
        message: { role: 'assistant', content: reply.content, thinking: reply.thinking },
        done: true,
      });
    }
    const frames: unknown[] = reply.frames.map(f => ({ message: { role: 'assistant', ...f }, done: false }));
    if (reply.done !== false) frames.push({ message: { role: 'assistant', content: '' }, done: true });
    return new Response(frames.map(f => `${JSON.stringify(f)}\n`).join(''));
  }) as typeof fetch;
}

const LITERAL = '标签写法：<think>放推理</think>，然后写答案';

describe('Ollama', () => {
  it('发了 think 的模型，正文开头的标签也拆（原生思考在前）；正文中间字面写出的照原样，没发 think 的模型同一条规则', async () => {
    const leading: OllamaReply = {
      content: '<think>x</think>答',
      thinking: '原生',
      frames: [{ content: '', thinking: '原生' }, { content: '<think>x</thi' }, { content: 'nk>答' }],
    };
    const literal: OllamaReply = {
      content: LITERAL,
      frames: [{ content: '标签写法：<think>放推理' }, { content: '</think>，然后写答案' }],
    };
    stubOllama({
      'zz-think:1': { capabilities: ['completion', 'thinking'], reply: leading },
      'zz-think:2': { capabilities: ['completion', 'thinking'], reply: literal },
      'zz-plain:1': { capabilities: ['completion'], reply: literal },
    });
    const model = await start(ollamaPlugin, { baseUrl: 'http://127.0.0.1:11434' });
    for (const request of [{}, { think: 'off' }]) {
      expect(await both(model('zz-think:1'), request), JSON.stringify(request)).toEqual(twice('答', '原生x'));
      expect(await both(model('zz-think:2'), request), JSON.stringify(request)).toEqual(twice(LITERAL, ''));
    }
    expect(await both(model('zz-plain:1'))).toEqual(twice(LITERAL, ''));
  });

  it('流在没有 done 帧时结束，也交出留着的半截', async () => {
    stubOllama({
      'zz-think:1': {
        capabilities: ['completion', 'thinking'],
        reply: { content: '<think>想到一半</th', frames: [{ content: '<think>想到一半</th' }], done: false },
      },
    });
    const model = await start(ollamaPlugin, { baseUrl: 'http://127.0.0.1:11434' });
    expect(await both(model('zz-think:1'))).toEqual(twice('', '想到一半</th'));
  });

  it('带音频走兼容接口：读 reasoning_content 与 reasoning 字段，正文开头的标签也拆，不看发没发 think', async () => {
    const audio = { messages: [{ role: 'user' as const, content: '听听', audios: ['data:audio/wav;base64,AAAA'] }] };
    for (const field of ['reasoning_content', 'reasoning']) {
      const reply = { content: '', frames: [], compat: { content: '<think>x</think>听到了', [field]: '字段' } };
      stubOllama({
        'zz-ear:1': { capabilities: ['completion', 'audio'], reply },
        'zz-ear-think:1': { capabilities: ['completion', 'audio', 'thinking'], reply },
      });
      const model = await start(ollamaPlugin, { baseUrl: 'http://127.0.0.1:11434' });
      expect(await both(model('zz-ear:1'), audio), field).toEqual(twice('听到了', '字段x'));
      expect(await both(model('zz-ear-think:1'), audio), field).toEqual(twice('听到了', '字段x'));
    }
  });
});
