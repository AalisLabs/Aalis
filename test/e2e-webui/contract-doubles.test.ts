import { describe, expect, it } from 'vitest';
import { approvals } from '../../packages/api-approval/src/index.js';
import { checkpoint, type RangeRollbackResult, type RollbackResult } from '../../packages/api-checkpoint/src/index.js';
import { type Events, events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatModelRequest, ChatResponse } from '../../packages/api-llm/src/index.js';
import { compression } from '../../packages/api-memory/src/index.js';
import { type TodoItem, todoList } from '../../packages/api-todo-list/src/index.js';
import { type BackgroundTask, backgroundTasks, tools } from '../../packages/api-tools/src/index.js';
import { definePlugin, provide, services } from '../../packages/core/src/index.js';
import { createMockLLMPlugin, type MockLLMOptions } from '../fixtures/mock-llm.js';
import { lastSaid } from '../fixtures/turn-input.js';
import {
  aria,
  onViewport,
  openWebui,
  sessionIdOf,
  text,
  toastSays,
  untilArmed,
  useWebuiE2E,
  VIEWPORTS,
  webuiStack,
} from '../fixtures/webui-e2e.js';
import { deferred } from '../helpers/deferred.js';
import { waitListening } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 契约中立的端到端：检查点、待办与压缩由一个测试插件提供（不装第一方的检查点、待办与摘要插件），审批由一个不是授权插件的
// 测试插件经 approvals.request 发起，后台任务登记由另一个测试插件提供、经服务偏好压过执行器自带的那一份。界面只认契约，
// 换成这些替身照样出现审批卡、压缩线、计划标签、「后台」标签与运行状况的「正在运行」、回滚与回滚确认。
// 桌面与手机两种宽度各走一遍。
// ════════════════════════════════════════════════════════════

/** 发起审批的测试工具：参数里的标题照原样进审批卡 */
const PUBLISH = 'zz_publish';
const TITLE = '季度周报';
/** 后台任务登记替身里在跑的那个任务的显示名与最后一行 */
const LONG_TASK = 'zz_long';
const LAST_LINE = '整理到第 3 节';
const PLAN: TodoItem[] = [{ id: 1, title: '核对替身的计划', status: 'in-progress' }];
const AUTO_COMPRESS = 0.6;

/** 排版用的回复：长到要折行的一段、代码块后面紧跟引用、手机上放不下的表格 */
const LAYOUT = '排版';
const LAYOUT_REPLY = `${'这一段长到在桌面与手机上都要折行，用来看正文的宽。'.repeat(6)}

\`\`\`sh
npm test
\`\`\`

> 引用的一段

| 环节 | 耗时 | 占比 | 说明 |
| --- | ---: | ---: | --- |
| 取列表 | 420 ms | 61% | 没走索引，全表扫，数据越多越慢 |
| 取作者 | 180 ms | 26% | 一行一次查询 |
| 渲染 | 90 ms | 13% | 首屏多画了 400 行 |

| 校验和 | 说明 |
| --- | --- |
| ${'0123456789abcdef'.repeat(4)} | 这一格的说明有二十个字用来看每行几个 |

| 文件 | 函数 | 说明 |
| --- | --- | --- |
| \`src/shell/Shell.tsx\` | \`useNewSessionPath\` | 这一格的说明有二十个字用来看每行几个 |

最后一段。`;

/** 画图用的回复：几种排法不同的图，思维导图另要画布量字 */
const CHARTS = '画图';
const CHARTS_REPLY = [
  'flowchart LR\n  收到消息 --> 判断{要不要回} -->|要| 回复\n  判断 -->|不要| 记下来',
  'sequenceDiagram\n  主人->>她: 帮我查一下\n  她-->>主人: 查到了',
  'gantt\n  dateFormat YYYY-MM-DD\n  section 准备\n  写方案 :a, 2026-01-01, 3d\n  核对 :after a, 2d',
  'mindmap\n  root((周报))\n    [方]\n    (圆角)\n    {{六角}}\n    )云(\n    默认',
]
  .map(chart => `\`\`\`mermaid\n${chart}\n\`\`\``)
  .join('\n\n');

