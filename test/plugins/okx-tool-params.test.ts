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

const CONFIG = { apiKey: 'k', secretKey: 's', passphrase: 'p', enableAlgo: true };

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
  await app.plugins.register(okxTrading, CONFIG);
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

it.each([
  ['https://okx.invalid/', '/api/v5/trade/fills'],
  ['https://okx.invalid/proxy//', '/proxy/api/v5/trade/fills'],
])('接口地址写成 %s：请求的地址里不多一个斜杠', async (baseUrl, pathname) => {
  await app.plugins.reload(okxTrading.name, { config: { ...CONFIG, baseUrl } });
  await call('okx_get_fills', { instType: 'SPOT' });
  expect(requests[0].url.pathname).toBe(pathname);
});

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

  const order = { instId: 'BTC-USDT', tdMode: 'cash', side: 'buy', sz: '1' };
  const limitOrder = { ...order, ordType: 'limit', px: '1' };
  const algo = { ...order, ordType: 'conditional' };
  const both = { tpTriggerPx: '2', tpOrdPx: '-1', slTriggerPx: '1', slOrdPx: '-1' };

  it.each<[what: string, name: string, args: Record<string, unknown>, missing: string[]]>([
    ['查期权的产品列表没给交易品种', 'okx_get_instruments', { instType: 'OPTION' }, ['instFamily']],
    ['查期权的持仓总量没给交易品种', 'okx_get_open_interest', { instType: 'OPTION' }, ['instFamily']],
    ['查订单没说哪一笔', 'okx_get_order_detail', { instId: 'BTC-USDT' }, ['ordId', 'clOrdId']],
    ['撤单没说哪一笔', 'okx_cancel_order', { instId: 'BTC-USDT' }, ['ordId', 'clOrdId']],
    ['改单没说哪一笔', 'okx_amend_order', { instId: 'BTC-USDT', newPx: '2' }, ['ordId', 'clOrdId']],
    ['改单没说改成什么', 'okx_amend_order', { instId: 'BTC-USDT', ordId: '1' }, ['newSz', 'newPx']],
    [
      '批量撤单有一笔没说哪一笔',
      'okx_batch_cancel_orders',
      { orders: [{ instId: 'BTC-USDT', ordId: '1' }, { instId: 'BTC-USDT' }] },
      ['第 2 笔', 'ordId', 'clOrdId'],
    ],
    ['限价单没给价格', 'okx_place_order', { ...order, ordType: 'limit' }, ['px']],
    ['只做挂单的没给价格', 'okx_place_order', { ...order, ordType: 'post_only' }, ['px']],
    ['全部成交或取消的没给价格', 'okx_place_order', { ...order, ordType: 'fok' }, ['px']],
    ['立即成交并取消剩余的没给价格', 'okx_place_order', { ...order, ordType: 'ioc' }, ['px']],
    [
      '批量下单有一笔限价单没给价格',
      'okx_batch_place_orders',
      { orders: [limitOrder, { ...order, ordType: 'limit' }] },
      ['第 2 笔', 'px'],
    ],
    ['计划委托没给触发价', 'okx_place_algo_order', { ...algo, ordType: 'trigger', orderPx: '1' }, ['triggerPx']],
    ['计划委托没给委托价', 'okx_place_algo_order', { ...algo, ordType: 'trigger', triggerPx: '1' }, ['orderPx']],
    ['单向止盈止损两边都没给', 'okx_place_algo_order', algo, ['tpTriggerPx', 'slTriggerPx']],
    ['双向止盈止损两边都没给', 'okx_place_algo_order', { ...algo, ordType: 'oco' }, ['tpTriggerPx', 'slTriggerPx']],
    ['止盈只给了触发价', 'okx_place_algo_order', { ...algo, tpTriggerPx: '1' }, ['tpOrdPx']],
    ['止盈只给了委托价', 'okx_place_algo_order', { ...algo, tpOrdPx: '-1' }, ['tpTriggerPx']],
    [
      '止损只给了触发价',
      'okx_place_algo_order',
      { ...algo, tpTriggerPx: '1', tpOrdPx: '-1', slTriggerPx: '1' },
      ['slOrdPx'],
    ],
    ['止损只给了委托价', 'okx_place_algo_order', { ...algo, slOrdPx: '-1' }, ['slTriggerPx']],
    ['单向止盈止损给了两边', 'okx_place_algo_order', { ...algo, ...both }, ['只执行止损', '没有下单', 'oco']],
  ])('%s：不发请求，回缺哪个', async (_what, name, args, missing) => {
    const { error } = await call(name, args);

    for (const key of missing) expect(error).toContain(key);
    expect(requests).toEqual([]);
  });

  it.each<[what: string, name: string, args: Record<string, unknown>]>([
    ['别的产品不用交易品种', 'okx_get_instruments', { instType: 'SWAP' }],
    ['别的产品不用交易品种', 'okx_get_open_interest', { instType: 'SWAP' }],
    ['按客户自定义订单 ID 查', 'okx_get_order_detail', { instId: 'BTC-USDT', clOrdId: 'c1' }],
    ['按订单 ID 撤', 'okx_cancel_order', { instId: 'BTC-USDT', ordId: '1' }],
    ['按客户自定义订单 ID 撤一批', 'okx_batch_cancel_orders', { orders: [{ instId: 'BTC-USDT', clOrdId: 'c1' }] }],
    ['只改数量', 'okx_amend_order', { instId: 'BTC-USDT', ordId: '1', newSz: '2' }],
    ['只改价格', 'okx_amend_order', { instId: 'BTC-USDT', clOrdId: 'c1', newPx: '2' }],
    ['市价单不用价格', 'okx_place_order', { ...order, ordType: 'market' }],
    ['给了价格的限价单', 'okx_place_order', limitOrder],
    ['给了价格的一批', 'okx_batch_place_orders', { orders: [limitOrder, { ...order, ordType: 'market' }] }],
    ['计划委托两个都给了', 'okx_place_algo_order', { ...algo, ordType: 'trigger', triggerPx: '1', orderPx: '-1' }],
    ['只止盈', 'okx_place_algo_order', { ...algo, tpTriggerPx: '1', tpOrdPx: '-1' }],
    ['只止损', 'okx_place_algo_order', { ...algo, slTriggerPx: '1', slOrdPx: '-1' }],
    ['双向止盈止损给了两边', 'okx_place_algo_order', { ...algo, ordType: 'oco', ...both }],
  ])('%s（%s）：照发', async (_what, name, args) => {
    expect(await call(name, args)).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it.each([
    'okx_get_max_size',
    'okx_get_max_avail_size',
  ])('%s：保证金币种 ccy 在参数表里，带进请求；没给时不带', async name => {
    const given = { instId: 'BTC-USDT', tdMode: 'isolated' };
    await call(name, { ...given, ccy: 'USDT' });
    await call(name, given);

    expect(requests.map(({ url }) => Object.fromEntries(url.searchParams))).toEqual([{ ...given, ccy: 'USDT' }, given]);
    expect(propertiesOf(name).ccy.description).toMatch(/逐仓杠杆.*合约模式.*全仓杠杆/);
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
  const trigger = {
    instId: 'BTC-USDT-SWAP',
    tdMode: 'cross',
    side: 'buy',
    sz: '1',
    ordType: 'trigger',
    triggerPx: '90000',
    orderPx: '-1',
  };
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
    ['现货与杠杆', { instId: 'BTC-USDT', ordType: 'conditional' }],
    ['期权', { instId: 'BTC-USD-250926-100000-C', ordType: 'conditional' }],
  ])('%s：没写时不带', async (_label, args) => {
    expect(await place(args)).toEqual({ ...stop, ...args });
  });

  it('计划委托：没写时不带', async () => {
    await call('okx_place_algo_order', trigger);
    expect(requests[0].body).toEqual(trigger);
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

  // OKX 要求两样一起是 true；单向持仓的合约上不写 reduceOnly 时自动带上，另几种要自己写
  it.each([
    ['双向持仓没写 reduceOnly', { instId: 'BTC-USDT-SWAP', ordType: 'conditional', posSide: 'long' }],
    ['杠杆没写 reduceOnly', { instId: 'BTC-USDT', ordType: 'oco' }],
    ['写明 reduceOnly 为 false', { instId: 'BTC-USDT-SWAP', ordType: 'conditional', reduceOnly: false }],
  ])('写了 cxlOnClosePos 而这张单不是只减仓的不发请求，说明要一起给：%s', async (_label, args) => {
    const reply = await call('okx_place_algo_order', { ...stop, ...args, cxlOnClosePos: true });
    expect(reply.error).toMatch(/cxlOnClosePos.*reduceOnly/);
    expect(requests).toEqual([]);
  });

  it('单向持仓的合约上只写 cxlOnClosePos：只减仓自动带上，照发', async () => {
    const args = { instId: 'BTC-USDT-SWAP', ordType: 'conditional', cxlOnClosePos: true };
    expect(await place(args)).toEqual({ ...stop, ...args, reduceOnly: true });
  });

  it.each(['reduceOnly', 'cxlOnClosePos'])('计划委托不收 %s：写了 true 就不下单，说明改用哪种', async key => {
    const reply = await call('okx_place_algo_order', { ...trigger, [key]: true });

    expect(reply.error).toMatch(/trigger.*没有下单.*conditional/);
    expect(requests).toEqual([]);
  });

  // OKX 计划委托附带的止盈止损放在 attachAlgoOrds 里，写在外层的附不上
  it.each([
    { tpTriggerPx: '95000' },
    { tpOrdPx: '-1' },
    { slTriggerPx: '85000' },
    { slOrdPx: '-1' },
  ])('计划委托带着止盈止损（%o）：不下单，说明成交之后另挂', async given => {
    const reply = await call('okx_place_algo_order', { ...trigger, ...given });

    expect(reply.error).toMatch(/trigger.*止盈止损.*没有下单.*成交.*conditional.*oco/);
    expect(requests).toEqual([]);
  });

  it('参数表写明计划委托不能附带止盈止损', () => {
    expect(propertiesOf('okx_place_algo_order').ordType.description).toMatch(/trigger.*不能附带止盈止损/);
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
