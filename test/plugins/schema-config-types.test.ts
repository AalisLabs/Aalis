import { describe, expect, it } from 'vitest';
import { runTscProbe } from '../helpers/tsc-probe.js';

// ════════════════════════════════════════════════════════════
// defineConfig 的 const 推导、ConfigOf 推出的配置值类型、带 session 字段的 SessionFieldsOf、写了 live 的条目的 LiveConfigOf
// 与线上类型。
//
// 负向用例不能放进 test/（test-types 绊线要求零错），故写到临时目录、spawn tsc、断言错误落点。
// 负向探针由正向夹具追加错误行而成：正向夹具零错即「去掉错误就能编过」，防恒真。
// ════════════════════════════════════════════════════════════

const GOOD = `import { CORE_CONFIG_SCHEMA, config, definePlugin, logger } from '@aalis/core';
import type { ModelRef } from '@aalis/api-llm';
import {
  type ConfigOf,
  type ConfigSchema,
  type LiveConfigOf,
  type SchemaField,
  type SessionFieldSpec,
  type SessionFieldsOf,
  type WireConfigSchema,
  type WireSchemaField,
  defineConfig,
  isSessionField,
  liveConfigReader,
  parseConfig,
} from '@aalis/schema-config';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assertType<T extends true>(): void {}

const LEVELS = ['low', 'high'] as const;

const configSchema = defineConfig({
  name: { type: 'string', label: '名称', default: 'x' },
  token: { type: 'string', label: '口令', required: true },
  note: { type: 'textarea', label: '备注' },
  port: { type: 'number', label: '端口', default: 8080 },
  // default 写成 undefined 等于没有默认值（parseConfig 按未声明处理），仍是可选
  retries: { type: 'number', label: '重试', default: undefined },
  debug: { type: 'boolean', label: '调试' },
  mode: {
    type: 'select',
    label: '模式',
    default: 'a',
    options: [
      { label: 'A', value: 'a' },
      { label: '二', value: 2 },
    ],
  },
  level: { type: 'select', label: '档位', default: 'low', options: LEVELS.map(v => ({ label: v, value: v })) },
  free: { type: 'select', label: '无选项' },
  pick: { type: 'select', label: '补全', allowCustom: true, options: [{ label: '自动', value: '' }] },
  model: { type: 'select', label: '动态', dynamicOptions: 'embedding', options: [{ label: 'A', value: 'a' }] },
  tags: { type: 'multiselect', label: '标签', default: [], options: [{ label: 'A', value: 'a' }] },
  // 选项可以带一行说明，取值照样收窄到选项值
  kinds: {
    type: 'multiselect',
    label: '类别',
    default: ['x'],
    options: [
      { label: 'X', value: 'x', description: '说明' },
      { label: 'Y', value: 'y' },
    ],
  },
  hosts: { type: 'multiselect', label: '主机', allowCustom: true, options: [{ label: 'A', value: 'a' }] },
  groups: { type: 'multiselect', label: '分组', dynamicOptions: 'toolGroups' },
  args: { type: 'list', label: '参数', default: [] },
  env: { type: 'map', label: '环境变量' },
  llm: { type: 'llm-ref', label: '模型' },
  audio: {
    label: '音频',
    fields: {
      prefer: { type: 'select', label: '后端', options: [{ label: '自动', value: '' }], default: '' },
      // 分组里写了 session 的照常在 ConfigOf 里
      think: { type: 'boolean', label: '思考', session: {} },
    },
  },
  servers: {
    type: 'array',
    label: '服务',
    default: [],
    items: {
      id: { type: 'string', label: 'ID', required: true },
      port: { type: 'number', label: '端口' },
    },
  },
  jobs: { type: 'array', label: '任务', items: { name: { type: 'string', label: '名称' } } },
  // 带 session 的顶层字段不在 ConfigOf 里（写成 undefined 的不算带）
  memo: { type: 'string', label: '附注', session: undefined },
  effort: {
    type: 'select',
    label: '思考深度',
    session: {},
    options: [
      { label: '低', value: 'low' },
      { label: '高', value: 'high' },
    ],
  },
  toolGroups: { type: 'multiselect', label: '工具分组', session: {}, default: [], dynamicOptions: 'toolGroups' },
  scope: {
    type: 'select',
    label: '范围',
    session: {},
    default: 'session',
    onInvalid: 'error',
    options: [{ label: '本会话', value: 'session' }],
  },
  depth: { type: 'number', label: '深度', session: {}, onInvalid: 'error' },
  chat: {
    type: 'llm-ref',
    label: '对话模型',
    session: {},
    validate: (value: unknown) => (typeof value === 'object' ? undefined : '不是模型引用'),
    fromText: (text: string) => ({ provider: text, model: text }),
    toText: (value: unknown) => String(value),
  },
  // 写了 live 的顶层条目不在 ConfigOf 里（写成 undefined 的不算写，按条件写的算）；同时带 session 的按带 session 算
  batch: { type: 'number', label: '每批', live: undefined },
  limit: { type: 'number', label: '上限', default: 500, live: true },
  pace: { type: 'number', label: '间隔', default: 1, live: LEVELS.length > 1 ? true : undefined },
  hint: { type: 'string', label: '提示', live: true },
  quiet: { label: '安静时段', live: true, fields: { on: { type: 'boolean', label: '开', default: false } } },
  names: { type: 'array', label: '名单', live: true, items: { id: { type: 'string', label: 'ID', required: true } } },
  tone: { type: 'string', label: '语气', default: '', session: {}, live: true },
});

type Config = ConfigOf<typeof configSchema>;
assertType<
  Equal<
    Config,
    {
      name: string;
      token: string;
      port: number;
      mode: 'a' | 2;
      level: 'low' | 'high';
      tags: 'a'[];
      kinds: ('x' | 'y')[];
      args: string[];
      audio: { prefer: ''; think?: boolean | undefined };
      servers: { id: string; port?: number | undefined }[];
      note?: string | undefined;
      retries?: number | undefined;
      debug?: boolean | undefined;
      free?: string | undefined;
      pick?: string | undefined;
      model?: string | undefined;
      hosts?: string[] | undefined;
      groups?: string[] | undefined;
      env?: Record<string, string> | undefined;
      llm?: ModelRef | undefined;
      jobs?: { name?: string | undefined }[] | undefined;
      memo?: string | undefined;
      batch?: number | undefined;
    }
  >
>();

// 带 session 的顶层字段经读取器读到的值：有 default 的必有，严格的为 unknown
type Fields = SessionFieldsOf<typeof configSchema>;
assertType<
  Equal<
    Fields,
    {
      toolGroups: string[];
      scope: unknown;
      tone: string;
      effort?: 'low' | 'high' | undefined;
      depth?: unknown;
      chat?: ModelRef | undefined;
    }
  >
>();
declare const fields: Fields;

// 写了 live 的条目用时读到的值
const readLive = liveConfigReader(configSchema);
assertType<
  Equal<
    LiveConfigOf<typeof configSchema>,
    { limit: number; pace: number; quiet: { on: boolean }; hint?: string | undefined; names?: { id: string }[] | undefined }
  >
>();
assertType<Equal<ReturnType<typeof readLive>, LiveConfigOf<typeof configSchema>>>();

// 经 JSON 下发的 schema：插件声明的 schema 可以直接给出去，session 留在线上类型里
const wire: WireConfigSchema = configSchema;
void wire;
const wireField: WireSchemaField = { type: 'select', label: '档位', session: {} };

// isSessionField 是类型守卫：判过之后直接读 session
declare const entry: unknown;
if (isSessionField(entry)) {
  const spec: SessionFieldSpec = entry.session;
  void spec;
}

// 返回值可赋给 ConfigSchema 与 PluginMeta.configSchema；parseConfig 的返回类型即 ConfigOf，可改写
const asSchema: ConfigSchema = configSchema;
void asSchema;
export default definePlugin({
  name: 'probe-schema-config',
  configSchema,
  uses: { config, logger },
  apply({ config, logger }) {
    const cfg = parseConfig(configSchema, config.use, logger.use);
    assertType<Equal<typeof cfg, Config>>();
    cfg.port = Math.max(1, cfg.port);
    cfg.args.push('-v');
  },
});

// 运行时改写 options（WebUI 读的是这个活对象）：经 ConfigSchema / SchemaField 类型的引用
const mutable: ConfigSchema = configSchema;
const group = mutable.audio;
if (group && 'fields' in group && group.fields.prefer) {
  group.fields.prefer.options = [{ label: '自动', value: '' }, ...['whisper'].map(p => ({ label: p, value: p }))];
}
const prefer: SchemaField = configSchema.audio.fields.prefer;
prefer.options?.push({ label: 'asr', value: 'asr', description: '语音识别' });

// 宽类型 schema 照常可用
const core = parseConfig(CORE_CONFIG_SCHEMA, {});
void core.name;
`;

