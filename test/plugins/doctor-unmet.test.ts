import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  describeUnmet,
  failureText,
  servicesBySeat,
  type UnmetDependencies,
  unmetDependencies,
} from '../../packages/api-doctor/src/index.js';
import {
  App,
  definePlugin,
  defineService,
  type Logger,
  lifecycle,
  type PluginState,
  provide,
  services,
} from '../../packages/core/src/index.js';
import { defineTexts, resolveText, toSource, withText } from '../../packages/schema-i18n/src/index.js';
import { deferred } from '../helpers/deferred.js';

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

// ════════════════════════════════════════════════════════════
// 「缺」与「在等」的共享判据（packages/api-doctor/src/unmet.ts）：pending 插件没满足的 required 服务沿提供它的插件追到根。
// 输入只是普通数据：插件状态快照（按 uses 的 kind 分 required 与 optional）、按登记方聚起来的服务登记（servicesBySeat）
// 与按插件名问的包清单声明
// ════════════════════════════════════════════════════════════

/** 各插件的包清单声明要提供的服务，按 plugin() 造出的状态条目记 */
const declaredOf = new WeakMap<object, readonly string[]>();

/**
 * 一个插件的状态条目：插件名不给就是实例 id；requires 与 optional 是它 uses 里的服务。provides 是它的包清单声明，记进 declaredOf。
 * 失败的原值给 failure，只要一句消息时给 error（造成以它为消息的 Error）
 */
function plugin(
  instanceId: string,
  state: PluginState,
  fields: {
    name?: string;
    requires?: string[];
    optional?: string[];
    provides?: string[];
    error?: string;
    failure?: unknown;
  } = {},
) {
  const entry = {
    name: fields.name ?? instanceId,
    instanceId,
    state,
    failure: fields.failure ?? (fields.error === undefined ? undefined : new Error(fields.error)),
    uses: [
      ...(fields.requires ?? []).map(service => ({ key: service, service, kind: 'required' as const })),
      ...(fields.optional ?? []).map(service => ({ key: service, service, kind: 'optional' as const })),
    ],
  };
  declaredOf.set(entry, fields.provides ?? []);
  return entry;
}
type Plugin = ReturnType<typeof plugin>;

/** 服务登记：服务名 → 各条登记的登记方（宿主的根是空串） */
const registry = (seats: Record<string, string[]>) => ({
  names: () => Object.keys(seats),
  inspect: (name: string) => (seats[name] ?? []).map(seat => ({ seat })),
});

/** 按这些插件判：包清单声明取 declaredOf 里各插件的那一份，available 是宿主在根上登记着的服务 */
function unmetOf(plugins: readonly Plugin[], available: readonly string[] = []) {
  return unmetDependencies(
    plugins,
    servicesBySeat(registry(Object.fromEntries(available.map(service => [service, ['']])))),
    name => {
      const entry = plugins.find(p => p.name === name);
      return entry && declaredOf.get(entry);
    },
  );
}

const none: UnmetDependencies = { lacking: [], waiting: [] };

interface Case {
  name: string;
  plugins: Plugin[];
  /** 宿主在根上登记着的服务 */
  available?: string[];
  /** 要看的 pending 插件 */
  of: string;
  expected: UnmetDependencies;
}

