import { expect, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { type ReachService, reach } from '../../packages/api-reach/src/index.js';
import { type SessionFieldReader, sessionFields } from '../../packages/api-session-settings/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import type { RegisteredTool, ToolCallRequest, ToolService, ToolSwitches } from '../../packages/api-tools/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import {
  type ConfigDocument,
  config,
  definePlugin,
  logger,
  optional,
  ownHostConfig,
  type PluginDefinition,
  provide,
} from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import { defineConfig } from '../../packages/schema-config/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { idleGateway } from './gateway.js';
import { memoryStorage } from './memory-files.js';
import { passingReach } from './reach.js';
import { ALL, SCHEMA, startSettings } from './session-settings.js';
import { type RequestDraft, toolContext } from './tool-call.js';

// ════════════════════════════════════════════════════════════
// 子代理插件的测试台：真的会话管理与会话设置（startSettings）装上子代理插件。
// - zz-tools 是工具服务的替身：记下登记的工具（含权限声明），按名字调处理器，经它执行的（工作流的 tool 节点）记在 executed 里；
//   与工具插件一样声明按会话字段「工具分组」（enabledToolGroups，没设时全开）与「单个工具的开关」（toolSwitches），会话选的工具
//   按它们读；getAll 只列 listed 给的登记；
// - zz-agent 是 agent 的替身：与 agent 一样声明 SCHEMA 那几项，assignModel 经自己的读取器写本会话层（可让它抛错），记下 abort，
//   idle 在这个会话没有在跑的一轮、也没有用例放进 queuedInputs 的排着的输入时落定；clearing 直接跑清理；
// - zz-gateway 是网关的替身：收下送达，等用例让它落定：执行完它开的那一轮（在送达它的那次调用的异步上下文里跑，与 agent 一样），
//   或不开轮就落定；
// - 存储是内存里的（files，按完整地址存），内容目录 self:/subagent/ 下可以预置文件，touch 通知目录变了，holdReads 让列目录列完
//   之后停住，failList 让列目录抛错，holdWrites 让写文件写进之前停住；本机路径是 /zz-data/<根>/<路径>；
// - 定时引擎是真的；给了 reach 时由一个插件提供触及服务；
// - 回合按 agent 的顺序在 agent:turn:before 的 next 里执行完毕、发 agent:turn:after；网关收下的通知记在 notices 里、当场落定。
// ════════════════════════════════════════════════════════════

export const typeFile = (head: string[], body: string) => ['---', ...head, '---', body, ''].join('\n');

type Outcome = HookContextMap['agent:turn:after']['outcome'];

const TOOLS_SCHEMA = defineConfig({
  enabledToolGroups: {
    type: 'multiselect',
    label: '工具分组',
    allowCustom: true,
    session: { appliesTo: ALL, prominence: 'common', unset: '<全开>' },
  },
  toolSwitches: {
    type: 'map',
    label: '单个工具的开关',
    default: {},
    session: { appliesTo: ALL, prominence: 'advanced' },
  },
});

export interface SubagentHubOptions {
  doc?: Partial<ConfigDocument>;
  /** 子代理插件的配置（写进文档） */
  config?: Record<string, unknown>;
  /** 不装会话设置 */
  withoutSettings?: boolean;
  /** zz-agent 只声明字段、不提供 agent 服务 */
  withoutAgent?: boolean;
  /** 不装网关 */
  withoutGateway?: boolean;
  /** assignModel 抛错 */
  assignFails?: boolean;
  plugins?: PluginDefinition[];
  /** 会话表里预置的房间（旧写法 id → 名字），见 rooms 测试件的 seedRooms */
  rooms?: Record<string, string | undefined>;
  /** 内容目录 self:/subagent/ 下预置的文件：相对路径 → 文本 */
  files?: Record<string, string>;
  /** 另外预置的文件：完整地址 → 文本 */
  uris?: Record<string, string>;
  /** 触及服务 */
  reach?: ReachService;
  /** 工具服务替身的 getAll 列的登记 */
  listed?: ReturnType<ToolService['getAll']>;
}

/** 提供触及服务的插件 */
const reachPlugin = (service: ReachService) =>
  definePlugin({ name: 'zz-reach', uses: { provide }, apply: ({ provide }) => void provide.use(reach, service) });

export async function startSubagentHub(opts: SubagentHubOptions = {}) {
  const registered = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
  /** 经 zz-tools 执行的调用 */
  const executed: Array<{ name: string; args: Record<string, unknown>; request: ToolCallRequest }> = [];
  let toolsReader: SessionFieldReader<typeof TOOLS_SCHEMA> | undefined;
  const toolsPlugin = definePlugin({
    name: 'zz-tools',
    configSchema: TOOLS_SCHEMA,
    uses: { provide, sessionFields: optional(sessionFields), document: optional(ownHostConfig), config, logger },
    apply: caps => {
      const reader = caps.sessionFields.use.fields(TOOLS_SCHEMA, caps);
      toolsReader = reader;
      caps.provide.use(tools, {
        register(tool: Omit<RegisteredTool, 'pluginName'>) {
          registered.set(tool.definition.function.name, tool);
          return () => void registered.delete(tool.definition.function.name);
        },
        registerGroup: () => () => {},
        selectionOf: (sessionId: string) => {
          const values = reader.get(sessionId);
          return { groups: values.enabledToolGroups ?? ['*'], switches: values.toolSwitches as ToolSwitches };
        },
        getAll: () => opts.listed ?? [],
        aliasesOf: (name: string) => (opts.listed ?? []).filter(tool => tool.name === name).map(tool => tool.alias),
        async execute(name: string, args: Record<string, unknown>, request: ToolCallRequest) {
          executed.push({ name, args, request });
          const tool = registered.get(name);
          if (!tool) throw new Error(`工具 ${name} 未登记`);
          const out = await tool.handler(args, {
            ...request,
            approveFor: async () => ({ ok: true }),
          } as never);
          return typeof out === 'string' ? { content: out } : out;
        },
      } as never);
    },
  });
  const files = new Map<string, string | Uint8Array>([
    ...Object.entries(opts.files ?? {}).map(([path, text]): [string, string] => [`self:/subagent/${path}`, text]),
    ...Object.entries(opts.uris ?? {}),
  ]);
  const watchers = new Set<() => void>();
  /** 列目录列完之后等它落定才返回（holdReads） */
  let readGate: Promise<void> | undefined;
  /** 列目录抛的错（failList） */
  let listError: Error | undefined;
  /** 写文件等它落定才写进 files（holdWrites） */
  let writeGate: Promise<void> | undefined;
  const memory = memoryStorage(files);
  const storagePlugin = definePlugin({
    name: 'zz-storage',
    uses: { provide },
    apply: ({ provide }) => {
      provide.use(storage, {
        ...memory,
        list: async (uri: string) => {
          if (listError) throw listError;
          const listed = memory.list(uri);
          await readGate;
          return listed;
        },
        writeFile: async (uri: string, data: string | Buffer) => {
          await writeGate;
          return memory.writeFile(uri, data);
        },
        mkdir: async () => {},
        resolveLocalPath: async (uri: string) => `/zz-data/${uri.replace(':/', '/')}`,
        watch: (_uri: string, listener: () => void) => {
          watchers.add(listener);
          return () => void watchers.delete(listener);
        },
      } as never);
    },
  });
  /** 依次记下 assign（指定模型）与 deliver（送达），看先后 */
  const order: string[] = [];
  /** agent 停下回合的调用 */
  const aborted: Array<{ sessionId: string; options?: Record<string, unknown> }> = [];
  /** 等着各会话空闲的 idle */
  const idles = new Map<string, Array<() => void>>();
  /** 有一轮在跑的会话 */
  const running = new Set<string>();
  /** agent 那边还有排着的输入、没开轮的会话（用例加减） */
  const queuedInputs = new Set<string>();
  /** 会话空闲了：放行等着的 idle */
  const idled = (sessionId: string) => {
    if (running.has(sessionId) || queuedInputs.has(sessionId)) return;
    for (const done of idles.get(sessionId) ?? []) done();
    idles.delete(sessionId);
  };
  let agentReader: SessionFieldReader<typeof SCHEMA> | undefined;
  const agentPlugin = definePlugin({
    name: 'zz-agent',
    configSchema: SCHEMA,
    uses: { provide, sessionFields: optional(sessionFields), document: optional(ownHostConfig), config, logger },
    apply: caps => {
      const reader = caps.sessionFields.use.fields(SCHEMA, caps);
      agentReader = reader;
      if (opts.withoutAgent) return;
      caps.provide.use(agent, {
        async assignModel(sessionId: string, model: { provider: string; model: string }) {
          order.push(`assign ${sessionId}`);
          if (opts.assignFails) throw new Error('<写不进>');
          await reader.set(sessionId, 'llm', model);
        },
        async clearing(_sessionIds: readonly string[] | undefined, clear: () => Promise<unknown>) {
          await clear();
        },
        abort(sessionId: string, options?: Record<string, unknown>) {
          aborted.push({ sessionId, options });
          return running.has(sessionId);
        },
        async idle(sessionId: string) {
          if (!running.has(sessionId) && !queuedInputs.has(sessionId)) return;
          const done = deferred();
          idles.set(sessionId, [...(idles.get(sessionId) ?? []), done.resolve]);
          return done.promise;
        },
      } as never);
    },
  });
  const fieldsOf = {
    /** zz-agent 的读取器 */
    agent(): SessionFieldReader<typeof SCHEMA> {
      if (!agentReader) throw new Error('zz-agent 没有激活');
      return agentReader;
    },
    /** zz-tools 的读取器 */
    tools(): SessionFieldReader<typeof TOOLS_SCHEMA> {
      if (!toolsReader) throw new Error('zz-tools 没有激活');
      return toolsReader;
    },
  };
  /** 网关收下的结果与空闲通知，当场落定 */
  const notices: IncomingMessage[] = [];
  /** 网关收下、还没落定的送达：用例交给它这一条怎么落定（跑一轮或直接落定） */
  const ingressed: Array<{ message: IncomingMessage; settle: (run: () => Promise<unknown>) => void }> = [];
  /** 送达的消息，各带送达那一刻读到的会话设置 */
  const delivered: Array<{ message: IncomingMessage; settings?: Record<string, unknown> }> = [];
  const gatewayPlugin = definePlugin({
    name: 'zz-gateway',
    uses: { provide },
    apply: ({ provide }) => {
      provide.use(gateway, {
        ...idleGateway,
        async ingressMessage(message: IncomingMessage) {
          if (message.hostNotice) return void notices.push(message);
          order.push(`deliver ${message.sessionId}`);
          delivered.push({
            message,
            settings: opts.withoutSettings ? undefined : { ...fieldsOf.agent().get(message.sessionId) },
          });
          const next = deferred<() => Promise<unknown>>();
          ingressed.push({ message, settle: next.resolve });
          await (await next.promise)();
        },
      });
    },
  });
  const started = await startSettings({
    doc: { ...opts.doc, plugins: { ...opts.doc?.plugins, [subagent.name]: opts.config ?? {} } },
    settings: !opts.withoutSettings,
    rooms: opts.rooms,
    first: [
      storagePlugin,
      cronEnginePlugin,
      ...(opts.reach ? [reachPlugin(opts.reach)] : []),
      ...(opts.withoutGateway ? [] : [gatewayPlugin]),
    ],
    plugins: [...(opts.plugins ?? []), subagent],
    fields: [agentPlugin, toolsPlugin],
  });
  const host = started.app.bind({ hooks, contributions });

  /** 在 ctx 里调一个工具，回原样的结果文本 */
  const raw = async (name: string, args: Record<string, unknown>, ctx: RequestDraft) => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`工具 ${name} 未登记`);
    const out = await tool.handler(args, toolContext(ctx));
    return typeof out === 'string' ? out : out.content;
  };
  const call = async (name: string, args: Record<string, unknown>, ctx: RequestDraft) =>
    JSON.parse(await raw(name, args, ctx));

  let turns = 0;
  /**
   * 一个会话跑一轮：按 agent 的顺序，整轮在 agent:turn:before 的 next 里，结束时发 agent:turn:after。during 在这一轮结束前跑、
   * 收这一轮的回合 id；reply 是结局为 replied 时的回复；message 改这一轮那条输入。返回这一轮的默认动作有没有执行
   */
  const turn = async (
    sessionId: string,
    outcome: Outcome = 'replied',
    {
      error,
      during,
      reply = '<结果>',
      message: patch = {},
    }: {
      error?: string;
      during?: (turnId: string) => Promise<unknown>;
      reply?: string;
      message?: Partial<IncomingMessage>;
    } = {},
  ) => {
    // 送达开的一轮收到的就是送出去的那个对象
    const message: IncomingMessage = Object.assign(patch, { content: '<话>', sessionId, platform: 'webui', ...patch });
    const turnId = `t${++turns}`;
    let ran = false;
    running.add(sessionId);
    await host.hooks.use.run('agent:turn:before', { turnId, sessionId, inputs: [{ message }] }, async () => {
      ran = true;
      await during?.(turnId);
      await host.hooks.use.run('agent:turn:after', {
        inputs: [{ message }],
        reply: outcome === 'replied' ? reply : '',
        outcome,
        ...(error === undefined ? {} : { error }),
        sessionId,
        turnId,
      });
    });
    running.delete(sessionId);
    idled(sessionId);
    return ran;
  };

  /** 网关最早收下、还没落定的那条送达 */
  const pending = async () => {
    await vi.waitFor(() => expect(ingressed.length).toBeGreaterThan(0));
    return ingressed.shift() as (typeof ingressed)[number];
  };
  /** 让出到微任务都执行完：送达落定之后的收尾（结果交回、忙闲）在网关的调用返回之后的几拍里 */
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  /** 最早那条送达开一轮（在送达它的那次调用里执行完毕），执行完毕它才落定，等落定的收尾做完；返回这一轮的默认动作有没有执行 */
  const deliveryTurn = async (outcome: Outcome = 'replied', options: Parameters<typeof turn>[2] = {}) => {
    const { message, settle } = await pending();
    const ran = deferred<boolean>();
    settle(() => turn(message.sessionId, outcome, { ...options, message }).then(ran.resolve, ran.reject));
    const result = await ran.promise;
    await tick();
    return result;
  };
  /** 最早那条送达不开轮就落定（在网关相位被挡下或被放掉），等落定的收尾做完 */
  const dropDelivery = async () => {
    (await pending()).settle(async () => {});
    await tick();
  };

  /** 这个会话的类型提示词（agent:prompt 里本插件的那一份交的料） */
  const typePrompt = async (sessionId: string) => {
    const entry = host.contributions.use.collect('agent:prompt').find(each => each.key.startsWith(subagent.name));
    return entry?.spec.build({ sessionId, inputs: [], dryRun: false, tools: new Set(), messages: [] });
  };

  /** 内容目录里的文件变了：写进存储并通知监听 */
  const touch = (changes: Record<string, string | undefined>) => {
    for (const [path, text] of Object.entries(changes)) {
      if (text === undefined) files.delete(`self:/subagent/${path}`);
      else files.set(`self:/subagent/${path}`, text);
    }
    for (const watcher of watchers) watcher();
  };
  /** 之后的列目录列完就停住（返回的是那一刻的目录），直到调返回的放行 */
  const holdReads = () => {
    const gate = deferred();
    readGate = gate.promise;
    return () => {
      readGate = undefined;
      gate.resolve();
    };
  };

  /** 之后的列目录都抛这个错；不给即恢复 */
  const failList = (err?: Error) => {
    listError = err;
  };

  /** 之后的写文件写进之前停住，直到调返回的放行 */
  const holdWrites = () => {
    const gate = deferred();
    writeGate = gate.promise;
    return () => {
      writeGate = undefined;
      gate.resolve();
    };
  };

  return {
    ...started,
    registered,
    fieldsOf,
    order,
    aborted,
    idled,
    queuedInputs,
    delivered,
    notices,
    raw,
    call,
    turn,
    pending,
    deliveryTurn,
    dropDelivery,
    tick,
    typePrompt,
    touch,
    holdReads,
    failList,
    holdWrites,
    files,
    storedRuns: () => String(files.get('pluginData:/subagent/workflow-runs.json')),
    usage: (sessionId: string, inputTokens: number, outputTokens = 0) =>
      started.host.events.use.emit('llm:usage', {
        provider: 'p',
        model: 'm',
        sessionId,
        startedAt: 0,
        inputTokens,
        outputTokens,
      }),
    executed,
  };
}

export type SubagentHub = Awaited<ReturnType<typeof startSubagentHub>>;

export async function startWorkflowSession(name: string, opts: SubagentHubOptions = {}) {
  const h = await startSubagentHub({ reach: passingReach, ...opts });
  const root = await h.sm.createSession({ name }, { createdFrom: 'webui' });
  const ctx = { sessionId: root.id, platform: 'webui', userId: 'console', inbound: {}, turnId: 'tp' };
  const call = (tool: string, args: Record<string, unknown> = {}) => h.call(tool, args, ctx);
  return { h, root, ctx, call };
}
