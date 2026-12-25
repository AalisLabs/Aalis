import { afterEach, describe, expect, it, vi } from 'vitest';
import { doctor } from '../../packages/api-doctor/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type ChatModelRequest, type ChatStreamChunk, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, definePlugin, lifecycle, logger, optional, provide, services } from '../../packages/core/src/index.js';
import { fingerprint, textLines } from '../../packages/schema-i18n/src/index.js';
import { DefaultLogger, LogHub, summarizeError } from '../../packages/schema-log/src/index.js';
import {
  type APIUsage,
  type CompatConfig,
  type Dialect,
  provideModels,
  THINKING_PARAMS,
} from '../../packages/util-openai-compat/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// OpenAI 兼容的对话客户端：两家服务的差异经 Dialect 交进来，这里每条规则一个最小用例。报错、超时、SSE 解析、工具调用缓冲、
// 模型发现失败与取图这些两家共有的规则，大部分由两家模型插件的用例经真实插件覆盖，那边没守到的写在这里。fetch 用替身，不发
// 真实请求。

/** 截下的请求体：消息与工具定义按线上格式读，其余字段按名字取 */
type Body = Record<string, unknown> & {
  messages: Array<Record<string, unknown> & { tool_calls?: Array<{ function: { name: string } }> }>;
  tools: Array<{ function: { name: string; strict?: boolean } }>;
};
interface Sent {
  url: string;
  headers: Headers;
  body: Body | undefined;
  signal: AbortSignal | undefined;
}

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  vi.unstubAllGlobals();
});

const SSE = { headers: { 'content-type': 'text/event-stream' } };
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
/** 一帧只有 delta 的 SSE */
const delta = (fields: Record<string, unknown>) => frame({ choices: [{ delta: fields }] });
const sse = (...frames: unknown[]) => new Response(`${frames.map(f => frame(f)).join('')}data: [DONE]\n\n`, SSE);
const reply = (message: Record<string, unknown>, usage?: Record<string, unknown>) =>
  Response.json({ choices: [{ message: { role: 'assistant', ...message }, finish_reason: 'stop' }], usage });

const CHAT_URL = 'https://gw.invalid/v1/chat/completions';

/**
 * 桩 fetch：/models 回 models（每次请求时读，改了数组下一次就按新的回）；对话请求按 chat 回，缺省非流式回「好的」、流式回
 * 一帧「好的」；hang 指的网址只收不回，随请求的中止信号拒绝。记下每次请求
 */
function stubFetch(options: { models?: string[]; chat?: (body: Body) => Response; hang?: string } = {}): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as Body);
      const signal = init?.signal ?? undefined;
      sent.push({ url, headers: new Headers(init?.headers), body, signal });
      if (url === options.hang) {
        return new Promise<Response>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
      }
      if (url.endsWith('/models')) return Response.json({ data: (options.models ?? ['zz-think']).map(id => ({ id })) });
      if (options.chat) return options.chat(body ?? ({} as Body));
      return body?.stream ? sse({ choices: [{ delta: { content: '好的' } }] }) : reply({ content: '好的' });
    }),
  );
  return sent;
}

const CONFIG: CompatConfig = {
  apiKey: 'k',
  baseUrl: 'https://gw.invalid/v1',
  customModels: '',
  discoverModels: true,
  modelCapabilities: 'zz-plain: chat,streaming',
  providerCapabilities: '',
  live: () => ({ timeout: 30 }),
  maxTokens: 512,
  contextLength: 8000,
  thinkingLevels: 'off, high',
  thinkingDefault: 'high',
  thinkingBackground: 'off',
};

const DIALECT: Dialect = {
  provider: 'ZZ',
  label: 'Zz',
  maxTokensParam: 'max_tokens',
  thinking: level => ({ zz_effort: level }),
  fields: () => ({}),
  cachedTokens: () => undefined,
  thinkingRejected: ({ model, level }) => textLines([`ZZ 不收 ${model} 的 ${level}`]),
};

/** 正文照原样交出的后处理 */
const PASS = { whole: (content: string) => content, stream: () => ({ push: (d: string) => d, end: (r: string) => r }) };

/** 默认能力（单模型能力覆盖里没写的模型） */
const DEFAULT_CAPS = ['chat', 'tool_calling', 'streaming', 'thinking'];

/**
 * 装上一个只做 provideModels 的插件，交回 app、登记的条目与按 id 取模型；日志记进 logs。net 是网络服务的插件配置
 */
async function start(dialect: Partial<Dialect> = {}, config: Partial<CompatConfig> = {}, net = {}) {
  const hub = new LogHub();
  const logs: Array<{ level: string; message: string }> = [];
  hub.onEntry(entry => logs.push({ level: entry.level, message: entry.message }));
  const app = new App({ logger: new DefaultLogger('app', 'debug', hub) });
  provideEvents(app);
  await registerNetwork(app, net);
  apps.push(app);
  const plugin = definePlugin({
    name: 'zz-compat',
    uses: { logger, lifecycle, provide, events, network, doctor: optional(doctor), webui: optional(webuiServer) },
    apply: caps => provideModels(caps, { ...CONFIG, ...config }, { ...DIALECT, ...dialect }),
  });
  await app.plugins.register(plugin);
  await pluginsSettled(app);
  const entries = () => app.bind({ services }).services.use.all(llm);
  const model = (id: string): LLMModel => {
    const entry = entries().find(e => e.instance.id === id);
    if (!entry) throw new Error(`没有登记模型 ${id}`);
    return entry.instance;
  };
  return { app, logs, entries, model };
}

