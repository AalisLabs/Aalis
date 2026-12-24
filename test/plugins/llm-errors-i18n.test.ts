import { afterEach, describe, expect, it, vi } from 'vitest';
import { failureText } from '../../packages/api-doctor/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { App, type PluginDefinition, services } from '../../packages/core/src/index.js';
import deepseek from '../../packages/plugin-llm-deepseek/src/index.js';
import llmOllama from '../../packages/plugin-llm-ollama/src/index.js';
import llmOpenai from '../../packages/plugin-llm-openai/src/index.js';
import { isTextError, resolveText } from '../../packages/schema-i18n/src/index.js';
import { renderIn } from '../fixtures/host-language.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { skipRetryWaits } from '../helpers/retries.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 三个对话模型服务的报错按读者的语言：对话请求非 2xx 与超时抛带文字对象的错误（经 agent 的「[错误] …」进聊天），上游的
// 说明原样在句子里，写了思考字段的请求被 400 拒时末尾那一句是有条件的，条件在最前，上游没给说明时同样；模型发现失败、没有可注册的模型时的插件失败原因同样，里层「响应不是 JSON」也按读者的语言。
// fetch 用替身，不发真实请求；超时会重试，重试之间的等待经 skipRetryWaits 用假时钟推过。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
const restore: Array<() => void> = [];
afterEach(async () => {
  for (const undo of restore.splice(0)) undo();
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  vi.unstubAllGlobals();
});

const HTML = '<html>\r\n  <head><title>portal</title></head>\r\n</html>\r\n';
const EXCERPT = '<html> <head><title>portal</title></head> </html>';

/** 发现端点按 discovery 应答（Ollama 能力探测答最小可用体）；对话端点按 chat 应答 */
function stubFetch(discovery: 'ok' | 'html', chat: () => Response) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith('/api/show')) return Response.json({ capabilities: ['completion'] });
      if (u.endsWith('/api/tags') || u.endsWith('/models')) {
        if (discovery === 'html') return new Response(HTML, { status: 200 });
        return u.endsWith('/api/tags')
          ? Response.json({ models: [{ name: 'm' }] })
          : Response.json({ data: [{ id: 'm' }] });
      }
      return chat();
    }),
  );
}

async function start(plugin: PluginDefinition, config: Record<string, unknown>): Promise<App> {
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  await registerNetwork(app);
  apps.push(app);
  await app.plugins.register(plugin, config);
  return app;
}

const cases = [
  {
    name: 'llm-deepseek',
    plugin: deepseek,
    config: { apiKey: 'k', baseUrl: 'https://gw.invalid', timeout: 30 },
    provider: 'DeepSeek',
    url: 'https://gw.invalid/models',
    noModels: {
      en: 'Could not get the model list, so there are no models to register: check apiKey, baseUrl and the network, then reload this plugin, or list the models to use in customModels. Reason: ',
      zh: '取不到模型列表，没有可注册的模型：检查 apiKey、baseUrl 与网络后重载本插件，或在 customModels 里写明要用的模型。原因：',
    },
  },
  {
    name: 'llm-ollama',
    plugin: llmOllama,
    config: { baseUrl: 'http://gw.invalid:11434', timeout: 30 },
    provider: 'Ollama',
    url: 'http://gw.invalid:11434/api/tags',
    noModels: {
      en: 'Could not get the Ollama model list, so there are no models to register: make sure Ollama is running and baseUrl is right, then reload this plugin, or list the models to use in customModels. Reason: ',
      zh: '取不到 Ollama 的模型列表，没有可注册的模型：确认 Ollama 在运行、baseUrl 写对后重载本插件，或在 customModels 里写明要用的模型。原因：',
    },
  },
  {
    name: 'llm-openai',
    plugin: llmOpenai,
    config: { apiKey: 'k', baseUrl: 'https://gw.invalid/v1', timeout: 30 },
    provider: 'LLM',
    url: 'https://gw.invalid/v1/models',
    noModels: {
      en: 'Could not get the model list, so there are no models to register: check apiKey, baseUrl and the network, then reload this plugin, or list the models to use in customModels. Reason: ',
      zh: '取不到模型列表，没有可注册的模型：检查 apiKey、baseUrl 与网络后重载本插件，或在 customModels 里写明要用的模型。原因：',
    },
  },
];

