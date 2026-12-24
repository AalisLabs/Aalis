import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatModelRequest, LLMModel } from '../../packages/api-llm/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { App, type PluginDefinition, services } from '../../packages/core/src/index.js';
import deepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import llmOllama from '../../packages/plugin-llm-ollama/src/index.js';
import llmOpenai from '../../packages/plugin-llm-openai/src/index.js';
import { isTextError, resolveText } from '../../packages/schema-i18n/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { skipRetryWaits } from '../helpers/retries.js';

// ════════════════════════════════════════════════════════════
// 对话请求失败时的错误信息会经 agent 以「[错误] …」发回会话（群聊也是），要让人看得懂，又不带出响应体与部署细节：
// - 非 2xx：状态码，常见状态码（401/403、402、404、429、5xx）加一句提示，再加上游 JSON 里的说明（OpenAI 风格的
//   error.message、Ollama 风格的 error 字符串，或顶层 message），折成一行并截断；不是 JSON 或没有说明时写
//   「详情见日志」。响应体截断后只进 warn。
// - 超时、连不上与读应答途中连接断开各一句，原始错误连同原因（可能带内网地址）只进 warn。调用方中止时原样抛出、
//   不记 warn，agent 按中止收尾；其它错误同样原样抛出，不冒充连不上。
// - 应答是 200 但不是 JSON 时写明，响应体同样只进 warn。
// - 这次请求写了思考字段、端点回 400 或 422 时，末尾再写一句有条件的：模型、档位与怎么改；没写思考字段的请求与别的状态码不加。
//   上面几组的模型都不写思考字段（DeepSeek 与 OpenAI 的实例把思考档位配空，Ollama 的模型没报思考能力）。
// 三家同一口径，覆盖 chat、chatStream 与 Ollama 的音频路径。fetch 用替身，不发真实请求；连接中途断开的那组连本机回环上
// 的替身服务。超时、连不上、连接中途断开、429 与 5xx 会重试（共发 4 次，每次各记一条 warn），重试之间的等待经 skipRetryWaits 用假时钟
// 推过；流式请求交出一块之后断开的不重试。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
const cleanups: Array<() => Promise<unknown>> = [];
const restore: Array<() => void> = [];
afterEach(async () => {
  for (const undo of restore.splice(0)) undo();
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.unstubAllGlobals();
});

type Reply = (signal: AbortSignal | undefined) => Response | Promise<Response>;

/** 模型发现与 Ollama 能力探测答最小可用体；对话端点（含音频路径）按 state.reply 应答，requests 数它收到几次 */
function stubFetch(): { reply: Reply; requests: number } {
  const state: { reply: Reply; requests: number } = { reply: () => Response.json({}), requests: 0 };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/api/show')) return Response.json({ capabilities: ['completion'] });
      if (u.endsWith('/api/tags')) return Response.json({ models: [{ name: 'm' }] });
      if (u.endsWith('/models')) return Response.json({ data: [{ id: 'm' }] });
      state.requests++;
      return state.reply(init?.signal ?? undefined);
    }),
  );
  return state;
}

/** 响应头照常到达，读响应体时先给一段内容再以 err 出错（读到一半超时或连接被断开） */
function failingBody(err: unknown, status = 200): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"半"}}]}\n\n'));
        c.error(err);
      },
    }),
    { status },
  );
}

/**
 * 本机回环上的替身服务：模型发现与 Ollama 的能力探测照常答；对话端点（含音频路径）发出响应头与一段正文，正文写出去之后
 * 直接掐断套接字。交回 http://127.0.0.1:端口，与对话端点收到了几次
 */
async function cuttingServer(): Promise<{ origin: string; requests: () => number }> {
  let requests = 0;
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    if (url.endsWith('/api/show')) return void res.end(JSON.stringify({ capabilities: ['completion'] }));
    if (url.endsWith('/api/tags')) return void res.end(JSON.stringify({ models: [{ name: 'm' }] }));
    if (url.endsWith('/models')) return void res.end(JSON.stringify({ data: [{ id: 'm' }] }));
    requests++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      url.endsWith('/api/chat')
        ? '{"message":{"content":"半"}}\n'
        : 'data: {"choices":[{"delta":{"content":"半"}}]}\n\n',
      () => res.socket?.destroy(),
    );
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests: () => requests };
}

