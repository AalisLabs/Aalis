import { type HostConfigKeyNote, hostConfigNotes } from '@aalis/api-host-config';
import type { PluginDefinition } from '@aalis/kernel';
import {
  CORE_CONFIG_SCHEMA,
  type ConfigSchema,
  isSessionField,
  type SchemaArray,
  type SchemaField,
} from '@aalis/schema-config';
import { type Localized, localize, resolveSource, type TextRef } from '@aalis/schema-i18n';
import type { App } from './app.js';
import type { ConfigStore } from './config-store.js';
import { definitionOf } from './plugin-discovery.js';
import { t } from './texts.js';

// ============================================================
// config-notes —— 主配置文件里各键的说明从哪来
//
// 宿主设置取 CORE_CONFIG_SCHEMA，宿主自己记的四个键取本包字典，插件写进顶层的键取定义上的 hostConfigKeys，各插件段取定义的
// configSchema。说明的来源只有这几样：没有定义的段（卸载留下的）与没有声明的顶层键没有说明，文本里只留它们的值。
// ============================================================

/** 一个键的说明 */
export interface KeyNote {
  key: string;
  /** 键上方的整行注释：已渲染成一种语言，每项一行、不含换行、不带 `#` */
  lines: readonly string[];
  /** 文档里没有这个键时写成注释掉的键：说明之后再加一行 `# <键>:`，去掉 `#` 填上值即生效 */
  commentWhenAbsent?: boolean;
  /**
   * 值这个映射是分段的（各插件的段）：段与段之间空一行；空的一段有注释掉的子键要写时，写成空值、子键缩进写在它下面，
   * 去掉 `#` 就成了映射。读入时空值与空映射同义的映射才能标
   */
  sections?: boolean;
  /** 值是映射时里面各键的说明；先后就是文档里新出现的键参照的次序 */
  children?: readonly KeyNote[];
}

/** 整份文件的说明 */
export interface ConfigNotes {
  /** 文件开头的整行注释，写法同 {@link KeyNote.lines} */
  header: readonly string[];
  /** 顶层各键的说明 */
  keys: readonly KeyNote[];
}

type Text = string | TextRef;

/** 还没按语言渲染的说明：形状同 {@link KeyNote}，行里可以是文字对象、可以含换行 */
interface Draft extends Omit<KeyNote, 'lines' | 'children'> {
  lines: Text[];
  children?: Draft[];
}

type Values = Record<string, unknown> | undefined;