const BAD_LINES = [
  "const badLiteral: Config['mode'] = 'z'; // BAD-NARROW",
  'declare const parsed: Config; const badOptional: number = parsed.note.length; // BAD-OPTIONAL',
  "configSchema.audio.fields.prefer.options = [{ label: 'y', value: 'other' }]; // BAD-READONLY",
  "defineConfig({ x: { type: 'nope', label: 'X' } }); // BAD-TYPE",
  'parseConfig(configSchema, {}).effort; // BAD-CONFIG-SESSION',
  'parseConfig(configSchema, {}).limit; // BAD-CONFIG-LIVE',
  "defineConfig({ g: { label: 'G', fields: { x: { type: 'string', label: 'X', live: true } } } }); // BAD-LIVE-GROUP",
  "defineConfig({ a: { type: 'array', label: 'A', items: { x: { type: 'string', label: 'X', live: true } } } }); // BAD-LIVE-ITEM",
  "defineConfig({ x: { type: 'string', label: 'X', live: false } }); // BAD-LIVE-FALSE",
  'const effort: string = fields.effort; // BAD-FIELD-OPTIONAL',
  'const scope: string = fields.scope; // BAD-STRICT',
  'wireField.validate; // BAD-WIRE',
];
const BAD = `${GOOD}\n${BAD_LINES.join('\n')}\n`;