describe('对话请求的报错：带文字对象，en 是英文、zh-CN 是中文，上游说明原样在里面', () => {
  it.each(
    cases.flatMap(c => [
      {
        ...c,
        failure: '401',
        reply: () => Response.json({ error: { message: 'bad key zz' } }, { status: 401 }),
        en: `${c.provider} API error (401): invalid key or no permission; upstream message: bad key zz`,
        zh: `${c.provider} API 错误 (401)：密钥无效或没有权限；上游说明：bad key zz`,
      },
      {
        ...c,
        failure: '超时',
        reply: () => {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        },
        en: `${c.provider} request timed out: no new output within 30 s; you can raise timeout in the config`,
        zh: `${c.provider} 请求超时：30 秒内没有收到新的生成内容，可在配置里调大 timeout`,
      },
    ]),
  )('$name / $failure', async ({ plugin, config, reply, en, zh }) => {
    stubFetch('ok', reply);
    const app = await start(plugin, config);
    const handle = app.bind({ services }).services.use.all(llm)[0]?.instance;
    if (!handle) throw new Error(`${plugin.name} 未登记模型`);
    restore.push(skipRetryWaits(app));

    const err = await handle.chat({ messages: [{ role: 'user', content: '在吗' }], sessionId: 's1' }).then(
      () => undefined,
      (e: unknown) => e,
    );
    if (!isTextError(err)) throw new Error(`报错没有文字对象：${String(err)}`);
    expect(resolveText(err.text, ['en'])).toBe(en);
    expect(err.message).toBe(zh);
  });
});

describe('写了思考字段的请求被 400 拒、上游没给说明：末尾那一句先写条件', () => {
  it.each([
    { ...cases[0], level: 'high', zhMore: '', enMore: '' },
    { ...cases[1], level: 'on', zhMore: '', enMore: '' },
    { ...cases[2], level: 'medium', zhMore: '，或换思考档位的写法', enMore: ', or switch the thinking level format' },
  ])('$name', async ({ plugin, config, provider, level, zhMore, enMore }) => {
    stubFetch('ok', () => new Response(HTML, { status: 400 }));
    const app = await start(plugin, { ...config, modelCapabilities: 'm: chat,thinking' });
    const handle = app.bind({ services }).services.use.all(llm)[0].instance;
    const err: unknown = await handle.chat({ messages: [{ role: 'user', content: '在吗' }] }).catch(e => e);
    if (!isTextError(err)) throw new Error(`报错没有文字对象：${String(err)}`);
    expect(err.message).toBe(
      `${provider} API 错误 (400)；详情见日志；如果是因为思考字段被拒（这次按档位「${level}」发了）：模型 m 不收这个字段时，在单模型能力覆盖里给它写不含 thinking 的能力；只是不认这个值时，改思考档位${zhMore}`,
    );
    expect(resolveText(err.text, ['en'])).toBe(
      `${provider} API error (400); see the logs for details; if the thinking fields were what got rejected (this request sent them for level “${level}”): when model m does not take them, give it capabilities without thinking in the per-model capability overrides; when it only rejects this value, edit the thinking levels${enMore}`,
    );
  });
});

describe('没有可注册的模型：插件失败原因 en 是英文、zh-CN 是中文（发现失败的里层原因同样）', () => {
  it.each(cases)('$name', async ({ plugin, config, url, noModels }) => {
    stubFetch('html', () => Response.json({}));
    const app = await start(plugin, config);
    await pluginsSettled(app);
    const entry = app.plugins.getStatus().find(e => e.name === plugin.name);
    expect(entry?.state).toBe('error');

    const reason = entry && failureText(entry);
    expect(renderIn(reason, 'en')).toBe(
      `${noModels.en}Model discovery failed for ${url}: the response is not JSON: ${EXCERPT}`,
    );
    expect(renderIn(reason, 'zh-CN')).toBe(`${noModels.zh}模型发现失败 ${url}：响应不是 JSON：${EXCERPT}`);
  });
});

