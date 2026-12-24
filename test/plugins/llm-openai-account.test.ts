import { createHash } from 'node:crypto';
import { connect, Server, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import type { ChatModelRequest, ChatStreamChunk, LLMModel, LLMUsageEvent } from '../../packages/api-llm/src/index.js';
import { IDLE_TIMEOUT_MAX_MS, isDenied, isTransient, LLMCapabilities, llm } from '../../packages/api-llm/src/index.js';
import { type NetworkProvider, network } from '../../packages/api-network/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import account from '../../packages/plugin-llm-openai-account/src/index.js';
import { fingerprint, resolveSource, type TextRef } from '../../packages/schema-i18n/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { pageHost, replyOf } from '../fixtures/page-host.js';
import { isListening } from '../helpers/net.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { skipRetryWaits } from '../helpers/retries.js';

// ════════════════════════════════════════════════════════════
// plugin-llm-openai-account 用 owner 的 OpenAI 账号（ChatGPT 订阅额度）调模型：在账号页登录（PKCE，回调到本机临时端口），
// 凭据存在私有目录、标成密钥，令牌快到期时先续期、存好再用，模型按账号的列表登记，请求走 Responses API（store: false、流式）。
// 全局 fetch 换成替身（网络服务的 fetchFixed 最终调它），按地址答令牌端点、模型列表、Responses 与吊销；浏览器回调用真的 fetch
// 打到插件开的本机端口。页面用 webui-server 的真实登记表（pageHost），存储用内存替身。
// ════════════════════════════════════════════════════════════

const realFetch = globalThis.fetch;
const CRED = 'pluginData:/llm-openai-account/credentials.json';
const AUTH = 'https://auth.openai.com/api/accounts';
const PAGE = 'openai-account';

type Sent = {
  url: string;
  method: string;
  headers: Headers;
  json?: Record<string, unknown>;
  form?: Record<string, string>;
  signal?: AbortSignal;
};

const apps: App[] = [];
const restore: Array<() => void> = [];
afterEach(async () => {
  for (const undo of restore.splice(0)) undo();
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** 不验签的 id_token：插件直接从令牌端点经 TLS 拿到它，只核 nonce、aud 与 sub */
const idToken = (claims: Record<string, unknown>) =>
  `${[{ alg: 'RS256' }, claims].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.')}.sig`;

const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';

/** 已登录的凭据：access 还有一小时 */
function signedIn() {
  return {
    clientId: 'oaiapp_saved',
    hostId: 'urn:uuid:00000000-0000-4000-8000-000000000001',
    email: 'owner@example.com',
    session: { accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: Date.now() + 3600_000 },
  };
}

const MODEL = {
  slug: 'gpt-a',
  display_name: 'GPT-A',
  visibility: 'list',
  context_window: 272000,
  input_modalities: ['text', 'image'],
  default_reasoning_level: 'medium',
  supported_reasoning_levels: [
    { effort: 'low' },
    { effort: 'medium' },
    { effort: 'high' },
    { effort: 'xhigh' },
    { effort: 'ultra' },
    { effort: 'persistent' },
  ],
};
const MODELS = [
  MODEL,
  { ...MODEL, slug: 'gpt-hidden', visibility: 'hide' },
  { ...MODEL, slug: 'gpt-text', input_modalities: ['text'], supported_reasoning_levels: [], context_window: 128000 },
  { ...MODEL, slug: 'gpt-broken', context_window: 'big' },
];

/** 一个流式事件写成 SSE */
const sse = (list: Array<Record<string, unknown>>) =>
  new Response(list.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });

const USAGE = {
  input_tokens: 20,
  input_tokens_details: { cached_tokens: 8, cache_write_tokens: 4 },
  output_tokens: 5,
  output_tokens_details: { reasoning_tokens: 2 },
  total_tokens: 25,
};

/** 一次只有文字的回复：前面一条推理条目，文字分段流出；中间夹一个文档没列的事件 */
function textReply(parts: string[], usage: Record<string, unknown> = USAGE) {
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], content: [], encrypted_content: 'enc' };
  const message = {
    type: 'message',
    id: 'msg_1',
    role: 'assistant',
    status: 'completed',
    phase: 'final_answer',
    content: [{ type: 'output_text', text: parts.join(''), annotations: [] }],
  };
  return [
    { type: 'response.created', response: { status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...reasoning, encrypted_content: undefined } },
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.output_item.added', output_index: 1, item: { ...message, content: [] } },
    ...parts.map(delta => ({ type: 'response.output_text.delta', output_index: 1, delta })),
    { type: 'response.metadata', metadata: {} },
    { type: 'response.output_item.done', output_index: 1, item: message },
    { type: 'response.completed', response: { status: 'completed', output: [reasoning, message], usage } },
  ];
}

/** 一次调一个工具的回复：参数分段流出 */
function callReply(name: string, chunks: string[]) {
  const call = {
    type: 'function_call',
    id: 'fc_1',
    call_id: 'call_1',
    name,
    arguments: chunks.join(''),
    status: 'completed',
  };
  return [
    { type: 'response.created', response: { status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
    ...chunks.map(delta => ({ type: 'response.function_call_arguments.delta', output_index: 0, delta })),
    { type: 'response.function_call_arguments.done', output_index: 0, arguments: chunks.join('') },
    { type: 'response.output_item.done', output_index: 0, item: call },
    { type: 'response.completed', response: { status: 'completed', output: [call], usage: USAGE } },
  ];
}

const encoder = new TextEncoder();
const frame = (e: Record<string, unknown>) =>
  encoder.encode(`event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`);

/** 逐段隔 gap 毫秒写出；请求被中止时流随之报错（像真的连接那样），调用方不读了时停下 */
function paced(list: Array<Record<string, unknown>>, gap: number, signal?: AbortSignal): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      try {
        for (const e of list) {
          await sleep(gap);
          controller.enqueue(frame(e));
        }
        controller.close();
      } catch {}
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

/** 服务端停顿期间只发的保活事件：隔 100 毫秒写出时共 1.2 秒 */
const KEEPALIVES = Array.from({ length: 12 }, (_, i) => ({ type: 'keepalive', sequence_number: i }));

/** 写出开头一段就停住，直到请求被中止 */
function stalled(signal?: AbortSignal): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(frame({ type: 'response.created', response: { status: 'in_progress' } }));
      signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

/** 应答头与半截正文之后连接断开 */
const broken = () =>
  new Response(
    new ReadableStream<Uint8Array>({
      start: controller => controller.enqueue(encoder.encode('{"access_')),
      pull: controller => controller.error(new TypeError('terminated')),
    }),
  );

/** 一直不应答，请求被中止时按中止原因失败 */
const held = (sent: Sent) =>
  new Promise<Response>((_, reject) => sent.signal?.addEventListener('abort', () => reject(sent.signal?.reason)));

/** 令牌端点的应答 */
const tokenBody = (over: Record<string, unknown> = {}) => ({
  access_token: 'at-2',
  refresh_token: 'rt-2',
  id_token: idToken({ iss: 'https://auth.openai.com', aud: 'oaiapp_saved', sub: 'user-1', email: 'owner@example.com' }),
  token_type: 'Bearer',
  expires_in: 3600,
  scope: SCOPES,
  ...over,
});

/** 全局 fetch 的替身：按地址分给 state 上的各个应答；每个请求记进 sent，timeline 记请求与写盘的先后 */
function stubFetch(timeline: string[]) {
  const sent: Sent[] = [];
  const state = {
    token: (_sent: Sent): Response | Promise<Response> => Response.json(tokenBody()),
    models: (_sent: Sent): Response | Promise<Response> => Response.json({ models: MODELS }),
    reply: (_sent: Sent): Response | Promise<Response> => sse(textReply(['好'])),
    revoke: (): Response => new Response(null, { status: 200 }),
    openid: (_sent: Sent): Response | Promise<Response> =>
      Response.json({ revocation_endpoint: 'https://auth.openai.com/oauth/revoke' }),
    image: (_sent: Sent): Response | Promise<Response> =>
      new Response(Buffer.from('png'), { headers: { 'content-type': 'image/png' } }),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = init?.body;
      const record: Sent = {
        url,
        method: init?.method ?? 'GET',
        headers,
        ...(init?.signal ? { signal: init.signal } : {}),
        ...(body instanceof URLSearchParams
          ? { form: Object.fromEntries(body) }
          : typeof body === 'string'
            ? { json: JSON.parse(body) }
            : {}),
      };
      sent.push(record);
      if (url === `${AUTH}/oauth/token`) {
        timeline.push(`token:${record.form?.grant_type}`);
        return state.token(record);
      }
      if (url === 'https://api.openai.com/v1/models') return state.models(record);
      if (url === 'https://api.openai.com/v1/responses') {
        timeline.push(`responses:${headers.get('authorization')}`);
        return state.reply(record);
      }
      if (url === 'https://auth.openai.com/.well-known/openid-configuration') return state.openid(record);
      if (url === 'https://auth.openai.com/oauth/revoke') return state.revoke();
      if (url === 'http://192.0.2.2/cat.png') return state.image(record);
      throw new Error(`替身没有这个地址: ${url}`);
    }),
  );
  return { sent, state };
}

async function start(
  opts: {
    credentials?: unknown;
    config?: Record<string, unknown>;
    holdWrites?: Promise<void>;
    /** 读凭据文件时抛这个错 */
    failRead?: Error;
    /** 写凭据文件之前问一次：为 true 时这次写报磁盘满 */
    failWrite?: () => boolean;
    /** 起来时不提供 WebUI，之后由交回的 provideWebui 提供 */
    withoutWebui?: boolean;
    /** 插件起来之前改替身的应答 */
    answers?: (state: ReturnType<typeof stubFetch>['state']) => void;
  } = {},
) {
  const timeline: string[] = [];
  const fetchStub = stubFetch(timeline);
  opts.answers?.(fetchStub.state);
  const hub = new LogHub();
  const logs: Array<{ level: string; message: string }> = [];
  hub.onEntry(entry => void logs.push({ level: entry.level, message: entry.message }));
  const app = new App({ logger: new DefaultLogger('app', 'debug', hub) });
  apps.push(app);
  provideEvents(app);
  await registerNetwork(app, { policy: { trustedHosts: ['192.0.2.2'] } });
  const files: MemoryFiles = new Map();
  if (opts.credentials) files.set(CRED, JSON.stringify(opts.credentials));
  const base = memoryStorage(files);
  const writes: Array<{ uri: string; secret?: boolean }> = [];
  const spied: StorageService = {
    ...base,
    async readFile(...args: Parameters<StorageService['readFile']>) {
      if (opts.failRead && args[0] === CRED) throw opts.failRead;
      return base.readFile(...args);
    },
    async writeFile(uri, data, options) {
      writes.push({ uri, secret: options?.secret });
      timeline.push(`write:${uri}`);
      await opts.holdWrites;
      if (opts.failWrite?.()) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      return base.writeFile(uri, data, options);
    },
  };
  const host = app.bind({ provide });
  host.provide.use(storage, spied);
  const pages = pageHost();
  restore.push(pages.dispose);
  const provideWebui = () => host.provide.use(webuiServer, pages.service);
  if (!opts.withoutWebui) provideWebui();
  await app.plugins.register(account, opts.config ?? {});
  const bound = app.bind({ services, events });
  const usages: LLMUsageEvent[] = [];
  bound.events.use.on('llm:usage', usage => void usages.push(usage));
  const entries = () => bound.services.use.all(llm);
  const handles = () => entries().map(entry => entry.instance);
  const stored = () => {
    const raw = files.get(CRED);
    return raw === undefined ? undefined : JSON.parse(String(raw));
  };
  return { app, ...fetchStub, timeline, logs, usages, entries, handles, pages, provideWebui, writes, stored };
}

async function collect(handle: LLMModel, request: ChatModelRequest): Promise<ChatStreamChunk[]> {
  if (!handle.chatStream) throw new Error('没有 chatStream');
  const chunks: ChatStreamChunk[] = [];
  for await (const chunk of handle.chatStream(request)) chunks.push(chunk);
  return chunks;
}

async function outcome<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  return promise.then(
    value => ({ value }),
    error => ({ error }),
  );
}

/** 插件起来之后把时钟拨后 56 分钟：一小时的 access 离到期只剩 4 分钟，下一次请求之前要续期 */
function expireSoon() {
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
  vi.setSystemTime(Date.now() + 56 * 60_000);
}

/** 竞争用例：给另一边先走的机会，等到 reached 成立或过了 300 毫秒（另一边该排队时，修好的代码里它走不到，等满时限） */
async function letOtherSideRun(reached: () => boolean): Promise<void> {
  await vi.waitFor(() => expect(reached()).toBe(true), { timeout: 300, interval: 10 }).catch(() => {});
}

const ASK: ChatModelRequest = { messages: [{ role: 'user', content: '在吗' }] };
const doneOf = (chunks: ChatStreamChunk[]) => chunks.find(chunk => chunk.done);
const textOf = (chunks: ChatStreamChunk[]) => chunks.map(chunk => chunk.contentDelta ?? '').join('');
const responsesOf = (sent: Sent[]) => sent.filter(s => s.url.endsWith('/v1/responses'));
const first = (handles: LLMModel[]) => {
  const handle = handles.find(h => h.id === 'gpt-a');
  if (!handle) throw new Error('没有登记出 gpt-a');
  return handle;
};

/** 模型条目的刷新（重取账号的模型列表）：经它触发续期时不套重发，直接看到续期报的错 */
function refreshOf(handle: LLMModel) {
  if (!handle.refresh) throw new Error('没有 refresh');
  return handle.refresh();
}

/** 页面数据里的文字对象按原文渲染，给断言用 */
const plain = (value: unknown): unknown =>
  typeof value === 'object' && value !== null && 'key' in value ? resolveSource(value as TextRef) : value;

/** 账号页的状态块：名称 → 值（文字对象按原文渲染；状态单元格取它的文字） */
async function statusOf(pages: ReturnType<typeof pageHost>): Promise<Record<string, unknown>> {
  const items = await pages.data<Array<{ label: unknown; value: unknown }>>(PAGE, 'openaiAccountStatus');
  return Object.fromEntries(
    items.map(item => {
      const value =
        typeof item.value === 'object' && item.value !== null && 'text' in item.value
          ? plain((item.value as { text: unknown }).text)
          : plain(item.value);
      return [String(plain(item.label)), value];
    }),
  );
}

/** 点「登录」（action 给 openaiSwitchAccount 时点「换一个账号登录」），从页面上的链接取出授权地址 */
async function signIn(pages: ReturnType<typeof pageHost>, action = 'openaiSignIn'): Promise<URL> {
  const reply = await pages.act(PAGE, action);
  expect(reply.status).toBe(200);
  expect(String(plain(replyOf(reply)))).toContain('10 分钟内有效');
  const markdown = String(plain(await pages.data(PAGE, 'openaiSignInLink')));
  const link = /\[Continue with ChatGPT\]\((https:[^)]+)\)/.exec(markdown)?.[1];
  if (!link) throw new Error(`页面上没有登录链接：${markdown}`);
  return new URL(link);
}

/** 之后开的监听都记下来（插件经网络服务开回调口，最终调到 net.Server 的 listen） */
function watchServers(): Server[] {
  const servers: Server[] = [];
  const listen = Server.prototype.listen;
  const spy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
    servers.push(this);
    return (listen as (...a: unknown[]) => Server).apply(this, args);
  });
  restore.push(() => spy.mockRestore());
  return servers;
}

/** 浏览器带着授权结果回到本机回调口 */
function callback(authorize: URL, params: Record<string, string>): Promise<Response> {
  const redirect = authorize.searchParams.get('redirect_uri') ?? '';
  return realFetch(`${redirect}?${new URLSearchParams(params)}`);
}

/** 往回调口写一个原样的请求行，交回应答的首行；2 秒没应答就断开、交回空串 */
function rawRequest(port: number, target: string): Promise<string> {
  return new Promise(resolve => {
    let data = '';
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    const timer = setTimeout(() => socket.destroy(), 2000);
    socket.on('data', chunk => {
      data += chunk.toString();
    });
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(data.split('\r\n')[0] ?? '');
    });
    socket.on('error', () => {});
  });
}

