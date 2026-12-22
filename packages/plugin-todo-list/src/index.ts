import type {} from '@aalis/api-checkpoint'; // 加载 checkpoint:state 贡献点的键
import { contributions } from '@aalis/api-contributions';
import { events } from '@aalis/api-events';
import { hooks } from '@aalis/api-hooks';
import { clearMetadataNamespaces, memory } from '@aalis/api-memory';
import { type TodoItem, type TodoListService, todoList } from '@aalis/api-todo-list';
import { type ToolCallContext, tools } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, logger, optional, provide } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { textOf } from '@aalis/schema-i18n';
import { t } from './texts.js';

const configSchema = defineConfig({
  enabled: { type: 'boolean', label: t('enabledLabel'), default: true, onInvalid: 'error' },
});

// ===== 内部存储 =====

const TODO_NAMESPACE = 'todo-list';
const MAX_TODO_ITEMS = 50;
const MAX_TODO_TITLE_LENGTH = 120;

// ===== 插件入口 =====

const uses = {
  tools: optional(tools),
  events,
  config,
  logger,
  provide,
  // 计划存在记忆后端里：必需，它不在时存不住，照样回成功、重载之后就没了
  memory,
  hooks: optional(hooks),
  /** 待办作为会话状态交给检查点，回滚对话时跟着回去 */
  contributions: optional(contributions),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-todo-list',
  displayName: t('displayName'),
  subsystem: 'scheduler',
  configSchema,
  uses,
  apply(caps) {
    const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
    // 读与清空不随工具开关：工具关掉之后，之前留下的计划照样看得到、清得掉
    const api = createTodoList(caps);
    caps.provide.use(todoList, api, { label: t('displayName') });
    caps.contributions.use.contribute('checkpoint:state', {
      id: 'todo',
      read: api.get,
      write: (sessionId, value) => saveTodos(caps, sessionId, (value ?? []) as TodoItem[]),
    });
    registerClear(caps, api);
    if (cfg.enabled) registerTodoTool(caps);
  },
});

async function saveTodos({ events, memory }: Caps, sessionId: string, items: TodoItem[]): Promise<void> {
  await memory.use.saveMetadata(TODO_NAMESPACE, sessionId, { items });
  await events.use.emit('todo:updated', sessionId, items);
}

function createTodoList({ events, memory }: Caps): TodoListService {
  return {
    /** 每次读当前选中的记忆后端，不缓存：后端换人时本插件不重启，缓存会一直停在旧后端的清单上 */
    async get(sessionId) {
      const data = await memory.use.getMetadata(TODO_NAMESPACE, sessionId);
      return data?.items && Array.isArray(data.items) ? (data.items as TodoItem[]) : [];
    },
    async clear(sessionId) {
      await memory.use.deleteMetadata(TODO_NAMESPACE, sessionId);
      await events.use.emit('todo:updated', sessionId, []);
    },
  };
}

