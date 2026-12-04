// 这几个插件把一项依赖声明成必需：那项服务不在时照样跑会给出错的结果（见各条用例名），所以服务不在的那段时间插件跟着停下，
// 服务回来再起
import { afterEach, describe, expect, it } from 'vitest';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, definePlugin, type PluginDefinition, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import fileReaderPlugin from '../../packages/plugin-file-reader/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import imageSenderPlugin from '../../packages/plugin-image-sender/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import memoryVectorPlugin from '../../packages/plugin-memory-vector/src/index.js';
import schedulerPlugin from '../../packages/plugin-scheduler/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import todoListPlugin from '../../packages/plugin-todo-list/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import userRelationPlugin from '../../packages/plugin-user-relation/src/index.js';
import { provideAgent } from '../fixtures/agent.js';
import { registerHubs } from '../fixtures/hubs.js';
import { provideMemoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 只提供会话管理（空的会话表）与会话附件的插件：两者由同一个插件提供 */
const sessionTable = definePlugin({
  name: '@test/session-table',
  uses: { provide, storage },
  apply: ({ provide, storage }) => {
    provide.use(sessionManager, sessionTableManager([]));
    provide.use(sessionAttachments, sessionAttachmentsOver(storage.use));
  },
});

/** 只提供会话设置的插件：用例不读值 */
const settings = sessionValuesPlugin({});

/** 向量记忆另要的 embedding 与向量库：只登记，用例不检索（向量库只答启动日志要的条数） */
const vectorDeps = definePlugin({
  name: '@test/vector-deps',
  uses: { provide },
  apply: ({ provide }) => {
    provide.use(embedding, {} as never);
    provide.use(vectorstore, { size: async () => 0 } as never);
  },
});

/** 看图另要的进程服务：只登记，用例不转码 */
const processDep = definePlugin({
  name: '@test/process',
  uses: { provide },
  apply: ({ provide }) => {
    provide.use(processService, {} as never);
  },
});

/** 只提供 agent 的插件：定时任务不调它 */
const agentStub = definePlugin({
  name: '@test/agent',
  uses: { provide },
  apply: ({ provide }) => {
    provideAgent(provide.use);
  },
});

/** 第三项是被卸掉的那项依赖的提供者，第四项是被测插件另外要的、与这项依赖无关的服务的提供者 */
const cases: Array<[string, PluginDefinition, PluginDefinition, PluginDefinition[]?]> = [
  ['读文件：会话管理不在时判不出受众，别人上传的文件会整份内联', fileReaderPlugin, sessionTable],
  ['发图：会话管理不在时认不出别的会话，目录名与本会话相同的别的会话的媒体会被放行', imageSenderPlugin, sessionTable],
  [
    '看图：会话管理不在时认不出别的会话，目录名与本会话相同的别的会话的媒体会被放行',
    mediaPlugin,
    sessionTable,
    [processDep],
  ],
  ['技能：会话设置不在时只取插件配置里的值，会话里收窄掉的技能照样能用', skillsPlugin, settings],
  ['待办清单：记忆不在时清单存不住，照样回成功', todoListPlugin, memoryInMemoryPlugin],
  [
    '向量记忆：会话设置不在时按全局的范围检索，某个会话设的只检索本会话被绕过',
    memoryVectorPlugin,
    settings,
    [vectorDeps],
  ],
  [
    '用户关系：会话设置不在时按全局的范围召回，某个会话设的只召回本会话被绕过',
    userRelationPlugin,
    settings,
    [memoryInMemoryPlugin],
  ],
  ['工具：会话设置不在时按全局的工具分组，比某个会话设的宽', toolsPlugin, settings],
  [
    '定时任务：网关不在时到点的消息没人收、直接丢掉，任务照样记成执行过',
    schedulerPlugin,
    gatewayPlugin,
    [cronEnginePlugin, toolsPlugin, settings, agentStub],
  ],
  [
    '定时任务：agent 不在时到点的消息只换来网关回的一句服务不可用，任务照样记成执行过',
    schedulerPlugin,
    agentStub,
    [cronEnginePlugin, toolsPlugin, settings, gatewayPlugin],
  ],
  [
    'QQ 适配器：网关不在时群里的话没人收，聊天记录里也没有',
    onebotPlugin,
    gatewayPlugin,
    [processDep, memoryInMemoryPlugin, sessionTable],
  ],
  [
    'QQ 适配器：会话管理不在时收到的消息没有会话可落，回复也认不出该发到哪个群',
    onebotPlugin,
    sessionTable,
    [processDep, memoryInMemoryPlugin, gatewayPlugin],
  ],
];

describe('依赖的服务不在时插件跟着停下', () => {
  it.each(cases)('%s：提供者卸掉之后插件停在 pending，提供者回来再起', async (_, plugin, source, extras = []) => {
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    await registerHubs(app);
    provideMemoryStorage(app);
    await registerNetwork(app);
    const state = () => app.plugins.getPlugin(plugin.name)?.state;
    for (const extra of extras) await app.plugin(extra);
    await app.plugin(source);
    await app.plugin(plugin);
    await pluginsSettled(app);
    expect(state()).toBe('active');
    await app.plugins.unload(source.name);
    await pluginsSettled(app);
    expect(state(), '服务不在时不照样跑').toBe('pending');
    await app.plugin(source);
    await pluginsSettled(app);
    expect(state()).toBe('active');
  });
});
