import { afterEach, describe, expect, it } from 'vitest';
import { describeConfig } from '../../packages/core/src/config-notes.js';
import type { ConfigNotes, KeyNote } from '../../packages/core/src/config-store.js';
import { type App, definePlugin, hostConfigNotes, type Logger, provide } from '../../packages/core/src/index.js';
import { defineTexts, localize, resolveText } from '../../packages/schema-i18n/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';

// ════════════════════════════════════════════════════════════
// 主配置文件各键的说明从哪来、写成什么
//
// 宿主设置取 CORE_CONFIG_SCHEMA，宿主自己记的四个键取本包字典，插件写进顶层的键取定义上的 hostConfigKeys，
// 各插件段取定义的 configSchema。一行写成「标签：说明」，括注必填、密钥与看不到的默认值；说明的渲染（host-config-notes）
// 有人提供时交给它，没有时按原文。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const t = defineTexts({
  ns: 'zz-config-notes',
  language: 'zh-CN',
  source: { modelLabel: '模型', modelDescription: '用哪个模型', topLabel: '顶层键', partLabel: '其中一段' },
  locales: {
    en: { modelLabel: 'Model', modelDescription: 'Which model to use', topLabel: 'Top-level key', partLabel: 'A part' },
  },
});

function host(doc: Parameters<typeof hostedApp>[0] = {}, logger?: Logger) {
  const made = hostedApp(doc, logger ? { logger } : {});
  apps.push(made.app);
  return made;
}

/** 按键名一层层往下找说明 */
function at(notes: ConfigNotes, ...path: string[]): KeyNote | undefined {
  let level: readonly KeyNote[] | undefined = notes.keys;
  let found: KeyNote | undefined;
  for (const key of path) {
    found = level?.find(note => note.key === key);
    level = found?.children;
  }
  return found;
}

/** 根上放一个说明渲染的替身：按 language() 渲染，数各次渲染 */
function provideLanguage(app: App, language: () => string, fail = false): { renders: number } {
  const seen = { renders: 0 };
  app.bind({ provide }).provide.use(hostConfigNotes, {
    render: value => {
      seen.renders++;
      if (fail) throw new Error('render 坏了');
      return localize(value, text => resolveText(text, [language()]));
    },
  });
  return seen;
}

describe('宿主的键', () => {
  it('文件开头的说明由落盘的一方交来：没交时没有；交了文字对象的按语言渲染', () => {
    const bare = host();
    expect(describeConfig(bare.app, bare.store).header).toEqual([]);
    const plain = hostedApp({}, { provider: { header: '写在最前面的一句' } });
    apps.push(plain.app);
    expect(describeConfig(plain.app, plain.store).header).toEqual(['写在最前面的一句']);
    const localized = hostedApp({}, { provider: { header: t('topLabel') } });
    apps.push(localized.app);
    expect(describeConfig(localized.app, localized.store).header).toEqual(['顶层键']);
    provideLanguage(localized.app, () => 'en');
    expect(describeConfig(localized.app, localized.store).header).toEqual(['Top-level key']);
  });

  it('顶层依次是宿主设置、宿主自己记的四个键', () => {
    const { app, store } = host();
    const notes = describeConfig(app, store);
    expect(notes.keys.map(note => note.key)).toEqual([
      'logLevel',
      'stopTimeoutSeconds',
      'plugins',
      'disabledPlugins',
      'servicePreferences',
      'pluginServicePreferences',
    ]);
    expect(at(notes, 'logLevel')?.lines).toEqual(['日志等级：日志输出等级']);
    expect(at(notes, 'disabledPlugins')?.lines).toEqual(['停用的插件：列在这里的实例登记但不激活']);
  });

  it('文件里没写的宿主设置写成注释掉的键，括注默认值；写了就不括注', () => {
    const absent = host();
    const before = at(describeConfig(absent.app, absent.store), 'stopTimeoutSeconds');
    expect(before?.commentWhenAbsent).toBe(true);
    expect(before?.lines.at(-1)).toMatch(/（留空用默认值 30）$/);

    const present = host({ stopTimeoutSeconds: 45 });
    const after = at(describeConfig(present.app, present.store), 'stopTimeoutSeconds');
    expect(after?.lines.join('\n')).not.toContain('默认值');
  });

  it('宿主自己记的键不写成注释掉的键；plugins 是分段的', () => {
    const { app, store } = host();
    const notes = describeConfig(app, store);
    for (const key of ['plugins', 'disabledPlugins', 'servicePreferences', 'pluginServicePreferences'])
      expect(at(notes, key)?.commentWhenAbsent, key).toBeUndefined();
    expect(at(notes, 'plugins')?.sections).toBe(true);
    expect(at(notes, 'disabledPlugins')?.sections).toBeUndefined();
  });
});