/** 假模型：没带工具定义的辅助调用回固定标题；「排版」与「画图」回各自的回复，别的叫发起审批的测试工具，工具返回之后照结果收尾 */
function script(request: ChatModelRequest): ChatResponse {
  if (!request.tools) return { content: '替身会话' };
  const last = lastSaid(request.messages);
  if (last?.role === 'user' && String(last.content).includes(LAYOUT)) return { content: LAYOUT_REPLY };
  if (last?.role === 'user' && String(last.content).includes(CHARTS)) return { content: CHARTS_REPLY };
  if (last?.role === 'tool') return { content: last.content === '已发布' ? '发布好了。' : '没有发布。' };
  return {
    content: null,
    toolCalls: [
      { id: 'call-1', type: 'function', function: { name: PUBLISH, arguments: JSON.stringify({ title: TITLE }) } },
    ],
  };
}

/** 替身拿到的事件总线：激活之后才有 */
function busOf(bus: { current?: Pick<Events, 'emit'> }): Pick<Events, 'emit'> {
  if (!bus.current) throw new Error('替身还没激活');
  return bus.current;
}

/**
 * 检查点、待办与压缩的替身：检查点把每一轮都算成改过文件、有对话，这一轮收尾之后告知能回滚的回合变了（同真的检查点在回合提交之后）；
 * 计划由用例经 plan 写入，写入即发 todo:updated
 */
function doubles() {
  const plans = new Map<string, TodoItem[]>();
  const rewound: string[] = [];
  const rangeRewound: string[][] = [];
  /** 各会话收尾了的回合，新到旧 */
  const settled = new Map<string, string[]>();
  const bus: { current?: Pick<Events, 'emit'> } = {};
  const result = (restored: string[]): RollbackResult => ({
    ok: true,
    restored,
    deleted: [],
    errors: [],
    conflicts: [],
    deletedMessages: 0,
    removedMessages: [],
  });
  const plugin = definePlugin({
    name: 'zz-e2e-doubles',
    uses: { provide, events, hooks },
    apply({ provide, events, hooks }) {
      bus.current = events.use;
      hooks.use.middleware('agent:turn:before', async ({ turnId, sessionId }, next) => {
        try {
          await next();
        } finally {
          settled.set(sessionId, [turnId, ...(settled.get(sessionId) ?? [])]);
          await events.use.emit('checkpoint:changed', { sessionId });
        }
      });
      provide.use(checkpoint, {
        beforeMutate: async () => undefined,
        turns: async sessionId =>
          (settled.get(sessionId) ?? []).map(turnId => ({ turnId, files: true, chat: true, undo: false })),
        rollback: async (_sessionId, turnId) => {
          rewound.push(turnId);
          return result(['/w/草稿.md']);
        },
        undoRollback: async () => result([]),
        previewRange: async (sessionId, turnId) => {
          const newest = settled.get(sessionId) ?? [];
          const at = newest.indexOf(turnId);
          if (at < 0) throw new Error('检查点不存在');
          const turnIds = newest.slice(0, at + 1).reverse();
          return {
            revision: turnIds.join(','),
            turnIds,
            fileCount: turnIds.length,
            messageCount: turnIds.length,
            complete: true,
          };
        },
        rollbackRange: async (sessionId, turnId, _scope, expectedRevision): Promise<RangeRollbackResult> => {
          const preview = await (async () => {
            const newest = settled.get(sessionId) ?? [];
            return newest.slice(0, newest.indexOf(turnId) + 1).reverse();
          })();
          if (preview.join(',') !== expectedRevision)
            return { ...result([]), ok: false, errors: [{ path: '', reason: '预览已过期' }], turnIds: preview };
          rangeRewound.push(preview);
          return { ...result(['/w/草稿.md']), rangeId: `range-${rangeRewound.length}`, turnIds: preview };
        },
        undoRange: async () => ({ ...result([]), turnIds: [] }),
        changes: async () => [],
      });
      provide.use(todoList, {
        get: async sessionId => plans.get(sessionId) ?? [],
        async clear(sessionId) {
          plans.delete(sessionId);
          await events.use.emit('todo:updated', sessionId, []);
        },
      });
      provide.use(compression, {
        async compress() {},
        compressAt: () => AUTO_COMPRESS,
      });
    },
  });
  return {
    plugin,
    rewound,
    rangeRewound,
    async plan(sessionId: string, items: TodoItem[]) {
      plans.set(sessionId, items);
      await busOf(bus).emit('todo:updated', sessionId, items);
    },
  };
}