const ask = (extra: Partial<ChatModelRequest> = {}): ChatModelRequest => ({
  messages: [{ role: 'user', content: '在吗' }],
  ...extra,
});

/** 流式请求交出的全部段 */
async function chunksOf(model: LLMModel, request: ChatModelRequest): Promise<ChatStreamChunk[]> {
  const chunks: ChatStreamChunk[] = [];
  for await (const chunk of model.chatStream?.(request) ?? []) chunks.push(chunk);
  return chunks;
}

/** 流式请求交出的正文段 */
async function contentsOf(model: LLMModel, request: ChatModelRequest): Promise<string[]> {
  return (await chunksOf(model, request)).flatMap(c => (c.contentDelta ? [c.contentDelta] : []));
}

/** chat 与 chatStream 各发一次，交回两次的请求体 */
async function bodiesOf(model: LLMModel, sent: Sent[], request: ChatModelRequest): Promise<Body[]> {
  const from = sent.length;
  await model.chat(request);
  await chunksOf(model, request);
  return sent.slice(from).map(s => s.body ?? ({} as Body));
}

/** 请求落定后的报错文字；成功时是空串。先接上处理，免得请求在等别的事时被拒绝、记成没人处理的拒绝 */
const failureOf = (pending: Promise<unknown> | undefined) =>
  Promise.resolve(pending).then(
    () => '',
    (err: Error) => err.message,
  );

