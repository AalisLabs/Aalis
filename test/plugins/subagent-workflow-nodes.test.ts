import { afterEach, describe, expect, it, vi } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import type { ReachRequest, ReachService } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { pageHost } from '../fixtures/page-host.js';
import { type SubagentHub, type SubagentHubOptions, startSubagentHub, typeFile } from '../fixtures/subagent.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 工作流在子代理插件里：定义写在内容目录 self:/subagent/workflows/，运行历史在私有目录 pluginData:/subagent/workflow-runs.json。
// 每个工作流一个锚会话（根会话，记录上记着工作流 id，按标记找，删了再建，工作流删掉时连同它删）：agent 节点没写 sessionId 时在锚会话下
// 建节点子代理（类型取节点的 subagent，名字「<节点 id>-<序号>」，记录上记运行 id），送达指令、等那一轮的回复；tool 节点在锚会话里
// 调，名单是运行身份，不带入站回合与工具分组。锚会话不跑回合：结果不注入，空闲通知订不了。锚会话的树满时 agent 节点按先后等名额；一次运行的节点子代理连同下面各级算一份预算，用完
// 时运行按取消收尾。节点超时与运行取消时停下节点开的那一轮。写了 sessionId 的 agent 节点与 send-message 节点驱动已有会话，运行
// 身份要够 session_send 的门槛。写与删定义按定义文件的真实路径交判定。
// ════════════════════════════════════════════════════════════

const OWNER = { platform: 'onebot', userId: '99999' };
const MEMBER = { platform: 'onebot', userId: '30001' };
const ROOM = 'onebot:10000:group:20001';
const CALLER = 'onebot:10000:group:20002';
const RUNS = 'pluginData:/subagent/workflow-runs.json';
const DEF_PATH = '/zz-data/self/subagent/workflows/zz-flow.yaml';

/** 在 who 亲手发起的一轮里调用 */
const turnOf = (who: { platform: string; userId: string }) => ({
  sessionId: CALLER,
  ...who,
  people: [who],
  inbound: {},
  turnId: 'tw',
});

const CODER = typeFile(['description: <写代码的>', 'groups: [web, browser]'], '<写代码的提示词>');

/** 工作流 zz-flow：手动触发，节点照写 */
const flow = (...nodes: string[]) =>
  ['id: zz-flow', 'name: <流程>', 'trigger:', '  type: manual', 'nodes:', ...nodes].join('\n');
const agentNode = (id: string, extra: string[] = []) =>
  [`  - id: ${id}`, '    type: agent', '    instruction: <指令>', ...extra.map(line => `    ${line}`)].join('\n');
const WAIT = ['  - id: w', '    type: wait', '    seconds: 0'].join('\n');

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(opts: SubagentHubOptions = {}) {
  /** 交给触及判定的请求，一律放行 */
  const judged: ReachRequest[][] = [];
  const recordingReach = {
    forCall: async () => ({
      require: async (requests: readonly ReachRequest[]) => {
        judged.push([...requests]);
        return { allowed: true };
      },
    }),
  } as unknown as ReachService;
  const hub = await startSubagentHub({ reach: recordingReach, rooms: { [ROOM]: '群', [CALLER]: '群二' }, ...opts });
  apps.push(hub.app);
  const define = async (yaml: string, who = OWNER) => {
    const out = await hub.call('workflow_define', { yaml }, turnOf(who));
    if (!out.ok) throw new Error(`没定义上：${out.error}`);
  };
  const run = (id = 'zz-flow', who = OWNER) => hub.call('workflow_run', { id }, turnOf(who));
  const anchorOf = (id = 'zz-flow') =>
    hub.sm
      .listSessions({ parentId: null })
      .find(s => (s.metadata?.subagent as { workflow?: string } | undefined)?.workflow === id);
  const storedRuns = () =>
    (JSON.parse(String(hub.files.get(RUNS) ?? '{"runs":[]}')) as { runs: Array<Record<string, unknown>> }).runs;
  return { hub, judged, define, run, anchorOf, storedRuns };
}

