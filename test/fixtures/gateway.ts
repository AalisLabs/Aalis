import { events } from '../../packages/api-events/src/index.js';
import { type GatewayService, gateway } from '../../packages/api-gateway/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';

/** 什么都不收、不派发的网关替身：用例只要网关在（装指令、敲一条 /clear），清理照跑 */
export const idleGateway: GatewayService = {
  ingressMessage: async () => {},
  dispatchOutbound: async () => {},
  clearing: async (_sessionId, clear) => void (await clear()),
  abort: () => false,
  placed: async () => {},
};

/**
 * 在根上登记网关的替身：终端与 QQ 适配器把网关声明成必需，会话服务、工具注册表的结束通知在网关不在时不发。交出的入站照样经
 * inbound:message 发出，用例在事件上看，替身不收；出站的派发直接发 outbound:message（网关的默认动作，不跑 outbound:dispatch
 * 钩子链），与 agent 在网关不在时的做法一样；没有收着的，补旧消息的不用等，叫停的也没有什么可放掉。交回撤回这个替身的函数
 */
export function provideGateway(app: App): () => void {
  const host = app.bind({ provide, events });
  const stub: Pick<GatewayService, 'dispatchOutbound' | 'abort' | 'placed'> = {
    dispatchOutbound: message => host.events.use.emit('outbound:message', message),
    abort: () => false,
    placed: async () => {},
  };
  return host.provide.use(gateway, stub as never);
}
