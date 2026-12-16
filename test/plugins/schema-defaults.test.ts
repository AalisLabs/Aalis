import { describe, expect, it } from 'vitest';
import {
  type ConfigSchema,
  defaultsFrom,
  mapSecretFields,
  parseConfig,
  validateConfig,
} from '../../packages/schema-config/src/index.js';

// ════════════════════════════════════════════════════════════
// defaultsFrom：configSchema 是插件配置的唯一声明来源，默认值全部由此派生。
// 派生规则一旦漂移，49 个包的首启配置与 yaml 回填会一起歪，所以单独钉住。
// ════════════════════════════════════════════════════════════
describe('schema 自己的键名是 __proto__（JSON 解出的 schema 才有这样的自有键）', () => {
  const schema = JSON.parse(
    '{"ok":{"type":"string","label":"K","default":"d"},"__proto__":{"label":"G","fields":{"polluted":{"type":"string","label":"P","default":"yes"}}}}',
  ) as ConfigSchema;

  it('defaultsFrom 与 parseConfig 跳过它：结果的原型不变，别的字段照常', () => {
    for (const out of [defaultsFrom(schema), parseConfig(schema, {}) as Record<string, unknown>]) {
      expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
      expect((out as { polluted?: unknown }).polluted).toBeUndefined();
      expect(out).toEqual({ ok: 'd' });
    }
  });

  it('mapSecretFields 跳过它：配置里同名的自有键不交给回调，结果的原型不变', () => {
    const secret = JSON.parse('{"__proto__":{"type":"string","label":"S","secret":true}}') as ConfigSchema;
    const config = JSON.parse('{"__proto__":"x-PLACEHOLDER"}') as Record<string, unknown>;
    const seen: unknown[] = [];
    const out = mapSecretFields(secret, config, value => {
      seen.push(value);
      return { $secret: 'k' };
    });
    expect(seen).toEqual([]);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });
});

