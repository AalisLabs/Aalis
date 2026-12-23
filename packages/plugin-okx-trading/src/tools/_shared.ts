import type { BoundTools } from '@aalis/api-tools';
import type { OkxClient } from '../client.js';

/**
 * 本插件的工具：处理函数收到的客户端绑着这次调用的中止信号（index.ts 的 reg 在每次调用时绑上），各工具不经手调用上下文，
 * 请求不会漏接信号
 */
export type OkxTool = Omit<Parameters<BoundTools['register']>[0], 'handler'> & {
  handler: (args: Record<string, unknown>, client: OkxClient) => Promise<string>;
};

export type RegFn = (tool: OkxTool) => void;

/** 下单数量 sz 的说明：单笔、批量、策略委托按同一套单位 */
export const SZ_DESCRIPTION =
  '数量：合约与期权按张；现货限价单按交易货币，现货市价单买入默认按计价货币、卖出默认按交易货币';

/** 分页 limit 参数的 default 与硬上限（OKX API 单页一般 100，个别 300）。 */
export interface PageLimitCfg {
  defaultLimit: number;
  maxLimit: number;
}

/** 从 args.limit 中读取并按 cfg cap。未传或非法值时走 default。 */
export function pickLimit(args: { limit?: unknown }, cfg: PageLimitCfg): number {
  const raw = Number(args.limit);
  const v = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : cfg.defaultLimit;
  return Math.max(1, Math.min(cfg.maxLimit, v));
}

/** 安全截断工具结果，避免长数据占满上下文 */
export function truncate(data: unknown, maxItems = 20): unknown {
  if (Array.isArray(data) && data.length > maxItems) {
    return [...data.slice(0, maxItems), `...（共 ${data.length} 条，已截断）`];
  }
  return data;
}

/** 看参数就定得了的条件必填：没给全时抛出缺哪个，在处理函数的 try 里、发请求之前调。要看账户设置才知道的（如双向持仓的 posSide）由接口报 */
export function need(given: unknown, text: string): void {
  if (!given) throw new Error(`${text}，这次没有发请求`);
}

export function errJson(e: unknown): string {
  return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
}
