import { describe, expect, it } from 'vitest';
import {
  type AuthorityService,
  type AuthorizeRequest,
  type ExecutionGuardContext,
  hashedName,
  type OperationPolicy,
  thresholdRank,
} from '../../packages/api-authority/src/index.js';
import type { Command } from '../../packages/api-commands/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';

// ════════════════════════════════════════════════════════════
// 同名的指令按位次叠放，栈顶那层用原名；每一层另有一个只指它的写法 alias（名字加按登记方实例 id 算的 hash，点路径的落在末段），
// 被压住的那层以它露出：能敲、帮助里另列一行、清单里另列一项。权限：按原名执行取同一节点各层与祖先各层里最严的，按 alias
// 执行取它这一层与祖先各层里最严的。
// ════════════════════════════════════════════════════════════

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent } as unknown as Logger;
const A = 'zz-a';
const B = 'zz-b';
const OPEN: OperationPolicy = { level: 0, confirm: false };
const OWNER: OperationPolicy = { level: 'owner', confirm: false };
const caller = { sessionId: 's', platform: 'test', people: [] };
const input = (args: string[] = []) => ({ ...caller, args, raw: args.join(' ') });
const meta = (plugin: string, policy: OperationPolicy) => ({ pluginName: plugin, seat: plugin, policy });

/** 守卫按 0 级的调用者判：门槛不高于 0 才过；记下每次交来的名字、alias 与门槛 */
function registry(authority = ref<AuthorityService>(), logger = silent) {
  const r = new CommandRegistry(logger, authority, ref());
  const seen: Array<Pick<ExecutionGuardContext, 'name' | 'alias'> & { level: OperationPolicy['level'] }> = [];
  r.setExecutionGuard(async ({ name, alias, policy }) => {
    seen.push({ name, alias, level: policy.level });
    return thresholdRank(policy.level) <= 0 ? { ok: true } : { ok: false, reason: '门槛不够' };
  });
  return { r, seen };
}

/** 记下 warn 的日志器 */
function recording() {
  const warnings: string[] = [];
  const logger = {
    ...silent,
    warn: (msg: string) => void warnings.push(msg),
    child: () => logger,
  } as unknown as Logger;
  return { logger, warnings };
}