const CASES: Case[] = [
  {
    name: '根失败：链是直接提供者，根带它的失败说明',
    plugins: [
      plugin('a', 'pending', { requires: ['llm'] }),
      plugin('model', 'error', { provides: ['llm'], error: '缺少配置项 apiKey' }),
    ],
    of: 'a',
    expected: {
      lacking: [
        { service: 'llm', chain: ['model'], root: { kind: 'error', instance: 'model', error: '缺少配置项 apiKey' } },
      ],
      waiting: [],
    },
  },
  {
    name: '根已停用',
    plugins: [plugin('a', 'pending', { requires: ['llm'] }), plugin('model', 'disabled', { provides: ['llm'] })],
    of: 'a',
    expected: {
      lacking: [{ service: 'llm', chain: ['model'], root: { kind: 'disabled', instance: 'model' } }],
      waiting: [],
    },
  },
  {
    name: '没有提供者：没有已装的插件在提供或声明要提供它',
    plugins: [plugin('a', 'pending', { requires: ['llm'] })],
    of: 'a',
    expected: { lacking: [{ service: 'llm', chain: [], root: { kind: 'unprovided', service: 'llm' } }], waiting: [] },
  },
  {
    name: '链：A 要 B 提供的，B 要 C 提供的，C 失败；链从直接提供者追到根',
    plugins: [
      plugin('a', 'pending', { requires: ['sb'] }),
      plugin('b', 'pending', { requires: ['sc'], provides: ['sb'] }),
      plugin('c', 'error', { provides: ['sc'], error: '打不开数据库' }),
    ],
    of: 'a',
    expected: {
      lacking: [{ service: 'sb', chain: ['b', 'c'], root: { kind: 'error', instance: 'c', error: '打不开数据库' } }],
      waiting: [],
    },
  },
  {
    name: '链尾没有提供者：根写出那个没人提供的服务',
    plugins: [
      plugin('a', 'pending', { requires: ['sb'] }),
      plugin('b', 'pending', { requires: ['sc'], provides: ['sb'] }),
    ],
    of: 'a',
    expected: { lacking: [{ service: 'sb', chain: ['b'], root: { kind: 'unprovided', service: 'sc' } }], waiting: [] },
  },
  {
    name: '在启动：直接提供者在激活中，是在等，不是缺',
    plugins: [plugin('a', 'pending', { requires: ['llm'] }), plugin('model', 'activating', { provides: ['llm'] })],
    of: 'a',
    expected: {
      lacking: [],
      waiting: [{ service: 'llm', chain: ['model'], root: { kind: 'starting', instance: 'model' } }],
    },
  },
  {
    name: '在启动：链的根在更深处激活中，同样是在等',
    plugins: [
      plugin('a', 'pending', { requires: ['sb'] }),
      plugin('b', 'pending', { requires: ['sc'], provides: ['sb'] }),
      plugin('c', 'activating', { provides: ['sc'] }),
    ],
    of: 'a',
    expected: {
      lacking: [],
      waiting: [{ service: 'sb', chain: ['b', 'c'], root: { kind: 'starting', instance: 'c' } }],
    },
  },
  {
    name: '在启动：提供者 pending 而它要的都在了（还没起），同样是在等',
    plugins: [
      plugin('a', 'pending', { requires: ['sb'] }),
      plugin('b', 'pending', { requires: ['logger'], provides: ['sb'] }),
    ],
    available: ['logger'],
    of: 'a',
    expected: { lacking: [], waiting: [{ service: 'sb', chain: ['b'], root: { kind: 'starting', instance: 'b' } }] },
  },
  {
    name: '提供者正在关、没有失败：与 pending 一样往下追，根在它缺的那一层',
    plugins: [
      plugin('a', 'pending', { requires: ['sb'] }),
      plugin('b', 'deactivating', { requires: ['sc'], provides: ['sb'] }),
      plugin('c', 'disabled', { provides: ['sc'] }),
    ],
    of: 'a',
    expected: {
      lacking: [{ service: 'sb', chain: ['b', 'c'], root: { kind: 'disabled', instance: 'c' } }],
      waiting: [],
    },
  },
  {
    name: '提供者在运行却没在提供（运行中撤回了条目，例如模型全被删了）：是缺，不是在等，根写它没提供的服务',
    plugins: [plugin('a', 'pending', { requires: ['llm'] }), plugin('model', 'active', { provides: ['llm'] })],
    of: 'a',
    expected: {
      lacking: [{ service: 'llm', chain: ['model'], root: { kind: 'withdrawn', instance: 'model', service: 'llm' } }],
      waiting: [],
    },
  },
  {
    name: '链的更深处在运行却没在提供：根写那一层没提供的服务',
    plugins: [
      plugin('a', 'pending', { requires: ['sb'] }),
      plugin('b', 'pending', { requires: ['sc'], provides: ['sb'] }),
      plugin('c', 'active', { provides: ['sc'] }),
    ],
    of: 'a',
    expected: {
      lacking: [{ service: 'sb', chain: ['b', 'c'], root: { kind: 'withdrawn', instance: 'c', service: 'sc' } }],
      waiting: [],
    },
  },
  {
    name: '一个服务两个提供者：一个在运行却没在提供、一个在启动时只是在等',
    plugins: [
      plugin('a', 'pending', { requires: ['llm'] }),
      plugin('model', 'active', { provides: ['llm'] }),
      plugin('model:backup', 'activating', { provides: ['llm'] }),
    ],
    of: 'a',
    expected: {
      lacking: [],
      waiting: [{ service: 'llm', chain: ['model:backup'], root: { kind: 'starting', instance: 'model:backup' } }],
    },
  },
  {
    name: '两点成环：互相等待，点名环上的插件',
    plugins: [
      plugin('a', 'pending', { requires: ['sb'], provides: ['sa'] }),
      plugin('b', 'pending', { requires: ['sa'], provides: ['sb'] }),
    ],
    of: 'a',
    expected: {
      lacking: [{ service: 'sb', chain: ['b'], root: { kind: 'cycle', instances: ['a', 'b'] } }],
      waiting: [],
    },
  },
  {
    name: '三点成环',
    plugins: [
      plugin('a', 'pending', { requires: ['sb'], provides: ['sa'] }),
      plugin('b', 'pending', { requires: ['sc'], provides: ['sb'] }),
      plugin('c', 'pending', { requires: ['sa'], provides: ['sc'] }),
    ],
    of: 'a',
    expected: {
      lacking: [{ service: 'sb', chain: ['b', 'c'], root: { kind: 'cycle', instances: ['a', 'b', 'c'] } }],
      waiting: [],
    },
  },
  {
    name: '环不含起点：起点挂在环外，环点名的是环上的两个',
    plugins: [
      plugin('d', 'pending', { requires: ['sa'] }),
      plugin('a', 'pending', { requires: ['sb'], provides: ['sa'] }),
      plugin('b', 'pending', { requires: ['sa'], provides: ['sb'] }),
    ],
    of: 'd',
    expected: {
      lacking: [{ service: 'sa', chain: ['a', 'b'], root: { kind: 'cycle', instances: ['a', 'b'] } }],
      waiting: [],
    },
  },
  {
    name: '一个服务两个提供者都未启动：各自追到自己的根',
    plugins: [
      plugin('a', 'pending', { requires: ['llm'] }),
      plugin('model', 'error', { provides: ['llm'], error: '连不上' }),
      plugin('model:backup', 'disabled', { provides: ['llm'] }),
    ],
    of: 'a',
    expected: {
      lacking: [
        { service: 'llm', chain: ['model'], root: { kind: 'error', instance: 'model', error: '连不上' } },
        { service: 'llm', chain: ['model:backup'], root: { kind: 'disabled', instance: 'model:backup' } },
      ],
      waiting: [],
    },
  },
  {
    name: '一个服务两个提供者：一个在启动、一个失败时只是在等',
    plugins: [
      plugin('a', 'pending', { requires: ['llm'] }),
      plugin('model', 'error', { provides: ['llm'], error: '连不上' }),
      plugin('model:backup', 'activating', { provides: ['llm'] }),
    ],
    of: 'a',
    expected: {
      lacking: [],
      waiting: [{ service: 'llm', chain: ['model:backup'], root: { kind: 'starting', instance: 'model:backup' } }],
    },
  },
  {
    name: '提供者自己既缺又等：它无法启动，缺的那条是根，在等的那条不算',
    plugins: [
      plugin('a', 'pending', { requires: ['sb'] }),
      plugin('b', 'pending', { requires: ['sc', 'sd'], provides: ['sb'] }),
      plugin('c', 'activating', { provides: ['sc'] }),
      plugin('d', 'disabled', { provides: ['sd'] }),
    ],
    of: 'a',
    expected: {
      lacking: [{ service: 'sb', chain: ['b', 'd'], root: { kind: 'disabled', instance: 'd' } }],
      waiting: [],
    },
  },
  {
    name: '提供者缺的两样都由同一个失败的插件提供：链与根相同的只算一条',
    plugins: [
      plugin('a', 'pending', { requires: ['sb'] }),
      plugin('b', 'pending', { requires: ['sc', 'sd'], provides: ['sb'] }),
      plugin('c', 'error', { provides: ['sc', 'sd'], error: '连不上' }),
    ],
    of: 'a',
    expected: {
      lacking: [{ service: 'sb', chain: ['b', 'c'], root: { kind: 'error', instance: 'c', error: '连不上' } }],
      waiting: [],
    },
  },
  {
    name: '起点自己既缺又等：两项各列',
    plugins: [
      plugin('a', 'pending', { requires: ['llm', 'embedding'] }),
      plugin('model', 'activating', { provides: ['llm'] }),
    ],
    of: 'a',
    expected: {
      lacking: [{ service: 'embedding', chain: [], root: { kind: 'unprovided', service: 'embedding' } }],
      waiting: [{ service: 'llm', chain: ['model'], root: { kind: 'starting', instance: 'model' } }],
    },
  },
  {
    name: '有没有提供者按服务登记判：宿主在根上提供的服务不在任何插件的包清单里，不算缺',
    plugins: [plugin('a', 'pending', { requires: ['host-config', 'llm'] })],
    available: ['host-config'],
    of: 'a',
    expected: { lacking: [{ service: 'llm', chain: [], root: { kind: 'unprovided', service: 'llm' } }], waiting: [] },
  },
  {
    name: '只看 required：optional 的服务没有提供者也不算',
    plugins: [plugin('a', 'pending', { requires: ['llm'], optional: ['embedding'] })],
    of: 'a',
    expected: { lacking: [{ service: 'llm', chain: [], root: { kind: 'unprovided', service: 'llm' } }], waiting: [] },
  },
  {
    name: '已卸载在途的不算提供者',
    plugins: [plugin('a', 'pending', { requires: ['llm'] }), plugin('model', 'disposed', { provides: ['llm'] })],
    of: 'a',
    expected: { lacking: [{ service: 'llm', chain: [], root: { kind: 'unprovided', service: 'llm' } }], waiting: [] },
  },
  {
    name: 'pending 而要的都在：什么都不缺',
    plugins: [plugin('a', 'pending', { requires: ['logger'] })],
    available: ['logger'],
    of: 'a',
    expected: none,
  },
];

