import { describe, expect, it } from 'vitest';
import type { ExecutionGuardContext } from '../../packages/api-authority/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import type { Notice } from '../../packages/api-webui/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { BackgroundTasks, DEFAULT_LIMITS } from '../../packages/plugin-tools/src/background.js';
import { ToolRegistry } from '../../packages/plugin-tools/src/tools.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { NO_MEMORY } from '../fixtures/tool-registry.js';

// ════════════════════════════════════════════════════════════
// 执行器的申请参数 `_approval`：按声明可能要人批的工具（门槛高于默认等级，或声明了确认）与声明了 touches 的工具（碰的有在范围外的
// 就要人批）发给模型的参数表里补上它；调用里的这一项一律先取走，原因交给守卫、不交给处理函数；格式不对回正确写法；工具自己的参数表里
// 有它的登记不生效，告警并在「需要处理」里列出。
// 起命令的工具（声明了 sandboxed）的 `_approval` 另有 request（出沙箱的申请）：核对写法后经调用上下文的 escape 交给处理函数，
// 原样交给守卫（没写原因时示例照它填）。
// ════════════════════════════════════════════════════════════

const USAGE = '_approval 的写法："_approval": {"reason": "<为什么要这样做>"}';
const SANDBOXED_USAGE =
  '_approval 的写法："_approval": {"reason": "<为什么要这样做>"}；命令要出沙箱时另写 "request": {"host": true} 或 {"read": ["<路径>"], "write": ["<路径>"], "network": true}（写要的几项）';
const OPEN = { level: 0, confirm: false } as const;
const CONFIRM = { level: 0, confirm: true } as const;

/** 直接构造的工具注册表：记下告警与发出的提示（连同撤没撤），守卫记下它拿到的参数与原因、一律放行 */
function setup() {
  const warnings: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: message => void warnings.push(String(message)),
    error() {},
    child: () => logger,
  };
  const tasks = new BackgroundTasks({
    logger,
    events: { emit: async () => {} },
    limits: () => DEFAULT_LIMITS,
    signal: new AbortController().signal,
    gateway: { present: true },
    memory: NO_MEMORY,
  });
  const notices: Array<{ notice: Notice; cleared: boolean }> = [];
  const tools = new ToolRegistry(
    logger,
    tasks,
    () => ({ groups: [], switches: {} }),
    notice => {
      const entry = { notice, cleared: false };
      notices.push(entry);
      return {
        clear() {
          entry.cleared = true;
        },
      };
    },
    () => undefined,
    () => {},
    () => (_capability, declared) => declared,
  );
  const guarded: Array<Pick<ExecutionGuardContext, 'args' | 'reason' | 'given'>> = [];
  tools.setExecutionGuard(async ({ args, reason, given }) => {
    guarded.push({ args, reason, given });
    return { ok: true };
  });
  const handled: Array<Record<string, unknown>> = [];
  /** 处理函数每次收到的出沙箱申请 */
  const escapes: unknown[] = [];
  const register = (name: string, extra: Partial<RegisteredTool> = {}, properties: Record<string, unknown> = {}) =>
    tools.register(
      {
        policy: OPEN,
        definition: {
          type: 'function',
          function: { name, description: name, parameters: { type: 'object', properties } },
        },
        handler: async (args, callCtx) => {
          handled.push(args);
          escapes.push(callCtx.escape);
          return 'ran';
        },
        ...extra,
      },
      '@test/probe',
      '@test/probe',
    );
  const params = (name: string) =>
    tools.getDefinitions().find(definition => definition.function.name === name)?.function.parameters.properties;
  const ctx = toolRequest({ sessionId: 's', platform: 'test', userId: 'u' });
  const run = (name: string, args: Record<string, unknown>) => tools.execute(name, args, ctx);
  return { tools, warnings, notices, guarded, handled, escapes, register, params, run };
}

