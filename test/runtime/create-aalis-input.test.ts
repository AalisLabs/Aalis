import { describe, expect, it } from 'vitest';
import {
  parseChannel,
  parseIndexSelection,
  parseRegistry,
  parseWebuiHost,
  positionalArgs,
  validateNpmName,
} from '../../packages/create-aalis/src/cli.js';
import {
  parseYesNo,
  parseRegistry as pluginParseRegistry,
  positionalArgs as pluginPositionalArgs,
  renderIndexTs,
  validateNpmName as validatePluginName,
} from '../../packages/create-aalis-plugin/src/cli.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';

// ════════════════════════════════════════════════════════════
// create-aalis / create-aalis-plugin — 交互输入校验（纯函数）
// 覆盖「打错也过闸」类问题：1,2 / 1, 2 / 1 2 等价；字母/越界/重复/单选多填都报错重问。
// ════════════════════════════════════════════════════════════

describe('parseIndexSelection（序号选择，兼容逗号/空格）', () => {
  it('逗号、逗号+空格、纯空格三种分隔等价', () => {
    expect(parseIndexSelection('1,2', 3, 'multi')).toEqual({ ok: true, indices: [1, 2] });
    expect(parseIndexSelection('1, 2', 3, 'multi')).toEqual({ ok: true, indices: [1, 2] });
    expect(parseIndexSelection('1 2', 3, 'multi')).toEqual({ ok: true, indices: [1, 2] });
    expect(parseIndexSelection('  1 ,  2 ', 3, 'multi')).toEqual({ ok: true, indices: [1, 2] });
  });

  it('空串 → ok 且空数组（空=默认/不选 的语义留给调用方）', () => {
    expect(parseIndexSelection('', 3, 'multi')).toEqual({ ok: true, indices: [] });
    expect(parseIndexSelection('   ', 3, 'multi')).toEqual({ ok: true, indices: [] });
  });

  it('含字母/符号 → 报错（不再静默吞，正是用户报的 bug）', () => {
    expect(parseIndexSelection('sidhu', 3, 'multi').ok).toBe(false);
    expect(parseIndexSelection('1,2sa', 3, 'multi').ok).toBe(false); // token "2sa" 非纯数字
    expect(parseIndexSelection('1.5', 3, 'multi').ok).toBe(false);
    expect(parseIndexSelection('1;2', 3, 'multi').ok).toBe(false); // 分号不是分隔符 → "1;2" 非纯数字
    expect(parseIndexSelection('-1', 3, 'multi').ok).toBe(false);
  });

  it('越界 → 报错并指出范围', () => {
    const r = parseIndexSelection('1,100', 3, 'multi');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(toSource(r.error)).toBe('序号 100 超出范围（应在 1-3）。');
    expect(parseIndexSelection('0', 3, 'multi').ok).toBe(false);
  });

  it('重复序号 → 报错', () => {
    expect(parseIndexSelection('1,1', 3, 'multi').ok).toBe(false);
    expect(parseIndexSelection('2 2', 3, 'multi').ok).toBe(false);
  });

  it('exclusive 单选：恰好一个 ok；多填报错，不静默取首个', () => {
    expect(parseIndexSelection('2', 3, 'exclusive')).toEqual({ ok: true, indices: [2] });
    expect(parseIndexSelection('1,2', 3, 'exclusive').ok).toBe(false);
  });
});

describe('validateNpmName（create-aalis 项目名 = 生成 package.json name）', () => {
  it('合法名通过', () => {
    for (const n of ['my-bot', 'my_bot', 'bot123', 'a', '@scope/my-plugin', '123', 'a.b-c_d']) {
      expect(validateNpmName(n), n).toEqual({ ok: true });
    }
  });

  it('大写 / 空格 / 空 → 报错（旧宽松正则会放行 MyBot）', () => {
    expect(validateNpmName('MyBot').ok).toBe(false); // 大写
    expect(validateNpmName('my bot').ok).toBe(false); // 空格
    expect(validateNpmName('').ok).toBe(false); // 空
  });

  it('以 . 或 _ 开头 / 非法 scope / 怪字符 → 报错', () => {
    expect(validateNpmName('.hidden').ok).toBe(false);
    expect(validateNpmName('_x').ok).toBe(false);
    expect(validateNpmName('@./../').ok).toBe(false);
    expect(validateNpmName('@scope/').ok).toBe(false);
    expect(validateNpmName('a~b').ok).toBe(false);
    expect(validateNpmName('a'.repeat(215)).ok).toBe(false); // >214
  });
});

describe('create-aalis-plugin: validateNpmName 与 create-aalis 行为一致', () => {
  it.each(['node_modules', 'favicon.ico'])('两个脚手架都拒绝 npm 保留名 %s', name => {
    expect([validateNpmName(name).ok, validatePluginName(name).ok]).toEqual([false, false]);
  });

  it('同样规则（两个脚手架各留一份实现，须同步）', () => {
    for (const n of ['my-plugin', 'MyPlugin', 'my plugin', '@scope/p', '@bad scope/p', '']) {
      expect(validatePluginName(n).ok, n).toBe(validateNpmName(n).ok);
    }
  });
});

