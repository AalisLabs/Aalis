import { reach } from '../../packages/api-reach/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { provideHostPaths } from './host-paths.js';
import type { PageHost } from './page-host.js';
import { passingReach } from './reach.js';
import { sessionValuesPlugin } from './session-settings.js';

export async function registerWorkflowDependencies(app: App, pages: PageHost, base: string): Promise<void> {
  app.bind({ provide }).provide.use(webuiServer, pages.service);
  provideHostPaths(app, base);
  await app.plugins.register(storageLocalPlugin);
  // tools 的必需依赖：会话设置的替身，各会话没有自己的值
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(cronEnginePlugin, {});
}

export async function registerWorkflow(app: App, pages: PageHost, base: string): Promise<void> {
  await registerWorkflowDependencies(app, pages, base);
  // 写与删工作流定义要交判定：放行一切、照常经执行守卫的替身
  app.bind({ provide }).provide.use(reach, passingReach);
  await app.plugins.register(subagentPlugin, {});
}
