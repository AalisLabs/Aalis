import { afterEach, describe, expect, it } from 'vitest';
import { type ExecutionGuardContext, hashedName } from '../../packages/api-authority/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import type { Notice } from '../../packages/api-webui/src/index.js';
import { App, definePlugin, type Logger, provide } from '../../packages/core/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { startSettings } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';

// ════════════════════════════════════════════════════════════
// 同名的工具都留着，每条登记露出一个名字：在它可见的范围里是同名第一条的用原名，其余用「名字_hash」（hash 由登记方的实例 id
// 算，限场所的另接场所键）。次序先比场所（处处可见的在前），再比让位（没声明 yields 的在前），再比登记方的位次。限场所的一条
// 只在场所是它的会话里出现。露出的名字与会话开了哪些分组无关；alias 永远指那一条。
// ════════════════════════════════════════════════════════════

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

const tool = (
  name: string,
  reply = name,
  extra: Partial<Omit<RegisteredTool, 'pluginName' | 'definition' | 'handler'>> = {},
): Omit<RegisteredTool, 'pluginName'> => ({
  definition: {
    type: 'function',
    function: { name, description: `${name} 的说明`, parameters: { type: 'object', properties: {} } },
  },
  handler: async () => reply,
  policy: { level: 0, confirm: false },
  ...extra,
});
const call = (sessionId = 's') => toolRequest({ sessionId, platform: 'test' });
const names = (defs: Array<{ function: { name: string } }>) => defs.map(d => d.function.name);
const P1 = 'workspace:p1';
const P2 = 'workspace:p2';
const PLACES: Record<string, string> = { s1: P1, s2: P2 };
const placeOf = (sessionId: string) => PLACES[sessionId];

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

describe('只指一条登记的写法', () => {
  it('名字接下划线与 source 的 FNV-1a 32 位散列，散列写成 8 位小写十六进制', () => {
    expect(hashedName('same', 'b')).toBe('same_e70c2de5');
    expect(hashedName('x', 'a\u0000workspace:p1')).toMatch(/^x_[0-9a-f]{8}$/);
    expect(hashedName('x', 'a\u0000workspace:p1')).not.toBe(hashedName('x', 'a'));
  });
});