async function start(plugin: PluginDefinition, config: Record<string, unknown>) {
  const hub = new LogHub();
  const warns: string[] = [];
  hub.onEntry(entry => {
    if (entry.level === 'warn') warns.push(entry.message);
  });
  const app = new App({ logger: new DefaultLogger('app', 'info', hub) });
  provideEvents(app);
  await registerNetwork(app);
  apps.push(app);
  await app.plugins.register(plugin, config);
  restore.push(skipRetryWaits(app));
  const handle = app.bind({ services }).services.use.all(llm)[0]?.instance;
  if (!handle) throw new Error(`${plugin.name} 未登记模型`);
  return { handle, warns };
}

async function errorOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error('预期抛错，实际成功');
}

async function messageOf(run: () => Promise<unknown>): Promise<string> {
  const err = await errorOf(run);
  return err instanceof Error ? err.message : String(err);
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of stream) {
    /* 读完即可 */
  }
}

const REQUEST: ChatModelRequest = { messages: [{ role: 'user', content: '在吗' }], sessionId: 's1' };
const AUDIO_REQUEST: ChatModelRequest = {
  messages: [{ role: 'user', content: '听听', audios: ['data:audio/wav;base64,AAAA'] }],
  sessionId: 's1',
};

type Call = { via: string; run: (handle: LLMModel, signal?: AbortSignal) => Promise<unknown> };
const CHAT: Call = { via: 'chat', run: (h, signal) => h.chat({ ...REQUEST, signal }) };
const STREAM: Call = {
  via: 'chatStream',
  run: (h, signal) => {
    if (!h.chatStream) throw new Error('未提供 chatStream');
    return drain(h.chatStream({ ...REQUEST, signal }));
  },
};
const AUDIO: Call = { via: '音频', run: (h, signal) => h.chat({ ...AUDIO_REQUEST, signal }) };

const cases = [
  {
    name: 'llm-ollama',
    plugin: llmOllama,
    config: { baseUrl: 'http://127.0.0.1:11434', timeout: 30 },
    provider: 'Ollama',
    calls: [CHAT, STREAM, AUDIO],
  },
  {
    name: 'llm-openai',
    plugin: llmOpenai,
    config: { apiKey: 'k', baseUrl: 'https://gw.invalid/v1', timeout: 30, thinkingLevels: '' },
    provider: 'LLM',
    calls: [CHAT, STREAM],
  },
  {
    name: 'llm-deepseek',
    plugin: deepseek,
    config: { apiKey: 'k', baseUrl: 'https://gw.invalid', timeout: 30, thinkingLevels: '' },
    provider: 'DeepSeek',
    calls: [CHAT, STREAM],
  },
];
const everyCall = cases.flatMap(({ calls, ...c }) => calls.map(call => ({ ...c, call, via: call.via })));
/** 按 JSON 解析 2xx 应答体的调用：流式应答按帧解析 */
const bodyCalls = everyCall.filter(c => c.call !== STREAM);

describe('非 2xx：状态码与常见状态码的提示，加上游说明', () => {
  it.each(
    everyCall.flatMap(c =>
      [
        { status: 401, hint: '：密钥无效或没有权限' },
        { status: 403, hint: '：密钥无效或没有权限' },
        { status: 402, hint: '：余额不足或需要付费' },
        { status: 404, hint: '：模型或地址不对' },
        { status: 429, hint: '：请求过多或额度不足' },
        { status: 500, hint: '：上游服务故障' },
        { status: 503, hint: '：上游服务故障' },
        { status: 400, hint: '' },
      ].map(s => ({ ...c, ...s })),
    ),
  )('$name / $via / $status', async ({ plugin, config, provider, call, status, hint }) => {
    const state = stubFetch();
    state.reply = () => Response.json({ error: { message: 'upstream says no', type: 'x' } }, { status });
    const { handle } = await start(plugin, config);

    expect(await messageOf(() => call.run(handle))).toBe(
      `${provider} API 错误 (${status})${hint}；上游说明：upstream says no`,
    );
  });
});

