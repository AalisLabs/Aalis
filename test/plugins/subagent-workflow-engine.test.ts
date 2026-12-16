import { describe, expect, it } from 'vitest';
import {
  initialNodes,
  type NodeRunner,
  runDag,
  validateGraph,
} from '../../packages/plugin-subagent/src/workflow/engine.js';
import type { WorkflowDef } from '../../packages/plugin-subagent/src/workflow/spec.js';
import { resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 编排的引擎：定义校验、插值与按 deps 分层调度。碰会话的节点交给调用方给的 NodeRunner，这里用替身记下它收到的参数
// ════════════════════════════════════════════════════════════

/** 执行节点的替身：tool 节点按 toolFn 回，agent 节点按 agentFn 回；收到的参数记在 calls 里 */
function stubRunner(
  toolFn: (name: string, args: Record<string, unknown>) => Promise<string> | string = () => '',
  agentFn: (instruction: string) => Promise<string> | string = () => '',
) {
  const calls: Array<Record<string, unknown>> = [];
  const runner: NodeRunner = {
    async tool(node, args) {
      calls.push({ type: 'tool', name: node.tool, args });
      return await toolFn(node.tool, args);
    },
    async send(sessionId, content) {
      calls.push({ type: 'send-message', sessionId, content });
      return 'sent';
    },
    async agent(_node, { instruction, sessionId, timeoutMs, delivered }) {
      calls.push({ type: 'agent', instruction, sessionId, timeoutMs });
      delivered(sessionId ?? '<节点子代理>');
      return await agentFn(instruction);
    },
  };
  return { runner, calls };
}

const run = (def: WorkflowDef, runner: NodeRunner, vars: Record<string, unknown> = {}) =>
  runDag({
    def,
    nodes: initialNodes(def),
    runId: 'r',
    vars,
    runner,
    logger: silentLogger(),
    signal: new AbortController().signal,
    onProgress: () => {},
  });

describe('workflow validateGraph', () => {
  it('接受合法 DAG', () => {
    const def: WorkflowDef = {
      id: 'w1',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'a', type: 'wait', seconds: 0 },
        { id: 'b', type: 'wait', seconds: 0, deps: ['a'] },
      ],
    };
    expect(validateGraph(def)).toBeNull();
  });

  it('拒绝重复 id', () => {
    const def: WorkflowDef = {
      id: 'w',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'a', type: 'wait', seconds: 0 },
        { id: 'a', type: 'wait', seconds: 0 },
      ],
    };
    expect(toSource(validateGraph(def))).toMatch(/重复/);
  });

  it('拒绝未知 dep', () => {
    const def: WorkflowDef = {
      id: 'w',
      trigger: { type: 'manual' },
      nodes: [{ id: 'a', type: 'wait', seconds: 0, deps: ['x'] }],
    };
    expect(toSource(validateGraph(def))).toMatch(/未知 dep/);
  });

  it('检测自引用', () => {
    const def: WorkflowDef = {
      id: 'w',
      trigger: { type: 'manual' },
      nodes: [{ id: 'a', type: 'wait', seconds: 0, deps: ['a'] }],
    };
    expect(toSource(validateGraph(def))).toMatch(/自引用/);
  });

  it('检测环', () => {
    const def: WorkflowDef = {
      id: 'w',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'a', type: 'wait', seconds: 0, deps: ['b'] },
        { id: 'b', type: 'wait', seconds: 0, deps: ['a'] },
      ],
    };
    expect(toSource(validateGraph(def))).toMatch(/环/);
  });

  it('按类型校验必填字段（定义期就报清晰错，而非运行期 cryptic）', () => {
    const wrap = (node: unknown): WorkflowDef => ({
      id: 'w',
      trigger: { type: 'manual' },
      nodes: [node as WorkflowDef['nodes'][number]],
    });
    expect(validateGraph(wrap(null))).not.toBeNull();
    expect(toSource(validateGraph(wrap({ id: { toString: 23 }, type: 'tool' })))).toBe('节点 "?"(tool) 缺少 id 字段');
    expect(toSource(validateGraph(wrap({ id: 'a', type: { toString: 23 } })))).toBe('节点 "a" 类型未知：?');
    expect(toSource(validateGraph(wrap({ id: 'a', type: 'agent' })))).toMatch(/instruction/);
    expect(toSource(validateGraph(wrap({ id: 'a', type: 'tool' })))).toMatch(/tool/);
    const missingContent = validateGraph(wrap({ id: 'a', type: 'send-message', sessionId: 's' }));
    expect(toSource(missingContent)).toBe('节点 "a"(send-message) 缺少 content 字段');
    expect(resolveText(missingContent!, ['en'])).toBe('Node “a” (send-message) is missing the content field');
    expect(toSource(validateGraph(wrap({ id: 'a', type: 'send-message', content: 'x' })))).toMatch(/sessionId/);
    expect(toSource(validateGraph(wrap({ id: 'a', type: 'wait' })))).toMatch(/seconds/);
    const unknownType = validateGraph(wrap({ id: 'a', type: 'mystery' }));
    expect(unknownType).toMatchObject({ i18n: '@aalis/plugin-subagent', key: 'unknownNodeType' });
    expect(toSource(unknownType)).toBe('节点 "a" 类型未知：mystery');
    // 合法 agent 节点通过
    expect(validateGraph(wrap({ id: 'a', type: 'agent', instruction: '干活' }))).toBeNull();
  });
});