/** 发起审批的测试插件：工具声明不要确认，执行时自己经 approvals.request 请 owner 批准 */
const requester = definePlugin({
  name: 'zz-e2e-requester',
  uses: { tools, approvals },
  apply({ tools, approvals }) {
    tools.use.register({
      definition: {
        type: 'function',
        function: {
          name: PUBLISH,
          description: '发布一份文档',
          parameters: { type: 'object', properties: { title: { type: 'string' } } },
        },
      },
      policy: { level: 0, confirm: false },
      async handler(args, ctx) {
        const outcome = await approvals.use.request(
          {
            sessionId: ctx.sessionId,
            turnId: ctx.turnId,
            callId: ctx.callId,
            people: ctx.people,
            tool: PUBLISH,
            alias: PUBLISH,
            args,
            rule: 'zz-e2e-requester',
            canAnswer: () => true,
            approver: 'owner',
            reason: '<原因>',
          },
          ctx.signal,
        );
        return outcome.approved ? '已发布' : JSON.stringify({ error: outcome.message });
      },
    });
  },
});

/** 后台任务登记的替身：用例经 start 在一个会话里放一个在跑的任务，写入即发 background:changed */
function backgroundDouble() {
  const tasks: BackgroundTask[] = [];
  const bus: { current?: Pick<Events, 'emit'> } = {};
  const plugin = definePlugin({
    name: 'zz-e2e-background-tasks',
    uses: { provide, events },
    apply({ provide, events }) {
      bus.current = events.use;
      provide.use(backgroundTasks, {
        list: filter => tasks.filter(task => filter?.sessionId === undefined || task.sessionId === filter.sessionId),
        output: async id =>
          tasks.some(task => task.id === id) ? { text: `${LAST_LINE}\n`, end: 7, truncated: false } : undefined,
        stop: async id => tasks.find(task => task.id === id),
        moveToBackground: () => 0,
      });
    },
  });
  return {
    plugin,
    async start(sessionId: string) {
      const task: BackgroundTask = {
        id: 'zz-task-1',
        sessionId,
        kind: 'tool-call',
        label: LONG_TASK,
        call: { tool: LONG_TASK, args: {}, turnId: 'zz-turn', callId: 'zz-call' },
        status: 'running',
        startedAt: Date.now(),
        lastLine: LAST_LINE,
        lastOutputAt: Date.now(),
      };
      tasks.push(task);
      await busOf(bus).emit('background:changed', { task });
    },
  };
}

const e2e = useWebuiE2E();
const { cleanups } = e2e;

/** 启动运行时：共用的 minimal 档组合加三个测试插件，后台任务登记偏好替身那一份；hold 是假模型流出第一段后的闸门 */
async function startDoubles(hold?: MockLLMOptions['hold']) {
  const contract = doubles();
  const background = backgroundDouble();
  const { app, port } = await webuiStack({
    clientDir: e2e.clientDir,
    model: createMockLLMPlugin({ responses: script, latencyMs: hold ? 0 : 20, hold }),
    extra: [contract.plugin, requester, background.plugin],
    cleanups,
  });
  app.bind({ services }).services.use.prefer(backgroundTasks, background.plugin.name);
  await pluginsSettled(app);
  await waitListening(port);
  return {
    origin: `http://127.0.0.1:${port}`,
    rewound: contract.rewound,
    rangeRewound: contract.rangeRewound,
    plan: contract.plan,
    start: background.start,
  };
}

