import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import serper from '../../packages/plugin-websearch-serper/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// web_search 的自然结果：链接是搜索引擎的跳转链接（主机 google.com 或 www.google.com、路径 /goto）的，点开可能打不开，这一条
// 只给序号、标题与摘要；别的照旧带链接，不看排第几。搜索接口是替身，按给定的链接回自然结果
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const app of apps.splice(0)) await app.stop();
});

type Handler = (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string>;

/** 搜索接口按 links 回自然结果（序号从 1 起），调一次 web_search */
async function search(links: string[]): Promise<string> {
  const organic = links.map((link, i) => ({
    title: `<标题${i + 1}>`,
    link,
    snippet: `<摘要${i + 1}>`,
    position: i + 1,
  }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ organic })),
  );
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide });
  const handlers = new Map<string, Handler>();
  host.provide.use(tools, {
    register(tool: { definition: { function: { name: string } }; handler: Handler }) {
      handlers.set(tool.definition.function.name, tool.handler);
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  await registerNetwork(app);
  await app.plugins.register(serper, { apiKey: '<密钥>' });
  return handlers.get('web_search')!({ query: '<关键词>', numResults: links.length }, toolContext({ sessionId: 's' }));
}

const linked = (n: number, link: string) => `${n}. <标题${n}>\n   ${link}\n   <摘要${n}>`;
const unlinked = (n: number) => `${n}. <标题${n}>\n   <摘要${n}>`;

describe('web_search 的自然结果不给搜索引擎的跳转链接', () => {
  it('前几条真网址、后几条跳转链接：只有跳转链接的那几条没有链接', async () => {
    const real = [1, 2, 3].map(n => `https://example.com/result-${n}`);
    const redirects = ['https://www.google.com/goto?id=4', 'https://google.com/goto?id=5'];
    const result = await search([...real, ...redirects]);
    real.forEach((link, i) => {
      expect(result).toContain(linked(i + 1, link));
    });
    for (const n of [4, 5]) expect(result).toContain(unlinked(n));
    expect(result).not.toContain('/goto');
  });

  it('全是真网址：每条都带链接，不看排第几', async () => {
    const links = [1, 2, 3, 4, 5].map(n => `https://example.com/result-${n}`);
    const result = await search(links);
    links.forEach((link, i) => {
      expect(result).toContain(linked(i + 1, link));
    });
  });

  it('不是这个主机或不是这个路径的照带链接', async () => {
    const links = [
      'https://www.google.com/search?q=x',
      'https://example.com/goto?id=2',
      'https://maps.google.com/goto',
    ];
    const result = await search(links);
    links.forEach((link, i) => {
      expect(result).toContain(linked(i + 1, link));
    });
  });
});
