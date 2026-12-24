import { afterEach, describe, expect, it } from 'vitest';
import {
  type ChatModelRequest,
  DeniedError,
  estimateTextTokens,
  type LLMModel,
} from '../../packages/api-llm/src/index.js';
import type { App, Logger } from '../../packages/core/src/index.js';
import {
  BASE_TIMESTAMP,
  budgetOf,
  conversationOf,
  fakeSummaryLLM,
  setupSummary,
  shortening,
  sizedSummary,
  systemOf,
  usageEvent,
  WORK_TITLES,
} from '../fixtures/memory-summary.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 摘要太长（按 estimateTextTokens 超过预算的一倍半）时单独请模型缩短一次，目标是预算。两处用它：合并之前看已有的那一份，写完之后
// 看新写的那一份。缩短的请求里只有那份摘要与各小节的要求。没缩成的用原来那份完整的，压缩照样算成。
// 这里的会话没有会话管理，用工作模板；压缩线 16000，预算 1600，超过 2400 算太长。
// ════════════════════════════════════════════════════════════

const BUDGET = 1600;
const LIMIT = 2400;
const contentOf = (request: ChatModelRequest) => String(request.messages[1].content);

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

type Reply = (request: ChatModelRequest) => string | Promise<string>;

/** write 答压缩的请求，shorten 答缩短的请求；previous 是已有的摘要 */
async function setup({
  write = () => '【保留原文】无\n【目标】写好的',
  shorten = () => sizedSummary(500, '短的'),
  previous,
  thinking,
  finishReason,
  limits = { contextLength: 200_000, maxOutputTokens: 32_000 },
  usage = true,
  messages = 40,
}: {
  write?: Reply;
  shorten?: Reply;
  previous?: string;
  thinking?: string;
  finishReason?: NonNullable<Parameters<typeof fakeSummaryLLM>[0]>['finishReason'];
  limits?: { contextLength: number; maxOutputTokens: number };
  usage?: boolean;
  messages?: number;
} = {}) {
  const warns: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
    error() {},
    child: () => logger,
  };
  const llm = fakeSummaryLLM({
    ...limits,
    finishReason,
    reply: request => (shortening(request) ? shorten(request) : write(request)),
  });
  const model: LLMModel = thinking
    ? {
        ...llm.model,
        thinking: { levels: [{ id: thinking, label: thinking }], default: thinking, background: thinking },
      }
    : llm.model;
  const env = await setupSummary({}, model, logger);
  apps.push(env.app);
  const statuses: string[] = [];
  env.host.events.use.on('session:step', info => void statuses.push(info.status));
  if (usage)
    await env.host.events.use.emit(
      'token:usage',
      usageEvent('s', { used: 1, compressible: 0, contextWindow: 20_000, tokenBudget: 20_000 }),
    );
  if (previous) await env.memory.saveMetadata('summary', 's', { summary: previous });
  for (let i = 0; i < messages; i++)
    await env.memory.saveMessage('s', {
      role: i % 2 ? 'assistant' : 'user',
      content: `第 ${i} 条${'话'.repeat(80)}`,
      timestamp: BASE_TIMESTAMP + i,
    });
  return {
    ...env,
    requests: llm.requests,
    warns,
    statuses,
    compress: () => env.compression.compress('s', { reason: 'manual' }),
    stored: async () => (await env.memory.getMetadata('summary', 's'))?.summary,
  };
}

