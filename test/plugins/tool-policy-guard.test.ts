import { App, type PluginDefinition } from '@aalis/core';
import { describe, expect, it } from 'vitest';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import subtask from '../../packages/plugin-subtask/src/index.js';
import browser from '../../packages/plugin-tool-browser/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';

// ════════════════════════════════════════════════════════════
// 工具能力策略守卫
//
// `resolveCapabilityPolicy` 的兜底是 public——**不声明 = 任何 level-0 用户可驱动**。
// 这个默认已经咬过多次（okx 实盘下单、/clear 清空会话），根因都是"注册时忘了声明"。
//
// 这里不做全量普查（那会把每个新增只读工具都拖进来），只钉住**已知会改变外部状态
// 或跨会话生效**的那批：它们一旦退回 public，就是可被不受信任调用方驱动的真实风险。
//
// 判定读的是**生效策略**（注册时已由 resolveCapabilityPolicy 展开 risk/visibility），
// 不是源码文本——防护机制是异构的（内联声明 / 注册期包装集），只有生效值可信。
// ════════════════════════════════════════════════════════════

interface RegisteredTool {
  name: string;
  visibility?: string;
  confirm?: string;
}

async function registeredTools(plugin: PluginDefinition): Promise<RegisteredTool[]> {
  const app = new App({ logLevel: 'error' });
  await registerHubs(app);
  // 工具注册表必需会话设置：替身，各会话没有自己的值
  await app.plugins.register(sessionValuesPlugin({}), {});
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(plugin, {});
  // 没激活时工具表为空，「只读工具保持 public」这类断言会空转变绿
  if (app.plugins.getPlugin(plugin.name)?.state !== 'active') throw new Error(`${plugin.name} 未激活`);
  const { tools } = app.bind({ tools: toolsService });
  const all: RegisteredTool[] = tools.use.getAll() ?? [];
  await app.stop();
  return all;
}

describe('高危工具不得退回 public', () => {
  it('subtask 的派发/销毁类工具须非 public（每个子任务是一条独立 LLM 链，可被用来放大 API 开销）', async () => {
    const all = await registeredTools(subtask);
    for (const name of ['create_subtask', 'send_to_subtask', 'delete_subtask']) {
      const t = all.find(x => x.name === name);
      expect(t, `${name} 未注册`).toBeDefined();
      expect(t?.visibility, `${name} 退回 public：level-0 用户可连续创建子任务消耗 API 预算`).not.toBe('public');
    }
  });

  it('subtask 的只读查询工具 2 级、不确认：低于 2 级的看不到别人派出的子任务', async () => {
    const all = await registeredTools(subtask);
    for (const name of ['check_subtask', 'wait_subtasks']) {
      const t = all.find(x => x.name === name);
      expect({ visibility: t?.visibility, confirm: t?.confirm }, name).toEqual({ visibility: 'restricted' });
    }
  });

  it('browser 的写类工具须非 public（页面池进程级共享，取页时不校验会话归属）', async () => {
    const all = await registeredTools(browser);
    for (const name of ['browser_navigate', 'browser_click', 'browser_type', 'browser_close_page']) {
      const t = all.find(x => x.name === name);
      expect(t, `${name} 未注册`).toBeDefined();
      expect(t?.visibility, `${name} 退回 public：可操作他人（含 owner）已登录的页面`).not.toBe('public');
    }
  });

  it('browser 的只读读取工具保持 public', async () => {
    const all = await registeredTools(browser);
    for (const name of ['browser_get_text', 'browser_get_links']) {
      expect(all.find(x => x.name === name)?.visibility ?? 'public').toBe('public');
    }
  });
});
