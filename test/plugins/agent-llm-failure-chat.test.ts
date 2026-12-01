import { afterEach, describe, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { pluginSource } from '../../packages/api-plugin-source/src/index.js';
import { App, definePlugin, lifecycle, type PluginDefinition, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import type { OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 一个 LLM 都解析不到时，agent 把「以下模型插件激活失败：…」发回会话（群聊也在内）。
// 这条只点名出错的实例、指向 /doctor，不带插件的 error 原文：模型发现失败的原因里有发现地址与
// connect ECONNREFUSED <地址>:<端口> 这类网络层原因，发进会话就把内网部署细节交给了群里所有人。
// 出错的插件没在跑，它会提供 llm 只有包清单认得出：经宿主的插件来源问，宿主不提供插件来源时认不出、给通用提示。
// 激活失败的插件从失败那一刻起就点名，回滚还没做完（deactivating）的也算。
// ════════════════════════════════════════════════════════════

/** 占位的内网地址（TEST-NET-1），只出现在插件的 error 原文里 */
const ADDRESS = '192.0.2.10:11434';
const REASON = `模型发现失败 http://${ADDRESS}/api/tags: fetch failed ← connect ECONNREFUSED ${ADDRESS}`;

/** 激活时按模型发现失败抛错的插件（可多实例）；它的包清单声明提供 llm，由宿主的插件来源答出 */
const brokenLLM = definePlugin({
  name: 'zz-broken-llm',
  reusable: true,
  apply() {
    throw new Error(REASON);
  },
});

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

async function use(app: App, module: PluginDefinition, config?: Record<string, unknown>): Promise<void> {
  await app.plugin(module, config);
  const state = app.plugins.getPlugin(module.name)?.state;
  if (state !== 'active') throw new Error(`插件 ${module.name} 未激活（state=${state}）`);
}

const INSTANCES = ['zz-broken-llm', 'zz-broken-llm:b', 'zz-broken-llm:c', 'zz-broken-llm:d'];

/** 宿主提供插件来源，答出这些插件的包清单声明提供 llm */
function provideSource(app: App, names: readonly string[]): void {
  app.bind({ provide }).provide.use(pluginSource, {
    rescan: async () => [],
    loaded: () => false,
    declaredProvides: name => (names.includes(name) ? [llm.name] : undefined),
  });
}

/**
 * 装上四个出错的模型插件实例与 agent，发一条消息，返回发回会话的提示。withSource 为真时宿主提供插件来源，
 * 答出 zz-broken-llm 的包清单声明提供 llm；为假时宿主不提供插件来源
 */
async function replyWithBrokenLLMs(withSource: boolean): Promise<string[]> {
  const app = new App({ logLevel: 'error' });
  apps.push(app);
  await registerHubs(app);
  if (withSource) provideSource(app, [brokenLLM.name]);
  for (const id of INSTANCES) await app.plugin(brokenLLM, {}, id);
  await pluginsSettled(app);
  for (const id of INSTANCES) {
    const entry = app.plugins.getPlugin(id);
    expect(entry?.state, `前置：${id} 没有转为 error`).toBe('error');
    expect(entry?.error, `前置：${id} 的 error 里没有原因`).toContain(ADDRESS);
  }
  return replyFromAgent(app);
}

/** 装上存档与 agent，发一条群消息，返回发回会话的提示 */
async function replyFromAgent(app: App): Promise<string[]> {
  await use(app, memoryInMemoryPlugin);
  await use(app, messageArchivePlugin, { debugLogs: false });
  await use(app, agentPlugin, { systemPrompt: 'test', memoryTokenBudget: 1024 });

  const host = app.bind({ events, agent });
  const sent: string[] = [];
  host.events.use.on('outbound:message', (msg: OutgoingMessage) => {
    sent.push(msg.content);
  });
  await host.agent.use.handleMessage({
    content: '你好',
    sessionId: 'test:group:llm-down',
    platform: 'test',
    userId: 'u1',
    sessionType: 'group',
  });
  return sent;
}

describe('LLM 全部激活失败：发回会话的提示只点名实例', () => {
  it('经包清单认出出错的模型插件：点名每个出错的实例并指向 /doctor，不带 error 原文', async () => {
    const sent = await replyWithBrokenLLMs(true);
    expect(sent, `应只发一条提示: ${JSON.stringify(sent)}`).toHaveLength(1);
    const text = sent[0] ?? '';
    expect(text, '聊天提示带出了 error 原文').not.toContain('模型发现失败');
    expect(text, '聊天提示带出了内网地址').not.toContain('192.0.2.10');
    expect(text, '聊天提示带出了网络层原因').not.toContain('ECONNREFUSED');
    expect(text, '出错的实例要全部点名').toContain(
      '以下模型插件激活失败：zz-broken-llm、zz-broken-llm:b、zz-broken-llm:c、zz-broken-llm:d。',
    );
    expect(text, '/doctor 是受限指令，提示要注明需要权限').toContain('可用 /doctor 查看原因（需要相应权限）');
  });

  it('宿主不提供插件来源：认不出出错的插件会提供 llm，回落到通用提示', async () => {
    const sent = await replyWithBrokenLLMs(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('请确认已安装并启用至少一个模型提供者插件');
    expect(sent[0]).not.toContain('zz-broken-llm');
  });

  it('激活失败、回滚还卡在清理上（deactivating）的模型插件：照样点名', async () => {
    const rollback = deferred();
    const slowBroken = definePlugin({
      name: 'zz-broken-llm-slow',
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => rollback.promise);
        throw new Error(REASON);
      },
    });
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    await registerHubs(app);
    provideSource(app, [slowBroken.name]);
    await app.plugin(slowBroken);
    try {
      const entry = app.plugins.getPlugin(slowBroken.name);
      expect(entry?.state, '前置：回滚卡在清理上').toBe('deactivating');
      expect(entry?.error, '前置：失败的那一刻 error 已有值').toContain(ADDRESS);
      const sent = await replyFromAgent(app);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('以下模型插件激活失败：zz-broken-llm-slow。');
    } finally {
      rollback.resolve();
    }
  });
});