function lineOf(source: string, marker: string): number {
  return source.split('\n').findIndex(l => l.includes(marker)) + 1;
}

describe('defineConfig / ConfigOf / SessionFieldsOf / LiveConfigOf 类型', () => {
  it('正向：字面量保留、ConfigOf 推导（不含带 session 与写了 live 的顶层条目）、SessionFieldsOf 只含前者、LiveConfigOf 只含后者、可赋给 ConfigSchema、PluginMeta.configSchema 与 WireConfigSchema、经宽类型引用改写 options、isSessionField 收窄', () => {
    const errs = runTscProbe(GOOD);
    expect(errs, `合法声明必须放行，实际：${errs.join('\n') || '（零错误）'}`).toEqual([]);
  });

  it('负向：选项外的字面量、未判空的可选字段、直接改写推出的只读属性、未登记的字段类型、插件配置里读带 session 与写了 live 的键、分组与数组元素里写 live、live 写 false、没有 default 的会话字段当必有、严格会话字段当具体类型、线上字段读函数成员各报一条', () => {
    const errs = runTscProbe(BAD);
    expect(errs, `应恰好 ${BAD_LINES.length} 条错误，实际：\n${errs.join('\n')}`).toHaveLength(BAD_LINES.length);
    const markers = [
      'BAD-NARROW',
      'BAD-OPTIONAL',
      'BAD-READONLY',
      'BAD-TYPE',
      'BAD-CONFIG-SESSION',
      'BAD-CONFIG-LIVE',
      'BAD-LIVE-GROUP',
      'BAD-LIVE-ITEM',
      'BAD-LIVE-FALSE',
      'BAD-FIELD-OPTIONAL',
      'BAD-STRICT',
      'BAD-WIRE',
    ];
    for (const marker of markers) {
      const line = lineOf(BAD, marker);
      expect(
        errs.some(e => e.includes(`fixture.ts(${line},`)),
        `${marker} 应报错：\n${errs.join('\n')}`,
      ).toBe(true);
    }
  });
});