describe('登记模型', () => {
  it('已登录：按账号的模型列表登记，只登记列出来的、按列表顺序；上下文、看图、推理档位取列表里的', async () => {
    const { handles, sent } = await start({ credentials: signedIn() });

    const list = sent.find(s => s.url === 'https://api.openai.com/v1/models');
    expect(list?.headers.get('authorization')).toBe('Bearer at-1');
    expect(handles().map(h => h.id)).toEqual(['gpt-a', 'gpt-text']);
    const [a, text] = handles();
    expect(a.contextLength).toBe(272000);
    expect(a.capabilities).toEqual([
      LLMCapabilities.Chat,
      LLMCapabilities.ToolCalling,
      LLMCapabilities.Streaming,
      LLMCapabilities.Vision,
      LLMCapabilities.Thinking,
    ]);
    // 只收由浅到深的档位：ultra、persistent 不是深浅档，不收；后台用最浅的一档
    expect(a.thinking?.levels.map(level => level.id)).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(a.thinking?.default).toBe('medium');
    expect(a.thinking?.background).toBe('low');
    expect(text.contextLength).toBe(128000);
    expect(text.capabilities).toEqual([LLMCapabilities.Chat, LLMCapabilities.ToolCalling, LLMCapabilities.Streaming]);
    expect(text.thinking).toBeUndefined();
  });

  it('模型报的默认档不在深浅档里：默认档取第一档', async () => {
    const { handles } = await start({
      credentials: signedIn(),
      answers: state => {
        state.models = () => Response.json({ models: [{ ...MODEL, default_reasoning_level: 'ultra' }] });
      },
    });

    expect(first(handles()).thinking?.default).toBe('low');
  });

  it('上下文长度不是正整数的模型不登记，记一条告警', async () => {
    const { handles, logs } = await start({ credentials: signedIn() });

    expect(handles().map(h => h.id)).not.toContain('gpt-broken');
    expect(logs.some(log => log.level === 'warn' && log.message.includes('gpt-broken'))).toBe(true);
  });

  it('没登录：插件照常运行，不登记模型，账号页写还没登录', async () => {
    const { handles, sent, pages } = await start();

    expect(handles()).toEqual([]);
    expect(sent).toEqual([]);
    expect((await statusOf(pages)).状态).toBe('还没登录');
    expect(await pages.data(PAGE, 'openaiSignInLink')).toMatchObject({ key: 'signInHint' });
  });

  it('刷新模型列表：按账号现在的列表增删条目', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.models = () => Response.json({ models: [{ ...MODEL, slug: 'gpt-new' }, MODEL] });

    const diff = await refreshOf(first(handles()));

    expect(diff).toEqual({ added: ['gpt-new'], removed: ['gpt-text'], total: 2 });
    expect(
      handles()
        .map(h => h.id)
        .sort(),
    ).toEqual(['gpt-a', 'gpt-new']);
  });

  it('条目 id 是「实例 id/模型 id」，名称写明是 ChatGPT 订阅的', async () => {
    const { entries } = await start({ credentials: signedIn() });

    expect(entries().map(entry => [entry.contextId, entry.label])).toEqual([
      ['@aalis/plugin-llm-openai-account/gpt-a', 'OpenAI (ChatGPT) / gpt-a'],
      ['@aalis/plugin-llm-openai-account/gpt-text', 'OpenAI (ChatGPT) / gpt-text'],
    ]);
  });

  describe('取不到模型列表', () => {
    /** 假的 setTimeout：后台再取的等待由 pass 推过去，推完让只等内存里应答的工作做完 */
    const fakeWaits = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    async function pass(ms: number) {
      await vi.advanceTimersByTimeAsync(ms);
      for (let i = 0; i < 20; i++) await macrotask();
    }
    const noticesOf = (pages: ReturnType<typeof pageHost>) =>
      pages.notices().map(({ title, detail }) => ({ title: plain(title), detail: plain(detail) }));
    const listsOf = (sent: Sent[]) => sent.filter(s => s.url.endsWith('/v1/models'));
    const warnsOf = (logs: Array<{ level: string; message: string }>) =>
      logs.filter(log => log.level === 'warn').map(log => log.message);
    const NONE = '没有。原因在「需要处理」里';

    it.each<[string, () => Response, string]>([
      ['5xx', () => new Response('down', { status: 500 }), 'OpenAI 服务出错（500）；上游说明：down'],
      ['429', () => new Response('slow down', { status: 429 }), '请求太频繁（429）'],
      ['读到一半断开', broken, '没收全 OpenAI 的应答：terminated'],
      [
        '连不上',
        () => {
          throw new TypeError('fetch failed', { cause: new Error('connect ETIMEDOUT 192.0.2.1:443') });
        },
        '没收全 OpenAI 的应答：fetch failed ← connect ETIMEDOUT 192.0.2.1:443',
      ],
    ])('启动时%s：插件照常运行、发提示说在后台再取，隔 2 秒再取到就登记、撤回提示，只记一条告警', async (_, models, reason) => {
      fakeWaits();
      const { app, handles, logs, pages, sent, state } = await start({
        credentials: signedIn(),
        answers: state => (state.models = models),
      });

      expect(app.plugins.getPlugin(account.name)?.state).toBe('active');
      expect(handles()).toEqual([]);
      expect(noticesOf(pages)).toEqual([
        {
          title: '还没取到模型列表',
          detail: expect.stringContaining(`插件会在后台再取，取到就能用。原因：`),
        },
      ]);
      expect(noticesOf(pages)[0].detail).toContain(reason);
      expect((await statusOf(pages)).可用模型).toBe(NONE);
      expect(warnsOf(logs)).toEqual([expect.stringContaining(reason)]);

      await pass(2_000);
      expect(listsOf(sent)).toHaveLength(2);
      expect(warnsOf(logs)).toHaveLength(1);
      state.models = () => Response.json({ models: [MODEL] });
      await pass(4_000);
      expect(handles().map(h => h.id)).toEqual(['gpt-a']);
      expect(noticesOf(pages)).toEqual([]);
      expect((await statusOf(pages)).可用模型).toEqual(['gpt-a']);
      await pass(600_000);
      expect(listsOf(sent)).toHaveLength(3);
      expect(warnsOf(logs)).toHaveLength(1);
    });

    it.each<[string, () => Response, string]>([
      ['回 403', () => new Response('no', { status: 403 }), 'OpenAI 拒绝了请求（403）'],
      ['形状不对', () => Response.json({ data: [] }), '账号的模型列表认不出'],
      ['不是 JSON', () => new Response('<html>'), '账号的模型列表认不出'],
    ])('启动时%s：插件照常运行，提示说不再自动取，不在后台再取', async (_, models, reason) => {
      fakeWaits();
      const { app, handles, logs, pages, sent } = await start({
        credentials: signedIn(),
        answers: state => (state.models = models),
      });

      expect(app.plugins.getPlugin(account.name)?.state).toBe('active');
      expect(handles()).toEqual([]);
      expect(noticesOf(pages)).toEqual([
        { title: '还没取到模型列表', detail: expect.stringMatching(/^不再自动取，按原因处理后重载本插件。原因：/) },
      ]);
      expect(noticesOf(pages)[0].detail).toContain(reason);
      expect(warnsOf(logs)).toEqual([expect.stringContaining(reason)]);
      await pass(600_000);
      expect(listsOf(sent)).toHaveLength(1);
    });

    it('回 401：按这一枚被拒的令牌续一次期，拿换来的再取一次就登记，不发提示', async () => {
      const { handles, logs, pages, sent } = await start({
        credentials: signedIn(),
        answers: state => {
          const { models } = state;
          state.models = request =>
            request.headers.get('authorization') === 'Bearer at-1'
              ? new Response('', { status: 401 })
              : models(request);
        },
      });

      expect(listsOf(sent).map(s => s.headers.get('authorization'))).toEqual(['Bearer at-1', 'Bearer at-2']);
      expect(sent.filter(s => s.form?.grant_type === 'refresh_token')).toHaveLength(1);
      expect(handles().map(h => h.id)).toEqual(['gpt-a', 'gpt-text']);
      expect(noticesOf(pages)).toEqual([]);
      expect(warnsOf(logs).filter(message => message.includes('模型信息没取全'))).toEqual([]);
    });

    it('续期之后仍是 401：不再续，提示去重新登录，不在后台再取', async () => {
      fakeWaits();
      const { pages, sent } = await start({
        credentials: signedIn(),
        answers: state => (state.models = () => new Response('', { status: 401 })),
      });

      expect(noticesOf(pages)[0].detail).toContain('登录凭据没被接受（401）：去「OpenAI 账号」页重新登录');
      await pass(600_000);
      expect(listsOf(sent)).toHaveLength(2);
      expect(sent.filter(s => s.form?.grant_type === 'refresh_token')).toHaveLength(1);
    });

    it('启动时没取到、再取到之后退出，重新登录好时又取不到：登录照样算数，又在后台再取，取到时登记', async () => {
      fakeWaits();
      const { handles, pages, state } = await start({
        credentials: signedIn(),
        answers: state => (state.models = () => new Response('down', { status: 503 })),
      });
      state.models = () => Response.json({ models: [MODEL] });
      await pass(2_000);
      expect(handles().map(h => h.id)).toEqual(['gpt-a']);
      await pages.act(PAGE, 'openaiSignOut');
      expect(handles()).toEqual([]);

      const authorize = await signIn(pages);
      const q = Object.fromEntries(authorize.searchParams);
      state.token = () =>
        Response.json(
          tokenBody({
            id_token: idToken({ iss: 'https://auth.openai.com', aud: 'oaiapp_saved', sub: 'user-1', nonce: q.nonce }),
          }),
        );
      state.models = () => new Response('down', { status: 503 });
      const res = await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_saved' });

      expect(res.status).toBe(200);
      expect((await statusOf(pages)).状态).toBe('已登录');
      expect(noticesOf(pages)).toHaveLength(1);
      state.models = () => Response.json({ models: [MODEL] });
      await pass(2_000);
      expect(handles().map(h => h.id)).toEqual(['gpt-a']);
      expect(noticesOf(pages)).toEqual([]);
    });

    it('等着再取时换账号、又取不到：只有一处在等，取到就停', async () => {
      fakeWaits();
      const { handles, pages, sent, state } = await start({
        credentials: signedIn(),
        answers: state => (state.models = () => new Response('down', { status: 503 })),
      });
      const authorize = await signIn(pages, 'openaiSwitchAccount');
      const q = Object.fromEntries(authorize.searchParams);
      state.token = () =>
        Response.json(
          tokenBody({
            id_token: idToken({ iss: 'https://auth.openai.com', aud: 'oaiapp_other', sub: 'user-2', nonce: q.nonce }),
          }),
        );
      await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_other' });
      expect(listsOf(sent)).toHaveLength(2);

      await pass(2_000);
      expect(listsOf(sent)).toHaveLength(3);
      state.models = () => Response.json({ models: [MODEL] });
      await pass(4_000);
      expect(listsOf(sent)).toHaveLength(4);
      expect(handles().map(h => h.id)).toEqual(['gpt-a']);
      await pass(600_000);
      expect(listsOf(sent)).toHaveLength(4);
    });

    it('等着再取时退出登录：提示撤回，不再拿令牌取列表', async () => {
      fakeWaits();
      const { handles, pages, sent } = await start({
        credentials: signedIn(),
        answers: state => (state.models = () => new Response('down', { status: 503 })),
      });
      expect((await pages.act(PAGE, 'openaiSignOut')).status).toBe(200);

      expect(noticesOf(pages)).toEqual([]);
      await pass(600_000);
      expect(listsOf(sent)).toHaveLength(1);
      expect(handles()).toEqual([]);
    });

    it('等着再取时停用：不留定时器，不再取，提示随之撤下', async () => {
      fakeWaits();
      const { app, pages, sent } = await start({
        credentials: signedIn(),
        answers: state => (state.models = () => new Response('down', { status: 503 })),
      });
      // 先让网页那边合并推送的短定时器走完，留下的只有再取的等待
      await pass(1_000);
      expect(vi.getTimerCount()).toBe(1);
      await app.plugins.disable(account.name);

      expect(vi.getTimerCount()).toBe(0);
      expect(noticesOf(pages)).toEqual([]);
      await pass(600_000);
      expect(listsOf(sent)).toHaveLength(1);
    });
  });

  it('起来途中取模型列表时插件停用：这次激活按中止结束，不记告警，也不登记账号页', async () => {
    const { app, logs, pages } = await start({
      credentials: signedIn(),
      answers: state => {
        state.models = request => {
          const response = held(request);
          void apps.at(-1)?.plugins.disable(account.name);
          return response;
        };
      },
    });

    await vi.waitFor(() => expect(app.plugins.getPlugin(account.name)?.state).toBe('disabled'));
    expect(logs.filter(log => log.level === 'warn' || log.level === 'error')).toEqual([]);
    expect(pages.pages()).toEqual([]);
  });

  it('WebUI 不在：插件照常起来、已登录的照常登记模型；WebUI 之后上线时「OpenAI 账号」页随之出现', async () => {
    const { app, handles, pages, provideWebui } = await start({ credentials: signedIn(), withoutWebui: true });

    expect(app.plugins.getPlugin(account.name)?.state).toBe('active');
    expect(handles().map(h => h.id)).toEqual(['gpt-a', 'gpt-text']);
    provideWebui();
    await vi.waitFor(async () => expect((await statusOf(pages)).状态).toBe('已登录'));
  });

  it('刷新模型列表途中插件停用：取回的列表不再登记，刷新不报成功', async () => {
    const { app, entries, state, sent, logs } = await start({ credentials: signedIn() });
    let release = () => {};
    const gate = new Promise<void>(r => (release = r));
    state.models = () => gate.then(() => Response.json({ models: [{ ...MODEL, slug: 'gpt-new' }] }));
    const handle = first(entries().map(entry => entry.instance));
    const before = sent.length;
    const logged = logs.length;
    const refreshed = outcome(refreshOf(handle));
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(before));

    await app.plugins.disable(account.name);
    release();

    expect((await refreshed).value).toBeUndefined();
    expect(entries()).toEqual([]);
    expect(logs.slice(logged).filter(entry => entry.level === 'warn')).toEqual([]);
  });
});

describe('请求体', () => {
  it('流式发到 /v1/responses：带令牌与模型，store 关掉，默认档位，不发采样与输出上限', async () => {
    const { handles, sent } = await start({ credentials: signedIn() });

    await collect(first(handles()), {
      messages: [
        { role: 'system', content: '你是 Aalis' },
        { role: 'user', content: '在吗' },
      ],
      temperature: 0.3,
      maxTokens: 500,
    });

    const [request] = responsesOf(sent);
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe('Bearer at-1');
    expect(request.json).toEqual({
      model: 'gpt-a',
      input: [
        { role: 'developer', content: '你是 Aalis' },
        { role: 'user', content: '在吗' },
      ],
      reasoning: { effort: 'medium' },
      include: ['reasoning.encrypted_content'],
      store: false,
      stream: true,
    });
  });

  it('会话的编号写在 session-id 头里：同一个会话重启之后也一样，别的会话、别的机器不一样，不带会话 id 本身', async () => {
    const saved = signedIn();
    const idOf = async (credentials: ReturnType<typeof signedIn>, sessionId?: string) => {
      const { handles, sent } = await start({ credentials });
      await collect(first(handles()), { ...ASK, sessionId });
      return responsesOf(sent)[0].headers.get('session-id');
    };
    const id = await idOf(saved, 'onebot:10000:private:20001');

    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await idOf(saved, 'onebot:10000:private:20001')).toBe(id);
    expect(await idOf(saved, 'onebot:10000:private:20002')).not.toBe(id);
    expect(await idOf({ ...saved, hostId: 'urn:uuid:other' }, 'onebot:10000:private:20001')).not.toBe(id);
    expect(await idOf(saved)).toBeNull();
  });

  it('系统消息都写成 developer，留在原处；图片内联成 data URL（网址形式的经网络服务取回）', async () => {
    const { handles, sent } = await start({ credentials: signedIn() });

    await collect(first(handles()), {
      messages: [
        { role: 'user', content: '看图', images: ['data:image/png;base64,AAAA', 'http://192.0.2.2/cat.png'] },
        { role: 'system', content: '本轮材料' },
      ],
    });

    expect(responsesOf(sent)[0].json?.input).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: '看图' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
          { type: 'input_image', image_url: `data:image/png;base64,${Buffer.from('png').toString('base64')}` },
        ],
      },
      { role: 'developer', content: '本轮材料' },
    ]);
  });

  it('工具写成顶层函数工具，不收严格模式的写 strict: false', async () => {
    const { handles, sent } = await start({ credentials: signedIn() });
    const parameters = { type: 'object' as const, properties: { city: { type: 'string' } } };

    await collect(first(handles()), {
      ...ASK,
      tools: [
        { type: 'function', function: { name: 'weather', description: '查天气', parameters } },
        { type: 'function', function: { name: 'exact', description: '严格', parameters, strict: true } },
      ],
    });

    expect(responsesOf(sent)[0].json?.tools).toEqual([
      { type: 'function', name: 'weather', description: '查天气', parameters, strict: false },
      { type: 'function', name: 'exact', description: '严格', parameters, strict: true },
    ]);
  });

  it('请求带 toolChoice none 与工具时写 tool_choice: none；不带 toolChoice、或没带工具时不写', async () => {
    const { handles, sent } = await start({ credentials: signedIn() });
    const tools: ChatModelRequest['tools'] = [
      {
        type: 'function',
        function: { name: 'weather', description: '查天气', parameters: { type: 'object', properties: {} } },
      },
    ];

    await collect(first(handles()), { ...ASK, tools, toolChoice: 'none' });
    await collect(first(handles()), { ...ASK, tools });
    await collect(first(handles()), { ...ASK, toolChoice: 'none' });

    const [chosen, plain, toolless] = responsesOf(sent).map(s => s.json);
    expect(chosen?.tool_choice).toBe('none');
    expect(chosen?.tools).toHaveLength(1);
    expect(plain).not.toHaveProperty('tool_choice');
    expect(toolless).not.toHaveProperty('tool_choice');
  });

  it('历史：带本插件 replay 的回复原样放回，别的回复写成文字与函数调用，工具结果写成 function_call_output', async () => {
    const { handles, sent } = await start({ credentials: signedIn() });
    const items = [
      { type: 'reasoning', id: 'rs_9', summary: [], content: [], encrypted_content: 'enc9' },
      { type: 'function_call', id: 'fc_9', call_id: 'call_9', name: 'weather', arguments: '{}', status: 'completed' },
    ];

    await collect(first(handles()), {
      messages: [
        { role: 'user', content: '一' },
        { role: 'assistant', content: '', replay: { format: 'openai-responses:oaiapp_saved', data: items } },
        { role: 'tool', toolCallId: 'call_9', content: '晴' },
        {
          role: 'assistant',
          content: '我再查',
          toolCalls: [{ id: 'call_8', type: 'function', function: { name: 'weather', arguments: '{"city":"杭州"}' } }],
          replay: { format: 'someone-else', data: [] },
        },
        { role: 'tool', toolCallId: 'call_8', content: '雨' },
      ],
    });

    expect(responsesOf(sent)[0].json?.input).toEqual([
      { role: 'user', content: '一' },
      ...items,
      { type: 'function_call_output', call_id: 'call_9', output: '晴' },
      { role: 'assistant', content: '我再查' },
      { type: 'function_call', call_id: 'call_8', name: 'weather', arguments: '{"city":"杭州"}' },
      { type: 'function_call_output', call_id: 'call_8', output: '雨' },
    ]);
  });

  it('请求带的档位照用；模型没有的档位拒绝、不发请求', async () => {
    const { handles, sent } = await start({ credentials: signedIn() });

    await collect(first(handles()), { ...ASK, think: 'xhigh' });
    const refused = await outcome(collect(first(handles()), { ...ASK, think: 'ultra' }));

    expect(responsesOf(sent).map(s => s.json?.reasoning)).toEqual([{ effort: 'xhigh' }]);
    expect(String(refused.error)).toContain('ultra');
  });

  it('图片：不收的格式丢掉并告警；要求必须带图时一张都没留下就不发请求', async () => {
    const { handles, sent, logs } = await start({ credentials: signedIn() });
    const withBmp: ChatModelRequest = {
      messages: [{ role: 'user', content: '看图', images: ['data:image/bmp;base64,AAAA'] }],
    };

    await collect(first(handles()), withBmp);
    const { error } = await outcome(collect(first(handles()), { ...withBmp, requireImages: true }));

    expect(responsesOf(sent)[0].json?.input).toEqual([{ role: 'user', content: '看图' }]);
    expect(logs.some(log => log.level === 'warn' && log.message.includes('不收这种图片'))).toBe(true);
    expect(String(error)).toContain('图片全部获取失败（共 1 张）');
    expect(responsesOf(sent)).toHaveLength(1);
  });

  it('要求必须带图时按整个请求判：一条消息的图都没留下、别的消息留下了，照样发；全部消息的都没留下才不发', async () => {
    const { handles, sent } = await start({ credentials: signedIn() });
    const look = (image: string) => ({ role: 'user' as const, content: '看图', images: [image] });
    const bmp = look('data:image/bmp;base64,AAAA');
    const png = look('data:image/png;base64,AAAA');

    await collect(first(handles()), { messages: [bmp, png], requireImages: true });
    await collect(first(handles()), { messages: [{ ...png, content: '' }], requireImages: true });
    const { error } = await outcome(collect(first(handles()), { messages: [bmp, bmp], requireImages: true }));

    expect(responsesOf(sent)).toHaveLength(2);
    expect(responsesOf(sent)[1].json?.input).toEqual([
      { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
    ]);
    expect(responsesOf(sent)[0].json?.input).toEqual([
      { role: 'user', content: '看图' },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: '看图' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
        ],
      },
    ]);
    expect(String(error)).toContain('图片全部获取失败（共 2 张）');
  });
});