describe('请求', () => {
  it('输出上限写进 maxTokensParam：请求带了按请求，没带按配置的 maxTokens', async () => {
    const sent = stubFetch();
    const { model } = await start({ maxTokensParam: 'max_completion_tokens' });
    for (const body of await bodiesOf(model('zz-think'), sent, ask({ maxTokens: 7 }))) {
      expect(body.max_completion_tokens).toBe(7);
      expect('max_tokens' in body).toBe(false);
    }
    for (const body of await bodiesOf(model('zz-think'), sent, ask())) expect(body.max_completion_tokens).toBe(512);
  });

  it('有档位时 thinking 的字段写进请求，没有档位的模型不写', async () => {
    const sent = stubFetch({ models: ['zz-think', 'zz-plain'] });
    const { model } = await start();
    for (const body of await bodiesOf(model('zz-think'), sent, ask({ think: 'off' })))
      expect(body.zz_effort).toBe('off');
    for (const body of await bodiesOf(model('zz-plain'), sent, ask())) expect('zz_effort' in body).toBe(false);
  });

  it('fields 收到这次的档位、请求、是否流式与是否带工具，返回的字段写进请求体', async () => {
    const sent = stubFetch();
    const { model } = await start({
      fields: (level, request, { stream, tools }) => ({ zz: [level ?? null, request.temperature, stream, tools] }),
    });
    const parameters = { type: 'object' as const, properties: {} };
    const tool = { type: 'function' as const, function: { name: 'zz_t', description: 't', parameters } };
    const [chat, stream] = await bodiesOf(model('zz-think'), sent, ask({ temperature: 0.3, tools: [tool] }));
    expect(chat.zz).toEqual(['high', 0.3, false, true]);
    expect(stream.zz).toEqual(['high', 0.3, true, true]);
    expect([chat.stream, stream.stream]).toEqual([undefined, true]);
    // 请求没带温度：数组里的 undefined 写成 JSON 是 null
    expect((await bodiesOf(model('zz-think'), sent, ask()))[0].zz).toEqual(['high', null, false, false]);
  });

  it('没带工具时请求体不写 tools', async () => {
    const sent = stubFetch();
    const { model } = await start();
    for (const body of await bodiesOf(model('zz-think'), sent, ask())) expect('tools' in body).toBe(false);
  });

  it('通知按 prepareLLMMessages 的结果发送（对话与流式）', async () => {
    const sent = stubFetch();
    const { model } = await start();
    const request = ask({ messages: [{ role: 'notice', content: '有新成员' }] });
    for (const body of await bodiesOf(model('zz-think'), sent, request)) {
      expect(body.messages).toEqual([{ role: 'system', content: '[系统通知] 有新成员' }]);
    }
  });

  it('消息的工具调用、tool_call_id 与 name 照写进线上格式', async () => {
    const sent = stubFetch();
    const { model } = await start();
    const call = { id: 'c1', type: 'function' as const, function: { name: 'zz_time', arguments: '{}' } };
    const messages: ChatModelRequest['messages'] = [
      { role: 'user', content: '几点了', name: 'zz_user' },
      { role: 'assistant', content: null, toolCalls: [call] },
      { role: 'tool', content: '10:00', toolCallId: 'c1' },
    ];
    for (const body of await bodiesOf(model('zz-think'), sent, ask({ messages }))) {
      expect(body.messages).toEqual([
        { role: 'user', content: '几点了', name: 'zz_user' },
        { role: 'assistant', content: null, tool_calls: [call] },
        { role: 'tool', content: '10:00', tool_call_id: 'c1' },
      ]);
    }
  });

  it('没有字、没有图、没有工具调用的 user、assistant、system 消息不发；工具结果与带工具调用的空着照发', async () => {
    const sent = stubFetch();
    const { model } = await start({ sendsReasoning: true });
    const call = { id: 'c1', type: 'function' as const, function: { name: 'zz_time', arguments: '{}' } };
    const messages: ChatModelRequest['messages'] = [
      { role: 'system', content: '' },
      { role: 'user', content: '' },
      { role: 'assistant', content: ' \n', reasoningContent: '想了想' },
      { role: 'assistant', content: null },
      // 图一张都没取到
      { role: 'user', content: '', images: ['data:image/png;base64,'] },
      { role: 'user', content: '几点了' },
      { role: 'assistant', content: '', toolCalls: [call] },
      { role: 'tool', content: '', toolCallId: 'c1' },
    ];
    for (const body of await bodiesOf(model('zz-think'), sent, ask({ messages }))) {
      expect(body.messages).toEqual([
        { role: 'user', content: '几点了' },
        { role: 'assistant', content: '', tool_calls: [call] },
        { role: 'tool', content: '', tool_call_id: 'c1' },
      ]);
    }
  });

  it('sendsReasoning 开着时消息里的思考写成 reasoning_content（没有思考的不写），关着不写', async () => {
    const messages: ChatModelRequest['messages'] = [
      { role: 'user', content: '几点了' },
      { role: 'assistant', content: '十点', reasoningContent: '要查时间' },
      { role: 'user', content: '好' },
      { role: 'assistant', content: '嗯', reasoningContent: null },
    ];
    const sent = stubFetch();
    const on = await start({ sendsReasoning: true });
    for (const body of await bodiesOf(on.model('zz-think'), sent, ask({ messages }))) {
      expect(body.messages.map(m => m.reasoning_content)).toEqual([undefined, '要查时间', undefined, undefined]);
    }
    const off = await start();
    for (const body of await bodiesOf(off.model('zz-think'), sent, ask({ messages }))) {
      expect(body.messages.some(m => 'reasoning_content' in m)).toBe(false);
    }
  });

  it('strictTools 开着时工具定义一律 strict，关着沿用工具自己声明的', async () => {
    const parameters = { type: 'object' as const, properties: {} };
    const tools = [
      { type: 'function' as const, function: { name: 'zz_a', description: 'a', parameters } },
      { type: 'function' as const, function: { name: 'zz_b', description: 'b', parameters, strict: true } },
    ];
    const sent = stubFetch();
    const on = await start({ strictTools: true });
    for (const body of await bodiesOf(on.model('zz-think'), sent, ask({ tools }))) {
      expect(body.tools.map(t => t.function.strict)).toEqual([true, true]);
    }
    const off = await start();
    for (const body of await bodiesOf(off.model('zz-think'), sent, ask({ tools }))) {
      expect(body.tools.map(t => t.function.strict)).toEqual([undefined, true]);
    }
  });

  it('请求一律带 Content-Type: application/json（模型发现与对话一样）', async () => {
    const sent = stubFetch();
    await (await start()).model('zz-think').chat(ask());
    expect(sent.map(s => s.headers.get('content-type'))).toEqual(['application/json', 'application/json']);
  });

  it('有 apiKey 才发 Authorization（模型发现与对话一样）', async () => {
    const withKey = stubFetch();
    await (await start()).model('zz-think').chat(ask());
    expect(withKey.map(s => s.headers.get('authorization'))).toEqual(['Bearer k', 'Bearer k']);
    const withoutKey = stubFetch();
    await (await start({}, { apiKey: undefined })).model('zz-think').chat(ask());
    expect(withoutKey.map(s => s.headers.has('authorization'))).toEqual([false, false]);
  });

  it('baseUrl 末尾的斜杠去掉再拼路径', async () => {
    const sent = stubFetch();
    await (await start({}, { baseUrl: 'https://gw.invalid/v1//' })).model('zz-think').chat(ask());
    expect(sent.map(s => s.url)).toEqual(['https://gw.invalid/v1/models', CHAT_URL]);
  });
});