describe('定义与运行历史的位置', () => {
  it('定义写在 self:/subagent/workflows/<id>.yaml、启动时从那里读，运行历史写在 pluginData:/subagent/workflow-runs.json', async () => {
    const { hub, define, run, storedRuns } = await setup({
      files: { 'workflows/zz-pre.yaml': ['trigger:', '  type: manual', 'nodes:', WAIT].join('\n') },
    });
    expect((await hub.call('workflow_list', {}, turnOf(OWNER))).workflows.map((w: { id: string }) => w.id)).toEqual([
      'zz-pre',
    ]);
    await define(flow(WAIT));
    expect(String(hub.files.get('self:/subagent/workflows/zz-flow.yaml'))).toContain('id: zz-flow');
    const out = await run();
    expect(out.status).toBe('success');
    await vi.waitFor(() => expect(storedRuns()).toMatchObject([{ runId: out.runId, status: 'success' }]));
  });

  it('写与删定义按定义文件的真实路径交判定', async () => {
    const { hub, judged, define } = await setup();
    await define(flow(WAIT));
    expect(await hub.call('workflow_remove', { id: 'zz-flow' }, turnOf(OWNER))).toMatchObject({ ok: true });
    expect(judged).toEqual([[{ effect: 'write', path: DEF_PATH }], [{ effect: 'write', path: DEF_PATH }]]);
  });
});