describe('plugin-memory-summary：写完的摘要太长时缩短一次', () => {
  it.each([
    ['恰好一倍半，原样存下', LIMIT, 1],
    ['超过一倍半，存下短的那一份', LIMIT + 1, 2],
  ])('%s', async (_label, tokens, count) => {
    const written = sizedSummary(tokens, '写好的');
    const s = await setup({ write: () => `${written}\n【保留原文】无` });

    await s.compress();

    expect(budgetOf(s.requests[0])).toBe(BUDGET);
    expect(s.requests).toHaveLength(count);
    expect(await s.stored()).toBe(count === 1 ? written : sizedSummary(500, '短的'));
    expect(s.statuses).toEqual(['start', 'done']);
    expect(s.warns).toEqual([]);
  });

  it.each([
    ['中文', sizedSummary(8000, '写好的')],
    ['英文', WORK_TITLES.map(title => `【${title}】\n${'plain words '.repeat(600)}`).join('\n')],
  ])('缩短的请求只带那份摘要、场合与小节的要求，长度按这份摘要自己的字数写（%s）', async (_label, written) => {
    const s = await setup({ write: () => written });

    await s.compress();

    const [first, second] = s.requests;
    const system = systemOf(second);
    for (const line of systemOf(first)
      .split('\n')
      .filter(l => l.startsWith('【') || l.startsWith('按下面的小节')))
      expect(system).toContain(line);
    expect(system).toContain('对话是助手在完成任务');
    expect(system).not.toContain('保留原文');
    expect(contentOf(second)).toContain(written.trim());
    expect(contentOf(second)).not.toContain('第 3 条话');
    const chars = written.trim().length;
    expect(contentOf(second)).toContain(
      `有 ${chars} 个字符，缩短后整份至多 ${Math.floor((chars * BUDGET) / estimateTextTokens(written.trim()))} 个字符`,
    );
    expect(second).toMatchObject({ sessionId: 's', purpose: '摘要', temperature: 0.3 });
  });

  it('提到人的写法照模板：缩短的请求与压缩的请求写同一句场合', async () => {
    const s = await setup({ write: () => sizedSummary(3000, '写好的') });
    await s.compress();
    const scene = systemOf(s.requests[0]).split('\n')[0].split('。').slice(1).join('。');
    expect(systemOf(s.requests[1])).toContain(scene);
  });

  it('缩短后仍超过一倍半、但比原来短：用短的，不再缩', async () => {
    const shorter = sizedSummary(3000, '短一些的');
    const s = await setup({ write: () => sizedSummary(5000, '写好的'), shorten: () => shorter });

    await s.compress();

    expect(s.requests).toHaveLength(2);
    expect(await s.stored()).toBe(shorter);
  });

  it('小节标题前写了标记的照样认', async () => {
    const shorter = sizedSummary(500, '短的').replaceAll('【', '## 【');
    const s = await setup({ write: () => sizedSummary(5000, '写好的'), shorten: () => shorter });

    await s.compress();

    expect(await s.stored()).toBe(shorter);
  });

  it('保留的原文按缩短后的摘要算放得下多少', async () => {
    const s = await setup({ write: () => `${sizedSummary(3000, '写好的')}\n【保留原文】#40` });

    await s.compress();

    const active = await s.memory.getHistory('s', Infinity);
    expect(active.map(m => m.content?.slice(0, 7))).toEqual(['第 39 条话', '对话已压缩']);
  });

  const long = sizedSummary(5000, '写好的');
  it.each<[string, Reply, 'length' | 'content_filter' | undefined]>([
    [
      '模型失败',
      () => {
        throw new Error('ZZ-DOWN');
      },
      undefined,
    ],
    [
      '服务商明说不给用',
      () => {
        throw new DeniedError({ i18n: 'test', key: 'k', source: 'ZZ-欠费' });
      },
      undefined,
    ],
    ['返回空内容', () => '', undefined],
    ['在输出上限处停下', () => sizedSummary(500, '半截'), 'length'],
    ['被过滤', () => sizedSummary(500, '半截'), 'content_filter'],
    ['少了一节', () => sizedSummary(500, '短的', WORK_TITLES.slice(0, 3)), undefined],
    ['次序变了', () => sizedSummary(500, '短的', [...WORK_TITLES].reverse()), undefined],
    ['有一节写了两遍', () => sizedSummary(500, '短的', [...WORK_TITLES, '目标']), undefined],
    ['没有变短', () => sizedSummary(5000, '一样长的'), undefined],
  ])('没缩成（%s）：用原来那份完整的，记告警，压缩算成', async (_label, shorten, reason) => {
    const s = await setup({
      write: () => long,
      shorten,
      finishReason: request => (shortening(request) ? reason : undefined),
    });

    await s.compress();

    expect(s.requests).toHaveLength(2);
    expect(await s.stored()).toBe(long);
    expect(s.statuses).toEqual(['start', 'done']);
    expect(s.warns.filter(line => line.includes('没缩成'))).toHaveLength(1);
  });
});