describe('图', () => {
  const IMAGE = 'data:image/png;base64,iVBORw0KGgo=';
  const imagePart = { type: 'image_url', image_url: { url: IMAGE } };

  it('只有 user 消息上的图编进请求，别的角色消息上的图不发', async () => {
    const sent = stubFetch();
    const { model } = await start();
    const messages: ChatModelRequest['messages'] = [
      { role: 'user', content: '看', images: [IMAGE] },
      { role: 'assistant', content: '画好了', images: [IMAGE] },
      { role: 'user', content: '好' },
    ];
    for (const body of await bodiesOf(model('zz-think'), sent, ask({ messages }))) {
      expect(body.messages.map(m => m.content)).toEqual([[{ type: 'text', text: '看' }, imagePart], '画好了', '好']);
    }
  });

  it.each(['', ' \n'])('user 消息只有图、文字是 %j 时只发图片段', async content => {
    const sent = stubFetch();
    const { model } = await start();
    const request = ask({ messages: [{ role: 'user', content, images: [IMAGE] }] });
    for (const body of await bodiesOf(model('zz-think'), sent, request)) {
      expect(body.messages[0].content).toEqual([imagePart]);
    }
  });

  it('取图途中插件停用：报请求中途停下，不当成取不到图', async () => {
    const image = 'http://192.0.2.1/zz.png';
    const sent = stubFetch({ hang: image });
    const { app, model, logs } = await start({}, {}, { policy: { trustedHosts: ['192.0.2.1'] } });
    const request = ask({ messages: [{ role: 'user', content: '看', images: [image] }], requireImages: true });
    const failure = failureOf(model('zz-think').chat(request));
    await vi.waitFor(() => expect(sent.some(s => s.url === image)).toBe(true));
    await app.plugins.disable('zz-compat');
    expect(await failure).toBe('ZZ 插件已停用或重载，这次请求中途停下');
    expect(logs.some(l => l.message.startsWith('取不到图片'))).toBe(false);
  });
});

describe('应答', () => {
  it('cachedTokens 从 usage 里读缓存命中量（对话与流式）', async () => {
    const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, zz_hit: 3 };
    stubFetch({
      chat: body =>
        body.stream ? sse({ choices: [{ delta: { content: '好' } }], usage }) : reply({ content: '好' }, usage),
    });
    const { model } = await start({ cachedTokens: (u: APIUsage & { zz_hit?: number }) => u.zz_hit });
    expect((await model('zz-think').chat(ask())).usage?.cachedPromptTokens).toBe(3);
    const chunks = await chunksOf(model('zz-think'), ask());
    expect(chunks.find(c => c.usage)?.usage?.cachedPromptTokens).toBe(3);
  });

  it('对话与流式的总用量都采用服务端报告的有效 total_tokens', async () => {
    const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 99 };
    stubFetch({
      chat: body =>
        body.stream ? sse({ choices: [{ delta: { content: '好' } }], usage }) : reply({ content: '好' }, usage),
    });
    const { model } = await start();
    expect((await model('zz-think').chat(ask())).usage?.totalTokens).toBe(99);
    const chunks = await chunksOf(model('zz-think'), ask());
    expect(chunks.find(c => c.usage)?.usage?.totalTokens).toBe(99);
  });

  it('content.whole 处理非流式的整段正文，并得知服务端给没给工具调用', async () => {
    const toolCalls = [{ id: 'c1', type: 'function', function: { name: 'zz_t', arguments: '{}' } }];
    stubFetch({ chat: () => reply({ content: 'abc', tool_calls: toolCalls }) });
    const whole = vi.fn((content: string, calls: boolean) => `${content.toUpperCase()}:${calls}`);
    const { model } = await start({ content: { whole, stream: PASS.stream } });
    expect((await model('zz-think').chat(ask())).content).toBe('ABC:true');
    expect(whole).toHaveBeenCalledTimes(1);
  });

  it('没有正文的应答：不过 content.whole，content 为 null；没有思考时不带 reasoningContent', async () => {
    const toolCalls = [{ id: 'c1', type: 'function', function: { name: 'zz_t', arguments: '{}' } }];
    stubFetch({ chat: () => reply({ content: null, tool_calls: toolCalls }) });
    const whole = vi.fn((content: string) => `[${content}]`);
    const { model } = await start({ content: { whole, stream: PASS.stream } });
    const result = await model('zz-think').chat(ask());
    expect(result.content).toBeNull();
    expect(result.reasoningContent).toBeUndefined();
    expect(whole).not.toHaveBeenCalled();
  });

  it('写了思考字段、端点回 400 或 422 时报错末尾接 thinkingRejected；别的状态码与没写档位时不接', async () => {
    let status = 400;
    stubFetch({
      models: ['zz-think', 'zz-plain'],
      chat: () => Response.json({ error: { message: 'bad' } }, { status }),
    });
    const { model } = await start();
    const failure = (id: string, request: ChatModelRequest) => failureOf(model(id).chat(request));
    expect(await failure('zz-think', ask())).toBe('ZZ API 错误 (400)；上游说明：bad；ZZ 不收 zz-think 的 high');
    status = 422;
    expect(await failure('zz-think', ask({ think: 'off' }))).toContain('ZZ 不收 zz-think 的 off');
    expect(await failure('zz-plain', ask())).toBe('ZZ API 错误 (422)；上游说明：bad');
    status = 404;
    expect(await failure('zz-think', ask())).not.toContain('ZZ 不收');
  });
});

