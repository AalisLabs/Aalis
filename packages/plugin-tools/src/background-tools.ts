// ════════════════════════════════════════════════════════════
// 四个后台任务工具（执行器提供）：列出、取输出、等待、停止本会话里的后台任务。按会话放行：本会话里的后台任务谁都能查、能停，
// 不论是谁发起的；别的会话里的回「不存在」。四个都是 0 级起可用、不确认，也不另设等级闸：任务的输出与结果本来就在这个会话里，与
// 前台调用的结果一样谁在场谁看得到；停与 /stop 停这个会话在跑的一轮同一规则。结束通知开的那一轮仍按发起它的人的身份运行。
// ════════════════════════════════════════════════════════════

import { charsWithin, largestFitting } from '@aalis/api-llm';
import { escapeRegExp } from '@aalis/api-memory';
import {
  type BackgroundTask,
  type RegisteredTool,
  type ToolCallContext,
  type ToolExecutionResult,
  wrapUntrustedContent,
} from '@aalis/api-tools';
import { tailChars, truncateChars } from '@aalis/util-text-normalize';
import { type BackgroundTasks, type CallText, DEFAULT_YIELD_SECONDS, fitting, viewOf } from './background.js';

type Tool = Omit<RegisteredTool, 'pluginName'>;

const error = (message: string) => JSON.stringify({ error: message });
const missing = (id: unknown) => error(`后台任务「${String(id)}」不存在`);

/** 取全文的那个：没有可转后台的工具时只给它 */
export const OUTPUT_TOOL = 'background_output';
/** 找字时命中处前后各给至多这么多字，不出那一行 */
const AROUND = 120;
/** 一次最多列几处 */
const MAX_HITS = 100;
/** 要找的字最多多长：又长又重复的字在几兆的全文里找一遍要一分钟以上，其间整个进程停住 */
const MAX_FIND = 200;
/** 重启之前没存下、清空过消息历史、换过一家记忆服务，或它此刻不在 */
const LOST = '没有留下来，或记忆服务此刻不在';
/** 结果从中间单取的一段套上边界：开头那句「外部数据」不在这一段里 */
const excerpt = (text: string) => wrapUntrustedContent(text, '工具结果的中间一段');

/** 任务连同结束时工具的结果；调用方能看图时带上结果里的图 */
function withResults(
  fields: Record<string, unknown>,
  tasks: BackgroundTask[],
  ctx: ToolCallContext,
): ToolExecutionResult {
  const images = ctx.acceptsImages ? tasks.flatMap(task => task.result?.images ?? []) : [];
  return { content: JSON.stringify(fields), ...(images.length > 0 ? { images } : {}) };
}

/** 几个任务一起列：放不下时截的是最后一行、原因与 rest 给的，任务一个不少 */
function listed(
  tasks: BackgroundTask[],
  ctx: ToolCallContext,
  rest: (task: BackgroundTask, chars: number) => Record<string, unknown> = () => ({}),
): Record<string, unknown> {
  return fitting(0, chars => ({ tasks: tasks.map(task => ({ ...viewOf(task, chars), ...rest(task, chars) })) }), ctx);
}

/** 从第 from 个字起连着的一段：输出，后面接着工具的结果 */
async function pageOf(text: CallText, from: number, ctx: ToolCallContext): Promise<ToolExecutionResult> {
  const { task, start, total, resultAt = Number.POSITIVE_INFINITY } = text;
  const at = Math.min(Math.max(from, start), total);
  const body = await text.read(at, charsWithin(ctx.resultMaxTokens));
  const upTo = (chars: number) => {
    const given = truncateChars(body, chars);
    const end = at + given.length;
    const output = given.slice(0, Math.max(resultAt - at, 0));
    const result = given.slice(output.length);
    return {
      ...(task && viewOf(task, chars)),
      total,
      end,
      truncated: from < start,
      ...(end < total
        ? {
            hint: given
              ? '一次放不下，后面还有没给的：把 end 带作 after 接着取'
              : `这里的${LOST}；末尾的用负的 after 取`,
          }
        : {}),
      output,
      ...((result || end >= Math.max(resultAt, total)) && {
        result: result && at > resultAt ? excerpt(result) : result,
      }),
    };
  };
  // 至少两个字：一个代理对放得下，接着取总能往前走
  const page = fitting(2, upTo, ctx);
  // 图跟结果的开头给：从结果中间接着取的，开头那一次（含 background_wait）已经给过
  return withResults(page, at <= resultAt && 'result' in page && task ? [task] : [], ctx);
}