describe('defaultsFrom 派生规则', () => {
  it('平面字段取 default；没写 default 的不产出键', () => {
    const schema: ConfigSchema = {
      a: { type: 'number', label: 'A', default: 5 },
      b: { type: 'string', label: 'B' },
    };
    expect(defaultsFrom(schema)).toEqual({ a: 5 });
  });

  it('SchemaGroup 递归 fields，总是产出嵌套对象', () => {
    const schema: ConfigSchema = {
      g: {
        label: 'G',
        fields: { x: { type: 'boolean', label: 'X', default: true }, y: { type: 'string', label: 'Y' } },
      },
      empty: { label: 'E', fields: {} },
    };
    expect(defaultsFrom(schema)).toEqual({ g: { x: true }, empty: {} });
  });

  it('SchemaArray 取 default 数组', () => {
    const schema: ConfigSchema = {
      list: { type: 'array', label: 'L', items: { k: { type: 'string', label: 'K' } }, default: [{ k: 'v' }] },
    };
    expect(defaultsFrom(schema)).toEqual({ list: [{ k: 'v' }] });
  });

  it('必填的字符串密钥字段产出空串占位，有没有默认值都一样（分组里的也是）', () => {
    const schema: ConfigSchema = {
      apiKey: { type: 'string', label: 'K', required: true, secret: true },
      uri: { type: 'string', label: 'U', required: true, secret: true, default: 'mongodb://localhost:27017' },
      g: { label: 'G', fields: { token: { type: 'textarea', label: 'T', required: true, secret: true } } },
    };
    expect(defaultsFrom(schema)).toEqual({ apiKey: '', uri: '', g: { token: '' } });
  });

  it('必填、没有默认值的 string、textarea 产出空串；select（空串不是它的取值）、非字符串与外来类型的不产出', () => {
    const schema = {
      s: { type: 'string', label: 'S', required: true },
      t: { type: 'textarea', label: 'T', required: true },
      c: { type: 'select', label: 'C', required: true, options: [{ label: 'A', value: 'a' }] },
      n: { type: 'number', label: 'N', required: true },
      b: { type: 'boolean', label: 'B', required: true },
      l: { type: 'list', label: 'L', required: true },
      m: { type: 'multiselect', label: 'M', required: true },
      env: { type: 'map', label: 'E', required: true, secret: true, default: { A: '1' } },
      ref: { type: 'llm-ref', label: 'R', required: true },
      kept: { type: 'string', label: 'D', required: true, default: 'x' },
    } as unknown as ConfigSchema;
    expect(defaultsFrom(schema)).toEqual({ s: '', t: '', kept: 'x' });
  });

  it('可选的密钥字段不产出，数组元素里的必填字段不产出', () => {
    const schema: ConfigSchema = {
      key: { type: 'string', label: 'K', secret: true },
      uri: { type: 'string', label: 'U', secret: true, default: 'mongodb://localhost:27017' },
      list: { type: 'array', label: 'L', items: { url: { type: 'string', label: 'U', required: true } } },
    };
    expect(defaultsFrom(schema)).toEqual({});
  });

  it('空串占位与没写这个键同义：校验报的问题与解析出的取值都相同', () => {
    const schema: ConfigSchema = {
      apiKey: { type: 'string', label: 'K', required: true, secret: true },
      uri: { type: 'string', label: 'U', required: true, secret: true, default: 'mongodb://localhost:27017' },
      prompt: { type: 'textarea', label: 'M', required: true },
      path: { type: 'string', label: 'P', required: true, format: 'absolute-path' },
    };
    const placeholders = defaultsFrom(schema);
    expect(Object.keys(placeholders)).toEqual(['apiKey', 'uri', 'prompt', 'path']);
    expect(validateConfig(schema, placeholders)).toEqual(validateConfig(schema, {}));
    const failure = (config: Record<string, unknown>) => {
      try {
        parseConfig(schema, config);
      } catch (err) {
        return (err as Error).message;
      }
    };
    expect(failure(placeholders)).toBe(failure({}));
    const withDefaults: ConfigSchema = {
      apiKey: { type: 'string', label: 'K', required: true, secret: true, default: 'sk-PLACEHOLDER' },
      uri: { type: 'string', label: 'U', required: true, secret: true, default: 'mongodb://localhost:27017' },
    };
    expect(defaultsFrom(withDefaults)).toEqual({ apiKey: '', uri: '' });
    expect(parseConfig(withDefaults, defaultsFrom(withDefaults))).toEqual({
      apiKey: 'sk-PLACEHOLDER',
      uri: 'mongodb://localhost:27017',
    });
  });

  it('undefined / 空 schema 产出空对象', () => {
    expect(defaultsFrom(undefined)).toEqual({});
    expect(defaultsFrom({})).toEqual({});
  });

  it('default 显式为 falsy 值（0 / false / 空串 / 空数组）也如实产出', () => {
    const schema: ConfigSchema = {
      n: { type: 'number', label: 'N', default: 0 },
      b: { type: 'boolean', label: 'B', default: false },
      s: { type: 'string', label: 'S', default: '' },
      l: { type: 'multiselect', label: 'L', default: [] },
    };
    expect(defaultsFrom(schema)).toEqual({ n: 0, b: false, s: '', l: [] });
  });

  it('array / object default 返回拷贝，改派生结果不写脏 schema', () => {
    const hosts = ['localhost'];
    const job = { k: 'v' };
    const extra = { host: '127.0.0.1' };
    const schema: ConfigSchema = {
      hosts: { type: 'multiselect', label: 'H', default: hosts },
      list: { type: 'array', label: 'L', items: { k: { type: 'string', label: 'K' } }, default: [job] },
      extra: { type: 'textarea', label: 'E', default: extra },
    };
    const derived = defaultsFrom(schema) as {
      hosts: string[];
      list: Array<{ k: string }>;
      extra: { host: string };
    };
    derived.hosts.push('injected');
    derived.list[0].k = 'mutated';
    derived.list.push({ k: 'x' });
    derived.extra.host = 'mutated';
    expect(hosts).toEqual(['localhost']);
    expect(job).toEqual({ k: 'v' });
    expect(extra).toEqual({ host: '127.0.0.1' });
    expect(defaultsFrom(schema)).toEqual({
      hosts: ['localhost'],
      list: [{ k: 'v' }],
      extra: { host: '127.0.0.1' },
    });
  });

  it('数组里的数组 default 也拷开：改派生结果的内层不写脏 schema', () => {
    const row = [1];
    const schema: ConfigSchema = { grid: { type: 'textarea', label: 'G', default: [row] } };
    (defaultsFrom(schema) as { grid: number[][] }).grid[0].push(2);
    expect(row).toEqual([1]);
  });

  it('默认值同样只收纯数据：Date 这类 default 抛错，点名种类', () => {
    const schema: ConfigSchema = { stamp: { type: 'string', label: 'S', default: new Date('2020-01-01') } };
    expect(() => defaultsFrom(schema)).toThrow('is not plain data: Date');
  });

  it('default 写成 undefined 的字段不产出键', () => {
    const schema: ConfigSchema = { n: { type: 'number', label: 'N', default: undefined } };
    expect(Object.keys(defaultsFrom(schema))).toEqual([]);
  });

  it('必填的 string、textarea 把 default 写成 undefined：与没写 default 同样产出空串占位', () => {
    const schema: ConfigSchema = {
      s: { type: 'string', label: 'S', required: true, default: undefined },
      t: { type: 'textarea', label: 'T', required: true, default: undefined },
    };
    expect(defaultsFrom(schema)).toEqual({ s: '', t: '' });
  });
});