describe('流式', () => {
  it('content.stream 每次流式请求一份：逐段过 push，收尾把拆分器留着的过 end', async () => {
    let frames = ['ab', 'cd'];
    stubFetch({ chat: () => sse(...frames.map(content => ({ choices: [{ delta: { content } }] }))) });
    const opened: string[] = [];
    const { model } = await start({
      content: {
        whole: content => content,
        stream: id => {
          opened.push(id);
          return { push: delta => `[${delta}]`, end: rest => `(${rest})` };
        },
      },
    });
    expect(await contentsOf(model('zz-think'), ask())).toEqual(['[ab]', '[cd]', '()']);
    // 只有「<th」：可能是 <think> 的开头，拆分器留到收尾才交出
    frames = ['<th'];
    expect(await contentsOf(model('zz-think'), ask())).toEqual(['(<th)']);
    expect(opened).toEqual(['zz-think', 'zz-think']);
  });

  it('正文后处理这一段没交出时，交出的段里不带空的 contentDelta', async () => {
    stubFetch({ chat: () => sse({ choices: [{ delta: { content: '留着', reasoning_content: '想' } }] }) });
    const { model } = await start({
      content: { whole: PASS.whole, stream: () => ({ push: () => '', end: () => '' }) },
    });
    const chunks = await chunksOf(model('zz-think'), ask());
    expect(chunks.filter(c => !c.done)).toEqual([{ reasoningDelta: '想' }]);
  });

  it('delta 里没有生成内容的帧上的 usage 照样上报', async () => {
    const usage = { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3 };
    stubFetch({ chat: () => sse({ choices: [{ delta: { content: '' }, finish_reason: 'stop' }], usage }) });
    const { model } = await start();
    const chunks = await chunksOf(model('zz-think'), ask());
    expect(chunks.find(c => c.usage)?.usage).toMatchObject({ promptTokens: 3, completionTokens: 0 });
  });

  it('工具调用按首次出现的先后交回', async () => {
    const callAt = (index: number) => ({
      choices: [
        { delta: { tool_calls: [{ index, id: `c${index}`, function: { name: `zz_${index}`, arguments: '{}' } }] } },
      ],
    });
    stubFetch({ chat: () => sse(callAt(1), callAt(0)) });
    const { model } = await start();
    const chunks = await chunksOf(model('zz-think'), ask());
    expect(chunks.at(-1)?.toolCalls?.map(c => c.id)).toEqual(['c1', 'c0']);
  });

  it('首个工具调用没写 index 时占第 0 位', async () => {
    const call = { id: 'c0', function: { name: 'zz_t', arguments: '{}' } };
    stubFetch({ chat: () => sse({ choices: [{ delta: { tool_calls: [call] } }] }) });
    const { model } = await start();
    const chunks = await chunksOf(model('zz-think'), ask());
    expect(chunks.find(c => c.toolCallProgress)?.toolCallProgress).toEqual({
      index: 0,
      name: 'zz_t',
      charsAccumulated: 2,
    });
    expect(chunks.at(-1)?.toolCalls).toEqual([{ ...call, type: 'function' }]);
  });

  it('后续帧重发 id 时接着拼参数，不重建缓冲', async () => {
    const part = (fn: Record<string, string>) => ({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'c0', function: fn }] } }],
    });
    stubFetch({ chat: () => sse(part({ name: 'zz_t', arguments: '{"a"' }), part({ arguments: ':1}' })) });
    const { model } = await start();
    const chunks = await chunksOf(model('zz-think'), ask());
    expect(chunks.at(-1)?.toolCalls).toEqual([
      { id: 'c0', type: 'function', function: { name: 'zz_t', arguments: '{"a":1}' } },
    ]);
  });

  it('只读 data: 行，别的字段行与注释不当成数据', async () => {
    const event = `event: ${JSON.stringify({ choices: [{ delta: { content: '不算' } }] })}\n`;
    stubFetch({ chat: () => new Response(`: ping\n\n${event}${delta({ content: '好' })}data: [DONE]\n\n`, SSE) });
    const { model } = await start();
    expect(await contentsOf(model('zz-think'), ask())).toEqual(['好']);
  });

  it('读到 [DONE] 就收尾，之后的帧不读', async () => {
    stubFetch({
      chat: () => new Response(`${delta({ content: '好' })}data: [DONE]\n\n${delta({ content: '多' })}`, SSE),
    });
    const { model } = await start();
    expect(await contentsOf(model('zz-think'), ask())).toEqual(['好']);
  });

  it('读到 [DONE] 时响应体还开着：取消它，不留着连接', async () => {
    const cancel = vi.fn();
    stubFetch({
      chat: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: controller =>
              controller.enqueue(new TextEncoder().encode(`${delta({ content: '好' })}data: [DONE]\n\n`)),
            cancel,
          }),
          SSE,
        ),
    });
    const { model } = await start();
    expect(await contentsOf(model('zz-think'), ask())).toEqual(['好']);
    expect(cancel).toHaveBeenCalled();
  });

  it('没有响应体：报空响应体', async () => {
    stubFetch({ chat: () => new Response(null, SSE) });
    const { model } = await start();
    await expect(chunksOf(model('zz-think'), ask())).rejects.toThrow('ZZ API 返回了空的响应体，无法进行流式读取');
  });
});