describe('流式回复', () => {
  it('文字逐段交出；done 带结束原因、用量与原样带回的输出条目，用量另报 llm:usage', async () => {
    const { handles, state, usages } = await start({ credentials: signedIn() });
    state.reply = () => sse(textReply(['你', '好']));

    const chunks = await collect(first(handles()), ASK);

    expect(chunks.filter(c => c.contentDelta).map(c => c.contentDelta)).toEqual(['你', '好']);
    const done = doneOf(chunks);
    expect(done).toMatchObject({
      finishReason: 'stop',
      usage: {
        promptTokens: 20,
        completionTokens: 5,
        totalTokens: 25,
        cachedPromptTokens: 8,
        cacheWritePromptTokens: 4,
        reasoningTokens: 2,
      },
      replay: {
        format: 'openai-responses:oaiapp_saved',
        data: [
          { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc' },
          { type: 'message', id: 'msg_1', content: [{ type: 'output_text', text: '你好' }] },
        ],
      },
    });
    expect(done?.toolCalls).toBeUndefined();
    expect(usages).toHaveLength(1);
  });

  it('推理条目不给文字：条目开始与结束各交出一次 hiddenReasoning，排在正文之前', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = () => sse(textReply(['你', '好']));

    const chunks = await collect(first(handles()), ASK);

    expect(
      chunks.flatMap(c => [
        ...(c.hiddenReasoning ? [`思考${c.hiddenReasoning}`] : []),
        ...(c.contentDelta ? [`正文 ${c.contentDelta}`] : []),
        ...(c.done ? ['done'] : []),
      ]),
    ).toEqual(['思考start', '思考end', '正文 你', '正文 好', 'done']);
  });

  it('函数调用：边生成边报进度，done 带工具调用、结束原因为 tool_calls', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = () => sse(callReply('weather', ['{"ci', 'ty":"杭州"}']));

    const chunks = await collect(first(handles()), ASK);

    expect(chunks.filter(c => c.toolCallProgress).map(c => c.toolCallProgress)).toEqual([
      { index: 0, name: 'weather', charsAccumulated: 0 },
      { index: 0, name: 'weather', charsAccumulated: 4 },
      { index: 0, name: 'weather', charsAccumulated: 13 },
    ]);
    expect(doneOf(chunks)).toMatchObject({
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"杭州"}' } }],
    });
  });

  it('在输出上限处停下（response.incomplete）：结束原因为 length，已交出的文字照留', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = () =>
      sse([
        { type: 'response.output_text.delta', output_index: 0, delta: '半' },
        {
          type: 'response.incomplete',
          response: {
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            output: [],
            usage: USAGE,
          },
        },
      ]);

    const chunks = await collect(first(handles()), ASK);

    expect(textOf(chunks)).toBe('半');
    expect(doneOf(chunks)?.finishReason).toBe('length');
  });

  it.each<[string, Array<Record<string, unknown>>, boolean, string]>([
    ['完成之后连接才断', textReply(['好']), true, 'stop'],
    ['完成之后服务端不关连接', textReply(['好']), false, 'stop'],
    [
      '不完整收尾之后连接才断',
      [
        { type: 'response.output_text.delta', output_index: 0, delta: '好' },
        {
          type: 'response.incomplete',
          response: { incomplete_details: { reason: 'max_output_tokens' }, output: [], usage: USAGE },
        },
      ],
      true,
      'length',
    ],
  ])('收到结局就收住（%s）：回复照常交回、记用量，放掉应答的连接', async (_when, list, cut, finishReason) => {
    const { handles, state, usages } = await start({ credentials: signedIn(), config: { timeout: 1 } });
    let cancelled = false;
    state.reply = ({ signal }) =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            start(controller) {
              for (const e of list) controller.enqueue(frame(e));
              signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
            },
            pull(controller) {
              if (cut) controller.error(new TypeError('terminated'));
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
      );

    const chunks = await collect(first(handles()), ASK);

    expect(textOf(chunks)).toBe('好');
    expect(doneOf(chunks)?.finishReason).toBe(finishReason);
    expect(usages).toHaveLength(1);
    expect(cancelled).toBe(true);
  });

  it('chat 经同一条流式请求收齐交回', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = () => sse(textReply(['你', '好']));

    const reply = await first(handles()).chat(ASK);

    expect(reply).toMatchObject({
      content: '你好',
      finishReason: 'stop',
      replay: { format: 'openai-responses:oaiapp_saved' },
    });
  });

  it('SSE：CRLF 换行照样认，没有 data 行的一段跳过；认不出的一段报错；流在一段中间结束的不算结局，报回复没收完', async () => {
    const { app, handles, state } = await start({ credentials: signedIn() });
    restore.push(skipRetryWaits(app));
    const crlf = textReply(['好'])
      .map(e => `event: ${String(e.type)}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`)
      .join('');
    state.reply = () => new Response(`: keepalive\r\n\r\n${crlf}`);
    expect(textOf(await collect(first(handles()), ASK))).toBe('好');

    state.reply = () => new Response('data: {oops\n\n');
    const bad = await outcome(collect(first(handles()), ASK));
    expect(String(bad.error)).toContain('认不出');
    expect(isTransient(bad.error)).toBe(false);

    const whole = textReply(['好'])
      .map(e => `data: ${JSON.stringify(e)}\n\n`)
      .join('');
    state.reply = () => new Response(whole.slice(0, -2));
    const cut = await outcome(collect(first(handles()), { ...ASK, sessionId: 's1' }));
    expect(String(cut.error)).toContain('没收完');
    expect(isTransient(cut.error)).toBe(true);
  });

  it('流里的 error 事件按错误抛，带上它的错误码与说明', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = () => sse([{ type: 'error', error: { code: 'invalid_prompt', message: 'bad prompt' } }]);

    const { error } = await outcome(collect(first(handles()), ASK));

    expect(String(error)).toContain('invalid_prompt');
    expect(String(error)).toContain('上游说明：bad prompt');
  });

  it('因内容过滤停下：结束原因为 content_filter；用量没给总数时按两项相加，写缓存的数认不出时不带；没有输出条目时不带 replay', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = () =>
      sse([
        {
          type: 'response.incomplete',
          response: {
            status: 'incomplete',
            incomplete_details: { reason: 'content_filter' },
            output: [],
            usage: { input_tokens: 3, output_tokens: 2, input_tokens_details: { cache_write_tokens: -1 } },
          },
        },
      ]);

    const done = doneOf(await collect(first(handles()), ASK));

    expect(done?.finishReason).toBe('content_filter');
    expect(done?.usage).toStrictEqual({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
    expect(done?.replay).toBeUndefined();
  });

  it('用量里写缓存的数超过输入的数：按输入的数算', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = () =>
      sse(textReply(['好'], { input_tokens: 3, output_tokens: 2, input_tokens_details: { cache_write_tokens: 7 } }));

    const done = doneOf(await collect(first(handles()), ASK));

    expect(done?.usage).toStrictEqual({
      promptTokens: 3,
      completionTokens: 2,
      totalTokens: 5,
      cacheWritePromptTokens: 3,
    });
  });

  it('调用方中途不读了：放掉应答的连接', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    let cancelled = false;
    state.reply = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(frame({ type: 'response.output_text.delta', output_index: 0, delta: '好' }));
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    const stream = first(handles()).chatStream;
    if (!stream) throw new Error('没有 chatStream');

    for await (const _chunk of stream(ASK)) break;

    expect(cancelled).toBe(true);
  });

  it('chat：只调了工具的回复 content 为 null', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = () => sse(callReply('get_time', ['{}']));

    const reply = await first(handles()).chat(ASK);

    expect(reply.content).toBeNull();
    expect(reply.toolCalls?.[0].function.name).toBe('get_time');
  });
});

describe('函数名至多 64 个字符、只含字母、数字、_ 与 -', () => {
  /** 名字 length 个字符、前 60 个字符相同的工具名 */
  const named = (length: number) => `zz_${'x'.repeat(57)}${String(length).padStart(length - 60, '_')}`;
  const NAMES = [64, 65, 100].map(named);
  /** 发出去的写法：超过 64 个字符的取前 55 个字符接 `_` 与整个名字的指纹 */
  const WIRE = [NAMES[0], ...NAMES.slice(1).map(name => `${name.slice(0, 55)}_${fingerprint(name)}`)];
  const toolNamed = (name: string) => ({
    type: 'function' as const,
    function: { name, description: 'd', parameters: { type: 'object' as const, properties: {} } },
  });
  const TOOLS = NAMES.map(toolNamed);
  type Input = Array<{ type?: string; name?: string }>;
  /** 请求体里声明的与历史里调用的函数名 */
  const namesIn = (sent: Sent) => ({
    tools: (sent.json?.tools as Input).map(tool => tool.name),
    called: (sent.json?.input as Input).filter(item => item.type === 'function_call').map(item => item.name),
  });
  /** 依次调这几个名字的回复 */
  const callsReply = (names: string[]) => () => {
    const calls = names.map((name, i) => ({
      type: 'function_call',
      id: `fc_${i}`,
      call_id: `call_${i}`,
      name,
      arguments: '{}',
      status: 'completed',
    }));
    return sse([
      { type: 'response.created', response: { status: 'in_progress' } },
      ...calls.flatMap((call, i) => [
        { type: 'response.output_item.added', output_index: i, item: { ...call, arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: i, delta: '{}' },
        { type: 'response.output_item.done', output_index: i, item: call },
      ]),
      { type: 'response.completed', response: { status: 'completed', output: calls, usage: USAGE } },
    ]);
  };

  it('工具声明与历史里助手的工具调用：超过 64 个字符的发成前 55 个字符接 _ 与指纹，不超过的照旧', async () => {
    const { handles, sent } = await start({ credentials: signedIn() });
    const calls = NAMES.map((name, i) => ({
      id: `c${i}`,
      type: 'function' as const,
      function: { name, arguments: '{}' },
    }));

    await collect(first(handles()), {
      messages: [
        { role: 'user', content: '查' },
        { role: 'assistant', content: null, toolCalls: calls },
        ...calls.map(call => ({ role: 'tool' as const, toolCallId: call.id, content: 'ok' })),
      ],
      tools: TOOLS,
    });

    expect(namesIn(responsesOf(sent)[0])).toEqual({ tools: WIRE, called: WIRE });
  });

  it('模型按发出的写法调用：进度与交出的调用换回原名，chat 也是；声明里没有的照旧', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = callsReply([...WIRE, 'zz_made_up']);
    const originals = [...NAMES, 'zz_made_up'];

    const chunks = await collect(first(handles()), { ...ASK, tools: TOOLS });
    const reply = await first(handles()).chat({ ...ASK, tools: TOOLS });

    expect(chunks.flatMap(c => (c.toolCallProgress ? [c.toolCallProgress.name] : []))).toEqual(
      originals.flatMap(name => [name, name]),
    );
    expect(doneOf(chunks)?.toolCalls?.map(call => call.function.name)).toEqual(originals);
    expect(reply.toolCalls?.map(call => call.function.name)).toEqual(originals);
  });

  it('replay 原样回放发出的写法：带着它的历史与同一份声明再发时，调用与声明的名字对得上', async () => {
    const { handles, sent, state } = await start({ credentials: signedIn() });
    state.reply = callsReply(WIRE);
    const done = doneOf(await collect(first(handles()), { ...ASK, tools: TOOLS }));
    const calls = done?.toolCalls ?? [];

    await collect(first(handles()), {
      messages: [
        ...ASK.messages,
        { role: 'assistant', content: null, toolCalls: calls, replay: done?.replay },
        ...calls.map(call => ({ role: 'tool' as const, toolCallId: call.id, content: 'ok' })),
      ],
      tools: TOOLS,
    });

    expect(namesIn(responsesOf(sent)[1])).toEqual({ tools: WIRE, called: WIRE });
  });

  it('名字里有字母、数字、_ 与 - 以外的字符：发成别的字符换成 _ 接原名指纹的写法，模型照它调用时交回原名', async () => {
    const names = ['weather.get', 'weather_get'];
    const wire = [`weather_get_${fingerprint('weather.get')}`, 'weather_get'];
    const { handles, sent, state } = await start({ credentials: signedIn() });
    state.reply = callsReply(wire);
    const request = { ...ASK, tools: names.map(toolNamed) };

    const chunks = await collect(first(handles()), request);
    const reply = await first(handles()).chat(request);

    expect(responsesOf(sent).map(s => namesIn(s).tools)).toEqual([wire, wire]);
    expect(chunks.flatMap(c => (c.toolCallProgress ? [c.toolCallProgress.name] : []))).toEqual(
      names.flatMap(name => [name, name]),
    );
    expect(doneOf(chunks)?.toolCalls?.map(call => call.function.name)).toEqual(names);
    expect(reply.toolCalls?.map(call => call.function.name)).toEqual(names);
  });

  it('历史里调用过、这次没声明的名字：模型照历史里发出的写法调用时交回原名', async () => {
    const history = [NAMES[2], 'weather.get'];
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = request => callsReply(namesIn(request).called.map(String))();
    const calls = history.map((name, i) => ({
      id: `h${i}`,
      type: 'function' as const,
      function: { name, arguments: '{}' },
    }));
    const request: ChatModelRequest = {
      messages: [
        { role: 'user', content: '查' },
        { role: 'assistant', content: null, toolCalls: calls },
        ...calls.map(call => ({ role: 'tool' as const, toolCallId: call.id, content: 'ok' })),
      ],
      tools: [toolNamed('zz_other')],
    };

    const chunks = await collect(first(handles()), request);
    const reply = await first(handles()).chat(request);

    expect(doneOf(chunks)?.toolCalls?.map(call => call.function.name)).toEqual(history);
    expect(reply.toolCalls?.map(call => call.function.name)).toEqual(history);
  });

  it('两个不同的名字发出去是同一个写法：不发请求，报错写明两个原名；同一个名字声明两次不算', async () => {
    const { handles, sent } = await start({ credentials: signedIn() });
    const clash = { ...ASK, tools: [toolNamed(NAMES[2]), toolNamed(WIRE[2])] };

    for (const { error } of [
      await outcome(collect(first(handles()), clash)),
      await outcome(first(handles()).chat(clash)),
    ]) {
      expect(String(error)).toContain(NAMES[2]);
      expect(String(error)).toContain(WIRE[2]);
      expect(String(error)).toContain('至多 64 个字符');
    }
    expect(responsesOf(sent)).toEqual([]);
    await collect(first(handles()), { ...ASK, tools: [toolNamed(NAMES[2]), toolNamed(NAMES[2])] });
    expect(responsesOf(sent)).toHaveLength(1);
  });
});

/** ChatGPT 设置里查看与管理订阅用量的一页 */
const USAGE_PAGE = 'https://chatgpt.com/settings/usage';

