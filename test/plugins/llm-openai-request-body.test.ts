import { afterEach, describe, expect, it } from 'vitest';
import { type ChatModelRequest, llm } from '../../packages/api-llm/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import openaiPlugin from '../../packages/plugin-llm-openai/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// plugin-llm-openai 的请求体编码：用桩 fetch 捕获请求体，锚定输出上限字段与温度。插件不按模型名认推理模型：
// 输出上限写进哪个字段由实例的 maxTokensParam 定，温度只在实例填了时发（端点收不收温度交给实例配置）。

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** 桩 fetch：/models 只暴露指定的一个模型；记录每次请求体；流式返回最小 SSE */
function stubFetch(modelId: string, bodies: Record<string, unknown>[]): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/models')) {
      return new Response(JSON.stringify({ data: [{ id: modelId }] }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) {
      const frames = ['data: {"choices":[{"delta":{"content":"hi"}}]}', 'data: [DONE]'].join('\n\n');
      return new Response(frames, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { role: 'assistant', content: '好的' }, finish_reason: 'stop' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
}

/** 按实例配置装上插件，chat 与 chatStream 各发一次，交回两次的请求体 */
async function bodiesOf(modelId: string, config: Record<string, unknown>, request: Partial<ChatModelRequest>) {
  const bodies: Record<string, unknown>[] = [];
  stubFetch(modelId, bodies);
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  await registerNetwork(app);
  await app.plugins.register(openaiPlugin, { apiKey: 'test-key', baseUrl: 'https://gw.invalid/v1', ...config });
  const model = app.bind({ services }).services.use.get(llm);
  if (!model?.chatStream) throw new Error('llm entry 未注册');
  const full: ChatModelRequest = { messages: [{ role: 'user', content: '在吗' }], ...request };
  await model.chat(full);
  for await (const _ of model.chatStream(full)) {
    // 消费完整条流
  }
  await app.stop();
  expect(bodies).toHaveLength(2);
  return bodies;
}

describe('输出上限字段取实例配置，不看模型名', () => {
  it('缺省写进 max_tokens，gpt-5 与 o3 也一样（chat 与 stream 两条路径）', async () => {
    for (const modelId of ['gpt-5', 'o3', 'gpt-4o']) {
      for (const body of await bodiesOf(modelId, {}, { maxTokens: 128 })) {
        expect(body.max_tokens, modelId).toBe(128);
        expect('max_completion_tokens' in body, modelId).toBe(false);
      }
    }
  });

  it('选 max_completion_tokens 时写进它，gpt-4o 也一样（chat 与 stream 两条路径）', async () => {
    for (const modelId of ['o3', 'gpt-4o']) {
      for (const body of await bodiesOf(modelId, { maxTokensParam: 'max_completion_tokens' }, { maxTokens: 128 })) {
        expect(body.max_completion_tokens, modelId).toBe(128);
        expect('max_tokens' in body, modelId).toBe(false);
      }
    }
  });
});

describe('流式、工具与思考的写法', () => {
  it('流式带 stream_options.include_usage，非流式不带', async () => {
    const [chat, stream] = await bodiesOf('gpt-4o', {}, {});
    expect(stream).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect('stream' in chat || 'stream_options' in chat).toBe(false);
  });

  it('工具定义沿用工具自己声明的 strict；消息里的思考不交回去', async () => {
    const parameters = { type: 'object' as const, properties: {} };
    const request: Partial<ChatModelRequest> = {
      tools: [
        { type: 'function', function: { name: 'zz_loose', description: 'a', parameters } },
        { type: 'function', function: { name: 'zz_strict', description: 'b', parameters, strict: true } },
      ],
      messages: [
        { role: 'user', content: '几点了' },
        { role: 'assistant', content: '十点', reasoningContent: '要查时间' },
        { role: 'user', content: '好' },
      ],
    };
    for (const body of await bodiesOf('gpt-4o', {}, request)) {
      const tools = body.tools as Array<{ function: { strict?: boolean } }>;
      expect(tools.map(t => t.function.strict)).toEqual([undefined, true]);
      const messages = body.messages as Array<Record<string, unknown>>;
      expect(messages.some(m => 'reasoning_content' in m)).toBe(false);
    }
  });

  it('请求带 toolChoice none 与工具时写 tool_choice: none；不带 toolChoice、或没带工具时不写', async () => {
    const tools: ChatModelRequest['tools'] = [
      {
        type: 'function',
        function: { name: 'zz_a', description: 'a', parameters: { type: 'object', properties: {} } },
      },
    ];
    for (const body of await bodiesOf('gpt-4o', {}, { tools, toolChoice: 'none' })) {
      expect(body.tool_choice).toBe('none');
      expect(body.tools).toHaveLength(1);
    }
    for (const body of await bodiesOf('gpt-4o', {}, { tools })) expect('tool_choice' in body).toBe(false);
    for (const body of await bodiesOf('gpt-4o', {}, { toolChoice: 'none' })) expect('tool_choice' in body).toBe(false);
  });
});

describe('温度：实例不填就不发，填了发请求带的、没带用实例的', () => {
  it('实例不填：请求带了也不发（chat 与 stream 两条路径）', async () => {
    for (const body of await bodiesOf('gpt-4o', {}, { temperature: 0.3 })) {
      expect('temperature' in body).toBe(false);
    }
  });

  it('实例填了：请求带的优先，没带用实例的（chat 与 stream 两条路径）', async () => {
    for (const body of await bodiesOf('gpt-5', { temperature: 0.7 }, { temperature: 0.3 })) {
      expect(body.temperature).toBe(0.3);
    }
    for (const body of await bodiesOf('gpt-5', { temperature: 0.7 }, {})) {
      expect(body.temperature).toBe(0.7);
    }
  });
});