describe('锚会话与节点子代理', () => {
  it('agent 节点在锚会话下建子代理：类型取节点的 subagent，名字「<节点 id>-<序号>」，记录上记运行 id；回复作节点输出', async () => {
    const { hub, define, run, anchorOf, storedRuns } = await setup({ files: { 'types/coder.md': CODER } });
    await define(flow(agentNode('a', ['subagent: coder', 'out: r'])));
    const running = run();
    await vi.waitFor(() => expect(hub.delivered).toHaveLength(1));
    expect(storedRuns()[0]).toMatchObject({
      status: 'running',
      nodes: [{ status: 'running', sessionId: hub.delivered[0].message.sessionId }],
    });
    await hub.deliveryTurn('replied', { reply: '<节点的回复>' });
    const out = await running;
    expect(out).toMatchObject({ status: 'success', nodes: [{ id: 'a', status: 'success' }] });

    const anchor = anchorOf();
    expect(anchor).toMatchObject({ name: 'zz-flow', title: '<流程>' });
    const [child] = hub.sm.getChildren(anchor?.id ?? '');
    expect(child).toMatchObject({ name: 'a-1', metadata: { subagent: { type: 'coder', run: out.runId } } });
    expect(await hub.typePrompt(child.id)).toBe('<写代码的提示词>');
    expect(hub.delivered[0].message).toMatchObject({
      sessionId: child.id,
      content: `来自 zz-flow(${anchor?.id})：<指令>`,
      source: 'subagent:task',
      triggerType: 'proactive',
      people: [OWNER],
    });
    await vi.waitFor(() =>
      expect(storedRuns()[0]).toMatchObject({ nodes: [{ id: 'a', sessionId: child.id, output: '<节点的回复>' }] }),
    );
  });

  it('同一工作流的几次运行共用一个锚会话，序号接着排；锚会话删了下次再建；工作流删掉时连同锚会话与节点子代理删掉', async () => {
    const { hub, define, run, anchorOf } = await setup();
    await define(flow(agentNode('a')));
    for (let i = 0; i < 2; i++) {
      const running = run();
      await hub.deliveryTurn('replied');
      await running;
    }
    const anchor = anchorOf();
    expect(
      hub.sm
        .getChildren(anchor?.id ?? '')
        .map(s => s.name)
        .sort(),
    ).toEqual(['a-1', 'a-2']);

    await hub.sm.deleteSession(anchor?.id ?? '');
    const running = run();
    await hub.deliveryTurn('replied');
    await running;
    const again = anchorOf();
    expect(again?.id).not.toBe(anchor?.id);

    const child = hub.sm.getChildren(again?.id ?? '')[0];
    expect(await hub.call('workflow_remove', { id: 'zz-flow' }, turnOf(OWNER))).toMatchObject({ ok: true });
    expect(anchorOf()).toBeUndefined();
    expect(hub.sm.getSession(child.id)).toBeUndefined();
  });

  it('激活时删掉指向已不存在的工作流的锚会话', async () => {
    const { hub, anchorOf } = await setup();
    await hub.sm.createSession({ name: 'zz-gone', metadata: { subagent: { workflow: 'zz-gone' } } });
    await hub.app.plugins.reload(subagent.name);
    await vi.waitFor(() => expect(anchorOf('zz-gone')).toBeUndefined());
  });

  it('同一次运行里几个节点同时要锚会话：只建一个', async () => {
    const { hub, define, run } = await setup();
    await define(flow(agentNode('a'), agentNode('b')));
    const running = run();
    await hub.deliveryTurn('replied');
    await hub.deliveryTurn('replied');
    expect((await running).status).toBe('success');
    const anchors = hub.sm
      .listSessions({ parentId: null })
      .filter(s => (s.metadata?.subagent as { workflow?: string } | undefined)?.workflow === 'zz-flow');
    expect(anchors).toHaveLength(1);
  });

  it('锚会话不跑回合：节点子代理里不是送达开的一轮结束时，结果不注入锚会话；在锚会话里订阅空闲通知回错误', async () => {
    const { hub, define, run, anchorOf } = await setup();
    await define(flow(agentNode('a')));
    const running = run();
    await hub.deliveryTurn('replied');
    await running;
    const anchor = anchorOf();
    if (!anchor) throw new Error('没有锚会话');
    const [child] = hub.sm.getChildren(anchor.id);
    const owner = { platform: 'webui', userId: 'console' };
    await hub.turn(child.id, 'replied', { message: { ...owner, people: [owner] } });
    await new Promise(resolve => setImmediate(resolve));
    expect(hub.notices.filter(message => message.sessionId === anchor.id)).toEqual([]);
    expect(await hub.call('session_notify_idle', { to: child.id }, { sessionId: anchor.id, people: [OWNER] })).toEqual({
      error: '工作流的锚会话不收空闲通知',
    });
  });

  it('锚会话上设的工具分组对之后建的节点子代理生效：类型写了分组的取交集', async () => {
    const { hub, define, run, anchorOf } = await setup({ files: { 'types/coder.md': CODER } });
    await define(flow(agentNode('a', ['subagent: coder'])));
    let running = run();
    await hub.deliveryTurn('replied');
    await running;
    const anchor = anchorOf();
    if (!anchor) throw new Error('没有锚会话');
    await hub.admin.update(
      { sessionId: anchor.id },
      { plugin: 'zz-tools', key: 'enabledToolGroups', value: ['web', 'system'] },
    );
    running = run();
    await hub.deliveryTurn('replied');
    await running;
    const groups = Object.fromEntries(
      hub.sm.getChildren(anchor?.id ?? '').map(s => [s.name, hub.fieldsOf.tools().get(s.id).enabledToolGroups]),
    );
    expect(groups).toEqual({ 'a-1': ['web', 'browser'], 'a-2': ['web'] });
  });

  it('命令工具回报非零退出码时节点失败', async () => {
    const { hub, define, run } = await setup({
      listed: [
        {
          name: 'exit',
          alias: 'exit-hash',
          exposed: 'exit',
          pluginName: 'test',
          description: '命令',
          policy: { level: 0, confirm: false },
          groups: ['other'],
          display: { kind: 'command', command: 'exit', result: { exitCode: 'status.code' } },
        },
      ],
    });
    hub.app.bind({ tools }).tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'exit', description: '命令', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => JSON.stringify({ status: { code: 1 } }),
    });
    await define(flow('  - {id: a, type: tool, tool: exit}'));
    expect((await run()).status).toBe('failed');
  });

  it('tool 节点在锚会话里调：会话是锚会话，名单是运行身份，不带入站回合与工具分组', async () => {
    const { hub, define, run, anchorOf } = await setup();
    hub.app.bind({ tools }).tools.use.register({
      policy: { level: 0, confirm: false },
      definition: {
        type: 'function',
        function: { name: 'zz_probe', description: '探针', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => 'ok',
    });
    await define(flow(['  - id: t', '    type: tool', '    tool: zz_probe'].join('\n')));
    expect((await run()).status).toBe('success');
    expect(hub.executed).toEqual([
      {
        name: 'zz_probe',
        args: {},
        request: { sessionId: anchorOf()?.id, people: [OWNER], signal: expect.any(AbortSignal) },
      },
    ]);
  });
});

