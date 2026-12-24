// ════════════════════════════════════════════════════════════
// 四个后台任务工具（执行器提供）：列出、取输出、等待、停止本会话里的后台任务。按会话放行：本会话里的后台任务谁都能查、能停，
// 不论是谁发起的；别的会话里的回「不存在」。四个都是 0 级起可用、不确认，也不另设等级闸：任务的输出与结果本来就在这个会话里，与
// 前台调用的结果一样谁在场谁看得到；停与 /stop 停这个会话在跑的一轮同一规则。结束通知开的那一轮仍按发起它的人的身份运行。
// ════════════════════════════════════════════════════════════

import type { BackgroundTask, RegisteredTool, ToolCallContext, ToolExecutionResult } from '@aalis/api-tools';
import { truncateChars } from '@aalis/util-text-normalize';
import { type BackgroundTasks, DEFAULT_YIELD_SECONDS, fitting, viewOf } from './background.js';

type Tool = Omit<RegisteredTool, 'pluginName'>;

const error = (message: string) => JSON.stringify({ error: message });
const missing = (id: unknown) => error(`后台任务「${String(id)}」不存在`);

/** 任务连同结束时工具的结果；调用方能看图时带上结果里的图 */
function withResults(
  fields: Record<string, unknown>,
  tasks: BackgroundTask[],
  ctx: ToolCallContext,
): ToolExecutionResult {
  const images = ctx.acceptsImages ? tasks.flatMap(task => task.result?.images ?? []) : [];
  return { content: JSON.stringify(fields), ...(images.length > 0 ? { images } : {}) };
}

const resultOf = (task: BackgroundTask) => (task.result ? { result: task.result.content } : {});

/** 几个任务一起列：放不下时截的是最后一行、原因与 rest 给的，任务一个不少 */
function listed(
  tasks: BackgroundTask[],
  ctx: ToolCallContext,
  rest: (task: BackgroundTask, chars: number) => Record<string, unknown> = () => ({}),
): Record<string, unknown> {
  return fitting(0, chars => ({ tasks: tasks.map(task => ({ ...viewOf(task, chars), ...rest(task, chars) })) }), ctx);
}

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  handler: Tool['handler'],
  options: Pick<Tool, 'parallel'> = {},
): Tool {
  return {
    definition: {
      type: 'function',
      function: {
        name,
        description,
        parameters: { type: 'object', properties, required, additionalProperties: false },
      },
    },
    policy: { level: 0, confirm: false },
    ...options,
    handler,
  };
}