describe('unmetDependencies：缺与在等，沿链追到根', () => {
  it.each(CASES)('$name', ({ plugins, available = [], of, expected }) => {
    expect(unmetOf(plugins, available).get(of)).toEqual(expected);
  });

  it('只给 pending 的插件：失败、停用、在启动、运行中与正在关的不在结果里', () => {
    const result = unmetOf([
      plugin('a', 'pending', { requires: ['llm'] }),
      plugin('model', 'error', { provides: ['llm'] }),
      plugin('off', 'disabled', { requires: ['llm'] }),
      plugin('up', 'active'),
      plugin('slow', 'activating'),
      plugin('closing', 'deactivating', { requires: ['llm'] }),
    ]);
    expect([...result.keys()]).toEqual(['a']);
  });

  it('同一个服务在 uses 里出现两次只算一条', () => {
    expect(unmetOf([plugin('a', 'pending', { requires: ['llm', 'llm'] })]).get('a')?.lacking).toHaveLength(1);
  });

  it('环再大也会停下：十个插件首尾相接', () => {
    const ring = Array.from({ length: 10 }, (_, i) =>
      plugin(`p${i}`, 'pending', { requires: [`s${(i + 1) % 10}`], provides: [`s${i}`] }),
    );
    const found = unmetOf(ring).get('p0');
    expect(found?.lacking[0]?.root).toEqual({ kind: 'cycle', instances: ring.map(p => p.instanceId) });
  });
});