describe('节点那一轮的结局', () => {
  it('没有回复（silent）：节点成功、输出空串；出错、被打断：节点失败、写结局；没开轮：节点失败、写在网关相位被挡下', async () => {
    const { hub, define, run, storedRuns } = await setup();
    await define(flow(agentNode('a', ['out: r'])));
    let running = run();
    await hub.deliveryTurn('silent');
    expect((await running).status).toBe('success');
    await vi.waitFor(() => expect(storedRuns()[0]).toMatchObject({ nodes: [{ id: 'a', output: '' }] }));

    running = run();
    await hub.deliveryTurn('error', { error: '<出错了>' });
    let out = await running;
    expect(out.status).toBe('failed');
    expect(out.nodes[0].error).toContain('outcome=error');

    running = run();
    await hub.deliveryTurn('interrupted', { error: '<断网>' });
    out = await running;
    expect(out.status).toBe('failed');
    expect(out.nodes[0].error).toContain('outcome=interrupted');

    running = run();
    await hub.dropDelivery();
    out = await running;
    expect(out.status).toBe('failed');
    expect(out.nodes[0].error).toContain('没开轮');
  });

  it('会话管理重载的那一会儿，节点子代理的一轮落定：运行随即收尾，不等到超时', async () => {
    const { hub, define, run } = await setup();
    await define(flow(agentNode('a')));
    const running = run();
    const { settle } = await hub.pending();
    await hub.app.plugins.disable('@aalis/plugin-session-manager');
    settle(async () => {});
    const out = await Promise.race([running, new Promise(resolve => setTimeout(resolve, 500))]);
    await hub.app.plugins.enable('@aalis/plugin-session-manager');
    expect(out).toMatchObject({ status: 'failed' });
  });

  it('会话管理重载时还排着等名额的节点：当场失败、写明原因，不等到超时', async () => {
    const { hub, define, run } = await setup({ config: { maxConcurrent: 1 } });
    await define(flow(agentNode('a'), agentNode('b')));
    const running = run();
    const { settle } = await hub.pending();
    await hub.app.plugins.disable('@aalis/plugin-session-manager');
    settle(async () => {});
    const out = await Promise.race([running, new Promise(resolve => setTimeout(resolve, 500))]);
    await hub.app.plugins.enable('@aalis/plugin-session-manager');
    expect(out).toMatchObject({ status: 'failed', nodes: [{ id: 'a' }, { id: 'b' }] });
    expect((out as Awaited<typeof running>).nodes[1].error).toContain('没有会话管理服务');
  });

  it('网关不在：send-message 节点失败，不送', async () => {
    const { hub, define, run } = await setup({
      withoutGateway: true,
      doc: { owners: [OWNER] },
      plugins: [authorityPlugin],
    });
    await define(
      flow(['  - id: s', '    type: send-message', `    sessionId: '${ROOM}'`, '    content: <消息>'].join('\n')),
    );
    const out = await run();
    expect(out.status).toBe('failed');
    expect(out.nodes[0].error).toContain('没有消息网关');
    expect(hub.delivered).toEqual([]);
  });

  // agent 停用期间按时触发的各次不攒在网关里
  it.each([
    ['send-message 节点', ['  - id: s', '    type: send-message', `    sessionId: '${ROOM}'`, '    content: <消息>']],
    ['发进已有会话的 agent 节点', [agentNode('a', [`sessionId: '${ROOM}'`])]],
    ['建子代理的 agent 节点', [agentNode('a')]],
  ])('agent 不在：%s当场失败、写明原因，不送', async (_what, node) => {
    const { hub, define, run, anchorOf } = await setup({
      withoutAgent: true,
      doc: { owners: [OWNER] },
      plugins: [authorityPlugin],
    });
    await define(flow(node.join('\n')));
    const out = await run();
    expect(out.status).toBe('failed');
    expect(out.nodes[0].error).toMatch(/^没有 agent 服务，.+请启用 @aalis\/plugin-agent$/);
    expect(hub.delivered).toEqual([]);
    expect(hub.sm.getChildren(anchorOf()!.id)).toEqual([]);
  });
});