describe('出错', () => {
  it('订阅额度用完（429）：报给人看的错、不重试，给出 ChatGPT 用量页的地址', async () => {
    const { handles, state, sent } = await start({ credentials: signedIn() });
    state.reply = () =>
      Response.json(
        { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } },
        { status: 429 },
      );

    const { error } = await outcome(collect(first(handles()), ASK));

    expect(isDenied(error)).toBe(true);
    expect(String(error)).toContain(USAGE_PAGE);
    expect(responsesOf(sent)).toHaveLength(1);
  });

  it('流里报额度用完（response.failed）同样报给人看的错', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = () =>
      sse([
        {
          type: 'response.failed',
          response: { status: 'failed', error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'x' } },
        },
      ]);

    const { error } = await outcome(collect(first(handles()), ASK));

    expect(isDenied(error)).toBe(true);
    expect(String(error)).toContain(USAGE_PAGE);
  });

  it('流里报账号不能用订阅额度（response.failed）：与 403 报的同一句', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    const error = { code: 'subscription_sharing_user_not_eligible', message: 'x' };
    const thrown = async (reply: Response) => {
      state.reply = () => reply;
      return (await outcome(collect(first(handles()), ASK))).error;
    };
    const inStream = await thrown(sse([{ type: 'response.failed', response: { status: 'failed', error } }]));

    expect(isDenied(inStream)).toBe(true);
    expect(String(inStream)).toBe(String(await thrown(Response.json({ error }, { status: 403 }))));
  });

  it('403：报给人看的错，写明可能是出口不在支持的地区、去网络插件的 instanceEgress 指代理出口', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = () => Response.json({ error: { message: 'unsupported region' } }, { status: 403 });

    const { error } = await outcome(collect(first(handles()), ASK));

    expect(isDenied(error)).toBe(true);
    expect(String(error)).toContain('instanceEgress');
  });

  it('401 之后续期、拿换来的令牌重发仍是 401：报给人看的错，说去账号页重新登录；只续一次、重发一次', async () => {
    const { handles, state, sent } = await start({ credentials: signedIn() });
    state.reply = () => Response.json({ error: { code: 'subscription_sharing_invalid_user' } }, { status: 401 });

    const { error } = await outcome(collect(first(handles()), ASK));

    expect(isDenied(error)).toBe(true);
    expect(String(error)).toContain('重新登录');
    expect(sent.filter(s => s.form?.grant_type === 'refresh_token')).toHaveLength(1);
    expect(responsesOf(sent).map(s => s.headers.get('authorization'))).toEqual(['Bearer at-1', 'Bearer at-2']);
  });

  it('拿到应答之后连接断了（读到一半流报错、没有结局就结束）报回复没收完，请求没拿到应答报连不上，都可以重发', async () => {
    const { app, handles, state } = await start({ credentials: signedIn() });
    restore.push(skipRetryWaits(app));
    const cases: Array<[() => Response, string]> = [
      [
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(frame({ type: 'response.output_text.delta', output_index: 0, delta: '半' }));
                controller.error(new TypeError('terminated'));
              },
            }),
          ),
        '没收完',
      ],
      [() => sse([{ type: 'response.output_text.delta', output_index: 0, delta: '半' }]), '没收完'],
      [
        () => {
          throw new TypeError('fetch failed');
        },
        '连不上',
      ],
    ];
    for (const [reply, expected] of cases) {
      state.reply = reply;

      const { error } = await outcome(collect(first(handles()), { ...ASK, sessionId: 's1' }));

      expect(String(error)).toContain(expected);
      expect(isTransient(error)).toBe(true);
    }
  });

  it('上游说明进报错之前去掉 access token：不是 2xx 的应答与流里报的错都是', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = () => Response.json({ error: { message: 'token at-1 is invalid' } }, { status: 400 });
    const rejected = await outcome(collect(first(handles()), ASK));
    state.reply = () => new Response('Bearer at-1 rejected', { status: 400 });
    const raw = await outcome(collect(first(handles()), ASK));
    state.reply = () => sse([{ type: 'error', error: { code: 'invalid_prompt', message: 'echo at-1' } }]);
    const failed = await outcome(collect(first(handles()), ASK));

    for (const { error } of [rejected, raw, failed]) {
      expect(String(error)).toContain('<令牌>');
      expect(String(error)).not.toContain('at-1');
    }
  });

  it.each([
    [400, false],
    [404, true],
  ])('%d：不重发，明说不给用的报 DeniedError', async (status, denied) => {
    const { handles, state, sent } = await start({ credentials: signedIn() });
    state.reply = () => Response.json({ error: { message: 'no' } }, { status });

    const { error } = await outcome(collect(first(handles()), ASK));

    expect(isTransient(error)).toBe(false);
    expect(isDenied(error)).toBe(denied);
    expect(responsesOf(sent)).toHaveLength(1);
  });

  it('账号或工作区不能用订阅额度（403 not_eligible）：报给人看的错，不重发', async () => {
    const { handles, state, sent } = await start({ credentials: signedIn() });
    state.reply = () => Response.json({ error: { code: 'subscription_sharing_user_not_eligible' } }, { status: 403 });

    const { error } = await outcome(collect(first(handles()), ASK));

    expect(String(error)).toContain('不能用订阅额度');
    expect(isDenied(error)).toBe(true);
    expect(responsesOf(sent)).toHaveLength(1);
  });

  it('429 与 5xx：可以重发，重发成功就交回', async () => {
    for (const failure of [
      () => Response.json({ error: { message: 'slow down' } }, { status: 429 }),
      () => new Response('oops', { status: 500 }),
    ]) {
      const { app, handles, state } = await start({ credentials: signedIn() });
      restore.push(skipRetryWaits(app));
      let calls = 0;
      state.reply = () => (++calls === 1 ? failure() : sse(textReply(['好'])));

      const reply = await first(handles()).chat({ ...ASK, sessionId: 's1' });

      expect(reply.content).toBe('好');
      expect(calls).toBe(2);
    }
  });

  it('流里报服务端出错、一时不可用或限速（response.failed）：可以重发', async () => {
    for (const code of ['server_error', 'subscription_sharing_usage_unavailable', 'rate_limit_exceeded']) {
      const { app, handles, state } = await start({ credentials: signedIn() });
      restore.push(skipRetryWaits(app));
      let calls = 0;
      state.reply = () =>
        ++calls === 1
          ? sse([{ type: 'response.failed', response: { status: 'failed', error: { code, message: 'busy' } } }])
          : sse(textReply(['好']));

      const reply = await first(handles()).chat({ ...ASK, sessionId: 's1' });

      expect(reply.content).toBe('好');
      expect(calls).toBe(2);
    }
  });

  it('别的非 2xx：写状态码并附上游说明，不重发，记一条告警', async () => {
    const { handles, state, sent, logs } = await start({ credentials: signedIn() });
    state.reply = () => Response.json({ error: { message: 'bad input' } }, { status: 400 });

    const { error } = await outcome(collect(first(handles()), ASK));

    expect(String(error)).toContain('400');
    expect(String(error)).toContain('上游说明：bad input');
    expect(isTransient(error)).toBe(false);
    expect(responsesOf(sent)).toHaveLength(1);
    expect(logs.filter(log => log.level === 'warn' && log.message.includes('bad input'))).toHaveLength(1);

    state.reply = () => new Response(' \n ', { status: 400 });
    expect(String((await outcome(collect(first(handles()), ASK))).error)).toContain('详情见日志');
  });

  it('调用方中止：按调用方的原因抛出，不当成请求失败记', async () => {
    const { handles, state, sent, logs } = await start({ credentials: signedIn() });
    state.reply = held;
    const controller = new AbortController();
    const reason = new Error('不要了');
    const logged = logs.length;
    const request = outcome(collect(first(handles()), { ...ASK, signal: controller.signal }));
    await vi.waitFor(() => expect(responsesOf(sent)).toHaveLength(1));

    controller.abort(reason);

    expect((await request).error).toBe(reason);
    expect(logs.slice(logged).filter(entry => entry.level === 'warn')).toEqual([]);
  });

  it('取网址形式的图片途中调用方中止或插件停用：调用方中止的按它的原因抛出，停用的报中途停下，都不记取不到图片的告警，不发请求', async () => {
    const { app, handles, state, sent, logs } = await start({ credentials: signedIn() });
    state.image = held;
    const look: ChatModelRequest = {
      messages: [{ role: 'user', content: '看图', images: ['http://192.0.2.2/cat.png'] }],
    };
    const fetched = () => sent.filter(s => s.url === 'http://192.0.2.2/cat.png').length;
    const controller = new AbortController();
    const reason = new Error('不要了');

    const aborted = outcome(collect(first(handles()), { ...look, signal: controller.signal }));
    await vi.waitFor(() => expect(fetched()).toBe(1));
    controller.abort(reason);
    const stopped = outcome(collect(first(handles()), look));
    await vi.waitFor(() => expect(fetched()).toBe(2));
    await app.plugins.disable(account.name);

    expect((await aborted).error).toBe(reason);
    expect(String((await stopped).error)).toContain('中途停下');
    expect(responsesOf(sent)).toEqual([]);
    expect(logs.filter(log => log.level === 'warn' && log.message.includes('取不到图片'))).toEqual([]);
  });

  it('调用方拿到最后一段正文时中止、再接着取：流已经读完也按调用方的原因抛出，不交回 done', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    state.reply = () => sse(textReply(['你', '好']));
    const controller = new AbortController();
    const reason = new Error('不要了');
    const stream = first(handles()).chatStream;
    if (!stream) throw new Error('没有 chatStream');

    const chunks: ChatStreamChunk[] = [];
    const { error } = await outcome(
      (async () => {
        for await (const chunk of stream({ ...ASK, signal: controller.signal })) {
          chunks.push(chunk);
          if (chunk.contentDelta === '好') controller.abort(reason);
        }
      })(),
    );

    expect(error).toBe(reason);
    expect(textOf(chunks)).toBe('你好');
    expect(doneOf(chunks)).toBeUndefined();
  });

  it('插件停用时回复已经收全、还没交出结局：照样报中途停下，不交回 done', async () => {
    const { app, handles, state } = await start({ credentials: signedIn() });
    state.reply = () => sse(textReply(['你', '好']));
    const stream = first(handles()).chatStream;
    if (!stream) throw new Error('没有 chatStream');

    const chunks: ChatStreamChunk[] = [];
    const { error } = await outcome(
      (async () => {
        for await (const chunk of stream(ASK)) {
          chunks.push(chunk);
          if (chunk.contentDelta === '好') await app.plugins.disable(account.name);
        }
      })(),
    );

    expect(String(error)).toContain('中途停下');
    expect(doneOf(chunks)).toBeUndefined();
  });

  it('插件停用时在飞的请求随之停下（调用方带着自己的中止信号也一样）；停用后旧句柄发的请求不发出', async () => {
    const { app, handles, state, sent } = await start({ credentials: signedIn() });
    state.reply = held;
    const handle = first(handles());
    const request = outcome(collect(handle, { ...ASK, signal: new AbortController().signal }));
    await vi.waitFor(() => expect(responsesOf(sent)).toHaveLength(1));

    await app.plugins.disable(account.name);

    expect(String((await request).error)).toContain('中途停下');
    expect(String((await outcome(collect(handle, ASK))).error)).toContain('没有发出');
    expect(responsesOf(sent)).toHaveLength(1);
  });

  it('等着重发时插件停用：当场以上一次的错误结束，不再发', async () => {
    const { app, handles, state, sent } = await start({ credentials: signedIn() });
    restore.push(skipRetryWaits(app));
    state.reply = () => new Response('oops', { status: 500 });
    app.bind({ events }).events.use.on('session:step', ({ status }) => {
      if (status === 'start') void app.plugins.disable(account.name);
    });
    const { error } = await outcome(collect(first(handles()), { ...ASK, sessionId: 's1' }));
    expect(isTransient(error)).toBe(true);
    expect(responsesOf(sent)).toHaveLength(1);
  });

  it('停顿超时：时限内没有新内容就中止，报可以重发的错并写明秒数', async () => {
    const { app, handles, state, sent } = await start({ credentials: signedIn(), config: { timeout: 1 } });
    restore.push(skipRetryWaits(app));
    state.reply = request => stalled(request.signal);

    const { error } = await outcome(collect(first(handles()), { ...ASK, sessionId: 's1' }));

    expect(String(error)).toContain('1 秒内没有收到新的生成内容');
    expect(isTransient(error)).toBe(true);
    expect(responsesOf(sent)).toHaveLength(4);
  });

  it('timeout 超过定时器能计的上限：按上限计时，超时的报错里写的秒数也是上限', async () => {
    const { handles, state } = await start({ credentials: signedIn(), config: { timeout: 3_000_000 } });
    state.reply = request => stalled(request.signal);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let settled = false;
    const request = outcome(collect(first(handles()), ASK)).finally(() => {
      settled = true;
    });
    // 每次重发要等新的一轮停顿计时到点，推到落定为止
    for (let i = 0; i < 20 && !settled; i++) await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MAX_MS);

    expect(String((await request).error)).toContain(`OpenAI 请求超时：${IDLE_TIMEOUT_MAX_MS / 1000} 秒内`);
  });

  it('应答是 2xx 却没有正文（如 204）：报回复没收完、可以重发，日志里记的也是这个原因', async () => {
    const { app, handles, state, logs } = await start({ credentials: signedIn() });
    restore.push(skipRetryWaits(app));
    state.reply = () => new Response(null, { status: 204 });

    const { error } = await outcome(collect(first(handles()), { ...ASK, sessionId: 's1' }));

    expect(String(error)).toContain('没收完');
    expect(isTransient(error)).toBe(true);
    const failures = logs.filter(log => log.level === 'warn' && log.message.includes('OpenAI 账号的请求失败'));
    expect(failures).toHaveLength(4);
    for (const log of failures) expect(log.message).toContain('没收完');
  });

  it('一直在输出正文或函数调用的参数：总时长超过时限也照常读完', async () => {
    const deltas = Array.from({ length: 30 }, () => 'a');
    for (const list of [textReply(deltas), callReply('get_time', deltas)]) {
      const { handles, state } = await start({ credentials: signedIn(), config: { timeout: 1 } });
      state.reply = request => paced(list, 50, request.signal);

      const chunks = await collect(first(handles()), ASK);

      expect(doneOf(chunks)?.finishReason).toMatch(/^(stop|tool_calls)$/);
    }
  });

  it('调用方处理一段的时间不算停顿', async () => {
    const { handles, state } = await start({ credentials: signedIn(), config: { timeout: 1 } });
    state.reply = request => paced(textReply(['你', '好']), 10, request.signal);
    const stream = first(handles()).chatStream;
    if (!stream) throw new Error('没有 chatStream');

    let text = '';
    for await (const chunk of stream(ASK)) {
      text += chunk.contentDelta ?? '';
      if (chunk.contentDelta === '你') await sleep(1300);
    }

    expect(text).toBe('你好');
  });

  const [created, opened, closed, message, ...answer] = textReply(['慢']);

  it('推理条目开着时服务端只发保活事件：保活事件也重新计时，想得比时限久也照常收齐', async () => {
    const { handles, state, sent } = await start({ credentials: signedIn(), config: { timeout: 1 } });
    state.reply = request => paced([created, opened, ...KEEPALIVES, closed, message, ...answer], 100, request.signal);

    const chunks = await collect(first(handles()), ASK);

    expect(textOf(chunks)).toBe('慢');
    expect(responsesOf(sent)).toHaveLength(1);
  });

  it.each<[string, Array<Record<string, unknown>>]>([
    ['还没有推理条目', [created, ...KEEPALIVES, message, ...answer]],
    ['推理条目已经结束', [created, opened, closed, ...KEEPALIVES, message, ...answer]],
    ['推理条目之后别的输出条目开始了', [created, opened, message, ...KEEPALIVES, ...answer]],
  ])('推理条目没开着时（%s）服务端只发保活事件：照旧按停顿超时，这次中止后重发', async (_when, list) => {
    const { app, handles, state, sent } = await start({ credentials: signedIn(), config: { timeout: 1 } });
    restore.push(skipRetryWaits(app));
    state.reply = request =>
      responsesOf(sent).length === 1 ? paced(list, 100, request.signal) : sse(textReply(['好']));

    const chunks = await collect(first(handles()), { ...ASK, sessionId: 's1' });

    expect(textOf(chunks)).toBe('好');
    expect(responsesOf(sent)).toHaveLength(2);
  });
});