describe('函数名至多 64 个字符、只含字母、数字、_ 与 -', () => {
  /** 名字 length 个字符的工具 */
  const named = (length: number) => `zz_${length}_${'x'.repeat(length - 4 - String(length).length)}`;
  const toolNamed = (name: string) => ({
    type: 'function' as const,
    function: { name, description: 'd', parameters: { type: 'object' as const, properties: {} } },
  });
  const NAMES = [56, 64, 65, 100].map(named);
  /** 超过 64 个字符的名字发出去的写法：前 55 个字符接 `_` 与整个名字的散列 */
  const shortened = (name: string) => `${name.slice(0, 55)}_${fingerprint(name)}`;

  it('超过 64 个字符的发成前 55 个字符接 _ 与散列，不超过的原样：工具声明与历史里助手的工具调用都这样发', async () => {
    expect(NAMES.map(name => name.length)).toEqual([56, 64, 65, 100]);
    const sent = stubFetch();
    const { model } = await start();
    const calls = NAMES.map((name, i) => ({
      id: `c${i}`,
      type: 'function' as const,
      function: { name, arguments: '{}' },
    }));
    const messages: ChatModelRequest['messages'] = [
      { role: 'user', content: '查' },
      { role: 'assistant', content: null, toolCalls: calls },
      ...calls.map(call => ({ role: 'tool', content: 'ok', toolCallId: call.id })),
    ];
    const wire = [NAMES[0], NAMES[1], shortened(NAMES[2]), shortened(NAMES[3])];
    expect(wire.map(name => name.length)).toEqual([56, 64, 64, 64]);
    for (const body of await bodiesOf(model('zz-think'), sent, ask({ messages, tools: NAMES.map(toolNamed) }))) {
      expect(body.tools.map(tool => tool.function.name)).toEqual(wire);
      expect(body.messages[1].tool_calls?.map(call => call.function.name)).toEqual(wire);
    }
  });

  it('模型按发出去的名字调用：交回原名，流式进度里的名字也是，流式请求收到整份 JSON 应答的也是；声明里没有的名字原样交回', async () => {
    let json = false;
    stubFetch({
      chat: body => {
        const wire = [NAMES[0], NAMES[1], shortened(NAMES[2]), shortened(NAMES[3]), 'zz_made_up'];
        const calls = wire.map((name, index) => ({
          index,
          id: `c${index}`,
          type: 'function',
          function: { name, arguments: '{}' },
        }));
        return body.stream && !json
          ? sse({ choices: [{ delta: { tool_calls: calls } }] })
          : reply({ content: null, tool_calls: calls });
      },
    });
    const { model } = await start();
    const request = ask({ tools: NAMES.map(toolNamed) });
    const originals = [...NAMES, 'zz_made_up'];
    expect((await model('zz-think').chat(request)).toolCalls?.map(call => call.function.name)).toEqual(originals);
    const chunks = await chunksOf(model('zz-think'), request);
    expect(chunks.at(-1)?.toolCalls?.map(call => call.function.name)).toEqual(originals);
    expect(chunks.flatMap(chunk => (chunk.toolCallProgress ? [chunk.toolCallProgress.name] : []))).toEqual(originals);
    json = true;
    const whole = await chunksOf(model('zz-think'), request);
    expect(whole.at(-1)?.toolCalls?.map(call => call.function.name)).toEqual(originals);
  });

  /** 对话请求的替身：依次调 pick 从请求体里取出的这几个名字，流式回一帧、非流式回整份 */
  const callsOf = (pick: (body: Body) => string[]) => (body: Body) => {
    const calls = pick(body).map((name, index) => ({
      index,
      id: `c${index}`,
      type: 'function',
      function: { name, arguments: '{}' },
    }));
    return body.stream
      ? sse({ choices: [{ delta: { tool_calls: calls } }] })
      : reply({ content: null, tool_calls: calls });
  };
  /** 非流式交回的、流式交出的调用与流式进度里的名字 */
  async function calledNames(handle: LLMModel, request: ChatModelRequest) {
    const reply = await handle.chat(request);
    const chunks = await chunksOf(handle, request);
    return {
      chat: reply.toolCalls?.map(call => call.function.name),
      stream: chunks.at(-1)?.toolCalls?.map(call => call.function.name),
      progress: chunks.flatMap(chunk => (chunk.toolCallProgress ? [chunk.toolCallProgress.name] : [])),
    };
  }

  it('名字里有字母、数字、_ 与 - 以外的字符：发成别的字符换成 _ 接原名指纹的写法，模型照它调用时交回原名', async () => {
    const names = ['weather.get', 'weather_get'];
    const sent = stubFetch({ chat: callsOf(body => body.tools.map(tool => tool.function.name)) });
    const { model } = await start();

    const called = await calledNames(model('zz-think'), ask({ tools: names.map(toolNamed) }));

    const wire = [`weather_get_${fingerprint('weather.get')}`, 'weather_get'];
    expect(sent.filter(s => s.url === CHAT_URL).map(s => s.body?.tools.map(tool => tool.function.name))).toEqual([
      wire,
      wire,
    ]);
    expect(called).toEqual({ chat: names, stream: names, progress: names });
  });

  it('历史里调用过、这次没声明的名字：模型照历史里发出的写法调用时交回原名', async () => {
    const history = [NAMES[3], 'weather.get'];
    stubFetch({ chat: callsOf(body => body.messages[1].tool_calls?.map(call => call.function.name) ?? []) });
    const { model } = await start();
    const calls = history.map((name, i) => ({
      id: `h${i}`,
      type: 'function' as const,
      function: { name, arguments: '{}' },
    }));
    const messages: ChatModelRequest['messages'] = [
      { role: 'user', content: '查' },
      { role: 'assistant', content: null, toolCalls: calls },
      ...calls.map(call => ({ role: 'tool', content: 'ok', toolCallId: call.id })),
    ];

    const called = await calledNames(model('zz-think'), ask({ messages, tools: [toolNamed('zz_other')] }));

    expect(called).toEqual({ chat: history, stream: history, progress: history });
  });

  it('两个不同的原名换出同一个名字：不发请求，报错写明两个原名；同一个名字声明两次不算', async () => {
    const sent = stubFetch();
    const { model } = await start();
    const [long] = NAMES.slice(-1);
    const clash = ask({ tools: [toolNamed(long), toolNamed(shortened(long))] });
    const failure = await failureOf(model('zz-think').chat(clash));
    expect(failure).toContain(long);
    expect(failure).toContain(shortened(long));
    expect(failure).toContain('至多 64 个字符');
    expect(await failureOf(chunksOf(model('zz-think'), clash))).toBe(failure);
    expect(sent.filter(s => s.url === CHAT_URL)).toEqual([]);
    await model('zz-think').chat(ask({ tools: [toolNamed(long), toolNamed(long)] }));
    expect(sent.filter(s => s.url === CHAT_URL)).toHaveLength(1);
  });
});