describe('非 2xx：上游说明只取 message 一类字段，响应体只进 warn', () => {
  it.each(
    everyCall.flatMap(c => [
      {
        ...c,
        form: 'Ollama 风格的 error 字符串',
        body: { error: 'model "m" not found' },
        shown: 'model "m" not found',
      },
      { ...c, form: '顶层 message', body: { message: 'top level' }, shown: 'top level' },
      {
        ...c,
        form: 'error.message 先于顶层 message',
        body: { error: { message: 'inner' }, message: 'top level' },
        shown: 'inner',
      },
      {
        ...c,
        form: '多行说明折成一行',
        body: { error: { message: '第一行\r\n\r\n    第二行' } },
        shown: '第一行 第二行',
      },
    ]),
  )('$name / $via / $form', async ({ plugin, config, provider, call, body, shown }) => {
    const state = stubFetch();
    state.reply = () => Response.json(body, { status: 400 });
    const { handle } = await start(plugin, config);

    expect(await messageOf(() => call.run(handle))).toBe(`${provider} API 错误 (400)；上游说明：${shown}`);
  });

  it.each(everyCall)('$name / $via / 说明很长时截断', async ({ plugin, config, call }) => {
    const state = stubFetch();
    state.reply = () => Response.json({ error: { message: 'x'.repeat(5_000) } }, { status: 400 });
    const { handle } = await start(plugin, config);

    const message = await messageOf(() => call.run(handle));
    expect(message.endsWith('…'), '说明没有截断').toBe(true);
    expect(message.length, `错误信息长 ${message.length}`).toBeLessThan(600);
  });

  it.each(
    everyCall.flatMap(c => [
      {
        ...c,
        form: 'JSON 但没有说明字段',
        body: JSON.stringify({ error: { code: 'E1' }, detail: 'BODY-MARKER' }),
      },
      { ...c, form: '说明是空白', body: JSON.stringify({ error: { message: '  ' }, detail: 'BODY-MARKER' }) },
      { ...c, form: '不是 JSON', body: '<html>\r\n  <body>BODY-MARKER</body>\r\n</html>' },
    ]),
  )('$name / $via / $form：写「详情见日志」', async ({ plugin, config, provider, call, body }) => {
    const state = stubFetch();
    state.reply = () => new Response(body, { status: 502 });
    const { handle, warns } = await start(plugin, config);

    expect(await messageOf(() => call.run(handle))).toBe(`${provider} API 错误 (502)：上游服务故障；详情见日志`);
    expect(state.requests, '502 共发 4 次').toBe(4);
    const logged = warns.filter(w => w.includes('BODY-MARKER'));
    expect(logged, `响应体没有每次各进一条 warn: ${JSON.stringify(warns)}`).toHaveLength(4);
    expect(logged[0], 'warn 带着响应体里的换行').not.toMatch(/[\r\n]/);
  });

  it.each(everyCall)('$name / $via / 响应体的其它字段不进错误信息', async ({ plugin, config, call }) => {
    const state = stubFetch();
    state.reply = () => Response.json({ error: { message: 'denied' }, request_id: 'BODY-MARKER' }, { status: 403 });
    const { handle, warns } = await start(plugin, config);

    const message = await messageOf(() => call.run(handle));
    expect(message).toContain('denied');
    expect(message).not.toContain('BODY-MARKER');
    expect(
      warns.some(w => w.includes('BODY-MARKER')),
      `响应体没有进 warn: ${JSON.stringify(warns)}`,
    ).toBe(true);
  });
});

