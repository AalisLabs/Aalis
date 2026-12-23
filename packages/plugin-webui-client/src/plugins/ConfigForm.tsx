import { isLiveEntry, isSecretRef, type SecretRef, type WireConfigSchema } from '@aalis/schema-config';
import type { Localized } from '@aalis/schema-i18n';
import { Plus } from 'lucide-react';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Badge } from '../components/Badge';
import { Button } from '../components/Button';
import { firstClick } from '../components/gesture';
import { useToast } from '../components/Toast';
import { tr } from '../language';
import { useLatestRequest } from '../requests';
import { isRecord, putJson, RestError } from '../rest';
import { type FieldCommon, FieldInput, FieldRow, UNREADABLE } from '../settings/FieldInput';
import { authorDefault, dependencyText, isSessionEntry, sameValue } from '../settings/field';
import { useFieldOptions } from '../settings/options';
import { type PluginRow, usePlugins } from './list';
import { type SessionPlaces, useSessionMarks } from './session-marks';
import './ConfigForm.css';

// 插件配置：按 schema 画的整张表，改完再保存。改了没保存的项左边一条竖线、行尾可以撤销，底部一条写着几项未保存，保存的结果
// 也写在这条上；改了、保存会让插件重载的项在控件下面写一句，底部那条写连带重启几个。只送改了的顶层键（分组、数组整块），清空的顶层键送 null，由
// 服务端回到默认值。每项写作者默认：等于默认标「默认」，不等写「默认：<值>」与「恢复默认」（规则见 field.ts 的 authorDefault）。
// 可按会话设置的项另带两个标记（见 session-marks.tsx）；全局层由服务偏好承担的项不在表里，在下方的服务偏好块里。
// 这个实例的配置在别处改了：草稿没改动时静默换上，有改动时底部写明并可载入新值，保存期间暂不提示，写入失败时再核对。
// 密钥只写不回显：文档里是引用，引用原样留着即保持原值；「更换」后写的新值替换，「清除」送空值；顶层与分组里的替换写进
// 原来的键（别处共用这个键的一并改到），数组元素里的另建新键。插件停用或失败时照样能改

// 插件列表交来的 schema：给人看的文字已按读者语言渲染成字符串，没有函数成员
type ConfigSchema = Localized<WireConfigSchema>;
type Entry = ConfigSchema[string];
type SchemaArray = Extract<Entry, { type: 'array' }>;
type SchemaGroup = Extract<Entry, { fields: unknown }>;
type SchemaField = Exclude<Entry, SchemaArray | SchemaGroup>;
const isArrayEntry = (entry: Entry): entry is SchemaArray => 'type' in entry && entry.type === 'array';
const isGroupEntry = (entry: Entry): entry is SchemaGroup => 'fields' in entry;

/** 字段的草稿：密钥字段按文档原样（不填默认值，免得默认值被当成新密钥存起来） */
function fieldDraft(field: SchemaField, value: unknown): unknown {
  if (field.secret === true) return value;
  return value ?? field.default;
}

/** 表单的草稿：每个 schema 键一项，分组是各字段的草稿，数组按文档原样（没有时取数组的默认值） */
function buildDraft(schema: ConfigSchema, config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(schema).map(([key, entry]) => {
      if (isArrayEntry(entry)) {
        const existing = config[key];
        return [key, Array.isArray(existing) ? existing : (entry.default ?? [])];
      }
      if (isGroupEntry(entry)) {
        const source = isRecord(config[key]) ? config[key] : {};
        return [
          key,
          Object.fromEntries(
            Object.entries(entry.fields).map(([name, field]) => [name, fieldDraft(field, source[name])]),
          ),
        ];
      }
      return [key, fieldDraft(entry, config[key])];
    }),
  );
}

/**
 * 「恢复默认」的底稿：默认值不含密钥字段，顶层与分组里的密钥沿用文档里现有的值（引用原样留着即保持原值），不因恢复默认
 * 被清掉；数组整份换成默认值，原条目连同其中的密钥一并去掉
 */
