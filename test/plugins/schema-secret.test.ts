import { describe, expect, it } from 'vitest';
import {
  type ConfigSchema,
  defaultsFrom,
  isSecretRef,
  mapSecretFields,
  parseConfig,
  type SecretPosition,
  validateConfig,
} from '../../packages/schema-config/src/index.js';

// ════════════════════════════════════════════════════════════
// schema-config 的密钥词汇：`secret: true` 的字段在配置文档里写引用 `{ $secret: '<键>' }`，值在宿主的密钥存储里。
// validateConfig 校验文档，引用合法；parseConfig 给插件用，引用还在说明键不在密钥存储里，一律拒绝激活、点名键名
// （不回落 default：默认值可能悄悄连上别的东西）。defaultsFrom 的结果会写进文档，不收密钥字段的默认值。
// ════════════════════════════════════════════════════════════

const SCHEMA = {
  apiKey: { type: 'string', label: 'Key', secret: true, required: true },
  uri: { type: 'string', label: 'URI', secret: true, default: 'mongodb://localhost:27017' },
  env: { type: 'map', label: 'Env', secret: true, default: { A: '1' } },
  plain: { type: 'map', label: 'Plain' },
  group: {
    label: 'G',
    fields: { token: { type: 'string', label: 'T', secret: true }, user: { type: 'string', label: 'U' } },
  },
  list: {
    type: 'array',
    label: 'L',
    items: { url: { type: 'string', label: 'U' }, accessToken: { type: 'string', label: 'A', secret: true } },
  },
} satisfies ConfigSchema;

describe('isSecretRef', () => {
  it.each([
    [{ $secret: 'k' }, true],
    [{ $secret: '' }, false],
    [{ $secret: 'k', $value: 'v' }, false],
    [{ $secret: 1 }, false],
    [['k'], false],
    ['k', false],
    [null, false],
  ])('%j → %s', (value, expected) => {
    expect(isSecretRef(value)).toBe(expected);
  });
});

describe('mapSecretFields', () => {
  it('只处理密钥字段（顶层、分组内、数组元素内），给出不带下标的路径；不改入参，没变化时原样返回', () => {
    const config = {
      apiKey: 'a',
      plain: { $secret: 'not-a-secret-field' },
      group: { token: 't', user: 'u' },
      list: [{ url: 'x', accessToken: 'b' }, 'bad', { url: 'y' }],
    };
    const seen: string[] = [];
    const out = mapSecretFields(SCHEMA, config, (value, at) => {
      seen.push(`${at.path}${at.inArray ? '[]' : ''}=${String(value)}`);
      return `<${String(value)}>`;
    });
    expect(seen).toEqual(['apiKey=a', 'group.token=t', 'list.accessToken[]=b']);
    expect(out).toEqual({
      apiKey: '<a>',
      plain: { $secret: 'not-a-secret-field' },
      group: { token: '<t>', user: 'u' },
      list: [{ url: 'x', accessToken: '<b>' }, 'bad', { url: 'y' }],
    });
    expect(config.apiKey).toBe('a');
    expect(mapSecretFields(SCHEMA, config, value => value)).toBe(config);
  });

  it('位置带逐层的键：字段名里的点不切开，数组元素里的不带下标，path 是逐层的键用点拼起来的', () => {
    const schema = {
      'api.key': { type: 'string', label: 'K', secret: true },
      group: { label: 'G', fields: { 'a.b': { type: 'string', label: 'T', secret: true } } },
      list: { type: 'array', label: 'L', items: { token: { type: 'string', label: 'T', secret: true } } },
    } satisfies ConfigSchema;
    const seen: SecretPosition[] = [];
    mapSecretFields(schema, { 'api.key': 'a', group: { 'a.b': 'b' }, list: [{ token: 'c' }] }, (value, at) => {
      seen.push(at);
      return value;
    });
    expect(seen).toEqual([
      { path: 'api.key', keys: ['api.key'], inArray: false },
      { path: 'group.a.b', keys: ['group', 'a.b'], inArray: false },
      { path: 'list.token', keys: ['list', 'token'], inArray: true },
    ]);
  });

  it('回调返回 undefined 时删掉这个键', () => {
    expect(mapSecretFields(SCHEMA, { apiKey: 'a', plain: {} }, () => undefined)).toEqual({ plain: {} });
  });
});