describe('plugin-memory-summary：已有的摘要太长时先缩短再合并', () => {
  it.each([
    ['恰好一倍半，照原样合并', LIMIT, 1],
    ['超过一倍半，合并的是缩短的那一份', LIMIT + 1, 2],
  ])('%s', async (_label, tokens, count) => {
    const previous = sizedSummary(tokens, '旧的');
    const s = await setup({ previous });

    await s.compress();

    expect(s.requests).toHaveLength(count);
    if (count === 2) expect(contentOf(s.requests[0])).toContain(previous);
    const merge = s.requests.at(-1)!;
    expect(contentOf(merge).split('\n\n以下是新增的对话内容')[0]).toBe(
      `以下是之前的对话摘要：\n${count === 1 ? previous : sizedSummary(500, '短的')}`,
    );
    expect(await s.stored()).toBe('【目标】写好的');
  });

  it('新来的对话很少时，预算照样连同已有的算：没超过一倍半的不缩', async () => {
    const s = await setup({ previous: sizedSummary(2000, '旧的'), messages: 2 });

    await s.compress();

    expect(budgetOf(s.requests[0])).toBe(BUDGET);
    expect(s.requests.map(shortening)).toEqual([false]);
  });

  it('没缩成：拿原来那份合并', async () => {
    const previous = sizedSummary(5000, '旧的');
    const s = await setup({ previous, shorten: () => '' });

    await s.compress();

    expect(contentOf(s.requests[1])).toContain(previous);
    expect(await s.stored()).toBe('【目标】写好的');
  });

  it('合并完又太长：新写的那一份也缩一次', async () => {
    const s = await setup({ previous: sizedSummary(5000, '旧的'), write: () => sizedSummary(5000, '写好的') });

    await s.compress();

    expect(s.requests.map(shortening)).toEqual([true, false, true]);
    expect(contentOf(s.requests[2])).toContain('写好的');
    expect(await s.stored()).toBe(sizedSummary(500, '短的'));
  });

  it('缩短成了、合并没成：已有的摘要不动', async () => {
    const previous = sizedSummary(5000, '旧的');
    const s = await setup({
      previous,
      finishReason: request => (shortening(request) ? undefined : 'length'),
    });

    await expect(s.compress()).rejects.toThrow('在输出上限处停下');

    expect(await s.stored()).toBe(previous);
    expect(await s.memory.getHistory('s', Infinity)).toHaveLength(40);
  });

  it('合并的请求没被接受、少压一些重发时不再缩一遍', async () => {
    let left = 2;
    const s = await setup({
      previous: sizedSummary(5000, '旧的'),
      limits: { contextLength: 16_000, maxOutputTokens: 4000 },
      write: () => {
        if (left-- > 0) throw new Error('ZZ-TOO-LONG');
        return '【目标】写好的\n【保留原文】无';
      },
    });

    await s.compress();

    expect(s.requests.map(shortening)).toEqual([true, false, false, false]);
    expect(conversationOf(s.requests[3]).length).toBeLessThan(conversationOf(s.requests[2]).length);
  });

  // 窗口去掉输出上限剩 6144
  const small = { limits: { contextLength: 8192, maxOutputTokens: 2048 }, usage: false };

  it.each([
    3800, 5400,
  ])('估算 %i、留给对话的地方不够了，缩短的请求连同输出上限还装得进窗口：整份送去缩短，之后压得成', async tokens => {
    const previous = sizedSummary(tokens, '旧的');
    const s = await setup({ previous, ...small });

    await s.compress();

    expect(s.requests.map(shortening)).toEqual([true, false]);
    expect(contentOf(s.requests[0])).toContain(previous);
    expect(await s.stored()).toBe('【目标】写好的');
    expect(s.warns).toEqual([]);
  });

  it('比窗口还长（换了窗口小的模型）：从末尾截到余地的四分之三再缩短，缩成的作底稿；写明截在哪里、截掉多少', async () => {
    const previous = sizedSummary(20_000, '旧的');
    const s = await setup({ previous, ...small });

    await s.compress();

    expect(s.requests.map(shortening)).toEqual([true, false]);
    const [request, merge] = s.requests;
    const input = estimateTextTokens(systemOf(request)) + estimateTextTokens(contentOf(request));
    expect(input).toBeLessThanOrEqual(6144 * 0.75);
    expect(input).toBeGreaterThan(6144 * 0.75 - 10);
    const [, given, note] = /要缩短的摘要：\n([\s\S]*)(\n…（后面的放不下，截掉了）)\n/.exec(contentOf(request))!;
    expect(previous.startsWith(given)).toBe(true);
    expect(contentOf(request)).toContain(`这份摘要有 ${given.length + note.length} 个字符`);
    expect(contentOf(merge)).toContain(sizedSummary(500, '短的'));
    expect(await s.stored()).toBe('【目标】写好的');
    expect(s.warns).toHaveLength(1);
    expect(s.warns[0]).toContain(`末尾 ${previous.length - given.length} 个字`);
  });

  /** 头 times 次缩短的请求不收，说不清原因 */
  const refusing = (times: number): Reply => {
    let left = times;
    return () => {
      if (left-- > 0) throw new Error('ZZ-REFUSED');
      return sizedSummary(500, '短的');
    };
  };
  const given = (request: ChatModelRequest) =>
    /要缩短的摘要：\n([\s\S]*?)(?:\n…（后面的放不下，截掉了）)?\n\n?上面/.exec(contentOf(request))![1];

  it.each([3800, 5400])('估算 %i、整份装得进窗口，头一次没接受：原样再送一次，缩成了一个字不丢', async tokens => {
    const previous = sizedSummary(tokens, '旧的');
    const s = await setup({ previous, ...small, shorten: refusing(1) });

    await s.compress();

    expect(s.requests.map(shortening)).toEqual([true, true, false]);
    expect(s.requests.slice(0, 2).map(given)).toEqual([previous, previous]);
    expect(await s.stored()).toBe('【目标】写好的');
    expect(s.warns.filter(line => line.includes('截掉'))).toEqual([]);
  });

  it.each([
    ['整份装得进窗口、占不到余地的四分之三', 3800, [3800, 3800, 2850, 1266]],
    ['整份装得进窗口、超过余地的四分之三', 5400, [5400, 5400, 3000, 1320]],
    ['整份装不进窗口', 20_000, [4000, 4000, 3000, 1320]],
  ])('一直不收（填的窗口不准，或比估算密得多），%s：依次截短了再送，收下就缩成', async (_label, tokens, sizes) => {
    const previous = sizedSummary(tokens, '旧的');
    const s = await setup({ previous, ...small, shorten: refusing(sizes.length - 1) });

    await s.compress();

    expect(s.requests.map(shortening)).toEqual([...sizes.map(() => true), false]);
    const sent = s.requests.slice(0, -1).map(request => estimateTextTokens(given(request)));
    for (const [i, size] of sizes.entries()) {
      expect(sent[i], `第 ${i + 1} 次`).toBeLessThanOrEqual(size);
      expect(sent[i], `第 ${i + 1} 次`).toBeGreaterThan(size * 0.85);
    }
    // 申请的输出跟着裁到同样几成
    expect(s.requests.slice(0, -1).map(request => request.maxTokens)).toEqual([2048, 2048, 1536, 683]);
    // 要求它缩到多长也是
    const asked = s.requests.slice(0, -1).map(request => {
      const chars = Number(/缩短后整份至多 (\d+) 个字符/.exec(contentOf(request))![1]);
      return (chars * estimateTextTokens(given(request))) / given(request).length;
    });
    for (const [i, share] of [1, 1, 3 / 4, 1 / 3].entries())
      expect(asked[i] / asked[0], `第 ${i + 1} 次`).toBeCloseTo(share, 1);
    expect(await s.stored()).toBe('【目标】写好的');
    expect(s.warns.filter(line => line.includes('截掉'))).toHaveLength(1);
  });

  it.each([
    ['整份装得进窗口', 3800],
    ['比窗口还长', 20_000],
  ])('合并之前那一份%s，服务商明说不给用：当场报它的原因，不接着合并，存着的不动', async (_label, tokens) => {
    const previous = sizedSummary(tokens, '旧的');
    const s = await setup({
      previous,
      ...small,
      shorten: () => {
        throw new DeniedError({ i18n: 'test', key: 'k', source: 'ZZ-欠费' });
      },
    });

    await expect(s.compress()).rejects.toThrow('ZZ-欠费');

    expect(s.requests.map(shortening)).toEqual([true]);
    expect(await s.stored()).toBe(previous);
  });

  it('怎么截短都不收：存着的那份不动，至多送四次', async () => {
    const previous = sizedSummary(5400, '旧的');
    const s = await setup({ previous, ...small, shorten: refusing(Infinity) });

    await expect(s.compress()).rejects.toThrow('装不下');

    expect(s.requests.map(shortening)).toEqual([true, true, true, true]);
    expect(await s.stored()).toBe(previous);
  });

  it('截短了送去也没缩成：存着的那份不动，照旧报装不下', async () => {
    const previous = sizedSummary(20_000, '旧的');
    const s = await setup({ previous, ...small, shorten: () => '' });

    await expect(s.compress()).rejects.toThrow('装不下');

    expect(s.requests.map(shortening)).toEqual([true]);
    expect(await s.stored()).toBe(previous);
    expect(s.warns.filter(line => line.includes('截掉'))).toEqual([]);
  });
});

