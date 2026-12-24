import { embedding } from '../../packages/api-embedding/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { platform } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, type Logger, type PluginDefinition, provide } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import type { ToolRegistry } from '../../packages/plugin-tools/src/tools.js';
import { provideAgent } from './agent.js';
import { provideGateway } from './gateway.js';
import { registerHubs } from './hubs.js';
import { memoryStorage } from './memory-files.js';
import { registerNetwork } from './network.js';
import { type PageHost, pageHost } from './page-host.js';
import { sessionAttachmentsOver } from './session-attachments.js';
import { sessionValuesPlugin } from './session-settings.js';
import { sessionTableManager } from './session-table.js';
import { makeToolRegistry } from './tool-registry.js';

// ════════════════════════════════════════════════════════════
// 逐个启动工具插件，看它登记了什么：每个插件单独一个 App，存储是内存替身（会话附件服务接在它上面），进程服务、触及（只收只读根的登记）、会话管理（空会话表）、
// 会话设置（不带值）、网关与 agent 是空替身（只为让要它们的插件激活），WebUI 是测试台，另有真的 cron-engine（定时与工作流要它）与网络服务（默认配置）。
// 要别的服务的插件由 Around 在激活之前或之后另做。
// ════════════════════════════════════════════════════════════

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

/** 插件激活之前（before）或之后（after）要宿主另做的 */
export interface Around {
  before?: (app: App) => Promise<void>;
  after?: (app: App) => Promise<void>;
}

/** 激活之后登记一个 OneBot 平台的替身，等 tool-onebot 跟上（它只在出现 OneBot 平台时登记） */
export const onebotOnline: Around = {
  async after(app) {
    app.bind({ provide }).provide.use(platform, {
      adapterName: 'onebot',
      platform: 'onebot',
      getConnections: () => [],
      sendMessage: async () => {},
    });
    await new Promise(resolve => setTimeout(resolve, 0));
  },
};

/** 记忆用内存实现，对话模型是替身 */
export const memoryAndModel: Around = {
  async before(app) {
    app
      .bind({ provide })
      .provide.use(llm, { id: 'zz-model', capabilities: ['chat'], chat: async () => ({ content: '' }) } as never);
    await app.plugins.register(memoryInMemory);
  },
};

/** 向量记忆要的嵌入与向量存储：只为让它激活的替身 */
export const vectorBackends: Around = {
  async before(app) {
    await memoryAndModel.before?.(app);
    const host = app.bind({ provide }).provide;
    host.use(embedding, { embed: async () => [1, 0] });
    host.use(vectorstore, {
      add: async () => {},
      search: async () => [],
      list: async () => [],
      size: async () => 0,
      clear: async () => {},
      deleteByFilter: async () => 0,
      save: async () => {},
    });
  },
};

/** 建得出、给得出本机路径的内容目录（用户技能与用户工具的全局目录）：本机路径在不存在的 /zz 下 */
export const withLocalContent: Around = {
  async before(app) {
    const store = Object.assign(memoryStorage(new Map()), {
      mkdir: async (uri: string) => uri,
      resolveLocalPath: async (uri: string) => `/zz/${uri.replace(':/', '/')}`,
    });
    app.bind({ provide }).provide.use(storage, store, { priority: 1 });
  },
};

/** 技能注册表（用户技能要它），与建得出、给得出本机路径的内容目录 */
export const withSkills: Around = {
  async before(app) {
    await withLocalContent.before?.(app);
    await app.plugins.register(skillsPlugin, {});
  },
};

/** 一组逐个启动的工具插件；每例之后 dispose */
export function toolPlugins() {
  const apps: App[] = [];
  const hosts: PageHost[] = [];
  return {
    /**
     * 只启动这一个插件，交出它所在的工具表（其中也有工具表自带的后台任务工具）；`registered` 是插件登记进来的声明原样
     * （没写时为空的 policy 从这里看）
     */
    async boot(definition: PluginDefinition, config: Record<string, unknown> = {}, around: Around = {}) {
      const app = new App({ logger: silent });
      apps.push(app);
      await registerHubs(app);
      const registry: ToolRegistry = makeToolRegistry(silent);
      const registered: Array<Omit<RegisteredTool, 'pluginName'>> = [];
      const register = registry.register.bind(registry);
      registry.register = (tool, contextId, seat) => {
        registered.push(tool);
        return register(tool, contextId, seat);
      };
      const host = app.bind({ provide });
      host.provide.use(tools, registry);
      const store = memoryStorage(new Map());
      host.provide.use(storage, store);
      host.provide.use(sessionAttachments, sessionAttachmentsOver(store));
      host.provide.use(processService, {} as never);
      host.provide.use(reach, { shareReadRoot: () => () => {} } as never);
      const pages = pageHost();
      hosts.push(pages);
      host.provide.use(webuiServer, pages.service);
      host.provide.use(sessionManager, sessionTableManager([]));
      provideGateway(app);
      provideAgent(host.provide.use);
      await app.plugins.register(sessionValuesPlugin({}));
      await app.plugins.register(cronEnginePlugin, {});
      await registerNetwork(app);
      await around.before?.(app);
      await app.plugins.register(definition, config);
      const state = app.plugins.getPlugin(definition.name)?.state;
      if (state !== 'active') throw new Error(`${definition.name} 没激活（state=${state}）`);
      await around.after?.(app);
      return Object.assign(registry, { registered });
    },
    async dispose() {
      for (const app of apps.splice(0)) await app.stop();
      for (const host of hosts.splice(0)) host.dispose();
    },
  };
}
