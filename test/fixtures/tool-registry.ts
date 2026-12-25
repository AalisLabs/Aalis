import type { ToolSelection } from '../../packages/api-tools/src/index.js';
import type { Notice, NoticeHandle } from '../../packages/api-webui/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { BackgroundTasks, DEFAULT_LIMITS } from '../../packages/plugin-tools/src/background.js';
import { ToolRegistry } from '../../packages/plugin-tools/src/tools.js';

/** 记忆服务不在 */
export const NO_MEMORY = { present: false, use: undefined as never };

/**
 * 插件之外直接构造的工具注册表：后台任务登记不发事件、只记在内存，上限取默认；各会话选的工具按 selectionOf，缺省分组都没开、没有开关；
 * 会话的场所键按 placeOf，缺省都不在项目工作区里；「需要处理」交给 notify，缺省不记；没有权限服务，生效声明就是插件的声明
 */
export function makeToolRegistry(
  logger: Logger,
  selectionOf: (sessionId: string, platform?: string) => ToolSelection = () => ({ groups: [], switches: {} }),
  {
    placeOf = () => undefined,
    notify = () => ({ clear() {} }),
  }: {
    placeOf?: (sessionId: string) => string | undefined;
    notify?: (notice: Notice) => NoticeHandle;
  } = {},
): ToolRegistry {
  const tasks = new BackgroundTasks({
    logger,
    events: { emit: async () => {} },
    limits: () => DEFAULT_LIMITS,
    signal: new AbortController().signal,
    gateway: { present: true },
    memory: NO_MEMORY,
  });
  return new ToolRegistry(
    logger,
    tasks,
    selectionOf,
    notify,
    placeOf,
    () => {},
    () => (_capability, declared) => declared,
  );
}