describe('同名的两层', () => {
  it('被压住的那层以名字加 hash 能敲、帮助里另列一行；按它执行取它这一层的权限，原名取各层最严的', async () => {
    const { r } = registry();
    r.command('status', 'A 的状态', meta(A, OWNER)).action(() => 'A');
    r.command('status', 'B 的状态', meta(B, OPEN)).action(() => 'B');
    const aliasA = hashedName('status', A);
    const aliasB = hashedName('status', B);
    expect(toSource(await r.run('status', input()))).toBe('门槛不够');
    expect(toSource(await r.run(aliasB, input()))).toBe('B');
    expect(toSource(await r.run(aliasA, input()))).toBe('门槛不够');
    expect(r.hasMatch(aliasB)).toBe(true);
    // 没有权限服务时帮助按执行时的 fail-closed 列：B 那层够得着，原名（取最严）够不着
    const overview = r.overview(caller);
    expect(overview).toContain(`- /${aliasB} — B 的状态`);
    expect(overview).not.toContain('- /status ');
    expect(r.detail([aliasB], caller)).toContain(`/${aliasB} — B 的状态`);
  });

  it('栈顶那层放得宽、被压住的那层只有 owner：原名仍取最严，栈顶那层的 alias 只按它自己那层', async () => {
    const { r } = registry();
    r.command('status', 'A 的状态', meta(A, OPEN)).action(() => 'A');
    r.command('status', 'B 的状态', meta(B, OWNER)).action(() => 'B');
    expect(toSource(await r.run('status', input()))).toBe('门槛不够');
    expect(toSource(await r.run(hashedName('status', A), input()))).toBe('A');
    expect(toSource(await r.run(hashedName('status', B), input()))).toBe('门槛不够');
  });

  it('getAll 每项另带按 alias 执行时的声明：栈顶那层取它自己与祖先的，可能比原名的宽；被压住的层与 policy 相同', () => {
    const { r } = registry();
    const STRICT: OperationPolicy = { level: 1, confirm: true };
    r.command('status', 'A 的状态', meta(A, OPEN)).action(() => 'A');
    r.command('status', 'B 的状态', meta(B, OWNER)).action(() => 'B');
    r.command('grp', '分组', meta(A, STRICT));
    r.command('grp.sub', 'A 的', meta(A, OPEN)).action(() => 'A');
    expect(r.getAll().map(({ exposed, policy, aliasPolicy }) => ({ exposed, policy, aliasPolicy }))).toEqual([
      { exposed: 'grp', policy: STRICT, aliasPolicy: STRICT },
      { exposed: 'grp.sub', policy: STRICT, aliasPolicy: STRICT },
      { exposed: 'status', policy: OWNER, aliasPolicy: OPEN },
      { exposed: hashedName('status', B), policy: OWNER, aliasPolicy: OWNER },
    ]);
  });

  it('点路径下被压住的那层落在末段：/a b_hash 能敲，后面的照旧是参数', async () => {
    const { r } = registry();
    r.command('grp.sub [word:string]', 'A 的', meta(A, OPEN)).action((_argv, word) => `A ${word}`);
    r.command('grp.sub [word:string]', 'B 的', meta(B, OPEN)).action((_argv, word) => `B ${word}`);
    const last = hashedName('grp.sub', B).slice('grp.'.length);
    expect(toSource(await r.run('grp', input(['sub', 'x'])))).toBe('A x');
    expect(toSource(await r.run('grp', input([last, 'y'])))).toBe('B y');
    expect(r.detail(['grp'], caller)).toContain(`/grp ${last} — B 的`);
  });

  it('输入框的指令菜单与 /help 列同一批：被压住的那层另列一项，name 写敲得出的写法（alias），看不看得见按它这一层的权限', () => {
    const { r } = registry();
    r.command('status', 'A 的状态', meta(A, OWNER)).action(() => 'A');
    r.command('status', 'B 的状态', meta(B, OPEN)).action(() => 'B');
    r.command('grp.sub', 'A 的子指令', meta(A, OPEN)).action(() => 'A');
    r.command('grp.sub', 'B 的子指令', meta(B, OPEN)).action(() => 'B');
    // 没有权限服务时按执行时的 fail-closed：原名取各层最严（owner）够不着，B 那层够得着；分组节点不列
    expect(r.listFor(caller)).toEqual([
      { name: 'grp.sub', summary: 'A 的子指令' },
      { name: hashedName('grp.sub', B), summary: 'B 的子指令' },
      { name: hashedName('status', B), summary: 'B 的状态' },
    ]);
  });

  it('排前的卸下后被压住的回原名，它的 alias 仍能敲', async () => {
    const { r } = registry();
    r.command('status', 'A 的状态', meta(A, OPEN)).action(() => 'A');
    r.command('status', 'B 的状态', meta(B, OPEN)).action(() => 'B');
    r.unregister('status', A);
    expect(toSource(await r.run('status', input()))).toBe('B');
    expect(toSource(await r.run(hashedName('status', B), input()))).toBe('B');
    expect(r.getAll().map(cmd => cmd.name)).toEqual(['status']);
  });

  it('getAll 含被压住的层，每项带原名、alias 与露出的写法；get 认 alias；守卫拿到原名与跑的那层的 alias', async () => {
    const { r, seen } = registry();
    r.command('status', 'A 的状态', meta(A, OPEN)).action(() => 'A');
    r.command('status', 'B 的状态', meta(B, OPEN)).action(() => 'B');
    const pick = ({ name, alias, exposed, pluginName }: Command) => ({ name, alias, exposed, pluginName });
    expect(r.getAll().map(pick)).toEqual([
      { name: 'status', alias: hashedName('status', A), exposed: 'status', pluginName: A },
      { name: 'status', alias: hashedName('status', B), exposed: hashedName('status', B), pluginName: B },
    ]);
    expect(pick(r.get(hashedName('status', B)) as Command)).toEqual(pick(r.getAll()[1]));
    await r.run('status', input());
    await r.run(hashedName('status', B), input());
    expect(seen.map(({ name, alias }) => ({ name, alias }))).toEqual([
      { name: 'status', alias: hashedName('status', A) },
      { name: 'status', alias: hashedName('status', B) },
    ]);
  });

  it('帮助按权限服务过滤时带上 alias：只放了带 hash 的那一层的，帮助里只列那一层', () => {
    const aliasB = hashedName('status', B);
    const requests: AuthorizeRequest[] = [];
    const authority = {
      authorize: (_people: unknown, request: AuthorizeRequest) => {
        requests.push(request);
        return request.alias === `command:${aliasB}` ? null : '不够';
      },
    } as unknown as AuthorityService;
    const { r } = registry(fixedRef(authority));
    r.command('status', 'A 的状态', meta(A, OWNER)).action(() => 'A');
    r.command('status', 'B 的状态', meta(B, OWNER)).action(() => 'B');
    const overview = r.overview(caller);
    expect(overview).toContain(`- /${aliasB} — B 的状态`);
    expect(overview).not.toContain('- /status ');
    expect(requests).toContainEqual({ capability: 'command:status', alias: `command:${aliasB}`, level: 'owner' });
    expect(r.listFor(caller).map(item => item.name)).toEqual([aliasB]);
  });

  it('按 alias 执行也取祖先各层的声明：祖先只有 owner 时，被压住的那层写得再宽也够不着', async () => {
    const { r } = registry();
    r.command('grp', '分组', meta(A, OWNER));
    r.command('grp.sub', 'A 的', meta(A, OPEN)).action(() => 'A');
    r.command('grp.sub', 'B 的', meta(B, OPEN)).action(() => 'B');
    expect(toSource(await r.run('grp', input([hashedName('grp.sub', B).slice('grp.'.length)])))).toBe('门槛不够');
  });

  it('三层时被压住的从紧挨栈顶的往下列', () => {
    const { r } = registry();
    for (const plugin of ['zz-c', A, B]) r.command('status', plugin, meta(plugin, OPEN)).action(() => plugin);
    expect(r.getAll().map(cmd => cmd.exposed)).toEqual([
      'status',
      hashedName('status', B),
      hashedName('status', 'zz-c'),
    ]);
  });

  it('aliasesOf 列这个名字声明着的各层的 alias，与 getAll 里这个节点的各项同序；分组节点与没有的名字为空', () => {
    const { r } = registry();
    for (const plugin of ['zz-c', A, B]) r.command('grp.status', plugin, meta(plugin, OPEN)).action(() => plugin);
    expect(r.aliasesOf('grp.status')).toEqual([A, B, 'zz-c'].map(plugin => hashedName('grp.status', plugin)));
    expect(r.aliasesOf('grp.status')).toEqual(
      r.getAll().flatMap(cmd => (cmd.name === 'grp.status' ? [cmd.alias] : [])),
    );
    expect(r.aliasesOf('grp')).toEqual([]);
    expect(r.aliasesOf('none')).toEqual([]);
  });

  it('同一登记方直接压了同名的两层：alias 相同，取靠上的那层；清单只列一行，不当作写法相撞告警', async () => {
    const { logger, warnings } = recording();
    const { r } = registry(undefined, logger);
    r.command('status', '第一次', meta(A, OPEN)).action(() => 'first');
    r.command('status', '第二次', meta(A, OPEN)).action(() => 'second');
    expect(toSource(await r.run(hashedName('status', A), input()))).toBe('second');
    expect(r.getAll().map(cmd => cmd.description)).toEqual(['第二次']);
    expect(warnings.filter(w => w.includes('写法相同'))).toEqual([]);
  });

  it('两个登记方的 hash 撞上、alias 相同：按它只找得到靠上的那层，清单、帮助与 aliasesOf 里这个 alias 只出一行，登记时告警点名两方', async () => {
    const { logger, warnings } = recording();
    const { r } = registry(undefined, logger);
    const TOP = 'zz-0';
    const C = 'zz-ca77l4fq';
    const [aliasA, aliasB] = [A, B].map(plugin => hashedName('status', plugin));
    expect(hashedName('status', C)).toBe(aliasA);
    for (const plugin of [TOP, A, B, C])
      r.command('status', `${plugin} 的状态`, meta(plugin, OPEN)).action(() => plugin);
    const collided = warnings.filter(w => w.includes('写法相同'));
    expect(collided).toHaveLength(1);
    for (const part of [A, C, aliasA]) expect(collided[0]).toContain(part);
    // 栈从上往下是 TOP、A、B、C：A 与 C 撞上，按这个 alias 找到的是靠上的 A
    const pick = ({ exposed, pluginName }: Command) => ({ exposed, pluginName });
    expect(r.getAll().map(pick)).toEqual([
      { exposed: 'status', pluginName: TOP },
      { exposed: aliasA, pluginName: A },
      { exposed: aliasB, pluginName: B },
    ]);
    expect(r.aliasesOf('status')).toEqual([hashedName('status', TOP), aliasA, aliasB]);
    expect(r.listFor(caller).map(item => item.name)).toEqual(['status', aliasA, aliasB]);
    expect(r.overview(caller)).toContain(`- /${aliasA} — ${A} 的状态`);
    expect(r.overview(caller)).not.toContain(`${C} 的状态`);
    expect(toSource(await r.run(aliasA, input()))).toBe(A);
    // TOP 撤回后 A 在栈顶：C 与栈顶那层撞上，清单里这个 alias 只有原名那一行，按它敲的仍是 A
    r.unregister('status', TOP);
    expect(r.getAll().map(pick)).toEqual([
      { exposed: 'status', pluginName: A },
      { exposed: aliasB, pluginName: B },
    ]);
    expect(r.aliasesOf('status')).toEqual([aliasA, aliasB]);
    expect(r.overview(caller)).not.toContain(`${C} 的状态`);
    expect(toSource(await r.run(aliasA, input()))).toBe(A);
  });

  it('不排队按跑的那一层的声明：按 alias 敲被压住的那层，看它自己的', () => {
    const { r } = registry();
    r.command('status', 'A 的', { ...meta(A, OPEN), immediate: false }).action(() => 'A');
    r.command('status', 'B 的', { ...meta(B, OPEN), immediate: true }).action(() => 'B');
    expect(r.immediate('status', [])).toBe(false);
    expect(r.immediate(hashedName('status', B), [])).toBe(true);
  });

  it('无前缀时 alias 也算指令的首段', async () => {
    const { r } = registry();
    r.prefix = '';
    r.command('status', 'A 的', meta(A, OPEN)).action(() => 'A');
    r.command('status', 'B 的', meta(B, OPEN)).action(() => 'B');
    expect(r.parseCommand(hashedName('status', B))?.name).toBe(hashedName('status', B));
    expect(r.parseCommand('statusx')).toBeNull();
  });

  it('没有权限服务时按 alias 敲要权限的那层：拒绝提示写露出的写法', async () => {
    const r = new CommandRegistry(silent, ref(), ref());
    r.command('status', 'A 的', meta(A, OPEN)).action(() => 'A');
    r.command('status', 'B 的', meta(B, OWNER)).action(() => 'B');
    expect(toSource(await r.run(hashedName('status', B), input()))).toContain(`/${hashedName('status', B)}`);
  });

  it('分组底下只有被压住的那层够得着时，分组照样列出，子指令数算上它', () => {
    const { r } = registry();
    r.command('grp.sub', 'A 的', meta(A, OWNER)).action(() => 'A');
    r.command('grp.sub', 'B 的', meta(B, OPEN)).action(() => 'B');
    r.command('grp.other', '另一条', meta(A, OPEN)).action(() => 'other');
    r.command('solo.sub', 'A 的', meta(A, OWNER)).action(() => 'A');
    r.command('solo.sub', 'B 的', meta(B, OPEN)).action(() => 'B');
    const overview = r.overview(caller);
    expect(overview).toContain('- /grp — 2 个子指令');
    expect(overview).toContain('- /solo — 1 个子指令');
  });

  it('alias 按登记方的实例 id 算，与位次无关', async () => {
    const { r } = registry();
    r.command('status', 'A 的', meta(A, OPEN)).action(() => 'A');
    r.command('status', 'B 的', { pluginName: B, seat: '', policy: OPEN }).action(() => 'B');
    expect(toSource(await r.run('status', input()))).toBe('B');
    expect(toSource(await r.run(hashedName('status', B), input()))).toBe('B');
    expect(toSource(await r.run(hashedName('status', A), input()))).toBe('A');
  });

  it('按 alias 敲的回话写露出的写法：中止、选项写错附的用法、多余参数', async () => {
    const { r } = registry();
    const aliasB = hashedName('status', B);
    r.command('status', 'A 的', meta(A, OWNER)).action(() => 'A');
    r.command('status', 'B 的', meta(B, OPEN)).action(() => {
      throw Object.assign(new Error('停'), { name: 'AbortError' });
    });
    expect(toSource(await r.run(aliasB, input()))).toBe(`指令 /${aliasB} 已中止`);
    expect(toSource(await r.run(aliasB, input(['--bogus'])))).toContain(`/${aliasB} — B 的`);
    expect(toSource(await r.run(aliasB, input(['extra'])))).toContain(`/help ${aliasB}`);
  });

  it('被压住的那层没有处理函数：按 alias 敲当作没有这条指令', async () => {
    const { r } = registry();
    r.command('status', 'A 的', meta(A, OPEN)).action(() => 'A');
    r.command('status', 'B 的', meta(B, OPEN));
    expect(toSource(await r.run(hashedName('status', B), input(['extra'])))).toContain('没有指令');
  });
});