function registerTodoTool(caps: Caps): void {
  const { tools } = caps;
  // 注册工具分组
  tools.use.registerGroup({
    name: 'todo',
    label: t('displayName'),
    summary: t('groupSummary'),
    description: '创建和管理任务计划列表，拆分复杂任务并追踪进度',
  });

  // ---- manage_todo_list ----
  tools.use.register({
    groups: ['todo'],
    definition: {
      type: 'function',
      function: {
        name: 'manage_todo_list',
        description: [
          '管理当前会话的任务计划列表，用于规划和追踪多步骤任务的执行进度。',
          '传入完整的 todoList 数组以创建或更新计划。每次调用需提供所有 todo 项（包括已有项和新增项）。',
          '',
          '工作流程：',
          '1. 收到复杂任务时，规划 todo 列表（所有项 status=not-started）',
          '2. 开始某项前，将其标记为 in-progress（同一时间最多一项 in-progress）',
          '3. 完成某项后，立即将其标记为 completed',
          '4. 继续下一项，重复步骤 2-3',
          '',
          '你可以随时调整计划：重新排序、修改标题、插入新步骤、删除多余步骤均可。',
          '发现更优执行顺序或需要增补步骤时，直接传入更新后的完整数组即可。',
          '',
          '【子代理协作时必须使用 todo】：',
          '当需要创建子代理时，todo 列表应包含：准备工作（如创建共享文档）→ 创建子代理 → 等待子代理完成 → 整合结果/保存文档。',
          '这样能确保不会遗忘等待子代理或丢失结果。',
          '',
          'Todo 状态：',
          '- not-started：尚未开始',
          '- in-progress：正在执行（限一项）',
          '- completed：已完成',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            todoList: {
              type: 'array',
              description: '完整的任务列表数组，每次调用必须包含所有项',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'number', description: '唯一 ID，从 1 开始递增' },
                  title: { type: 'string', description: '简洁的任务描述（3-10 字）' },
                  status: {
                    type: 'string',
                    enum: ['not-started', 'in-progress', 'completed'],
                    description: '任务状态',
                  },
                },
                required: ['id', 'title', 'status'],
              },
            },
          },
          required: ['todoList'],
          additionalProperties: false,
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: async (args: Record<string, unknown>, callCtx: ToolCallContext) => {
      const rawList = args.todoList;
      if (!Array.isArray(rawList)) {
        return JSON.stringify({ error: 'todoList 必须是数组' });
      }
      if (rawList.length > MAX_TODO_ITEMS) {
        return JSON.stringify({ error: `todoList 最多允许 ${MAX_TODO_ITEMS} 项` });
      }
      const longTitleIndex = rawList.findIndex((item: unknown) => {
        const obj = item as Record<string, unknown>;
        return String(obj.title ?? '').length > MAX_TODO_TITLE_LENGTH;
      });
      if (longTitleIndex >= 0) {
        return JSON.stringify({
          error: `第 ${longTitleIndex + 1} 项 todo 标题最多允许 ${MAX_TODO_TITLE_LENGTH} 个字符`,
        });
      }

      const items: TodoItem[] = rawList.map((item: unknown) => {
        const obj = item as Record<string, unknown>;
        const title = String(obj.title ?? '');
        return {
          id: Number(obj.id),
          title,
          status: ['not-started', 'in-progress', 'completed'].includes(obj.status as string)
            ? (obj.status as TodoItem['status'])
            : 'not-started',
        };
      });

      await saveTodos(caps, callCtx.sessionId, items);

      const total = items.length;
      const completed = items.filter(i => i.status === 'completed').length;
      const inProgress = items.filter(i => i.status === 'in-progress').length;

      return JSON.stringify({
        success: true,
        summary: `${completed}/${total} 已完成${inProgress > 0 ? `，${inProgress} 项进行中` : ''}`,
      });
    },
  });
}

/** 参与 memory:clear：待办属会话级短期上下文，随 context 一起清。删除会话也经这条钩子（会话级、不带类型） */
function registerClear({ events, logger, memory, hooks }: Caps, api: TodoListService): void {
  hooks.use.middleware('memory:clear', async (data, next) => {
    if (data.types && !data.types.includes('context')) {
      await next();
      return;
    }
    try {
      if (data.scope === 'all') {
        // 读不出的条目一并删除，计入会话数
        const [keys] = await clearMetadataNamespaces(memory.use, [TODO_NAMESPACE], logger.use);
        data.results.push({
          source: 'todo-list',
          success: true,
          message: t('clearedAll', { count: keys.length }),
        });
        for (const sessionId of keys) await events.use.emit('todo:updated', sessionId, []);
      } else if (data.sessionId) {
        await api.clear(data.sessionId);
        data.results.push({ source: 'todo-list', success: true, message: t('clearedSession') });
      }
    } catch (err) {
      data.results.push({ source: 'todo-list', success: false, message: t('clearFailed', { error: textOf(err) }) });
    }
    await next();
  });
}