/** 从第 from 个字起含 wanted 的各处：位置与它那一行里前后各一段，一次放不下的写明从哪接着找 */
async function hitsOf(text: CallText, from: number, wanted: string, ctx: ToolCallContext): Promise<string> {
  const { task, start, total, resultAt = Number.POSITIVE_INFINITY } = text;
  const at = Math.max(from, start);
  const all = await text.read(at, Number.POSITIVE_INFINITY);
  const pattern = new RegExp(escapeRegExp(wanted), 'gi');
  const matches: Array<{ at: number; text: string }> = [];
  // 多找一处，知道后面还有没有
  for (let hit = pattern.exec(all); hit && matches.length <= MAX_HITS; hit = pattern.exec(all)) {
    const before = tailChars(all.slice(0, hit.index), AROUND);
    const after = truncateChars(all.slice(pattern.lastIndex), AROUND).split('\n', 1)[0];
    matches.push({ at: at + hit.index, text: before.slice(before.lastIndexOf('\n') + 1) + hit[0] + after });
    // 整个露在这一段里的不另列
    pattern.lastIndex = hit.index + after.length + 1;
  }
  const upTo = (count: number) => {
    const next = matches.at(count);
    return JSON.stringify({
      ...(task && viewOf(task, AROUND)),
      total,
      truncated: from < start,
      ...(next ? { hint: `后面还有没列的：把 ${next.at} 带作 after 接着找` } : {}),
      ...(matches.some(match => match.at > resultAt) && { note: excerpt('') }),
      matches: matches.slice(0, count),
    });
  };
  const most = Math.min(matches.length, MAX_HITS);
  return largestFitting(Math.min(most, 1), most, upTo, ctx.resultMaxTokens);
}

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  handler: Tool['handler'],
  options: Pick<Tool, 'parallel' | 'direct'> = {},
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
      OUTPUT_TOOL,
      '取一次工具调用的全文：后台任务的（在跑的也行），或结果里写明没给全的。output 是输出，result 是工具的结果（结束的才有），' +
        '位置接在输出后面数。total 是总字数，end 是给到的位置，带作 after 接着取；truncated 为 true 时前面有一段没留下。',
      {
        taskId: { type: 'string', description: '转到后台时或结果里给你的 taskId' },
        after: { type: 'integer', description: '从第几个字之后取，不写从头；负数从末尾往回数' },
        find: { type: 'string', description: `只列含这段字的各处和位置，不分大小写；至多 ${MAX_FIND} 字` },
      },
      ['taskId'],
      async (args, ctx) => {
        const { after = 0, find: wanted = '' } = args as { after?: number; find?: string };
        if (wanted.length > MAX_FIND) return error(`find 至多 ${MAX_FIND} 字`);
        const text = await tasks.fullText(ctx.sessionId, String(args.taskId));
        if (!text) return error(`「${String(args.taskId)}」不存在，或全文没有留下来`);
        if (text.total === 0 && text.task?.status !== 'running') {
          return JSON.stringify({ ...viewOf(text.task!), note: `没有输出，或${LOST}` });
        }
        const from = after < 0 ? Math.max(text.total + after, 0) : after;
        return wanted ? hitsOf(text, from, wanted, ctx) : pageOf(text, from, ctx);
      },
      // 结果里叫她直接调它
      { parallel: true, direct: true },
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
          // 重启之前结束的、清空过的，结果不在手上
          if (!task.result) return task.status === 'running' ? {} : { hint: `结果用 ${OUTPUT_TOOL} 取` };
          if (task.result.content.length <= chars) return { result: task.result.content };
          const result = truncateChars(task.result.content, chars);
          const after = tasks.resultAt(task.id) + result.length;
          return { hint: `结果没给全：用 ${OUTPUT_TOOL} 接着取，after 填 ${after}`, result };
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