describe('有没有提供者：只认宿主的根与在运行、在激活的插件登记着的条目', () => {
  const unmetOfB = (provider: Plugin[], seats: Record<string, string[]>) =>
    unmetDependencies(
      [...provider, plugin('b', 'pending', { requires: ['s'] })],
      servicesBySeat(registry(seats)),
      () => undefined,
    ).get('b');

  it.each([
    ['deactivating', { kind: 'error', instance: 'a', error: '初始化失败' }],
    ['error', { kind: 'error', instance: 'a', error: '初始化失败' }],
    ['disabled', { kind: 'disabled', instance: 'a' }],
  ] as const)('登记方 a 是 %s、带失败说明、条目还在登记里：不算有提供者，必需方是缺，根是 a', (state, root) => {
    expect(unmetOfB([plugin('a', state, { error: '初始化失败' })], { s: ['a'] })).toEqual({
      lacking: [{ service: 's', chain: ['a'], root }],
      waiting: [],
    });
  });

  it('登记方 a 正在关、没有失败（重启、改配置、依赖没了，关完回到 pending 再起）、条目还在登记里：不算有提供者，必需方在等 a', () => {
    expect(unmetOfB([plugin('a', 'deactivating')], { s: ['a'] })).toEqual({
      lacking: [],
      waiting: [{ service: 's', chain: ['a'], root: { kind: 'starting', instance: 'a' } }],
    });
  });

  it.each(['active', 'activating'] as const)('登记方 a 在 %s：有提供者，不缺', state => {
    expect(unmetOfB([plugin('a', state)], { s: ['a'] })).toEqual(none);
  });

  it('登记方是宿主的根：有提供者，不缺', () => {
    expect(unmetOfB([], { s: [''] })).toEqual(none);
  });
});

