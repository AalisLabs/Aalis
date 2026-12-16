import { agent } from '../../packages/api-agent/src/index.js';
import type { CronEngine } from '../../packages/api-cron-engine/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { type App, type Provide, provide } from '../../packages/core/src/index.js';
import { provideAgent } from './agent.js';
import { provideGateway } from './gateway.js';
import { sessionValuesPlugin } from './session-settings.js';

/**
 * 工具注册表与定时任务的必需依赖：会话设置的替身（各会话没有自己的值）；网关与 agent 的替身（到点的消息经 inbound:message
 * 发出，不调它们）。agent 为假时不给 agent，由用例自己提供
 */
export async function provideSchedulerDeps(app: App, { agent: withAgent = true } = {}): Promise<void> {
  provideGateway(app);
  if (withAgent) provideAgent(app.bind({ provide }).provide.use);
  await app.plugins.register(sessionValuesPlugin({}));
}

export function provideSchedulerAgent(provide: Provide) {
  provide(agent, {
    arrive: async () => {},
    clearing: (_ids: unknown, clear: () => Promise<unknown>) => clear(),
  } as never);
}

export function provideSchedulerTools(provide: Provide) {
  const handlers = new Map<string, RegisteredTool['handler']>();
  provide(tools, {
    register(tool: Omit<RegisteredTool, 'pluginName'>) {
      handlers.set(tool.definition.function.name, tool.handler);
      return () => void handlers.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
  } as never);
  return handlers;
}

export const cronEngineStub: CronEngine = {
  subscribe: () => () => {},
  validate: normalized => ({ ok: true, kind: 'cron', normalized }),
  nextFireTime: () => null,
};