describe('parseYesNo（create-aalis-plugin 的 askYesNo 核心；修「No 默认下打 y 无效」bug）', () => {
  it('空 → 默认值', () => {
    expect(parseYesNo('', true)).toBe(true);
    expect(parseYesNo('  ', false)).toBe(false);
  });

  it('默认为 false（如「注册斜杠指令？」）时，输入 y/yes 必须能开启', () => {
    expect(parseYesNo('y', false)).toBe(true);
    expect(parseYesNo('yes', false)).toBe(true);
    expect(parseYesNo('Y', false)).toBe(true);
  });

  it('默认为 true 时，输入 n/no 必须能关闭', () => {
    expect(parseYesNo('n', true)).toBe(false);
    expect(parseYesNo('no', true)).toBe(false);
  });

  it('无法识别 → null（调用方重问）', () => {
    expect(parseYesNo('maybe', true)).toBeNull();
    expect(parseYesNo('1abc', true)).toBeNull();
  });
});

// ── create-aalis：argv 位置参数（取值 flag 的值不得被当项目名）─────────────
describe('positionalArgs（flag 取值不当位置参数）', () => {
  it.each([
    ['项目', positionalArgs],
    ['插件', pluginPositionalArgs],
  ] as const)('%s脚手架报出未知选项，不把它的值当成目标名', (_, parse) => {
    expect(() => parse(['--regsitry', 'mirror', 'my-demo', '--yes'])).toThrow('--regsitry');
    expect(() => parse(['my-demo', '--regsitry=mirror'])).toThrow('--regsitry');
    expect(() => parse(['-x', 'my-demo'])).toThrow('-x');
    expect(() => parse(['--yes=false', 'my-demo'])).toThrow('--yes');
  });

  it('项目的高级选项和插件的非交互、语言、版本源选项都不占用目标名', () => {
    expect(positionalArgs(['--advanced', 'demo'])).toEqual(['demo']);
    for (const yes of ['-y', '--yes']) {
      expect(pluginPositionalArgs([yes, '--lang=en', '--registry', 'https://example.invalid', 'demo'])).toEqual([
        'demo',
      ]);
    }
    expect(() => pluginPositionalArgs(['demo', '--force'])).toThrow('--force');
  });

  it('`--tier full my-bot` 的位置参数只有 my-bot，full 不当项目名', () => {
    expect(positionalArgs(['--tier', 'full', 'my-bot'])).toEqual(['my-bot']);
  });

  it('`--registry <url> my-bot` 不把 url 当项目名', () => {
    expect(positionalArgs(['--registry', 'https://registry.example.com/', 'my-bot'])).toEqual(['my-bot']);
  });

  it('布尔 flag 不吞后面的 token', () => {
    expect(positionalArgs(['--yes', 'my-bot'])).toEqual(['my-bot']);
    expect(positionalArgs(['my-bot', '--force', '--no-install'])).toEqual(['my-bot']);
    expect(positionalArgs(['-y', 'my-bot', '--tier', 'minimal'])).toEqual(['my-bot']);
  });

  it('`--lang en <名>` 的位置参数只有名字，两个脚手架结果相同', () => {
    expect(positionalArgs(['--lang', 'en', 'my-bot'])).toEqual(['my-bot']);
    expect(pluginPositionalArgs(['--lang', 'en', 'zz-demo'])).toEqual(['zz-demo']);
  });

  it('`--tier=full` 写法不影响位置参数；纯 flag 时无位置参数', () => {
    expect(positionalArgs(['--tier=full', 'my-bot'])).toEqual(['my-bot']);
    expect(positionalArgs(['--yes'])).toEqual([]);
  });

  it('`--webui-host <地址>` 的值不当项目名', () => {
    expect(positionalArgs(['--webui-host', '0.0.0.0', 'my-bot'])).toEqual(['my-bot']);
    expect(positionalArgs(['--webui-host=::', 'my-bot'])).toEqual(['my-bot']);
  });

  it('`--channel beta` 与 `--channel=rc` 的值不当项目名', () => {
    expect(positionalArgs(['--channel', 'beta', 'my-bot'])).toEqual(['my-bot']);
    expect(positionalArgs(['--channel=rc', 'my-bot'])).toEqual(['my-bot']);
  });
});

describe('parseChannel（--channel 的值）', () => {
  it('认 rc、beta、alpha，与 --tier 一样不分大小写；没给时为 undefined', () => {
    expect(['rc', 'beta', 'alpha'].map(parseChannel)).toEqual(['rc', 'beta', 'alpha']);
    expect(['RC', 'Beta', 'ALPHA'].map(parseChannel)).toEqual(['rc', 'beta', 'alpha']);
    expect(parseChannel(undefined)).toBeUndefined();
  });

  it.each(['latest', 'Latest', 'stable', ''])('认不出 %j 时报错，写明可选的几个', value => {
    expect(() => parseChannel(value)).toThrow(`未知渠道「${value}」，请输入 rc / beta / alpha。`);
  });
});