describe('发给模型的参数表', () => {
  it('门槛高于默认等级、声明了确认、没写声明的工具补上 `_approval`（reason 必填、不许别的项）；人人可用、不确认的不补，后台任务工具都是这样', async () => {
    const s = setup();
    s.register('t_open', {}, { x: { type: 'string' } });
    s.register('t_level', { policy: { level: 1, confirm: false } });
    s.register('t_confirm', { policy: CONFIRM }, { x: { type: 'string' } });
    s.register('t_undeclared', { policy: undefined });
    s.register('t_background', { background: {} });
    expect(Object.keys(s.params('t_open') ?? {})).toEqual(['x']);
    expect(s.params('t_level')?._approval).toEqual({
      type: 'object',
      description: expect.any(String),
      properties: { reason: { type: 'string' } },
      required: ['reason'],
      additionalProperties: false,
    });
    expect(Object.keys(s.params('t_confirm') ?? {})).toEqual(['x', '_approval']);
    expect(s.params('t_undeclared')).toHaveProperty('_approval');
    const taskTools = ['background_list', 'background_output', 'background_wait', 'background_stop'];
    expect(taskTools.filter(name => '_approval' in (s.params(name) ?? {}))).toEqual([]);
  });

  it('声明了 touches 的工具人人可用、不确认也补上 `_approval`：这次碰的有在范围外的就要人批', () => {
    const s = setup();
    s.register('t_touches', { touches: ['session:read'] }, { x: { type: 'string' } });
    expect(Object.keys(s.params('t_touches') ?? {})).toEqual(['x', '_approval']);
    expect(s.params('t_touches')?._approval).toMatchObject({ required: ['reason'], additionalProperties: false });
  });
});

describe('调用里的 `_approval`', () => {
  it('一律先取走：处理函数与守卫拿到的参数里没有它，声明里没补它的工具也一样；原因去掉首尾空白交给守卫，空白或没写 reason 的不交', async () => {
    const s = setup();
    s.register('t_open', {}, { x: { type: 'string' } });
    s.register('t_confirm', { policy: CONFIRM }, { x: { type: 'string' } });
    const given = [
      { x: '1', _approval: { reason: '  要清缓存 ' } },
      { x: '2', _approval: { reason: '写了也收' } },
      { x: '3', _approval: { reason: '   ' } },
      { x: '4', _approval: {} },
      { x: '5' },
    ];
    for (const [i, call] of given.entries()) await s.run(i === 1 ? 't_open' : 't_confirm', call);
    const args = ['1', '2', '3', '4', '5'].map(x => ({ x }));
    expect(s.handled).toEqual(args);
    expect(s.guarded).toEqual([
      { args: args[0], reason: '要清缓存', given: given[0] },
      { args: args[1], reason: '写了也收', given: given[1] },
      ...[2, 3, 4].map(i => ({ args: args[i], given: given[i] })),
    ]);
  });

  it.each<[string, unknown]>([
    ['字符串', '要清缓存'],
    ['数组', ['要清缓存']],
    ['空数组', []],
    ['null', null],
    ['reason 不是字符串', { reason: 1 }],
    ['多了别的项', { reason: '要清缓存', approver: 'owner' }],
  ])('格式不对（%s）：回正确写法，不过守卫、不执行', async (_name, approval) => {
    const s = setup();
    s.register('t_confirm', { policy: CONFIRM });
    const { content } = await s.run('t_confirm', { _approval: approval });
    expect(JSON.parse(content)).toEqual({ error: USAGE });
    expect(s.guarded).toEqual([]);
    expect(s.handled).toEqual([]);
  });
});

describe('处理函数交判定时带的原因', () => {
  it.each([
    ['直接跑', {}],
    ['可转后台的', { background: {} }],
  ])('%s：调用里没写原因的交给守卫用它，写了的用写的', async (_name, extra) => {
    const s = setup();
    s.register('t_touches', {
      touches: ['local:write'],
      ...extra,
      handler: async (_args, ctx) => String((await ctx.approveFor([{ ok: true, inRange: true }], '跑完才查出')).ok),
    });
    for (const given of [{}, { _approval: { reason: '要它' } }])
      expect((await s.run('t_touches', given)).content).toBe('true');
    expect(s.guarded.map(({ reason }) => reason)).toEqual(['跑完才查出', '要它']);
  });
});