describe('workflow runDag', () => {
  it('按 deps 顺序执行 tool 节点 + 模板插值', async () => {
    const { runner, calls } = stubRunner(async (name, args) => {
      if (name === 't1') return 'hello';
      if (name === 't2') return `got:${(args as { msg: string }).msg}`;
      return '';
    });
    const def: WorkflowDef = {
      id: 'w',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'a', type: 'tool', tool: 't1', args: {}, out: 'a_out' },
        {
          id: 'b',
          type: 'tool',
          tool: 't2',
          args: { msg: '{{outputs.a_out}}' },
          deps: ['a'],
        },
      ],
    };
    const res = await run(def, runner);
    expect(res.status).toBe('success');
    expect(calls).toEqual([
      { type: 'tool', name: 't1', args: {} },
      { type: 'tool', name: 't2', args: { msg: 'hello' } },
    ]);
    expect(res.nodes[0].output).toBe('hello');
  });

  it('同层首个节点开始时取消，进度回调报告其余节点已跳过', async () => {
    const { runner } = stubRunner();
    const controller = new AbortController();
    const progress: string[][] = [];
    const def: WorkflowDef = {
      id: 'w',
      trigger: { type: 'manual' },
      nodes: ['a', 'b'].map(id => ({ id, type: 'tool', tool: 'sample' })),
    };
    const nodes = initialNodes(def);
    await runDag({
      def,
      nodes,
      runId: 'r',
      vars: {},
      runner,
      logger: silentLogger(),
      signal: controller.signal,
      onProgress: () => {
        progress.push(nodes.map(node => node.status));
        controller.abort();
      },
    });
    expect(progress).toEqual([
      ['running', 'pending'],
      ['running', 'skipped'],
      ['success', 'skipped'],
    ]);
  });

  it('节点失败后下游被 skipped', async () => {
    const { runner } = stubRunner(async name => {
      if (name === 'fail') throw new Error('boom');
      return 'ok';
    });
    const def: WorkflowDef = {
      id: 'w',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'a', type: 'tool', tool: 'fail', args: {} },
        { id: 'b', type: 'tool', tool: 'ok', args: {}, deps: ['a'] },
      ],
    };
    const res = await run(def, runner);
    expect(res.status).toBe('failed');
    expect(toSource(res.error)).toMatch(/boom/);
    expect(res.nodes.find(n => n.id === 'a')?.status).toBe('failed');
    expect(res.nodes.find(n => n.id === 'b')?.status).toBe('skipped');
  });

  it('并行执行同一层节点', async () => {
    let active = 0;
    let peak = 0;
    const { runner } = stubRunner(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 20));
      active--;
      return 'x';
    });
    const def: WorkflowDef = {
      id: 'w',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'a', type: 'tool', tool: 't', args: {} },
        { id: 'b', type: 'tool', tool: 't', args: {} },
        { id: 'c', type: 'tool', tool: 't', args: {} },
      ],
    };
    const res = await run(def, runner);
    expect(res.status).toBe('success');
    expect(peak).toBeGreaterThanOrEqual(2);
  });

  it.each(['onebot:群A', ''])('send-message 节点保留插值后的会话 id「%s」和正文首尾空白', async sessionId => {
    const { runner, calls } = stubRunner();
    const def: WorkflowDef = {
      id: 'w',
      trigger: { type: 'manual' },
      nodes: [{ id: 'a', type: 'send-message', sessionId: '{{vars.id}}', content: ' <正文> {{vars.who}} ' }],
    };
    expect((await run(def, runner, { id: sessionId, who: '群A' })).status).toBe('success');
    expect(calls).toEqual([{ type: 'send-message', sessionId, content: ' <正文> 群A ' }]);
  });
});

describe('workflow agent 节点', () => {
  it('回复经 out 入 outputs，下游 agent 经 deps 接收上游结果（编排管道）；送达的会话记在节点上', async () => {
    const { runner, calls } = stubRunner(undefined, instruction => {
      if (instruction.includes('请分解')) return '子任务结果X';
      if (instruction.includes('子任务结果X')) return '聚合完成';
      return '?';
    });
    const def: WorkflowDef = {
      id: 'w',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'a', type: 'agent', instruction: '请分解任务', out: 'aOut' },
        { id: 'b', type: 'agent', instruction: '基于上游：{{outputs.aOut}}', deps: ['a'], out: 'bOut' },
      ],
    };
    const res = await run(def, runner);
    expect(res.status).toBe('success');
    expect(res.nodes[0].output).toBe('子任务结果X');
    expect(res.nodes[1].output).toBe('聚合完成');
    expect(calls[1].instruction).toBe('基于上游：子任务结果X');
    expect(res.nodes.map(n => n.sessionId)).toEqual(['<节点子代理>', '<节点子代理>']);
  });

  it('写了 sessionId 的按 vars 插值；时限按 timeoutSeconds，缺省和零都取 120 秒', async () => {
    const { runner, calls } = stubRunner(undefined, () => 'ok');
    const def: WorkflowDef = {
      id: 'w',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'a', type: 'agent', instruction: '通知 {{vars.who}}', sessionId: 'onebot:{{vars.who}}' },
        { id: 'b', type: 'agent', instruction: 'x', timeoutSeconds: 0.5 },
        { id: 'c', type: 'agent', instruction: '零', timeoutSeconds: 0 },
      ],
    };
    const res = await run(def, runner, { who: '群A' });
    expect(res.status).toBe('success');
    expect(calls).toEqual([
      { type: 'agent', instruction: '通知 群A', sessionId: 'onebot:群A', timeoutMs: 120_000 },
      { type: 'agent', instruction: 'x', sessionId: undefined, timeoutMs: 500 },
      { type: 'agent', instruction: '零', sessionId: undefined, timeoutMs: 120_000 },
    ]);
    expect(res.nodes[0].sessionId).toBe('onebot:群A');
  });
});