describe('往下追根时各实例提供的服务：此刻登记着的并上包清单声明的', () => {
  it('包清单按插件名问，后缀实例与主实例同一份；登记着的另算在登记方名下，宿主的根登记的不算任何插件', () => {
    const declared: Record<string, string[]> = { model: ['llm'], off: ['memory'] };
    const unmet = unmetDependencies(
      [
        plugin('model:b', 'error', { name: 'model' }),
        plugin('off', 'disabled'),
        plugin('vector', 'error'),
        plugin('user', 'pending', { requires: ['llm', 'memory', 'embedding', 'host-config'] }),
      ],
      servicesBySeat(registry({ embedding: ['vector'], 'host-config': [''] })),
      name => declared[name] ?? [],
    );
    expect(unmet.get('user')?.lacking.map(({ service, chain }) => [service, chain])).toEqual([
      ['llm', ['model:b']],
      ['memory', ['off']],
      ['embedding', ['vector']],
    ]);
  });

  it('包清单的声明什么都给不出（宿主没有插件来源）：没在跑的插件认不出它会提供什么', () => {
    const unmet = unmetDependencies(
      [plugin('off', 'disabled', { provides: ['memory'] }), plugin('user', 'pending', { requires: ['memory'] })],
      servicesBySeat(registry({})),
      () => undefined,
    );
    expect(unmet.get('user')?.lacking).toEqual([
      { service: 'memory', chain: [], root: { kind: 'unprovided', service: 'memory' } },
    ]);
  });
});