describe('参数表里自己有 `_approval` 的工具', () => {
  it('登记不生效：告警，「需要处理」里列出一条错误（按登记方与工具名），撤回这个登记时撤掉', async () => {
    const s = setup();
    const off = s.register('t_clash', {}, { _approval: { type: 'string' } });
    expect(s.params('t_clash')).toBeUndefined();
    expect(JSON.parse((await s.run('t_clash', {})).content).error).toContain('未找到');
    expect(s.warnings.filter(warning => warning.includes('保留参数 _approval'))).toHaveLength(1);
    expect(s.notices.map(({ notice, cleared }) => ({ id: notice.id, level: notice.level, cleared }))).toEqual([
      { id: 'reserved-param:@test/probe:t_clash', level: 'error', cleared: false },
    ]);
    const [{ notice }] = s.notices;
    expect(toSource(notice.title)).toContain('t_clash');
    expect(toSource(notice.detail ?? '')).toContain('@test/probe');
    off();
    expect(s.notices[0].cleared).toBe(true);
  });
});

describe('起命令的工具的出沙箱申请 `_approval.request`', () => {
  it('声明了 sandboxed 的补上带 request 的 `_approval`（reason 仍必填）；没声明的没有 request', () => {
    const s = setup();
    s.register('t_cmd', { policy: { level: 'owner', inScope: 0, confirm: false }, sandboxed: true });
    s.register('t_level', { policy: { level: 1, confirm: false } });
    const approval = s.params('t_cmd')?._approval as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(approval.properties)).toEqual(['reason', 'request']);
    expect(approval.required).toEqual(['reason']);
    expect(Object.keys((s.params('t_level')?._approval as typeof approval).properties)).toEqual(['reason']);
  });

  it('request 经调用上下文的 escape 交给处理函数，没写 request 的没有 escape；守卫另收到模型写的整份参数', async () => {
    const s = setup();
    s.register('t_cmd', { sandboxed: true }, { x: { type: 'string' } });
    const request = { host: true, read: ['/zz/a'], write: ['b'], network: true };
    await s.run('t_cmd', { x: '1', _approval: { reason: '要装依赖', request } });
    await s.run('t_cmd', { x: '2', _approval: { request: { network: true } } });
    await s.run('t_cmd', { x: '3' });
    expect(s.handled).toEqual([{ x: '1' }, { x: '2' }, { x: '3' }]);
    expect(s.escapes).toEqual([request, { network: true }, undefined]);
    expect(s.guarded).toEqual([
      { args: { x: '1' }, reason: '要装依赖', given: { x: '1', _approval: { reason: '要装依赖', request } } },
      { args: { x: '2' }, given: { x: '2', _approval: { request: { network: true } } } },
      { args: { x: '3' }, given: { x: '3' } },
    ]);
  });

  it('可转后台的起命令的工具（经后台任务跑）同样收到 escape', async () => {
    const s = setup();
    s.register('t_cmd_bg', { sandboxed: true, background: {} });
    await s.run('t_cmd_bg', { _approval: { request: { write: ['/zz/out'] } } });
    expect(s.escapes).toEqual([{ write: ['/zz/out'] }]);
  });

  it.each<[string, unknown]>([
    ['不是对象', 'host'],
    ['空的', {}],
    ['host 不是 true', { host: false }],
    ['network 不是 true', { network: 'yes' }],
    ['路径不是数组', { read: '/zz/a' }],
    ['路径是空数组', { write: [] }],
    ['路径里有空串', { read: [''] }],
    ['多了别的项', { host: true, all: true }],
  ])('request 写错（%s）：回正确写法，不过守卫、不执行', async (_name, request) => {
    const s = setup();
    s.register('t_cmd', { sandboxed: true });
    const { content } = await s.run('t_cmd', { _approval: { reason: '要装依赖', request } });
    expect(JSON.parse(content)).toEqual({ error: SANDBOXED_USAGE });
    expect(s.guarded).toEqual([]);
    expect(s.handled).toEqual([]);
  });

  it('没声明 sandboxed 的工具写了 request：回只有 reason 的写法', async () => {
    const s = setup();
    s.register('t_confirm', { policy: CONFIRM });
    const { content } = await s.run('t_confirm', { _approval: { reason: '要清缓存', request: { host: true } } });
    expect(JSON.parse(content)).toEqual({ error: USAGE });
    expect(s.handled).toEqual([]);
  });
});
