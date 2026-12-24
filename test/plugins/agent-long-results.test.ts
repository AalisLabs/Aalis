import { afterEach, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { estimateTextTokens } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { commandResult } from '../../packages/api-sandbox/src/index.js';
import { tools, wrapUntrustedContent } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import { registerAgentStack } from '../fixtures/agent-stack.js';
import { registerHubs } from '../fixtures/hubs.js';
import { handleOf } from '../fixtures/spawn-handle.js';
import { callTool, StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 工具的结果放不进单条结果的上限时：模型看到开头与「后面的怎么取」，照着一页页取得到全部。留下的是过完 agent:tool:after 钩子的
// 那一份。走真的 agent 循环与工具服务，看的是交给模型的文字、存进聊天记录的与库里的条目。
// ════════════════════════════════════════════════════════════

const SESSION = 'onebot:10000:group:20001';
/** 4096 的窗口里一条结果最多的 token 数 */
const LIMIT = Math.floor(4096 * 0.15);
const PAGE = Array.from({ length: 180 }, (_, i) => `第 ${i} 段 😀 网页里的字，暗号 zz-secret。\n`).join('');

interface World {
  result?: string;
  command?: string;
  times?: number;
  steps?: number;
}

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/**
 * 群会话里登记一个交回 result 的工具，给 command 时是跑一条命令、它输出这么多；模型先在一步里叫它 times 次，之后照最后一条结果里
 * 写的一直取到没有。给 steps 时只管叫它，一步一次，叫 steps 步
 */
async function world({ result = '', command, times = 1, steps }: World) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const model = new StepModel((request, n) => {
    if (steps) return n <= steps ? callTool('zz_fetch', {}, `call-${n}`) : { content: '看完了' };
    const last = String(request.messages.at(-1)?.content);
    if (request.messages.at(-1)?.role !== 'tool') {
      const calls = Array.from({ length: times }, (_, i) => callTool('zz_fetch', {}, `call-0-${i}`));
      return { content: null, toolCalls: calls.flatMap(call => call.toolCalls ?? []) };
    }
    const id = `call-${request.messages.length}`;
    const kept = /^\[工具结果共 \d+ 字符，这里给了开头 (\d+) 字符。全文.*taskId 填 ([^，]+)，/.exec(last);
    if (kept) {
      taskId = kept[2];
      return callTool('background_output', { taskId, after: Number(kept[1]) }, id);
    }
    const page = last.startsWith('{') ? JSON.parse(last) : {};
    if (page.hint) return callTool('background_output', { taskId, after: page.end }, id);
    return { content: '看完了' };
  }, 4096);
  let taskId = '';
  await app.plugins.register(stepModelPlugin(model));
  await registerAgentStack(app);
  const host = app.bind({ agent, tools, hooks, memory });
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'zz_fetch', description: 'zz', parameters: { type: 'object', properties: {} } },
    },
    policy: { level: 0, confirm: false },
    background: command === undefined ? undefined : {},
    handler: async (_args, ctx) =>
      command === undefined
        ? result
        : commandResult(async () => handleOf(async () => ({ code: 0, signal: null, stdout: command, stderr: '' })), {
            ...ctx,
            maxOutputSize: 65_536,
          }),
  });
  return {
    host,
    model,
    /** 说一句话，交回这一轮里存进聊天记录的各条工具结果 */
    async ask() {
      await host.agent.use.handleMessage({
        content: '看看这一页',
        sessionId: SESSION,
        platform: 'onebot',
        userId: '30001',
        sessionType: 'group',
      });
      const history = await host.memory.use.getHistory(SESSION, Number.POSITIVE_INFINITY);
      return history.filter(message => message.role === 'tool').map(message => String(message.content));
    },
  };
}

