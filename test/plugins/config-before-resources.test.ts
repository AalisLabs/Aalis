import { afterEach, describe, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { cronEngine } from '../../packages/api-cron-engine/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, type PluginDefinition, provide } from '../../packages/core/src/index.js';
import commands from '../../packages/plugin-commands/src/index.js';
import { Registry as ContributionRegistry } from '../../packages/plugin-contributions/src/index.js';
import { Registry as HookRegistry } from '../../packages/plugin-hooks/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import office from '../../packages/plugin-office/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import todo from '../../packages/plugin-todo-list/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import flat from '../../packages/plugin-vectorstore-flat/src/index.js';
import lancedb from '../../packages/plugin-vectorstore-lancedb/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

const dbConnect = vi.hoisted(() =>
  vi.fn(async () => {
    throw new Error('unexpected LanceDB connect');
  }),
);
vi.mock('@lancedb/lancedb', () => ({ connect: dbConnect }));

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  dbConnect.mockClear();
});

async function activate(plugin: PluginDefinition, config: Record<string, unknown>) {
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  apps.push(app);
  const calls: string[] = [];
  const host = app.bind({ provide });
  host.provide.use(storage, {
    readFile: async (uri: string) => {
      calls.push(`read:${uri}`);
      throw new Error('fake storage is empty');
    },
    resolveLocalPath: async (uri: string) => {
      calls.push(`resolve:${uri}`);
      return '/tmp/fake-db';
    },
  } as never);
  host.provide.use(tools, {
    registerGroup: () => {
      calls.push('registerGroup');
      return () => {};
    },
    register: () => {
      calls.push('registerTool');
      return () => {};
    },
  } as never);
  host.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} } as never);
  host.provide.use(hooks, new HookRegistry());
  host.provide.use(contributions, new ContributionRegistry());
  // todo-list 的必需依赖
  await app.plugins.register(memoryInMemoryPlugin);
  // office 的必需依赖（触及只要在场：用例不调工具）
  await registerNetwork(app);
  host.provide.use(reach, {} as never);
  // subagent 的必需依赖（工作流的触发器经它订阅；用例不调）
  host.provide.use(cronEngine, {} as never);
  await app.plugins.register(plugin, config);
  await pluginsSettled(app);
  return { entry: app.plugins.getPlugin(plugin.name), calls };
}

describe('配置解析先于资源访问与工具注册', () => {
  it.each([
    { plugin: commands, config: { commandPrefix: [] }, field: 'commandPrefix' },
    { plugin: subagent, config: { enabled: 'false' }, field: 'enabled' },
    { plugin: todo, config: { enabled: 'false' }, field: 'enabled' },
    { plugin: flat, config: { path: [] }, field: 'path' },
    { plugin: lancedb, config: { path: [] }, field: 'path' },
  ])('$plugin.name：显式无效 $field 拒绝激活', async ({ plugin, config, field }) => {
    const { entry, calls } = await activate(plugin, config);
    expect(entry?.state).toBe('error');
    expect(summarizeError(entry?.failure)).toContain(field);
    expect(calls).toEqual([]);
    expect(dbConnect).not.toHaveBeenCalled();
  });

  it('Office 各格式都关掉：只登记分组', async () => {
    const { entry, calls } = await activate(office, {
      docx: { enabled: false },
      xlsx: { enabled: false },
      pptx: { enabled: false },
      pdf: { enabled: false },
    });
    expect(entry?.state).toBe('active');
    expect(calls).toEqual(['registerGroup']);
  });

  it('Flat 旧相对路径仍归一到相同 storage URI', async () => {
    const { entry, calls } = await activate(flat, { path: 'data/vectorstore' });
    expect(entry?.state).toBe('active');
    expect(calls).toContain('read:data:/vectorstore/vectors.json');
    expect(dbConnect).not.toHaveBeenCalled();
  });

  it.each([
    { plugin: lancedb, config: { tableName: '' }, field: 'tableName' },
    { plugin: office, config: { docx: { enabled: 'false' } }, field: 'docx.enabled' },
    ...['groupManagement', 'groupInfo', 'account', 'interaction', 'sessionHistory'].map(group => ({
      plugin: toolOnebot,
      config: { [group]: { enabled: 'false' } },
      field: `${group}.enabled`,
    })),
  ])('$plugin.name：后置语义与分组开关拒绝无效值', async ({ plugin, config, field }) => {
    const { entry, calls } = await activate(plugin, config);
    expect(entry?.state).toBe('error');
    expect(summarizeError(entry?.failure)).toContain(field);
    expect(calls).toEqual([]);
    expect(dbConnect).not.toHaveBeenCalled();
  });
});
