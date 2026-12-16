import { afterEach, expect, it } from 'vitest';
import { type ChatModelRequest, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { App, type PluginDefinition } from '../../packages/core/src/index.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { provideEvents } from './hubs.js';
import { registerNetwork } from './network.js';

/** 每份用例独立记录应用，停用后恢复该文件加载时的 fetch。 */
export function providerFixture() {
  const realFetch = globalThis.fetch;
  const apps: App[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop();
    globalThis.fetch = realFetch;
  });

  async function start(plugin: PluginDefinition, config: Record<string, unknown>, logger = silentLogger()) {
    const app = new App({ logger });
    apps.push(app);
    provideEvents(app);
    await registerNetwork(app);
    await app.plugins.register(plugin, config);
    await pluginsSettled(app);
    const entries = app.bind({ llm }).llm.list();
    const model = (id: string) => {
      const entry = entries.find(e => e.use.id === id);
      if (!entry) throw new Error(`没有登记模型 ${id}`);
      return entry.use;
    };
    return { app, model };
  }

  async function requestBoth(
    plugin: PluginDefinition,
    id: string,
    config: Record<string, unknown>,
    request: Partial<ChatModelRequest>,
  ) {
    const { model } = await start(plugin, { apiKey: 'test-key', ...config });
    await sendBoth(model(id), request);
  }

  /** 同一份请求分别走整段和流式接口，调用方用网络替身记录请求体。 */
  async function sendBoth(handle: LLMModel, request: Partial<ChatModelRequest>) {
    const full: ChatModelRequest = { messages: [{ role: 'user', content: '在吗' }], ...request };
    await handle.chat(full);
    for await (const _ of handle.chatStream!(full)) {
      // 消费完整条流
    }
  }

  return { apps, start, requestBoth, sendBoth };
}

export function testToolChoice(send: (request: Partial<ChatModelRequest>) => Promise<Record<string, unknown>[]>) {
  it('仅在请求带工具且指定禁用工具调用时发送 tool_choice none', async () => {
    const tools: ChatModelRequest['tools'] = [
      {
        type: 'function',
        function: { name: 'zz_a', description: 'a', parameters: { type: 'object', properties: {} } },
      },
    ];
    for (const body of await send({ tools, toolChoice: 'none' })) {
      expect(body.tool_choice).toBe('none');
      expect(body.tools).toMatchObject([{ function: { name: 'zz_a' } }]);
    }
    for (const body of await send({ tools })) expect('tool_choice' in body).toBe(false);
    for (const body of await send({ toolChoice: 'none' })) expect('tool_choice' in body).toBe(false);
  });
}
