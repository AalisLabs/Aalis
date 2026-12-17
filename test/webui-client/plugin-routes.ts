import { hostConfig } from '../../packages/api-host-config/src/index.js';
import type { PluginListResponse } from '../../packages/api-webui/src/index.js';
import { type App, pluginsService, services } from '../../packages/core/src/index.js';
import { registerPluginRoutes } from '../../packages/plugin-webui-server/src/routes/plugins.js';
import { ref } from '../fixtures/service-ref.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { silentLogger } from '../helpers/silent-logger.js';

export function pluginRoutes(app: App): {
  invoke: ReturnType<typeof captureRoutes>['invoke'];
  list(): Promise<PluginListResponse>;
} {
  const bound = app.bind({ plugins: pluginsService, hostConfig, services });
  const { expressApp, invoke } = captureRoutes();
  registerPluginRoutes(expressApp, {
    restart: { use: { restart() {} } },
    source: ref(),
    plugins: bound.plugins,
    hostConfig: bound.hostConfig,
    tools: ref(),
    commands: ref(),
    services: bound.services.use,
    self: 'zz-webui',
    versions: () => () => undefined,
    logger: silentLogger(),
  });
  const list = async () => JSON.parse(JSON.stringify((await invoke('GET /api/plugins')).body));
  return { invoke, list };
}