describe('parseWebuiHost（--webui-host 的值）', () => {
  it('IP 地址与主机名照原样收，没给时为 undefined', () => {
    for (const host of ['0.0.0.0', '192.0.2.1', '::', 'fe80::1%en0', 'my_bot.example', 'web-1', '主机.example']) {
      expect(parseWebuiHost(host), host).toBe(host);
    }
    expect(parseWebuiHost(undefined)).toBeUndefined();
  });

  it.each([
    '0.0.0.0:3000',
    'bot.example:3000',
    '[::]',
    '[::]:3000',
    'http://0.0.0.0',
    ' 0.0.0.0',
  ])('%j 带端口、方括号、协议或空白：报错，写明写法', value => {
    expect(() => parseWebuiHost(value)).toThrow(
      `--webui-host 的值「${value}」不是主机名或 IP 地址：写成 0.0.0.0、:: 或 bot.example 这样，不带协议、端口与方括号`,
    );
  });
});

describe.each([
  ['create-aalis', parseRegistry],
  ['create-aalis-plugin', pluginParseRegistry],
])('%s 的 parseRegistry（--registry 的值）', (_cli, parseRegistry) => {
  it('http 与 https 的完整网址照原样收，没给时为 undefined', () => {
    for (const url of [
      'https://registry.example.com',
      'http://127.0.0.1:4873/',
      'HTTPS://npm.example.com/repo/npm/',
      'https://npm.example.com/@group/npm/',
    ]) {
      expect(parseRegistry(url), url).toBe(url);
    }
    expect(parseRegistry(undefined)).toBeUndefined();
  });

  it.each([
    'registry.example.com',
    'registry.example.com:4873',
    '//registry.example.com',
    'ftp://registry.example.com',
    'https:registry.example.com',
    'https://',
    'https:///registry.example.com',
    'https://registry.example.com:port',
    'see https://registry.example.com',
    'npm:https://registry.example.com',
  ])('%j 不是 http 或 https 的完整网址：报错，写明是哪个值与写法', value => {
    expect(() => parseRegistry(value)).toThrow(
      `--registry 的值「${value}」不是源的地址：写成 https://registry.npmmirror.com 这样，以 http:// 或 https:// 开头的完整网址`,
    );
  });

  it.each([
    ['带用户名与口令', 'https://someone:secret@registry.example.com'],
    ['只带用户名（令牌写在这里）', 'https://secret@registry.example.com'],
    ['只带口令', 'https://:secret@registry.example.com'],
    ['带口令又少写了协议', 'someone:secret@registry.example.com'],
    ['口令里有斜杠、拼不成网址', 'https://someone:sec/ret@registry.example.com'],
  ])('地址里%s：报错写明写法，不打出给的值', (_what, value) => {
    const said = /^--registry 的地址里不要带用户名和口令：写成 https:\/\/registry\.example\.com 这样/;
    expect(() => parseRegistry(value)).toThrow(said);
    expect(() => parseRegistry(value)).not.toThrow(/sec(ret|\/ret)/);
  });
});

// ── create-aalis-plugin：生成的 src/index.ts ────────────────────
describe('renderIndexTs：生成的入口', () => {
  const answers = (features: {
    tool: boolean;
    command: boolean;
    webui: false | 'declarative' | 'frame';
    sessionSetting: boolean;
  }) => ({
    packageName: 'aalis-plugin-demo',
    displayName: '演示',
    sourceLanguage: 'zh-CN' as const,
    features,
  });

  it('默认导出 definePlugin 的产物；勾了什么能力，uses 里就声明什么', () => {
    const bare = renderIndexTs(answers({ tool: false, command: false, webui: false, sessionSetting: false }));
    expect(bare).toContain('export default definePlugin({');
    expect(bare).toContain('uses: { logger },');
    expect(bare).toContain("import { definePlugin, logger } from '@aalis/core';");
    expect(bare).toContain("import { t } from './texts.js';");

    const full = renderIndexTs(answers({ tool: true, command: true, webui: 'declarative', sessionSetting: false }));
    expect(full).toContain(
      'uses: { logger, tools: optional(tools), commands: optional(commands), webui: optional(webuiServer) },',
    );
    // 页面在 apply 里登记（组件与数据源一次给出），不是静态导出
    expect(full).toContain('webui.use.definePage({');
    expect(full).toContain("data: () => [{ label: t('tipLabel'), value: t('tipValue', { name: t('displayName') }) }],");
    expect(full).not.toMatch(/export const (name|actions|inject)\b/);
  });
});

it.each([
  ['--lang'],
  ['--registry'],
  ['--registry='],
  ['--lang', '--yes'],
  ['--registry', ' '],
])('两个脚手架都拒绝缺值参数 %j', (...args) => {
  for (const parse of [positionalArgs, pluginPositionalArgs])
    expect(() => parse(['demo', ...args])).toThrow(args[0].split('=')[0]);
});
it.each(['--tier', '--webui-host'])('%s 缺值时报错', flag => {
  expect(() => positionalArgs(['demo', '--yes', flag])).toThrow(flag);
});