const bindRenderer = (app: App) => app.bind({ hostConfigNotes }).hostConfigNotes;
const bound = new WeakMap<App, ReturnType<typeof bindRenderer>>();
/** 宿主根上对说明渲染的绑定，每个 App 只做一次：每绑一次都在根激活上留一份，到停机才撤 */
function rendererOf(app: App): ReturnType<typeof bindRenderer> {
  const held = bound.get(app);
  if (held) return held;
  const made = bindRenderer(app);
  bound.set(app, made);
  return made;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** 键上方的那一行：「标签：说明」，没有说明只写标签，有括注的跟在后面；标签与说明都没有时不写 */
function noteLines(label: Text | undefined, description: Text | undefined, hints: Text[] = []): Text[] {
  const note =
    label !== undefined && description !== undefined
      ? t('noteLabeled', { label, description })
      : (label ?? description);
  if (note === undefined) return [];
  return [hints.length > 0 ? t('noteHinted', { note, hints }) : note];
}

/**
 * 全局层不写在插件段里的字段：会话设置的声明里写了 preference 的，全局层由服务偏好承担，写在段里不生效，配置表单也不列它。
 * 这一项声明在会话设置的契约包里，这里按形状读，不为这一处依赖它
 */
function outsideSection(field: SchemaField | SchemaArray): boolean {
  return isSessionField(field) && (field.session as { preference?: unknown }).preference !== undefined;
}

/**
 * 一个字段或数组的说明（数组只在它的键上方写，元素里的字段不写）。括注三样：必填（required 且没有 default，与 validateConfig
 * 报缺失同一判据）；密钥；默认值，只在文件里看不到它时写（没有这个键、空值，或是空串占位）
 */
function fieldNote(key: string, field: SchemaField | SchemaArray, value: unknown): Draft {
  const hints: Text[] = [];
  const hasDefault = 'default' in field;
  if ('required' in field && field.required && !hasDefault) hints.push(t('hintRequired'));
  if ('secret' in field && field.secret === true) hints.push(t('hintSecret'));
  if (hasDefault && (value === undefined || value === null || value === '')) {
    const shown = typeof field.default === 'string' ? field.default : JSON.stringify(field.default);
    hints.push(t('hintDefault', { value: shown }));
  }
  return {
    key,
    lines: noteLines(field.label, field.description, hints),
    ...(outsideSection(field) ? {} : { commentWhenAbsent: true }),
  };
}

/** 一份 schema 里各键的说明，先后同 schema。`values` 是文档里对应的那一段 */
function schemaNotes(schema: ConfigSchema, values: Values): Draft[] {
  return Object.entries(schema).map(([key, entry]): Draft => {
    const value = values?.[key];
    if ('fields' in entry) {
      const inner = Object.entries(entry.fields).map(([name, field]) =>
        fieldNote(name, field, isRecord(value) ? value[name] : undefined),
      );
      return { key, lines: noteLines(entry.label, entry.description), children: inner };
    }
    return fieldNote(key, entry, value);
  });
}

/** 插件写进顶层的一个键的说明：声明里有 fields 的，子键的说明在它下面 */
function hostKeyNote(key: string, note: HostConfigKeyNote): Draft {
  return {
    key,
    lines: noteLines(note.label, note.description),
    ...(note.fields && { children: Object.entries(note.fields).map(([name, inner]) => hostKeyNote(name, inner)) }),
  };
}

/** 渲染好的行里有换行的拆成几行（{@link KeyNote.lines} 每项一行） */
function settle(drafts: readonly Localized<Draft>[]): KeyNote[] {
  return drafts.map(({ children, ...draft }) => ({
    ...draft,
    lines: draft.lines.flatMap(line => line.split('\n')),
    ...(children && { children: settle(children) }),
  }));
}

/**
 * 主配置文件现在该写的说明：按 `store` 里的文档与 `app` 上已登记的插件定义生成，交给说明的渲染（host-config-notes）
 * 换成文字，没有人提供、或它抛错时按原文。`batch` 是这一批定下要登记、还没登记的定义（见 {@link definitionOf}）：它们的
 * 段与它们声明的顶层键也有说明
 */
export function describeConfig(app: App, store: ConfigStore, batch: readonly PluginDefinition[] = []): ConfigNotes {
  const doc = store.getAll();
  const sections: Draft[] = [];
  for (const [id, section] of Object.entries(doc.plugins)) {
    const schema = definitionOf(app, id, batch)?.configSchema;
    if (schema) sections.push({ key: id, lines: [], children: schemaNotes(schema, section) });
  }
  const top = new Map<string, Draft>();
  for (const note of schemaNotes(CORE_CONFIG_SCHEMA, doc)) top.set(note.key, note);
  top.set('plugins', {
    key: 'plugins',
    lines: noteLines(t('pluginsLabel'), t('pluginsDescription')),
    sections: true,
    children: sections,
  });
  for (const key of ['disabledPlugins', 'servicePreferences', 'pluginServicePreferences'] as const)
    top.set(key, { key, lines: noteLines(t(`${key}Label`), t(`${key}Description`)) });
  // 插件声明的顶层键排在宿主的之后；与宿主的键或先到的声明同名的不收
  const registered = app.plugins.getStatus().map(status => app.plugins.getPlugin(status.instanceId)?.definition);
  for (const definition of [...registered, ...batch]) {
    for (const [key, note] of Object.entries(definition?.hostConfigKeys ?? {}))
      if (!top.has(key)) top.set(key, hostKeyNote(key, note));
  }
  const draft = { header: [t('configHeader')], keys: [...top.values()] };
  const renderer = rendererOf(app);
  let rendered: Localized<typeof draft> | undefined;
  if (renderer.present) {
    try {
      rendered = renderer.use.render(draft);
    } catch (err) {
      app.logger.warn('配置文件的说明按原文写（按语言渲染时出错）:', err);
    }
  }
  rendered ??= localize(draft, text => resolveSource(text));
  return { header: rendered.header, keys: settle(rendered.keys) };
}
