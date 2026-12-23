import { afterEach, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import { registerAgentStack } from '../fixtures/agent-stack.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 模型在同一步里叫的几次工具，按叫的先后交给工具服务，执行前的钩子各要多久、出不出错都不改先后；交出去之后并行。
// ════════════════════════════════════════════════════════════

const NAMES = ['zz_first', 'zz_second', 'zz_third'];
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 模型一步里依次叫 calls；before 是执行前的钩子做的事。交回各处理函数开始的先后；各处理函数都等到 parallel 个开始了才返回 */
async function started(
  calls: readonly { name: string; args?: string }[],
  parallel: number,
  before: (name: string) => Promise<void>,
): Promise<string[]> {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ tools, hooks, agent });
  const toolCalls = calls.map(({ name, args = '{}' }, i) => ({
    id: `call-${i}`,
    type: 'function' as const,
    function: { name, arguments: args },
  }));
  await app.plugins.register(createMockLLMPlugin({ responses: [{ content: null, toolCalls }, { content: '好了' }] }));
  await registerAgentStack(app);
  const order: string[] = [];
  for (const name of NAMES)
    host.tools.use.register({
      definition: {
        type: 'function',
        function: { name, description: name, parameters: { type: 'object', properties: {} } },
      },
      policy: { level: 0, confirm: false },
      handler: async () => {
        order.push(name);
        await expect.poll(() => order.length).toBe(parallel);
        return 'ok';
      },
    });
  host.hooks.use.middleware('agent:tool:before', async ({ name }, next) => {
    await before(name);
    await next();
  });
  await host.agent.use.handleMessage({
    content: '做',
    sessionId: 'test:tool-order',
    platform: 'test',
    userId: 'u1',
    sessionType: 'private',
  });
  return order;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const all = NAMES.map(name => ({ name }));

it('先叫的在钩子里待得久：后叫的等它先交出去，交出去之后并行', async () => {
  expect(await started(all, 3, name => sleep({ zz_first: 40, zz_second: 20 }[name] ?? 0))).toEqual(NAMES);
});

it('中间那次的钩子当场出错：最后那次仍等第一次先交出去', async () => {
  const order = await started(all, 2, async name => {
    if (name === 'zz_first') await sleep(40);
    if (name === 'zz_second') throw new Error('不许');
  });
  expect(order).toEqual(['zz_first', 'zz_third']);
});

it('参数写坏的那次没有执行：不挡后面的', async () => {
  const calls = [{ name: 'zz_first', args: '{' }, { name: 'zz_second' }];
  expect(await started(calls, 1, async () => {})).toEqual(['zz_second']);
});