it('群会话里不带后台的工具交回很长的外来内容：每一页都不超过上限、都写明不可信，拼起来与过完钩子的逐字相同，库里没有钩子换掉的字', async () => {
  const w = await world({ result: wrapUntrustedContent(PAGE, '网页 zz') });
  w.host.hooks.use.middleware('agent:tool:after', async (data, next) => {
    data.result = data.result.replaceAll('zz-secret', '〈已遮住〉');
    await next();
  });
  const [first, ...pages] = await w.ask();
  const [whole, part] = ['网页 zz', '工具结果的中间一段'].map(source => wrapUntrustedContent('', source));
  expect(estimateTextTokens(first)).toBeLessThanOrEqual(LIMIT);
  expect(first).toContain(whole);
  const results = pages.map(page => String(JSON.parse(page).result));
  for (const [i, result] of results.entries()) {
    expect(estimateTextTokens(pages[i])).toBeLessThanOrEqual(LIMIT);
    expect(result.startsWith(part)).toBe(true);
  }
  expect(pages.length).toBeGreaterThan(5);
  // 怎么取写在正文前面
  expect(first).toMatch(/^\[工具结果共 \d+ 字符，这里给了开头 \d+ 字符。全文 \d+ 字，用 background_output 取：/);
  const body = first.slice(first.indexOf('\n') + 1) + results.map(result => result.slice(part.length)).join('');
  expect(body).toBe(whole + PAGE.replaceAll('zz-secret', '〈已遮住〉'));

  const mem = w.host.memory.use;
  const stored = await mem.listMetadata(`tool-output:${SESSION}`);
  expect(stored.length).toBeGreaterThan(1);
  expect(JSON.stringify(stored)).toContain('〈已遮住〉');
  expect(JSON.stringify(stored)).not.toContain('zz-secret');
});

it.each([
  { how: '开头写着怎么取的', opts: { result: PAGE }, keeps: /；找字写 find\]\n第 0 段/ },
  { how: '写在 hint 里的命令结果', opts: { command: 'x'.repeat(1_234_567) }, keeps: /；找字写 find"/ },
])('同一轮里较早的压成一条摘要，$how：怎么取照样写得全', async ({ opts, keeps }) => {
  const w = await world({ ...opts, steps: 7 });
  await w.ask();
  const [summary] = w.model.requests
    .at(-1)!
    .messages.map(({ content }) => `${content}`)
    .filter(text => text.startsWith('[历史工具调用]'));
  expect(summary.length).toBeLessThan(550);
  expect(summary).toMatch(/用 background_output 取：taskId 填 [0-9a-f-]{36}，/);
  expect(summary).toMatch(keeps);
});

it.each([
  {
    how: '开头写着怎么取的，截短的写明没给到前面写的那么多',
    opts: { result: 'a'.repeat(8000) },
    keeps: /这里给了开头 \d+ 字符。全文.* 取：taskId 填 [0-9a-f-]{36}，.*；找字写 find\]\na/,
    note: '工具输出只到这里，没给到前面写的那么多',
  },
  {
    how: '写在 hint 里的命令结果',
    opts: { command: 'a'.repeat(80_000) },
    keeps: /取：taskId 填 [0-9a-f-]{36}，.*；找字写 find"/,
    note: '工具输出已截断',
  },
])('一步里几条长结果合起来放不下、又被截短，怎么取照样写得全：$how', async ({ opts, keeps, note }) => {
  const w = await world({ ...opts, times: 6 });
  await w.ask();
  const seen = w.model.requests[1].messages
    .filter(message => message.role === 'tool')
    .map(({ content }) => String(content));
  expect(seen).toHaveLength(6);
  const [first] = seen;
  expect(first).toMatch(keeps);
  expect(first.length).toBeLessThan(550);
  expect(first.endsWith(`a\n... [${note}]`)).toBe(true);
});

it('钩子抛错时原来的结果不留下，也不说取得到', async () => {
  const w = await world({ result: PAGE });
  w.host.hooks.use.middleware('agent:tool:after', async () => {
    throw new Error('遮不住了'.repeat(400));
  });
  const [only, ...rest] = await w.ask();
  expect(rest).toEqual([]);
  expect(only).toMatch(/^\[工具结果共 \d+ 字符，这里给了开头 \d+ 字符\]\n\{"error":"工具已执行，但结果处理失败/);
  expect(await w.host.memory.use.listMetadataNamespaces()).not.toContain(`tool-output:${SESSION}`);
});