function keepStoredSecrets(
  schema: ConfigSchema,
  defaults: Record<string, unknown>,
  stored: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...defaults };
  for (const [key, entry] of Object.entries(schema)) {
    if (isArrayEntry(entry)) continue;
    if (!isGroupEntry(entry)) {
      if (entry.secret === true && Object.hasOwn(stored, key)) out[key] = stored[key];
      continue;
    }
    const source = stored[key];
    if (!isRecord(source)) continue;
    for (const [name, field] of Object.entries(entry.fields)) {
      if (field.secret !== true || !Object.hasOwn(source, name)) continue;
      out[key] = { ...(isRecord(out[key]) ? out[key] : {}), [name]: source[name] };
    }
  }
  return out;
}

const unreadable = (value: unknown): boolean =>
  value === UNREADABLE ||
  (Array.isArray(value) ? value.some(unreadable) : isRecord(value) && Object.values(value).some(unreadable));

// 撤下的字段不再提交，换类型的按条目身份从底稿取值。未声明过的配置原样保留。
function pruneArray(items: unknown[], base: unknown[], before: ConfigSchema, after: ConfigSchema) {
  const originals = new Map(base.map((item, i) => [itemKey(item, i), isRecord(item) ? item : undefined]));
  return items.map((item, index) => {
    if (!isRecord(item)) return item;
    const original = originals.get(itemKey(item, index));
    const next = { ...item };
    for (const [name, old] of Object.entries(before)) {
      const field = after[name];
      const value = item[name];
      if (!Object.hasOwn(after, name)) delete next[name];
      else if (isArrayEntry(old) && isArrayEntry(field) && Array.isArray(value)) {
        const stored = original?.[name];
        next[name] = pruneArray(value, Array.isArray(stored) ? stored : [], old.items, field.items);
      } else if ('type' in old && 'type' in field && old.type !== field.type) {
        if (original && Object.hasOwn(original, name)) next[name] = original[name];
        else delete next[name];
      }
    }
    return keepItemKey(item, next);
  });
}

/** 改了的项数：顶层字段、分组里的字段各算一项，数组整块算一项 */
function changesOf(schema: ConfigSchema, base: Record<string, unknown>, draft: Record<string, unknown>) {
  const keys = new Set<string>();
  const groups: Record<string, Set<string>> = Object.create(null);
  let count = 0;
  for (const [key, entry] of Object.entries(schema)) {
    if (isGroupEntry(entry)) {
      const [now, before] = [draft[key], base[key]] as Array<Record<string, unknown>>;
      const changed = new Set(Object.keys(entry.fields).filter(name => !sameValue(now[name], before[name])));
      groups[key] = changed;
      if (changed.size) keys.add(key);
      count += changed.size;
    } else if (!sameValue(draft[key], base[key])) {
      keys.add(key);
      count++;
    }
  }
  return { keys, groups, count };
}

/** 路径类字段的提示（与 schema-config 的 format 对应） */
function formatPlaceholder(format: SchemaField['format']): string | undefined {
  if (format === 'absolute-path') return tr('formatAbsolutePath');
  if (format === 'executable') return tr('formatExecutable');
  return undefined;
}

interface ConfigFormProps {
  row: PluginRow;
  schema: ConfigSchema;
  /** 可按会话设置的项在全局之外写过的各处（会话设置服务不在时没有） */
  places?: SessionPlaces;
  /** 写进配置文件之后：由上层重取插件列表、换上新的表单，回执写在底部那条上 */
  onSaved(message: string): Promise<void>;
  /** 上一次保存的回执 */
  result?: string;
  waiting: boolean;
  /** 重载这个插件连带重启几个 */
  affected: number;
}

/** 服务端逐项的问题：路径对上这一项，或落在它里面（列表的第几项、映射的某个键） */
type Issue = RestError['issues'][number];
const problemAt = (issues: readonly Issue[], path: string) =>
  issues.find(issue => issue.path === path || issue.path.startsWith(`${path}[`) || issue.path.startsWith(`${path}.`))
    ?.message;

