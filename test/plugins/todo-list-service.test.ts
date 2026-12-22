import { afterEach, describe, expect, it } from 'vitest';
import type {} from '../../packages/api-checkpoint/src/index.js'; // checkpoint:state 的键类型
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type TodoItem, todoList } from '../../packages/api-todo-list/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import todoListPlugin from '../../packages/plugin-todo-list/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 待办服务（api-todo-list）：会话客户端经它读当前计划、清空计划。读到的就是工具写下的那份；
// 清空后发一次空清单的 todo:updated。工具关掉（enabled: false）时服务照常提供：读得到之前留下的计划，也能清空；会话清理
// （memory:clear，删除会话也经它）照常删掉它。
// ════════════════════════════════════════════════════════════

type ToolHandler = (args: Record<string, unknown>, ctx: unknown) => Promise<string>;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function boot(enabled: boolean) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemory, {});
  const host = app.bind({ provide, events, todoList });
  const handlers = new Map<string, ToolHandler>();
  host.provide.use(tools, {
    register(tool: { definition: { function: { name: string } }; handler: ToolHandler }) {
      handlers.set(tool.definition.function.name, tool.handler);
      return () => void handlers.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
  } as never);
  await app.plugins.register(todoListPlugin, { enabled });
  const updates: Array<[string, TodoItem[]]> = [];
  host.events.use.on('todo:updated', (sessionId, items) => void updates.push([sessionId, items]));
  return { app, service: host.todoList.use, handlers, updates };
}

describe('待办服务', () => {
  it('get 读到工具写下的计划；clear 清空并发空清单的 todo:updated', async () => {
    const { service, handlers, updates } = await boot(true);
    const items: TodoItem[] = [{ id: 1, title: '写用例', status: 'in-progress' }];
    await handlers.get('manage_todo_list')?.({ todoList: items }, { sessionId: 's-1' });
    expect(await service.get('s-1')).toEqual(items);
    expect(await service.get('s-2')).toEqual([]);

    await service.clear('s-1');
    expect(await service.get('s-1')).toEqual([]);
    expect(updates.at(-1)).toEqual(['s-1', []]);
  });

  it('作为会话状态交给检查点：写回读出过的清单、写回没有（那一轮还没装本插件），都发 todo:updated', async () => {
    const { app, service, handlers, updates } = await boot(true);
    const [{ spec }] = app.bind({ contributions }).contributions.use.collect('checkpoint:state');
    const items: TodoItem[] = [{ id: 1, title: '写用例', status: 'in-progress' }];
    await handlers.get('manage_todo_list')?.({ todoList: items }, { sessionId: 's-1' });
    const before = await spec.read('s-1');
    await service.clear('s-1');

    await spec.write('s-1', before);
    expect([await service.get('s-1'), updates.at(-1)]).toEqual([items, ['s-1', items]]);
    await spec.write('s-1', undefined);
    expect([await service.get('s-1'), updates.at(-1)]).toEqual([[], ['s-1', []]]);
  });

  it('工具关掉时服务照常提供，工具不登记', async () => {
    const { service, handlers } = await boot(false);
    expect(handlers.size).toBe(0);
    expect(await service.get('s-1')).toEqual([]);
    await service.clear('s-1');
  });

  it('工具关掉时会话清理照常删掉之前留下的计划：清这个会话只删它的，全局清理删全部', async () => {
    const { app, service, updates } = await boot(false);
    const host = app.bind({ hooks, memory });
    const items: TodoItem[] = [{ id: 1, title: '之前留下的', status: 'in-progress' }];
    for (const id of ['s-1', 's-2', 's-3']) await host.memory.use.saveMetadata('todo-list', id, { items });
    const clear = async (scope: Pick<HookContextMap['memory:clear'], 'scope' | 'sessionId'>) => {
      const data: HookContextMap['memory:clear'] = { ...scope, results: [] };
      await host.hooks.use.run('memory:clear', data, async () => {});
      return data.results.filter(result => result.source === 'todo-list').map(result => result.success);
    };

    expect(await clear({ scope: 'session', sessionId: 's-1' })).toEqual([true]);
    expect([await service.get('s-1'), await service.get('s-2')]).toEqual([[], items]);
    expect(updates).toEqual([['s-1', []]]);
    expect(await clear({ scope: 'all' })).toEqual([true]);
    expect([await service.get('s-2'), await service.get('s-3')]).toEqual([[], []]);
  });
});