describe('超时、连不上与读应答途中连接断开：各一句，原因只进 warn', () => {
  const TIMEOUT = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');

  it.each(everyCall)('$name / $via / 等响应头时超时', async ({ plugin, config, provider, call }) => {
    const state = stubFetch();
    state.reply = () => {
      throw TIMEOUT();
    };
    const { handle, warns } = await start(plugin, config);

    expect(await messageOf(() => call.run(handle))).toBe(
      `${provider} 请求超时：30 秒内没有收到新的生成内容，可在配置里调大 timeout`,
    );
    expect(state.requests, '超时共发 4 次').toBe(4);
    expect(warns.filter(w => w.includes('aborted due to timeout'))).toHaveLength(4);
  });

  it.each(everyCall)('$name / $via / timeout 超过定时器上限：秒数按实际生效的时限写', async ({
    plugin,
    config,
    provider,
    call,
  }) => {
    const state = stubFetch();
    state.reply = () => {
      throw TIMEOUT();
    };
    const { handle } = await start(plugin, { ...config, timeout: 3_000_000 });

    expect(await messageOf(() => call.run(handle))).toBe(
      `${provider} 请求超时：2147483.647 秒内没有收到新的生成内容，可在配置里调大 timeout`,
    );
  });

  it.each(everyCall)('$name / $via / 读响应体时超时', async ({ plugin, config, provider, call }) => {
    const state = stubFetch();
    state.reply = () => failingBody(TIMEOUT());
    const { handle } = await start(plugin, config);

    expect(await messageOf(() => call.run(handle))).toBe(
      `${provider} 请求超时：30 秒内没有收到新的生成内容，可在配置里调大 timeout`,
    );
  });

  it.each(everyCall)('$name / $via / 非 2xx 时读错误响应体超时', async ({ plugin, config, provider, call }) => {
    const state = stubFetch();
    state.reply = () => failingBody(TIMEOUT(), 502);
    const { handle } = await start(plugin, config);

    expect(await messageOf(() => call.run(handle))).toBe(
      `${provider} 请求超时：30 秒内没有收到新的生成内容，可在配置里调大 timeout`,
    );
  });

  it.each(everyCall)('$name / $via / 连不上', async ({ plugin, config, provider, call }) => {
    const state = stubFetch();
    state.reply = () => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.5:11434') });
    };
    const { handle, warns } = await start(plugin, config);

    const message = await messageOf(() => call.run(handle));
    expect(message).toBe(`${provider} 连不上服务：检查 baseUrl 与网络，详情见日志`);
    expect(state.requests, '连不上共发 4 次').toBe(4);
    expect(
      warns.filter(w => w.includes('fetch failed ← connect ECONNREFUSED 10.0.0.5:11434')),
      `原因没有每次各进一条 warn: ${JSON.stringify(warns)}`,
    ).toHaveLength(4);
  });

  it.each(everyCall)('$name / $via / 读应答途中连接断开', async ({ name, plugin, config, provider, call }) => {
    const { origin, requests } = await cuttingServer();
    const { handle, warns } = await start(plugin, {
      ...config,
      baseUrl: name === 'llm-openai' ? `${origin}/v1` : origin,
    });

    expect(await messageOf(() => call.run(handle))).toBe(`${provider} 与模型服务的连接中途断开，详情见日志`);
    // 流式请求已交出正文，不能重发。
    const delivered = call === STREAM;
    expect(requests()).toBe(delivered ? 1 : 4);
    expect(
      warns.filter(w => w.includes('terminated')),
      `原因没有每次各进一条 warn: ${JSON.stringify(warns)}`,
    ).toHaveLength(requests());
  });

  it.each(everyCall)('$name / $via / 其它错误原样抛出，不冒充连不上', async ({ plugin, config, call }) => {
    const state = stubFetch();
    state.reply = () => failingBody(new RangeError('其它错误'));
    const { handle, warns } = await start(plugin, config);

    expect(await messageOf(() => call.run(handle))).toBe('其它错误');
    expect(warns.filter(w => w.includes('其它错误'))).toHaveLength(1);
  });

  // 中止原因特意用 TimeoutError：调用方中止时不看错误类型，一律原样抛出
  it.each(everyCall)('$name / $via / 调用方中止时原样抛出、不记 warn', async ({ plugin, config, call }) => {
    const state = stubFetch();
    state.reply = signal => {
      signal?.throwIfAborted();
      return Response.json({});
    };
    const { handle, warns } = await start(plugin, config);
    const controller = new AbortController();
    controller.abort(TIMEOUT());

    expect(await errorOf(() => call.run(handle, controller.signal))).toBe(controller.signal.reason);
    expect(warns).toEqual([]);
  });
});

describe('应答是 200 但不是 JSON：写明，响应体只进 warn', () => {
  it.each(bodyCalls)('$name / $via', async ({ plugin, config, provider, call }) => {
    const state = stubFetch();
    state.reply = () => new Response('<html>\r\n<body>PORTAL-MARKER</body>\r\n</html>', { status: 200 });
    const { handle, warns } = await start(plugin, config);

    expect(await messageOf(() => call.run(handle))).toBe(`${provider} 应答不是 JSON (200)；详情见日志`);
    const logged = warns.filter(w => w.includes('PORTAL-MARKER'));
    expect(logged, `应答体没有进 warn: ${JSON.stringify(warns)}`).toHaveLength(1);
    expect(logged[0], 'warn 带着应答体里的换行').not.toMatch(/[\r\n]/);
  });
});

// OpenAI 风格的非流式应答从 choices 里取第一条；Ollama 的原生应答没有 choices
const choiceCalls = bodyCalls.filter(c => c.name !== 'llm-ollama');

