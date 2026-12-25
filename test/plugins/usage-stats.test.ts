import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type LLMBalance, type LLMModel, type LLMUsageEvent, llm } from '../../packages/api-llm/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type InfoItem, type PageTab, type TableRow, webuiServer } from '../../packages/api-webui/src/index.js';
import { App, definePlugin, type Logger, provide } from '../../packages/core/src/index.js';
import usageStats from '../../packages/plugin-usage-stats/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 记账插件：订阅 llm:usage，每次调用记一行到数据目录 state 下的账本，重启后读回；「用量统计」页按天、按周、按模型
// 列出输入、缓存命中、输出 token。配置里填了单价才有费用一列；服务商实现了余额查询才有「余额」一页
// ════════════════════════════════════════════════════════════

const PAGE = 'usage-stats';

const apps: App[] = [];
const hosts: PageHost[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const host of hosts.splice(0)) host.dispose();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  vi.useRealTimers();
});

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'aalis-usage-stats-'));
  homes.push(home);
  return home;
}

const ledgerOf = (home: string) => join(home, 'state', 'usage', 'llm-calls.jsonl');

/** 一个服务商：displayName 是它的显示名，balance 给了才实现余额查询 */
function providerPlugin(name: string, balance?: () => Promise<LLMBalance[]>) {
  const model: LLMModel = {
    id: `${name}-model`,
    providerId: name,
    contextLength: 1000,
    capabilities: ['chat'],
    chat: async () => ({ content: '' }),
    ...(balance ? { balance } : {}),
  };
  return definePlugin({
    name,
    displayName: `显示名 ${name}`,
    uses: { provide },
    apply({ provide }) {
      provide.use(llm, model, { entryId: `${name}/${model.id}` });
    },
  });
}

/** reading 在插件读回账本之前调：这时发的用量要等账本读完才记得进 */
async function start(
  home: string,
  config: Record<string, unknown> = {},
  reading?: (emit: (usage: LLMUsageEvent) => Promise<void>) => Promise<void>,
) {
  const warnings: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void warnings.push(args.map(String).join(' ')),
    error: (...args: unknown[]) => void warnings.push(args.map(String).join(' ')),
    child: () => logger,
  };
  const app = new App({ logger });
  provideEvents(app);
  apps.push(app);
  const files = memoryStorage(new Map(), home);
  app.bind({ provide }).provide.use(storage, {
    ...files,
    async resolveLocalPath(...args) {
      await reading?.(usage => app.bind({ events }).events.use.emit('llm:usage', usage));
      return (await files.resolveLocalPath?.(...args)) ?? '';
    },
  });
  const pages = pageHost();
  hosts.push(pages);
  app.bind({ provide }).provide.use(webuiServer, pages.service);
  await app.plugins.register(usageStats, config);
  const host = app.bind({ events });
  return {
    app,
    pages,
    warnings,
    state: () => app.plugins.getPlugin(usageStats.name)?.state,
    error: () => summarizeError(app.plugins.getPlugin(usageStats.name)?.failure),
    /** 发一次用量，等账本落盘 */
    async record(at: Date, usage: Partial<LLMUsageEvent>) {
      vi.setSystemTime(at);
      await host.events.use.emit('llm:usage', {
        provider: 'fake-llm',
        model: 'a',
        startedAt: at.getTime() - 1_500,
        inputTokens: 0,
        outputTokens: 0,
        ...usage,
      });
    },
    tabs: () => {
      const content = pages.view(PAGE).content as {
        tabs: PageTab<{ id?: string; columns?: Array<{ key: string; primary?: boolean }> }>[];
      };
      return content.tabs;
    },
  };
}

/** 标了 primary 的列（窄时只显示它们） */
const primaryOf = (columns: Array<{ key: string; primary?: boolean }> | undefined) =>
  (columns ?? []).filter(column => column.primary).map(column => column.key);

const SEP_28 = new Date(2026, 8, 28, 9);
const OCT_4 = new Date(2026, 9, 4, 23);
const OCT_5 = new Date(2026, 9, 5, 1);

