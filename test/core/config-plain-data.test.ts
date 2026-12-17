import { afterEach, describe, expect, it } from 'vitest';
import { createConfigStore } from '../../packages/core/src/config-store.js';
import {
  type App,
  type ConfigDocument,
  config,
  definePlugin,
  type HostConfig,
  hostConfig,
} from '../../packages/core/src/index.js';
import type { ConfigSchema } from '../../packages/schema-config/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// @aalis/core — 配置文档只收纯数据
//
// 文档、密钥存储与 host-config 的写方法收下的值都过同一个拷贝（schema-config 的 cloneConfigValue）：null、布尔、字符串、
// 有限数、纯对象与普通数组之外的值拒收，报错点名位置与种类。读入时拒收的整份不生效；写入时拒收的文档与运行态都不动。
// App 的登记与重载见 config-copy-refusal.test.ts，拷贝函数本身见 test/plugins/schema-clone-config-value.test.ts。
// ════════════════════════════════════════════════════════════

class Box {
  k = 1;
}
const SCHEMA = { apiKey: { type: 'string', label: 'Key', secret: true } } satisfies ConfigSchema;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

function world(doc: Partial<ConfigDocument>, secrets: Record<string, unknown> = {}) {
  const emit: { config?: (next: ConfigDocument) => void; secrets?: (next: Record<string, unknown>) => void } = {};
  // 每次落盘收到的文档
  const saved: ConfigDocument[] = [];
  const { app, store } = hostedApp(doc, {
    provider: {
      save: config => void saved.push(config),
      watch: cb => {
        emit.config = cb;
        return () => {};
      },
    },
    secrets: {
      values: secrets,
      provider: {
        save: () => {},
        watch: cb => {
          emit.secrets = cb;
          return () => {};
        },
      },
    },
  });
  apps.push(app);
  const host = (): HostConfig => app.bind({ hostConfig }).hostConfig.use;
  // 文件层推来的变更生效时通知 watch 的订阅方；文档在内存里变了通知 subscribe 的订阅方（隔一个微任务）
  const notified = { file: 0, written: 0 };
  store.watch(() => notified.file++);
  store.subscribe(() => notified.written++);
  return { app, store, host, emit, notified, saved };
}

describe('读入：配置文档与密钥文件', () => {
  it.each<[string, Partial<ConfigDocument>, Record<string, unknown>, string]>([
    [
      '插件配置段里的 Date',
      { plugins: { p: { since: new Date(0) } } },
      {},
      '"plugins.p.since" is not plain data: Date',
    ],
    ['plugins 本身是 Map', { plugins: new Map() as never }, {}, '"plugins" is not plain data: Map'],
    ['别的顶层键里的 Map', { extra: { rows: [new Map()] } }, {}, '"extra.rows[0]" is not plain data: Map'],
    ['别的顶层键是 NaN', { ratio: Number.NaN }, {}, '"ratio" is not plain data: NaN'],
    ['密钥的值是 Set', {}, { 'p.apiKey': new Set(['a']) }, '"p.apiKey" is not plain data: Set'],
    [
      '服务偏好里的 NaN',
      { servicePreferences: { llm: Number.NaN } as never },
      {},
      '"servicePreferences.llm" is not plain data: NaN',
    ],
    [
      '本插件偏好里的 Date',
      { pluginServicePreferences: { p: { llm: new Date(0) } } as never },
      {},
      '"pluginServicePreferences.p.llm" is not plain data: Date',
    ],
    [
      '停用名单里的 Date',
      { disabledPlugins: [new Date(0)] as never },
      {},
      '"disabledPlugins[0]" is not plain data: Date',
    ],
  ])('建存储时拒收：%s，报错点名位置与种类', (_label, doc, secrets, message) => {
    expect(() => createConfigStore({ logLevel: 'error', plugins: {}, ...doc }, undefined, { values: secrets })).toThrow(
      `The config value at ${message}`,
    );
  });

  it('整份文档、整份密钥不是纯对象（根节点带 YAML 标签时读出的 Map、Set、Date）：建存储时拒收，变更时抛给文件层', () => {
    for (const root of [new Map(), new Set(['a']), new Date(0)]) {
      expect(() => createConfigStore(root as never)).toThrow('A config must be a plain object');
      expect(() => createConfigStore({}, undefined, { values: root as never })).toThrow(
        'A config must be a plain object',
      );
    }
    const w = world({ plugins: { p: { model: 'x' } } }, { k: 'v' });
    for (const root of [new Map(), new Set(['a']), new Date(0)]) {
      expect(() => w.emit.config?.(root as never)).toThrow('A config must be a plain object');
      expect(() => w.emit.secrets?.(root as never)).toThrow('A config must be a plain object');
    }
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'x' });
    expect(w.notified.file).toBe(0);
  });

  it('配置文件的变更里有纯数据之外的值：抛给文件层，文档不动，不通知', () => {
    const w = world({ plugins: { p: { model: 'x' } } });
    expect(() => w.emit.config?.({ logLevel: 'error', plugins: { p: { model: 'y', since: new Date(0) } } })).toThrow(
      'The config value at "plugins.p.since" is not plain data: Date',
    );
    expect(() =>
      w.emit.config?.({ logLevel: 'error', plugins: { p: { model: 'y' } }, extra: Number.POSITIVE_INFINITY }),
    ).toThrow('The config value at "extra" is not plain data: Infinity');
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'x' });
    expect(Object.hasOwn(w.store.getAll(), 'extra')).toBe(false);
    expect(w.notified.file).toBe(0);
  });

  it('密钥文件的变更里有纯数据之外的值：抛给文件层，存着的密钥不动，不通知', () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' } } } }, { k: 'sk-PLACEHOLDER-OLD' });
    expect(() => w.emit.secrets?.({ k: 'sk-PLACEHOLDER-NEW', other: new Set(['a']) })).toThrow(
      'The config value at "other" is not plain data: Set',
    );
    expect(w.store.resolvePluginConfig('p', SCHEMA).config).toEqual({ apiKey: 'sk-PLACEHOLDER-OLD' });
    expect(w.notified.file).toBe(0);
  });
});