describe('应答是 200 但不是对象，或 choices 缺失、不是数组或为空：同一句', () => {
  it.each(
    choiceCalls.flatMap(c =>
      [null, {}, { choices: null }, { choices: { 0: {} } }, { choices: [] }].map(body => ({
        ...c,
        body,
        shape: JSON.stringify(body),
      })),
    ),
  )('$name / $shape', async ({ plugin, config, provider, call, body }) => {
    const state = stubFetch();
    state.reply = () => Response.json(body);
    const { handle } = await start(plugin, config);

    expect(await messageOf(() => call.run(handle))).toBe(`${provider} 返回了空的 choices`);
  });
});

describe('带思考字段的请求被拒（400、422）：末尾一句先写条件，再写模型、档位与怎么改', () => {
  const TAIL = '：模型 m 不收这个字段时，在单模型能力覆盖里给它写不含 thinking 的能力；只是不认这个值时，改思考档位';
  /** 模型 m 能思考、用各家出厂的默认档位 */
  const thinking = [
    {
      name: 'llm-ollama',
      plugin: llmOllama,
      config: { baseUrl: 'http://127.0.0.1:11434', timeout: 30, modelCapabilities: 'm: chat,thinking' },
      provider: 'Ollama',
      level: 'on',
      tail: TAIL,
    },
    {
      name: 'llm-openai',
      plugin: llmOpenai,
      config: { apiKey: 'k', baseUrl: 'https://gw.invalid/v1', timeout: 30 },
      provider: 'LLM',
      level: 'medium',
      tail: `${TAIL}，或换思考档位的写法`,
    },
    {
      name: 'llm-deepseek',
      plugin: deepseek,
      config: { apiKey: 'k', baseUrl: 'https://gw.invalid', timeout: 30 },
      provider: 'DeepSeek',
      level: 'high',
      tail: TAIL,
    },
  ].flatMap(c => [CHAT, STREAM].map(call => ({ ...c, call, via: call.via })));

  it.each(thinking.flatMap(c => [400, 422].map(status => ({ ...c, status }))))('$name / $via / $status', async ({
    plugin,
    config,
    provider,
    call,
    level,
    tail,
    status,
  }) => {
    const state = stubFetch();
    state.reply = () => Response.json({ error: { message: 'upstream says no' } }, { status });
    const { handle } = await start(plugin, config);

    expect(await messageOf(() => call.run(handle))).toBe(
      `${provider} API 错误 (${status})；上游说明：upstream says no；如果是因为思考字段被拒（这次按档位「${level}」发了）${tail}`,
    );
  });

  it.each(thinking)('$name / $via / 401 等别的状态码不加', async ({ plugin, config, provider, call }) => {
    const state = stubFetch();
    state.reply = () => Response.json({ error: { message: 'upstream says no' } }, { status: 401 });
    const { handle } = await start(plugin, config);

    expect(await messageOf(() => call.run(handle))).toBe(
      `${provider} API 错误 (401)：密钥无效或没有权限；上游说明：upstream says no`,
    );
  });

  it('Ollama 音频路径：off 写了 reasoning_effort 时加，on 不写字段时不加', async () => {
    const state = stubFetch();
    state.reply = () => Response.json({ error: { message: 'upstream says no' } }, { status: 400 });
    const { handle } = await start(llmOllama, thinking[0].config);

    expect(await messageOf(() => handle.chat({ ...AUDIO_REQUEST, think: 'off' }))).toBe(
      `Ollama API 错误 (400)；上游说明：upstream says no；如果是因为思考字段被拒（这次按档位「off」发了）${TAIL}`,
    );
    expect(await messageOf(() => handle.chat(AUDIO_REQUEST))).toBe('Ollama API 错误 (400)；上游说明：upstream says no');
  });

  it('en 读者读到英文', async () => {
    const state = stubFetch();
    state.reply = () => Response.json({ error: { message: 'upstream says no' } }, { status: 400 });
    const { handle } = await start(deepseek, thinking[4].config);

    const err = await errorOf(() => handle.chat(REQUEST));
    expect(isTextError(err) && resolveText(err.text, ['en'])).toBe(
      'DeepSeek API error (400); upstream message: upstream says no; if the thinking fields were what got rejected (this request sent them for level “high”): when model m does not take them, give it capabilities without thinking in the per-model capability overrides; when it only rejects this value, edit the thinking levels',
    );
  });
});