describe('plugin-memory-summary：缩短的请求的输出上限', () => {
  it.each([
    ['后台档位关着思考（off）', 'off', 1.5 * BUDGET],
    ['后台档位关着思考（none）', 'none', 1.5 * BUDGET],
    ['后台档位开着思考', 'low', 32_000],
    ['没声明档位的，说不准想不想', undefined, 32_000],
  ])('%s', async (_label, thinking, maxTokens) => {
    const s = await setup({ thinking, write: () => sizedSummary(5000, '写好的') });

    await s.compress();

    expect(s.requests.map(request => request.maxTokens)).toEqual([32_000, maxTokens]);
    expect(s.requests.map(request => request.think)).toEqual([thinking, thinking]);
  });
});

describe('plugin-memory-summary：缩短途中', () => {
  const cases = [
    ['已有的', { previous: sizedSummary(5000, '旧的') }],
    ['新写的', { write: () => sizedSummary(5000, '写好的') }],
  ] as const;

  it.each(cases)('缩%s途中会话被清空：作废，不写摘要、不归档', async (_label, options) => {
    const asked = deferred<void>();
    const answer = deferred<string>();
    const s = await setup({
      ...options,
      shorten: () => {
        asked.resolve();
        return answer.promise;
      },
    });
    const running = s.compress();
    await asked.promise;
    await s.host.hooks.use.run('memory:clear', { scope: 'session', sessionId: 's', types: ['summary'], results: [] });
    answer.resolve(sizedSummary(500, '短的'));

    await expect(running).rejects.toThrow('压缩期间会话被清空或回滚');
    expect(await s.stored()).toBeUndefined();
    expect(await s.memory.getHistory('s', Infinity)).toHaveLength(40);
    expect(s.requests.filter(request => !shortening(request))).toHaveLength('write' in options ? 1 : 0);
    expect(s.warns.filter(line => line.includes('没缩成'))).toEqual([]);
  });

  it.each(cases)('缩%s途中插件停用：不写摘要、不归档', async (_label, options) => {
    const asked = deferred<void>();
    const answer = deferred<string>();
    const s = await setup({
      ...options,
      shorten: () => {
        asked.resolve();
        return answer.promise;
      },
    });
    const before = await s.stored();
    const running = s.compress();
    const outcome = expect(running).rejects.toThrow();
    await asked.promise;
    const stopped = s.app.plugins.disable('@aalis/plugin-memory-summary');
    answer.resolve(sizedSummary(500, '短的'));

    await outcome;
    await stopped;
    expect(await s.stored()).toBe(before);
    expect(await s.memory.getHistory('s', Infinity)).toHaveLength(40);
    expect(s.warns.filter(line => line.includes('没缩成'))).toEqual([]);
  });
});
