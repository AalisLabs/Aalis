import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import okxTrading from '../../packages/plugin-okx-trading/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 模型照工具的参数表填参数，参数表不许多写（additionalProperties: false）：接口要的项参数表里得有、请求里得带上，数量的单位与
// 取值的含义得照接口的约定写，写错了下单的数额就错。fetch 是替身，不连交易所。
// ════════════════════════════════════════════════════════════

interface Schema {
  properties: Record<string, { description?: string; items?: Schema }>;
}

let app: App;
let requests: Array<{ url: URL; body: unknown }>;
let registered: Map<string, Omit<RegisteredTool, 'pluginName'>>;

beforeEach(async () => {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      requests.push({ url: new URL(url), body: init.body && JSON.parse(String(init.body)) });
      return Response.json({ code: '0', msg: '', data: [] });
    }),
  );
  app = new App({ logger: silentLogger() });
  registered = new Map();
  app.bind({ provide }).provide.use(tools, {
    register(tool: Omit<RegisteredTool, 'pluginName'>) {
      registered.set(tool.definition.function.name, tool);
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  await registerNetwork(app);
  await app.plugins.register(okxTrading, { apiKey: 'k', secretKey: 's', passphrase: 'p', enableAlgo: true });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await app.stop();
});

function toolOf(name: string) {
  const tool = registered.get(name);
  if (!tool) throw new Error(`${name} 没有登记`);
  return tool;
}
const propertiesOf = (name: string) => (toolOf(name).definition.function.parameters as unknown as Schema).properties;
const call = async (name: string, args: Record<string, unknown>) =>
  JSON.parse(String(await toolOf(name).handler(args, toolContext({ sessionId: 's' }))));

describe('接口要的参数', () => {
  it.each([{ state: 'canceled' }, { algoId: '42' }])('查策略委托历史：给了 %o 就带进请求', async given => {
    await call('okx_get_algo_order_history', { ordType: 'conditional', ...given });

    expect(Object.fromEntries(requests[0].url.searchParams)).toMatchObject({ ordType: 'conditional', ...given });
    expect(propertiesOf('okx_get_algo_order_history')).toMatchObject({ state: {}, algoId: {} });
  });

  it('查策略委托历史：state 与 algoId 都没给时不发请求，回要给哪个', async () => {
    const reply = await call('okx_get_algo_order_history', { ordType: 'conditional' });

    expect(reply.error).toContain('state');
    expect(reply.error).toContain('algoId');
    expect(requests).toEqual([]);
  });

  it('查期权的产品列表：交易品种 instFamily 在参数表里，带进请求', async () => {
    await call('okx_get_instruments', { instType: 'OPTION', instFamily: 'BTC-USD' });

    expect(Object.fromEntries(requests[0].url.searchParams)).toEqual({ instType: 'OPTION', instFamily: 'BTC-USD' });
    expect(propertiesOf('okx_get_instruments').instFamily.description).toContain('OPTION');
  });

  it('查期权的持仓总量：交易品种 instFamily 在参数表里，带进请求', async () => {
    await call('okx_get_open_interest', { instType: 'OPTION', instFamily: 'BTC-USD' });

    expect(Object.fromEntries(requests[0].url.searchParams)).toEqual({ instType: 'OPTION', instFamily: 'BTC-USD' });
    expect(propertiesOf('okx_get_open_interest').instFamily.description).toContain('OPTION');
  });

  it('查指数行情：instId 与 quoteCcy 都没给时不发请求，回要给哪个；给一个就带进请求', async () => {
    const { error } = await call('okx_get_index_tickers', {});
    expect(error).toContain('instId');
    expect(error).toContain('quoteCcy');
    expect(requests).toEqual([]);

    await call('okx_get_index_tickers', { quoteCcy: 'USDT' });
    expect(Object.fromEntries(requests[0].url.searchParams)).toEqual({ quoteCcy: 'USDT' });
  });

  it('近 3 个月的成交明细请求 fills-history', async () => {
    await call('okx_get_fills_archive', { instType: 'SPOT' });
    expect(requests[0].url.pathname).toBe('/api/v5/trade/fills-history');
  });

  it('批量下单每个元素的参数与单笔下单相同，tgtCcy 带进请求', async () => {
    const single = propertiesOf('okx_place_order');
    const each = propertiesOf('okx_batch_place_orders').orders.items?.properties ?? {};
    expect(Object.keys(each)).toEqual(Object.keys(single));
    expect(each.tgtCcy).toEqual(single.tgtCcy);

    const order = { instId: 'BTC-USDT', tdMode: 'cash', side: 'buy', ordType: 'market', sz: '1', tgtCcy: 'base_ccy' };
    await call('okx_batch_place_orders', { orders: [order] });
    expect(requests[0].body).toEqual([order]);
  });
});

describe('单位与取值的说明', () => {
  it('单笔、批量、策略委托的数量写同一句单位：合约与期权按张，现货市价单买默认按计价货币、卖默认按交易货币', () => {
    const single = propertiesOf('okx_place_order').sz.description;

    expect(single).toMatch(/合约与期权按张.*现货市价单买入默认按计价货币、卖出默认按交易货币/);
    expect(propertiesOf('okx_batch_place_orders').orders.items?.properties.sz.description).toBe(single);
    expect(propertiesOf('okx_place_algo_order').sz.description).toBe(single);
  });

  it('改单的数量是改后的总量，含已成交的', () => {
    expect(propertiesOf('okx_amend_order').newSz.description).toMatch(/总数量.*已成交/);
  });

  it('两个查账单的工具写同一份账单类型编号', () => {
    const types = '1=划转 2=交易 3=交割 4=自动换币 5=强平 6=保证金划转 7=扣息 8=资金费';
    expect(propertiesOf('okx_get_bills').type.description).toContain(types);
    expect(propertiesOf('okx_get_bills_archive').type.description).toContain(types);
  });

  it('产品类型只写接口收的几种：持仓没有现货，策略委托没有期权', () => {
    expect(propertiesOf('okx_get_positions').instType.description).toBe('产品类型：MARGIN / SWAP / FUTURES / OPTION');
    for (const name of ['okx_get_pending_algo_orders', 'okx_get_algo_order_history'])
      expect(propertiesOf(name).instType.description).toBe('产品类型：SPOT / MARGIN / SWAP / FUTURES');
  });

  it('主动买卖量的产品类型是 SPOT 与 CONTRACTS', () => {
    const { description } = toolOf('okx_get_taker_volume').definition.function;
    for (const text of [description, propertiesOf('okx_get_taker_volume').instType.description]) {
      expect(text).toContain('CONTRACTS');
      expect(text).not.toContain('FUTURES');
    }
  });
});