describe('插件段', () => {
  const definition = definePlugin({
    name: 'zz-notes',
    configSchema: {
      model: { type: 'string', label: t('modelLabel'), description: t('modelDescription'), default: 'm1' },
      bare: { type: 'string', label: '只有标签' },
      must: { type: 'number', label: '必填的数', required: true },
      mustWithDefault: { type: 'number', label: '有默认值的必填', required: true, default: 3 },
      mustUndefinedDefault: {
        type: 'number',
        label: '默认值写成 undefined 的必填',
        required: true,
        default: undefined,
      },
      key: { type: 'string', label: '密钥', secret: true },
      uri: {
        type: 'string',
        label: '连接串',
        description: '库的地址',
        required: true,
        secret: true,
        default: 'db://x',
      },
      long: { type: 'textarea', label: '长说明', description: '第一行\n第二行' },
      group: {
        label: '一组',
        description: '组的说明',
        fields: {
          inner: { type: 'boolean', label: '组里的项' },
          withDefault: { type: 'number', label: '组里有默认值的', default: 5 },
        },
      },
      described: { description: '只有说明的组', fields: {} },
      tags: { type: 'list', label: '标签', default: ['a', 'b'] },
      unlabeled: { fields: { inner: { type: 'boolean', label: '没有标签的组里的项' } } },
      jobs: { type: 'array', label: '任务', items: { name: { type: 'string', label: '任务名' } } },
    },
    apply() {},
  });

  /** `withSecrets` 为 false 时宿主没有密钥存储 */
  async function notesFor(section: Record<string, unknown>, withSecrets = true): Promise<ConfigNotes> {
    const { app, store } = hostedApp(
      { plugins: { 'zz-notes': section } },
      withSecrets ? { secrets: { values: { 'zz-notes.uri': 'db://y' } } } : {},
    );
    apps.push(app);
    await registerFromDoc(app, store, definition);
    return describeConfig(app, store);
  }

  it('一行写成「标签：说明」，没有说明的只写标签；段名上方不写', async () => {
    const notes = await notesFor({ model: 'm1' });
    expect(at(notes, 'plugins', 'zz-notes')?.lines).toEqual([]);
    expect(at(notes, 'plugins', 'zz-notes', 'model')?.lines).toEqual(['模型：用哪个模型']);
    expect(at(notes, 'plugins', 'zz-notes', 'bare')?.lines).toEqual(['只有标签']);
  });

  it('各键的先后就是 schema 里的先后', async () => {
    const notes = await notesFor({});
    expect(at(notes, 'plugins', 'zz-notes')?.children?.map(note => note.key)).toEqual(
      Object.keys(definition.configSchema ?? {}),
    );
  });

  it('必填且没有默认值的括注「必填」，有默认值的不注；default 写成 undefined 的算没有默认值', async () => {
    const notes = await notesFor({ mustWithDefault: 3 });
    expect(at(notes, 'plugins', 'zz-notes', 'must')?.lines).toEqual(['必填的数（必填）']);
    expect(at(notes, 'plugins', 'zz-notes', 'mustWithDefault')?.lines).toEqual(['有默认值的必填']);
    expect(at(notes, 'plugins', 'zz-notes', 'mustUndefinedDefault')?.lines).toEqual([
      '默认值写成 undefined 的必填（必填）',
    ]);
  });

  it('密钥括注「填写后移进 密钥存储」；宿主没有密钥存储时不注（值照旧以明文留在文档里）', async () => {
    expect(at(await notesFor({}), 'plugins', 'zz-notes', 'key')?.lines).toEqual(['密钥（填写后移进 密钥存储）']);
    expect(at(await notesFor({}, false), 'plugins', 'zz-notes', 'key')?.lines).toEqual(['密钥']);
  });

  it('密钥括注里的去处用宿主给密钥存储的称呼，组里的密钥字段也一样', async () => {
    const grouped = definePlugin({
      name: 'zz-grouped',
      configSchema: {
        key: { type: 'string', label: '密钥', secret: true },
        conn: { label: '连接', fields: { token: { type: 'string', label: '令牌', secret: true } } },
      },
      apply() {},
    });
    const { app, store } = hostedApp(
      { plugins: { 'zz-grouped': {} } },
      { secrets: { values: {}, label: 'vault.yaml' } },
    );
    apps.push(app);
    await registerFromDoc(app, store, grouped);
    const notes = describeConfig(app, store);
    expect(at(notes, 'plugins', 'zz-grouped', 'key')?.lines).toEqual(['密钥（填写后移进 vault.yaml）']);
    expect(at(notes, 'plugins', 'zz-grouped', 'conn', 'token')?.lines).toEqual(['令牌（填写后移进 vault.yaml）']);
  });

  it('默认值在文件里看不到时括注：没有这个键、空值与空串占位都算，填了就不注', async () => {
    const hinted = ['连接串：库的地址（填写后移进 密钥存储、留空用默认值 db://x）'];
    for (const section of [{}, { uri: '' }, { uri: null }])
      expect(at(await notesFor(section), 'plugins', 'zz-notes', 'uri')?.lines, JSON.stringify(section)).toEqual(hinted);
    const filled = await notesFor({ model: 'm1', uri: { $secret: 'zz-notes.uri' } });
    expect(at(filled, 'plugins', 'zz-notes', 'uri')?.lines).toEqual(['连接串：库的地址（填写后移进 密钥存储）']);
    // 默认值本来就写在文件里的不注
    expect(at(filled, 'plugins', 'zz-notes', 'model')?.lines.join('')).not.toContain('默认值');
  });

  it('不是字符串的默认值写成 JSON', async () => {
    const notes = await notesFor({});
    expect(at(notes, 'plugins', 'zz-notes', 'mustWithDefault')?.lines).toEqual(['有默认值的必填（留空用默认值 3）']);
    expect(at(notes, 'plugins', 'zz-notes', 'tags')?.lines).toEqual(['标签（留空用默认值 ["a","b"]）']);
  });

  it('分组里的字段同样看文档里的值：写了的不注默认值', async () => {
    const absent = await notesFor({ group: {} });
    expect(at(absent, 'plugins', 'zz-notes', 'group', 'withDefault')?.lines).toEqual([
      '组里有默认值的（留空用默认值 5）',
    ]);
    const present = await notesFor({ group: { withDefault: 5 } });
    expect(at(present, 'plugins', 'zz-notes', 'group', 'withDefault')?.lines).toEqual(['组里有默认值的']);
  });

  it('说明里有换行就拆成几行，括注跟在最后一行', async () => {
    const notes = await notesFor({});
    expect(at(notes, 'plugins', 'zz-notes', 'long')?.lines).toEqual(['长说明：第一行', '第二行']);
  });

  it('分组的子键各有说明；没有标签也没有说明的分组上方不写', async () => {
    const notes = await notesFor({});
    expect(at(notes, 'plugins', 'zz-notes', 'group')?.lines).toEqual(['一组：组的说明']);
    expect(at(notes, 'plugins', 'zz-notes', 'group', 'inner')?.lines).toEqual(['组里的项']);
    expect(at(notes, 'plugins', 'zz-notes', 'unlabeled')?.lines).toEqual([]);
    expect(at(notes, 'plugins', 'zz-notes', 'described')?.lines).toEqual(['只有说明的组']);
    expect(at(notes, 'plugins', 'zz-notes', 'unlabeled', 'inner')?.lines).toEqual(['没有标签的组里的项']);
  });

  it('数组只在数组的键上方写，元素里的字段不写', async () => {
    const notes = await notesFor({});
    expect(at(notes, 'plugins', 'zz-notes', 'jobs')?.lines).toEqual(['任务']);
    expect(at(notes, 'plugins', 'zz-notes', 'jobs')?.children).toBeUndefined();
  });

  it('字段与数组不在文件里时写成注释掉的键，分组不这样写', async () => {
    const notes = await notesFor({});
    for (const key of ['model', 'bare', 'must', 'key', 'jobs', 'tags'])
      expect(at(notes, 'plugins', 'zz-notes', key)?.commentWhenAbsent, key).toBe(true);
    expect(at(notes, 'plugins', 'zz-notes', 'group', 'inner')?.commentWhenAbsent).toBe(true);
    expect(at(notes, 'plugins', 'zz-notes', 'group')?.commentWhenAbsent).toBeUndefined();
  });

  it('全局层由服务偏好承担的字段不写成注释掉的键：写在段里不生效', async () => {
    const { app, store } = host({ plugins: { 'zz-pref': {} } });
    const session = { preference: 'llm' } as never;
    await registerFromDoc(
      app,
      store,
      definePlugin({
        name: 'zz-pref',
        configSchema: {
          llm: { type: 'string', label: '这个会话用的模型', session },
          tone: { type: 'string', label: '语气', session: {} as never },
        },
        apply() {},
      }),
    );
    const notes = describeConfig(app, store);
    expect(at(notes, 'plugins', 'zz-pref', 'llm')?.lines).toEqual(['这个会话用的模型']);
    expect(at(notes, 'plugins', 'zz-pref', 'llm')?.commentWhenAbsent).toBeUndefined();
    expect(at(notes, 'plugins', 'zz-pref', 'tone')?.commentWhenAbsent).toBe(true);
  });

  it('没有 schema 的插件与没有定义的段（卸载留下的）没有说明', async () => {
    const { app, store } = host({ plugins: { 'zz-plain': { a: 1 }, 'zz-gone': { b: 2 } } });
    await registerFromDoc(app, store, definePlugin({ name: 'zz-plain', apply() {} }));
    const notes = describeConfig(app, store);
    expect(at(notes, 'plugins')?.children).toEqual([]);
  });

  it('后缀实例的段按同模块的定义写；模块没声明 reusable 的不写', async () => {
    const schema = { a: { type: 'number', label: '甲' } } as const;
    const { app, store } = host({
      plugins: { 'zz-multi': {}, 'zz-multi:two': {}, 'zz-single': {}, 'zz-single:two': {} },
    });
    await registerFromDoc(
      app,
      store,
      definePlugin({ name: 'zz-multi', reusable: true, configSchema: schema, apply() {} }),
    );
    await registerFromDoc(app, store, definePlugin({ name: 'zz-single', configSchema: schema, apply() {} }));
    const notes = describeConfig(app, store);
    expect(at(notes, 'plugins')?.children?.map(note => note.key)).toEqual(['zz-multi', 'zz-multi:two', 'zz-single']);
    expect(at(notes, 'plugins', 'zz-multi:two', 'a')?.lines).toEqual(['甲']);
  });

  it('还没登记、这一批要登记的定义，它的段也有说明（含它的后缀实例）', () => {
    const { app, store } = host({ plugins: { 'zz-new': {}, 'zz-new:two': {}, 'zz-other:two': {} } });
    const schema = { a: { type: 'number', label: '甲' } } as const;
    const batch = [
      definePlugin({ name: 'zz-new', reusable: true, configSchema: schema, apply() {} }),
      definePlugin({ name: 'zz-other', configSchema: schema, apply() {} }),
    ];
    expect(at(describeConfig(app, store), 'plugins')?.children).toEqual([]);
    const notes = describeConfig(app, store, batch);
    expect(at(notes, 'plugins')?.children?.map(note => note.key)).toEqual(['zz-new', 'zz-new:two']);
  });
});