describe('servicesBySeat：服务登记按登记方聚起来', () => {
  it('登记方 → 服务 → 条数；宿主的根是空串', () => {
    const bySeat = servicesBySeat(registry({ llm: ['model', '', 'model'], embedding: ['model'], 'host-config': [''] }));
    expect([...bySeat].map(([seat, counts]) => [seat, Object.fromEntries(counts)])).toEqual([
      ['model', { llm: 2, embedding: 1 }],
      ['', { llm: 1, 'host-config': 1 }],
    ]);
  });
});

describe('真的 App：提供者先发布服务、后初始化失败', () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  it('它正在关、条目还没撤回（另一个必需方关得慢）：已关完的必需方是缺，根是它失败', async () => {
    const app = new App({ logger: silent });
    cleanups.push(() => app.stop());
    const service = defineService<object>('zz-unmet-published');
    const fastUp = deferred();
    const slowUp = deferred();
    // 关得慢的必需方：提供者要等它关完才开始关、撤回条目，判缺的这一刻条目还在登记里
    const slowClosed = deferred();
    // 三道闸在用例结束时都放开，排在停机之前：前提没搭成或断言没过时，停机不会卡在等它们上
    cleanups.push(
      () => fastUp.resolve(),
      () => slowUp.resolve(),
      () => slowClosed.resolve(),
    );
    const provider = definePlugin({
      name: 'zz-unmet-provider',
      uses: { provide },
      async apply({ provide }) {
        provide.use(service, {});
        await Promise.all([fastUp.promise, slowUp.promise]);
        throw new Error('初始化失败');
      },
    });
    const fast = definePlugin({
      name: 'zz-unmet-fast',
      uses: { service },
      apply() {
        fastUp.resolve();
      },
    });
    const slow = definePlugin({
      name: 'zz-unmet-slow',
      uses: { service, lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => slowClosed.promise);
        slowUp.resolve();
      },
    });
    await Promise.all([app.plugins.register(provider), app.plugins.register(fast), app.plugins.register(slow)]);
    await vi.waitFor(() => expect(app.plugins.getPlugin(fast.name)?.state).toBe('pending'));
    const registry = app.bind({ services }).services.use;
    expect(app.plugins.getStatus().map(({ instanceId, state }) => [instanceId, state])).toEqual([
      [provider.name, 'deactivating'],
      [fast.name, 'pending'],
      [slow.name, 'deactivating'],
    ]);
    expect(registry.names(), '提供者的条目还没撤回').toContain(service.name);
    expect(
      unmetDependencies(app.plugins.getStatus(), servicesBySeat(registry), () => undefined).get(fast.name),
    ).toMatchObject({
      lacking: [{ service: service.name, chain: [provider.name], root: { kind: 'error', instance: provider.name } }],
      waiting: [],
    });
  });
});

