import { afterEach, describe, expect, it } from 'vitest';
import type {} from '../../packages/api-checkpoint/src/index.js'; // checkpoint:state 的键类型
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type TodoItem, todoList } from '../../packages/api-todo-list/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import todoListPlugin from '../../packages/plugin-todo-list/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 待办服务（api-todo-list）：会话客户端经它读当前计划、清空计划。读到的就是工具写下的那份；
// 清空后发一次空清单的 todo:updated。工具关掉（enabled: false）时服务照常提供：读得到之前留下的计划，也能清空。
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
});