describe('插件写进顶层的键', () => {
  const declaring = definePlugin({
    name: 'zz-top',
    hostConfigKeys: {
      zzTop: { label: t('topLabel'), fields: { part: { label: t('partLabel'), description: '说明' } } },
      // 宿主自己的键不让插件的声明顶掉
      plugins: { label: '冒名的' },
    },
    apply() {},
  });

  it('登记了的插件声明的键有说明，排在宿主的键之后；子键的说明在它下面', async () => {
    const { app, store } = host();
    expect(at(describeConfig(app, store), 'zzTop')).toBeUndefined();
    await registerFromDoc(app, store, declaring);
    const notes = describeConfig(app, store);
    expect(notes.keys.map(note => note.key).slice(-2)).toEqual(['pluginServicePreferences', 'zzTop']);
    expect(at(notes, 'zzTop')?.lines).toEqual(['顶层键']);
    expect(at(notes, 'zzTop')?.commentWhenAbsent).toBeUndefined();
    expect(at(notes, 'zzTop', 'part')?.lines).toEqual(['其中一段：说明']);
    expect(at(notes, 'plugins')?.lines).toEqual(['插件配置：每个插件实例一段，段名是实例 id']);
  });

  it('这一批要登记的定义声明的键也有说明；同一个键几处声明时取先到的', () => {
    const { app, store } = host();
    const again = definePlugin({ name: 'zz-top-2', hostConfigKeys: { zzTop: { label: '后到的' } }, apply() {} });
    const notes = describeConfig(app, store, [declaring, again]);
    expect(notes.keys.filter(note => note.key === 'zzTop')).toHaveLength(1);
    expect(at(notes, 'zzTop')?.lines).toEqual(['顶层键']);
  });
});