describe('令牌', () => {
  it('access 快到期：先续期，新令牌存进标成密钥的文件之后才拿去用', async () => {
    const { handles, sent, timeline, stored, writes } = await start({ credentials: signedIn() });
    expireSoon();
    timeline.length = 0;

    await collect(first(handles()), ASK);

    const refresh = sent.find(s => s.form?.grant_type === 'refresh_token');
    expect(refresh?.form).toEqual({
      grant_type: 'refresh_token',
      client_id: 'oaiapp_saved',
      refresh_token: 'rt-1',
      resource: 'https://api.openai.com/v1',
    });
    expect(timeline).toEqual(['token:refresh_token', `write:${CRED}`, 'responses:Bearer at-2']);
    expect(stored().session).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
    expect(writes.every(w => w.secret === true)).toBe(true);
  });

  it('两个请求同时碰上快到期：只续期一次', async () => {
    const { handles, sent, state } = await start({ credentials: signedIn() });
    expireSoon();
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    state.token = async () => {
      await held;
      return Response.json(tokenBody());
    };

    const both = Promise.all([collect(first(handles()), ASK), collect(first(handles()), ASK)]);
    await vi.waitFor(() => expect(sent.filter(s => s.form?.grant_type === 'refresh_token')).toHaveLength(1));
    release();
    await both;

    expect(sent.filter(s => s.form?.grant_type === 'refresh_token')).toHaveLength(1);
    expect(responsesOf(sent).map(s => s.headers.get('authorization'))).toEqual(['Bearer at-2', 'Bearer at-2']);
  });

  /** 拿 at-1 发的对话请求等 gate 放开之后回 401，别的照常回复 */
  function rejectFirstToken(state: ReturnType<typeof stubFetch>['state'], gate?: Promise<void>) {
    state.reply = async request => {
      if (request.headers.get('authorization') !== 'Bearer at-1') return sse(textReply(['好']));
      await gate;
      return Response.json({ error: { code: 'subscription_sharing_invalid_user' } }, { status: 401 });
    };
  }

  /** 历史里有一条这个登记的 replay */
  const kept = { type: 'reasoning', id: 'rs_k', encrypted_content: 'enck' };
  const REPLAYED: ChatModelRequest = {
    messages: [
      ...ASK.messages,
      { role: 'assistant', content: '好', replay: { format: 'openai-responses:oaiapp_saved', data: [kept] } },
      ...ASK.messages,
    ],
  };
  const replayedIn = (sent: Sent[]) => responsesOf(sent).map(s => (s.json?.input as unknown[])[1]);

  it('对话请求回 401：放掉这个应答，不看到期时刻续一次期，换来的令牌存好之后拿它重发，重发成功就交回；没换账号，replay 照带', async () => {
    const { handles, sent, state, stored, timeline } = await start({ credentials: signedIn() });
    let cancelled = false;
    state.reply = request =>
      request.headers.get('authorization') === 'Bearer at-1'
        ? new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode('{"error":{"code":"subscription_sharing_invalid_user"}}'));
              },
              cancel() {
                cancelled = true;
              },
            }),
            { status: 401 },
          )
        : sse(textReply(['好']));
    timeline.length = 0;

    const chunks = await collect(first(handles()), REPLAYED);

    expect(textOf(chunks)).toBe('好');
    expect(cancelled).toBe(true);
    expect(replayedIn(sent)).toEqual([kept, kept]);
    expect(timeline).toEqual([
      'responses:Bearer at-1',
      'token:refresh_token',
      `write:${CRED}`,
      'responses:Bearer at-2',
    ]);
    expect(sent.find(s => s.form?.grant_type === 'refresh_token')?.form?.refresh_token).toBe('rt-1');
    expect(stored().session).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
  });

  it('两个请求同时回 401：只续一次期，都拿换来的令牌重发', async () => {
    const { handles, sent, state } = await start({ credentials: signedIn() });
    let release = () => {};
    rejectFirstToken(state, new Promise<void>(r => (release = r)));
    let answer = () => {};
    const answered = new Promise<void>(r => (answer = r));
    state.token = async () => {
      await answered;
      return Response.json(tokenBody());
    };

    const both = Promise.all([collect(first(handles()), ASK), collect(first(handles()), ASK)]);
    await vi.waitFor(() => expect(responsesOf(sent)).toHaveLength(2));
    release();
    await vi.waitFor(() => expect(sent.filter(s => s.form?.grant_type === 'refresh_token')).toHaveLength(1));
    await letOtherSideRun(() => sent.filter(s => s.form?.grant_type === 'refresh_token').length > 1);
    answer();

    expect((await both).map(textOf)).toEqual(['好', '好']);
    expect(sent.filter(s => s.form?.grant_type === 'refresh_token')).toHaveLength(1);
    expect(responsesOf(sent).map(s => s.headers.get('authorization'))).toEqual([
      'Bearer at-1',
      'Bearer at-1',
      'Bearer at-2',
      'Bearer at-2',
    ]);
  });

  it('续期换来的令牌还在存时就回 401：按这一枚另续一次期，不跟着前一次续期拿回同一枚', async () => {
    let release = () => {};
    const { handles, sent, state, timeline } = await start({
      credentials: signedIn(),
      holdWrites: new Promise<void>(r => (release = r)),
    });
    expireSoon();
    const refreshes = () => sent.filter(s => s.form?.grant_type === 'refresh_token');
    state.token = () =>
      Response.json(
        refreshes().length === 1 ? tokenBody() : tokenBody({ access_token: 'at-3', refresh_token: 'rt-3' }),
      );
    // 服务端不认 at-2
    state.reply = request =>
      request.headers.get('authorization') === 'Bearer at-2'
        ? Response.json({ error: { code: 'subscription_sharing_invalid_user' } }, { status: 401 })
        : sse(textReply(['好']));
    const renewing = collect(first(handles()), ASK);
    await vi.waitFor(() => expect(timeline).toContain(`write:${CRED}`));

    const rejected = collect(first(handles()), ASK);
    await vi.waitFor(() => expect(responsesOf(sent)).toHaveLength(1));
    await letOtherSideRun(() => refreshes().length > 1);
    release();

    expect((await Promise.all([renewing, rejected])).map(textOf)).toEqual(['好', '好']);
    expect(refreshes().map(s => s.form?.refresh_token)).toEqual(['rt-1', 'rt-2']);
  });

  it('回 401 时这次用的令牌已经被别的请求续掉了：直接拿现在的重发，不另续期', async () => {
    const { handles, sent, state } = await start({ credentials: signedIn() });
    let release = () => {};
    rejectFirstToken(state, new Promise<void>(r => (release = r)));
    const early = collect(first(handles()), REPLAYED);
    await vi.waitFor(() => expect(responsesOf(sent)).toHaveLength(1));
    expireSoon();
    await collect(first(handles()), REPLAYED);

    release();

    expect(textOf(await early)).toBe('好');
    expect(replayedIn(sent)).toEqual([kept, kept, kept]);
    expect(sent.filter(s => s.form?.grant_type === 'refresh_token')).toHaveLength(1);
    expect(responsesOf(sent).map(s => s.headers.get('authorization'))).toEqual([
      'Bearer at-1',
      'Bearer at-2',
      'Bearer at-2',
    ]);
  });

  it('回 401 之后续期被拒、长期令牌用不了了：报登录失效，不重发，模型随后撤下', async () => {
    const { handles, sent, state, pages } = await start({ credentials: signedIn() });
    rejectFirstToken(state);
    state.token = () => Response.json({ error: 'invalid_grant' }, { status: 400 });

    const { error } = await outcome(collect(first(handles()), ASK));

    expect(String(error)).toContain('登录失效');
    expect(responsesOf(sent)).toHaveLength(1);
    expect((await statusOf(pages)).状态).toBe('登录失效了，要重新登录');
    await vi.waitFor(() => expect(handles()).toEqual([]));
  });

  it('几个请求同时碰上快到期、续期没成：共用这一次续期，还在等的报它的错，不等了的随即结束，不另发续期；之后点的退出登录紧接着做', async () => {
    const { handles, sent, state, pages } = await start({ credentials: signedIn() });
    expireSoon();
    let release = () => {};
    const held = new Promise<void>(r => (release = r));
    state.token = async () => {
      await held;
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    };
    const callers = [new AbortController(), new AbortController()];
    const reason = new Error('不要了');
    const waiting = [
      ...callers.map(caller => outcome(collect(first(handles()), { ...ASK, signal: caller.signal }))),
      outcome(collect(first(handles()), ASK)),
    ];
    await vi.waitFor(() => expect(sent.some(s => s.form?.grant_type === 'refresh_token')).toBe(true));

    for (const caller of callers) caller.abort(reason);
    release();
    const [gaveUp, alsoGaveUp, stayed] = await Promise.all(waiting);
    await pages.act(PAGE, 'openaiSignOut');

    expect(gaveUp.error).toBe(reason);
    expect(alsoGaveUp.error).toBe(reason);
    expect(String(stayed.error)).toContain('拒绝了请求（400 invalid_request）');
    expect(sent.filter(s => s.url.startsWith('https://auth.openai.com')).map(s => s.form?.grant_type ?? s.url)).toEqual(
      [
        'refresh_token',
        'https://auth.openai.com/.well-known/openid-configuration',
        'https://auth.openai.com/oauth/revoke',
      ],
    );
  });

  it('请求在等续期时调用方中止（含发请求时已经中止的）：随即按调用方的原因结束，续期照旧做完、存好', async () => {
    const { handles, sent, state, stored } = await start({ credentials: signedIn() });
    expireSoon();
    let release = () => {};
    state.token = () => new Promise<Response>(resolve => (release = () => resolve(Response.json(tokenBody()))));
    const controller = new AbortController();
    const reason = new Error('不要了');
    const waiting = outcome(collect(first(handles()), { ...ASK, signal: controller.signal }));
    await vi.waitFor(() => expect(sent.some(s => s.form?.grant_type === 'refresh_token')).toBe(true));

    controller.abort(reason);
    const ended = await Promise.race([waiting, sleep(1000, undefined)]);
    const late = outcome(collect(first(handles()), { ...ASK, signal: controller.signal }));
    const lateEnded = await Promise.race([late, sleep(1000, undefined)]);
    release();

    expect(ended?.error).toBe(reason);
    expect(lateEnded?.error).toBe(reason);
    await vi.waitFor(() => expect(stored().session).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' }));
    expect(responsesOf(sent)).toEqual([]);
  });

  it('请求在等续期时停顿超时：照常报超时，不等续期请求自己的时限', async () => {
    const { app, handles, sent, state, stored } = await start({ credentials: signedIn(), config: { timeout: 1 } });
    // 先装上接管 Date 的假时钟、把时钟拨后 56 分钟：skipRetryWaits 在已有假时钟时不重装，只推它
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 56 * 60_000);
    restore.push(skipRetryWaits(app));
    let release = () => {};
    state.token = () => new Promise<Response>(resolve => (release = () => resolve(Response.json(tokenBody()))));

    const ended = await Promise.race([
      outcome(collect(first(handles()), { ...ASK, sessionId: 's1' })),
      sleep(10_000, undefined),
    ]);
    release();

    expect(String(ended?.error)).toContain('1 秒内没有收到新的生成内容');
    await vi.waitFor(() => expect(stored().session).toMatchObject({ accessToken: 'at-2' }));
    expect(responsesOf(sent)).toEqual([]);
  });

  it.each([
    'invalid_grant',
    'invalid_refresh_token',
    'token_expired',
    'refresh_token_expired',
    'refresh_token_invalidated',
    'refresh_token_reused',
    { code: 'refresh_token_reused', message: 'already used' },
  ])('续期被拒（error 为 %j）：登录失效，请求报要重新登录，模型随后撤下，凭据只留登记信息', async refusal => {
    const { handles, state, stored, pages } = await start({ credentials: signedIn() });
    expireSoon();
    state.token = () => Response.json({ error: refusal }, { status: 400 });

    const { error } = await outcome(collect(first(handles()), ASK));

    expect(String(error)).toContain('重新登录');
    await vi.waitFor(() => expect(handles()).toEqual([]));
    expect(stored()).toEqual({
      clientId: 'oaiapp_saved',
      hostId: 'urn:uuid:00000000-0000-4000-8000-000000000001',
      email: 'owner@example.com',
    });
    expect((await statusOf(pages)).状态).toBe('登录失效了，要重新登录');
  });

  it('启动时 access 已过期、续期被拒：插件照常起来，登录失效，不登记模型', async () => {
    const expired = { ...signedIn(), session: { ...signedIn().session, expiresAt: Date.now() - 60_000 } };
    const { app, handles, pages } = await start({
      credentials: expired,
      answers: state => {
        state.token = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
      },
    });

    expect(app.plugins.getPlugin(account.name)?.state).toBe('active');
    expect(handles()).toEqual([]);
    expect((await statusOf(pages)).状态).toBe('登录失效了，要重新登录');
  });

  it('模型条目的刷新碰上续期被拒：报要重新登录，模型撤下', async () => {
    const { handles, state } = await start({ credentials: signedIn() });
    expireSoon();
    state.token = () => Response.json({ error: 'refresh_token_reused' }, { status: 400 });
    const { error } = await outcome(refreshOf(first(handles())));

    expect(String(error)).toContain('重新登录');
    await vi.waitFor(() => expect(handles()).toEqual([]));
  });

  it('续期途中点了退出登录：一点就算还没登录，等着续期的请求随即报还没登录；续期落定再吊销换来的长期令牌，令牌不被存回来', async () => {
    const { handles, sent, state, stored, pages } = await start({ credentials: signedIn() });
    expireSoon();
    let release = () => {};
    const held = new Promise<void>(r => (release = r));
    state.token = async () => {
      await held;
      return Response.json(tokenBody());
    };
    const request = outcome(collect(first(handles()), ASK));
    await vi.waitFor(() => expect(sent.some(s => s.form?.grant_type === 'refresh_token')).toBe(true));

    const signOut = pages.act(PAGE, 'openaiSignOut');
    const ended = await Promise.race([request, sleep(1000, undefined)]);
    expect(String(ended?.error)).toContain('还没登录');
    expect(isDenied(ended?.error)).toBe(true);
    expect((await statusOf(pages)).状态).toBe('还没登录');
    await letOtherSideRun(() => sent.some(s => s.url === 'https://auth.openai.com/oauth/revoke'));
    release();
    await signOut;

    expect(sent.find(s => s.url === 'https://auth.openai.com/oauth/revoke')?.form?.token).toBe('rt-2');
    expect(stored().session).toBeUndefined();
    expect((await statusOf(pages)).状态).toBe('还没登录');
  });

  it('回 401 之后的续期还挂着时点了退出登录：之后来的请求报还没登录，不拿令牌发请求', async () => {
    const { handles, sent, state, pages } = await start({ credentials: signedIn() });
    let release = () => {};
    state.token = () => new Promise<Response>(resolve => (release = () => resolve(Response.json(tokenBody()))));
    state.reply = () => new Response('expired', { status: 401 });
    const handle = first(handles());
    const rejected = outcome(collect(handle, ASK));
    await vi.waitFor(() => expect(sent.some(s => s.form?.grant_type === 'refresh_token')).toBe(true));

    const signOut = pages.act(PAGE, 'openaiSignOut');
    expect(String((await outcome(collect(handle, ASK))).error)).toContain('还没登录');
    expect(responsesOf(sent)).toHaveLength(1);
    release();
    await Promise.all([rejected, signOut]);
  });

  it('退出登录途中碰上快到期的请求：当场报还没登录，不排续期、不发续期请求', async () => {
    const { handles, sent, state, pages } = await start({ credentials: signedIn() });
    expireSoon();
    let release = () => {};
    state.openid = () =>
      new Promise<Response>(
        resolve =>
          (release = () => resolve(Response.json({ revocation_endpoint: 'https://auth.openai.com/oauth/revoke' }))),
      );
    const handle = first(handles());
    const signOut = pages.act(PAGE, 'openaiSignOut');
    await vi.waitFor(() => expect(sent.some(s => s.url.endsWith('/.well-known/openid-configuration'))).toBe(true));

    const request = outcome(collect(handle, ASK));
    await letOtherSideRun(() => sent.some(s => s.form?.grant_type === 'refresh_token'));
    release();
    await signOut;

    expect(String((await request).error)).toContain('还没登录');
    expect(sent.some(s => s.form?.grant_type === 'refresh_token')).toBe(false);
  });

  it('续期途中重新登录完成：新登录不被续期盖掉', async () => {
    const { handles, sent, state, stored, pages } = await start({ credentials: signedIn() });
    const authorize = await signIn(pages);
    const q = Object.fromEntries(authorize.searchParams);
    expireSoon();
    let release = () => {};
    const held = new Promise<void>(r => (release = r));
    state.token = async request => {
      if (request.form?.grant_type === 'refresh_token') {
        await held;
        return Response.json(tokenBody());
      }
      return Response.json(
        tokenBody({
          access_token: 'at-login',
          refresh_token: 'rt-login',
          id_token: idToken({ aud: 'oaiapp_saved', sub: 'user-1', email: 'owner@example.com', nonce: q.nonce }),
        }),
      );
    };
    const request = outcome(collect(first(handles()), ASK));
    await vi.waitFor(() => expect(sent.some(s => s.form?.grant_type === 'refresh_token')).toBe(true));

    const answered = callback(authorize, { code: 'code-1', state: q.state });
    await letOtherSideRun(() => stored().session?.accessToken === 'at-login');
    release();
    await Promise.all([request, answered]);

    expect(stored().session).toMatchObject({ accessToken: 'at-login', refreshToken: 'rt-login' });
  });

  it('回调换令牌途中请求碰上快到期：续期排在登录之后，轮到时直接用新登录的令牌，不发续期请求', async () => {
    const { handles, sent, state, stored, pages } = await start({ credentials: signedIn() });
    const authorize = await signIn(pages);
    const q = Object.fromEntries(authorize.searchParams);
    expireSoon();
    let release = () => {};
    const held = new Promise<void>(r => (release = r));
    state.token = async request => {
      if (request.form?.grant_type === 'refresh_token') return Response.json(tokenBody());
      await held;
      return Response.json(
        tokenBody({
          access_token: 'at-login',
          refresh_token: 'rt-login',
          id_token: idToken({ aud: 'oaiapp_saved', sub: 'user-1', nonce: q.nonce }),
        }),
      );
    };
    const answered = callback(authorize, { code: 'code-1', state: q.state });
    await vi.waitFor(() => expect(sent.some(s => s.form?.grant_type === 'authorization_code')).toBe(true));

    const request = collect(first(handles()), REPLAYED);
    await letOtherSideRun(() => sent.some(s => s.form?.grant_type === 'refresh_token'));
    release();
    await answered;

    expect(textOf(await request)).toBe('好');
    expect(sent.some(s => s.form?.grant_type === 'refresh_token')).toBe(false);
    expect(responsesOf(sent).map(s => s.headers.get('authorization'))).toEqual(['Bearer at-login']);
    expect(replayedIn(sent)).toEqual([kept]);
    expect(stored().session).toMatchObject({ accessToken: 'at-login', refreshToken: 'rt-login' });
  });

  it('续期碰上服务端出错（5xx）：报可以重发的错，凭据不动', async () => {
    const credentials = signedIn();
    const { handles, state, stored } = await start({ credentials });
    expireSoon();
    state.token = () => new Response('oops', { status: 502 });
    const { error } = await outcome(refreshOf(first(handles())));

    expect(isTransient(error)).toBe(true);
    expect(stored()).toEqual(credentials);
  });

  it('续期被拒的不是失效类错误（如 400 invalid_request）：报错，凭据与登录都不动', async () => {
    const credentials = signedIn();
    const { handles, state, stored, pages } = await start({ credentials });
    expireSoon();
    state.token = () => Response.json({ error: 'invalid_request' }, { status: 400 });
    const handle = first(handles());

    const { error } = await outcome(refreshOf(handle));

    expect(String(error)).toContain('invalid_request');
    expect(isDenied(error)).toBe(true);
    expect(stored()).toEqual(credentials);
    expect((await statusOf(pages)).状态).toBe('已登录');
  });

  it.each<[string, () => Response, string]>([
    [
      '连不上登录服务',
      () => {
        throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:7890') });
      },
      'ECONNREFUSED',
    ],
    ['登录服务的应答读到一半断开', broken, 'terminated'],
  ])('%s：续期报可以重发的错，凭据不动，日志里有一条写明原因', async (_what, answer, reason) => {
    const credentials = signedIn();
    const { handles, state, stored, logs } = await start({ credentials });
    expireSoon();
    state.token = answer;

    const { error } = await outcome(refreshOf(first(handles())));

    expect(isTransient(error)).toBe(true);
    expect(String(error)).toContain('连不上 OpenAI 的登录服务，详情见日志');
    expect(stored()).toEqual(credentials);
    expect(logs.filter(log => log.level === 'warn' && log.message.includes(reason))).toHaveLength(1);
  });

  it('续期应答没给新的长期令牌：沿用原来的；有效期没给、不是正数或应答不是 JSON：报错、凭据不动', async () => {
    const credentials = signedIn();
    const { handles, state, stored } = await start({ credentials });
    expireSoon();

    for (const answer of [
      () => Response.json({ access_token: 'at-2', refresh_token: 'rt-2' }),
      () => Response.json({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 0 }),
      () => new Response('<html>'),
    ]) {
      state.token = answer;
      const malformed = await outcome(refreshOf(first(handles())));

      expect(String(malformed.error)).toContain('有效期');
      expect(stored()).toEqual(credentials);
    }

    state.token = () => Response.json({ access_token: 'at-2', expires_in: 3600 });
    await refreshOf(first(handles()));

    expect(stored().session).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-1' });
  });

  it('令牌端点交回的 access token 不合 Bearer 令牌的写法（如夹了换行）：报应答认不出，报错里不带它，凭据不动；写法里的字符都收', async () => {
    const credentials = signedIn();
    const { handles, state, stored, sent } = await start({ credentials });
    expireSoon();
    state.token = () => Response.json(tokenBody({ access_token: 'at-2\nat-2' }));

    const { error } = await outcome(refreshOf(first(handles())));

    expect(String(error)).toContain('令牌端点的应答');
    expect(String(error)).not.toContain('at-2');
    expect(stored()).toEqual(credentials);

    state.token = () => Response.json(tokenBody({ access_token: 'aZ09-._~+/at==' }));
    await collect(first(handles()), ASK);
    expect(responsesOf(sent).at(-1)?.headers.get('authorization')).toBe('Bearer aZ09-._~+/at==');
  });

  it('续期换来的令牌写不进凭据文件：报存不了凭据，原因在日志里记一条，新令牌留在内存里照样用，再续期用换来的长期令牌', async () => {
    let failNext = false;
    const { handles, sent, state, stored, logs } = await start({
      credentials: signedIn(),
      failWrite: () => {
        const fail = failNext;
        failNext = false;
        return fail;
      },
    });
    expireSoon();
    failNext = true;

    const { error } = await outcome(collect(first(handles()), ASK));

    expect(String(error)).toContain('存不了');
    expect(isTransient(error)).toBe(false);
    expect(logs.filter(log => log.message.includes('ENOSPC'))).toHaveLength(1);
    expect(stored().session.refreshToken).toBe('rt-1');
    await collect(first(handles()), ASK);
    expect(responsesOf(sent).at(-1)?.headers.get('authorization')).toBe('Bearer at-2');
    vi.setSystemTime(Date.now() + 56 * 60_000);
    state.token = () => Response.json(tokenBody({ access_token: 'at-3', refresh_token: 'rt-3' }));
    await collect(first(handles()), ASK);
    expect(sent.filter(s => s.form?.grant_type === 'refresh_token').map(s => s.form?.refresh_token)).toEqual([
      'rt-1',
      'rt-2',
    ]);
    expect(stored().session).toMatchObject({ accessToken: 'at-3', refreshToken: 'rt-3' });
  });

  it('续期被拒、凭据文件写不进：这次报存不了凭据，登录照样算失效，之后的请求报登录失效、不再拿用不了的长期令牌续期，模型撤下', async () => {
    let full = false;
    const { handles, sent, state, stored, pages } = await start({ credentials: signedIn(), failWrite: () => full });
    const handle = first(handles());
    expireSoon();
    full = true;
    state.token = () => Response.json({ error: 'invalid_grant' }, { status: 400 });

    const firstTry = await outcome(collect(handle, ASK));
    const secondTry = await outcome(collect(handle, ASK));

    expect(String(firstTry.error)).toContain('存不了');
    expect(String(secondTry.error)).toContain('登录失效');
    expect(sent.filter(s => s.form?.grant_type === 'refresh_token')).toHaveLength(1);
    expect((await statusOf(pages)).状态).toBe('登录失效了，要重新登录');
    await vi.waitFor(() => expect(handles()).toEqual([]));
    expect(stored().session).toMatchObject({ refreshToken: 'rt-1' });
  });

  it('续期换来的令牌写不进凭据文件、之后插件重载：停下时再写一次，重载后照样已登录', async () => {
    let full = false;
    const { app, handles, state, stored, pages } = await start({ credentials: signedIn(), failWrite: () => full });
    expireSoon();
    full = true;
    await outcome(refreshOf(first(handles())));
    full = false;
    // 服务端已作废换下来的长期令牌
    state.token = request =>
      request.form?.refresh_token === 'rt-1'
        ? Response.json({ error: 'refresh_token_reused' }, { status: 400 })
        : Response.json(tokenBody({ access_token: 'at-3', refresh_token: 'rt-3' }));

    await app.plugins.reload(account.name, { config: { timeout: 60 } });

    expect(stored().session).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
    expect((await statusOf(pages)).状态).toBe('已登录');
  });

  it('停下时再写一次凭据仍写不进：记 warn，照常停下', async () => {
    let full = false;
    const { app, handles, writes, logs } = await start({ credentials: signedIn(), failWrite: () => full });
    expireSoon();
    full = true;
    await outcome(refreshOf(first(handles())));
    const before = writes.length;
    const logged = logs.length;

    await app.plugins.disable(account.name);

    expect(writes).toHaveLength(before + 1);
    expect(app.plugins.getPlugin(account.name)?.state).toBe('disabled');
    const problems = logs.slice(logged).filter(log => log.level === 'warn' || log.level === 'error');
    expect(problems.map(log => log.level)).toEqual(['warn']);
    expect(problems[0].message).toContain('ENOSPC');
  });

  it('凭据都写进去了的，停下时不再写', async () => {
    const { app, handles, writes } = await start({ credentials: signedIn() });
    await app.plugins.reload(account.name, { config: { timeout: 60 } });
    expect(writes).toEqual([]);
    expireSoon();
    await refreshOf(first(handles()));
    expect(writes).toHaveLength(1);

    await app.plugins.disable(account.name);

    expect(writes).toHaveLength(1);
  });

  it('续期请求在途时插件重载：等应答到了、存好再关，重载后续期用换来的长期令牌', async () => {
    const { app, handles, sent, state, stored } = await start({ credentials: signedIn() });
    expireSoon();
    let release = () => {};
    state.token = request =>
      new Promise<Response>((resolve, reject) => {
        release = () => resolve(Response.json(tokenBody()));
        request.signal?.addEventListener('abort', () => reject(request.signal?.reason));
      });
    const request = outcome(collect(first(handles()), ASK));
    await vi.waitFor(() => expect(sent.some(s => s.form?.grant_type === 'refresh_token')).toBe(true));

    const reloaded = app.plugins.reload(account.name, { config: { timeout: 60 } });
    await vi.waitFor(() => expect(app.plugins.getPlugin(account.name)?.state).toBe('deactivating'));
    release();
    await reloaded;
    await request;

    expect(stored().session).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
    vi.setSystemTime(Date.now() + 56 * 60_000);
    state.token = () => Response.json(tokenBody({ access_token: 'at-3', refresh_token: 'rt-3' }));
    await collect(first(handles()), ASK);
    expect(sent.filter(s => s.form?.grant_type === 'refresh_token').map(s => s.form?.refresh_token)).toEqual([
      'rt-1',
      'rt-2',
    ]);
  });

  it('插件停下之后，旧句柄的刷新碰上快到期：不再发起续期', async () => {
    const { app, handles, sent } = await start({ credentials: signedIn() });
    const handle = first(handles());
    expireSoon();

    await app.plugins.disable(account.name);
    const { error } = await outcome(refreshOf(handle));

    expect(error).toBeDefined();
    expect(sent.some(s => s.form?.grant_type === 'refresh_token')).toBe(false);
  });

  it('停下时续期迟迟不落定：等满上限就关，记一条告警，之前没写进文件的凭据这时不补写', async () => {
    let full = true;
    const { app, handles, sent, state, logs, writes } = await start({
      credentials: signedIn(),
      failWrite: () => full,
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 56 * 60_000);
    await outcome(refreshOf(first(handles())));
    full = false;
    vi.setSystemTime(Date.now() + 56 * 60_000);
    state.token = () => new Promise<Response>(() => {});
    void outcome(collect(first(handles()), ASK));
    await vi.waitFor(() => expect(sent.filter(s => s.form?.grant_type === 'refresh_token')).toHaveLength(2));

    const disabled = app.plugins.disable(account.name);
    await vi.waitFor(() => expect(app.plugins.getPlugin(account.name)?.state).toBe('deactivating'));
    await vi.advanceTimersByTimeAsync(35_000);
    await disabled;

    expect(logs.some(log => log.level === 'warn' && log.message.includes('不再等'))).toBe(true);
    expect(writes).toHaveLength(1);
  });

  it('令牌、长期令牌与 code_verifier 不进日志、账号页与报错', async () => {
    const { handles, pages, sent, state, logs } = await start();
    const authorize = await signIn(pages);
    const q = Object.fromEntries(authorize.searchParams);
    state.token = () =>
      Response.json(
        tokenBody({
          access_token: 'at-login',
          refresh_token: 'rt-login',
          id_token: idToken({ aud: 'oaiapp_new', sub: 'user-1', nonce: q.nonce }),
        }),
      );
    const seen: unknown[] = [
      await (await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_new' })).text(),
    ];
    const verifier = sent.find(s => s.form?.grant_type === 'authorization_code')?.form?.code_verifier;
    expect(verifier).toBeTruthy();
    seen.push(await statusOf(pages), await pages.data(PAGE, 'openaiSignInLink'));
    // 续期被拒，应答里回显了长期令牌
    expireSoon();
    state.token = () => Response.json({ error: 'invalid_request', error_description: 'bad rt-login' }, { status: 400 });
    seen.push(String((await outcome(collect(first(handles()), ASK))).error));
    state.token = () => Response.json(tokenBody({ access_token: 'at-next', refresh_token: 'rt-next' }));
    await collect(first(handles()), ASK);
    await pages.act(PAGE, 'openaiSignOut');
    seen.push(...logs.map(log => log.message));

    const shown = JSON.stringify(seen);
    for (const secret of ['at-login', 'rt-login', 'at-next', 'rt-next', String(verifier)]) {
      expect(shown).not.toContain(secret);
    }
  });

  it('两个请求同时碰上续期被拒：都报要重新登录；之后再发也报要重新登录', async () => {
    const { handles, state, sent } = await start({ credentials: signedIn() });
    expireSoon();
    state.token = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    const handle = first(handles());

    const both = await Promise.all([outcome(collect(handle, ASK)), outcome(collect(handle, ASK))]);
    const later = await outcome(collect(handle, ASK));

    for (const { error } of [...both, later]) {
      expect(String(error)).toContain('重新登录');
      expect(isDenied(error)).toBe(true);
    }
    expect(sent.filter(s => s.form?.grant_type === 'refresh_token')).toHaveLength(1);
  });

  it('凭据文件认不出、缺本机标识的当没登录过并告警；令牌字段不全的不算登录着', async () => {
    const { hostId, clientId } = signedIn();
    const cases: Array<[unknown, boolean]> = [
      ['not an object', true],
      [{ ...signedIn(), hostId: undefined }, true],
      [{ hostId, clientId, session: { accessToken: 'at-1', refreshToken: 'rt-1' } }, false],
    ];
    for (const [credentials, warned] of cases) {
      const { handles, pages, logs } = await start({ credentials });

      expect(handles()).toEqual([]);
      expect((await statusOf(pages)).状态).toBe('还没登录');
      expect(logs.some(log => log.level === 'warn' && log.message.includes('认不出'))).toBe(warned);
    }
  });

  it('凭据文件里的 access token 不合 Bearer 令牌的写法（如夹了换行）：不算登录着，不放进请求头，不进日志', async () => {
    const credentials = signedIn();
    credentials.session.accessToken = 'at-secret\nX';

    const { handles, pages, logs, sent } = await start({ credentials });

    expect(handles()).toEqual([]);
    expect((await statusOf(pages)).状态).toBe('还没登录');
    expect(sent).toEqual([]);
    expect(JSON.stringify(logs)).not.toContain('at-secret');
  });

  it('凭据文件读不出（不是不存在）：插件起不来，不当成没登录过', async () => {
    const { app, writes } = await start({
      credentials: signedIn(),
      failRead: Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }),
    });

    await vi.waitFor(() => expect(app.plugins.getPlugin(account.name)?.state).toBe('error'));
    expect(writes).toEqual([]);
  });
});

