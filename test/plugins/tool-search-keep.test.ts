import { afterEach, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatResponse } from '../../packages/api-llm/src/index.js';
import type {} from '../../packages/api-memory/src/index.js'; // memory:clear 的键类型
import { tools } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import toolSearch from '../../packages/plugin-tool-search/src/index.js';
import { registerAgentStack } from '../fixtures/agent-stack.js';
import { registerHubs } from '../fixtures/hubs.js';
import { callTool, StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 工具怎样调得到，走真的 agent 循环：固定入口开着时按名字直接调；关着时搜到的工具下一次请求带上定义。

const SESSION = 'test:tool-search-keep';
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 登记名为 names 的工具，模型照 steps 一步一步来 */
async function world(stableDispatch: boolean, names: string[], config: Record<string, unknown>) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  let script: ChatResponse[] = [];
  const model = new StepModel(() => script.shift() ?? { content: '好了' });
  await app.plugins.register(stepModelPlugin(model));
  await registerAgentStack(app);
  await app.plugins.register(toolSearch, { maxDirectTools: 1, stableDispatch, ...config });
  const host = app.bind({ agent, tools });
  const called: string[] = [];
  for (const name of names)
    host.tools.use.register({
      definition: {
        type: 'function',
        function: {
          name,
          description: name,
          parameters: { type: 'object', properties: {} },
        },
      },
      policy: { level: 0, confirm: false },
      handler: async () => {
        called.push(name);
        return '{}';
      },
    });
  let n = 0;
  return {
    app,
    called,
    search: (query: string) => callTool('search_tools', { query }, `call-${n++}`),
    call: (name: string) =>
      stableDispatch ? callTool('dispatch_tool', { name, args: {} }, `call-${n++}`) : callTool(name, {}, `call-${n++}`),
    /** 说一句话，模型照 steps 作答；交回这一轮的各次请求 */
    async say(...steps: ChatResponse[]) {
      script = steps;
      const from = model.requests.length;
      await host.agent.use.handleMessage({
        content: '帮我办件事',
        sessionId: SESSION,
        platform: 'test',
        userId: 'u1',
        sessionType: 'private',
      });
      return model.requests.slice(from);
    },
  };
}

/** 请求里带着定义的工具，不算搜索工具自己的 */
const shown = (request?: { tools?: Array<{ function: { name: string } }> }) =>
  (request?.tools ?? []).map(tool => tool.function.name).filter(name => name.startsWith('zz_'));

/** 消息里没有搜索与调用的记录时，这一次请求带着定义的工具 */
async function withoutTraces(app: App) {
  const { hooks: hub, tools: service } = app.bind({ hooks, tools });
  const data: HookContextMap['agent:llm:before'] = {
    messages: [
      { role: 'system', content: '[早前操作摘要] 搜过工具，调用了 zz_b 并成功' },
      { role: 'user', content: '接着做' },
    ],
    tools: service.use.getDefinitions({ selection: { groups: ['*'], switches: {} }, sessionId: SESSION }),
    acceptsImages: false,
    sessionId: SESSION,
  };
  await hub.use.run('agent:llm:before', data, async () => {});
  return shown(data);
}

it('固定入口开着：没搜过的工具照样调得到，名字不对的由执行器照实说', async () => {
  const w = await world(true, ['zz_a', 'zz_b'], {});
  const requests = await w.say(w.call('zz_a'), w.call('zz_none'));
  expect(w.called).toEqual(['zz_a']);
  expect(requests[2].messages.at(-1)?.content).toContain('工具「zz_none」未找到');
});

it('固定入口关着：搜到的工具直接带上定义，至多 maxDiscoveredKeep 个，留最近搜到的', async () => {
  const w = await world(false, ['zz_a', 'zz_b', 'zz_c'], { maxDiscoveredKeep: 2 });
  const requests = await w.say(w.search('zz_a'), w.search('zz_b'), w.search('zz_a'), w.search('zz_c'), w.call('zz_a'));
  expect(requests.map(shown)).toEqual([
    [],
    ['zz_a'],
    ['zz_a', 'zz_b'],
    ['zz_a', 'zz_b'],
    ['zz_a', 'zz_c'],
    ['zz_a', 'zz_c'],
  ]);
  expect(w.called).toEqual(['zz_a']);
});

it('固定入口关着、maxDiscoveredKeep 是 0：不限个数', async () => {
  const w = await world(false, ['zz_a', 'zz_b', 'zz_c'], { maxDiscoveredKeep: 0 });
  const requests = await w.say(w.search('zz_a'), w.search('zz_b'), w.search('zz_c'));
  expect(shown(requests[3])).toEqual(['zz_a', 'zz_b', 'zz_c']);
});

it('固定入口关着：没搜就按名字调过的工具，下一次请求起带上定义，不再靠记忆猜参数', async () => {
  const w = await world(false, ['zz_a', 'zz_b'], {});
  const requests = await w.say(w.call('zz_a'), w.call('zz_a'));
  expect(requests.map(shown)).toEqual([[], ['zz_a'], ['zz_a']]);
});

it('固定入口关着：重启之后从消息历史里认出搜到过、调用过的，留最近的', async () => {
  const w = await world(false, ['zz_a', 'zz_b', 'zz_c'], { maxDiscoveredKeep: 2 });
  await w.say(w.search('zz_a'), w.call('zz_b'), w.search('zz_c'));
  await w.app.plugins.reload(toolSearch.name);
  const [first] = await w.say(w.call('zz_b'));
  expect(shown(first)).toEqual(['zz_b', 'zz_c']);
});

it('固定入口关着：上文裁剪之后，消息里已经没有搜索与调用的记录，搜到过、调用过的照样带着定义', async () => {
  const w = await world(false, ['zz_a', 'zz_b', 'zz_c'], {});
  await w.say(w.search('zz_a'), w.call('zz_b'));
  expect(await withoutTraces(w.app)).toEqual(['zz_a', 'zz_b']);
});

it.each<[scope: 'session' | 'all', types: string[] | undefined, left: string[]]>([
  ['session', undefined, []],
  ['session', ['context'], []],
  ['all', ['image', 'context'], []],
  ['session', ['image'], ['zz_a']],
  ['all', ['vector'], ['zz_a']],
])('固定入口关着：清聊天记录（%s，%j）之后，请求里带着的是 %j', async (scope, types, left) => {
  const w = await world(false, ['zz_a', 'zz_b'], {});
  await w.say(w.search('zz_a'));
  const data: HookContextMap['memory:clear'] = { scope, types, sessionId: SESSION, results: [] };
  await w.app.bind({ hooks }).hooks.use.run('memory:clear', data, async () => {});
  expect(await withoutTraces(w.app)).toEqual(left);
});