describe.each(Object.entries(VIEWPORTS))('%s', (width, viewport) => {
  const phone = width === 'phone';
  const { newSession, send, openBackground, openPanel } = onViewport(phone);

  it('测试替身的组合：审批卡、压缩线、计划标签、「后台」标签与运行状况的「正在运行」、回滚与回滚确认照样出现', async () => {
    const stack = await startDoubles();
    const { page, problems } = await openWebui(e2e.browser, stack.origin, viewport, cleanups);
    await newSession(page);
    await send(page, '发布一下');
    const sessionId = await sessionIdOf(page);

    // 审批卡：不是授权插件发起的审批照样推到界面，批准之后工具照常执行
    const card = await page.waitForSelector(aria('审批', 'region'));
    expect(await card?.evaluate(element => element.textContent)).toContain(TITLE);
    await page.locator(aria('批准', 'button')).click();
    await page.waitForSelector(text('发布好了。'));

    // 压缩线：用量条目取压缩服务按会话给的自动压缩线
    const meter = await page.waitForSelector('[aria-label^="上下文已用"]');
    expect(await meter?.evaluate(element => element.getAttribute('title'))).toContain(
      `，到 ${AUTO_COMPRESS * 100}% 自动压缩`,
    );

    // 回滚：检查点告知这一轮能回滚之后才有回滚入口（平时藏着，悬停在这一轮上才出现，触屏上常显），确认里写明命令与外部工具的
    // 效果撤不回
    await page.waitForFunction(() => [...document.querySelectorAll('.turn')].at(-1)?.querySelector('.turn-rewind'));
    if (!phone) await page.hover('.turn:has(.turn-rewind)');
    await page.locator(aria('回到这一轮之前', 'button')).click();
    await page.locator(aria('回滚从这里起的文件改动', 'menuitem')).click();
    const confirm = aria('回滚从这里起的文件改动', 'dialog');
    await page.waitForSelector(`${confirm} ${text('预览范围含 1 轮、1 条消息、1 个文件。')}`);
    await page.waitForSelector(`${confirm} ${text('回滚只撤回经存储的文件改动，命令与外部工具的效果撤不回。')}`);
    await untilArmed();
    await page.locator(`${confirm} ${aria('回滚', 'button')}`).click();
    await toastSays(page, '已回滚：恢复 1 个文件');
    expect(stack.rangeRewound).toHaveLength(1);
    expect(stack.rangeRewound[0]).toHaveLength(1);
    expect(stack.rewound).toHaveLength(0);

    // 计划：待办替身发 todo:updated，计划标签出现
    await stack.plan(sessionId, PLAN);
    await openPanel(page);
    await page.locator(aria('计划', 'tab')).click();
    await page.waitForSelector(text(PLAN[0].title));

    // 「后台」：任务来自偏好的那份登记，头部（手机上是带着点的「更多」）与标签都列出它
    await stack.start(sessionId);
    await page.goto(`${stack.origin}/s/${encodeURIComponent(sessionId)}`);
    await openBackground(page, 1);
    const calls = `aside ${aria('工具调用（1）', 'region')}`;
    await page.waitForSelector(`${calls} ${aria(`输出「${LONG_TASK}」`, 'button')}`);

    // 运行状况的「正在运行」列出这个会话与它在跑的任务
    await page.goto(`${stack.origin}/health`);
    await page.waitForSelector(`main ${aria('正在运行', 'list')} ${aria('在跑的后台任务', 'list')} ${text(LONG_TASK)}`);
    expect(problems).toEqual([]);
  }, 90_000);

  it('排版：回滚入口出现时回复的宽窄高低与提问的位置都不动，入口在提问旁边、不压住字；引用与前后各隔一段的距离；表格里的数字不拆成两行，长串与标识符不把旁边的说明压窄', async () => {
    const rest = deferred();
    const stack = await startDoubles(request => (request.tools ? rest.promise : undefined));
    // 中途没过时也放行，免得停机等着这一轮
    cleanups.push(async () => rest.resolve());
    const { page, problems } = await openWebui(e2e.browser, stack.origin, viewport, cleanups);
    await newSession(page);
    await send(page, LAYOUT);
    const sides = () =>
      page.evaluate(() => {
        const box = (selector: string) => (document.querySelector(selector) as HTMLElement).getBoundingClientRect();
        const [turn, asked, reply] = ['.turn', '.message[data-from="user"]', '.message[data-from="agent"]'].map(box);
        return {
          turn: [turn.left, turn.right],
          asked: [asked.left, asked.right],
          reply: [reply.left, reply.right],
          gap: reply.top - turn.top,
        };
      });
    await page.waitForSelector('.message[data-from="agent"]');
    const running = await sides();
    expect(running.reply, '回复占满这一段的宽').toEqual(running.turn);
    rest.resolve();
    await page.waitForSelector('.turn-rewind');
    await page.waitForSelector('.message[aria-busy="true"]', { hidden: true });
    expect(await sides()).toEqual(running);

    const measured = await page.evaluate(() => {
      const box = (element: Element) => element.getBoundingClientRect();
      const quote = document.querySelector('.markdown blockquote') as HTMLElement;
      const button = document.querySelector('.turn-rewind button') as HTMLElement;
      const asked = document.querySelector('.message[data-from="user"]') as HTMLElement;
      const lines = (cell: Element) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size;
      };
      return {
        above: box(quote).top - box(quote.previousElementSibling as Element).bottom,
        below: box(quote.nextElementSibling as Element).top - box(quote).bottom,
        beside: box(button).left >= box(asked).right && box(button).top < box(asked).bottom,
        inside: box(button).right <= box(document.querySelector('.turn') as Element).right,
        broken: [...document.querySelectorAll('.markdown td')]
          .filter(cell => /^\d+%$/.test(cell.textContent ?? '') && lines(cell) > 1)
          .map(cell => cell.textContent),
        // 二十个字的说明旁边是一格长串，或是两列放不下的标识符：手机上每行至少五个字
        squeezed: [...document.querySelectorAll('.markdown td')].some(
          cell => cell.textContent?.startsWith('这一格的说明') && lines(cell) > 4,
        ),
      };
    });
    expect(measured).toEqual({ above: 12, below: 12, beside: true, inside: true, broken: [], squeezed: false });
    expect(problems).toEqual([]);
  }, 90_000);

  it('画图：画图的框架在页面的内容策略下装得起来，几种图都画出来当图片显示，思维导图里的字在正中', async () => {
    const stack = await startDoubles();
    const { page, problems } = await openWebui(e2e.browser, stack.origin, viewport, cleanups);
    await newSession(page);
    await send(page, CHARTS);
    await page.waitForFunction(() => document.querySelectorAll('.markdown-mermaid img').length === 4);
    const drawn = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLImageElement>('.markdown-mermaid img')].map(image => ({
        shown: image.complete && image.naturalWidth > 100 && image.naturalHeight > 50,
        fits: image.getBoundingClientRect().width <= (image.closest('.markdown') as Element).clientWidth,
      })),
    );
    expect(drawn).toEqual(Array(4).fill({ shown: true, fits: true }));
    // 思维导图各种形状里的字都在正中：图片里的量不到，把它放进页面里量
    const offCenter = await page.evaluate(() => {
      const src = [...document.querySelectorAll<HTMLImageElement>('.markdown-mermaid img')].at(-1)?.src ?? '';
      const parsed = new DOMParser().parseFromString(
        decodeURIComponent(src.slice(src.indexOf(',') + 1)),
        'image/svg+xml',
      );
      const svg = document.body.appendChild(parsed.documentElement);
      const middle = (item: Element | Range) => {
        const { left, right } = item.getBoundingClientRect();
        return (left + right) / 2;
      };
      const nodes = [...svg.querySelectorAll('.mindmap-node')].map(node => {
        const text = document.createRange();
        text.selectNodeContents(node.querySelector('foreignObject p') as Element);
        const shape = node.querySelector('circle, rect[width], polygon, path') as Element;
        return { name: node.textContent, off: Math.abs(middle(text) - middle(shape)) };
      });
      svg.remove();
      return { count: nodes.length, off: nodes.filter(node => node.off > 2) };
    });
    expect(offCenter).toEqual({ count: 6, off: [] });
    expect(problems).toEqual([]);
  }, 90_000);
});