describe('同名的工具', () => {
  it('位次在后的那条以名字加 hash 出现在清单里，按这个写法调到它；排前的撤回后它回原名', async () => {
    const registry = makeToolRegistry(silent);
    const offA = registry.register(tool('same', '来自 a'), 'a', 'a');
    registry.register(tool('same', '来自 b'), 'b', 'b');
    const aliasB = hashedName('same', 'b');
    expect(names(registry.getDefinitions())).toEqual(['same', aliasB]);
    expect(registry.getSummaries().map(s => s.name)).toEqual(['same', aliasB]);
    expect((await registry.execute('same', {}, call())).content).toBe('来自 a');
    expect((await registry.execute(aliasB, {}, call())).content).toBe('来自 b');
    offA();
    expect(names(registry.getDefinitions())).toEqual(['same']);
    expect((await registry.execute('same', {}, call())).content).toBe('来自 b');
    expect((await registry.execute(aliasB, {}, call())).content).toBe('来自 b');
  });

  it('alias 由实例 id 算：撤回再登记后不变；同一插件的两个实例的同名工具 alias 不同', () => {
    const registry = makeToolRegistry(silent);
    const off = registry.register(tool('t'), '@x/plugin-p', '@x/plugin-p');
    const first = registry.getAll()[0].alias;
    off();
    registry.register(tool('t'), '@x/plugin-p', '@x/plugin-p');
    registry.register(tool('t'), '@x/plugin-p:2', '@x/plugin-p:2');
    const [again, second] = registry.getAll().map(entry => entry.alias);
    expect(again).toBe(first);
    expect(first).toBe(hashedName('t', '@x/plugin-p'));
    expect(second).toBe(hashedName('t', '@x/plugin-p:2'));
    expect(second).not.toBe(first);
  });

  it('aliasesOf 列这个名字此刻登记着的各条的 alias，与 getAll 里同名的各条同序；没有登记的名字为空', () => {
    const registry = makeToolRegistry(silent);
    const listed = (name: string) => registry.getAll().flatMap(entry => (entry.name === name ? [entry.alias] : []));
    registry.register(tool('same', '限场所的', { place: P1 }), 'a', 'a');
    registry.register(tool('same', '让位的', { yields: true }), 'b', 'b');
    const offC = registry.register(tool('same'), 'c', 'c');
    registry.register(tool('other'), 'd', 'd');
    expect(registry.aliasesOf('same')).toEqual(['c', 'b', `a\u0000${P1}`].map(source => hashedName('same', source)));
    expect(registry.aliasesOf('same')).toEqual(listed('same'));
    offC();
    expect(registry.aliasesOf('same')).toEqual(listed('same'));
    expect(registry.aliasesOf('same')).toHaveLength(2);
    expect(registry.aliasesOf('none')).toEqual([]);
  });

  it('随机登记与撤回：每一步 aliasesOf 都与 getAll 里同名的各条相同', () => {
    const registry = makeToolRegistry(silent);
    const listed = (name: string) => registry.getAll().flatMap(entry => (entry.name === name ? [entry.alias] : []));
    let seed = 7;
    const pick = <T>(items: readonly T[]): T => {
      seed = (seed * 48271) % 2147483647;
      return items[seed % items.length];
    };
    const offs: Array<() => void | Promise<void>> = [];
    for (let step = 0; step < 300; step++) {
      if (offs.length > 0 && pick([true, false, false])) offs.splice(offs.indexOf(pick(offs)), 1)[0]();
      else {
        const source = pick(['a', 'b', 'c']);
        offs.push(
          registry.register(
            tool(pick(['x', 'y']), source, { place: pick([undefined, P1, P2]), yields: pick([undefined, true]) }),
            source,
            source,
          ),
        );
      }
      for (const name of ['x', 'y']) expect(registry.aliasesOf(name)).toEqual(listed(name));
    }
  });

  it('后台任务工具的 aliasesOf 与 getAll 一致：有可转后台的登记时才有', () => {
    const registry = makeToolRegistry(silent);
    expect(registry.aliasesOf('background_output')).toEqual([]);
    const off = registry.register(tool('slow', '慢的', { background: {} }), 'a', 'a');
    expect(registry.aliasesOf('background_output')).toEqual([hashedName('background_output', '@aalis/plugin-tools')]);
    expect(registry.getAll().filter(entry => entry.name === 'background_output')).toHaveLength(1);
    off();
    expect(registry.aliasesOf('background_output')).toEqual([]);
  });

  it('声明 yields 的一条与没声明的同名：位次在前也让位', async () => {
    const registry = makeToolRegistry(silent);
    registry.register(tool('same', '让位的', { yields: true }), 'a', 'a');
    registry.register(tool('same', '插件的'), 'b', 'b');
    expect(names(registry.getDefinitions())).toEqual(['same', hashedName('same', 'a')]);
    expect((await registry.execute('same', {}, call())).content).toBe('插件的');
    expect((await registry.execute(hashedName('same', 'a'), {}, call())).content).toBe('让位的');
  });

  it('限场所的一条只在场所是它的会话里出现；不带会话不出现；别的场所的会话里按名字与 alias 都调不到', async () => {
    const registry = makeToolRegistry(silent, undefined, { placeOf });
    registry.register(tool('local', '项目的', { place: P1 }), 'a', 'a');
    registry.register(tool('global'), 'a', 'a');
    const alias = hashedName('local', `a\u0000${P1}`);
    expect(names(registry.getDefinitions({ sessionId: 's1' }))).toEqual(['global', 'local']);
    expect(names(registry.getDefinitions())).toEqual(['global']);
    expect(names(registry.getDefinitions({ sessionId: 's2' }))).toEqual(['global']);
    expect(registry.getSummaries({ sessionId: 's2' }).map(s => s.name)).toEqual(['global']);
    expect((await registry.execute('local', {}, call('s1'))).content).toBe('项目的');
    expect((await registry.execute(alias, {}, call('s1'))).content).toBe('项目的');
    for (const name of ['local', alias]) {
      expect(JSON.parse((await registry.execute(name, {}, call('s2'))).content).error).toContain('未找到');
      expect(JSON.parse((await registry.execute(name, {}, call('zz-none'))).content).error).toContain('未找到');
    }
  });

  it('两个项目各有一条同名的：各自会话里都是原名', async () => {
    const registry = makeToolRegistry(silent, undefined, { placeOf });
    registry.register(tool('local', '项目一的', { place: P1 }), 'b', 'b');
    registry.register(tool('local', '项目二的', { place: P2 }), 'a', 'a');
    expect(names(registry.getDefinitions({ sessionId: 's1' }))).toEqual(['local']);
    expect(names(registry.getDefinitions({ sessionId: 's2' }))).toEqual(['local']);
    expect((await registry.execute('local', {}, call('s1'))).content).toBe('项目一的');
    expect((await registry.execute('local', {}, call('s2'))).content).toBe('项目二的');
  });

  it('处处可见的与限场所的同名：限场所的在那个项目的会话里以 alias 露出，位次在前、没声明让位也一样', async () => {
    const registry = makeToolRegistry(silent, undefined, { placeOf });
    registry.register(tool('same', '项目的', { place: P1 }), 'a', 'a');
    registry.register(tool('same', '全局的'), 'b', 'b');
    const alias = hashedName('same', `a\u0000${P1}`);
    expect(names(registry.getDefinitions({ sessionId: 's1' }))).toEqual(['same', alias]);
    expect((await registry.execute('same', {}, call('s1'))).content).toBe('全局的');
    expect((await registry.execute(alias, {}, call('s1'))).content).toBe('项目的');
  });

  it('处处可见的一条声明了让位、限场所的没声明：先比场所，处处可见的仍用原名', async () => {
    const registry = makeToolRegistry(silent, undefined, { placeOf });
    registry.register(tool('same', '全局的', { yields: true }), 'a', 'a');
    registry.register(tool('same', '项目的', { place: P1 }), 'b', 'b');
    expect(names(registry.getDefinitions({ sessionId: 's1' }))).toEqual(['same', hashedName('same', `b\u0000${P1}`)]);
    expect((await registry.execute('same', {}, call('s1'))).content).toBe('全局的');
  });

  it('同一登记方同名、不同场所的两条按登记先后列', () => {
    const registry = makeToolRegistry(silent, undefined, { placeOf });
    registry.register(tool('same', '一', { place: P1 }), 'a', 'a');
    registry.register(tool('same', '二', { place: P2 }), 'a', 'a');
    expect(registry.getAll().map(entry => entry.place)).toEqual([P1, P2]);
  });

  it('两条同名登记的 alias 撞上时告警点名两方；先按露出的名字找，这个写法找到以它露出的那条', async () => {
    const bySuffix = new Map<string, string>();
    let pair: string[] | undefined;
    for (let i = 0; !pair; i++) {
      const source = `zz-${i}`;
      const other = bySuffix.get(hashedName('same', source));
      if (other) pair = [other, source].sort();
      else bySuffix.set(hashedName('same', source), source);
    }
    const [first, second] = pair;
    const warnings: string[] = [];
    const logger: Logger = {
      ...silent,
      warn: (...args: unknown[]) => void warnings.push(args.join(' ')),
      child: () => logger,
    };
    const registry = makeToolRegistry(logger);
    registry.register(tool('same', first), first, first);
    registry.register(tool('same', second), second, second);
    expect(
      warnings.filter(line => line.includes(first) && line.includes(second) && line.includes('写法相同')),
    ).toHaveLength(1);
    expect((await registry.execute('same', {}, call())).content).toBe(first);
    expect((await registry.execute(hashedName('same', first), {}, call())).content).toBe(second);
  });

  it('用着原名的那条按 alias 也调得到', async () => {
    const registry = makeToolRegistry(silent);
    registry.register(tool('same', '来自 a'), 'a', 'a');
    registry.register(tool('same', '来自 b'), 'b', 'b');
    expect((await registry.execute(hashedName('same', 'a'), {}, call())).content).toBe('来自 a');
  });

  it('getAll 按次序列每条登记（含被压住的），带 alias、露出的名字与场所，lookup 照各条登记时的声明', () => {
    const registry = makeToolRegistry(silent, undefined, { placeOf });
    registry.register(tool('same', 'same', { lookup: true }), 'b', 'b');
    registry.register(tool('same'), 'a', 'a');
    registry.register(tool('same', 'same', { place: P1, lookup: true }), 'a', 'a');
    expect(
      registry.getAll().map(({ name, alias, exposed, place, pluginName, lookup }) => ({
        name,
        alias,
        exposed,
        place,
        pluginName,
        lookup,
      })),
    ).toEqual([
      {
        name: 'same',
        alias: hashedName('same', 'a'),
        exposed: 'same',
        place: undefined,
        pluginName: 'a',
        lookup: undefined,
      },
      {
        name: 'same',
        alias: hashedName('same', 'b'),
        exposed: hashedName('same', 'b'),
        place: undefined,
        pluginName: 'b',
        lookup: true,
      },
      {
        name: 'same',
        alias: hashedName('same', `a\u0000${P1}`),
        exposed: hashedName('same', `a\u0000${P1}`),
        place: P1,
        pluginName: 'a',
        lookup: true,
      },
    ]);
  });

  it('重名时为露出的不是原名的那条发一条「需要处理」，点名两方与露出的写法；同名的只剩一条时清掉', () => {
    const notices: Array<{ notice: Notice; cleared: boolean }> = [];
    const notify = (notice: Notice) => {
      const entry = { notice, cleared: false };
      notices.push(entry);
      return {
        clear() {
          entry.cleared = true;
        },
      };
    };
    const registry = makeToolRegistry(silent, undefined, { placeOf, notify });
    registry.register(tool('same'), 'zz-a', 'zz-a');
    const offB = registry.register(tool('same', 'same', { place: P1 }), 'zz-b', 'zz-b');
    expect(notices).toHaveLength(1);
    const [{ notice }] = notices;
    expect(notice.level).toBe('action');
    expect(toSource(notice.title)).toBe('工具 same 重名');
    const detail = toSource(notice.detail ?? '');
    for (const part of ['zz-a', 'zz-b', P1, hashedName('same', `zz-b\u0000${P1}`)]) expect(detail).toContain(part);
    offB();
    expect(notices[0].cleared).toBe(true);

    const offA = registry.register(tool('other'), 'zz-a', 'zz-a');
    registry.register(tool('other'), 'zz-c', 'zz-c');
    expect(notices.filter(entry => !entry.cleared)).toHaveLength(1);
    offA();
    expect(notices.filter(entry => !entry.cleared)).toHaveLength(0);
  });

  it('用着原名的那条撤回、换了一条用原名时，仍被压住的那条的「需要处理」改点名新的一方', () => {
    const sent: Notice[] = [];
    const registry = makeToolRegistry(silent, undefined, {
      notify: notice => {
        sent.push(notice);
        return { clear() {} };
      },
    });
    const offA = registry.register(tool('same'), 'zz-a', 'zz-a');
    registry.register(tool('same'), 'zz-b', 'zz-b');
    registry.register(tool('same'), 'zz-c', 'zz-c');
    offA();
    const latest = sent.filter(notice => notice.id === 'shadowed:zz-c:same:').at(-1);
    const detail = toSource(latest?.detail ?? '');
    expect(detail).toContain('zz-b');
    expect(detail).not.toContain('zz-a');
  });

  it('露出的名字不随会话的分组变：分组关掉排前那条后，被压住的仍以 alias 露出', () => {
    const registry = makeToolRegistry(silent);
    registry.register(tool('same', 'same', { groups: ['off'] }), 'a', 'a');
    registry.register(tool('same'), 'b', 'b');
    expect(names(registry.getDefinitions({ selection: { groups: ['other'], switches: {} } }))).toEqual([
      hashedName('same', 'b'),
    ]);
  });

  it('守卫上下文带这条登记的 alias，name 是原名', async () => {
    const registry = makeToolRegistry(silent);
    const seen: Array<Pick<ExecutionGuardContext, 'name' | 'alias'>> = [];
    registry.setExecutionGuard(async ({ name, alias }) => {
      seen.push({ name, alias });
      return { ok: true };
    });
    registry.register(tool('same'), 'a', 'a');
    registry.register(tool('same'), 'b', 'b');
    await registry.execute(hashedName('same', 'b'), {}, call());
    expect(seen).toEqual([{ name: 'same', alias: hashedName('same', 'b') }]);
  });
});

