import { errJson, need, type PageLimitCfg, pickLimit, type RegFn, SZ_DESCRIPTION, truncate } from './_shared.js';

/** 永续与交割合约的产品 ID 以 SWAP 或六位到期日结尾，如 BTC-USDT-SWAP、BTC-USD-250926；期权以 C 或 P 结尾，现货与杠杆只有交易对 */
const CONTRACT_ID = /-(SWAP|\d{6})$/;

/**
 * 没写 reduceOnly 时带不带「只减仓」：单向持仓的永续与交割合约上的止盈止损带。OKX 的默认是 false，仓位先平掉了的止损单触发时
 * 照原数量下单，反向开出一个新仓。双向持仓（posSide 写 long 或 short）的平仓单反不了向，不用带；计划委托本来就用来开仓
 */
function reducesByDefault({ instId, ordType, posSide }: Record<string, unknown>): boolean {
  return (
    CONTRACT_ID.test(String(instId)) &&
    (ordType === 'conditional' || ordType === 'oco') &&
    posSide !== 'long' &&
    posSide !== 'short'
  );
}

export function registerAlgoTools(reg: RegFn, modeLabel: string, pageLimit: PageLimitCfg): void {
  reg({
    definition: {
      type: 'function',
      function: {
        name: 'okx_place_algo_order',
        description: `策略委托下单 (${modeLabel})。支持只止盈或只止损(conditional)、止盈与止损一起挂(oco)、计划委托(trigger)`,
        parameters: {
          type: 'object',
          properties: {
            instId: { type: 'string', description: '产品 ID' },
            tdMode: { type: 'string', description: '交易模式：cash / cross / isolated' },
            side: { type: 'string', description: '方向：buy / sell' },
            ordType: {
              type: 'string',
              description:
                '策略类型：conditional（只止盈或只止损）/ oco（止盈与止损一起挂，一边触发另一边撤掉）/ trigger（到 triggerPx 时按 orderPx 下单，不能附带止盈止损，成交之后另挂）',
            },
            sz: { type: 'string', description: SZ_DESCRIPTION },
            posSide: { type: 'string', description: '持仓方向' },
            tpTriggerPx: { type: 'string', description: '止盈触发价，与 tpOrdPx 一起给' },
            tpOrdPx: { type: 'string', description: '止盈委托价（-1 表示市价）' },
            slTriggerPx: { type: 'string', description: '止损触发价，与 slOrdPx 一起给' },
            slOrdPx: { type: 'string', description: '止损委托价（-1 表示市价）' },
            triggerPx: { type: 'string', description: '计划委托触发价，ordType 为 trigger 时必填' },
            orderPx: { type: 'string', description: '计划委托委托价（-1 表示市价），ordType 为 trigger 时必填' },
            reduceOnly: {
              type: 'boolean',
              description:
                '只减仓：触发时只减少已有的仓位，不会反向开出新仓。单向持仓的永续与交割合约上 conditional 与 oco 不写时按 true，拿它们开仓要写 false；别的情形不写时是 false。数量超过触发时剩下的仓位，OKX 可能整单拒绝：减过仓的，撤掉按剩下的数量重挂。只适用于合约模式与跨币种保证金模式的账户，别的账户因它被拒时写 false。trigger 不收',
            },
            cxlOnClosePos: {
              type: 'boolean',
              description:
                '仓位全部平掉时 OKX 自动撤掉这张止盈止损单，免得留到下一个仓位上触发；写 true 时 reduceOnly 也要是 true，默认 false。适用的账户同上。trigger 不收',
            },
          },
          required: ['instId', 'tdMode', 'side', 'ordType', 'sz'],
          additionalProperties: false,
        },
      },
    },
    handler: async (args, client) => {
      if (args.ordType === 'trigger' && (args.reduceOnly || args.cxlOnClosePos)) {
        return errJson(
          '计划委托(trigger)不收 reduceOnly 与 cxlOnClosePos，触发后仓位不在时会开出新仓，这次没有下单；给仓位挂止盈止损用 conditional 或 oco',
        );
      }
      const reduceOnly = (args.reduceOnly as boolean | undefined) ?? (reducesByDefault(args) || undefined);
      try {
        if (args.ordType === 'trigger') {
          need(args.triggerPx && args.orderPx, 'ordType 为 trigger 时必须给 triggerPx 与 orderPx');
          // OKX 计划委托附带的止盈止损要放在 attachAlgoOrds 里，写在外层的附不上：照发的话开出的仓位没有止损
          need(
            !(args.tpTriggerPx || args.tpOrdPx || args.slTriggerPx || args.slOrdPx),
            '计划委托(trigger)不能附带止盈止损，这次没有下单；先不带止盈止损下这张单，成交之后再用 conditional 或 oco 给仓位挂',
          );
        } else if (args.ordType === 'conditional' || args.ordType === 'oco') {
          need(!args.tpTriggerPx === !args.tpOrdPx, 'tpTriggerPx 与 tpOrdPx 必须一起给');
          need(!args.slTriggerPx === !args.slOrdPx, 'slTriggerPx 与 slOrdPx 必须一起给');
          need(
            args.tpTriggerPx || args.slTriggerPx,
            `ordType 为 ${args.ordType} 时必须给止盈（tpTriggerPx 与 tpOrdPx）或止损（slTriggerPx 与 slOrdPx）`,
          );
          need(
            args.ordType === 'oco' || !args.tpTriggerPx || !args.slTriggerPx,
            'ordType 为 conditional 时止盈与止损只能给一边：两边都给时 OKX 只执行止损、忽略止盈。这次没有下单，两边都要就用 oco',
          );
          need(!args.cxlOnClosePos || reduceOnly, 'cxlOnClosePos 为 true 时 reduceOnly 也要是 true');
        }
        const r = await client.placeAlgoOrder({
          instId: args.instId as string,
          tdMode: args.tdMode as 'cash' | 'cross' | 'isolated',
          side: args.side as 'buy' | 'sell',
          ordType: args.ordType as 'conditional' | 'oco' | 'trigger',
          sz: args.sz as string,
          posSide: args.posSide as 'long' | 'short' | 'net' | undefined,
          tpTriggerPx: args.tpTriggerPx as string | undefined,
          tpOrdPx: args.tpOrdPx as string | undefined,
          slTriggerPx: args.slTriggerPx as string | undefined,
          slOrdPx: args.slOrdPx as string | undefined,
          triggerPx: args.triggerPx as string | undefined,
          orderPx: args.orderPx as string | undefined,
          reduceOnly,
          cxlOnClosePos: args.cxlOnClosePos as boolean | undefined,
        });
        return JSON.stringify(r.data);
      } catch (e) {
        return errJson(e);
      }
    },
  });

  reg({
    definition: {
      type: 'function',
      function: {
        name: 'okx_cancel_algo_order',
        description: '撤销策略委托订单',
        parameters: {
          type: 'object',
          properties: {
            algoId: { type: 'string', description: '策略订单 ID' },
            instId: { type: 'string', description: '产品 ID' },
          },
          required: ['algoId', 'instId'],
          additionalProperties: false,
        },
      },
    },
    handler: async (args, client) => {
      try {
        const r = await client.cancelAlgoOrder([{ algoId: args.algoId as string, instId: args.instId as string }]);
        return JSON.stringify(r.data);
      } catch (e) {
        return errJson(e);
      }
    },
  });

  reg({
    definition: {
      type: 'function',
      function: {
        name: 'okx_get_pending_algo_orders',
        description: '查询未完成的策略委托',
        parameters: {
          type: 'object',
          properties: {
            ordType: { type: 'string', description: '策略类型：conditional / oco / trigger' },
            instType: { type: 'string', description: '产品类型：SPOT / MARGIN / SWAP / FUTURES' },
            instId: { type: 'string', description: '产品 ID' },
          },
          required: ['ordType'],
          additionalProperties: false,
        },
      },
    },
    handler: async (args, client) => {
      try {
        const r = await client.getPendingAlgoOrders(
          args.ordType as string,
          args.instType as string | undefined,
          args.instId as string | undefined,
        );
        return JSON.stringify(truncate(r.data));
      } catch (e) {
        return errJson(e);
      }
    },
  });

  reg({
    definition: {
      type: 'function',
      function: {
        name: 'okx_get_algo_order_history',
        description: '查询策略委托历史订单（已触发/已撤销/委托失败的止盈止损和计划委托）。state 与 algoId 必须给一个',
        parameters: {
          type: 'object',
          properties: {
            ordType: { type: 'string', description: '订单类型：conditional / oco / trigger' },
            state: {
              type: 'string',
              description: '状态：effective(已触发生效) / canceled(已撤销) / order_failed(委托失败)',
            },
            algoId: { type: 'string', description: '策略订单 ID' },
            instType: { type: 'string', description: '产品类型：SPOT / MARGIN / SWAP / FUTURES' },
            instId: { type: 'string', description: '产品 ID' },
            limit: {
              type: 'number',
              description: `条数，默认 ${pageLimit.defaultLimit}，最多 ${pageLimit.maxLimit}`,
            },
          },
          required: ['ordType'],
          additionalProperties: false,
        },
      },
    },
    handler: async (args, client) => {
      try {
        need(args.state || args.algoId, 'state（effective / canceled / order_failed）与 algoId 必须给一个');
        const limit = pickLimit(args, pageLimit);
        const r = await client.getAlgoOrderHistory(
          args.ordType as string,
          args.state as string | undefined,
          args.algoId as string | undefined,
          args.instType as string | undefined,
          args.instId as string | undefined,
          limit,
        );
        return JSON.stringify(truncate(r.data, limit));
      } catch (e) {
        return errJson(e);
      }
    },
  });
}
