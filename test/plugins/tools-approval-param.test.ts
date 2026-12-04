import { describe, expect, it } from 'vitest';
import type { ExecutionGuardContext } from '../../packages/api-authority/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import type { Notice } from '../../packages/api-webui/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { BackgroundTasks, DEFAULT_LIMITS } from '../../packages/plugin-tools/src/background.js';
import { ToolRegistry } from '../../packages/plugin-tools/src/tools.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { toolRequest } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// 执行器的申请参数 `_approval`：按声明可能要人批的工具（门槛高于默认等级，或声明了确认）发给模型的参数表里补上它；调用里的这一项
// 一律先取走，原因交给守卫、不交给处理函数；格式不对回正确写法；工具自己的参数表里有它的登记不生效，告警并在「需要处理」里列出。
// ════════════════════════════════════════════════════════════

const USAGE = '_approval 的写法："_approval": {"reason": "<为什么要这样做>"}';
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
    limits: DEFAULT_LIMITS,
    signal: new AbortController().signal,
    gateway: { present: true },
  });
  const notices: Array<{ notice: Notice; cleared: boolean }> = [];
  const tools = new ToolRegistry(
    logger,
    tasks,
    () => [],
    notice => {
      const entry = { notice, cleared: false };
      notices.push(entry);
      return {
        clear() {
          entry.cleared = true;
        },
      };
    },
  );
  const guarded: Array<Pick<ExecutionGuardContext, 'args' | 'reason'>> = [];
  tools.setExecutionGuard(async ({ args, reason }) => {
    guarded.push({ args, reason });
    return { ok: true };
  });
  const handled: Array<Record<string, unknown>> = [];
  const register = (name: string, extra: Partial<RegisteredTool> = {}, properties: Record<string, unknown> = {}) =>
    tools.register(
      {
        policy: OPEN,
        definition: {
          type: 'function',
          function: { name, description: name, parameters: { type: 'object', properties } },
        },
        handler: async args => {
          handled.push(args);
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
  return { tools, warnings, notices, guarded, handled, register, params, run };
}

describe('发给模型的参数表', () => {
  it('门槛高于默认等级、声明了确认、没写声明的工具补上 `_approval`（reason 必填、不许别的项）；人人可用、不确认的不补；后台任务工具里只有要确认的 background_stop 补', async () => {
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
    expect(taskTools.filter(name => '_approval' in (s.params(name) ?? {}))).toEqual(['background_stop']);
  });
});

describe('调用里的 `_approval`', () => {
  it('一律先取走：处理函数与守卫拿到的参数里没有它，声明里没补它的工具也一样；原因去掉首尾空白交给守卫，空白或没写 reason 的不交', async () => {
    const s = setup();
    s.register('t_open', {}, { x: { type: 'string' } });
    s.register('t_confirm', { policy: CONFIRM }, { x: { type: 'string' } });
    await s.run('t_confirm', { x: '1', _approval: { reason: '  要清缓存 ' } });
    await s.run('t_open', { x: '2', _approval: { reason: '写了也收' } });
    await s.run('t_confirm', { x: '3', _approval: { reason: '   ' } });
    await s.run('t_confirm', { x: '4', _approval: {} });
    await s.run('t_confirm', { x: '5' });
    const args = ['1', '2', '3', '4', '5'].map(x => ({ x }));
    expect(s.handled).toEqual(args);
    expect(s.guarded).toEqual([
      { args: args[0], reason: '要清缓存' },
      { args: args[1], reason: '写了也收' },
      ...args.slice(2).map(a => ({ args: a })),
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
