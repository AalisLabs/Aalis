import { afterEach, describe, expect, it } from 'vitest';
import { type ChatModelRequest, llm } from '../../packages/api-llm/src/index.js';
import type { ToolDefinition } from '../../packages/api-tools/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import deepseekPlugin from '../../packages/plugin-llm-deepseek/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// plugin-llm-deepseek 的请求体里 DeepSeek 自己的字段：用桩 fetch 截下 chat 与 chatStream 各一次的请求体。强制 JSON 输出只对
// 不带工具的请求生效（json_object 与工具调用互斥）；strictToolCalls 开着时工具定义一律 strict，关着时沿用工具自己声明的；
// 消息里的思考写成 reasoning_content 交回去（工具调用循环里要带）；历史之后的 system 消息原样按 system 发、位置不变；流式不发
// stream_options；模型发现与对话请求带同一组请求头。

const realFetch = globalThis.fetch;
/** 桩 fetch 收到的每次请求（含模型发现）的网址与请求头 */
const seen: Array<{ url: string; headers: Headers }> = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  seen.length = 0;
});

type Body = Record<string, unknown> & {
  messages: Array<Record<string, unknown>>;
  tools?: Array<{ function: { name: string; strict?: boolean } }>;
};

function stubFetch(bodies: Body[]): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) });
    if (String(input).endsWith('/models')) return Response.json({ data: [{ id: 'deepseek-chat' }] });
    const body = JSON.parse(String(init?.body)) as Body;
    bodies.push(body);
    if (body.stream) {
      return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return Response.json({ choices: [{ message: { role: 'assistant', content: '好的' }, finish_reason: 'stop' }] });
  }) as typeof fetch;
}

/** 按实例配置装上插件，chat 与 chatStream 各发一次，交回两次的请求体 */
async function bodiesOf(config: Record<string, unknown>, request: Partial<ChatModelRequest> = {}): Promise<Body[]> {
  const bodies: Body[] = [];
  stubFetch(bodies);
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  await registerNetwork(app);
  await app.plugins.register(deepseekPlugin, { apiKey: 'test-key', baseUrl: 'https://gw.invalid', ...config });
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

const tool = (name: string, strict?: boolean): ToolDefinition => ({
  type: 'function',
  function: { name, description: name, parameters: { type: 'object', properties: {} }, ...(strict ? { strict } : {}) },
});

describe('强制 JSON 输出', () => {
  it('开着、不带工具：带 response_format json_object（chat 与 stream 两条路径）', async () => {
    for (const body of await bodiesOf({ forceJsonOutput: true })) {
      expect(body.response_format).toEqual({ type: 'json_object' });
    }
  });

  it('开着、带工具：不带 response_format', async () => {
    for (const body of await bodiesOf({ forceJsonOutput: true }, { tools: [tool('zz_a')] })) {
      expect('response_format' in body).toBe(false);
      expect(body.tools?.map(t => t.function.name)).toEqual(['zz_a']);
    }
  });

  it('关着：不带 response_format', async () => {
    for (const body of await bodiesOf({})) expect('response_format' in body).toBe(false);
  });
});

describe('strictToolCalls', () => {
  const tools = [tool('zz_loose'), tool('zz_strict', true)];

  it('开着：每个工具定义都带 strict: true', async () => {
    for (const body of await bodiesOf({ strictToolCalls: true }, { tools })) {
      expect(body.tools?.map(t => t.function.strict)).toEqual([true, true]);
    }
  });

  it('关着：沿用工具自己声明的 strict', async () => {
    for (const body of await bodiesOf({}, { tools })) {
      expect(body.tools?.map(t => t.function.strict)).toEqual([undefined, true]);
    }
  });
});

it('请求带 toolChoice none 与工具时写 tool_choice: none；不带 toolChoice、或没带工具时不写', async () => {
  for (const body of await bodiesOf({}, { tools: [tool('zz_a')], toolChoice: 'none' })) {
    expect(body.tool_choice).toBe('none');
    expect(body.tools?.map(t => t.function.name)).toEqual(['zz_a']);
  }
  for (const body of await bodiesOf({}, { tools: [tool('zz_a')] })) expect('tool_choice' in body).toBe(false);
  for (const body of await bodiesOf({}, { toolChoice: 'none' })) expect('tool_choice' in body).toBe(false);
});

it('消息里的思考写成 reasoning_content 交回去', async () => {
  const messages: ChatModelRequest['messages'] = [
    { role: 'user', content: '几点了' },
    {
      role: 'assistant',
      content: null,
      reasoningContent: '要查时间',
      toolCalls: [{ id: 'c1', type: 'function', function: { name: 'zz_time', arguments: '{}' } }],
    },
    { role: 'tool', content: '10:00', toolCallId: 'c1' },
  ];
  for (const body of await bodiesOf({}, { messages })) {
    expect(body.messages[1]).toMatchObject({ role: 'assistant', reasoning_content: '要查时间' });
    expect('reasoning_content' in body.messages[0]).toBe(false);
  }
});

it('历史之后的 system 消息原样按 system 发，位置不变：不改写成 user，也不加标记', async () => {
  const messages: ChatModelRequest['messages'] = [
    { role: 'system', content: '人设' },
    { role: 'user', content: '(12/10 10:00) [甲(10001)]: 早' },
    { role: 'assistant', content: '早' },
    { role: 'system', content: '当前状态：平静' },
    { role: 'user', content: '(12/10 10:01) [甲(10001)]: 在吗' },
  ];
  for (const body of await bodiesOf({}, { messages })) {
    expect(body.messages.map(m => [m.role, m.content])).toEqual(messages.map(m => [m.role, m.content]));
  }
});

it('流式不发 stream_options', async () => {
  const [chat, stream] = await bodiesOf({});
  expect(stream.stream).toBe(true);
  expect('stream' in chat).toBe(false);
  for (const body of [chat, stream]) expect('stream_options' in body).toBe(false);
});

it('模型发现与对话请求带同一组请求头：Content-Type 与 Authorization', async () => {
  await bodiesOf({});
  expect(seen.map(r => [r.url, r.headers.get('content-type'), r.headers.get('authorization')])).toEqual([
    ['https://gw.invalid/models', 'application/json', 'Bearer test-key'],
    ['https://gw.invalid/chat/completions', 'application/json', 'Bearer test-key'],
    ['https://gw.invalid/chat/completions', 'application/json', 'Bearer test-key'],
  ]);
});