describe('validateConfig 与 parseConfig 对引用的处理', () => {
  it('validateConfig：密钥字段上的引用合法（含 map 与数组元素内），别的字段上的引用照常按类型判', () => {
    const doc = {
      apiKey: { $secret: 'k1' },
      env: { $secret: 'k2' },
      group: { token: { $secret: 'k3' }, user: { $secret: 'k4' } },
      list: [{ url: 'x', accessToken: { $secret: 'k5' } }],
    };
    expect(validateConfig(SCHEMA, doc)).toMatchObject([
      { path: 'group.user', message: '期望 string，得到 object', kind: 'invalid' },
    ]);
  });

  it('parseConfig：顶层密钥字段上还是引用时拒绝，即使有 default 也不回落，消息点名键名', () => {
    expect(() => parseConfig(SCHEMA, { apiKey: 'sk-PLACEHOLDER', uri: { $secret: 'mongo.uri' } })).toThrow(
      '配置项 uri 引用的密钥 mongo.uri 在宿主的密钥存储里没有值',
    );
    let thrown: Error | undefined;
    try {
      parseConfig(SCHEMA, { apiKey: { $secret: 'llm.apiKey' } });
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown?.name).toBe('ConfigError');
    expect(thrown?.message).toContain('llm.apiKey');
  });

  it('parseConfig：不是密钥的字段上写成引用的样子，照类型不符处理：有 default 的回落', () => {
    const warns: string[] = [];
    const parsed = parseConfig(
      { plain: { type: 'string', label: 'P', default: 'd' } },
      { plain: { $secret: 'k' } },
      {
        warn: message => void warns.push(message),
      },
    );
    expect(parsed).toEqual({ plain: 'd' });
    expect(warns).toEqual(['配置项 plain 期望 string，得到 object，改用默认值 "d"']);
  });

  it('parseConfig：map 密钥字段上的引用不当成一个名为 $secret 的映射交给插件', () => {
    expect(() => parseConfig(SCHEMA, { apiKey: 'x', env: { $secret: 'mcp.env' } })).toThrow('mcp.env');
  });

  it('parseConfig：数组元素里的悬空引用让整次解析失败，不只丢掉这一条元素', () => {
    expect(() =>
      parseConfig(SCHEMA, {
        apiKey: 'x',
        list: [
          { url: 'a', accessToken: 'tok-PLACEHOLDER' },
          { url: 'b', accessToken: { $secret: 'onebot.token' } },
        ],
      }),
    ).toThrow('onebot.token');
  });

  it('parseConfig：解析过的原值照常可用，密钥字段缺失时仍用 default', () => {
    expect(parseConfig(SCHEMA, { apiKey: 'sk-PLACEHOLDER' })).toMatchObject({
      apiKey: 'sk-PLACEHOLDER',
      uri: 'mongodb://localhost:27017',
      env: { A: '1' },
    });
  });
});

// 粘贴、手写 YAML 会把换行带进来。夹在中间的放不进请求头，fetch 的报错带着整串原值，所以在读配置时就拒绝，只写是哪一项
describe('单行的密钥字段（string）里的换行与别的控制字符', () => {
  const REASON = '夹着换行或别的控制字符';

  it.each(['\n', '\r\n', '\r', '\0', '\u0001', '\u0085'])('中间夹着 %j：拒绝，不带原值', char => {
    const apiKey = `sk-HEAD${char}TAIL`;
    expect(validateConfig(SCHEMA, { apiKey })).toMatchObject([
      { path: 'apiKey', kind: 'invalid', code: 'control-character', message: REASON },
    ]);
    expect(() => parseConfig(SCHEMA, { apiKey })).toThrow(
      expect.objectContaining({ name: 'ConfigError', message: `配置项 apiKey ${REASON}，改正后生效` }),
    );
  });

  it('不是必填的照别的无效值处置，告警不带原值', () => {
    const warnings: string[] = [];
    const raw = { apiKey: 'k', group: { token: 'HEAD\nTAIL' }, list: [{ url: 'u', accessToken: 'HEAD\nTAIL' }] };
    expect(parseConfig(SCHEMA, raw, { warn: message => warnings.push(message) })).toMatchObject({
      group: {},
      list: [{ url: 'u' }],
    });
    expect(warnings).toEqual([`配置项 group.token ${REASON}，已忽略`, `配置项 list[0].accessToken ${REASON}，已忽略`]);
  });

  it('首尾的换行去掉，只有换行的算没填；空格、制表符与别的文字原样交', () => {
    const read = (apiKey: string) => parseConfig(SCHEMA, { apiKey }).apiKey;
    expect(read('\r\nsk-PLACEHOLDER\n\n')).toBe('sk-PLACEHOLDER');
    expect(read(' 口令 带\t空白 ')).toBe(' 口令 带\t空白 ');
    expect(() => read('\n')).toThrow('缺少配置项 apiKey');
    expect(validateConfig(SCHEMA, { apiKey: 'sk-PLACEHOLDER\n' })).toEqual([]);
  });

  it('多行文字、映射与不是密钥的字段不查', () => {
    const schema = {
      pem: { type: 'textarea', label: 'P', secret: true },
      env: { type: 'map', label: 'E', secret: true },
      note: { type: 'string', label: 'N' },
    } satisfies ConfigSchema;
    const raw = { pem: 'a\nb\n', env: { PEM: 'a\nb\n' }, note: 'a\nb\n' };
    expect(validateConfig(schema, raw)).toEqual([]);
    expect(parseConfig(schema, raw)).toEqual(raw);
  });
});

describe('defaultsFrom', () => {
  it('密钥字段的默认值不写进文档（map 的默认值也不会被深合并进引用对象），必填的只写空串占位', () => {
    expect(defaultsFrom(SCHEMA)).toEqual({ apiKey: '', group: {} });
  });
});
