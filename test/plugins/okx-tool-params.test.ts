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

describe('只减仓', () => {
  const stop = { tdMode: 'cross', side: 'sell', sz: '1', slTriggerPx: '90000', slOrdPx: '-1' };
  /** 下一张策略委托，交回发出的请求体 */
  const place = async (args: Record<string, unknown>) => {
    await call('okx_place_algo_order', { ...stop, ...args });
    return requests[0]?.body as Record<string, unknown> | undefined;
  };

  it.each([
    ['永续的止损', { instId: 'BTC-USDT-SWAP', ordType: 'conditional' }],
    ['写明单向持仓的', { instId: 'BTC-USDT-SWAP', ordType: 'conditional', posSide: 'net' }],
    ['永续的双向止盈止损', { instId: 'BTC-USD_UM-SWAP', ordType: 'oco' }],
    ['交割的止损', { instId: 'BTC-USD-250926', ordType: 'conditional' }],
  ])('%s：没写时带上只减仓，仓位先平掉了触发时也不会反向开仓', async (_label, args) => {
    expect(await place(args)).toEqual({ ...stop, ...args, reduceOnly: true });
  });

  it('拿 conditional 开仓：写明 reduceOnly 为 false 的照写', async () => {
    const args = { instId: 'BTC-USDT-SWAP', ordType: 'conditional', reduceOnly: false };
    expect(await place(args)).toMatchObject({ reduceOnly: false });
  });

  // 双向持仓的平仓单本来就只减仓；开仓单（buy 配 long）带上它就开不了
  it.each([
    ['双向持仓的多仓', { instId: 'BTC-USDT-SWAP', ordType: 'conditional', posSide: 'long' }],
    ['双向持仓的空仓', { instId: 'BTC-USDT-SWAP', ordType: 'oco', posSide: 'short' }],
    ['计划委托', { instId: 'BTC-USDT-SWAP', ordType: 'trigger', triggerPx: '90000', orderPx: '-1' }],
    ['现货与杠杆', { instId: 'BTC-USDT', ordType: 'conditional' }],
    ['期权', { instId: 'BTC-USD-250926-100000-C', ordType: 'conditional' }],
  ])('%s：没写时不带', async (_label, args) => {
    expect(await place(args)).toEqual({ ...stop, ...args });
  });

  it('写明的 reduceOnly 与 cxlOnClosePos 照带', async () => {
    const args = {
      instId: 'BTC-USDT-SWAP',
      ordType: 'oco',
      posSide: 'long',
      reduceOnly: true,
      cxlOnClosePos: true,
    };
    expect(await place(args)).toEqual({ ...stop, ...args });
  });

  it.each(['reduceOnly', 'cxlOnClosePos'])('计划委托不收 %s：写了 true 就不下单，说明改用哪种', async key => {
    const args = { instId: 'BTC-USDT-SWAP', ordType: 'trigger', triggerPx: '90000', orderPx: '-1', [key]: true };
    const reply = await call('okx_place_algo_order', { ...stop, ...args });

    expect(reply.error).toMatch(/trigger.*没有下单.*conditional/);
    expect(requests).toEqual([]);
  });

  it('普通下单与批量下单：写了就带，不写就不带', async () => {
    const order = { instId: 'BTC-USDT-SWAP', tdMode: 'cross', side: 'sell', ordType: 'market', sz: '1' };
    await call('okx_place_order', { ...order, reduceOnly: true });
    await call('okx_place_order', order);
    await call('okx_batch_place_orders', { orders: [{ ...order, reduceOnly: true }, order] });

    expect(requests.map(({ body }) => body)).toEqual([
      { ...order, reduceOnly: true },
      order,
      [{ ...order, reduceOnly: true }, order],
    ]);
    expect(propertiesOf('okx_place_order').reduceOnly).toMatchObject({ type: 'boolean' });
  });

  it('参数表收 reduceOnly 与 cxlOnClosePos，写明不写时按什么、怎样开仓', () => {
    const { reduceOnly, cxlOnClosePos } = propertiesOf('okx_place_algo_order');
    expect([reduceOnly, cxlOnClosePos]).toMatchObject([{ type: 'boolean' }, { type: 'boolean' }]);
    expect(reduceOnly.description).toMatch(/conditional 与 oco 不写时按 true.*开仓.*false/);
    expect(cxlOnClosePos.description).toMatch(/默认 false/);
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
