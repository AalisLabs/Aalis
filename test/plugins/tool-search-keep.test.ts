import { afterEach, describe, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import type { ChatResponse } from '../../packages/api-llm/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import toolSearch from '../../packages/plugin-tool-search/src/index.js';
import { registerAgentStack } from '../fixtures/agent-stack.js';
import { registerHubs } from '../fixtures/hubs.js';
import { callTool, StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 已发现的工具最多记住 maxDiscoveredKeep 个，满了去掉最久没用的。走真的 agent 循环：搜索结果按单条上限截断，下一次请求带哪些
// 定义、dispatch_tool 认哪些名字，都取自记住的这几个。固定入口开着与关着同一条规则。

const SESSION = 'test:tool-search-keep';
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 登记名为 names 的工具（zz_long 的说明长得一个就超过单条结果的上限），模型照 steps 一步一步来 */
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
          description: name === 'zz_long' ? '很长的说明'.repeat(800) : name,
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

describe.each([
  ['固定入口开着', true],
  ['固定入口关着', false],
])('已发现的工具满了（%s）', (_, stable) => {
  it('搜到的一个自己就超过单条结果的上限：结果被截断、从历史里认不出，照样用得上，挤掉的是最久没用的', async () => {
    const w = await world(stable, ['zz_a', 'zz_b', 'zz_long'], { maxDiscoveredKeep: 2 });
    const requests = await w.say(w.search('zz_a'), w.search('zz_b'), w.search('zz_long'), w.call('zz_long'));
    expect(requests).toHaveLength(5);
    expect(requests[3].messages.at(-1)?.content).toContain('[工具输出已截断');
    if (!stable) expect(shown(requests[3])).toEqual(['zz_b', 'zz_long']);
    expect(w.called).toEqual(['zz_long']);
  });

  it('调用过的算最近用过：再搜到一个时留着，去掉只搜到过的那个', async () => {
    const w = await world(stable, ['zz_a', 'zz_b', 'zz_c'], { maxDiscoveredKeep: 2 });
    const requests = await w.say(w.search('zz_a'), w.search('zz_b'), w.call('zz_a'), w.search('zz_c'), w.call('zz_a'));
    if (!stable) expect(shown(requests[4])).toEqual(['zz_a', 'zz_c']);
    expect(w.called).toEqual(['zz_a', 'zz_a']);
  });

  it('一页给的不超过记得住的个数（maxSearchResults 不限时）：给出的都用得上，其余写明从哪里接着取', async () => {
    const w = await world(stable, ['zz_a', 'zz_b', 'zz_c'], { maxDiscoveredKeep: 2, maxSearchResults: 0 });
    const requests = await w.say(w.search('zz_'), w.call('zz_a'), w.call('zz_b'));
    const page = JSON.parse(String(requests[1].messages.at(-1)?.content));
    expect(page.tools.map((tool: { name: string }) => tool.name)).toEqual(['zz_a', 'zz_b']);
    expect(page.hint).toContain('还有 1 个没给：用 offset=2 查看下一页');
    if (!stable) expect(shown(requests[1])).toEqual(['zz_a', 'zz_b']);
    expect(w.called).toEqual(['zz_a', 'zz_b']);
  });

  it('重启之后从历史里认出最近的几个', async () => {
    const w = await world(stable, ['zz_a', 'zz_b', 'zz_c'], { maxDiscoveredKeep: 2 });
    await w.say(w.search('zz_a'), w.search('zz_b'), w.search('zz_c'));
    await w.app.plugins.reload(toolSearch.name);
    const [first] = await w.say(w.call('zz_b'), w.call('zz_c'));
    if (!stable) expect(shown(first)).toEqual(['zz_b', 'zz_c']);
    expect(w.called).toEqual(['zz_b', 'zz_c']);
  });
});

it('固定入口关着时，照历史里的样子调 dispatch_tool：没有这个工具，不占位置', async () => {
  const w = await world(false, ['zz_a', 'zz_b'], { maxDiscoveredKeep: 2 });
  const requests = await w.say(w.search('zz_a'), w.search('zz_b'), callTool('dispatch_tool', { name: 'zz_a' }));
  expect(shown(requests[3])).toEqual(['zz_a', 'zz_b']);
});