export function backgroundTaskTools(tasks: BackgroundTasks): Tool[] {
  const { maxWaitSeconds } = tasks.limits;
  const inSession = (ctx: ToolCallContext) => tasks.list({ sessionId: ctx.sessionId });
  const find = (ctx: ToolCallContext, id: unknown) => inSession(ctx).find(task => task.id === id);
  const taskId = { type: 'string', description: '任务 id（转到后台时回给你的 taskId）' };

  return [
    tool(
      'background_list',
      '列出本会话里的后台任务（转到后台的工具调用）：任务 id、工具、状态、开始与结束时间、输出的最后一行与最后输出时间，' +
        '失败或被打断的带原因，命令带退出码。',
      {},
      [],
      async (_args, ctx) => JSON.stringify(listed(inSession(ctx), ctx)),
      { parallel: true },
    ),

    tool(
      'background_output',
      '取一个后台任务的输出（只保留最近 64 KiB），结束的任务接着给工具的结果（result），位置接在输出后面连着数。' +
        '返回的 end 是给到的位置，下次带作 after 只取它之后的部分；早于保留范围的取不到时 truncated 为 true。' +
        '一次放不下时先给前面一段、写明 hint。',
      { taskId, after: { type: 'integer', description: '只取这个位置之后的部分（上次返回的 end）' } },
      ['taskId'],
      async (args, ctx) => {
        const { after = 0 } = args as { after?: number };
        if (after < 0) return error('after 要是不小于 0 的整数');
        const task = find(ctx, args.taskId);
        if (!task) return missing(args.taskId);
        // 刚同步找到的任务，记录同一拍还在
        const { text, end, truncated } = tasks.output(task.id, after)!;
        // 取的是连着的一整段：输出，后面接着结束时工具的结果
        const { content = '' } = task.result ?? {};
        const rest = content.slice(Math.max(after - end, 0));
        const upTo = (chars: number) => {
          const output = truncateChars(text, chars);
          const result = truncateChars(rest, Math.max(chars - text.length, 0));
          const left = text.length + rest.length - output.length - result.length;
          return {
            ...viewOf(task, chars),
            end: end + content.length - left,
            truncated,
            ...(left > 0 ? { hint: '一次放不下，后面还有没给的：把 end 带作 after 接着取' } : {}),
            output,
            ...(result || (task.result && left === 0) ? { result } : {}),
          };
        };
        // 至少两个字：一个代理对放得下，接着取总能往前走
        const page = fitting(2, upTo, ctx);
        // 图跟结果的开头给：从结果中间接着取的，开头那一次（含 background_wait）已经给过
        return withResults(page, after <= end && 'result' in page ? [task] : [], ctx);
      },
      { parallel: true },
    ),

    tool(
      'background_wait',
      `等列出的后台任务都结束，最多等 waitSeconds 秒（默认 ${DEFAULT_YIELD_SECONDS}，最多 ${maxWaitSeconds}），这一轮被中止时不再等。` +
        '返回各任务的状态与最后输出时间，结束的带工具的结果；合起来放不下时结果各给开头一段、写明 hint。在对话里转到后台的任务结束时会通知你，不必一直等。',
      {
        taskIds: { type: 'array', items: { type: 'string' }, description: '要等的任务 id' },
        waitSeconds: {
          type: 'number',
          description: `最多等多少秒（默认 ${DEFAULT_YIELD_SECONDS}，最多 ${maxWaitSeconds}）`,
        },
      },
      ['taskIds'],
      async (args, ctx) => {
        const { taskIds, waitSeconds = DEFAULT_YIELD_SECONDS } = args as { taskIds: string[]; waitSeconds?: number };
        if (taskIds.length === 0) return error('taskIds 要是非空的任务 id 列表');
        if (waitSeconds < 0) return error('waitSeconds 要是不小于 0 的秒数');
        const unknown = taskIds.filter(id => !find(ctx, id));
        if (unknown.length > 0) return missing(unknown.join('、'));
        await tasks.wait(taskIds, Math.min(waitSeconds, maxWaitSeconds) * 1000, ctx.signal);
        const settled = taskIds.flatMap(id => find(ctx, id) ?? []);
        const resultUpTo = (task: BackgroundTask, chars: number) => {
          if (!task.result || task.result.content.length <= chars) return resultOf(task);
          const result = truncateChars(task.result.content, chars);
          // 刚同步找到的任务，记录同一拍还在。结果的位置接在输出后面数
          const after = tasks.output(task.id)!.end + result.length;
          return { hint: `结果没给全：用 background_output 接着取，after 填 ${after}`, result };
        };
        return withResults(listed(settled, ctx, resultUpTo), settled, ctx);
      },
    ),

    tool(
      'background_stop',
      '停掉一个后台任务，等它停下后如实回报（最多等 3 秒）。被停掉的任务不再通知你。',
      { taskId },
      ['taskId'],
      async (args, ctx) => {
        const task = find(ctx, args.taskId);
        if (!task) return missing(args.taskId);
        if (task.status !== 'running') return JSON.stringify({ ...viewOf(task), message: '任务已结束' });
        // stop 在第一个 await 之前取记录，刚找到的任务记录还在
        const after = (await tasks.stop(task.id))!;
        return JSON.stringify({
          ...viewOf(after),
          message: after.status === 'running' ? '已发出停止，3 秒内还没停下；它停下后记为已停止，不会通知你' : '已停止',
        });
      },
    ),
  ];
}