describe('停下节点开的那一轮', () => {
  async function pauseTurn(hub: SubagentHub) {
    const { message, settle } = await hub.pending();
    const hold = deferred();
    const paused = { sessionId: message.sessionId, turnId: '', release: hold.resolve };
    settle(() =>
      hub.turn(message.sessionId, 'aborted', {
        message,
        during: async id => {
          paused.turnId = id;
          await hold.promise;
        },
      }),
    );
    return paused;
  }

  it('节点超时：已开的一轮按回合 id 停下，节点失败', async () => {
    const { hub, define, run } = await setup();
    await define(flow(agentNode('a', ['timeoutSeconds: 0.5'])));
    const running = run();
    const paused = await pauseTurn(hub);
    const out = await running;
    expect(out).toMatchObject({ status: 'failed', nodes: [{ id: 'a', status: 'failed' }] });
    expect(out.nodes[0].error).toContain('超时');
    expect(hub.aborted).toEqual([
      { sessionId: paused.sessionId, options: expect.objectContaining({ turnId: paused.turnId }) },
    ]);
    paused.release();
  });

  it('节点超时时那一轮还没开：不再开', async () => {
    const { hub, define, run } = await setup();
    await define(flow(agentNode('a', ['timeoutSeconds: 0.05'])));
    const running = run();
    const { message, settle } = await hub.pending();
    expect((await running).status).toBe('failed');
    const during = vi.fn(async () => {});
    const done = deferred();
    settle(() => hub.turn(message.sessionId, 'aborted', { message, during }).then(() => done.resolve()));
    await done.promise;
    expect(during).not.toHaveBeenCalled();
  });

  it('停用本插件：在跑的运行被打断，节点开的一轮停下', async () => {
    const { hub, define, run } = await setup();
    await define(flow(agentNode('a')));
    const running = run();
    const paused = await pauseTurn(hub);
    await vi.waitFor(() => expect(paused.turnId).not.toBe(''));
    const disabled = hub.app.plugins.disable(subagent.name);
    expect((await running).status).toBe('interrupted');
    expect(hub.aborted).toEqual([
      { sessionId: paused.sessionId, options: expect.objectContaining({ turnId: paused.turnId }) },
    ]);
    paused.release();
    await disabled;
  });
});