describe('账号页', () => {
  it('登录：链接带动态注册、本机回调、PKCE 与这台机器的标识；回调后换令牌、存成密钥、登记模型', async () => {
    const { pages, sent, state, stored, writes, handles } = await start();

    const authorize = await signIn(pages);

    expect(`${authorize.origin}${authorize.pathname}`).toBe(`${AUTH}/authorize`);
    const q = Object.fromEntries(authorize.searchParams);
    expect(q).toMatchObject({
      client_id: 'dynamic_agent_client',
      agent_name_hint: 'Aalis',
      response_type: 'code',
      scope: SCOPES,
      resource: 'https://api.openai.com/v1',
      code_challenge_method: 'S256',
    });
    expect(q.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    expect(q.ext_agent_host_id).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    // 这台机器的标识在第一次登录之前就存下
    expect(stored()).toEqual({ hostId: q.ext_agent_host_id });
    expect((await statusOf(pages)).状态).toBe('等你在浏览器里登录');

    state.token = () =>
      Response.json(
        tokenBody({
          id_token: idToken({
            iss: 'https://auth.openai.com',
            aud: 'oaiapp_new',
            sub: 'user-1',
            email: 'owner@example.com',
            nonce: q.nonce,
          }),
        }),
      );
    const res = await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_new', scope: SCOPES });

    expect(res.status).toBe(200);
    const exchange = sent.find(s => s.form?.grant_type === 'authorization_code');
    expect(exchange?.form).toMatchObject({
      client_id: 'oaiapp_new',
      code: 'code-1',
      redirect_uri: q.redirect_uri,
      resource: 'https://api.openai.com/v1',
    });
    const verifier = exchange?.form?.code_verifier ?? '';
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(q.code_challenge);
    expect(stored()).toMatchObject({
      clientId: 'oaiapp_new',
      hostId: q.ext_agent_host_id,
      email: 'owner@example.com',
      session: { accessToken: 'at-2', refreshToken: 'rt-2' },
    });
    expect(writes.every(w => w.secret === true)).toBe(true);
    expect(handles().map(h => h.id)).toEqual(['gpt-a', 'gpt-text']);
    expect(await statusOf(pages)).toMatchObject({ 状态: '已登录', 账号: 'owner@example.com' });
    expect(JSON.stringify(await pages.data(PAGE, 'openaiSignInLink'))).toContain(`](${USAGE_PAGE})`);
    // 回调口用完就关
    expect(await isListening(Number(new URL(q.redirect_uri).port))).toBe(false);
  });

  it('令牌端点的应答不带 scope：按请求的范围算，照常登录', async () => {
    const { pages, state, stored, handles } = await start();
    const authorize = await signIn(pages);
    const q = Object.fromEntries(authorize.searchParams);
    state.token = () =>
      Response.json(
        tokenBody({ scope: undefined, id_token: idToken({ aud: 'oaiapp_new', sub: 'user-1', nonce: q.nonce }) }),
      );

    await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_new' });

    expect(stored().session).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
    expect(handles().map(h => h.id)).toEqual(['gpt-a', 'gpt-text']);
  });

  it('已登录时又点了登录、还没登录完：照样算已登录，模型条目的刷新不撤下条目，页上有可用模型、这次的登录链接与用量页链接', async () => {
    const { pages, handles } = await start({ credentials: signedIn() });

    await signIn(pages);
    const diff = await refreshOf(first(handles()));

    expect(diff.removed).toEqual([]);
    expect(handles().map(h => h.id)).toEqual(['gpt-a', 'gpt-text']);
    expect(await statusOf(pages)).toMatchObject({ 状态: '已登录', 可用模型: ['gpt-a', 'gpt-text'] });
    const markdown = String(plain(await pages.data(PAGE, 'openaiSignInLink')));
    expect(markdown).toContain('[Continue with ChatGPT](https://auth.openai.com/');
    expect(markdown).toContain(`](${USAGE_PAGE})`);
  });

  it('前一次登录的回调排在后点的登录之后完成：存下它换来的令牌，只清掉它自己的等待，后一次的链接与回调口留着', async () => {
    const { authorize, handles, stored, pages } = await queued(host => host.act(PAGE, 'openaiSignIn'), false);

    expect(stored().session).toMatchObject({ accessToken: 'at-login' });
    const link = /\((https:[^)]+)\)/.exec(String(plain(await pages.data(PAGE, 'openaiSignInLink'))))?.[1] ?? '';
    const redirect = new URL(new URL(link).searchParams.get('redirect_uri') ?? '');
    expect(redirect.port).not.toBe(new URL(authorize.searchParams.get('redirect_uri') ?? '').port);
    expect(await isListening(Number(redirect.port))).toBe(true);
    expect((await statusOf(pages)).状态).toBe('已登录');
    expect(handles().map(h => h.id)).toEqual(['gpt-a', 'gpt-text']);
  });

  it('前一次登录的回调排在后点的登录之后、换令牌没成：后一次登录成功后页上不再显示上次登录没成的原因', async () => {
    const { handles, sent, state, pages } = await start({ credentials: signedIn() });
    const servers = watchServers();
    const before = await signIn(pages);
    expireSoon();
    let release = () => {};
    const held = new Promise<void>(r => (release = r));
    let nonce = '';
    state.token = async request => {
      if (request.form?.grant_type === 'refresh_token') {
        await held;
        return Response.json(tokenBody());
      }
      if (request.form?.code === 'code-1') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json(tokenBody({ id_token: idToken({ aud: 'oaiapp_saved', sub: 'user-1', nonce }) }));
    };
    // 续期挂着；排在它后面的依次是再点一次登录、前一次登录的回调换令牌
    const request = outcome(collect(first(handles()), ASK));
    await vi.waitFor(() => expect(sent.some(s => s.form?.grant_type === 'refresh_token')).toBe(true));
    const clicked = pages.act(PAGE, 'openaiSignIn');
    let arrived = false;
    servers[0].once('request', () => {
      arrived = true;
    });
    const answered = callback(before, { code: 'code-1', state: before.searchParams.get('state') ?? '' });
    await vi.waitFor(() => expect(arrived).toBe(true));
    release();
    await Promise.all([request, clicked]);
    expect((await answered).status).toBe(400);
    expect((await statusOf(pages)).上次登录).toBeDefined();

    const link = /\((https:[^)]+)\)/.exec(String(plain(await pages.data(PAGE, 'openaiSignInLink'))))?.[1] ?? '';
    const after = new URL(link);
    nonce = after.searchParams.get('nonce') ?? '';
    const res = await callback(after, { code: 'code-2', state: after.searchParams.get('state') ?? '' });

    expect(res.status).toBe(200);
    expect(await statusOf(pages)).toMatchObject({ 状态: '已登录' });
    expect((await statusOf(pages)).上次登录).toBeUndefined();
  });

  /**
   * 续期挂着，先前那次登录的回调与 behind 排在它后面（callbackFirst 时回调在前），再放开续期。交回 start 交回的、先前那次登录的
   * 授权地址与回调页的应答
   */
  async function queued(behind: (pages: ReturnType<typeof pageHost>) => unknown, callbackFirst: boolean) {
    const started = await start({ credentials: signedIn() });
    const { handles, sent, state, pages } = started;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const servers = watchServers();
    const authorize = await signIn(pages);
    const q = Object.fromEntries(authorize.searchParams);
    vi.setSystemTime(Date.now() + 56 * 60_000);
    let release = () => {};
    const gate = new Promise<void>(r => (release = r));
    state.token = async request => {
      if (request.form?.grant_type === 'refresh_token') {
        await gate;
        return Response.json(tokenBody());
      }
      return Response.json(
        tokenBody({
          access_token: 'at-login',
          refresh_token: 'rt-login',
          id_token: idToken({ aud: 'oaiapp_saved', sub: 'user-1', nonce: q.nonce }),
        }),
      );
    };
    const request = outcome(collect(first(handles()), ASK));
    await vi.waitFor(() => expect(sent.some(s => s.form?.grant_type === 'refresh_token')).toBe(true));
    let arrived = false;
    servers[0].once('request', () => {
      arrived = true;
    });
    const back = async () => {
      const answered = callback(authorize, { code: 'code-1', state: q.state });
      await vi.waitFor(() => expect(arrived).toBe(true));
      return { answered };
    };
    const early = callbackFirst ? await back() : undefined;
    const done = behind(pages);
    const { answered } = early ?? (await back());
    release();
    const [reply] = await Promise.all([answered, request, done]);
    return { ...started, authorize, reply };
  }

  it('登录的回调回来了、还排在续期后面时点了退出登录：不换令牌，回调页说链接过期，退出之后还没登录；再点登录照常', async () => {
    const { reply, sent, state, stored, pages } = await queued(host => host.act(PAGE, 'openaiSignOut'), true);

    expect(reply.status).toBe(400);
    expect(await reply.text()).toContain('这个登录链接已经用过或过期了');
    expect(sent.some(s => s.form?.grant_type === 'authorization_code')).toBe(false);
    expect(stored().session).toBeUndefined();
    expect((await statusOf(pages)).状态).toBe('还没登录');

    const authorize = await signIn(pages);
    const q = Object.fromEntries(authorize.searchParams);
    state.token = () =>
      Response.json(tokenBody({ id_token: idToken({ aud: 'oaiapp_saved', sub: 'user-1', nonce: q.nonce }) }));
    expect((await callback(authorize, { code: 'code-2', state: q.state })).status).toBe(200);
    expect((await statusOf(pages)).状态).toBe('已登录');
  });

  it('等着登录、又有续期挂着时点退出登录：当场关掉回调口、页上不再给登录链接、账号页重取，不等续期落定', async () => {
    const { handles, sent, state, pages } = await start({ credentials: signedIn() });
    const servers = watchServers();
    await signIn(pages);
    expireSoon();
    let release = () => {};
    state.token = () => new Promise<Response>(resolve => (release = () => resolve(Response.json(tokenBody()))));
    const request = outcome(collect(first(handles()), ASK));
    await vi.waitFor(() => expect(sent.some(s => s.form?.grant_type === 'refresh_token')).toBe(true));
    const before = pages.invalidations.length;

    const signOut = pages.act(PAGE, 'openaiSignOut');
    await request;

    expect(servers[0].listening).toBe(false);
    expect(pages.invalidations.length).toBeGreaterThan(before);
    expect((await statusOf(pages)).状态).toBe('还没登录');
    expect(String(plain(await pages.data(PAGE, 'openaiSignInLink')))).not.toContain('Continue with ChatGPT');
    release();
    await signOut;
  });

  it('点登录还排在续期后面时点了退出登录：轮到它时作废，不开回调口，回执说链接过期', async () => {
    const { handles, sent, state, pages } = await start({ credentials: signedIn() });
    const servers = watchServers();
    expireSoon();
    let release = () => {};
    state.token = () => new Promise<Response>(resolve => (release = () => resolve(Response.json(tokenBody()))));
    const request = outcome(collect(first(handles()), ASK));
    await vi.waitFor(() => expect(sent.some(s => s.form?.grant_type === 'refresh_token')).toBe(true));

    const clicked = pages.act(PAGE, 'openaiSignIn');
    const signOut = pages.act(PAGE, 'openaiSignOut');
    await request;
    release();
    const reply = await clicked;
    await signOut;

    expect(String(plain(replyOf(reply)))).toContain('这个登录链接已经用过或过期了');
    expect(servers).toEqual([]);
    expect((await statusOf(pages)).状态).toBe('还没登录');
  });

  it('点了登录、回调口还没开好时点了退出登录：回调口开好随即关掉，页上不给登录链接', async () => {
    let release = () => {};
    const { pages, writes } = await start({ holdWrites: new Promise<void>(r => (release = r)) });
    const servers = watchServers();
    const clicked = pages.act(PAGE, 'openaiSignIn');
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    const signOut = pages.act(PAGE, 'openaiSignOut');
    release();
    await Promise.all([clicked, signOut]);

    expect(servers.map(server => server.listening)).toEqual([false]);
    expect((await statusOf(pages)).状态).toBe('还没登录');
  });

  it('登录的回调回来了、还在排队时 10 分钟到了：照常换令牌、登录成功', async () => {
    const { reply, stored, pages } = await queued(() => vi.advanceTimersByTime(10 * 60_000), true);

    expect(reply.status).toBe(200);
    expect(stored().session).toMatchObject({ accessToken: 'at-login' });
    expect(await statusOf(pages)).toMatchObject({ 状态: '已登录' });
  });

  it('登录换来的令牌写不进凭据文件：回调页报存不了凭据，原因在日志里记一条，登录不算成', async () => {
    let full = false;
    const { pages, state, logs, handles } = await start({ failWrite: () => full });
    const authorize = await signIn(pages);
    const q = Object.fromEntries(authorize.searchParams);
    state.token = () => {
      full = true;
      return Response.json(tokenBody({ id_token: idToken({ aud: 'oaiapp_new', sub: 'user-1', nonce: q.nonce }) }));
    };

    const res = await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_new' });

    expect(res.status).toBe(400);
    expect(await res.text()).toContain('存不了 OpenAI 账号的凭据');
    expect(logs.filter(log => log.message.includes('ENOSPC'))).toHaveLength(1);
    expect((await statusOf(pages)).状态).toBe('还没登录');
    expect(handles()).toEqual([]);
  });

  it('登录服务的应答读到一半断开：回调页与上次登录写连不上登录服务，原因在日志里记一条', async () => {
    const { pages, state, logs } = await start();
    const authorize = await signIn(pages);
    state.token = broken;

    const res = await callback(authorize, {
      code: 'code-1',
      state: authorize.searchParams.get('state') ?? '',
      client_id: 'oaiapp_new',
    });

    expect(res.status).toBe(400);
    expect(await res.text()).toContain('连不上 OpenAI 的登录服务');
    expect(String((await statusOf(pages)).上次登录)).toContain('连不上 OpenAI 的登录服务');
    expect(logs.filter(log => log.message.includes('terminated'))).toHaveLength(1);
  });

  it('第一次点登录时本机标识写不进凭据文件：回执报存不了凭据，原因在日志里记一条；再点一次照样存下', async () => {
    let full = true;
    const { pages, logs, stored } = await start({ failWrite: () => full });

    const reply = await pages.act(PAGE, 'openaiSignIn');
    expect(reply.status).toBe(500);
    expect(String(plain(replyOf(reply)))).toContain('存不了');
    expect(logs.filter(log => log.message.includes('ENOSPC'))).toHaveLength(1);

    full = false;
    const authorize = await signIn(pages);
    expect(stored()).toEqual({ hostId: authorize.searchParams.get('ext_agent_host_id') });
  });

  it('回调口收到解析不了的请求目标（如 //%zz）：回 404，照样等着登录', async () => {
    const { pages } = await start();
    const port = Number(new URL((await signIn(pages)).searchParams.get('redirect_uri') ?? '').port);

    expect(await rawRequest(port, '//%zz')).toMatch(/^HTTP\/1\.1 404/);
    expect((await statusOf(pages)).状态).toBe('等你在浏览器里登录');
  });

  it('点登录与登录完成都刷新账号页', async () => {
    const { pages, state } = await start();
    const count = () => pages.invalidations.filter(call => call.pageKey === PAGE).length;

    const authorize = await signIn(pages);
    const afterClick = count();
    const q = Object.fromEntries(authorize.searchParams);
    state.token = () =>
      Response.json(tokenBody({ id_token: idToken({ aud: 'oaiapp_new', sub: 'user-1', nonce: q.nonce }) }));
    await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_new' });

    expect(afterClick).toBeGreaterThan(0);
    expect(count()).toBeGreaterThan(afterClick);
  });

  it('续期换了令牌的有效期：账号页随之刷新，页上是新的到期时刻', async () => {
    const { handles, pages } = await start({ credentials: signedIn() });
    const count = () => pages.invalidations.filter(call => call.pageKey === PAGE).length;
    const before = (await statusOf(pages)).令牌有效到;
    const invalidated = count();
    expireSoon();

    await collect(first(handles()), ASK);

    expect(count()).toBeGreaterThan(invalidated);
    expect((await statusOf(pages)).令牌有效到).not.toBe(before);
  });

  it('模型条目的刷新增删了模型：账号页随之刷新，页上是现在的可用模型', async () => {
    const { handles, state, pages } = await start({ credentials: signedIn() });
    const count = () => pages.invalidations.filter(call => call.pageKey === PAGE).length;
    const invalidated = count();
    state.models = () => Response.json({ models: [MODEL, { ...MODEL, slug: 'gpt-new' }] });

    await refreshOf(first(handles()));

    expect(count()).toBeGreaterThan(invalidated);
    expect((await statusOf(pages)).可用模型).toEqual(['gpt-a', 'gpt-new']);
  });

  it('回调口只认 GET /auth/callback：别的方法与路径回 404，不换令牌，还在等', async () => {
    const { pages, sent } = await start();
    const authorize = await signIn(pages);
    const q = Object.fromEntries(authorize.searchParams);
    const query = new URLSearchParams({ code: 'code-1', state: q.state, client_id: 'oaiapp_new' });

    const post = await realFetch(`${q.redirect_uri}?${query}`, { method: 'POST' });
    const other = await realFetch(`${new URL(q.redirect_uri).origin}/other?${query}`);

    expect([post.status, other.status]).toEqual([404, 404]);
    expect(sent.some(s => s.form?.grant_type === 'authorization_code')).toBe(false);
    expect((await statusOf(pages)).状态).toBe('等你在浏览器里登录');
  });

  it('同一个授权结果同时回来两次：只换一次令牌，另一次回已经用过', async () => {
    const { pages, state, sent } = await start();
    const authorize = await signIn(pages);
    const q = Object.fromEntries(authorize.searchParams);
    state.token = () =>
      Response.json(tokenBody({ id_token: idToken({ aud: 'oaiapp_new', sub: 'user-1', nonce: q.nonce }) }));
    const params = { code: 'code-1', state: q.state, client_id: 'oaiapp_new' };

    const replies = await Promise.all([callback(authorize, params), callback(authorize, params)]);

    expect(replies.map(res => res.status).sort()).toEqual([200, 400]);
    expect(sent.filter(s => s.form?.grant_type === 'authorization_code')).toHaveLength(1);
  });

  it('登录没成：回调页回 400，页上的文字经过转义', async () => {
    const { pages } = await start();
    const authorize = await signIn(pages);

    const res = await callback(authorize, {
      error: '<script>x</script>',
      state: authorize.searchParams.get('state') ?? '',
    });
    const html = await res.text();

    expect(res.status).toBe(400);
    expect(html).toContain('&#60;script&#62;');
    expect(html).not.toContain('<script>');
  });

  it('回调参数不对（client id 还是动态注册用的、与已登记的不同）：不换令牌，页面写明原因', async () => {
    const cases: Array<[unknown, string, string]> = [
      [undefined, 'dynamic_agent_client', '缺少授权码或签发的 client id'],
      [{ ...signedIn(), session: undefined }, 'oaiapp_other', '与已登记的不同'],
    ];
    for (const [credentials, clientId, reason] of cases) {
      const { pages, sent } = await start({ credentials });
      const authorize = await signIn(pages);

      await callback(authorize, {
        code: 'code-1',
        state: authorize.searchParams.get('state') ?? '',
        client_id: clientId,
      });

      expect(sent.some(s => s.form?.grant_type === 'authorization_code')).toBe(false);
      expect(String((await statusOf(pages)).上次登录)).toContain(reason);
    }
  });

  it('再点登录时清掉上一次没成的原因', async () => {
    const { pages } = await start();
    const authorize = await signIn(pages);
    await callback(authorize, { error: 'access_denied', state: authorize.searchParams.get('state') ?? '' });
    expect((await statusOf(pages)).上次登录).toBeDefined();

    await signIn(pages);

    expect((await statusOf(pages)).上次登录).toBeUndefined();
  });

  it('state 对不上的回调不认：回 400，不换令牌，还在等', async () => {
    const { pages, sent } = await start();
    const authorize = await signIn(pages);

    const res = await callback(authorize, { code: 'code-1', state: 'forged', client_id: 'oaiapp_new' });

    expect(res.status).toBe(400);
    expect(sent.some(s => s.form?.grant_type === 'authorization_code')).toBe(false);
    expect((await statusOf(pages)).状态).toBe('等你在浏览器里登录');
  });

  it('在 OpenAI 那边拒绝授权：不换令牌，回调口关掉，页面写上次登录没成', async () => {
    const { pages, sent } = await start();
    const authorize = await signIn(pages);
    const q = Object.fromEntries(authorize.searchParams);

    await callback(authorize, { error: 'access_denied', state: q.state });

    expect(sent.some(s => s.form?.grant_type === 'authorization_code')).toBe(false);
    expect(await isListening(Number(new URL(q.redirect_uri).port))).toBe(false);
    const status = await statusOf(pages);
    expect(status.状态).toBe('还没登录');
    expect(String(status.上次登录)).toContain('access_denied');
  });

  it('id_token 的 nonce、aud 对不上或缺 sub，或没授予订阅额度权限：不存令牌，不登记模型', async () => {
    const cases: Array<(nonce: string) => Record<string, unknown>> = [
      () => tokenBody({ id_token: idToken({ aud: 'oaiapp_new', sub: 'user-1', nonce: 'other' }) }),
      nonce => tokenBody({ id_token: idToken({ aud: 'oaiapp_other', sub: 'user-1', nonce }) }),
      nonce => tokenBody({ id_token: idToken({ aud: 'oaiapp_new', nonce }) }),
      nonce =>
        tokenBody({
          id_token: idToken({ aud: 'oaiapp_new', sub: 'user-1', nonce }),
          scope: 'openid profile email offline_access',
        }),
    ];
    for (const reply of cases) {
      const { pages, state, stored, handles } = await start();
      const q = Object.fromEntries((await signIn(pages)).searchParams);
      state.token = () => Response.json(reply(q.nonce));

      await callback(new URL(`${AUTH}/authorize?${new URLSearchParams(q)}`), {
        code: 'code-1',
        state: q.state,
        client_id: 'oaiapp_new',
      });

      expect(stored()?.session).toBeUndefined();
      expect(handles()).toEqual([]);
    }
  });

  it('再次登录沿用已登记的 client id 与这台机器的标识，不带应用名，带上次的邮箱', async () => {
    const { pages } = await start({ credentials: { ...signedIn(), session: undefined } });

    const q = Object.fromEntries((await signIn(pages)).searchParams);

    expect(q).toMatchObject({
      client_id: 'oaiapp_saved',
      ext_agent_host_id: 'urn:uuid:00000000-0000-4000-8000-000000000001',
      login_hint: 'owner@example.com',
    });
    expect(q.agent_name_hint).toBeUndefined();
  });

  it('第一次登录换令牌没成：回调带回的签发 client id 照样存下，再点登录沿用它、不再做动态注册', async () => {
    const { pages, sent, state, stored } = await start();
    state.token = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    const authorize = await signIn(pages);
    const q = Object.fromEntries(authorize.searchParams);

    const res = await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_issued' });

    expect(res.status).toBe(400);
    expect(sent.find(s => s.form?.grant_type === 'authorization_code')?.form?.client_id).toBe('oaiapp_issued');
    expect(stored()).toEqual({ hostId: q.ext_agent_host_id, clientId: 'oaiapp_issued' });
    const again = Object.fromEntries((await signIn(pages)).searchParams);
    expect(again.client_id).toBe('oaiapp_issued');
    expect(again.agent_name_hint).toBeUndefined();
  });

  it('本机已存下 client id 之后才到的动态注册回调换令牌没成：不拿它带回的 client id 盖掉已存的，登录照旧', async () => {
    const { pages, state, stored } = await start();
    const servers = watchServers();
    const before = Object.fromEntries((await signIn(pages)).searchParams);
    const port = Number(new URL(before.redirect_uri).port);
    let accepted: Socket | undefined;
    servers[0].once('connection', socket => {
      accepted = socket;
    });
    // 前一次的回调在再点登录关掉回调口时已经收进一半：它排在后一次点登录之后处理
    const socket = connect(port, '127.0.0.1');
    restore.push(() => socket.destroy());
    const replied = new Promise<string>(resolve => {
      let data = '';
      socket.on('data', chunk => {
        data += chunk.toString();
      });
      socket.on('close', () => resolve(data));
    });
    const query = new URLSearchParams({ code: 'code-1', state: before.state, client_id: 'oaiapp_first' });
    socket.write(`GET /auth/callback?${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
    await vi.waitFor(() => expect(accepted?.bytesRead).toBeGreaterThan(0));
    const authorize = await signIn(pages);
    const after = Object.fromEntries(authorize.searchParams);
    expect(after.client_id).toBe('dynamic_agent_client');
    state.token = () =>
      Response.json(tokenBody({ id_token: idToken({ aud: 'oaiapp_first', sub: 'user-1', nonce: before.nonce }) }));
    socket.write('Connection: close\r\n\r\n');
    expect(await replied).toMatch(/^HTTP\/1\.1 200/);

    state.token = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    await callback(authorize, { code: 'code-2', state: after.state, client_id: 'oaiapp_second' });

    expect(stored()).toMatchObject({ clientId: 'oaiapp_first', session: { accessToken: 'at-2' } });
  });

  /** 换到的另一个账号：令牌端点交回它的令牌，aud 是这次动态注册签发的 client id */
  const otherAccount = (nonce: string) =>
    tokenBody({
      access_token: 'at-other',
      refresh_token: 'rt-other',
      id_token: idToken({ aud: 'oaiapp_other', sub: 'user-2', email: 'other@example.com', nonce }),
    });

  it('换一个账号登录：重新做动态注册，等浏览器回来时原来的账号照常用；登录成功后 client id、邮箱、令牌一起换掉', async () => {
    const saved = signedIn();
    const { pages, handles, sent, state, stored, writes } = await start({ credentials: saved });

    const authorize = await signIn(pages, 'openaiSwitchAccount');

    const q = Object.fromEntries(authorize.searchParams);
    expect(q).toMatchObject({
      client_id: 'dynamic_agent_client',
      agent_name_hint: 'Aalis',
      ext_agent_host_id: saved.hostId,
      code_challenge_method: 'S256',
    });
    expect(q.login_hint).toBeUndefined();
    expect(authorize.href).not.toContain('oaiapp_saved');
    expect(writes).toEqual([]);
    expect(await statusOf(pages)).toMatchObject({
      状态: '已登录',
      账号: 'owner@example.com',
      可用模型: ['gpt-a', 'gpt-text'],
    });
    await collect(first(handles()), ASK);
    expect(responsesOf(sent).at(-1)?.headers.get('authorization')).toBe('Bearer at-1');

    state.token = () => Response.json(otherAccount(q.nonce));
    state.models = () => Response.json({ models: [{ ...MODEL, slug: 'gpt-other' }] });
    const res = await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_other' });

    expect(res.status).toBe(200);
    const exchange = sent.find(s => s.form?.grant_type === 'authorization_code');
    expect(exchange?.form?.client_id).toBe('oaiapp_other');
    expect(stored()).toEqual({
      hostId: saved.hostId,
      clientId: 'oaiapp_other',
      email: 'other@example.com',
      session: { accessToken: 'at-other', refreshToken: 'rt-other', expiresAt: expect.any(Number) },
    });
    expect(await statusOf(pages)).toMatchObject({ 状态: '已登录', 账号: 'other@example.com', 可用模型: ['gpt-other'] });
    expect(await isListening(Number(new URL(q.redirect_uri).port))).toBe(false);
  });

  /** 请求途中换好账号的几种时刻：第一次请求怎么答，答之前账号与模型列表换到了哪一步 */
  const switched: Array<[string, number, boolean]> = [
    ['第一次回 429，等着重发时账号与模型列表都换好了', 429, true],
    ['第一次回 401，这时账号与模型列表都换好了', 401, true],
    ['第一次回 429，这时账号换好了、模型列表还没取回来', 429, false],
    ['第一次回 401，这时账号换好了、模型列表还没取回来', 401, false],
  ];
  it.each(switched)('请求途中换了账号（%s）：重发时不带新账号没有的档位', async (_when, status, listed) => {
    const { app, pages, handles, sent, state } = await start({ credentials: signedIn() });
    restore.push(skipRetryWaits(app));
    const authorize = await signIn(pages, 'openaiSwitchAccount');
    const q = Object.fromEntries(authorize.searchParams);
    let deliver = () => {};
    state.token = () => Response.json(otherAccount(q.nonce));
    state.models = () => {
      const models = Response.json({ models: [{ ...MODEL, supported_reasoning_levels: [{ effort: 'low' }] }] });
      return listed ? models : new Promise(resolve => (deliver = () => resolve(models)));
    };
    let answered: Promise<Response> | undefined;
    state.reply = async () => {
      state.reply = () => sse(textReply(['好']));
      answered = callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_other' });
      if (listed) await answered;
      else await vi.waitFor(() => expect(sent.filter(s => s.url.endsWith('/v1/models'))).toHaveLength(2));
      return new Response('', { status });
    };

    await collect(first(handles()), { ...ASK, think: 'xhigh', sessionId: 's' });
    deliver();
    await answered;

    // 列表换好之后整段重来的按新账号的默认档；其余的不写档位，由服务端定
    const effort = status === 429 && listed ? { effort: 'low' } : undefined;
    expect(responsesOf(sent).map(s => [s.headers.get('authorization'), s.json?.reasoning])).toEqual([
      ['Bearer at-1', { effort: 'xhigh' }],
      ['Bearer at-other', effort],
    ]);
    await collect(first(handles()), { ...ASK, think: 'low' });
    expect(responsesOf(sent).at(-1)?.json?.reasoning).toEqual({ effort: 'low' });
  });

  it('「OpenAI 账号」页上三个按钮依次是登录、换一个账号登录、退出登录', async () => {
    const { pages } = await start();

    const view = pages.view(PAGE);
    const [buttons] = (view.content as Array<{ type: string; actions?: string[] }>).filter(c => c.type === 'actions');
    expect(buttons.actions?.map(name => plain(view.actions?.[name].label))).toEqual([
      '登录',
      '换一个账号登录',
      '退出登录',
    ]);
  });

  type Started = Awaited<ReturnType<typeof start>>;
  /** 换账号没成的各种情形：点「换一个账号登录」之后走到没成为止 */
  const failures: Array<[string, (started: Started, disk: { full: boolean }) => Promise<unknown>]> = [
    [
      '在 OpenAI 那边没有授权',
      async ({ pages }) => {
        const authorize = await signIn(pages, 'openaiSwitchAccount');
        await callback(authorize, { error: 'access_denied', state: authorize.searchParams.get('state') ?? '' });
      },
    ],
    [
      '换令牌没成',
      async ({ pages, state }) => {
        const authorize = await signIn(pages, 'openaiSwitchAccount');
        state.token = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
        const q = Object.fromEntries(authorize.searchParams);
        await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_other' });
      },
    ],
    [
      '令牌写不进凭据文件',
      async ({ pages, state }, disk) => {
        const authorize = await signIn(pages, 'openaiSwitchAccount');
        const q = Object.fromEntries(authorize.searchParams);
        state.token = () => Response.json(otherAccount(q.nonce));
        disk.full = true;
        const res = await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_other' });
        disk.full = false;
        expect(await res.text()).toContain('存不了 OpenAI 账号的凭据');
      },
    ],
    [
      '十分钟没登录完',
      async ({ pages }) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
        await signIn(pages, 'openaiSwitchAccount');
        vi.advanceTimersByTime(10 * 60_000);
        vi.useRealTimers();
      },
    ],
    [
      '还没登录完又点了登录',
      async ({ pages }) => {
        await signIn(pages, 'openaiSwitchAccount');
        await signIn(pages);
      },
    ],
    [
      '换令牌途中插件停用，之后再启用',
      async ({ app, pages, sent, state }) => {
        const authorize = await signIn(pages, 'openaiSwitchAccount');
        state.token = held;
        const q = Object.fromEntries(authorize.searchParams);
        const answered = callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_other' });
        await vi.waitFor(() => expect(sent.some(s => s.form?.grant_type === 'authorization_code')).toBe(true));
        await app.plugins.disable(account.name);
        await answered;
        await app.plugins.enable(account.name);
      },
    ],
  ];

  it.each(failures)('换一个账号登录没成（%s）：原来登录着的一直登录着，模型照用，续期照旧', async (_when, fail) => {
    const saved = signedIn();
    const disk = { full: false };
    const started = await start({ credentials: saved, failWrite: () => disk.full });
    const { pages, handles, sent, state, stored } = started;

    await fail(started, disk);

    expect(stored()).toEqual(saved);
    expect(await statusOf(pages)).toMatchObject({
      状态: '已登录',
      账号: 'owner@example.com',
      可用模型: ['gpt-a', 'gpt-text'],
    });
    state.token = () => Response.json(tokenBody());
    expireSoon();
    expect(textOf(await collect(first(handles()), ASK))).toBe('好');
    expect(sent.filter(s => s.form?.grant_type === 'refresh_token').map(s => s.form)).toMatchObject([
      { client_id: 'oaiapp_saved', refresh_token: 'rt-1' },
    ]);
    expect(stored()).toMatchObject({ clientId: 'oaiapp_saved', email: 'owner@example.com' });
  });

  it.each(failures)('换一个账号登录没成（%s）：原来退出了的，再点登录照旧用原来的登记', async (_when, fail) => {
    const saved = { ...signedIn(), session: undefined };
    const disk = { full: false };
    const started = await start({ credentials: saved, failWrite: () => disk.full });
    const { pages, stored } = started;

    await fail(started, disk);

    expect(stored()).toEqual(JSON.parse(JSON.stringify(saved)));
    const q = Object.fromEntries((await signIn(pages)).searchParams);
    expect(q).toMatchObject({
      client_id: 'oaiapp_saved',
      ext_agent_host_id: saved.hostId,
      login_hint: 'owner@example.com',
    });
    expect(q.agent_name_hint).toBeUndefined();
  });

  it('等着换一个账号登录时退出登录：回调口关掉，退出的是原来的账号，再点登录照旧用它的登记', async () => {
    const { pages, sent, stored } = await start({ credentials: signedIn() });
    const authorize = await signIn(pages, 'openaiSwitchAccount');

    await pages.act(PAGE, 'openaiSignOut');

    expect(await isListening(Number(new URL(authorize.searchParams.get('redirect_uri') ?? '').port))).toBe(false);
    expect(sent.find(s => s.url === 'https://auth.openai.com/oauth/revoke')?.form).toMatchObject({
      token: 'rt-1',
      client_id: 'oaiapp_saved',
    });
    expect(stored()).toEqual({ ...signedIn(), session: undefined });
    expect((await signIn(pages)).searchParams.get('client_id')).toBe('oaiapp_saved');
  });

  it('等着换一个账号登录时原来的账号续了期：照常存下；登录成功后换成新账号的，原来的令牌一个不留', async () => {
    const { pages, handles, sent, state, stored } = await start({ credentials: signedIn() });
    const authorize = await signIn(pages, 'openaiSwitchAccount');
    const q = Object.fromEntries(authorize.searchParams);
    state.token = request =>
      Response.json(request.form?.grant_type === 'refresh_token' ? tokenBody() : otherAccount(q.nonce));
    expireSoon();

    await collect(first(handles()), ASK);
    expect(stored()).toMatchObject({ clientId: 'oaiapp_saved', session: { refreshToken: 'rt-2' } });
    await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_other' });

    expect(stored()).toMatchObject({ clientId: 'oaiapp_other', session: { refreshToken: 'rt-other' } });
    expect(JSON.stringify(stored())).not.toMatch(/at-1|rt-1|at-2|rt-2|oaiapp_saved|owner@example\.com/);
    await collect(first(handles()), ASK);
    expect(responsesOf(sent).at(-1)?.headers.get('authorization')).toBe('Bearer at-other');
  });

  it('从没登记过的点换一个账号登录：与点登录一样，回调带回的 client id 在换令牌之前存下，没成的再点登录沿用它', async () => {
    const { pages, state, stored } = await start();
    const authorize = await signIn(pages, 'openaiSwitchAccount');
    const q = Object.fromEntries(authorize.searchParams);
    expect(q).toMatchObject({ client_id: 'dynamic_agent_client', agent_name_hint: 'Aalis' });
    expect(stored()).toEqual({ hostId: q.ext_agent_host_id });
    state.token = () => Response.json({ error: 'invalid_grant' }, { status: 400 });

    await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_issued' });

    expect(stored()).toEqual({ hostId: q.ext_agent_host_id, clientId: 'oaiapp_issued' });
    expect((await signIn(pages)).searchParams.get('client_id')).toBe('oaiapp_issued');
  });

  it('两个账号都有的模型：上下文长度、能力与推理档位就地换成新账号的，先前取的句柄照常能用，登记的先后不变', async () => {
    const { pages, handles, sent, state } = await start({ credentials: signedIn() });
    const before = handles();
    const authorize = await signIn(pages, 'openaiSwitchAccount');
    const q = Object.fromEntries(authorize.searchParams);
    state.token = () => Response.json(otherAccount(q.nonce));
    state.models = () =>
      Response.json({
        models: [
          { ...MODEL, slug: 'gpt-other' },
          MODELS[2],
          {
            ...MODEL,
            context_window: 128000,
            input_modalities: ['text'],
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }],
          },
        ],
      });

    await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_other' });

    expect(handles().map(h => h.id)).toEqual(['gpt-a', 'gpt-text', 'gpt-other']);
    expect(first(before).contextLength).toBe(128000);
    expect(first(before).capabilities).not.toContain('vision');
    expect(first(before).thinking?.levels.map(level => level.id)).toEqual(['low', 'medium']);
    await collect(first(before), { ...ASK, think: 'low' });
    expect(responsesOf(sent)[0].headers.get('authorization')).toBe('Bearer at-other');
  });

  it('换了账号之后：原来账号的 replay 不带给新账号，那条回复写成文字与函数调用；回 401 时才换到新账号的，重发时同样', async () => {
    const { handles, sent, state, pages } = await start({ credentials: signedIn() });
    const call = { id: 'call_9', type: 'function' as const, function: { name: 'weather', arguments: '{}' } };
    const reasoning = { type: 'reasoning', id: 'rs_9', encrypted_content: 'enc9' };
    state.reply = () =>
      sse([
        {
          type: 'response.completed',
          response: {
            output: [reasoning, { type: 'function_call', call_id: 'call_9', name: 'weather', arguments: '{}' }],
          },
        },
      ]);
    const done = doneOf(await collect(first(handles()), ASK));
    const request: ChatModelRequest = {
      messages: [
        ...ASK.messages,
        { role: 'assistant', content: '我查查', toolCalls: [call], replay: done?.replay },
        { role: 'tool', toolCallId: 'call_9', content: '晴' },
      ],
    };
    const authorize = await signIn(pages, 'openaiSwitchAccount');
    const q = Object.fromEntries(authorize.searchParams);
    state.token = () => Response.json(otherAccount(q.nonce));
    // 带着原来账号的令牌发出之后才换好账号，服务端回 401
    state.reply = async () => {
      state.reply = () => sse(textReply(['好']));
      await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_other' });
      return new Response('', { status: 401 });
    };

    await collect(first(handles()), request);
    await collect(first(handles()), request);

    const rebuilt = [
      { role: 'assistant', content: '我查查' },
      { type: 'function_call', call_id: 'call_9', name: 'weather', arguments: '{}' },
    ];
    expect(
      responsesOf(sent)
        .slice(1)
        .map(s => [s.headers.get('authorization'), (s.json?.input as unknown[]).slice(1, -1)]),
    ).toEqual([
      ['Bearer at-1', done?.replay?.data],
      ['Bearer at-other', rebuilt],
      ['Bearer at-other', rebuilt],
    ]);
  });

  it('换账号之后那次取不到模型列表：原来的条目留着，经它的刷新拿新账号的令牌再取', async () => {
    const { pages, handles, sent, state } = await start({ credentials: signedIn() });
    const authorize = await signIn(pages, 'openaiSwitchAccount');
    const q = Object.fromEntries(authorize.searchParams);
    state.token = () => Response.json(otherAccount(q.nonce));
    state.models = () => new Response('down', { status: 500 });

    const res = await callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_other' });

    expect(res.status).toBe(200);
    expect(handles().map(h => h.id)).toEqual(['gpt-a', 'gpt-text']);
    expect(pages.notices()).toEqual([]);
    state.models = () => Response.json({ models: [MODEL, { ...MODEL, slug: 'gpt-other' }] });
    expect(await refreshOf(first(handles()))).toEqual({ added: ['gpt-other'], removed: ['gpt-text'], total: 2 });
    expect(sent.at(-1)?.headers.get('authorization')).toBe('Bearer at-other');
  });

  it('连点两次登录：只留后一次的回调口，这台机器的标识只定一个', async () => {
    const { pages, stored } = await start();
    const servers = watchServers();

    await Promise.all([pages.act(PAGE, 'openaiSignIn'), pages.act(PAGE, 'openaiSignIn')]);

    const markdown = String(plain(await pages.data(PAGE, 'openaiSignInLink')));
    const link = new URL(/\((https:[^)]+)\)/.exec(markdown)?.[1] ?? '');
    const open = servers.filter(server => server.listening);
    expect(servers).toHaveLength(2);
    expect(open).toHaveLength(1);
    expect(String((open[0].address() as { port: number }).port)).toBe(
      new URL(link.searchParams.get('redirect_uri') ?? '').port,
    );
    expect(link.searchParams.get('ext_agent_host_id')).toBe(stored().hostId);
  });

  it('点了登录、回调口还没开好时插件停用：停用等这次登录落定，回调口不留', async () => {
    let release = () => {};
    const { app, pages, writes } = await start({ holdWrites: new Promise<void>(r => (release = r)) });
    const servers = watchServers();
    const act = outcome(pages.act(PAGE, 'openaiSignIn'));
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    const disabled = app.plugins.disable(account.name);
    await vi.waitFor(() => expect(app.plugins.getPlugin(account.name)?.state).toBe('deactivating'));
    release();
    await disabled;
    await act;

    expect(servers.filter(server => server.listening)).toEqual([]);
  });

  it('回调口报错（如接连接时文件句柄用尽）：记 warn，进程不崩，照样等着登录', async () => {
    const { pages, logs } = await start();
    const servers = watchServers();
    await signIn(pages);

    servers[0].emit('error', Object.assign(new Error('accept EMFILE'), { code: 'EMFILE' }));

    expect(logs.some(entry => entry.level === 'warn' && entry.message.includes('回调口'))).toBe(true);
    expect((await statusOf(pages)).状态).toBe('等你在浏览器里登录');
  });

  it('十分钟没登录完：回调口关掉，页面回到还没登录', async () => {
    const { pages } = await start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const port = Number(new URL((await signIn(pages)).searchParams.get('redirect_uri') ?? '').port);

    const before = pages.invalidations.length;

    vi.advanceTimersByTime(10 * 60_000);

    await vi.waitFor(async () => expect(await isListening(port)).toBe(false));
    expect((await statusOf(pages)).状态).toBe('还没登录');
    await vi.waitFor(() => expect(pages.invalidations.length).toBeGreaterThan(before));
  });

  it.each<[string, (sent: Sent) => Response | Promise<Response>]>([
    ['还没应答', held],
    ['应答读到一半', sent => stalled(sent.signal)],
  ])('回调换令牌途中（%s）插件停用：换令牌的请求随之停下，停用不等它，不说连不上登录服务', async (_when, answer) => {
    const { app, pages, sent, state } = await start();
    const authorize = await signIn(pages);
    const q = Object.fromEntries(authorize.searchParams);
    state.token = answer;
    const answered = callback(authorize, { code: 'code-1', state: q.state, client_id: 'oaiapp_new' });
    await vi.waitFor(() => expect(sent.some(s => s.form?.grant_type === 'authorization_code')).toBe(true));

    await app.plugins.disable(account.name);

    expect(sent.find(s => s.form?.grant_type === 'authorization_code')?.signal?.aborted).toBe(true);
    const res = await answered;
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('连不上');
  });

  it('插件停下时等着的回调口一起关掉', async () => {
    const { app, pages } = await start();
    const port = Number(new URL((await signIn(pages)).searchParams.get('redirect_uri') ?? '').port);

    await app.stop();

    expect(await isListening(port)).toBe(false);
  });

  it('点了登录、还没登录完时退出登录：回调口关掉，账号页不再显示等你登录与登录链接', async () => {
    const { pages } = await start({ credentials: signedIn() });
    const port = Number(new URL((await signIn(pages)).searchParams.get('redirect_uri') ?? '').port);

    await pages.act(PAGE, 'openaiSignOut');

    expect(await isListening(port)).toBe(false);
    expect((await statusOf(pages)).状态).toBe('还没登录');
    expect(String(plain(await pages.data(PAGE, 'openaiSignInLink')))).not.toContain('Continue with ChatGPT');
  });

  it('退出登录：吊销长期令牌，模型撤下，凭据只留登记信息', async () => {
    const { pages, sent, handles, stored } = await start({ credentials: signedIn() });

    const reply = await pages.act(PAGE, 'openaiSignOut');

    expect(reply.status).toBe(200);
    expect(plain(replyOf(reply))).toBe('已退出登录');
    const revoke = sent.find(s => s.url === 'https://auth.openai.com/oauth/revoke');
    expect(revoke?.form).toEqual({ token: 'rt-1', token_type_hint: 'refresh_token', client_id: 'oaiapp_saved' });
    expect(handles()).toEqual([]);
    expect(stored().session).toBeUndefined();
    expect(stored().clientId).toBe('oaiapp_saved');
    expect((await statusOf(pages)).状态).toBe('还没登录');
  });

  it('退出登录：取吊销地址与吊销长期令牌都经网络服务的 fetchFixed 发出', async () => {
    const { app, pages } = await start({ credentials: signedIn() });
    const provider = app.bind({ services }).services.use.all(network)[0]?.instance as NetworkProvider;
    const fixed = vi.spyOn(provider, 'fetchFixed');

    await pages.act(PAGE, 'openaiSignOut');

    expect(fixed.mock.calls.map(([caller, url]) => [caller, String(url)])).toEqual([
      [account.name, 'https://auth.openai.com/.well-known/openid-configuration'],
      [account.name, 'https://auth.openai.com/oauth/revoke'],
    ]);
  });

  it('退出登录时在飞的生成随之停下：已交出第一段的请求被中止、报还没登录，不再收后半段', async () => {
    const { pages, handles, state, sent } = await start({ credentials: signedIn() });
    let release = () => {};
    const rest = new Promise<void>(r => (release = r));
    state.reply = request =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            request.signal?.addEventListener('abort', () => controller.error(request.signal?.reason), { once: true });
            controller.enqueue(frame({ type: 'response.output_text.delta', output_index: 0, delta: '前半' }));
            await rest;
            try {
              for (const e of textReply(['后半'])) controller.enqueue(frame(e));
              controller.close();
            } catch {}
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const stream = first(handles()).chatStream;
    if (!stream) throw new Error('没有 chatStream');

    const chunks: ChatStreamChunk[] = [];
    const { error } = await outcome(
      (async () => {
        for await (const chunk of stream(ASK)) {
          chunks.push(chunk);
          if (chunk.contentDelta !== '前半') continue;
          expect(plain(replyOf(await pages.act(PAGE, 'openaiSignOut')))).toBe('已退出登录');
          release();
        }
      })(),
    );

    expect(responsesOf(sent)[0]?.signal?.aborted).toBe(true);
    expect(String(error)).toContain('还没登录');
    expect(textOf(chunks)).toBe('前半');
  });

  it('退出登录在等吊销时：状态已是还没登录、模型条目已撤下，旧条目发的请求报还没登录、不发出；吊销落定后回已退出登录', async () => {
    const { pages, handles, sent, state } = await start({ credentials: signedIn() });
    const handle = first(handles());
    let release = () => {};
    state.openid = () =>
      new Promise<Response>(
        resolve =>
          (release = () => resolve(Response.json({ revocation_endpoint: 'https://auth.openai.com/oauth/revoke' }))),
      );
    const reply = pages.act(PAGE, 'openaiSignOut');
    await vi.waitFor(() => expect(sent.some(s => s.url.endsWith('/.well-known/openid-configuration'))).toBe(true));

    expect((await statusOf(pages)).状态).toBe('还没登录');
    expect(handles()).toEqual([]);
    expect(String((await outcome(collect(handle, ASK))).error)).toContain('还没登录');
    expect(responsesOf(sent)).toEqual([]);
    release();
    expect(plain(replyOf(await reply))).toBe('已退出登录');
  });

  it('退出登录之后再登录：模型照常登记，生成照常交回', async () => {
    const { pages, handles, state } = await start({ credentials: signedIn() });
    await pages.act(PAGE, 'openaiSignOut');

    const authorize = await signIn(pages);
    const q = Object.fromEntries(authorize.searchParams);
    state.token = () =>
      Response.json(tokenBody({ id_token: idToken({ aud: 'oaiapp_saved', sub: 'user-1', nonce: q.nonce }) }));
    expect((await callback(authorize, { code: 'code-2', state: q.state })).status).toBe(200);

    expect(textOf(await collect(first(handles()), ASK))).toBe('好');
  });

  it('退出登录途中插件重载：吊销的请求随之停下，本地照样清掉令牌并存好，回执写明远端没确认，不记更新模型条目没成的告警；重载后还没登录', async () => {
    const { app, pages, sent, state, handles, stored, logs } = await start({ credentials: signedIn() });
    state.openid = held;
    const reply = pages.act(PAGE, 'openaiSignOut');
    await vi.waitFor(() => expect(sent.some(s => s.url.endsWith('/.well-known/openid-configuration'))).toBe(true));

    await app.plugins.reload(account.name, { config: { timeout: 60 } });
    const answered = await reply;

    expect(answered.status).toBe(200);
    expect(String(plain(replyOf(answered)))).toContain('ChatGPT');
    expect(stored().session).toBeUndefined();
    expect(stored().clientId).toBe('oaiapp_saved');
    expect(handles()).toEqual([]);
    expect((await statusOf(pages)).状态).toBe('还没登录');
    expect(logs.filter(log => log.message.includes('更新模型条目没成'))).toEqual([]);
  });

  it('退出登录时吊销没成：本地照样清掉，回执写明远端没确认、可以去 ChatGPT 设置里断开', async () => {
    const { pages, state, stored } = await start({ credentials: signedIn() });
    state.revoke = () => new Response('down', { status: 503 });

    const reply = await pages.act(PAGE, 'openaiSignOut');

    expect(stored().session).toBeUndefined();
    expect(String(plain(replyOf(reply)))).toContain('ChatGPT');
  });

  it('退出登录时凭据文件写不进：回执报存不了凭据，原因在日志里记一条，本地照样已退出：模型撤下，之后调模型报还没登录、请求不发出', async () => {
    let full = false;
    const { pages, sent, handles, logs } = await start({ credentials: signedIn(), failWrite: () => full });
    const handle = first(handles());
    full = true;

    const reply = await pages.act(PAGE, 'openaiSignOut');

    expect(reply.status).toBe(500);
    expect(plain(replyOf(reply))).toBe('存不了 OpenAI 账号的凭据：检查数据目录能不能写，详情见日志');
    expect(logs.filter(log => log.message.includes('ENOSPC'))).toHaveLength(1);
    expect(sent.some(s => s.url === 'https://auth.openai.com/oauth/revoke')).toBe(true);
    expect(handles()).toEqual([]);
    expect(String((await outcome(collect(handle, ASK))).error)).toContain('还没登录');
    expect(responsesOf(sent)).toEqual([]);
    expect((await statusOf(pages)).状态).toBe('还没登录');
  });

  it('退出登录时凭据文件写不进，之后再点退出登录：文件里还留着令牌就再写，写不进照旧报存不了，写进去才报已退出；重载后还没登录', async () => {
    let full = false;
    const { app, pages, stored } = await start({ credentials: signedIn(), failWrite: () => full });
    full = true;
    await pages.act(PAGE, 'openaiSignOut');

    const again = await pages.act(PAGE, 'openaiSignOut');
    expect(again.status).toBe(500);
    expect(String(plain(replyOf(again)))).toContain('存不了');
    expect(stored().session).toBeDefined();

    full = false;
    const last = await pages.act(PAGE, 'openaiSignOut');
    expect(last.status).toBe(200);
    expect(plain(replyOf(last))).toBe('已退出登录');
    expect(stored().session).toBeUndefined();
    await app.plugins.reload(account.name, { config: { timeout: 60 } });
    expect((await statusOf(pages)).状态).toBe('还没登录');
  });

  it('退出登录时吊销没成、凭据文件也写不进：回执报存不了凭据，一并写明远端没确认吊销；再点退出登录写进去了回已退出登录', async () => {
    let full = false;
    const { pages, state, stored, logs } = await start({ credentials: signedIn(), failWrite: () => full });
    state.revoke = () => new Response('down', { status: 503 });
    full = true;

    const reply = await pages.act(PAGE, 'openaiSignOut');

    expect(reply.status).toBe(500);
    expect(plain(replyOf(reply))).toBe(
      '存不了 OpenAI 账号的凭据：检查数据目录能不能写，详情见日志；本地已退出，但远端没确认吊销：可以到 ChatGPT 的设置里断开这个应用',
    );
    expect(logs.filter(log => log.message.includes('ENOSPC'))).toHaveLength(1);
    full = false;
    expect(plain(replyOf(await pages.act(PAGE, 'openaiSignOut')))).toBe('已退出登录');
    expect(stored().session).toBeUndefined();
  });

  it('续期被判失效、凭据文件写不进，之后点退出登录：把作废的令牌从文件里清掉', async () => {
    let full = false;
    const { handles, state, stored, pages } = await start({ credentials: signedIn(), failWrite: () => full });
    expireSoon();
    full = true;
    state.token = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    await outcome(refreshOf(first(handles())));
    full = false;

    expect((await pages.act(PAGE, 'openaiSignOut')).status).toBe(200);

    expect(stored().session).toBeUndefined();
  });

  it('吊销地址不在登录服务上：不把长期令牌发过去，本地照样退出，回执写明远端没确认', async () => {
    const { pages, state, sent, stored } = await start({ credentials: signedIn() });
    state.openid = () => Response.json({ revocation_endpoint: 'https://revoke.example/revoke' });

    const reply = await pages.act(PAGE, 'openaiSignOut');

    expect(sent.some(s => s.url.startsWith('https://revoke.example'))).toBe(false);
    expect(stored().session).toBeUndefined();
    expect(String(plain(replyOf(reply)))).toContain('ChatGPT');
  });

  it('取不到登录服务的 OpenID 配置：放掉应答，本地照样退出，告警写明状态码', async () => {
    const { pages, state, logs, stored } = await start({ credentials: signedIn() });
    let cancelled = false;
    state.openid = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('down'));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 503 },
      );

    await pages.act(PAGE, 'openaiSignOut');

    expect(cancelled).toBe(true);
    expect(stored().session).toBeUndefined();
    expect(logs.some(log => log.level === 'warn' && log.message.includes('OpenID 配置 503'))).toBe(true);
  });

  it('登录失效后退出登录：页面回到还没登录，凭据文件里已经没有令牌的不再写', async () => {
    const expired = { ...signedIn(), session: { ...signedIn().session, expiresAt: Date.now() - 60_000 } };
    const { pages, writes } = await start({
      credentials: expired,
      answers: state => {
        state.token = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
      },
    });
    expect((await statusOf(pages)).状态).toBe('登录失效了，要重新登录');
    const written = writes.length;

    await pages.act(PAGE, 'openaiSignOut');

    expect((await statusOf(pages)).状态).toBe('还没登录');
    expect(writes).toHaveLength(written);
  });
});
