import { describe, expect, it } from 'vitest';
import {
  type ConfigSchema,
  defaultsFrom,
  isLiveEntry,
  liveConfigReader,
  parseConfig,
  type SchemaField,
  validateConfig,
} from '../../packages/schema-config/src/index.js';

// ════════════════════════════════════════════════════════════
// 改了当场生效、不重载插件的顶层条目（live）
//
// parseConfig 不交出它们，插件经 liveConfigReader 用时现读；可按会话覆盖的字段同样不重载，另由会话设置的读取器读。
// 读取不抛错：会让读取抛错的写法在造读取器时就拒绝。validateConfig 与 defaultsFrom 照常把它们当 schema 字段。
// 类型层见 schema-config-types。
// ════════════════════════════════════════════════════════════

const field = (type: string, extra?: Record<string, unknown>) => ({ type, label: 'F', ...extra }) as SchemaField;

/** 普通、live、可按会话覆盖、两个都写的各一项，分组与数组整块标 live */
const SCHEMA = {
  uri: field('string', { default: 'x' }),
  limit: field('number', { default: 500, live: true }),
  hint: field('string', { live: true }),
  mood: field('string', { default: 'calm', session: {} }),
  both: field('string', { default: 'b', session: {}, live: true }),
  group: { label: 'G', live: true, fields: { on: field('boolean', { default: true }) } },
  rows: {
    type: 'array',
    label: 'R',
    live: true,
    default: [],
    items: { id: field('string', { required: true }), n: field('number', { default: 1 }) },
  },
} as ConfigSchema;

function logged<T>(run: (logger: { warn(message: string): void }) => T) {
  const warns: string[] = [];
  return { value: run({ warn: message => void warns.push(message) }), warns };
}

describe('isLiveEntry', () => {
  it('写了 live 的字段、分组、数组都算，可按会话覆盖的字段自动算；没写、写成 undefined 的不算', () => {
    const live = Object.keys(SCHEMA).filter(key => isLiveEntry(SCHEMA[key]));
    expect(live).toEqual(['limit', 'hint', 'mood', 'both', 'group', 'rows']);
    expect(isLiveEntry(field('string', { live: undefined }))).toBe(false);
    expect(isLiveEntry({ label: 'G', session: {}, fields: {} }), '分组上写 session 不算').toBe(false);
    expect(isLiveEntry(null)).toBe(false);
  });
});

describe('parseConfig 与 live 条目', () => {
  it('不交出、不补默认值，配置里有这个键也不告警；别的键照旧', () => {
    const { value, warns } = logged(logger =>
      parseConfig(SCHEMA, { uri: 'u', limit: 5, group: { on: false }, rows: 'bad', stray: 1 }, logger),
    );
    expect(value).toEqual({ uri: 'u' });
    expect(warns).toEqual(['配置项 stray 不在 schema 中，已忽略']);
  });

  it('validateConfig 与 defaultsFrom 照常把它当 schema 字段', () => {
    expect(validateConfig(SCHEMA, { limit: 'abc' }).map(issue => issue.path)).toEqual(['limit']);
    expect(defaultsFrom(SCHEMA)).toMatchObject({ limit: 500, group: { on: true }, rows: [] });
  });
});

describe('liveConfigReader', () => {
  const read = liveConfigReader(SCHEMA);

  it('只交出写了 live、又不可按会话覆盖的条目；别的键不交出、不告警', () => {
    const { value, warns } = logged(logger =>
      read({ uri: 'u', limit: 5, hint: 'h', mood: 'm', both: 'c', group: { on: false }, stray: 1 }, logger),
    );
    expect(value).toEqual({ limit: 5, hint: 'h', group: { on: false }, rows: [] });
    expect(warns).toEqual([]);
  });

  it('没写的取默认值，没有默认值的省略；坏值按 parseConfig 同一套回落并告警，不给日志器就不告警', () => {
    expect(read({})).toEqual({ limit: 500, group: { on: true }, rows: [] });
    const bad = { limit: 'abc', rows: [{ n: 2 }, { id: 'a' }] };
    const { value, warns } = logged(logger => read(bad, logger));
    expect(value).toEqual({ limit: 500, group: { on: true }, rows: [{ id: 'a', n: 1 }] });
    expect(warns).toHaveLength(2);
    expect(read(bad)).toEqual(value);
  });

  it('按读的那一刻的 schema 解析：运行时换掉条目补上的选项认得', () => {
    const select = (...values: string[]) =>
      field('select', { default: 'a', live: true, options: values.map(value => ({ label: value, value })) });
    const schema: ConfigSchema = { model: select('a') };
    const readModel = liveConfigReader(schema);
    schema.model = select('a', 'b');
    expect(readModel({ model: 'b' })).toEqual({ model: 'b' });
  });

  it('每次读到的是新拷贝：改了交出的值不影响下一次读，也不改传进来的配置', () => {
    const raw = { rows: [{ id: 'a' }] };
    (read(raw) as { rows: unknown[] }).rows.push('zz');
    expect(read(raw)).toMatchObject({ rows: [{ id: 'a', n: 1 }] });
    expect(raw).toEqual({ rows: [{ id: 'a' }] });
  });

  it.each([
    ['secret', { k: field('string', { live: true, secret: true }) }, 'k'],
    ["onInvalid: 'error'", { k: field('number', { live: true, default: 1, onInvalid: 'error' }) }, 'k'],
    ['没有默认值的 required', { k: field('string', { live: true, required: true }) }, 'k'],
    ['分组里的 secret', { g: { label: 'G', live: true, fields: { k: field('string', { secret: true }) } } }, 'g.k'],
    [
      '分组里没有默认值的 required',
      { g: { label: 'G', live: true, fields: { k: field('string', { required: true }) } } },
      'g.k',
    ],
    [
      '数组元素里的 secret',
      { a: { type: 'array', label: 'A', live: true, items: { k: field('string', { secret: true }) } } },
      'a.k',
    ],
    [
      "数组元素里的 onInvalid: 'error'",
      { a: { type: 'array', label: 'A', live: true, items: { k: field('number', { onInvalid: 'error' }) } } },
      'a.k',
    ],
    [
      "数组自己的 onInvalid: 'error'",
      { a: { type: 'array', label: 'A', live: true, onInvalid: 'error', items: {} } },
      'a',
    ],
  ])('会让读取抛错的写法在造读取器时拒绝并点名：%s', (_rule, schema, path) => {
    expect(() => liveConfigReader(schema as ConfigSchema)).toThrow(TypeError);
    expect(() => liveConfigReader(schema as ConfigSchema)).toThrow(`live 条目 ${path}：`);
  });

  it('不让读取抛错的写法照收：有默认值的 required，数组元素里的 required（缺了只丢那一条），不是 live 的条目随便写', () => {
    const schema = {
      k: field('string', { live: true, required: true, default: 'd' }),
      a: { type: 'array', label: 'A', live: true, items: { id: field('string', { required: true }) } },
      token: field('string', { required: true, secret: true, onInvalid: 'error' }),
      mood: field('string', { session: {}, onInvalid: 'error' }),
    } as ConfigSchema;
    expect(liveConfigReader(schema)({ k: '', a: [{}, { id: 'x' }] })).toEqual({ k: 'd', a: [{ id: 'x' }] });
  });
});