describe('并发与预算', () => {
  it('锚会话的树满时 agent 节点等名额，有了名额照常跑', async () => {
    const { hub, define, run, anchorOf } = await setup({ config: { maxConcurrent: 1 } });
    await define(flow(agentNode('a'), agentNode('b')));
    const running = run();
    await hub.deliveryTurn('replied', { reply: '<一>' });
    await hub.deliveryTurn('replied', { reply: '<二>' });
    expect(await running).toMatchObject({ status: 'success' });
    expect(
      hub.sm
        .getChildren(anchorOf()?.id ?? '')
        .map(s => s.name)
        .sort(),
    ).toEqual(['a-1', 'b-1']);
  });

  it('占着名额的节点没建成：排着的接上来', async () => {
    const { hub, define, run, anchorOf } = await setup({ config: { maxConcurrent: 1 } });
    await define(flow(agentNode('a'), agentNode('b')));
    const gate = deferred();
    const building = vi
      .spyOn(hub.host.services.use.get(sessionManager)!, 'createChildSession')
      .mockImplementationOnce(async () => {
        await gate.promise;
        throw new Error('<建不成>');
      });
    const running = run();
    await vi.waitFor(() => expect(building).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setImmediate(resolve));
    gate.resolve();
    await hub.deliveryTurn('replied');
    await running;
    expect(hub.sm.getChildren(anchorOf()?.id ?? '').map(s => s.name)).toEqual(['b-1']);
  });

  it('名额空出时排着的节点按先后开建', async () => {
    const { hub, define, run } = await setup({ config: { maxConcurrent: 1 } });
    await define(flow(agentNode('a'), agentNode('b'), agentNode('c')));
    // 第二次运行时锚会话已在，三个节点按 a、b、c 的先后要名额
    for (let round = 0; round < 2; round++) {
      const running = run();
      for (let i = 0; i < 3; i++) await hub.deliveryTurn('replied');
      expect((await running).status).toBe('success');
    }
    expect(hub.delivered.slice(3).map(({ message }) => hub.sm.getSession(message.sessionId)?.name)).toEqual([
      'a-2',
      'b-2',
      'c-2',
    ]);
  });

  it('工作流页取消运行：等着的与排着的节点都记已取消；名额空出后排着的也不建', async () => {
    const { hub, define, run, anchorOf } = await setup({ config: { maxConcurrent: 1 } });
    const pages = pageHost();
    hub.app.bind({ provide }).provide.use(webuiServer, pages.service);
    await define(flow(agentNode('a'), agentNode('b')));
    const running = run();
    const first = await hub.pending();
    const [{ runId }] = (await hub.call('workflow_get_runs', {}, turnOf(OWNER))).runs;
    expect((await pages.act('workflows', 'cancelRun', { rowKey: runId })).status).toBe(200);
    const out = await running;
    expect(out.status).toBe('cancelled');
    expect(out.nodes.map((node: { error: unknown }) => node.error)).toEqual(['运行已取消', '运行已取消']);
    first.settle(() => hub.turn(first.message.sessionId, 'aborted', { message: first.message }));
    await new Promise(resolve => setImmediate(resolve));
    expect(hub.sm.getChildren(anchorOf()?.id ?? '').map(s => s.id)).toEqual([first.message.sessionId]);
    expect(hub.delivered).toHaveLength(1);
  });

  it('建锚会话期间运行被取消：不建节点子代理', async () => {
    const { hub, define, run, anchorOf } = await setup();
    const pages = pageHost();
    hub.app.bind({ provide }).provide.use(webuiServer, pages.service);
    await define(flow(agentNode('a')));
    const gate = deferred();
    hub.host.events.use.on('session:created', async session => {
      if (session.name === 'zz-flow') await gate.promise;
    });
    const running = run();
    await vi.waitFor(() => expect(anchorOf()).toBeDefined());
    const [{ runId }] = (await hub.call('workflow_get_runs', {}, turnOf(OWNER))).runs;
    expect((await pages.act('workflows', 'cancelRun', { rowKey: runId })).status).toBe(200);
    gate.resolve();
    const out = await running;
    expect(out).toMatchObject({ status: 'cancelled', nodes: [{ id: 'a', status: 'failed', error: '运行已取消' }] });
    expect(hub.sm.getChildren(anchorOf()?.id ?? '')).toEqual([]);
    expect(hub.delivered).toEqual([]);
  });

  it('一次运行的节点子代理连同下面各级算一份预算：合计达到上限时停下，运行按取消收尾，原因写用完预算', async () => {
    const { hub, define, run, anchorOf } = await setup({ config: { maxTokens: 100 } });
    await define(flow(agentNode('a'), agentNode('b')));
    const running = run();
    await vi.waitFor(() => expect(hub.delivered).toHaveLength(2));
    const [a, b] = hub.sm.getChildren(anchorOf()?.id ?? '');
    await hub.usage(a.id, 60);
    expect(hub.aborted).toEqual([]);
    await hub.usage(b.id, 40);
    const out = await running;
    expect(out.status).toBe('cancelled');
    expect(out.error).toBe('节点子代理用完了这次运行的 token 预算');
    expect(hub.aborted.map(call => call.sessionId).sort()).toEqual([a.id, b.id].sort());
  });
});