/** 两周、三天、两个模型的用量 */
async function seed(stack: Awaited<ReturnType<typeof start>>) {
  await stack.record(SEP_28, {
    model: 'a',
    sessionId: 's1',
    purpose: '对话',
    caller: '@aalis/plugin-agent',
    inputTokens: 1_000_000,
    cachedTokens: 400_000,
    outputTokens: 100_000,
  });
  await stack.record(OCT_4, { model: 'a', purpose: '摘要', inputTokens: 2_000_000, outputTokens: 200_000 });
  await stack.record(OCT_4, {
    provider: 'other-llm',
    model: 'b',
    purpose: '识图',
    inputTokens: 500_000,
    cachedTokens: 100_000,
    outputTokens: 50_000,
  });
  await stack.record(OCT_5, {
    provider: 'other-llm',
    model: 'b',
    purpose: '子代理',
    inputTokens: 300_000,
    cachedTokens: 0,
    outputTokens: 30_000,
  });
}

describe('plugin-usage-stats', () => {
  it('每次调用记一行到账本，带用途、会话与调用方；重启后读回，读不懂的行跳过并告警', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const home = tempHome();
    const first = await start(home);
    expect(first.state()).toBe('active');
    await seed(first);
    await first.app.stop();

    const lines = readFileSync(ledgerOf(home), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    expect(lines.map(line => [line.purpose, line.model])).toEqual([
      ['对话', 'a'],
      ['摘要', 'a'],
      ['识图', 'b'],
      ['子代理', 'b'],
    ]);
    expect(lines[0]).toEqual({
      at: SEP_28.getTime(),
      startedAt: SEP_28.getTime() - 1_500,
      provider: 'fake-llm',
      model: 'a',
      caller: '@aalis/plugin-agent',
      sessionId: 's1',
      purpose: '对话',
      inputTokens: 1_000_000,
      cachedTokens: 400_000,
      outputTokens: 100_000,
    });

    appendFileSync(ledgerOf(home), '\n不是 JSON\n{"at":1}\n');
    appendFileSync(ledgerOf(home), `${JSON.stringify({ ...lines[0], startedAt: '九点' })}\n`);
    const second = await start(home);
    expect(second.warnings).toEqual([expect.stringContaining('3 行')]);
    expect((await second.pages.data<TableRow[]>(PAGE, 'days')).map(row => row.day)).toEqual([
      '2026-10-05',
      '2026-10-04',
      '2026-09-28',
    ]);
  });

  it('读回账本期间结束的调用照样记：时刻是结束的那一刻，排在旧账后面，合计与账本里都有，重启后只读回一次', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const home = tempHome();
    const first = await start(home);
    await first.record(SEP_28, { inputTokens: 1 });
    await first.app.stop();

    const second = await start(home, {}, async emit => {
      vi.setSystemTime(OCT_4);
      await emit({ provider: 'fake-llm', model: 'a', startedAt: SEP_28.getTime(), inputTokens: 20, outputTokens: 0 });
      vi.setSystemTime(OCT_5);
    });
    await second.record(OCT_5, { inputTokens: 300 });
    const days = [
      { day: '2026-10-05', input: 300 },
      { day: '2026-10-04', input: 20 },
      { day: '2026-09-28', input: 1 },
    ];
    expect(await second.pages.data<TableRow[]>(PAGE, 'days')).toMatchObject(days);
    await second.app.stop();

    const third = await start(home);
    expect(await third.pages.data<TableRow[]>(PAGE, 'days')).toMatchObject(days);
    const lines = readFileSync(ledgerOf(home), 'utf8').trim().split('\n');
    expect(lines.map(line => JSON.parse(line).inputTokens)).toEqual([1, 20, 300]);
  });

  it('账本末尾留着写了一半的一行（磁盘满、断电）：之后记的自成一行，读回时只少那半行；空行不算读不懂', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const home = tempHome();
    const first = await start(home);
    await first.record(SEP_28, { model: 'a', inputTokens: 1 });
    await first.app.stop();
    appendFileSync(ledgerOf(home), '\n{"at":1,"provider":"fake-llm","mod');

    const second = await start(home);
    expect(second.warnings).toEqual([expect.stringContaining('有 1 行读不懂')]);
    await second.record(OCT_4, { model: 'b', inputTokens: 1 });
    await second.record(OCT_5, { model: 'c', inputTokens: 1 });
    await second.app.stop();

    const third = await start(home);
    expect(third.warnings).toEqual([expect.stringContaining('有 1 行读不懂')]);
    const models = await third.pages.data<TableRow[]>(PAGE, 'models');
    expect(models.map(row => row.model).sort()).toEqual(['a', 'b', 'c']);
  });

  it('换行写在行尾的账本照样读得了，接着往下记也不混行、不告警', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const home = tempHome();
    mkdirSync(dirname(ledgerOf(home)), { recursive: true });
    const line = (model: string) => JSON.stringify({ at: 1, provider: 'p', model, inputTokens: 1, outputTokens: 1 });
    writeFileSync(ledgerOf(home), `${line('a')}\n${line('b')}\n`);
    const first = await start(home);
    await first.record(OCT_4, { model: 'c', inputTokens: 1 });
    await first.app.stop();
    const second = await start(home);
    expect([...first.warnings, ...second.warnings]).toEqual([]);
    const models = await second.pages.data<TableRow[]>(PAGE, 'models');
    expect(models.map(row => row.model).sort()).toEqual(['a', 'b', 'c']);
  });

  it('账本读不出来（不是不存在）时插件无法启动，不会照空账本往下记', async () => {
    const home = tempHome();
    mkdirSync(ledgerOf(home), { recursive: true });
    const stack = await start(home);
    await pluginsSettled(stack.app);
    expect(stack.state()).toBe('error');
    // 写明怎么修，原因（EISDIR）跟在后面
    expect(stack.error()).toMatch(
      /^用量账本 .+ 读不出来：检查它的读写权限；要从空账本开始就把它移走后重载本插件 ← .*EISDIR/,
    );
  });

  it('按天、按周、按模型列出输入、缓存命中与输出；没报缓存命中的不算 0，整格没有就空着；没填单价时没有费用', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const home = tempHome();
    const stack = await start(home);
    await seed(stack);
    expect(toSource(stack.tabs().map(tab => tab.title))).toEqual(['按天', '按周', '按模型']);
    expect(stack.tabs().flatMap(tab => tab.content.flatMap(component => component.columns ?? []))).not.toContainEqual(
      expect.objectContaining({ key: 'cost' }),
    );
    // 窄时留首列、输入与输出
    expect(primaryOf(stack.tabs()[0]?.content[0]?.columns)).toEqual(['day', 'input', 'output']);

    expect(await stack.pages.data(PAGE, 'days')).toEqual([
      { day: '2026-10-05', input: 300_000, cached: 0, output: 30_000 },
      { day: '2026-10-04', input: 2_500_000, cached: 100_000, output: 250_000 },
      { day: '2026-09-28', input: 1_000_000, cached: 400_000, output: 100_000 },
    ]);
    expect(await stack.pages.data(PAGE, 'weeks')).toEqual([
      { week: '2026-10-05 – 10-11', input: 300_000, cached: 0, output: 30_000 },
      { week: '2026-09-28 – 10-04', input: 3_500_000, cached: 500_000, output: 350_000 },
    ]);
    expect(await stack.pages.data(PAGE, 'models')).toEqual([
      { key: '["fake-llm","a"]', model: 'a', provider: 'fake-llm', input: 3_000_000, cached: 400_000, output: 300_000 },
      { key: '["other-llm","b"]', model: 'b', provider: 'other-llm', input: 800_000, cached: 100_000, output: 80_000 },
    ]);

    await stack.record(OCT_5, { model: 'c', inputTokens: 10, outputTokens: 1 });
    const models = await stack.pages.data<TableRow[]>(PAGE, 'models');
    expect(models.find(row => row.model === 'c')).toEqual(expect.objectContaining({ cached: null }));
    // 记账只作废三张表，「余额」不跟着每次调用重查
    expect(new Set(stack.pages.invalidations.map(call => call.componentId))).toEqual(
      new Set(['days', 'weeks', 'models']),
    );
  });

  it('填了单价才有费用：按每百万 token 的输入、缓存命中、输出价估算，没填单价的模型那一格空着；单价写错时插件无法启动', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const stack = await start(tempHome(), { prices: { a: '2, 0.5, 8' }, currency: 'USD' });
    await seed(stack);
    const columns = stack.tabs()[0]?.content[0]?.columns;
    expect(toSource(columns)).toContainEqual(expect.objectContaining({ key: 'cost', label: '费用（USD）' }));
    // 有费用时窄时留首列、输入与费用
    expect(primaryOf(columns)).toEqual(['day', 'input', 'cost']);
    // a：1M 输入里 0.4M 命中、0.1M 输出 → 0.6×2 + 0.4×0.5 + 0.1×8 = 2.2；10-04 的 2M 输入没报命中 → 2×2 + 0.2×8 = 5.6
    const days = await stack.pages.data<TableRow[]>(PAGE, 'days');
    expect(days.map(row => row.cost)).toEqual([null, 5.6, 2.2]);
    const models = await stack.pages.data<TableRow[]>(PAGE, 'models');
    expect(models.map(row => row.cost)).toEqual([7.8, null]);

    // 少写一个价的，空着的一段也算写错，不当成 0；写 0 是收的
    for (const price of ['2,8', '2,,8', ' , , ', '2, 0.5, ']) {
      const broken = await start(tempHome(), { prices: { a: price } });
      await pluginsSettled(broken.app);
      expect(broken.state(), price).toBe('error');
      expect(broken.error()).toContain('单价「a」');
    }
    expect((await start(tempHome(), { prices: { a: '0, 0, 0' } })).state()).toBe('active');
  });

  it('服务商实现了余额查询才有「余额」一页，查不到时写明原因；服务商停了这一页随之消失', async () => {
    const stack = await start(tempHome());
    expect(stack.tabs().map(tab => tab.key)).not.toContain('balance');

    await stack.app.plugins.register(providerPlugin('plain-llm'), {});
    await pluginsSettled(stack.app);
    expect(stack.tabs().map(tab => tab.key)).not.toContain('balance');

    const rich = providerPlugin('rich-llm', async () => [
      { currency: 'CNY', amount: 12.5 },
      { currency: 'USD', amount: 3 },
    ]);
    const broken = providerPlugin('broken-llm', async () => {
      throw new Error('认证失败');
    });
    await stack.app.plugins.register(rich, {});
    await stack.app.plugins.register(broken, {});
    await pluginsSettled(stack.app);
    expect(toSource(stack.tabs().map(tab => tab.title))).toEqual(['按天', '按周', '按模型', '余额']);
    // 各服务商按插件 id 排，不看谁先登记
    expect(toSource(await stack.pages.data<InfoItem[]>(PAGE, 'balance'))).toEqual([
      { label: '显示名 broken-llm', value: { text: '查不到：认证失败', state: 'error' }, kind: 'status' },
      { label: '显示名 rich-llm（CNY）', value: 12.5 },
      { label: '显示名 rich-llm（USD）', value: 3 },
    ]);

    await stack.app.plugins.unload(rich.name);
    await stack.app.plugins.unload(broken.name);
    await pluginsSettled(stack.app);
    expect(stack.tabs().map(tab => tab.key)).not.toContain('balance');
  });

  it('页面过登记门槛', async () => {
    const stack = await start(tempHome());
    expect(toSource(stack.pages.view(PAGE))).toEqual(
      expect.objectContaining({ title: '用量统计', placement: 'plugin' }),
    );
    expect(stack.pages.logs).toEqual([]);
  });
});