describe('describeUnmet：启动告警、诊断与回执里的一句', () => {
  it('缺的逐条写服务、链与根的情形，在等的写等待谁启动，同一个根只写一次', () => {
    expect(
      describeUnmet({
        lacking: [
          { service: 'sb', chain: ['b', 'c'], root: { kind: 'error', instance: 'c', error: '打不开数据库' } },
          { service: 'llm', chain: ['model'], root: { kind: 'disabled', instance: 'model' } },
          { service: 'embedding', chain: [], root: { kind: 'unprovided', service: 'embedding' } },
          { service: 'sd', chain: ['d'], root: { kind: 'unprovided', service: 'se' } },
          { service: 'sa', chain: ['b'], root: { kind: 'cycle', instances: ['a', 'b'] } },
          { service: 'llm', chain: ['e', 'f'], root: { kind: 'withdrawn', instance: 'f', service: 'sf' } },
        ],
        waiting: [
          { service: 'sx', chain: ['x'], root: { kind: 'starting', instance: 'x' } },
          { service: 'sy', chain: ['y', 'x'], root: { kind: 'starting', instance: 'x' } },
        ],
      }).source,
    ).toBe(
      [
        '缺少服务 sb（b → c 失败：打不开数据库）',
        '缺少服务 llm（model 已停用）',
        '缺少服务 embedding（没有已装的插件提供）',
        '缺少服务 sd（d → 没有已装的插件提供 se）',
        '缺少服务 sa（b → 互相等待成环：a、b）',
        '缺少服务 llm（e → f 在运行但没有提供 sf）',
        '等待 x 启动',
      ].join('；'),
    );
  });

  it('根失败而没有失败说明：写「原因见日志」', () => {
    expect(
      describeUnmet({ lacking: [{ service: 's', chain: ['p'], root: { kind: 'error', instance: 'p' } }], waiting: [] })
        .source,
    ).toBe('缺少服务 s（p 失败：原因见日志）');
  });

  it('按读者语言渲染：英文读者看到英文，根的失败说明是文字对象时照样翻译', () => {
    const exclusive = Object.assign(new Error('core 的诊断句'), { code: 'exclusive-conflict', service: 'llm' });
    const unmet = unmetOf([
      plugin('a', 'pending', { requires: ['llm', 'sa'] }),
      plugin('model', 'error', { provides: ['llm'], failure: exclusive }),
      plugin('b', 'pending', { requires: ['sb'], provides: ['sa'] }),
      plugin('x', 'activating', { provides: ['sb'] }),
    ]).get('a');
    expect(unmet && resolveText(describeUnmet(unmet), ['en'])).toBe(
      'missing service llm (model failed: Service llm is registered exclusively; no other provider can be added); ' +
        'waiting for x to start',
    );
  });
});

describe('failureText：插件失败给人看的说明', () => {
  const failed = (data: Record<string, unknown>) => ({
    failure: Object.assign(new Error('core 的诊断句'), data),
  });

  it.each([
    [
      { code: 'exclusive-conflict', service: 'llm' },
      '服务 llm 为独占登记，不能再添加提供者',
      'Service llm is registered exclusively; no other provider can be added',
    ],
    [
      { code: 'service-unavailable', service: 'llm' },
      '服务 llm 当前没有提供者',
      'Service llm has no provider right now',
    ],
    [
      { code: 'service-unavailable', service: 'llm', provider: 'p' },
      '服务 llm 的提供者 p 当前不可用',
      'Provider p of service llm is not available right now',
    ],
  ])('core 自己的失败按 code 给说明：%j', (data, source, english) => {
    const text = failureText(failed(data));
    expect(typeof text === 'object' && [text.source, resolveText(text, ['en'])]).toEqual([source, english]);
  });

  it('不认识的 code、没有 code 时是原值的摘要（消息后接 cause 链各层消息的首行），没有失败时 undefined', () => {
    expect(failureText(failed({ code: 'ENOENT' }))).toBe('core 的诊断句');
    expect(failureText(failed({}))).toBe('core 的诊断句');
    const chained = new Error('打不开数据库', { cause: new Error('文件被占用\n第二行') });
    expect(failureText({ failure: chained })).toBe('打不开数据库 ← 文件被占用');
    expect(failureText({ failure: '抛出的不是 Error' })).toBe('抛出的不是 Error');
    expect(failureText({})).toBeUndefined();
  });

  it('挂了文字对象的先取它，其次按 code，再其次原值的摘要', () => {
    const t = defineTexts({ ns: 'test/doctor-failure', language: 'zh-CN', source: { broken: '坏了' } });
    const texted = withText(
      Object.assign(new Error('坏了'), { code: 'exclusive-conflict', service: 'llm' }),
      t('broken'),
    );
    expect(failureText({ failure: texted })).toBe(texted.text);
    expect(toSource(failureText(failed({ code: 'exclusive-conflict', service: 'llm' })))).toBe(
      '服务 llm 为独占登记，不能再添加提供者',
    );
  });
});