export function ConfigForm({ row, schema, places, onSaved, result, waiting, affected }: ConfigFormProps) {
  const begin = useLatestRequest();
  const toast = useToast();
  const { refresh, secretRefCounts } = usePlugins();
  /** 表单所依的配置：打开或上次载入时的；别处改了之后由下面换上或提示 */
  const [stored, setStored] = useState(row.config);
  const base = useMemo(() => buildDraft(schema, stored), [schema, stored]);
  const [draft, setDraft] = useState(base);
  // 控件的版本：恢复默认、放弃时全部重建，逐项撤销时只重建这一项（控件里正在写的文字与「更换」的状态随之丢掉）
  const [epoch, setEpoch] = useState(0);
  const [revisions, setRevisions] = useState<Record<string, number>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [rejected, setRejected] = useState<{ issues: readonly Issue[]; draft: typeof draft }>();
  /** 一项的问题：改过的写上次保存被拒时服务端报的（服务端只拒这次改出来的问题），没改过的写配置里已有的 */
  const issuesFor = (changed: boolean): readonly Issue[] => (changed ? (rejected?.issues ?? []) : row.invalid);
  /** 别处改了这个实例的配置，而草稿有改动 */
  const [conflict, setConflict] = useState(false);
  /** 上一次看到的配置：只在这个实例的配置变了时处理，别的插件的状态变化推来的同一份不算 */
  const [seen, setSeen] = useState(row.config);
  // 声明刷新时只沿用类型相同且改过的字段，新增字段从底稿取值，撤掉的字段不再参与提交。
  const [previous, setPrevious] = useState(schema);
  if (schema !== previous) {
    setPrevious(schema);
    if (!sameValue(schema, previous)) {
      const next = { ...base };
      const edits = changesOf(previous, buildDraft(previous, stored), draft);
      for (const key of edits.keys) {
        const entry = schema[key];
        if (!entry) continue;
        const old = previous[key];
        if (isGroupEntry(entry)) {
          if (!isGroupEntry(old)) continue;
          const fields = { ...(base[key] as Record<string, unknown>) };
          for (const name of edits.groups[key]) {
            if (entry.fields[name]?.type === old.fields[name].type)
              fields[name] = (draft[key] as Record<string, unknown>)[name];
          }
          next[key] = fields;
        } else if (isArrayEntry(entry) && isArrayEntry(old)) {
          next[key] = pruneArray(draft[key] as unknown[], base[key] as unknown[], old.items, entry.items);
        } else if (!isGroupEntry(old) && old.type === entry.type) next[key] = draft[key];
      }
      setDraft(next);
      return null;
    }
  }
  const { count: changes, keys: changedKeys, groups } = changesOf(schema, base, draft);
  /** 改了这个顶层键，保存时会不会重载插件：可按会话设置的与写着 live 的不会；启动失败、还在启动时改什么都会；停用着的不会 */
  const reloads = (key: string) =>
    row.state !== 'disabled' && (row.error !== undefined || row.state === 'activating' || !isLiveEntry(schema[key]));
  const reloading = [...changedKeys].some(reloads);
  /** 可选项依赖同一 schema 里另一项的（session.dependsOn）：那一项由服务偏好承担时取这个实例此刻选中的那一家，其余取草稿 */
  const dependencyOf = (field: SchemaField): string | undefined => {
    const key = field.session?.dependsOn;
    const target = key === undefined ? undefined : schema[key];
    if (key === undefined || !isSessionEntry(target)) return undefined;
    const service = target.session.preference;
    return service === undefined ? dependencyText(target, draft[key]) : row.serviceSelections[service]?.contextId;
  };

  const replaceAll = (next: Record<string, unknown>) => {
    setDraft(next);
    setEpoch(n => n + 1);
    setError(undefined);
    setRejected(undefined);
  };
  const load = (config: Record<string, unknown>) => {
    setStored(config);
    setConflict(false);
    replaceAll(buildDraft(schema, config));
  };
  const locked = saving || waiting;
  // 外部配置回到底稿时收起冲突提示。
  if (!locked && !sameValue(row.config, seen)) {
    setSeen(row.config);
    const moved = !sameValue(row.config, stored);
    if (moved && changes === 0) load(row.config);
    else setConflict(moved);
  }
  const revert = (path: string, apply: (current: Record<string, unknown>) => Record<string, unknown>) => {
    setDraft(apply);
    setRevisions(current => ({ ...current, [path]: (current[path] ?? 0) + 1 }));
  };

  const save = async () => {
    const patch = Object.fromEntries(
      [...changedKeys].map(key => {
        const changed = groups[key];
        if (!changed) return [key, draft[key] ?? null];
        // 分组整块替换。只送文档里已有的字段与这次编辑过的字段，控件显示的默认值不写入。
        const group = isRecord(stored[key]) ? stored[key] : {};
        const fields = Object.entries(draft[key] as Record<string, unknown>);
        return [key, Object.fromEntries(fields.filter(([name]) => changed.has(name) || Object.hasOwn(group, name)))];
      }),
    );
    if (unreadable(patch)) {
      setError(tr('configInvalid'));
      return;
    }
    const current = begin();
    setSaving(true);
    setError(undefined);
    setRejected(undefined);
    try {
      const { message } = await putJson<'PUT /api/plugins/:name/config'>(
        `/api/plugins/${encodeURIComponent(row.instanceId)}/config`,
        { config: patch },
      );
      await onSaved(message);
    } catch (err) {
      const error = (err as Error).message;
      if (current()) {
        setError(error);
        if (err instanceof RestError) setRejected({ issues: err.issues, draft });
      } else {
        const action = tr('qualifiedName', { name: tr('configuration'), qualifier: row.instanceId });
        toast({ kind: 'danger', text: tr('actionFailed', { action, error }), source: row.instanceId });
      }
      // 没写进配置文件，但运行态可能已经变了（回执带 applied）：重取状态，草稿留着
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const keyOf = (path: string) => `${path}:${epoch}:${revisions[path] ?? 0}`;

  return (
    <fieldset className="config-form" disabled={locked}>
      <div className="config-head">
        <h3 className="page-block-label">{tr('configuration')}</h3>
        {Object.keys(row.defaultConfig).length > 0 && (
          <Button
            variant="text"
            onClick={() => replaceAll(buildDraft(schema, keepStoredSecrets(schema, row.defaultConfig, stored)))}
          >
            {tr('resetDefault')}
          </Button>
        )}
      </div>
      {Object.entries(schema).map(([key, entry]) => {
        if (isGroupEntry(entry)) {
          const group = draft[key] as Record<string, unknown>;
          const saved = base[key] as Record<string, unknown>;
          return (
            <Section key={key} title={entry.label ?? key} description={entry.description}>
              {Object.entries(entry.fields).map(([name, field]) => {
                const path = `${key}.${name}`;
                const changed = groups[key].has(name);
                const restore = (value: unknown) =>
                  revert(path, current => ({
                    ...current,
                    [key]: { ...(current[key] as Record<string, unknown>), [name]: value },
                  }));
                return (
                  <ConfigRow
                    key={keyOf(path)}
                    name={name}
                    field={field}
                    problem={problemAt(issuesFor(changed), path)}
                    value={group[name]}
                    changed={changed}
                    reloads={changed && reloads(key)}
                    refCount={secretCount(secretRefCounts, group[name], saved[name])}
                    onChange={value => setDraft(current => ({ ...current, [key]: { ...group, [name]: value } }))}
                    onRevert={() => restore(saved[name])}
                    onDefault={() => restore(structuredClone(field.default))}
                  />
                );
              })}
            </Section>
          );
        }
        const array = isArrayEntry(entry);
        if (!array && entry.session?.preference !== undefined) return null;
        const changed = changedKeys.has(key);
        const restore = (value: unknown) => revert(key, current => ({ ...current, [key]: value }));
        const common = {
          name: key,
          changed,
          reloads: changed && reloads(key),
          onChange: (value: unknown) => setDraft(current => ({ ...current, [key]: value })),
          onRevert: () => restore(base[key]),
          onDefault: () => restore(structuredClone(entry.default ?? (array ? [] : undefined))),
        };
        if (array) {
          return (
            <ArrayBlock
              key={keyOf(key)}
              {...common}
              entry={entry}
              items={draft[key] as unknown[]}
              issues={issuesFor(changed)}
              submitted={changed ? (rejected?.draft[key] as unknown[] | undefined) : undefined}
            />
          );
        }
        return (
          <ConfigRow
            key={keyOf(key)}
            {...common}
            field={entry}
            problem={problemAt(issuesFor(changed), key)}
            value={draft[key]}
            refCount={secretCount(secretRefCounts, draft[key], base[key])}
            dependency={dependencyOf(entry)}
            places={places}
          />
        );
      })}
      {!waiting && (changes > 0 || error || result || conflict) && (
        <div className="config-bar">
          {conflict && (
            <div className="config-bar-row" role="status">
              <span className="config-bar-text">{tr('configChangedElsewhere')}</span>
              <Button variant="text" onClick={() => load(row.config)}>
                {tr('loadNewConfig')}
              </Button>
            </div>
          )}
          <div className="config-bar-row">
            {error ? (
              <p className="config-bar-text" role="alert">
                {error}
              </p>
            ) : (
              <p className="config-bar-text">
                {changes === 0
                  ? result
                  : reloading
                    ? tr('configUnsavedReload', { count: changes, affected })
                    : tr('configUnsaved', { count: changes })}
              </p>
            )}
            {changes > 0 && (
              <>
                <Button variant="text" onClick={() => replaceAll(base)}>
                  {tr('discard')}
                </Button>
                <Button variant="primary" busy={saving} onClick={() => void save()}>
                  {reloading ? tr('saveAndReload') : tr('save')}
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    </fieldset>
  );
}

/** 文档里这个密钥键被引用的处数（顶层与分组里替换时写进它，别处共用的一并改到） */
function secretCount(counts: Readonly<Record<string, number>>, value: unknown, stored: unknown): number {
  const ref = isSecretRef(value) ? value : isSecretRef(stored) ? stored : undefined;
  return ref ? (counts[ref.$secret] ?? 0) : 0;
}

function Section({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="config-group" aria-labelledby={id}>
      <h4 id={id} className="config-group-title">
        {title}
      </h4>
      {description && <p className="field-note">{description}</p>}
      {children}
    </section>
  );
}

// 数组条目的 React key 跟着条目对象走，不用下标：删掉前面的条目时，后面条目的控件状态（含密钥记住的引用）不错位到
// 别的条目上。改字段产生的新对象沿用旧对象的 key；草稿重建（恢复默认、放弃）即换新 key
const itemKeys = new WeakMap<object, number>();
let nextItemKey = 0;

function itemKey(item: unknown, index: number): string {
  if (!isRecord(item)) return `#${index}`;
  let key = itemKeys.get(item);
  if (key === undefined) {
    key = nextItemKey++;
    itemKeys.set(item, key);
  }
  return String(key);
}

function keepItemKey<T extends object>(from: object, to: T): T {
  const key = itemKeys.get(from);
  if (key !== undefined) itemKeys.set(to, key);
  return to;
}

interface ArrayBlockProps {
  name: string;
  entry: SchemaArray;
  items: unknown[];
  changed: boolean;
  reloads: boolean;
  issues: readonly Issue[];
  submitted?: unknown[];
  onChange(items: unknown[]): void;
  onRevert(): void;
  onDefault(): void;
}

/**
 * 对象数组：整块算一项，与作者默认不同时写「默认：N 项」；新条目只预填有默认值的字段，密钥字段不预填（默认值会被当成新密钥
 * 存起来）
 */
function ArrayBlock({
  name,
  entry,
  items,
  changed,
  reloads,
  issues,
  submitted,
  onChange,
  onRevert,
  onDefault,
}: ArrayBlockProps) {
  // 校验路径里的下标属于提交时的数组。按条目身份找回它，新增的条目没有对应的问题。
  const positions = useMemo(() => submitted && new Map(submitted.map((item, i) => [itemKey(item, i), i])), [submitted]);
  const defaults = entry.default ?? [];
  const isDefault = sameValue(items, defaults);
  const add = () => {
    const item: Record<string, unknown> = {};
    for (const [field, spec] of Object.entries(entry.items)) {
      if (spec.secret !== true && spec.default !== undefined) item[field] = spec.default;
    }
    onChange([...items, item]);
  };
  return (
    <section className="config-group" data-changed={changed || undefined} aria-label={entry.label}>
      <div className="config-head">
        <h4 className="config-group-title">{entry.label}</h4>
        {changed && (
          <Button variant="text" onClick={onRevert}>
            {tr('undo')}
          </Button>
        )}
        {!isDefault && (
          <Button
            variant="text"
            aria-label={tr('resetFieldDefault', { label: entry.label ?? name })}
            onClick={onDefault}
          >
            {tr('resetDefault')}
          </Button>
        )}
        <Button variant="text" icon={Plus} onClick={add}>
          {tr('addEntry')}
        </Button>
      </div>
      {entry.description && <p className="field-note">{entry.description}</p>}
      {!isDefault && (
        <p className="field-note">{tr('defaultIs', { value: tr('defaultItems', { count: defaults.length }) })}</p>
      )}
      {reloads && <p className="field-note">{tr('reloadsOnSave')}</p>}
      {items.length === 0 && <p className="field-note">{tr('configNoEntries')}</p>}
      {items.map((item, index) => {
        const record = isRecord(item) ? item : {};
        const key = itemKey(item, index);
        const position = positions ? positions.get(key) : index;
        return (
          <div key={key} className="config-item">
            <div className="config-head">
              <span className="config-item-title">{tr('configEntry', { index: index + 1 })}</span>
              <Button
                variant="text"
                danger
                aria-label={tr('configEntryDelete', { index: index + 1 })}
                onClick={firstClick(() => onChange(items.filter((_, i) => i !== index)))}
              >
                {tr('delete')}
              </Button>
            </div>
            {Object.entries(entry.items).map(([field, spec]) => {
              return (
                <ConfigRow
                  key={field}
                  name={field}
                  field={spec}
                  value={fieldDraft(spec, record[field])}
                  problem={position === undefined ? undefined : problemAt(issues, `${name}[${position}].${field}`)}
                  refCount={0}
                  inArray
                  onChange={value =>
                    onChange(
                      items.map((current, i) =>
                        i === index ? keepItemKey(record, { ...record, [field]: value }) : current,
                      ),
                    )
                  }
                />
              );
            })}
          </div>
        );
      })}
    </section>
  );
}

interface ConfigRowProps {
  /** 字段的键：可按会话设置的项按它找写过的各处 */
  name: string;
  field: SchemaField;
  value: unknown;
  problem?: string;
  /** 密钥键被引用的处数 */
  refCount: number;
  /** 在数组元素里：替换密钥另建新键，改动随整个数组算，不单写作者默认 */
  inArray?: boolean;
  /** 改了没保存（数组元素里的不单算） */
  changed?: boolean;
  /** 改了、保存会让插件重载 */
  reloads?: boolean;
  /** 可选项依赖的那一项的取值写成的 dependency */
  dependency?: string;
  /** 可按会话设置的项在全局之外写过的各处 */
  places?: SessionPlaces;
  onChange(value: unknown): void;
  onRevert?(): void;
  /** 改回作者默认（数组元素里没有） */
  onDefault?(): void;
}

function ConfigRow({
  name,
  field,
  value,
  problem,
  refCount,
  inArray,
  changed,
  reloads,
  dependency,
  places,
  onChange,
  onRevert,
  onDefault,
}: ConfigRowProps) {
  const marks = useSessionMarks(field, name, places);
  const options = useFieldOptions(field, dependency);
  // 数组元素里的不单写作者默认；作者默认与控件里的值按同一份可选项写称呼
  const fallback = inArray ? undefined : authorDefault(field, value);
  const note = fallback?.note?.(options.known);
  return (
    <FieldRow
      field={field}
      problem={problem}
      changed={changed}
      badges={
        <>
          {fallback?.isDefault && <Badge>{tr('sourceDefault')}</Badge>}
          {marks.badges}
        </>
      }
      after={
        <>
          {note && (
            <p className="field-note field-default" title={note}>
              {note}
            </p>
          )}
          {reloads && <p className="field-note">{tr('reloadsOnSave')}</p>}
          {marks.list}
        </>
      }
      trailing={
        <span className="config-row-actions">
          {changed && onRevert && (
            <Button variant="text" aria-label={tr('undoField', { label: field.label })} onClick={onRevert}>
              {tr('undo')}
            </Button>
          )}
          {fallback?.isDefault === false && onDefault && (
            <Button variant="text" aria-label={tr('resetFieldDefault', { label: field.label })} onClick={onDefault}>
              {tr('resetDefault')}
            </Button>
          )}
        </span>
      }
    >
      {common =>
        field.secret === true ? (
          <SecretInput
            field={field}
            value={value}
            onChange={onChange}
            common={common}
            refCount={refCount}
            inArray={inArray}
          />
        ) : (
          <FieldInput
            field={field}
            value={field.type === 'select' && value === undefined ? field.default : value}
            onChange={onChange}
            common={common}
            placeholder={formatPlaceholder(field.format)}
            options={options}
            emptyChoice={field.default !== undefined ? false : field.session?.unset}
          />
        )
      }
    </FieldRow>
  );
}

/** 密钥字段上的「没填」：''、空列表、空映射（引用不算） */
const blankSecret = (value: unknown) =>
  value === undefined ||
  value === '' ||
  (Array.isArray(value) && value.length === 0) ||
  (isRecord(value) && Object.keys(value).length === 0);

interface SecretInputProps {
  field: SchemaField;
  value: unknown;
  onChange(value: unknown): void;
  common: FieldCommon;
  refCount: number;
  inArray?: boolean;
}

/**
 * 密钥：文档里是引用 { $secret: 键 }，原值在宿主的密钥存储里，接口不给。有引用时只写「已设置」与键名，「更换」后输入的
 * 新值替换，留空保持原值；「清除」送空值，撤销在行尾。没有引用（没设置过，或宿主没有密钥存储、文档里是明文）时照常编辑，
 * 留空即不填。列表与映射整份重填
 */
function SecretInput({ field, value, onChange, common, refCount, inArray }: SecretInputProps) {
  // 记住见过的引用：输入过再删空也回到保持
  const seen = useRef<SecretRef>(undefined);
  const kept = isSecretRef(value);
  if (kept) seen.current = value;
  const ref = seen.current;
  const [replacing, setReplacing] = useState(false);
  const lines = field.type === 'list' || field.type === 'map';
  useEffect(() => {
    if (replacing) document.getElementById(common.id)?.focus();
  }, [replacing, common.id]);

  const editor = (shown: unknown, placeholder: string) => (
    <FieldInput
      field={lines || field.type === 'textarea' ? field : { ...field, type: 'string' }}
      value={shown}
      onChange={next => onChange(blankSecret(next) ? ref : next)}
      common={common}
      masked={!lines && field.type !== 'textarea'}
      placeholder={placeholder}
    />
  );

  if (!ref) {
    const fallback =
      typeof field.default === 'string' && field.default !== ''
        ? tr('secretDefaultHint', { value: field.default })
        : tr('secretUnset');
    return editor(value, formatPlaceholder(field.format) ?? fallback);
  }
  if (blankSecret(value)) return <p className="config-secret">{tr('secretClearOnSave', { key: ref.$secret })}</p>;
  if (kept && !replacing) {
    return (
      <div className="config-secret">
        <span>{tr('secretSet', { key: ref.$secret })}</span>
        <Button
          variant="text"
          aria-label={tr('replaceField', { label: field.label })}
          onClick={() => setReplacing(true)}
        >
          {tr('secretReplace')}
        </Button>
        <Button
          variant="text"
          danger
          aria-label={tr('clearField', { label: field.label })}
          onClick={() => onChange(field.type === 'list' ? [] : field.type === 'map' ? {} : '')}
        >
          {tr('secretClear')}
        </Button>
      </div>
    );
  }
  return (
    <>
      {editor(kept ? undefined : value, lines ? tr('secretRefill') : tr('secretReplaceHint'))}
      <p className="field-note">
        {kept
          ? tr('secretKeyKept', { key: ref.$secret })
          : inArray
            ? tr('secretKeyNew', { key: ref.$secret })
            : tr('secretKeyReplaced', { key: ref.$secret })}
      </p>
      {!inArray && refCount > 1 && (
        <p className="config-warning">{tr('secretShared', { count: refCount, others: refCount - 1 })}</p>
      )}
    </>
  );
}