describe('经绑定门面登记', () => {
  it('同一次激活登记同名、不同场所的两条：两条都留着', async () => {
    const app = new App({ logger: silent });
    apps.push(app);
    const registry = makeToolRegistry(silent, undefined, { placeOf });
    app.bind({ provide }).provide.use(tools, registry);
    await app.plugins.register(
      definePlugin({
        name: 'zz-owner',
        uses: { tools },
        apply({ tools }) {
          tools.use.register(tool('same', '全局的'));
          tools.use.register(tool('same', '项目的', { place: P1 }));
        },
      }),
    );
    expect(registry.getAll().map(entry => entry.place)).toEqual([undefined, P1]);
    expect((await registry.execute(hashedName('same', `zz-owner\u0000${P1}`), {}, call('s1'))).content).toBe('项目的');
  });
});

describe('插件按会话管理的场所给注册表', () => {
  it('限场所的一条在项目的根会话与它的子会话里出现，别的会话里不出现', async () => {
    const { app, sm } = await startSettings({ fields: [toolsPlugin] });
    apps.push(app);
    const registry = app.bind({ tools }).tools.use;
    const { workspace } = sm.addWorkspace('/zz-project');
    const root = await sm.createSession({ name: 'p' }, { createdFrom: 'webui', workspace: workspace.id });
    const child = await sm.createChildSession(root.id, {});
    const other = await sm.createSession({ name: 'd' }, { createdFrom: 'webui' });
    registry.register(tool('local', '项目的', { place: `workspace:${workspace.id}` }));
    expect(names(registry.getDefinitions({ sessionId: root.id }))).toEqual(['local', 'background_output']);
    expect(names(registry.getDefinitions({ sessionId: child.id }))).toEqual(['local', 'background_output']);
    expect(names(registry.getDefinitions({ sessionId: other.id }))).toEqual([]);
  });
});