describe('中止与时限', () => {
  it('调用方带了自己的中止信号：插件停用时在飞的请求同样停下', async () => {
    const sent = stubFetch({ hang: CHAT_URL });
    const { app, model } = await start();
    const failure = failureOf(model('zz-think').chat(ask({ signal: new AbortController().signal })));
    await vi.waitFor(() => expect(sent.at(-1)?.url).toBe(CHAT_URL));
    await app.plugins.disable('zz-compat');
    expect(sent.at(-1)?.signal?.aborted).toBe(true);
    expect(await failure).toBe('ZZ 插件已停用或重载，这次请求中途停下');
  });

  it('连接慢与流停滞的告警随请求结束撤销', async () => {
    let fail = true;
    stubFetch({
      chat: () => {
        if (fail) throw new Error('zz 断了');
        // 一帧都没有就结束的流
        return new Response('', SSE);
      },
    });
    const { model, logs } = await start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await expect(chunksOf(model('zz-think'), ask())).rejects.toThrow('zz 断了');
      fail = false;
      await expect(chunksOf(model('zz-think'), ask())).rejects.toThrow('结束标记');
      vi.advanceTimersByTime(60_000);
    } finally {
      vi.useRealTimers();
    }
    expect(logs.filter(l => /连接慢|流停滞/.test(l.message))).toEqual([]);
  });

  it('模型发现有自己的时限，不超过一分钟：连上不回包的端点不让激活一直停着', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    stubFetch();
    await start();
    const limits = timeout.mock.calls.map(([ms]) => ms);
    timeout.mockRestore();
    expect(limits.length).toBeGreaterThan(0);
    expect(Math.max(...limits)).toBeLessThanOrEqual(60_000);
  });
});