describe('语言', () => {
  const definition = definePlugin({
    name: 'zz-lang',
    configSchema: {
      model: { type: 'string', label: t('modelLabel'), description: t('modelDescription'), required: true },
    },
    apply() {},
  });

  it('说明的渲染有人提供时交给它，整份只渲染一次；语言换了下一次就换', async () => {
    const { app, store } = host({ plugins: { 'zz-lang': {} } });
    await registerFromDoc(app, store, definition);
    let language = 'en';
    const seen = provideLanguage(app, () => language);
    const english = describeConfig(app, store);
    expect(seen.renders).toBe(1);
    expect(at(english, 'plugins', 'zz-lang', 'model')?.lines).toEqual(['Model: Which model to use (required)']);
    expect(at(english, 'logLevel')?.lines).toEqual(['Log level: Log output level']);
    language = 'zh-CN';
    expect(at(describeConfig(app, store), 'plugins', 'zz-lang', 'model')?.lines).toEqual(['模型：用哪个模型（必填）']);
  });

  it('渲染抛错时按原文写，告警一次', async () => {
    const warnings: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...args: unknown[]) => void warnings.push(args.map(String).join(' ')),
      error() {},
      child: () => logger,
    };
    const { app, store } = host({ plugins: { 'zz-lang': {} } }, logger);
    await registerFromDoc(app, store, definition);
    provideLanguage(app, () => 'en', true);
    expect(at(describeConfig(app, store), 'plugins', 'zz-lang', 'model')?.lines).toEqual(['模型：用哪个模型（必填）']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('render 坏了');
  });
});