describe('OpenAI 兼容的两家：报错的原文在 @aalis/util-openai-compat 的字典里，服务的叫法作参数', () => {
  it.each(cases.filter(c => c.name !== 'llm-ollama'))('$name', async ({ plugin, config, provider }) => {
    stubFetch('ok', () => Response.json({}));
    const app = await start(plugin, config);
    const handle = app.bind({ services }).services.use.all(llm)[0]?.instance;
    if (!handle) throw new Error(`${plugin.name} 未登记模型`);
    await app.plugins.disable(plugin.name);

    const err = await handle.chat({ messages: [{ role: 'user', content: '在吗' }] }).then(
      () => undefined,
      (e: unknown) => e,
    );
    if (!isTextError(err)) throw new Error(`报错没有文字对象：${String(err)}`);
    expect(err.text).toMatchObject({ i18n: '@aalis/util-openai-compat', key: 'pluginClosed', params: { provider } });
  });
});

describe('应答流里的报错：按上游的错误抛出，不当成一次空回复', () => {
  /** 状态码 200 的流里一帧错误，后面跟着结束帧：读到错误就停，不读到结束 */
  const streamed = (name: string) =>
    name === 'llm-ollama'
      ? new Response(
          `${JSON.stringify({ error: 'Missing reasoning_content zz' })}\n` +
            `${JSON.stringify({ model: 'm', message: { role: 'assistant', content: '' }, done: true })}\n`,
        )
      : new Response(
          `data: ${JSON.stringify({ error: { message: 'Missing reasoning_content zz', type: 'invalid_request_error' } })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );

  it.each(cases)('$name', async ({ name, plugin, config, provider }) => {
    stubFetch('ok', () => streamed(name));
    const app = await start(plugin, config);
    const handle = app.bind({ services }).services.use.all(llm)[0]?.instance;
    if (!handle?.chatStream) throw new Error(`${plugin.name} 未登记能流式对话的模型`);
    const chunks: unknown[] = [];
    const err = await (async () => {
      for await (const chunk of handle.chatStream?.({ messages: [{ role: 'user', content: '在吗' }] }) ?? []) {
        chunks.push(chunk);
      }
    })().then(
      () => undefined,
      (e: unknown) => e,
    );
    if (!isTextError(err)) throw new Error(`没有按错误抛出：${String(err)}；收到 ${JSON.stringify(chunks)}`);
    expect(resolveText(err.text, ['en'])).toBe(
      `${provider} reported an error in the response stream; upstream message: Missing reasoning_content zz`,
    );
    expect(err.message).toBe(`${provider} 在应答流里报错；上游说明：Missing reasoning_content zz`);
    expect(chunks).toEqual([]);
  });

  /** 正常帧里带着值为 null 或 false 的 error 字段：不算报错 */
  const nullError = (name: string) =>
    name === 'llm-ollama'
      ? new Response(
          `${JSON.stringify({ model: 'm', message: { role: 'assistant', content: '在' }, done: false, error: null })}\n` +
            `${JSON.stringify({ model: 'm', message: { role: 'assistant', content: '的' }, done: false, error: false })}\n` +
            `${JSON.stringify({ model: 'm', message: { role: 'assistant', content: '' }, done: true })}\n`,
        )
      : new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '在' } }], error: null })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '的' } }], error: false })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );

  it.each(cases)('$name：error 为 null 或 false 的帧照常读', async ({ name, plugin, config }) => {
    stubFetch('ok', () => nullError(name));
    const app = await start(plugin, config);
    const handle = app.bind({ services }).services.use.all(llm)[0]?.instance;
    if (!handle?.chatStream) throw new Error(`${plugin.name} 未登记能流式对话的模型`);
    let text = '';
    for await (const chunk of handle.chatStream({ messages: [{ role: 'user', content: '在吗' }] })) {
      text += chunk.contentDelta ?? '';
    }
    expect(text).toBe('在的');
  });
});