describe('登记', () => {
  it('条目的显示名是 label、baseUrl 与模型 id，报错与日志里称呼服务用 provider', async () => {
    stubFetch({ chat: () => Response.json({ error: { message: 'bad key' } }, { status: 401 }) });
    const { entries, model, logs } = await start();
    expect(entries().map(e => e.label)).toEqual(['Zz (gw.invalid/v1) / zz-think']);
    await expect(model('zz-think').chat(ask())).rejects.toThrow(
      'ZZ API 错误 (401)：密钥无效或没有权限；上游说明：bad key',
    );
    expect(logs.some(l => l.level === 'warn' && l.message.startsWith('ZZ API 错误 (401)'))).toBe(true);
  });

  it('条目 id 是 <实例 id>/<模型 id>', async () => {
    stubFetch();
    const { entries } = await start();
    expect(entries().map(e => e.contextId)).toEqual(['zz-compat/zz-think']);
  });

  it('refreshable 且开着模型发现时条目带 refresh；不 refreshable 或关了模型发现时没有', async () => {
    stubFetch();
    expect(typeof (await start({ refreshable: true })).model('zz-think').refresh).toBe('function');
    expect((await start()).model('zz-think').refresh).toBeUndefined();
    const off = await start({ refreshable: true }, { discoverModels: false, customModels: 'zz-think' });
    expect(off.model('zz-think').refresh).toBeUndefined();
  });

  it('模型列表里同一个 id 出现多次只登记一个条目，日志里的个数按去重后的', async () => {
    stubFetch({ models: ['zz-think', 'zz-think', 'zz-plain'] });
    const { entries, logs } = await start();
    expect(entries().map(e => e.instance.id)).toEqual(['zz-think', 'zz-plain']);
    expect(logs.filter(l => l.message.includes('注册 2 个 model entry'))).toHaveLength(1);
  });

  it('与发现的模型重复的 customModels：告警，只登记一次', async () => {
    stubFetch();
    const { entries, logs } = await start({}, { customModels: 'zz-think, zz-mine' });
    expect(entries().map(e => e.instance.id)).toEqual(['zz-think', 'zz-mine']);
    expect(logs.filter(l => l.level === 'warn').map(l => l.message)).toEqual([
      '自定义模型「zz-think」与自动发现的模型重复，请在配置中去重',
    ]);
  });

  it('单模型能力覆盖跳过不算数的行：# 开头的注释、没有冒号的、能力为空的', async () => {
    stubFetch({ models: ['#zz', 'zz-a', 'zz-b'] });
    const { model } = await start({}, { modelCapabilities: '#zz: chat\nzz-ab\nzz-b:' });
    for (const id of ['#zz', 'zz-a', 'zz-b']) expect(model(id).capabilities, id).toEqual(DEFAULT_CAPS);
  });

  it('适配器默认能力用逗号、空格或换行分隔，排在模型能力前面，重复的只留一个', async () => {
    stubFetch({ models: ['zz-think', 'zz-plain'] });
    const { model } = await start({}, { providerCapabilities: 'vision streaming\ntool_calling,audio' });
    expect(model('zz-plain').capabilities).toEqual(['vision', 'streaming', 'tool_calling', 'chat']);
    expect(model('zz-think').capabilities).toEqual(['vision', 'streaming', 'tool_calling', 'chat', 'thinking']);
  });

  it('连 api.openai.com 而没有 apiKey：报缺 apiKey，不发请求', async () => {
    const sent = stubFetch();
    const { app, entries } = await start({}, { apiKey: undefined, baseUrl: 'https://api.openai.com/v1' });
    expect(summarizeError(app.plugins.getPlugin('zz-compat')?.failure)).toContain('缺少配置项 apiKey');
    expect(entries()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('主机名不正是 api.openai.com 的（如 api.openai.com.cn）没有 apiKey 照常登记', async () => {
    stubFetch();
    const { entries } = await start({}, { apiKey: undefined, baseUrl: 'https://api.openai.com.cn/v1' });
    expect(entries().map(e => e.instance.id)).toEqual(['zz-think']);
  });
});

describe('刷新', () => {
  it('按差异增删条目：新的登记、没了的撤回，撤回的再出现时重新登记；有变化时记 info', async () => {
    const models = ['zz-a', 'zz-b'];
    stubFetch({ models });
    const { entries, model, logs } = await start({ refreshable: true });
    const ids = () => entries().map(e => e.instance.id);
    models.splice(0, 2, 'zz-a', 'zz-c');
    expect(await model('zz-a').refresh?.()).toEqual({ added: ['zz-c'], removed: ['zz-b'], total: 2 });
    expect(ids()).toEqual(['zz-a', 'zz-c']);
    models.push('zz-b');
    expect(await model('zz-a').refresh?.()).toEqual({ added: ['zz-b'], removed: [], total: 3 });
    expect(ids()).toEqual(['zz-a', 'zz-c', 'zz-b']);
    expect(
      logs.filter(l => l.level === 'info' && l.message.startsWith('Zz 模型列表已刷新')).map(l => l.message),
    ).toEqual(['Zz 模型列表已刷新: +1 (zz-c) / -1 (zz-b) / 现共 2', 'Zz 模型列表已刷新: +1 (zz-b) / -0 (-) / 现共 3']);
  });

  it('模型发现失败：报错以底层错误为 cause，不增删条目', async () => {
    stubFetch();
    const { entries, model } = await start({ refreshable: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('down', { status: 503 })),
    );
    const err = await model('zz-think')
      .refresh?.()
      .then(
        () => undefined,
        (e: Error) => e,
      );
    expect(err?.message).toContain('模型发现失败 https://gw.invalid/v1/models');
    expect((err?.cause as Error | undefined)?.message).toMatch(/^HTTP 503/);
    expect(entries().map(e => e.instance.id)).toEqual(['zz-think']);
  });

  it('模型列表读完时插件已停用：中止，不增删条目', async () => {
    stubFetch();
    const { app, model, logs } = await start({ refreshable: true });
    const refresh = model('zz-think').refresh;
    // 应答体在被读的时候停用插件：发现本身照常读完，停用落在读完与增删条目之间
    const list = new TextEncoder().encode(JSON.stringify({ data: [{ id: 'zz-new' }] }));
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull: controller => {
                void app.plugins.disable('zz-compat');
                controller.enqueue(list);
                controller.close();
              },
            }),
          ),
      ),
    );
    expect(await failureOf(refresh?.())).toContain('正在关');
    expect(logs.some(l => l.message.includes('不再收新的登记'))).toBe(false);
  });
});

it('THINKING_PARAMS：reasoning_effort 写法原样发；thinking 写法 off 关、on 开，其余值开思考并作为强度发', () => {
  expect(THINKING_PARAMS.reasoning_effort('low')).toEqual({ reasoning_effort: 'low' });
  expect(THINKING_PARAMS.thinking('off')).toEqual({ thinking: { type: 'disabled' } });
  expect(THINKING_PARAMS.thinking('on')).toEqual({ thinking: { type: 'enabled' } });
  expect(THINKING_PARAMS.thinking('max')).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'max' });
});