describe('写了 sessionId 的节点驱动已有会话', () => {
  async function withAuthority(doc: SubagentHubOptions['doc'] = {}) {
    const started = await setup({ doc: { owners: [OWNER], ...doc }, plugins: [authorityPlugin] });
    const manager = started.hub.app.bind({ authority }).authority.use as AuthorityManager;
    return { ...started, manager };
  }
  const toRoom = agentNode('a', [`sessionId: '${ROOM}'`, 'out: r']);
  const sendRoom = ['  - id: s', '    type: send-message', `    sessionId: '${ROOM}'`, '    content: <消息>'].join(
    '\n',
  );

  it.each([
    '{{outputs.data}}',
    '  {{outputs.data}}  ',
  ])('上游静默后正文 %s 只剩空白，传话节点失败且不派发', async content => {
    const { hub, define, run } = await withAuthority();
    await define(flow(agentNode('a', ['out: data']), sendRoom.replace('<消息>', `"${content}"\n    deps: [a]`)));
    const running = run();
    await hub.deliveryTurn('silent');
    expect(await running).toMatchObject({
      status: 'failed',
      nodes: [{ status: 'success' }, { status: 'failed', error: expect.stringContaining('content 插值后为空') }],
    });
    expect(hub.delivered).toHaveLength(1);
  });

  it('发消息的节点在建立锚会话期间取消时不送达', async () => {
    const { hub, define, run } = await withAuthority();
    const gate = deferred();
    const created = deferred();
    hub.host.events.use.on('session:created', async session => {
      if (session.name !== 'zz-flow') return;
      created.resolve();
      await gate.promise;
    });
    await define(flow(sendRoom));
    const running = run();
    await created.promise;
    let removed = false;
    const removing = hub.call('workflow_remove', { id: 'zz-flow' }, turnOf(OWNER)).then(() => {
      removed = true;
    });
    await hub.tick();
    const premature = removed;
    gate.resolve();
    await removing;
    expect(premature).toBe(false);
    expect((await running).status).toBe('cancelled');
    expect(hub.delivered).toHaveLength(0);
  });

  it.each([true, false])('超时发生在建会话期间不再派发，也不保留刚建的子代理（指名会话 %s）', async targeted => {
    const { hub, define, run, anchorOf } = await withAuthority();
    hub.host.events.use.on('session:created', async session => {
      if ((session.name === 'zz-flow') === targeted) await new Promise(resolve => setTimeout(resolve, 35));
    });
    const extra = ['timeoutSeconds: 0.01'];
    if (targeted) extra.push(`sessionId: '${ROOM}'`);
    await define(flow(agentNode('a', extra)));
    expect((await run()).status).toBe('failed');
    expect(hub.delivered).toEqual([]);
    await vi.waitFor(() => expect(hub.sm.getChildren(anchorOf()!.id)).toEqual([]));
  });

  it('工作流不能指名把消息送进锚会话', async () => {
    const { hub, define, run } = await withAuthority();
    const anchor = await hub.sm.createSession({ name: '另一项', metadata: { subagent: { workflow: 'other' } } });
    await define(flow(sendRoom.replace(ROOM, anchor.id)));
    expect((await run()).status).toBe('failed');
    expect(hub.delivered).toHaveLength(0);
  });

  it('owner 定义、owner 启动：照常送进去；send-message 不等，agent 节点等那一轮的回复', async () => {
    const { hub, define, run } = await withAuthority();
    await define(flow(sendRoom));
    expect((await run()).status).toBe('success');
    await hub.dropDelivery();
    await define(flow(toRoom));
    const running = run();
    await hub.deliveryTurn('replied', { reply: '<群里的回复>' });
    expect(await running).toMatchObject({ status: 'success' });
    expect(hub.delivered.map(d => [d.message.sessionId, d.message.source, d.message.people])).toEqual([
      [ROOM, 'subagent:message', [OWNER]],
      [ROOM, 'subagent:message', [OWNER]],
    ]);
  });

  it('定义者是群友、owner 启动：运行身份过不了 session_send 的门槛，节点失败、不送', async () => {
    const { hub, define, run } = await withAuthority();
    await define(flow(toRoom), MEMBER);
    const out = await run();
    expect(out).toMatchObject({ status: 'failed', nodes: [{ id: 'a', status: 'failed' }] });
    expect(out.nodes[0].error).toContain('只限 owner');
    await define(flow(sendRoom), MEMBER);
    expect((await run()).status).toBe('failed');
    expect(hub.delivered).toEqual([]);
  });

  it('owner 把 tool:session_send 调低到 2 级：2 级的定义者定义的照常送', async () => {
    const { hub, define, run, manager } = await withAuthority({
      authorityOverrides: { 'tool:session_send': { level: 2 } },
    });
    manager.setUserLevel(MEMBER, 2);
    await define(flow(sendRoom), MEMBER);
    expect((await run()).status).toBe('success');
    expect(hub.delivered.map(d => d.message.people)).toEqual([[MEMBER]]);
  });

  it('权限服务不在：判不了运行身份够不够，节点失败、不送', async () => {
    const { hub, define, run } = await setup();
    await define(flow(sendRoom));
    const out = await run();
    expect(out.status).toBe('failed');
    expect(toSource(out.nodes[0].error)).toContain('没有权限服务');
    expect(hub.delivered).toEqual([]);
  });

  it('agent 节点指向发起这次运行的会话：立即失败，不送', async () => {
    const { hub, define, run } = await withAuthority();
    await define(flow(agentNode('a', [`sessionId: '${CALLER}'`])));
    const out = await run();
    expect(toSource(out.nodes[0].error)).toContain('发起这次运行的会话');
    expect(hub.delivered).toEqual([]);
  });
});