describe('写入：host-config 的三个写方法', () => {
  it('set 与 setPluginConfig 当场抛给调用方：Date 与类实例都拒收，文档不动，不通知', async () => {
    const w = world({ plugins: { p: { model: 'x' } }, extra: { v: 1 } });
    expect(() => w.host().set('extra', { v: 2, at: new Date(0) })).toThrow(
      'The config value at "at" is not plain data: Date',
    );
    expect(() => w.host().setPluginConfig('p', { model: 'y', box: new Box() })).toThrow(
      'The config value at "box" is not plain data: Box',
    );
    expect(w.host().get('extra')).toEqual({ v: 1 });
    expect(w.host().getPluginConfig('p')).toEqual({ model: 'x' });
    await pluginsSettled(w.app);
    expect(w.notified.written).toBe(0);
  });

  it('applyPluginConfig 返回被拒的 Promise：运行态与文档都不动，插件不重载', async () => {
    const w = world({ plugins: { p: { ratio: 1 } } });
    const seen: unknown[] = [];
    const p = definePlugin({ name: 'p', uses: { config }, apply: ({ config }) => void seen.push(config.use) });
    await registerFromDoc(w.app, w.store, p);
    await expect(w.host().applyPluginConfig('p', { ratio: Number.NaN })).rejects.toThrow(
      'The config value at "ratio" is not plain data: NaN',
    );
    await expect(w.host().applyPluginConfig('p', { ratio: 2, list: [new Box()] })).rejects.toThrow(
      'The config value at "list[0]" is not plain data: Box',
    );
    await pluginsSettled(w.app);
    expect(seen).toEqual([{ ratio: 1 }]);
    expect(w.app.plugins.getPlugin('p')?.config).toEqual({ ratio: 1 });
    expect(w.store.getPluginConfig('p')).toEqual({ ratio: 1 });
    expect(w.notified.written).toBe(0);
  });

  it('值是 undefined 的键当作没写：写进文档的没有这个键；set(key, undefined) 把这个键从文档里删掉', () => {
    const w = world({ plugins: { p: {} }, extra: { v: 1 } });
    w.host().setPluginConfig('p', { model: 'y', gone: undefined, nested: { gone: undefined, kept: 1 } });
    expect(w.store.getPluginConfig('p')).toStrictEqual({ model: 'y', nested: { kept: 1 } });
    w.host().set('extra', undefined);
    expect(w.host().get('extra')).toBeUndefined();
    expect(Object.keys(w.host().getAll())).not.toContain('extra');
  });

  describe('文档里的嵌套从文档的根数起至多 64 层：set 写的值从第 2 层起，插件配置段从第 3 层起', () => {
    /** depth 层的纯对象：最里面一层是 { leaf: 1 } */
    const nested = (depth: number): Record<string, unknown> => {
      let value: Record<string, unknown> = { leaf: 1 };
      for (let i = 1; i < depth; i++) value = { a: value };
      return value;
    };
    const tooDeep = (depth: number) =>
      new Error(
        `The config value at "${Array.from({ length: depth }, () => 'a').join('.')}" is nested deeper than 64 levels`,
      );

    it('set：63 层的值收下、随后能落盘；64 层的当场抛错，文档不动', async () => {
      const w = world({ plugins: {} });
      w.host().set('notes', nested(63));
      await expect(w.host().save()).resolves.toBeUndefined();
      expect(w.saved.at(-1)?.notes).toEqual(nested(63));
      expect(() => w.host().set('notes', nested(64))).toThrow(tooDeep(63));
      expect(w.host().get('notes')).toEqual(nested(63));
    });

    it('setPluginConfig：62 层的配置段收下、随后能落盘；63 层的当场抛错，文档不动', async () => {
      const w = world({ plugins: { p: { model: 'x' } } });
      w.host().setPluginConfig('p', nested(62));
      await expect(w.host().save()).resolves.toBeUndefined();
      expect(w.saved.at(-1)?.plugins.p).toEqual(nested(62));
      expect(() => w.host().setPluginConfig('p', nested(63))).toThrow(tooDeep(62));
      expect(w.host().getPluginConfig('p')).toEqual(nested(62));
    });

    it('applyPluginConfig：62 层的配置段受理并落盘；63 层的返回被拒的 Promise，运行态与文档都不动', async () => {
      const w = world({ plugins: { p: { model: 'x' } } });
      await registerFromDoc(w.app, w.store, definePlugin({ name: 'p', apply() {} }));
      expect(await w.host().applyPluginConfig('p', nested(62))).toEqual({
        status: 'applied',
        reloaded: true,
        changed: true,
        trimmed: [],
      });
      expect(w.saved.at(-1)?.plugins.p).toEqual(nested(62));
      await expect(w.host().applyPluginConfig('p', nested(63))).rejects.toThrow(tooDeep(62));
      await pluginsSettled(w.app);
      expect(w.app.plugins.getPlugin('p')?.config).toEqual(nested(62));
      expect(w.store.getPluginConfig('p')).toEqual(nested(62));
    });

    it('applyPluginConfig：提交的不深，补进 schema 的默认值之后配置段有 63 层：同样返回被拒的 Promise，运行态与文档都不动', async () => {
      // 外来类型的字段，取值是任意的纯数据
      const schema = {
        model: { type: 'string', label: 'M' },
        ref: { type: 'llm-ref', label: 'R', default: nested(62) },
      } as unknown as ConfigSchema;
      const w = world({ plugins: { p: { model: 'x', ref: 'r' } } });
      await registerFromDoc(w.app, w.store, definePlugin({ name: 'p', configSchema: schema, apply() {} }));
      await expect(w.host().applyPluginConfig('p', { model: 'y' })).rejects.toThrow('nested deeper than 64 levels');
      await pluginsSettled(w.app);
      expect(w.app.plugins.getPlugin('p')?.config).toEqual({ model: 'x', ref: 'r' });
      expect(w.store.getPluginConfig('p')).toEqual({ model: 'x', ref: 'r' });
    });
  });

  it.each(['__proto__', 'constructor', 'prototype'])('set 不收名叫 %s 的顶层键：文档不动，之后照常落盘', async key => {
    const w = world({ plugins: { p: {} } });
    const before = structuredClone(w.store.getAll());
    w.host().set(key, { a: 1 });
    expect(Object.getPrototypeOf(w.store.getAll())).toBe(Object.prototype);
    expect(w.store.getAll()).toStrictEqual(before);
    await expect(w.store.persist({ header: [], keys: [] })).resolves.toEqual({ saved: true });
    expect(w.saved.at(-1)).toStrictEqual(before);
    expect(w.notified.written).toBe(0);
  });
});
